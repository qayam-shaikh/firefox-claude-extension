// Real OS mouse/keyboard (see PROTOCOL.md, "Real input (v2)"): runs the uinput helper,
// calibrates device -> viewport coordinates and verifies every move before acting.
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const DEV_MAX = 32767;
const TOLERANCE_PX = 3;
const NUDGE = 60;          // device units; guarantees the final move really is a movement
const DELTA = 4000;        // first calibration baseline, device units
const MIN_DELTA = 250;
const SETTLE_MS = 40;
const SLOW_SETTLE_MS = 120;  // second calibration pass, for a lagging Firefox
const VERIFY_MS = 300;       // how long the final verification waits for the page's event
const VERIFY_POLL_MS = 20;
const ACK_MS = 600;          // how long a keystroke may take to reach the page
const ACK_POLL_MS = 15;
const QUIET_MS = 1000;       // a tool only starts once the user has been idle this long
const QUIET_WAIT_MS = 3000;
const QUIET_POLL_MS = 100;
const GAP_MS = 50;           // minimum time since our own event before reading the idle time
const SLACK_MS = 30;
const LATE_MS = 250;        // a busy desktop notes our own events at most this late
const AGAIN_MS = 100;       // long enough for a key to come up again
const IDLE_TIMEOUT_MS = 2000;
const ANIM_STEPS = 8;
const ANIM_STEP_MS = 18;
const READY_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 15000;

const HELPER = fileURLToPath(new URL('./uinput_helper.py', import.meta.url));
const SETUP = `pkexec ${fileURLToPath(new URL('../scripts/setup-real-input.sh', import.meta.url))}`;
const IDLE_COMMAND = ['gdbus', 'call', '--session', '--dest', 'org.gnome.Mutter.IdleMonitor',
  '--object-path', '/org/gnome/Mutter/IdleMonitor/Core', '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime'];
const IN_USE = "You're using the mouse or keyboard right now, so I didn't touch them. Real input only runs when you're hands-off.";
const TOOK_OVER = 'You moved the mouse or typed, so I stopped.';
const NOT_VISIBLE = "Firefox isn't visible under the cursor. Bring the Firefox window to the front (not covered or minimised) and retry.";

// ---- pure functions ----

/** Device points to probe, nearest to the screen centre first. */
export function gridPoints(cols = 9, rows = 7) {
  const points = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      points.push({ x: Math.round(DEV_MAX * (c + 0.5) / cols), y: Math.round(DEV_MAX * (r + 0.5) / rows) });
    }
  }
  const dist = (p) => (p.x - DEV_MAX / 2) ** 2 + (p.y - DEV_MAX / 2) ** 2;
  return points.sort((a, b) => dist(a) - dist(b));
}

/** client = a * device + b per axis, from two (device, client) pairs; null if not a sane map. */
export function solveMap(d1, c1, d2, c2) {
  const ax = (c2.x - c1.x) / (d2.x - d1.x);
  const ay = (c2.y - c1.y) / (d2.y - d1.y);
  if (!(ax > 0 && ay > 0 && Number.isFinite(ax) && Number.isFinite(ay))) return null;
  return { ax, ay, bx: c1.x - ax * d1.x, by: c1.y - ay * d1.y };
}

/** Device point for a client point, or null if it lies off the screen. */
export function clientToDevice(map, c) {
  const x = Math.round((c.x - map.bx) / map.ax);
  const y = Math.round((c.y - map.by) / map.ay);
  return x >= 0 && x <= DEV_MAX && y >= 0 && y <= DEV_MAX ? { x, y } : null;
}

export function nudge(p) {
  const n = (v) => (v + NUDGE <= DEV_MAX ? v + NUDGE : v - NUDGE);
  return { x: n(p.x), y: n(p.y) };
}

export function path(from, to, steps = ANIM_STEPS) {
  return Array.from({ length: steps }, (_, i) => ({
    x: Math.round(from.x + (to.x - from.x) * (i + 1) / steps),
    y: Math.round(from.y + (to.y - from.y) * (i + 1) / steps),
  }));
}

export function near(a, b, tol = TOLERANCE_PX) {
  return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
}

/** Milliseconds from a plain number or gdbus's "(uint64 12845,)"; null if neither. */
export function parseIdle(out) {
  const m = /^\s*(?:\(uint64 )?(\d+)(?:,\))?\s*$/.exec(out);
  return m ? Number(m[1]) : null;
}

/** Characters the US-layout helper can't type (checked up front so nothing is half typed). */
export function untypable(text) {
  return [...new Set(text.match(/[^\x20-\x7e\n\t]/gu) ?? [])];
}

// ---- user activity ----

/**
 * Was there input newer than `since`, so not ours? `reading` = {ms idle, at: when it was read}
 * (and from, to: when reading it began and ended).
 * No reading counts as yes; callers that can live without the check must test for null first.
 */
export function userTouched(reading, since) {
  return !reading || reading.ms + SLACK_MS < reading.at - since;
}

/** Reads ms since the last input event of ANY device (ours included); null when unavailable. */
export function idleSource() {
  const env = process.env.FIREFOX_CLAUDE_IDLE_CMD;
  const command = env ? JSON.parse(env) : IDLE_COMMAND;
  if (!Array.isArray(command) || !command.length) throw new Error('FIREFOX_CLAUDE_IDLE_CMD must be a JSON array');
  const [cmd, ...args] = command;
  return () => new Promise((resolve) => {
    execFile(cmd, args, { timeout: IDLE_TIMEOUT_MS }, (err, stdout) => resolve(err ? null : parseIdle(stdout)));
  });
}

// ---- helper process ----

function helperCommand() {
  const env = process.env.FIREFOX_CLAUDE_HELPER_CMD;
  if (!env) return ['python3', '-I', HELPER];
  const cmd = JSON.parse(env);
  if (!Array.isArray(cmd) || !cmd.length) throw new Error('FIREFOX_CLAUDE_HELPER_CMD must be a JSON array');
  return cmd;
}

function createHelper(log) {
  let current = null; // {child, ready, pending}
  let nextId = 0;

  function start() {
    const [cmd, ...args] = helperCommand();
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const h = { child, pending: new Map() };
    let stderr = '';
    const unavailable = (why) => new Error(`Real input helper unavailable: ${why}${why.includes('setup-real-input') ? '' : ` (setup: ${SETUP})`}`);
    h.ready = new Promise((resolve, reject) => {
      const fail = (why) => {
        clearTimeout(timer);
        if (current === h) current = null;
        const err = unavailable(why);
        reject(err);
        for (const p of h.pending.values()) p.reject(err);
        h.pending.clear();
        child.kill();
      };
      h.fail = fail;
      const timer = setTimeout(() => fail('it did not become ready within 10s'), READY_TIMEOUT_MS);
      createInterface({ input: child.stdout }).on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready === true) { clearTimeout(timer); resolve(); }
        else if (msg.ready === false) fail(msg.error || 'it reported that it is not ready');
        else if (h.pending.has(msg.id)) {
          const p = h.pending.get(msg.id);
          h.pending.delete(msg.id);
          if (msg.ok) p.resolve(); else p.reject(new Error(`Real input helper: ${msg.error}`));
        }
      });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-500); log('helper:', String(d).trimEnd()); });
      child.stdin.on('error', () => {});
      child.on('error', (e) => fail(e.message));
      child.on('close', (code) => fail(`it exited (code ${code}) ${stderr.trim()}`.trim()));
    });
    h.ready.catch(() => {});
    return h;
  }

  process.on('exit', () => current?.child.kill());

  return {
    async ensure() {
      current ??= start();
      await current.ready;
    },
    async send(cmd, fields = {}) {
      await this.ensure();
      const h = current;
      const id = ++nextId;
      let timer;
      try {
        await new Promise((resolve, reject) => {
          h.pending.set(id, { resolve, reject });
          timer = setTimeout(() => h.fail('it stopped responding'), REQUEST_TIMEOUT_MS);
          h.child.stdin.write(JSON.stringify({ id, cmd, ...fields }) + '\n');
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ---- tools ----

export function createRealInput({ call, log = () => {}, idle = idleSource() }) {
  const helper = createHelper(log);
  const maps = new Map();
  let position = null; // last commanded device point
  let queue = Promise.resolve();
  let lastInjectAt = 0; // when the helper acknowledged our last event
  let clearedAt = 0;    // when the current tool found the user hands-off
  let idleWorked = false;
  let idleWarned = false;

  // Every command we send produces input events.
  async function inject(cmd, fields) {
    try {
      await helper.send(cmd, fields);
    } finally {
      lastInjectAt = Date.now();
    }
  }

  async function readIdle() {
    const from = Date.now();
    const ms = await idle();
    const to = Date.now();
    if (typeof ms === 'number') {
      idleWorked = true;
      return { ms, from, to, at: (from + to) / 2 };
    }
    // It worked before, so this is a failure, not a desktop without it: don't carry on blind.
    if (idleWorked) throw new Error("Couldn't check whether you're using the computer, so I stopped.");
    if (!idleWarned) log('idle monitor unavailable: the user-activity guard is off');
    idleWarned = true;
    return null;
  }

  async function awaitHandsOff() {
    const end = Date.now() + QUIET_WAIT_MS;
    for (;;) {
      const r = await readIdle();
      if (!r || r.ms >= QUIET_MS || !userTouched(r, lastInjectAt)) break;
      if (Date.now() >= end) throw new Error(IN_USE);
      await sleep(QUIET_POLL_MS);
    }
    clearedAt = Date.now();
  }

  /** Throws if the user produced input since our last event (or since this tool started). */
  async function guard() {
    const wait = lastInjectAt + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    const first = await readIdle();
    if (!first || !userTouched(first, Math.max(lastInjectAt, clearedAt))) return;
    // Our own event looks just the same when a busy desktop notes it late. But a hand on the
    // mouse or keyboard goes on for a moment: when in doubt, look again if there was more.
    if (!userTouched(first, lastInjectAt + LATE_MS)) {
      await sleep(AGAIN_MS);
      const again = await readIdle();
      if (again.ms >= again.from - first.to) {
        log(`own input was noted ${Math.round(first.at - first.ms - lastInjectAt)} ms late`);
        return;
      }
    }
    throw new Error(TOOK_OVER);
  }

  // Check before every move, not once per step of the calibration: our own next event resets
  // the idle time, so a touch not seen now is lost.
  const move = async (p) => {
    await guard();
    await inject('move', p);
    position = p;
  };

  async function glide(to) {
    if (position) {
      for (const p of path(position, to)) {
        await move(p);
        await sleep(ANIM_STEP_MS);
      }
    } else {
      await move(to);
    }
  }

  // Move to d and report what the page saw of it (null = nothing). The "last event" is cleared
  // just before the final move so a stale event can never count. With `expect`, keep polling
  // until the page reports that point (a busy Firefox delivers events late).
  async function probe(tab, d, { settle = SETTLE_MS, element = {}, animate = false, expect } = {}) {
    if (animate) await glide(nudge(d)); else await move(nudge(d));
    await sleep(settle / 2);
    await call('pointer_watch', tab);
    await move(d);
    if (!expect) await sleep(settle);
    const end = Date.now() + VERIFY_MS;
    for (;;) {
      if (expect) await sleep(VERIFY_POLL_MS);
      const last = await call('pointer_last', { ...tab, ...element });
      const seen = last.seen && last.isTrusted ? { ...last, x: last.clientX, y: last.clientY } : null;
      if (!expect || (seen && near(seen, expect)) || Date.now() >= end) return seen;
    }
  }

  async function calibrate(tab, view, waits) {
    let d1, c1, settle;
    for (settle of waits) {
      for (const d of gridPoints()) {
        c1 = await probe(tab, d, { settle });
        if (c1) { d1 = d; break; }
      }
      if (c1) break;
      await guard();
    }
    if (!c1) return null;

    // Second point: step toward the viewport centre.
    const sx = c1.x < view.innerWidth / 2 ? 1 : -1;
    const sy = c1.y < view.innerHeight / 2 ? 1 : -1;
    let map = null;
    for (let delta = DELTA; !map && delta >= MIN_DELTA; delta = Math.floor(delta / 2)) {
      const d2 = { x: d1.x + sx * delta, y: d1.y + sy * delta };
      if (d2.x < 0 || d2.x > DEV_MAX || d2.y < 0 || d2.y > DEV_MAX) continue;
      const c2 = await probe(tab, d2, { settle });
      if (c2) map = solveMap(d1, c1, d2, c2);
    }
    if (!map) return { map: null };

    // Longer baseline to shrink rounding error, when the far side of the viewport is reachable.
    const far = clientToDevice(map, {
      x: view.innerWidth * (c1.x < view.innerWidth / 2 ? 0.85 : 0.15),
      y: view.innerHeight * (c1.y < view.innerHeight / 2 ? 0.85 : 0.15),
    });
    const cFar = far && await probe(tab, far, { settle });
    return { map: (cFar && solveMap(d1, c1, far, cFar)) || map };
  }

  /** Put the cursor on `point` (from pointer_target) and verify it got there; throws otherwise. */
  async function moveTo(point, spec) {
    const tab = { tabId: point.tabId };
    const key = [point.windowId, point.innerWidth, point.innerHeight, point.devicePixelRatio].join('|');
    const element = spec.ref ? { ref: spec.ref } : spec.selector ? { selector: spec.selector } : {};
    for (let attempt = 0; attempt < 2; attempt++) {
      let map = maps.get(key);
      if (!map) {
        // A retry goes slowly from the start: late events may have spoilt the first try.
        const found = await calibrate(tab, point, attempt ? [SLOW_SETTLE_MS] : [SETTLE_MS, SLOW_SETTLE_MS]);
        if (!found) break; // nothing seen anywhere
        map = found.map;
        if (map) maps.set(key, map);
      }
      const d = map && clientToDevice(map, point);
      const seen = d && await probe(tab, d, { element, animate: true, expect: point });
      if (seen && near(seen, point)) {
        if ((spec.ref || spec.selector) && seen.onTarget !== true) {
          throw new Error('Another element is covering the target at that point, so nothing was pressed. Take a new snapshot or screenshot.');
        }
        return;
      }
      maps.delete(key);
      await guard(); // if the user moved the mouse, say so and don't fight them
    }
    throw new Error(NOT_VISIBLE);
  }

  const resolve = (tabId, spec, extra = {}) =>
    call('pointer_target', { tabId, ref: spec.ref, selector: spec.selector, x: spec.x, y: spec.y, ...extra });

  function needTarget(spec, what) {
    if (!spec.ref && !spec.selector && !(typeof spec.x === 'number' && typeof spec.y === 'number')) {
      throw new Error(`${what} needs a ref, selector, or x and y.`);
    }
  }

  async function assertAllowed() {
    const { allowed } = await call('real_input_allowed', {});
    if (!allowed) throw new Error('Real input is turned off. The user can enable "Allow real mouse & keyboard" in the extension popup.');
  }

  async function click({ tabId, button = 'left', double = false, ...spec }) {
    needTarget(spec, 'click');
    const point = await resolve(tabId, spec);
    await moveTo(point, spec);
    await guard();
    await inject('button', { button, action: 'click', count: double ? 2 : 1 });
    return {};
  }

  async function hover({ tabId, ...spec }) {
    needTarget(spec, 'hover');
    await moveTo(await resolve(tabId, spec), spec);
    return {};
  }

  async function drag({ tabId, from, to }) {
    needTarget(from, 'drag "from"');
    needTarget(to, 'drag "to"');
    // Scroll both into view, then read both positions without scrolling again.
    const first = await resolve(tabId, from);
    const tab = first.tabId;
    await resolve(tab, to);
    const a = await resolve(tab, from, { noScroll: true });
    const b = await resolve(tab, to, { noScroll: true });
    // Check the destination before pressing: no verification is possible once a native drag starts.
    await moveTo(b, to);
    const destination = position;
    await moveTo(a, from);
    await guard();
    try {
      await inject('button', { button: 'left', action: 'down' });
      await sleep(100);
      await guard();
      await glide(destination);
      await sleep(100);
      await guard();
    } finally {
      // Always let go, also when the user took over.
      await inject('button', { button: 'left', action: 'up' });
    }
    return {};
  }

  async function scroll({ tabId, notches = 3, ...spec }) {
    await moveTo(await resolve(tabId, spec), spec);
    await guard();
    await inject('wheel', { dy: notches, dx: 0 });
    return {};
  }

  async function assertKeyboard(tabId, editable) {
    await assertAllowed();
    const f = await call('focus_state', { tabId });
    if (!f.appFocused) throw new Error("Firefox doesn't have keyboard focus (another app is active). Click the Firefox window and retry.");
    if (editable && !(f.docHasFocus && f.activeIsEditable)) throw new Error('The focused element is not an editable field.');
  }

  async function type({ tabId, ref, selector, text, clear = false, submit = false }) {
    const bad = untypable(text);
    if (bad.length) throw new Error(`Can't type these characters with the US keyboard layout: ${bad.join(' ')}. Use firefox_type instead.`);
    const spec = { ref, selector };
    const editable = Boolean(ref || selector);
    let tab = tabId;
    if (editable) {
      const point = await resolve(tabId, spec);
      tab = point.tabId;
      await moveTo(point, spec);
      await guard();
      await inject('button', { button: 'left', action: 'click', count: 1 });
      await sleep(100);
      await call('key_watch', { tabId: tab });
    } else if (tabId !== undefined) {
      await call('activate_tab', { tabId });
    }
    let typed = 0;
    let acked = 0; // keydowns the page had counted at the last acknowledgement
    const stopped = () => `stopped after typing ${typed} of ${text.length} characters`;

    // One keystroke: check, send, and (in a page) wait until the page saw it. Never resent:
    // a late duplicate would be worse than stopping.
    async function stroke(cmd, fields, { leavesPage = false } = {}) {
      await assertKeyboard(tab, editable);
      await guard();
      await inject(cmd, fields);
      if (!editable) return;
      const end = Date.now() + ACK_MS;
      for (;;) {
        await sleep(ACK_POLL_MS);
        let trusted;
        try {
          ({ trusted } = await call('key_count', { tabId: tab }));
        } catch (e) {
          if (leavesPage) return;
          throw e;
        }
        if (trusted > acked) { acked = trusted; return; }
        // A new document has no count: Enter submitted the form and the page is gone.
        if (trusted === null && leavesPage) return;
        if (Date.now() >= end) {
          const e = new Error(`A keystroke didn't reach the page, so I ${stopped()}.`);
          e.complete = true;
          throw e;
        }
      }
    }

    try {
      if (clear) {
        for (const combo of ['ctrl+a', 'Delete']) await stroke('key', { combo });
      }
      for (const ch of text) {
        await stroke('type', { text: ch });
        typed++;
      }
      if (submit) await stroke('key', { combo: 'Enter' }, { leavesPage: true });
    } catch (e) {
      throw e.complete ? e : new Error(`${e.message} (${stopped()})`);
    }
    return { typed };
  }

  async function key({ tabId, combo }) {
    if (tabId !== undefined) await call('activate_tab', { tabId });
    await assertKeyboard(tabId, false);
    await guard();
    await inject('key', { combo });
    return {};
  }

  // One real action at a time: there is only one cursor and keyboard.
  const tool = (fn) => (args) => {
    const run = queue.then(async () => {
      await assertAllowed();
      await helper.ensure();
      await awaitHandsOff();
      return fn(args);
    });
    queue = run.catch(() => {});
    return run;
  };

  return { click: tool(click), hover: tool(hover), drag: tool(drag), scroll: tool(scroll), type: tool(type), key: tool(key) };
}
