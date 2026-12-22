import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { z } from 'zod';
import register, {
  LAST_DELAY_MS, MAX_DELAY_MS, MIN_DELAY_MS, addFrame, createRecording, defaultPath, drawRing,
  frameDelays, limitReached, pixels, resolvePath, writeGif,
} from '../tools/gif.js';

function png(width, height, [r, g, b]) {
  const img = new PNG({ width, height });
  for (let i = 0; i < img.data.length; i += 4) img.data.set([r, g, b, 255], i);
  return PNG.sync.write(img);
}
const frame = (at, color = [0, 0, 0], extra = {}) => ({ png: png(8, 8, color), at, ...extra });
const temp = async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gif-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

/** Frame count, size and delays of a GIF, by walking its blocks. */
function parseGif(buf) {
  assert.equal(buf.subarray(0, 6).toString(), 'GIF89a');
  const out = { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), frames: 0, delays: [] };
  const table = (flags) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let p = 13 + table(buf[10]);
  const skipBlocks = () => { while (buf[p]) p += buf[p] + 1; p++; };
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      if (buf[p + 1] === 0xf9) out.delays.push(buf.readUInt16LE(p + 4) * 10);
      p += 2; skipBlocks();
    } else {
      assert.equal(buf[p], 0x2c);
      out.frames++;
      p += 10 + table(buf[p + 9]) + 1; skipBlocks();
    }
  }
  assert.equal(p, buf.length - 1);
  return out;
}

/** The extension's gif_frame against a tab of 1200 window pixels; Firefox renders at scale * zoom. */
async function frameOf({ zoom, scriptable = true, maxWidth = 500 }) {
  const methods = {};
  let image;
  const css = Math.round(1200 / zoom);
  vm.runInNewContext(readFileSync(new URL('../../extension/features/gif.js', import.meta.url), 'utf8'), {
    registerMethods: (m) => Object.assign(methods, m),
    getTab: async () => ({ width: 1200 }),
    browser: { tabs: {
      executeScript: async () => { if (!scriptable) throw new Error('no'); return [css]; },
      getZoom: async () => zoom,
      captureTab: async (_id, { scale }) => { image = Math.round(css * scale * zoom); return 'data:'; },
    } },
  });
  const { viewportWidth } = await methods.gif_frame({ tabId: 1, maxWidth });
  return { image, viewportWidth };
}

test('frame width ignores the page zoom and stays within maxWidth', async () => {
  for (const zoom of [0.5, 1, 2]) {
    assert.deepEqual(await frameOf({ zoom }), { image: 500, viewportWidth: 1200 / zoom }, `zoom ${zoom}`);
    assert.deepEqual(await frameOf({ zoom, scriptable: false }), { image: 500, viewportWidth: 1200 / zoom }, `unscriptable, zoom ${zoom}`);
  }
  // A page narrower than maxWidth is never enlarged.
  assert.equal((await frameOf({ zoom: 3 })).image, 400);
});

test('delays are real time clamped to 0.4-2.5 s', () => {
  const frames = [0, 100, 1100, 60000].map((at) => ({ at }));
  assert.deepEqual(frameDelays(frames), [MIN_DELAY_MS, 1000, MAX_DELAY_MS, LAST_DELAY_MS]);
});

test('identical frames are dropped and lengthen the previous one', () => {
  const rec = createRecording({ tabId: 1, now: 0 });
  assert.equal(addFrame(rec, frame(0)), true);
  assert.equal(addFrame(rec, frame(500)), false);
  assert.equal(addFrame(rec, frame(1500, [255, 0, 0])), true);
  assert.equal(frameDelays(rec.frames)[0], 1500);
});

test('a click on an unchanged page keeps its ring, then the plain page again', () => {
  const rec = createRecording({ tabId: 1, now: 0 });
  addFrame(rec, frame(0));
  assert.equal(addFrame(rec, frame(500, [0, 0, 0], { marker: { x: 4, y: 4 } })), true);
  assert.equal(addFrame(rec, frame(900)), true);
  assert.equal(addFrame(rec, frame(1300)), false);
});

test('limits on frames, time and bytes stop the recording for good', () => {
  const limits = { frames: 2, ms: 1000, bytes: 1e9 };
  let rec = createRecording({ tabId: 1, now: 0, limits });
  addFrame(rec, frame(0));
  addFrame(rec, frame(1, [1, 1, 1]));
  assert.equal(addFrame(rec, frame(2, [2, 2, 2])), false);
  assert.match(rec.stopped, /2 frames/);

  rec = createRecording({ tabId: 1, now: 0, limits });
  assert.equal(addFrame(rec, frame(1000)), false);
  assert.match(limitReached(rec, 0), /minutes/);

  rec = createRecording({ tabId: 1, now: 0, limits: { frames: 300, ms: 1000, bytes: 10 } });
  addFrame(rec, frame(0));
  assert.match(limitReached(rec, 1), /MB/);
});

test('the ring is drawn around the click and clipped at the edges', () => {
  const rgba = Buffer.alloc(50 * 50 * 4);
  const at = (x, y) => [...rgba.subarray((y * 50 + x) * 4, (y * 50 + x) * 4 + 3)];
  drawRing(rgba, 50, 50, 25, 25, 10, 4);
  assert.deepEqual(at(35, 25), [255, 30, 30]);
  assert.deepEqual(at(25, 15), [255, 30, 30]);
  assert.deepEqual(at(38, 25), [255, 255, 255]);
  assert.deepEqual(at(25, 25), [0, 0, 0]);
  drawRing(rgba, 50, 50, 0, 0, 10, 4);
  drawRing(rgba, 50, 50, 500, -500, 10, 4);
});

test('path rules', async (t) => {
  const dir = await temp(t);
  await writeFile(path.join(dir, 'old.gif'), 'x');
  await assert.rejects(resolvePath('demo.gif'), /absolute/);
  await assert.rejects(resolvePath(path.join(dir, 'a.png')), /end in \.gif/);
  await assert.rejects(resolvePath(path.join(dir, 'old.gif')), /already exists/);
  assert.equal(await resolvePath(path.join(dir, 'new.GIF')), path.join(dir, 'new.GIF'));

  const date = new Date(2026, 0, 2, 3, 4, 5);
  const first = await resolvePath(undefined, { date, home: dir });
  assert.equal(first, path.join(dir, 'Pictures/firefox-claude/2026-01-02_03-04-05.gif'));
  assert.equal(first, defaultPath(date, dir));
  await writeGif(first, [frame(0)]);
  assert.match(await resolvePath(undefined, { date, home: dir }), /03-04-05-2\.gif$/);
});

test('writeGif makes a valid GIF, pads resized frames and never overwrites', async (t) => {
  const file = path.join(await temp(t), 'sub', 'a.gif');
  const bytes = await writeGif(file, [
    frame(0), frame(1000, [0, 255, 0], { marker: { x: 4, y: 4, viewportWidth: 8 } }),
    { png: png(4, 12, [0, 0, 255]), at: 1100 },
  ]);
  const buf = await readFile(file);
  assert.equal(buf.length, bytes);
  assert.deepEqual(parseGif(buf), { width: 8, height: 8, frames: 3, delays: [1000, 400, 2000] });
  await assert.rejects(writeGif(file, [frame(0)]), /EEXIST/);
  assert.equal((await readFile(file)).length, bytes);
});

test('a failed encode leaves no partial file', async (t) => {
  const file = path.join(await temp(t), 'bad.gif');
  await assert.rejects(writeGif(file, [frame(0), { png: Buffer.from('junk'), at: 1 }]));
  await assert.rejects(readFile(file), /ENOENT/);
});

function setup({ frameError } = {}) {
  const tools = {}, before = [], after = [], calls = [];
  let shade = 0, active = 1, broken = frameError;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === 'gif_target') return { tabId: params.tabId ?? active };
    if (method === 'gif_locate') return { x: 4, y: 4 };
    if (broken) throw new Error(broken);
    return { dataUrl: 'data:image/png;base64,' + png(8, 8, [++shade, 0, 0]).toString('base64'), viewportWidth: 8 };
  };
  register({
    tool: (name, _d, _s, handler) => { tools[name] = handler; }, call, log: () => {}, z,
    beforeTool: (f) => before.push(f), afterTool: (f) => after.push(f),
  });
  return {
    tools, calls,
    frames: () => calls.filter(([m]) => m === 'gif_frame'),
    setActive: (id) => { active = id; },
    break: (why) => { broken = why; },
    async use(name, args = {}, result = {}) {
      for (const f of before) await f(name, args);
      for (const f of after) await f({ name, args, result });
    },
  };
}

test('only tools on the recorded tab take frames', async (t) => {
  const s = setup();
  const file = path.join(await temp(t), 'r.gif');
  await s.tools.gif_start({});
  assert.equal(s.frames().length, 1);
  await s.use('firefox_click', { ref: 'e1' });
  await s.use('firefox_click', { tabId: 2, ref: 'e1' });
  await s.use('firefox_list_tabs');
  await s.use('firefox_gif_status');
  s.setActive(2);
  await s.use('firefox_get_text');
  await s.use('scroll', { tabId: 1 });
  assert.equal(s.frames().length, 3);
  assert.ok(s.frames().every(([, p]) => p.tabId === 1));
  assert.deepEqual(s.calls.filter(([m]) => m === 'gif_locate').map(([, p]) => p.ref), ['e1']);
  const done = await s.tools.gif_stop({ path: file });
  assert.equal(done.frames, 4);
  assert.equal(done.bytes, (await readFile(file)).length);
  assert.equal(done.path, file);
  assert.deepEqual(await s.tools.gif_status({}), { recording: false });
});

test('a bad path or a failing capture does not lose or break anything', async (t) => {
  const s = setup();
  await assert.rejects(s.tools.gif_stop({}), /No GIF recording/);
  await s.tools.gif_start({ tabId: 1 });
  await assert.rejects(s.tools.gif_start({}), /already running/);
  s.break('tab gone');
  await s.use('firefox_click', { tabId: 1, x: 1, y: 1 });
  assert.equal((await s.tools.gif_status({})).lastError, 'tab gone');
  await assert.rejects(s.tools.gif_stop({ path: 'relative.gif' }), /absolute/);
  const done = await s.tools.gif_stop({ path: path.join(await temp(t), 'x.gif') });
  assert.equal(done.frames, 1);
});

test('save=false discards, and start fails if the tab cannot be captured', async () => {
  const s = setup({ frameError: 'privileged page' });
  await assert.rejects(s.tools.gif_start({}), /privileged page/);
  s.break(null);
  await s.tools.gif_start({});
  assert.deepEqual(await s.tools.gif_stop({ save: false }), { discarded: true, frames: 1 });
});

test('a picture of another size is scaled to fit, and the ring stays on its place', async () => {
  const at = ({ rgba, width }, x, y) => [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
  const blue = [0, 0, 200], white = [255, 255, 255];
  // Zoomed in: half as wide and high, so it fills the frame.
  const small = await pixels({ png: png(100, 60, blue) }, { width: 200, height: 120 });
  assert.deepEqual([at(small, 0, 0), at(small, 199, 119), small.width, small.height], [blue, blue, 200, 120]);
  // A lower window: white above and below, nothing cut off.
  const low = await pixels({ png: png(200, 60, blue) }, { width: 200, height: 120 });
  assert.deepEqual([at(low, 100, 29), at(low, 100, 30), at(low, 100, 89), at(low, 100, 90)], [white, blue, blue, white]);
  // A click at (50, 30) of a 100 px wide page is in the middle of the frame.
  const marked = await pixels({ png: png(100, 60, blue), marker: { x: 50, y: 30, viewportWidth: 100 } }, { width: 200, height: 120 });
  assert.deepEqual([at(marked, 100 + 16, 60), at(marked, 100 - 16, 60), at(marked, 100, 60)], [[255, 30, 30], [255, 30, 30], blue]);
});
