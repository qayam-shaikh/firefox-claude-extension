import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import register, { MAX_DATA, MAX_SIDE, captureFit, checkSavePath, fitScale, fullPageRect, mapping, pageRect, pngSize, saveShot } from '../tools/capture.js';
import registerWindow, { resizeNote } from '../tools/window.js';
import { z } from 'zod';

/** Base64 of a PNG header claiming width x height, padded to `length` characters. */
function png(width, height, length = 40) {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  const s = head.toString('base64');
  return s + 'A'.repeat(Math.max(0, length - s.length));
}

const info = { scrollX: 0, scrollY: 500, innerWidth: 1280, innerHeight: 720, docWidth: 1280, docHeight: 20000, docLeft: 0 };

test('fitScale keeps the longest side within the cap', () => {
  assert.equal(fitScale(100, 200, 3), 3);
  assert.equal(fitScale(1000, 20000, 1), MAX_SIDE / 20000);
});

test('fullPageRect truncates a tall page and reports what is missing', () => {
  const full = fullPageRect(info, 1);
  assert.deepEqual(full.rect, { x: 0, y: 0, width: 1280, height: MAX_SIDE });
  assert.equal(full.missingHeight, 20000 - MAX_SIDE);
  assert.equal(full.missingWidth, 0);
  assert.equal(fullPageRect(info, 0.25).missingHeight, 0);
  assert.equal(fullPageRect(info, 2).rect.height, MAX_SIDE / 2);
  assert.equal(fullPageRect({ ...info, docLeft: -300 }, 1).rect.x, -300);
});

test('pageRect adds the scroll offset and clips to the page', () => {
  assert.deepEqual(pageRect({ x: 10, y: 20, width: 30, height: 40 }, info), { x: 10, y: 520, width: 30, height: 40 });
  assert.deepEqual(pageRect({ x: -10, y: -600, width: 30, height: 200 }, info), { x: 0, y: 0, width: 20, height: 100 });
  assert.throws(() => pageRect({ x: 5000, y: 0, width: 10, height: 10 }, info), /outside the page/);
});

test('mapping text', () => {
  assert.equal(mapping(1), '1 px = 1 CSS px');
  assert.equal(mapping(3, 20, 40), 'zoom 3x: divide image coordinates by 3 and add (20, 40) to get click coordinates');
  assert.equal(mapping(1, 0, -500), '1 px = 1 CSS px: take image coordinates and add (0, -500) to get click coordinates');
});

test('pngSize reads the header', () => {
  assert.deepEqual(pngSize(png(123, 4567)), { width: 123, height: 4567 });
});

test('captureFit: PNG that fits is returned as is', async () => {
  const shot = await captureFit(async () => png(100, 100), 2);
  assert.equal(shot.format, 'png');
  assert.equal(shot.scale, 2);
});

test('captureFit: oversized side lowers the scale', async () => {
  const asked = [];
  const shot = await captureFit(async ({ scale }) => { asked.push(scale); return png(Math.round(3000 * scale), 100); }, 4);
  assert.equal(asked.length, 2);
  assert.ok(3000 * shot.scale <= MAX_SIDE + 0.5);
});

test('captureFit: too many bytes switches to JPEG, then lowers the scale', async () => {
  const asked = [];
  const shot = await captureFit(async (o) => {
    asked.push(o);
    return o.format === 'png' ? png(100, 100, MAX_DATA + 4) : 'A'.repeat(Math.round(MAX_DATA * 2 * o.scale ** 2));
  }, 1);
  assert.equal(asked[1].format, 'jpeg');
  assert.equal(asked[1].scale, 1);
  assert.ok(shot.scale < 1 && shot.data.length <= MAX_DATA);
});

test('captureFit gives up with a next step', async () => {
  await assert.rejects(captureFit(async () => png(10, 10, MAX_DATA + 4), 1), /smaller region/);
});

function load(registerFn, replies) {
  const tools = {};
  const calls = [];
  registerFn({
    z,
    tool: (name, _d, shape, handler) => { tools[name] = { shape, handler }; },
    call: async (method, params) => { calls.push([method, params]); return replies[method](params); },
  });
  return { tools, calls };
}

test('screenshot: no arguments asks for the viewport and says 1 px = 1 CSS px', async () => {
  const { tools, calls } = load(register, { screenshot: () => ({ dataUrl: `data:image/png;base64,${png(1280, 720)}` }) });
  const r = await tools.screenshot.handler({});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].rect, undefined);
  assert.equal(r.content[0].mimeType, 'image/png');
  assert.equal(r.content[1].text, 'viewport 1280x720, 1 px = 1 CSS px');
});

test('screenshot: region zoom maps back to viewport coordinates', async () => {
  const { tools, calls } = load(register, {
    capture_info: () => info,
    screenshot: () => ({ dataUrl: `data:image/png;base64,${png(300, 150)}` }),
  });
  const r = await tools.screenshot.handler({ region: { x: 20, y: 40, width: 100, height: 50 }, scale: 3 });
  assert.deepEqual(calls[1][1].rect, { x: 20, y: 540, width: 100, height: 50 });
  assert.match(r.content[1].text, /^region x=20 y=40 100x50 .*divide image coordinates by 3 and add \(20, 40\)/);
});

test('screenshot: modes are exclusive', async () => {
  const { tools } = load(register, {});
  await assert.rejects(tools.screenshot.handler({ fullPage: true, ref: 'e1' }), /only one of/);
});

test('resizeNote reports refusals only', () => {
  assert.equal(resizeNote({ width: 800 }, { width: 800, height: 600, state: 'normal' }), undefined);
  assert.match(resizeNote({ width: 200 }, { width: 500, height: 600, state: 'normal' }), /Asked for width 200.*500x600/);
  assert.match(resizeNote({ state: 'fullscreen' }, { width: 500, height: 600, state: 'normal' }), /state fullscreen/);
});

test('resize_window: size with a non-normal state is refused', async () => {
  const { tools } = load(registerWindow, {});
  await assert.rejects(tools.resize_window.handler({ width: 800, state: 'maximized' }), /not both/);
  await assert.rejects(tools.resize_window.handler({}), /Pass width/);
});

test('saveTo: checked first, never overwrites, honest about JPEG', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-shot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(checkSavePath('pics/a.png'), /absolute/);
  await assert.rejects(checkSavePath(path.join(dir, 'a.gif')), /\.png/);
  const data = Buffer.from('image').toString('base64');
  const file = path.join(dir, 'new', 'a.png');
  await checkSavePath(file);
  assert.equal(await saveShot(file, { data, format: 'png' }), file);
  assert.equal(await readFile(file, 'utf8'), 'image');
  await assert.rejects(checkSavePath(file), /already exists/);
  await assert.rejects(saveShot(file, { data, format: 'png' }), /EEXIST/);
  assert.equal(await saveShot(path.join(dir, 'b.png'), { data, format: 'jpeg' }), path.join(dir, 'b.jpg'));
});
