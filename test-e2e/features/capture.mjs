// E2E for firefox_screenshot and firefox_resize_window (headless).
import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { startHarness } from '../lib/harness.mjs';

const WS = 47915;
const HTTP = 8775;
const BASE = `http://127.0.0.1:${HTTP}`;
const here = path.dirname(fileURLToPath(import.meta.url));

/** Minimal PNG decoder: 8-bit RGB/RGBA, not interlaced. */
function decode(buf) {
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bpp = { 2: 3, 6: 4 }[buf[25]];
  assert.ok(bpp && buf[24] === 8 && buf[28] === 0, 'unsupported PNG');
  const idat = [];
  for (let o = 8; o < buf.length; o += 12 + buf.readUInt32BE(o)) {
    if (buf.toString('latin1', o + 4, o + 8) === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + buf.readUInt32BE(o)));
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y ? out[(y - 1) * stride + x] : 0;
      const c = y && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      out[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + pred) & 255;
    }
  }
  return { width, height, at: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)] };
}

function colour(img, x, y, want, what) {
  const got = img.at(x, y);
  assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 3), `${what} at ${x},${y}: got ${got}, want ${want}`);
}

const RED = [255, 0, 0], BLUE = [0, 0, 255], WHITE = [255, 255, 255], MAGENTA = [255, 0, 255], GREEN = [0, 128, 0], ORANGE = [255, 165, 0];

const h = await startHarness({
  wsPort: WS,
  httpPort: HTTP,
  fixturesDir: path.join(here, 'fixtures'),
  startUrl: `${BASE}/capture.html`,
  patchExtension: (dir) => appendFile(path.join(dir, 'background.js'), `
// test only: zoom (per origin, so on localhost) a tab to 2x, or open a never-shown background tab, on marker URLs
browser.tabs.onUpdated.addListener(async (id, info, tab) => {
  if (info.status !== "complete") return;
  if (tab.url.includes("?zoom2")) { await browser.tabs.setZoom(id, 2); }
  if (tab.url.includes("?spawn")) await browser.tabs.create({ url: "${BASE}/capture-tall.html", active: false });
});
`),
});

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.stack}`); }
}

async function shot(args = {}) {
  const content = await h.tool('screenshot', args);
  const [image, text] = content;
  const buf = Buffer.from(image.data, 'base64');
  return { image, text: text.text, buf, png: image.mimeType === 'image/png' ? decode(buf) : null };
}
const js = async (tabId, code) => (await h.tool('eval_js', { tabId, code })).result;
const active = async () => (await h.tool('list_tabs')).find((t) => t.active).tabId;
const size = (tabId) => js(tabId, '[innerWidth, innerHeight]');

try {
  await sleep(1500);
  const main = (await h.tool('list_tabs')).find((t) => t.url.includes('capture.html')).tabId;
  await h.tool('activate_tab', { tabId: main });

  await check('default: viewport, 1 px = 1 CSS px', async () => {
    const [w, hh] = await size(main);
    const s = await shot();
    assert.deepEqual([s.png.width, s.png.height], [w, hh]);
    assert.equal(s.text, `viewport ${w}x${hh}, 1 px = 1 CSS px`);
    colour(s.png, 25, 105, RED, 'red'); colour(s.png, 65, 125, BLUE, 'blue'); colour(s.png, 25, 95, WHITE, 'above red');
    colour(s.png, 220, 20, MAGENTA, 'fixed');
  });

  await check('background tab: captured without switching to it', async () => {
    const other = (await h.tool('new_tab', { url: `${BASE}/capture-tall.html` })).tabId;
    await sleep(800);
    assert.equal(await active(), other);
    await js(main, 'scrollTo(0, 50); 0');
    const s = await shot({ tabId: main });
    colour(s.png, 25, 55, RED, 'red after scroll'); colour(s.png, 220, 20, MAGENTA, 'fixed after scroll');
    const r = await shot({ tabId: main, region: { x: 200, y: 0, width: 40, height: 40 } });
    colour(r.png, 20, 20, MAGENTA, 'fixed element in a region of a scrolled page');
    assert.equal(await active(), other, 'focus was stolen');
    await js(main, 'scrollTo(0, 0); 0');
    await h.tool('close_tab', { tabId: other });
  });

  await check('never-shown background tab', async () => {
    const opener = (await h.tool('new_tab', { url: `${BASE}/capture.html?spawn` })).tabId;
    await sleep(1500);
    const hidden = (await h.tool('list_tabs')).find((t) => t.url.endsWith('capture-tall.html') && !t.active);
    assert.ok(hidden, 'background tab not opened');
    const s = await shot({ tabId: hidden.tabId });
    colour(s.png, 10, 10, [0, 0, 200], 'first band');
    assert.equal(await active(), opener);
    await h.tool('close_tab', { tabId: hidden.tabId });
    await h.tool('close_tab', { tabId: opener });
  });

  await check('region zoom', async () => {
    const s = await shot({ tabId: main, region: { x: 20, y: 100, width: 100, height: 50 }, scale: 3 });
    assert.deepEqual([s.png.width, s.png.height], [300, 150]);
    colour(s.png, 5, 5, RED, 'red'); colour(s.png, 135, 75, BLUE, 'blue'); colour(s.png, 295, 145, RED, 'corner');
    assert.match(s.text, /^region x=20 y=100 100x50 \(viewport CSS px\), zoom 3x: divide image coordinates by 3 and add \(20, 100\)/);
  });

  await check('element that needs scrolling', async () => {
    await js(main, 'scrollTo(0, 0); 0');
    const s = await shot({ tabId: main, selector: '#far' });
    assert.deepEqual([s.png.width, s.png.height], [160, 80]);
    colour(s.png, 2, 2, GREEN, 'far'); colour(s.png, 157, 77, GREEN, 'far corner');
    const [x, y] = await js(main, 'const r = document.getElementById("far").getBoundingClientRect(); [r.x, r.y]');
    assert.match(s.text, new RegExp(`element #far x=${Math.round(x)} y=${Math.round(y)} 160x80`), s.text);
    await js(main, 'scrollTo(0, 0); 0');
  });

  await check('element inside a scrolling box, by selector', async () => {
    const s = await shot({ tabId: main, selector: '#inner' });
    assert.deepEqual([s.png.width, s.png.height], [60, 30]);
    colour(s.png, 30, 15, ORANGE, 'inner');
  });

  await check('bad arguments give clear errors', async () => {
    await assert.rejects(h.tool('screenshot', { tabId: main, selector: '#nope' }), /No element matches selector #nope/);
    await assert.rejects(h.tool('screenshot', { tabId: main, ref: 'e999' }), /take a new snapshot/);
    await assert.rejects(h.tool('screenshot', { tabId: main, fullPage: true, selector: '#red' }), /only one of/);
  });

  await check('20000px page: first part, then the rest', async () => {
    const tall = (await h.tool('new_tab', { url: `${BASE}/capture-tall.html` })).tabId;
    await sleep(800);
    const doc = await js(tall, 'document.documentElement.scrollWidth');
    const full = await shot({ tabId: tall, fullPage: true });
    assert.deepEqual([full.png.width, full.png.height], [doc, 7900]);
    colour(full.png, 10, 10, [0, 0, 200], 'band 0'); colour(full.png, 10, 7500, [84, 0, 200], 'band 7'); colour(full.png, doc - 20, 7890, [84, 0, 200], 'bottom');
    assert.match(full.text, /full page \d+x20000 CSS px/);
    assert.match(full.text, /12100 px below are missing/);
    const small = await shot({ tabId: tall, fullPage: true, scale: 0.25 });
    assert.equal(small.png.height, 5000);
    colour(small.png, 5, 4990, [228, 0, 200], 'band 19');
    assert.doesNotMatch(small.text, /missing/);
    const far = await shot({ tabId: tall, region: { x: 0, y: 15500, width: 100, height: 100 } });
    colour(far.png, 50, 50, [180, 0, 200], 'band 15');
    const big = await shot({ tabId: tall, region: { x: 0, y: 0, width: 100, height: 20000 } });
    assert.ok(big.png.height <= 7900 && big.png.height >= 7890, `height ${big.png.height}`);
    assert.match(big.text, /Scale reduced from 1 to 0\.395/);
    await h.tool('close_tab', { tabId: tall });
  });

  await check('zoomed page (devicePixelRatio 2): still 1 px = 1 CSS px', async () => {
    const zoomed = (await h.tool('new_tab', { url: `http://localhost:${HTTP}/capture.html?zoom2` })).tabId;
    await sleep(1200);
    assert.equal(await js(zoomed, 'devicePixelRatio'), 2);
    const [w, hh] = await size(zoomed);
    const s = await shot({ tabId: zoomed });
    assert.ok(Math.abs(s.png.width - w) <= 1 && Math.abs(s.png.height - hh) <= 1, `${s.png.width}x${s.png.height} vs ${w}x${hh}`);
    colour(s.png, 25, 105, RED, 'red'); colour(s.png, 65, 125, BLUE, 'blue');
    const r = await shot({ tabId: zoomed, region: { x: 20, y: 100, width: 100, height: 50 } });
    assert.deepEqual([r.png.width, r.png.height], [100, 50]);
    colour(r.png, 45, 25, BLUE, 'blue in region');
    await h.tool('close_tab', { tabId: zoomed });
  });

  await check('over 4 MB: JPEG, and says so', async () => {
    const noise = (await h.tool('new_tab', { url: `${BASE}/capture-noise.html` })).tabId;
    await sleep(1200);
    const s = await shot({ tabId: noise, scale: 2 });
    assert.equal(s.image.mimeType, 'image/jpeg', s.text);
    assert.ok(s.image.data.length <= 4 * 1024 * 1024, `${s.image.data.length}`);
    assert.deepEqual([...s.buf.subarray(0, 2)], [0xff, 0xd8]);
    assert.match(s.text, /JPEG because/);
    await h.tool('close_tab', { tabId: noise });
  });

  await check('new tab page still screenshots', async () => {
    const blank = (await h.tool('new_tab', {})).tabId;
    await sleep(800);
    const s = await shot({ tabId: blank });
    assert.ok(s.png.width > 100 && s.png.height > 100, `${s.png.width}x${s.png.height}`);
    await h.tool('close_tab', { tabId: blank });
  });

  await check('resize: read back, maximize, resize again, refusal note', async () => {
    await h.tool('activate_tab', { tabId: main });
    const a = await h.tool('resize_window', { width: 900, height: 700 });
    console.log('  900x700 ->', JSON.stringify(a));
    assert.deepEqual([a.width, a.height, a.state], [900, 700, 'normal']);
    assert.deepEqual([a.innerWidth, a.innerHeight], await size(main));
    const s = await shot();
    assert.deepEqual([s.png.width, s.png.height], [a.innerWidth, a.innerHeight]);
    const m = await h.tool('resize_window', { state: 'maximized' });
    console.log('  maximized ->', JSON.stringify(m));
    assert.ok(m.state === 'maximized' || /refused or adjusted/.test(m.note), JSON.stringify(m));
    const b = await h.tool('resize_window', { tabId: main, width: 800 });
    console.log('  width 800 ->', JSON.stringify(b));
    assert.deepEqual([b.width, b.state], [800, 'normal']);
    const tiny = await h.tool('resize_window', { width: 100, height: 100 });
    console.log('  100x100 ->', JSON.stringify(tiny));
    assert.equal(Boolean(tiny.note), tiny.width !== 100 || tiny.height !== 100);
    for (const state of ['fullscreen', 'minimized', 'normal']) {
      const r = await h.tool('resize_window', { state });
      console.log(`  ${state} ->`, JSON.stringify(r));
      assert.ok(r.state === state || /refused or adjusted/.test(r.note), JSON.stringify(r));
    }
    await assert.rejects(h.tool('resize_window', { width: 800, state: 'maximized' }), /not both/);
  });
} finally {
  await h.cleanup();
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
