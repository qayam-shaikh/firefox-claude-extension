import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { createBidi } from '../bidi.js';
import register, { keyActions, typingBatches } from '../tools/input.js';

// A pretend Firefox BiDi server. `marker` is what one page currently carries.
async function fakeFirefox(t, { taken = false } = {}) {
  const fake = { received: [], marker: null, fail: null, headers: null };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  wss.on('connection', (ws, req) => {
    fake.headers = req.headers;
    ws.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw);
      fake.received.push({ method, params });
      const ok = (result = {}) => ws.send(JSON.stringify({ type: 'success', id, result }));
      const fail = (error, message) => ws.send(JSON.stringify({ type: 'error', id, error, message }));
      if (method === 'session.new' && taken) return fail('session not created', 'Maximum number of active sessions');
      if (fake.fail === method) return fail('unknown error', 'boom');
      if (method === 'browsingContext.getTree') return ok({ contexts: [{ context: 'chrome', url: 'about:config' }, { context: 'a', url: 'https://a.example/' }, { context: 'b', url: 'https://b.example/' }] });
      if (method === 'script.callFunction') {
        const hit = params.target.context === 'b' && params.arguments[0].value === fake.marker;
        if (hit) fake.marker = null;
        return ok({ type: 'success', result: { type: 'boolean', value: hit } });
      }
      return ok();
    });
  });
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  fake.port = wss.address().port;
  fake.methods = () => fake.received.map((r) => r.method);
  fake.performed = () => fake.received.filter((r) => r.method === 'input.performActions');
  return fake;
}

// The input tools with a fake extension behind them.
function setup(fake, { info = {}, port = fake.port } = {}) {
  const tools = {};
  const calls = [];
  let n = 0;
  const call = async (method, params) => {
    calls.push({ method, params });
    if (method !== 'bidi_mark') return { from: method };
    const marker = `m${++n}`;
    fake.marker = marker;
    const base = { marker, tabId: 3, docId: 'd1', width: 800, height: 600, kind: 'line', point: { x: 10, y: 20 }, from: { x: 1, y: 1 }, to: { x: 81, y: 41 } };
    return { ...base, ...(typeof info === 'function' ? info(params, n, fake) : info) };
  };
  const bidi = createBidi({ port });
  register({ tool: (name, _d, shape, handler = (a) => call(name, a)) => { tools[name] = { shape, handler }; }, call, z, bidi, log: () => {} });
  return { run: (name, args = {}) => tools[name].handler(args), tools, calls, bidi };
}

test('marker flow: mark, find the context, click there once', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, calls, bidi } = setup(fake);
  assert.deepEqual(await run('click', { tabId: 7, ref: 'e1' }), { mode: 'trusted' });
  assert.deepEqual(calls, [{ method: 'bidi_mark', params: { tabId: 7, ref: 'e1', action: 'click' } }]);
  assert.equal(fake.headers.origin, undefined);
  assert.equal(fake.headers.host, `127.0.0.1:${fake.port}`);
  const session = fake.received[0];
  assert.equal(session.method, 'session.new');
  assert.equal(session.params.capabilities.alwaysMatch.unhandledPromptBehavior.default, 'ignore');
  // privileged pages are never touched, the marker is passed as an argument, not as code
  const evals = fake.received.filter((r) => r.method === 'script.callFunction');
  assert.deepEqual(evals.map((e) => e.params.target.context), ['a', 'b']);
  assert.ok(!evals[0].params.functionDeclaration.includes('m1'));
  assert.equal(fake.performed().length, 1);
  assert.equal(fake.performed()[0].params.context, 'b');
  assert.deepEqual(fake.performed()[0].params.actions[0].actions.map((a) => a.type), ['pointerMove', 'pointerDown', 'pointerUp']);
  bidi.close();
});

test('no BiDi: auto uses dom unchanged, trusted explains how to enable it', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, calls } = setup(fake, { port: 1 });
  assert.deepEqual(await run('click', { ref: 'e1' }), { from: 'click', mode: 'dom' });
  assert.deepEqual(await run('hover', { x: 1, y: 2, mode: 'auto' }), { from: 'hover', mode: 'dom' });
  await assert.rejects(run('type', { ref: 'e1', text: 'a', mode: 'trusted' }), /enable-trusted-input\.sh/);
  assert.deepEqual(calls.map((c) => c.method), ['click', 'hover']);
  assert.deepEqual(calls[0].params, { ref: 'e1' });
});

test('unavailability is cached and rechecked later', async () => {
  let clock = 0;
  const bidi = createBidi({ port: 1, now: () => clock });
  const first = await bidi.connect().catch((e) => e);
  assert.equal(await bidi.connect().catch((e) => e), first);
  clock = 10001;
  assert.notEqual(await bidi.connect().catch((e) => e), first);
});

test('mode dom never touches BiDi', async (t) => {
  const fake = await fakeFirefox(t);
  const { run } = setup(fake);
  assert.equal((await run('drag', { from: { ref: 'e1' }, to: { ref: 'e2' }, mode: 'dom' })).mode, 'dom');
  assert.equal((await run('scroll', { ref: 'e1' })).mode, 'dom'); // scroll into view is not an input event
  assert.deepEqual(fake.received, []);
});

test('session taken: clear error for trusted, dom with a note for auto', async (t) => {
  const fake = await fakeFirefox(t, { taken: true });
  const { run } = setup(fake);
  await assert.rejects(run('click', { ref: 'e1', mode: 'trusted' }), /taken: another program/);
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.mode, 'dom');
  assert.match(r.note, /taken/);
});

test('a failure after input started is reported, released and never repeated', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, calls, bidi } = setup(fake);
  fake.fail = 'input.performActions';
  await assert.rejects(run('click', { ref: 'e1' }), /not repeated/);
  assert.equal(fake.performed().length, 1);
  assert.ok(fake.methods().includes('input.releaseActions'));
  assert.ok(!calls.some((c) => c.method === 'click'), 'must not fall back to dom');
  bidi.close();
});

test('a missing marker fails without input or fallback', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, calls, bidi } = setup(fake, { info: (p, n, f) => { f.marker = null; return {}; } });
  await assert.rejects(run('click', { ref: 'e1' }), /navigated or reloaded/);
  assert.equal(fake.performed().length, 0);
  assert.deepEqual(calls.map((c) => c.method), ['bidi_mark']);
  bidi.close();
});

test('a refusal from the extension reaches the caller and sends nothing', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, bidi } = setup(fake, { info: () => { throw new Error('Not allowed on this site.'); } });
  await assert.rejects(run('press_key', { key: 'Enter' }), /Not allowed/);
  assert.equal(fake.performed().length, 0);
  bidi.close();
});

test('covered target: nothing is pressed; auto falls back with a note', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, bidi } = setup(fake, { info: { point: { x: 1, y: 1, blocked: 'the element is covered by another element' } } });
  const r = await run('click', { ref: 'e1' });
  assert.equal(r.mode, 'dom');
  assert.match(r.note, /covered/);
  await assert.rejects(run('click', { ref: 'e1', mode: 'trusted' }), /covered/);
  assert.equal(fake.performed().length, 0);
  bidi.close();
});

test('HTML5 drags, hidden-tab scrolls and native pickers never go through BiDi', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, bidi } = setup(fake, { info: { hidden: true, point: { x: 1, y: 1, picker: true }, from: { x: 1, y: 1, draggable: true } } });
  for (const [name, args] of [['drag', { from: { ref: 'e1' }, to: { ref: 'e2' } }], ['scroll', { dy: 100 }], ['click', { ref: 'e1' }]]) {
    assert.equal((await run(name, args)).mode, 'dom', name);
    await assert.rejects(run(name, { ...args, mode: 'trusted' }), /mode "dom"/, name);
  }
  assert.equal(fake.performed().length, 0);
  bidi.close();
});

test('type: click, then one mark per key batch', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, calls, bidi } = setup(fake);
  await run('type', { ref: 'e1', text: 'x'.repeat(120), clear: true, submit: true });
  const performed = fake.performed();
  // click, Delete, 50+50+20 characters, Enter
  assert.equal(performed.length, 6);
  assert.equal(calls.filter((c) => c.method === 'bidi_mark').length, performed.length);
  assert.equal(calls[1].params.caret, 'all');
  assert.ok(calls.slice(1).every((c) => c.params.tabId === 3), 'later marks stay on the first tab');
  assert.equal(performed[1].params.actions[0].actions[0].value, '\uE017');
  assert.equal(performed.at(-1).params.actions[0].actions[0].value, '\uE006');
  bidi.close();
});

test('type stops when the page is replaced between batches', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, bidi } = setup(fake, { info: (p, n) => ({ docId: n > 2 ? 'other' : 'd1' }) });
  await assert.rejects(run('type', { ref: 'e1', text: 'x'.repeat(120) }), /page changed while typing/);
  assert.equal(fake.performed().length, 2); // the click and the first batch
  bidi.close();
});

test('newlines in a single-line field are left to the dom path', async (t) => {
  const fake = await fakeFirefox(t);
  const { run, bidi } = setup(fake);
  assert.equal((await run('type', { ref: 'e1', text: 'a\nb' })).mode, 'dom');
  assert.equal(fake.performed().length, 0);
  bidi.close();
});

test('typingBatches: one action per grapheme, shift+Enter for newlines', () => {
  const [batch] = typingBatches('é👨‍👩‍👧\r\n');
  assert.deepEqual(batch.filter((a) => a.type === 'keyDown').map((a) => a.value), ['é', '👨‍👩‍👧', '\uE008', '\uE006']);
  assert.throws(() => typingBatches('a\tb'), /tab or control/);
  assert.throws(() => typingBatches('a\uE009'), /tab or control/);
});

test('keyActions: names, combos and the paste block', () => {
  const values = (k) => keyActions(k).map((a) => `${a.type === 'keyDown' ? '+' : '-'}${a.value}`);
  assert.deepEqual(values('ctrl+a'), ['+\uE009', '+a', '-a', '-\uE009']);
  assert.deepEqual(values('Escape'), ['+\uE00C', '-\uE00C']);
  assert.deepEqual(values('shift+a'), ['+\uE008', '+A', '-A', '-\uE008']);
  assert.deepEqual(values('ctrl++'), ['+\uE009', '++', '-+', '-\uE009']);
  for (const k of ['ctrl+v', 'ctrl+shift+V', 'shift+Insert', 'meta+v']) assert.throws(() => keyActions(k), /clipboard/, k);
  assert.throws(() => keyActions('Banana'), /Unknown key/);
});

test('the session is ended when the process exits', async (t) => {
  const fake = await fakeFirefox(t);
  const module = fileURLToPath(new URL('../bidi.js', import.meta.url));
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
    `const { sharedBidi } = await import(${JSON.stringify(module)}); await sharedBidi().connect(); process.exit(0);`],
  { env: { ...process.env, FIREFOX_CLAUDE_BIDI_PORT: String(fake.port) } });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(fake.methods(), ['session.new', 'session.end']);
});
