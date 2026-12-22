// E2E for firefox_gif_*: headless Firefox, records clicks on a fixture whose colour changes.
// Run from the repository root: node test-e2e/features/gif.mjs
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const URL_BASE = 'http://127.0.0.1:8776';
const out = await mkdtemp(path.join(os.tmpdir(), 'gif-e2e-'));

/** Minimal GIF89a reader for full-size, non-interlaced frames (what our encoder writes). */
function decodeGif(buf) {
  assert.equal(buf.subarray(0, 6).toString(), 'GIF89a', 'header');
  const gif = { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), frames: [] };
  let p = 13;
  const table = (flags) => {
    if (!(flags & 0x80)) return null;
    const t = buf.subarray(p, p + 3 * (2 << (flags & 7)));
    p += t.length;
    return t;
  };
  const global = table(buf[10]);
  const blocks = () => {
    const parts = [];
    while (buf[p]) { parts.push(buf.subarray(p + 1, p + 1 + buf[p])); p += buf[p] + 1; }
    p++;
    return Buffer.concat(parts);
  };
  let delay = 0;
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      if (buf[p + 1] === 0xf9) delay = buf.readUInt16LE(p + 4) * 10;
      p += 2; blocks();
      continue;
    }
    assert.equal(buf[p], 0x2c, 'image block');
    const width = buf.readUInt16LE(p + 5), height = buf.readUInt16LE(p + 7), flags = buf[p + 9];
    p += 10;
    const palette = table(flags) ?? global;
    const min = buf[p++];
    gif.frames.push({ width, height, delay, palette, min, data: blocks() });
  }
  gif.pixel = (i, x, y) => {
    const f = gif.frames[i];
    f.indices ??= lzw(f.data, f.min, f.width * f.height);
    const c = f.indices[y * f.width + x] * 3;
    return [f.palette[c], f.palette[c + 1], f.palette[c + 2]];
  };
  return gif;
}

function lzw(data, min, count) {
  const clear = 1 << min;
  const out = [];
  let size = min + 1, dict, prev = null, bits = 0, have = 0, p = 0;
  const reset = () => { dict = Array.from({ length: clear + 2 }, (_, i) => [i]); size = min + 1; prev = null; };
  reset();
  while (out.length < count) {
    while (have < size) { bits |= data[p++] << have; have += 8; }
    const code = bits & ((1 << size) - 1);
    bits >>>= size; have -= size;
    if (code === clear) { reset(); continue; }
    if (code === clear + 1) break;
    const entry = dict[code] ?? [...prev, prev[0]];
    for (const v of entry) out.push(v);
    if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
    if (dict.length === 1 << size && size < 12) size++;
    prev = entry;
  }
  return out;
}

const close = (actual, expected, label) => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) <= 40), `${label}: got ${actual}, wanted ${expected}`);
const RED = [255, 30, 30];

let harness;
let failed = false;
try {
  harness = await startHarness({
    wsPort: 47916, httpPort: 8776, fixturesDir,
    // test only: a #zoom<percent> address zooms that tab (zoom is per site, so localhost is used)
    patchExtension: (dir) => appendFile(path.join(dir, 'background.js'), `
browser.tabs.onUpdated.addListener((id, info) => {
  const zoom = /#zoom(\\d+)/.exec(info.url || "");
  if (zoom) browser.tabs.setZoom(id, zoom[1] / 100);
});
`),
  });
  const { tool } = harness;

  const { tabId } = await tool('new_tab', { url: `${URL_BASE}/gif.html` });
  await tool('wait_for', { tabId, selector: '#far' });
  const view = (await tool('eval_js', { tabId, code: '({ w: innerWidth, h: innerHeight })' })).result;
  const maxWidth = 500;
  assert.ok(view.w > maxWidth, 'window should be wider than maxWidth: ' + view.w);
  const scale = maxWidth / view.w;

  assert.deepEqual(await tool('gif_status', {}), { recording: false });
  const started = await tool('gif_start', { tabId, maxWidth });
  assert.equal(started.tabId, tabId);
  assert.equal(started.frames, 1);
  await assert.rejects(tool('gif_start', { tabId }), /already running/);

  // Another tab is in front from here on: it must not be recorded or lose focus.
  const other = (await tool('new_tab', { url: `${URL_BASE}/gif.html?other` })).tabId;
  await tool('wait_for', { tabId: other, selector: '#far' });
  await tool('click', { tabId: other, selector: '#far' });
  await tool('get_text', {}); // defaults to the active (other) tab
  assert.equal((await tool('gif_status', {})).frames, 1, 'other tabs must not add frames');

  const snapshot = await tool('snapshot', { tabId });
  const go = snapshot.elements.find((e) => e.name === 'Go');
  await tool('click', { tabId, ref: go.ref });          // frame: green box, ring on Go
  await tool('get_text', { tabId });                    // frame: green box, ring gone
  await tool('get_text', { tabId });                    // identical: skipped
  await tool('click', { tabId, selector: '#far' });     // scrolls, then ring on Far
  await tool('click', { tabId, x: 5, y: 5 });           // ring at the given point

  const active = (await tool('list_tabs', {})).find((t) => t.active);
  assert.equal(active.tabId, other, 'recording must not switch tabs');

  const status = await tool('gif_status', {});
  assert.equal(status.recording, true);
  assert.equal(status.frames, 5);
  const scrollY = (await tool('eval_js', { tabId, code: 'scrollY' })).result;

  await assert.rejects(tool('gif_stop', { path: 'relative.gif' }), /absolute/);
  const file = path.join(out, 'demo.gif');
  const t0 = Date.now();
  const done = await tool('gif_stop', { path: file });
  console.log(`stop took ${Date.now() - t0} ms`, done);

  const buf = await readFile(file);
  const gif = decodeGif(buf);
  assert.equal(done.path, file);
  assert.equal(done.bytes, buf.length);
  assert.equal(done.frames, gif.frames.length);
  assert.equal(gif.frames.length, 6); // the five above and the plain one taken at stop
  assert.equal(gif.width, maxWidth);
  assert.ok(Math.abs(gif.height - view.h * scale) <= 2, `height ${gif.height}`);
  for (const f of gif.frames) assert.ok(f.delay >= 400 && f.delay <= 2500, 'delay ' + f.delay);

  const at = (css) => Math.round(css * scale);
  close(gif.pixel(0, 10, at(100)), [0, 0, 255], 'first frame: blue box');
  close(gif.pixel(1, 10, at(100)), [0, 255, 0], 'after click: green box');
  // Ring of radius 16 px around the centre of #go (200, 330 in CSS pixels).
  close(gif.pixel(1, at(200) + 16, at(330)), RED, 'ring on Go');
  close(gif.pixel(1, at(200), at(330) - 16), RED, 'ring top on Go');
  close(gif.pixel(2, at(200) + 16, at(330)), [200, 200, 200], 'ring gone on the next frame');
  assert.ok(scrollY > 500, 'far button was scrolled to: ' + scrollY);
  close(gif.pixel(3, at(200) + 16, at(2030 - scrollY)), RED, 'ring on the scrolled-to button');
  close(gif.pixel(4, at(5) + 16, at(5)), RED, 'ring at x,y');

  await assert.rejects(tool('gif_stop', {}), /No GIF recording/);

  // Closing the recorded tab must neither fail the tool nor lose the recording.
  await tool('gif_start', { tabId });
  await tool('close_tab', { tabId });
  const after = await tool('gif_stop', { path: path.join(out, 'closed.gif') });
  assert.ok(after.frames >= 1);

  await tool('gif_start', { tabId: other });
  assert.equal((await tool('gif_stop', { save: false })).discarded, true);

  // Page zoom: frames are as wide as asked, and the click ring is still on its target.
  const zoomed = (await tool('new_tab', { url: 'http://localhost:8776/gif.html' })).tabId;
  await tool('wait_for', { tabId: zoomed, selector: '#far' });
  const js = async (code) => (await tool('eval_js', { tabId: zoomed, code })).result;
  const zoomTo = async (percent) => {
    await js(`location.hash = "zoom${percent}"; 1`);
    await sleep(800);
    assert.equal(await js('devicePixelRatio'), percent / 100, 'zoom was not set');
  };
  const record = async (name, during) => {
    await tool('gif_start', { tabId: zoomed, maxWidth: 300 });
    await during();
    const file = path.join(out, `${name}.gif`);
    await tool('gif_stop', { path: file });
    return decodeGif(await readFile(file));
  };
  for (const percent of [200, 50]) {
    await zoomTo(percent);
    const [w, h] = [await js('innerWidth'), await js('innerHeight')];
    const z = await record(`zoom${percent}`, () => tool('click', { tabId: zoomed, x: 100, y: 50 }));
    assert.equal(z.width, 300, `width at ${percent}%`);
    assert.ok(Math.abs(z.height - h * 300 / w) <= 2, `height ${z.height} at ${percent}%`);
    close(z.pixel(1, Math.round(100 * 300 / w) + 16, Math.round(50 * 300 / w)), RED, `ring at ${percent}%`);
  }
  // Zooming while recording: one size for the whole GIF, taken from the first frame.
  await zoomTo(100);
  const mixed = await record('mixed', async () => {
    for (const percent of [200, 50]) { await zoomTo(percent); await tool('get_text', { tabId: zoomed }); }
  });
  assert.equal(mixed.width, 300);
  assert.ok(mixed.frames.length >= 2, 'no frames after zooming');
  for (const f of mixed.frames) assert.deepEqual([f.width, f.height], [300, mixed.height]);
  console.log('PASS gif e2e');
} catch (e) {
  failed = true;
  console.error('FAIL gif e2e:', e);
} finally {
  await harness?.cleanup();
  await rm(out, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
