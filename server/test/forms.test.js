import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { z } from 'zod';
import register from '../tools/forms.js';

const src = (f) => readFileSync(new URL(`../../extension/features/${f}`, import.meta.url), 'utf8');

function load() {
  const pure = {};
  const handlers = {};
  vm.runInNewContext(src('forms.content.js'), {
    window: {}, __claudeFormsExports: pure, __claudeRegister: (h) => Object.assign(handlers, h), setTimeout,
  });
  return { pure, handlers };
}

test('content script registers its commands', () => {
  assert.deepEqual(Object.keys(load().handlers).sort(), ['forms_fill', 'forms_set']);
});

test('date and time formats are validated', () => {
  const { checkFormat } = load().pure;
  for (const [type, v] of [['date', '2028-02-29'], ['time', '23:59'], ['time', '07:05:09'], ['month', '2026-12'],
    ['week', '2026-W53'], ['datetime-local', '2026-01-31T10:30'], ['date', '']]) {
    assert.equal(checkFormat(type, v), v);
  }
  for (const [type, v] of [['date', '2026-02-29'], ['date', '01/02/2026'], ['time', '24:00'], ['month', '2026-13'],
    ['week', '2025-W53'], ['datetime-local', '2026-01-31 10:30']]) {
    assert.throws(() => checkFormat(type, v), /Expected format/, `${type} ${v}`);
  }
});

test('value coercion', () => {
  const { toBool, toText, toNumberText } = load().pure;
  assert.equal(toBool('false'), false);
  assert.equal(toBool(true), true);
  assert.throws(() => toBool('yes'), /true or false/);
  assert.equal(toText(5), '5');
  assert.throws(() => toText(['a']), /string or a number/);
  assert.equal(toNumberText(' 2.5 '), '2.5');
  assert.throws(() => toNumberText('ten'), /not a number/);
});

test('option matching prefers value over label', () => {
  const { matchOption, listOptions } = load().pure;
  const o = [{ value: 'b', label: 'a' }, { value: 'a', label: '  Big   Apple ' }];
  assert.equal(matchOption(o, 'a'), 1);
  assert.equal(matchOption(o, 'Big Apple'), 1);
  assert.equal(matchOption(o, 'zz'), -1);
  assert.equal(listOptions(o), 'b (a), a (Big Apple)');
});

test('background registers form_input and form_fill and passes its content file', async () => {
  let methods;
  const calls = [];
  vm.runInNewContext(src('forms.js'), {
    registerMethods: (m) => { methods = m; },
    page: async (...a) => { calls.push(a); return {}; },
  });
  await methods.form_input({ ref: 'e1' });
  await methods.form_fill({ fields: [] });
  assert.equal(calls[0][1], 'forms_set');
  assert.equal(calls[1][1], 'forms_fill');
  assert.equal(calls[0][2][0], 'features/forms.content.js');
});

test('server tools and their input schemas', () => {
  const tools = {};
  register({ z, tool: (name, description, shape) => { tools[name] = z.object(shape); } });
  assert.deepEqual(Object.keys(tools), ['form_input', 'form_fill']);
  assert.ok(tools.form_input.safeParse({ selector: '#a', value: ['x'] }).success);
  assert.ok(!tools.form_input.safeParse({ selector: '#a' }).success);
  assert.ok(!tools.form_fill.safeParse({ fields: [] }).success);
});
