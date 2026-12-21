import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { z } from 'zod';

const src = (name) => fs.readFileSync(new URL(`../../extension/features/${name}`, import.meta.url), 'utf8');

// Load page-hooks.js into a fake page. `top: false` makes it an iframe.
function loadHooks({ top = true } = {}) {
  let now = 1000;
  const sent = [];
  const native = [];
  const listeners = {};
  let onMessage;
  const page = {
    console: {},
    alert: (...a) => { native.push(['alert', ...a]); },
    confirm: (...a) => { native.push(['confirm', ...a]); return true; },
    prompt: (...a) => { native.push(['prompt', ...a]); return 'typed by user'; },
  };
  for (const n of ['log', 'info', 'warn', 'error', 'debug', 'assert']) page.console[n] = (...a) => { native.push([n, ...a]); };
  const window = { wrappedJSObject: page, addEventListener: (t, f) => { listeners[t] = f; } };
  window.top = top ? window : {};
  vm.runInNewContext(src('page-hooks.js'), {
    window,
    location: { href: 'https://frame.example/' },
    Date: { now: () => now },
    exportFunction: (fn, scope, { defineAs }) => { (scope === window ? page : scope)[defineAs] = fn; },
    browser: { runtime: {
      sendMessage: async (m) => { sent.push(m); return undefined; },
      onMessage: { addListener: (f) => { onMessage = f; } },
    } },
  });
  return {
    page, native, listeners,
    hooks: window.__claudeHooks,
    dialogs: () => sent.filter((m) => m.claudeHooks === 'dialog').map((m) => m.record),
    message: (m) => onMessage(m),
    advance: (ms) => { now += ms; },
  };
}

test('console calls are recorded and still reach the original', () => {
  const h = loadHooks();
  for (const n of ['log', 'info', 'warn', 'error', 'debug']) h.page.console[n](n + ' msg', 1);
  h.page.console.assert(true, 'fine');
  h.page.console.assert(false, 'broken');
  const { entries } = h.hooks.read();
  assert.deepEqual(Array.from(entries, (e) => e.level), ['log', 'info', 'warn', 'error', 'debug', 'error']);
  assert.equal(entries[0].text, 'log msg 1');
  assert.equal(entries.at(-1).text, 'Assertion failed: broken');
  assert.equal(h.native.length, 7);
});

test('formatting is shallow, bounded and never throws', () => {
  const h = loadHooks();
  const circular = { name: 'x' };
  circular.self = circular;
  const hostile = new Proxy({}, { ownKeys() { throw new Error('no'); }, get() { throw new Error('no'); } });
  h.page.console.log(circular);
  h.page.console.log('a'.repeat(1e6));
  h.page.console.log(new Uint8Array(1e6), Array.from({ length: 1e5 }, (_, i) => i));
  h.page.console.log(hostile);
  h.page.console.log('%s=%d %c!', 'n', 5, 'color: red');
  h.page.console.log(null, undefined, 10n, Symbol('s'), () => {});
  h.page.console.log(new TypeError('bad'));
  const t = Array.from(h.hooks.read().entries, (e) => e.text);
  assert.equal(t[0], '{name: "x", self: [Object]}');
  assert.equal(t[1].length, 2000);
  assert.ok(t[2].startsWith('[Uint8Array] [0, 1, 2') && t[2].includes('100000 items'));
  assert.equal(t[3], '[unreadable]');
  assert.equal(t[4], 'n=5 !');
  assert.equal(t[5], 'null undefined 10 Symbol(s) [function]');
  assert.ok(t[6].startsWith('TypeError: bad'));
});

test('ring buffer keeps the last 500; read(true) clears', () => {
  const h = loadHooks();
  for (let i = 0; i < 620; i++) h.page.console.log(i);
  const { entries } = h.hooks.read(true);
  assert.equal(entries.length, 500);
  assert.equal(entries[0].text, '120');
  assert.equal(h.hooks.read().entries.length, 0);
});

test('uncaught errors and rejections are recorded', () => {
  const h = loadHooks();
  h.listeners.error({ message: 'Error: boom', filename: 'a.js', lineno: 3, colno: 4 });
  h.listeners.unhandledrejection({ reason: new Error('nope') });
  const [a, b] = h.hooks.read().entries;
  assert.equal(a.source, 'uncaught a.js:3:4');
  assert.equal(a.level, 'error');
  assert.match(b.text, /^Unhandled promise rejection: Error: nope/);
  assert.equal(b.source, 'unhandledrejection');
});

test('dialogs are native unless Claude is active', () => {
  const h = loadHooks();
  assert.equal(h.page.confirm('q'), true);
  assert.equal(h.page.prompt('p', 'd'), 'typed by user');
  h.message({ claudeHooks: 'active', ms: 5000 });
  assert.equal(h.page.confirm('delete?'), false);
  assert.equal(h.page.prompt('name?'), null);
  assert.equal(h.page.alert('hi'), undefined);
  h.advance(5001);
  assert.equal(h.page.confirm('later'), true);
  assert.deepEqual(h.native.map((c) => c[1]), ['q', 'p', 'later']);
  assert.deepEqual(Array.from(h.dialogs(), (d) => [d.type, d.message, d.answer]), [
    ['confirm', 'delete?', false], ['prompt', 'name?', null], ['alert', 'hi', 'dismissed'],
  ]);
});

test('a dialog answer is used once and expires', () => {
  const h = loadHooks();
  const active = () => h.message({ claudeHooks: 'active', ms: 1e6 });
  active();
  h.message({ claudeHooks: 'answer', accept: true });
  assert.equal(h.page.confirm('a'), true);
  assert.equal(h.page.confirm('b'), false);
  h.message({ claudeHooks: 'answer', accept: true, text: 'bob' });
  assert.equal(h.page.prompt('c'), 'bob');
  h.message({ claudeHooks: 'answer', accept: true });
  assert.equal(h.page.prompt('d', 'default'), 'default');
  h.message({ claudeHooks: 'answer', accept: true });
  h.advance(30001);
  assert.equal(h.page.confirm('e'), false);
});

test('an iframe never takes the answer', () => {
  const h = loadHooks({ top: false });
  h.message({ claudeHooks: 'active', ms: 5000 });
  h.message({ claudeHooks: 'answer', accept: true });
  assert.equal(h.page.confirm('x'), false);
  assert.equal(h.dialogs()[0].frame, 'https://frame.example/');
});

test('console_logs merges frames and filters', async () => {
  let methods;
  const frames = [
    { top: true, url: 'https://a/', entries: [{ level: 'log', text: 'one', time: 2 }, { level: 'error', text: 'two', time: 4 }] },
    null,
    { top: false, url: 'https://b/', entries: [{ level: 'log', text: 'framed', time: 3 }] },
  ];
  vm.runInNewContext(src('console.js'), {
    registerMethods: (m) => { methods = m; },
    resolveTabId: async () => 1,
    getTab: async () => ({ url: 'https://a/' }),
    browser: { tabs: { executeScript: async () => frames } },
  });
  const all = await methods.console_logs({});
  assert.deepEqual(Array.from(all.entries, (e) => e.text), ['one', 'framed', 'two']);
  assert.equal(all.entries[1].frame, 'https://b/');
  assert.equal(all.entries[0].frame, undefined);
  assert.equal(all.entries[0].time, new Date(2).toISOString());
  assert.deepEqual(Array.from((await methods.console_logs({ level: 'log', limit: 1 })).entries, (e) => e.text), ['framed']);
  assert.deepEqual(Array.from((await methods.console_logs({ pattern: 'wo' })).entries, (e) => e.text), ['two']);
  await assert.rejects(methods.console_logs({ level: 'loud' }), /level must be/);
});

test('a page that asks until it hears "yes" gets the real dialog in the end', () => {
  const h = loadHooks();
  h.message({ claudeHooks: 'active', ms: 1e6 });
  let refused = 0;
  while (!h.page.confirm('Agree?')) assert.ok(++refused < 1000, 'endless loop');
  assert.equal(refused, 20);
  assert.equal(h.native.length, 1);
  h.advance(2001);
  assert.equal(h.page.confirm('Later?'), false); // automatic again
});

// dialogs.js with a fake browser. `allowed`: whether the user allowed the site.
function loadDialogs({ allowed = true } = {}) {
  const events = [];
  const methods = {};
  let hook;
  let onMessage;
  const on = () => ({ addListener() {}, removeListener() {} });
  vm.runInNewContext(src('dialogs.js'), {
    URL, setTimeout, clearTimeout,
    browser: {
      tabs: { onUpdated: on(), onRemoved: on(), sendMessage: async () => {} },
      webRequest: { onBeforeRequest: on() },
      runtime: { onMessage: { addListener: (f) => { onMessage = f; } } },
    },
    resolveTabId: async (p) => p.tabId ?? 1,
    getTab: async () => ({ url: 'https://a.test/' }),
    waitComplete: async () => {},
    addBeforeHook: (f) => { hook = f; },
    registerMethods: (m) => Object.assign(methods, m),
    sendEvent: (event, data) => events.push({ event, ...data }),
    claudeSites: { readable: async (url) => allowed && url.startsWith('https://a.test/') },
  });
  const sender = { tab: { id: 1, url: 'https://a.test/' } };
  return { events, methods, sender, before: (method, params = {}) => hook(method, params), send: (msg) => onMessage(msg, sender) };
}

test('only acting on a page counts as using it', async () => {
  const d = loadDialogs();
  const active = async () => (await d.send({ claudeHooks: 'hello' })).activeMs > 0;
  for (const m of ['get_text', 'snapshot', 'screenshot', 'capture_info', 'gif_frame', 'network_requests', 'list_tabs']) {
    await d.before(m);
    assert.equal(await active(), false, m);
  }
  await d.before('click');
  assert.equal(await active(), true);
});

test('an answered dialog is reported; its text only for an allowed site', async () => {
  for (const allowed of [true, false]) {
    const d = loadDialogs({ allowed });
    d.send({ claudeHooks: 'dialog', record: { type: 'confirm', message: 'Delete?', answer: false, time: 1 } });
    await new Promise((r) => setImmediate(r));
    assert.equal(d.events.length, 1);
    const { event, tabId, type, answer, message } = d.events[0];
    assert.deepEqual([event, tabId, type, answer], ['dialog', 1, 'confirm', false]);
    if (allowed) assert.equal(message, 'Delete?');
    else assert.match(message, /hidden/);
  }
});

test("firefox_dialogs doesn't show one site's text on another site", async () => {
  const d = loadDialogs();
  const show = (message, url) => {
    d.sender.tab.url = url;
    d.send({ claudeHooks: 'dialog', record: { type: 'confirm', message, answer: false, time: 1, frame: url } });
  };
  show('balance 123?', 'https://bank.test/');
  show('ok?', 'https://a.test/'); // the same tab, later
  const { dialogs } = await d.methods.dialogs({});
  assert.equal(dialogs.length, 2);
  assert.ok(!JSON.stringify(dialogs).includes('123') && !JSON.stringify(dialogs).includes('bank'), JSON.stringify(dialogs));
  assert.equal(dialogs[1].message, 'ok?');
  assert.ok(!('page' in dialogs[1]));
});

test('tool results mention answered dialogs once', async () => {
  const { default: register } = await import('../tools/dialogs.js');
  let emit;
  let extra;
  register({ tool() {}, z, onEvent: (event, fn) => { assert.equal(event, 'dialog'); emit = fn; }, addToResult: (fn) => { extra = fn; } });
  assert.deepEqual(await extra('click'), {});
  const popup = (over) => ({ tabId: 1, type: 'confirm', message: 'Delete?', answer: false, ...over });

  const clicked = extra('click'); // the report arrives while the click is being finished
  emit(popup());
  const first = await clicked;
  assert.deepEqual(first.popups, [popup()]);
  assert.match(first.popupsNote, /firefox_dialog_answer/);
  assert.deepEqual(await extra('get_text'), {});

  emit(popup({ answer: true }));
  assert.deepEqual(await extra('click'), { popups: [popup({ answer: true })] }); // nothing was refused
  emit(popup());
  assert.deepEqual(await extra('dialogs'), {}); // listed by the tool itself
  assert.deepEqual(await extra('click'), {});
  for (let i = 0; i < 50; i++) emit(popup({ message: String(i) }));
  const many = (await extra('click')).popups;
  assert.deepEqual([many.length, many[0].message, many.at(-1).message], [20, '30', '49']);
});
