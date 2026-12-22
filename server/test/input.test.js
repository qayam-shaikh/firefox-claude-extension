// press_key, click and scroll: key parsing on both sides, trusted actions and refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { z } from 'zod';
import register, { clickActions, keyActions } from '../tools/input.js';

// The content script's parser, loaded without a page.
function contentParser() {
  const window = {};
  const nothing = () => ({ getContext: () => null });
  vm.runInNewContext(readFileSync(new URL('../../extension/features/keys.content.js', import.meta.url), 'utf8'),
    { window, document: { createElement: nothing }, Intl, __claudeRegister: () => {} });
  return (combo) => window.__claudeParseKey(combo);
}

// The tools with a fake extension and a fake BiDi connection.
function setup({ available = true, data = {} } = {}) {
  const tools = {};
  const calls = [];
  const sent = [];
  const call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'bidi_mark') return { marker: 'm', tabId: 3, width: 800, height: 600, point: { x: 10, y: 20 } };
    return { ...data };
  };
  const bidi = {
    connect: async () => { if (!available) throw new Error('no BiDi'); },
    send: async (method, params) => {
      sent.push({ method, params });
      if (method === 'browsingContext.getTree') return { contexts: [{ context: 'a', url: 'https://a.example/' }] };
      if (method === 'script.callFunction') return { result: { value: true } };
      return {};
    },
  };
  register({
    tool: (name, description, shape, handler = (a) => call(name, a)) => { tools[name] = { description, shape, handler }; },
    call, z, bidi, log: () => {},
  });
  const run = (name, args = {}) => tools[name].handler(z.object(tools[name].shape).parse(args));
  const performed = () => sent.filter((s) => s.method === 'input.performActions').map((s) => s.params.actions);
  return { run, calls, performed, tools };
}

const NAMES = ['Enter', 'return', 'ESC', 'escape', 'Tab', 'backspace', 'delete', 'Del', 'insert', 'space', 'up', 'down', 'left', 'right',
  'ArrowUp', 'arrowdown', 'ArrowLeft', 'ARROWRIGHT', 'PageUp', 'pagedown', 'Home', 'end', 'F1', 'f12', 'a', 'Z', '7', '+', 'é', '👨‍👩‍👧',
  'ctrl', 'Shift', 'alt', 'meta', 'super', 'cmd', 'control'];

test('both parsers accept the same key and modifier names', () => {
  const parse = contentParser();
  for (const name of NAMES) {
    assert.doesNotThrow(() => keyActions(name), name);
    assert.doesNotThrow(() => parse(name), name);
    for (const mod of ['ctrl', 'CONTROL', 'shift', 'Alt', 'meta', 'super', 'cmd']) {
      // Clipboard combos parse, and are then refused on purpose.
      try { keyActions(`${mod}+${name}`); } catch (e) { assert.match(e.message, /Pasting is blocked|Copy and cut are blocked/, `${mod}+${name}`); }
      assert.doesNotThrow(() => parse(`${mod}+${name}`), `${mod}+${name}`);
    }
  }
});

test('both parsers refuse unknown names and say what is allowed', () => {
  const parse = contentParser();
  for (const reader of [keyActions, parse]) {
    for (const bad of ['Banana', 'F13', 'constructor', 'toString', 'ctrl+Nope']) assert.throws(() => reader(bad), /Unknown key.*Enter, Escape, Tab/, bad);
    for (const bad of ['hyper+a', 'constructor+a', 'ctrl++a']) assert.throws(() => reader(bad), /Unknown modifier.*ctrl, shift, alt or meta/, bad);
  }
});

test('content parser: key, code and keyCode', () => {
  const parse = contentParser();
  const main = (combo) => Object.values(JSON.parse(JSON.stringify(parse(combo).main))).slice(0, 3);
  assert.deepEqual(main('return'), ['Enter', 'Enter', 13]);
  assert.deepEqual(main('shift+a'), ['A', 'KeyA', 65]);
  assert.deepEqual(main('shift+1'), ['!', 'Digit1', 49]);
  assert.deepEqual(main(';'), [';', 'Semicolon', 59]);
  assert.deepEqual(main('ctrl++'), ['+', 'Equal', 61]);
  assert.equal(parse('ctrl+shift').main, null);
});

test('keyActions: Enter is the main Enter key, repeat keeps the modifiers down', () => {
  const values = (...a) => keyActions(...a).map((x) => `${x.type === 'keyDown' ? '+' : '-'}${x.value}`);
  assert.deepEqual(values('Enter'), ['+\uE006', '-\uE006']);
  assert.deepEqual(values('return'), values('enter'));
  assert.deepEqual(values('del'), values('delete'));
  assert.deepEqual(values('up'), values('ArrowUp'));
  assert.deepEqual(values('shift+Tab', 2), ['+\uE008', '+\uE004', '-\uE004', '+\uE004', '-\uE004', '-\uE008']);
});

test('clickActions: count and held modifiers line up tick by tick', () => {
  const point = { x: 1, y: 2 };
  const [plain] = clickActions(point, 2);
  assert.deepEqual(plain.actions.map((a) => a.type), ['pointerMove', 'pointerDown', 'pointerUp', 'pointerDown', 'pointerUp']);
  const [keys, pointer] = clickActions(point, 1, ['ctrl', 'shift']);
  assert.equal(keys.type, 'key');
  assert.deepEqual(keys.actions.map((a) => a.type), ['keyDown', 'keyDown', 'pause', 'pause', 'pause', 'keyUp', 'keyUp']);
  assert.deepEqual(pointer.actions.map((a) => a.type), ['pause', 'pause', 'pointerMove', 'pointerDown', 'pointerUp']);
  assert.deepEqual(keys.actions.filter((a) => a.value).map((a) => a.value), ['\uE009', '\uE008', '\uE008', '\uE009']);
});

test('trusted click passes count and modifiers to BiDi', async () => {
  const { run, performed, calls } = setup();
  assert.deepEqual(await run('click', { ref: 'e1', count: 3, modifiers: ['alt'] }), { mode: 'trusted' });
  assert.deepEqual(performed(), [clickActions({ x: 10, y: 20 }, 3, ['alt'])]);
  assert.deepEqual(calls[0].params, { ref: 'e1', action: 'click' });
});

test('right and middle clicks never go through BiDi', async () => {
  const { run, performed, calls } = setup({ data: { note: 'from the page.' } });
  for (const button of ['right', 'middle']) {
    await assert.rejects(run('click', { ref: 'e1', button, mode: 'trusted' }), new RegExp(`trusted ${button} click.*mode "dom"`));
    const r = await run('click', { ref: 'e1', button });
    assert.equal(r.mode, 'dom');
    assert.match(r.note, /trusted .* click .* from the page\./, 'both notes are kept');
  }
  assert.deepEqual(performed(), []);
  assert.deepEqual(calls.map((c) => c.method), ['click', 'click']);
  assert.equal(calls[0].params.button, 'right');
});

test('without BiDi the new parameters reach the extension', async () => {
  const { run, calls } = setup({ available: false });
  await run('click', { ref: 'e1', button: 'middle', count: 2, modifiers: ['ctrl'] });
  await run('press_key', { key: 'Tab', repeat: 4 });
  await run('scroll', { selector: '#a', dx: 5 });
  assert.deepEqual(calls.map((c) => [c.method, c.params]), [
    ['click', { ref: 'e1', button: 'middle', count: 2, modifiers: ['ctrl'] }],
    ['press_key', { key: 'Tab', repeat: 4 }],
    ['scroll', { selector: '#a', dx: 5 }],
  ]);
});

test('out-of-range values are rejected by the schemas', () => {
  const { run } = setup();
  for (const [name, args] of [['click', { count: 4 }], ['click', { button: 'back' }], ['click', { modifiers: ['hyper'] }],
    ['press_key', { key: 'a', repeat: 0 }], ['press_key', { key: 'a', repeat: 101 }], ['press_key', { key: 'a', repeat: 1.5 }]]) {
    assert.throws(() => run(name, args), z.ZodError, JSON.stringify(args));
  }
});

test('trusted press_key: repeat is one action list; refusals send nothing', async () => {
  const { run, performed } = setup();
  await run('press_key', { key: 'ArrowDown', repeat: 3 });
  assert.equal(performed()[0][0].actions.length, 6);
  await assert.rejects(run('press_key', { key: 'ctrl+v', mode: 'trusted' }), /clipboard/);
  await assert.rejects(run('press_key', { key: 'Banana', mode: 'trusted' }), /Unknown key/);
  assert.equal(performed().length, 1);
});

const COPY_OR_CUT = ['ctrl+c', 'ctrl+x', 'CTRL+C', 'control+X', 'meta+c', 'meta+x', 'cmd+c', 'super+x', 'ctrl+Insert', 'meta+insert',
  'shift+Delete', 'shift+del', 'meta+shift+Delete'];

test('keyActions refuses copy and cut, and nothing that only looks like them', () => {
  for (const combo of COPY_OR_CUT) assert.throws(() => keyActions(combo), /^Error: Copy and cut are blocked so the user's clipboard is not overwritten\.$/, combo);
  for (const combo of ['c', 'x', 'shift+c', 'alt+x', 'ctrl+shift+c', 'ctrl+shift+x', 'ctrl+alt+c', 'meta+shift+c', 'Insert', 'alt+Insert',
    'Delete', 'ctrl+Delete', 'ctrl+shift+Delete', 'alt+shift+Delete', 'ctrl+a', 'ctrl+z']) {
    assert.doesNotThrow(() => keyActions(combo), combo);
  }
});

test('copy and cut: trusted refuses, auto only tells the page', async () => {
  const { run, performed, calls } = setup();
  for (const key of ['ctrl+c', 'shift+Delete']) {
    await assert.rejects(run('press_key', { key, mode: 'trusted' }), /Copy and cut are blocked.*Use mode "dom" or "auto"/);
    const r = await run('press_key', { key });
    assert.equal(r.mode, 'dom');
    assert.match(r.note, /clipboard is not overwritten/);
  }
  assert.deepEqual(performed(), []);
  assert.deepEqual(calls.map((c) => c.method), ['press_key', 'press_key']);
});

test('trusted scroll: dx alone does not scroll down, dy alone keeps dx at 0', async () => {
  const { run, performed } = setup();
  await run('scroll', { dx: 120 });
  await run('scroll', {});
  await run('scroll', { ref: 'e1', dx: -5, dy: 7 });
  assert.deepEqual(performed().map((a) => [a[0].actions[0].deltaX, a[0].actions[0].deltaY]), [[120, 0], [0, 600], [-5, 7]]);
});
