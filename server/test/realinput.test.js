import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { solveMap, clientToDevice, parseIdle, untypable, gridPoints } from '../realinput.js';

const index = fileURLToPath(new URL('../index.js', import.meta.url));
const fakeHelper = fileURLToPath(new URL('./fake-helper.js', import.meta.url));

// Simulated screen: client = device * SCALE + offset, viewport 1280x720.
const SCALE = 0.0586;
const toClient = (d) => ({ x: Math.round(d.x * SCALE - 300), y: Math.round(d.y * SCALE - 120) });
const VIEW = { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 };
const BUTTON = { x: 900, y: 150 }; // element e1

test('pure math', () => {
  const d1 = { x: 6000, y: 3000 }, d2 = { x: 12000, y: 9000 };
  const map = solveMap(d1, toClient(d1), d2, toClient(d2));
  const back = toClient(clientToDevice(map, BUTTON));
  assert.ok(Math.abs(back.x - BUTTON.x) <= 1 && Math.abs(back.y - BUTTON.y) <= 1);
  assert.equal(solveMap(d1, { x: 5, y: 5 }, d2, { x: 1, y: 9 }), null);
  assert.equal(clientToDevice(map, { x: 5000, y: 0 }), null);
  assert.equal(parseIdle('(uint64 12845,)\n'), 12845);
  assert.equal(parseIdle('42\n'), 42);
  assert.equal(parseIdle('Error: no such name'), null);
  assert.deepEqual(untypable('ok\n\té€é'), ['é', '€']);
  assert.equal(gridPoints().length, 63);
  assert.deepEqual(gridPoints()[0], { x: 16384, y: 16384 });
});

// The simulated screen is read with "cat"; real input itself exists only on Linux.
const screenTest = process.platform === 'win32'
  ? (name, fn) => test(name, { skip: 'the simulated screen needs "cat"; real input is Linux only' }, fn)
  : test;

async function freePort() {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

async function setup(t, opts = {}, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fc-real-'));
  const logFile = join(dir, 'helper.log');
  const commands = () => (existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const state = { covered: false, blind: 0, appFocused: true, allowed: true, mark: 0, focusChecks: 0, onFocus: null, lag: 0, keyWatch: 0, deliver: Infinity, ...opts };
  const idleFile = join(dir, 'idle');
  writeFileSync(idleFile, '100000'); // hands off unless a test says otherwise

  // Like a real device: an event only happens when the position actually changes.
  function pointerLast() {
    let prev = null, seen = null;
    const now = Date.now();
    commands().forEach((c, i) => {
      if (c.cmd !== 'move') return;
      const moved = !prev || prev.x !== c.x || prev.y !== c.y;
      prev = c;
      const p = toClient(c);
      // A lagging page only learns of a move `lag` ms after it happened.
      const fresh = state.lag ? c.t + state.lag >= state.markAt && c.t + state.lag <= now : i >= state.mark;
      if (fresh && moved && !state.covered && i >= state.blind && p.x >= 0 && p.y >= 0 && p.x < VIEW.innerWidth && p.y < VIEW.innerHeight) seen = p;
    });
    if (!seen) return { seen: false };
    return { seen: true, clientX: seen.x, clientY: seen.y, isTrusted: true, onTarget: Math.abs(seen.x - BUTTON.x) < 40 && Math.abs(seen.y - BUTTON.y) < 15 };
  }

  const methods = {
    real_input_allowed: () => ({ allowed: state.allowed }),
    pointer_target: (p) => ({ ...(p.ref ? BUTTON : { x: p.x ?? 640, y: p.y ?? 360 }), ...VIEW, windowId: 1, tabId: 1 }),
    pointer_watch: () => { state.mark = commands().length; state.markAt = Date.now(); return {}; },
    key_watch: () => { state.keyWatch = commands().length; return {}; },
    // Every typed character or key combo is one keydown, up to `deliver` of them.
    key_count: () => ({
      trusted: Math.min(state.deliver, commands().slice(state.keyWatch).reduce(
        (n, c) => n + (c.cmd === 'type' ? c.text.length : c.cmd === 'key' ? 1 : 0), 0)),
    }),
    pointer_last: pointerLast,
    focus_state: () => {
      state.focusChecks++;
      state.onFocus?.(state);
      return { appFocused: state.appFocused, windowFocused: true, docHasFocus: true, activeIsEditable: true };
    },
  };

  const port = await freePort();
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [index], stderr: 'ignore',
    env: {
      ...process.env, FIREFOX_CLAUDE_PORT: String(port), FAKE_HELPER_LOG: logFile,
      FIREFOX_CLAUDE_HELPER_CMD: JSON.stringify([process.execPath, fakeHelper]),
      FIREFOX_CLAUDE_IDLE_CMD: JSON.stringify(['cat', idleFile]), FAKE_IDLE_FILE: idleFile, ...env,
    },
  }));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'moz-extension://test' });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type !== 'call') return;
    ws.send(JSON.stringify({ id: m.id, type: 'result', ok: true, data: methods[m.method](m.params) }));
  });
  await once(ws, 'open');
  await new Promise((r) => setTimeout(r, 100));
  t.after(async () => { ws.close(); await client.close(); rmSync(dir, { recursive: true, force: true }); });

  const run = async (name, args) => {
    const r = await client.callTool({ name: `firefox_real_${name}`, arguments: args });
    return { error: Boolean(r.isError), text: r.content[0].text };
  };
  const of = (cmd) => commands().filter((c) => c.cmd === cmd);
  return { state, run, commands, of, idleFile };
}

screenTest('calibrates, then clicks only after a verified move onto the target', async (t) => {
  const { run, commands, of } = await setup(t);
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.error, false, r.text);
  assert.equal(of('button').length, 1);
  const all = commands();
  const at = all.findIndex((c) => c.cmd === 'button');
  assert.equal(at, all.length - 1);
  const p = toClient(all[at - 1]);
  assert.ok(Math.abs(p.x - BUTTON.x) <= 3 && Math.abs(p.y - BUTTON.y) <= 3, JSON.stringify(p));

  // Cached map: the next click needs only the glide and the verified move.
  const before = of('move').length;
  assert.equal((await run('click', { x: 100, y: 600 })).error, false);
  assert.ok(of('move').length - before <= 10);
  assert.equal(of('button').length, 2);
});

screenTest('covered window: error and no button pressed', async (t) => {
  const { run, of } = await setup(t, { covered: true });
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.error, true);
  assert.match(r.text, /isn't visible under the cursor/);
  assert.ok(of('move').length > 0);
  assert.equal(of('button').length, 0);
});

screenTest('window covered after calibration: cached map is not trusted', async (t) => {
  const { state, run, of } = await setup(t);
  assert.equal((await run('hover', { ref: 'e1' })).error, false);
  state.covered = true;
  assert.equal((await run('click', { ref: 'e1' })).error, true);
  assert.equal(of('button').length, 0);
});

screenTest('element covered by another element: no button pressed', async (t) => {
  // The fake places selectors at the viewport centre, which is not on the element.
  const { run, of } = await setup(t);
  const r = await run('click', { selector: '#hidden-under-overlay' });
  assert.match(r.text, /covering the target/);
  assert.equal(of('button').length, 0);
});

screenTest('typing without OS focus sends nothing', async (t) => {
  const { run, of } = await setup(t, { appFocused: false });
  for (const [name, args] of [['type', { text: 'secret', submit: true, clear: true }], ['key', { combo: 'ctrl+l' }]]) {
    const r = await run(name, args);
    assert.match(r.text, /keyboard focus/);
  }
  assert.equal(of('type').length + of('key').length, 0);
});

screenTest('page typing sends one character at a time, each acknowledged', async (t) => {
  const { run, of } = await setup(t);
  const r = await run('type', { selector: '#name', ref: 'e1', text: 'Hi there!', clear: true, submit: true });
  assert.equal(r.error, false, r.text);
  assert.deepEqual(JSON.parse(r.text), { typed: 9 });
  assert.deepEqual(of('type').map((c) => c.text), [...'Hi there!']);
  assert.deepEqual(of('key').map((c) => c.combo), ['ctrl+a', 'Delete', 'Enter']);
});

screenTest('a keystroke that never reaches the page stops typing, without a retry', async (t) => {
  const { run, of } = await setup(t, { deliver: 3 });
  const r = await run('type', { ref: 'e1', text: 'abcdefgh', submit: true });
  assert.equal(r.text, "A keystroke didn't reach the page, so I stopped after typing 3 of 8 characters.");
  assert.deepEqual(of('type').map((c) => c.text), ['a', 'b', 'c', 'd']);
  assert.equal(of('key').length, 0);
});

screenTest('focus lost mid-text stops with nothing further typed', async (t) => {
  for (const args of [{ ref: 'e1' }, {}]) {
    const { state, run, of } = await setup(t);
    state.onFocus = (s) => { s.appFocused = s.focusChecks <= 3; };
    const r = await run('type', { ...args, text: 'abcdefgh', submit: true });
    assert.match(r.text, /keyboard focus.*stopped after typing 3 of 8/);
    assert.equal(of('type').map((c) => c.text).join(''), 'abc');
    assert.equal(of('key').length, 0);
  }
});

screenTest('user active at the start: refused, nothing sent to the helper', async (t) => {
  const { run, commands, idleFile } = await setup(t);
  writeFileSync(idleFile, '(uint64 5,)');
  const r = await run('click', { ref: 'e1' });
  assert.match(r.text, /You're using the mouse or keyboard right now/);
  assert.equal(commands().length, 0);
});

screenTest('user active mid-drag: the button is released and the drag fails', async (t) => {
  const { run, commands, of } = await setup(t, {}, { FAKE_USER_ON: '{"cmd":"button","action":"down"}' });
  const r = await run('drag', { from: { x: 100, y: 100 }, to: { x: 800, y: 500 } });
  assert.match(r.text, /You moved the mouse or typed, so I stopped/);
  assert.deepEqual(of('button').map((c) => c.action), ['down', 'up']);
  assert.equal(commands().at(-1).action, 'up'); // no further movement
});

// Probes are two moves each; the first grid point the simulated page can see starts the fit.
const onPage = (p) => p.x >= 0 && p.y >= 0 && p.x < VIEW.innerWidth && p.y < VIEW.innerHeight;
const firstSeen = gridPoints().findIndex((d) => onPage(toClient(d)));
const lastMoveOfProbe = (n) => 2 * n; // n counts from 1

for (const [name, nth, opts] of [
  // blind: the page sees nothing for the first 30 moves, so the grid search goes on and on.
  ['in the middle of the grid', 11, { blind: 30 }],
  ['during the second probe', lastMoveOfProbe(firstSeen + 2) - 1, {}],
  ['during the far probe', lastMoveOfProbe(firstSeen + 3) - 1, {}],
]) {
  for (const brief of [false, true]) {
    screenTest(`user ${brief ? 'briefly ' : ''}touches the mouse ${name}: stops at once, nothing pressed`, async (t) => {
      const { run, of } = await setup(t, opts, { FAKE_USER_ON: JSON.stringify({ cmd: 'move', nth, brief }) });
      const r = await run('click', { ref: 'e1' });
      assert.equal(r.text, 'You moved the mouse or typed, so I stopped.');
      assert.ok(of('move').length <= nth + 1, `${of('move').length - nth} moves after the touch`);
      assert.equal(of('button').length, 0);
    });
  }
}

screenTest('brief touch while dragging: stops at once and releases the button', async (t) => {
  // Find the first move made with the button down in an untouched drag.
  const args = { from: { x: 100, y: 100 }, to: { x: 800, y: 500 } };
  const clean = await setup(t);
  assert.equal((await clean.run('drag', args)).error, false);
  const all = clean.commands();
  const down = all.findIndex((c) => c.action === 'down');
  const nth = all.slice(0, down).filter((c) => c.cmd === 'move').length + 2;

  const { run, commands } = await setup(t, {}, { FAKE_USER_ON: JSON.stringify({ cmd: 'move', nth, brief: true }) });
  const r = await run('drag', args);
  assert.equal(r.text, 'You moved the mouse or typed, so I stopped.');
  const sent = commands();
  const touch = sent.indexOf(sent.filter((c) => c.cmd === 'move')[nth - 1]);
  assert.deepEqual(sent.slice(touch + 1).map((c) => c.action), ['up']);
});

screenTest('the live test can tell its own input from the user\'s', async () => {
  const { userTouched } = await import('../realinput.js');
  const at = 1_000_000;
  const since = at - 60_000; // test started, or our last real input returned, a minute ago
  assert.equal(userTouched({ ms: 200_000, at }, since), false); // away all along
  assert.equal(userTouched({ ms: 60_000, at }, since), false);  // that input was ours
  assert.equal(userTouched({ ms: 8_000, at }, since), true);    // touched, then paused
  assert.equal(userTouched({ ms: 0, at }, since), true);
  assert.equal(userTouched({ ms: 10, at }, at + 500), false);   // still inside the launch grace
  assert.equal(userTouched(null, since), true);                 // can't tell: don't move the mouse
});

screenTest('user active mid-typing: typing stops', async (t) => {
  const { run, of } = await setup(t, {}, { FAKE_USER_ON: '{"cmd":"type","nth":3}' });
  const r = await run('type', { ref: 'e1', text: 'abcdefgh', submit: true });
  assert.match(r.text, /You moved the mouse or typed.*stopped after typing 3 of 8/);
  assert.equal(of('type').length, 3);
  assert.equal(of('key').length, 0);
});

// An idle monitor that only ever sees the helper's events, each `late` ms after it happened.
const ownEventsOnly = (late) => JSON.stringify([process.execPath, '-e', `const fs = require('fs');
  let noted = [0];
  try { noted = fs.readFileSync(process.env.FAKE_HELPER_LOG, 'utf8').trim().split('\\n').map((l) => JSON.parse(l).t + ${late}); } catch {}
  console.log(Date.now() - Math.max(0, ...noted.filter((t) => t <= Date.now())));`]);

for (const [name, late] of [['', 0], [', also when a busy desktop notes them late', 45]]) {
  screenTest(`our own events do not count as user activity${name}`, async (t) => {
    const { run } = await setup(t, {}, { FIREFOX_CLAUDE_IDLE_CMD: ownEventsOnly(late) });
    for (const [tool, args] of [['type', { ref: 'e1', text: 'ab' }], ['drag', { from: { x: 100, y: 100 }, to: { x: 800, y: 500 } }], ['key', { combo: 'Escape' }]]) {
      const r = await run(tool, args);
      assert.equal(r.error, false, r.text);
    }
  });
}

screenTest('idle monitor unavailable: the guard is skipped', async (t) => {
  const { run, of } = await setup(t, {}, { FIREFOX_CLAUDE_IDLE_CMD: '["/nonexistent/idle"]' });
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.error, false, r.text);
  assert.equal(of('button').length, 1);
});

screenTest('lagging page: the final verification waits for the late event', async (t) => {
  const { state, run, of } = await setup(t);
  assert.equal((await run('hover', { x: 100, y: 600 })).error, false);
  const before = of('move').length;
  state.lag = 150;
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.error, false, r.text);
  assert.ok(of('move').length - before <= 10, 'recalibrated');
  assert.equal(of('button').length, 1);
});

screenTest('page lagging during calibration: the slow pass recovers', async (t) => {
  const { run, of } = await setup(t, { lag: 80 });
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.error, false, r.text);
  assert.equal(of('button').length, 1);
});

screenTest('refuses when real input is switched off', async (t) => {
  const { run, commands } = await setup(t, { allowed: false });
  for (const [name, args] of [['click', { ref: 'e1' }], ['type', { text: 'x' }], ['key', { combo: 'Escape' }], ['scroll', {}]]) {
    assert.match((await run(name, args)).text, /turned off/);
  }
  assert.equal(commands().length, 0);
});

screenTest('helper that is not ready surfaces its error', async (t) => {
  const { run } = await setup(t, {}, { FAKE_HELPER_NOT_READY: '1' });
  for (let i = 0; i < 2; i++) assert.match((await run('key', { combo: 'Escape' })).text, /No access to \/dev\/uinput.*setup-real-input/);
});

screenTest('drag and scroll', async (t) => {
  const { run, commands, of } = await setup(t);
  let r = await run('drag', { from: { x: 100, y: 100 }, to: { x: 800, y: 500 } });
  assert.equal(r.error, false, r.text);
  assert.deepEqual(of('button').map((c) => c.action), ['down', 'up']);
  const all = commands();
  const up = all.findIndex((c) => c.action === 'up');
  const p = toClient(all[up - 1]);
  assert.ok(Math.abs(p.x - 800) <= 3 && Math.abs(p.y - 500) <= 3);
  r = await run('scroll', { notches: -2 });
  assert.equal(r.error, false, r.text);
  assert.equal(of('wheel')[0].dy, -2);
});
