// firefox_gif_*: record one tab while Claude works and save it as an animated GIF.
// Frames are kept as PNG bytes and decoded one at a time while encoding (low memory).
import { mkdir, open, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToLoop, setTimeout as sleep } from 'node:timers/promises';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';

const { GIFEncoder, quantize, applyPalette } = gifenc;

export const LIMITS = { frames: 300, ms: 10 * 60 * 1000, bytes: 64 * 1024 * 1024 };
export const MIN_DELAY_MS = 400;
export const MAX_DELAY_MS = 2500;
export const LAST_DELAY_MS = 2000;
const DEFAULT_MAX_WIDTH = 800;
const SETTLE_MS = 80;        // let the page paint what the tool just changed
const HOOK_WAIT_MS = 2000;   // a tool is never held up longer than this
const RING_RADIUS = 16;
const RING_WIDTH = 4;

// ---- pure functions ----

export const clampDelay = (ms) => Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, ms));

/** Delay of each frame: real time until the next one, clamped. */
export function frameDelays(frames) {
  return frames.map((f, i) => (i + 1 < frames.length ? clampDelay(frames[i + 1].at - f.at) : LAST_DELAY_MS));
}

export function createRecording({ tabId, maxWidth = DEFAULT_MAX_WIDTH, now = Date.now(), limits = LIMITS }) {
  return { tabId, maxWidth, startedAt: now, limits, frames: [], bytes: 0, stopped: null };
}

/** Why the recording must not take any more frames, or null. Sticky. */
export function limitReached(rec, now = Date.now()) {
  const { limits } = rec;
  if (!rec.stopped) {
    if (rec.frames.length >= limits.frames) rec.stopped = `reached the limit of ${limits.frames} frames`;
    else if (now - rec.startedAt >= limits.ms) rec.stopped = `reached the limit of ${limits.ms / 60000} minutes`;
    else if (rec.bytes >= limits.bytes) rec.stopped = `reached the limit of ${Math.round(limits.bytes / 1048576)} MB of frames`;
  }
  return rec.stopped;
}

/**
 * Add a frame {png, at, marker?}. A frame that looks like the previous one is dropped, which
 * makes the previous one stay on screen longer. Returns true if it was kept.
 */
export function addFrame(rec, frame) {
  if (limitReached(rec, frame.at)) return false;
  const last = rec.frames.at(-1);
  if (last && !frame.marker && last.png.equals(frame.png)) {
    // The plain picture after a ringed one is different on screen: keep it.
    if (!last.marker) return false;
  }
  rec.frames.push(frame);
  rec.bytes += frame.png.length;
  return true;
}

/** Draw a red ring with a white edge into RGBA pixels; parts outside the image are skipped. */
export function drawRing(rgba, width, height, cx, cy, radius = RING_RADIUS, thickness = RING_WIDTH) {
  const outer = radius + thickness / 2 + 1.5;
  for (let y = Math.max(0, Math.floor(cy - outer)); y <= Math.min(height - 1, Math.ceil(cy + outer)); y++) {
    for (let x = Math.max(0, Math.floor(cx - outer)); x <= Math.min(width - 1, Math.ceil(cx + outer)); x++) {
      const off = Math.abs(Math.hypot(x - cx, y - cy) - radius);
      if (off > thickness / 2 + 1.5) continue;
      rgba.set(off <= thickness / 2 ? [255, 30, 30, 255] : [255, 255, 255, 255], (y * width + x) * 4);
    }
  }
}

const pad = (n) => String(n).padStart(2, '0');

export function defaultPath(date = new Date(), home = homedir()) {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return path.join(home, 'Pictures', 'firefox-claude', `${day}_${time}.gif`);
}

const exists = (file) => stat(file).then(() => true, (e) => e.code !== 'ENOENT');

/** The file to write: a checked custom path, or a free default name. */
export async function resolvePath(custom, { date, home } = {}) {
  if (custom !== undefined) {
    if (!path.isAbsolute(custom)) throw new Error('The GIF path must be absolute, e.g. /home/me/Pictures/demo.gif.');
    if (!/\.gif$/i.test(custom)) throw new Error('The GIF path must end in .gif.');
    if (await exists(custom)) throw new Error(`${custom} already exists. Choose another path.`);
    return custom;
  }
  const base = defaultPath(date, home);
  let file = base;
  for (let n = 2; await exists(file); n++) file = base.replace(/\.gif$/, `-${n}.gif`);
  return file;
}

/** The picture `fit` times as large, at (left, top) on a white one of width x height. */
function scaled(img, width, height, fit, left, top) {
  const out = Buffer.alloc(width * height * 4, 255);
  const clamp = (v, max) => Math.min(max, Math.max(0, v));
  const right = Math.min(width, Math.round(left + img.width * fit));
  const bottom = Math.min(height, Math.round(top + img.height * fit));
  for (let y = Math.round(top); y < bottom; y++) {
    const sy = clamp((y + 0.5 - top) / fit - 0.5, img.height - 1);
    const y0 = Math.floor(sy) * img.width, y1 = Math.ceil(sy) * img.width, fy = sy % 1;
    for (let x = Math.round(left); x < right; x++) {
      const sx = clamp((x + 0.5 - left) / fit - 0.5, img.width - 1);
      const x0 = Math.floor(sx), x1 = Math.ceil(sx), fx = sx % 1;
      for (let c = 0; c < 3; c++) {
        const at = (row, col) => img.data[(row + col) * 4 + c];
        out[(y * width + x) * 4 + c] = (at(y0, x0) * (1 - fx) + at(y0, x1) * fx) * (1 - fy) + (at(y1, x0) * (1 - fx) + at(y1, x1) * fx) * fy;
      }
    }
  }
  return out;
}

/** Not PNG.sync.read: it calls zlib in a way that Node 27 no longer allows. */
const decode = (png) => new Promise((resolve, reject) => {
  const img = new PNG();
  img.on('error', reject); // stays: a second error with nobody listening would end the server
  img.parse(png, (error) => { if (!error) resolve(img); });
});

/** Decode, scale to fit the first frame if the window or the zoom changed since, and mark. */
export async function pixels(frame, size) {
  const img = await decode(frame.png);
  const { width, height } = size ?? img;
  const fit = Math.min(width / img.width, height / img.height);
  const left = (width - img.width * fit) / 2;
  const top = (height - img.height * fit) / 2;
  const same = img.width === width && img.height === height;
  const rgba = same ? img.data : scaled(img, width, height, fit, left, top);
  const m = frame.marker;
  if (m) {
    const scale = (m.viewportWidth ? img.width / m.viewportWidth : 1) * fit;
    drawRing(rgba, width, height, left + m.x * scale, top + m.y * scale);
  }
  return { rgba, width, height };
}

/** Write the frames to a new file (never overwrites). Returns the number of bytes. */
export async function writeGif(file, frames) {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'wx');
  let bytes = 0;
  try {
    const gif = GIFEncoder();
    // Flush after each frame so the whole GIF is never held in memory.
    const flush = async () => {
      const chunk = gif.bytes();
      gif.stream.reset();
      await handle.writeFile(chunk);
      bytes += chunk.length;
    };
    const delays = frameDelays(frames);
    let size;
    for (const [i, frame] of frames.entries()) {
      await yieldToLoop();
      const { rgba, width, height } = await pixels(frame, size);
      size ??= { width, height };
      await yieldToLoop();
      const palette = quantize(rgba, 256);
      await yieldToLoop();
      gif.writeFrame(applyPalette(rgba, palette), width, height, { palette, delay: delays[i] });
      await flush();
    }
    gif.finish();
    await flush();
    await handle.close();
  } catch (e) {
    await handle.close().catch(() => {});
    await unlink(file).catch(() => {});
    throw e;
  }
  return bytes;
}

// ---- tools and hooks ----

const short = (name) => name.replace(/^firefox_/, '');
// Tools with no page of their own to show.
const NO_TARGET = new Set(['list_tabs', 'new_tab']);
const CLICKS = new Set(['click', 'real_click']);

export default function register({ tool, call, log, z, beforeTool, afterTool }) {
  let rec = null;
  let captures = Promise.resolve();
  const pending = new WeakMap(); // tool args -> {rec, marker}

  /** Capture one frame. Never rejects; captures run one after another. */
  function capture(target, marker) {
    captures = captures.then(async () => {
      if (limitReached(target)) return;
      try {
        const shot = await call('gif_frame', { tabId: target.tabId, maxWidth: target.maxWidth });
        const png = Buffer.from(shot.dataUrl.slice(shot.dataUrl.indexOf(',') + 1), 'base64');
        const frame = { png, at: Date.now() };
        if (marker) frame.marker = { ...marker, viewportWidth: shot.viewportWidth };
        addFrame(target, frame);
        limitReached(target);
        target.lastError = null;
      } catch (e) {
        target.lastError = e.message;
        log('gif: frame skipped:', e.message);
      }
    });
    return captures;
  }

  const bounded = (promise) => {
    let timer;
    return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, HOOK_WAIT_MS); })])
      .finally(() => clearTimeout(timer));
  };

  async function clickPoint(name, args, tabId) {
    if (typeof args.x === 'number' && typeof args.y === 'number' && !args.ref && !args.selector) {
      return { x: args.x, y: args.y };
    }
    const point = await call('gif_locate', { tabId, ref: args.ref, selector: args.selector, onlyIfOutside: name === 'real_click' });
    return typeof point?.x === 'number' ? { x: point.x, y: point.y } : undefined;
  }

  beforeTool(async (name, args = {}) => {
    const current = rec;
    const method = short(name);
    if (!current || method.startsWith('gif_') || NO_TARGET.has(method) || limitReached(current)) return;
    await bounded((async () => {
      // Resolve "the active tab" now: the tool itself may change which tab that is.
      const tabId = args.tabId ?? (await call('gif_target', {})).tabId;
      if (tabId !== current.tabId) return;
      if (method === 'close_tab') { await capture(current); return; }
      const entry = { rec: current };
      pending.set(args, entry);
      if (CLICKS.has(method)) entry.marker = await clickPoint(method, args, tabId);
    })().catch((e) => log('gif: hook failed:', e.message)));
  });

  afterTool(async ({ args, error, result }) => {
    const entry = args && pending.get(args);
    if (!entry) return;
    pending.delete(args);
    if (entry.rec !== rec) return;
    const failed = error || result?.isError;
    await bounded(sleep(SETTLE_MS).then(() => capture(entry.rec, failed ? undefined : entry.marker)));
  });

  const seconds = (frames) => Math.round(frameDelays(frames).reduce((a, b) => a + b, 0) / 100) / 10;

  const describe = () => ({
    recording: true,
    tabId: rec.tabId,
    frames: rec.frames.length,
    elapsedSeconds: Math.round((Date.now() - rec.startedAt) / 1000),
    capturing: !limitReached(rec),
    ...(rec.stopped && { note: `Stopped capturing: ${rec.stopped}. Call firefox_gif_stop to save.` }),
    ...(rec.lastError && { lastError: rec.lastError }),
  });

  let starting = false;

  tool('gif_start', 'Start recording one tab as a GIF, e.g. to show the user what you did. A frame is taken after each firefox_* call on that tab. Finish with firefox_gif_stop.', {
    tabId: z.number().int().optional().describe('Tab to record. Defaults to the active tab.'),
    maxWidth: z.number().int().min(100).max(1600).optional().describe('Frame width limit in pixels, default 800.'),
  }, async ({ tabId, maxWidth }) => {
    if (rec || starting) throw new Error('A GIF recording is already running. Call firefox_gif_stop first.');
    starting = true;
    try {
      const target = await call('gif_target', { tabId });
      const next = createRecording({ tabId: target.tabId, maxWidth });
      await capture(next);
      if (!next.frames.length) throw new Error(`Could not capture that tab (${next.lastError}). Open a normal web page and retry.`);
      rec = next;
      return describe();
    } finally {
      starting = false;
    }
  });

  let stopping = false;

  tool('gif_stop', 'Stop the GIF recording and save it. Returns the file path.', {
    path: z.string().optional().describe('Absolute path ending in .gif; must not exist. Default ~/Pictures/firefox-claude/<date_time>.gif.'),
    save: z.boolean().optional().describe('false discards the recording. Default true.'),
  }, async ({ path: custom, save = true }) => {
    if (!rec || stopping) throw new Error('No GIF recording is running. Start one with firefox_gif_start.');
    stopping = true;
    try {
      const current = rec;
      if (!save) {
        rec = null;
        return { discarded: true, frames: current.frames.length };
      }
      // Check the path first: a bad one must not lose the recording.
      const file = await resolvePath(custom);
      await capture(current);
      rec = null;
      let bytes;
      try {
        bytes = await writeGif(file, current.frames);
      } catch (e) {
        rec = current;
        throw new Error(`Could not save the GIF (${e.message}). The recording is kept: call firefox_gif_stop with another path, or save=false.`);
      }
      return {
        path: file,
        frames: current.frames.length,
        seconds: seconds(current.frames),
        bytes,
        ...(current.stopped && { note: `Capturing stopped early: ${current.stopped}.` }),
      };
    } finally {
      stopping = false;
    }
  });

  tool('gif_status', 'Check whether a GIF recording is running and how many frames it has.', {}, async () => (rec ? describe() : { recording: false }));
}
