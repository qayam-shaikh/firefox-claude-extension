import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTools } from '../loader.js';

test('loader registers tools from a module and runs before/after hooks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-loader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'demo.js'), `export default function register(api) {
    api.beforeTool(async (name, args) => { api.state.seen.push(['before', name]); if (args.refuse) throw new Error('refused'); });
    api.afterTool(async ({ name, result, error }) => { api.state.seen.push(['after', name, result, error?.message]); });
    api.afterTool(async () => { throw new Error('broken hook'); });
    api.tool('plain', 'Default handler.', {});
    api.tool('image', 'Own content.', {}, async () => ({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }));
    api.state.seen = globalThis.__loaderSeen;
  }`);
  const seen = globalThis.__loaderSeen = [];
  const tools = {};
  const logged = [];
  await loadTools({
    dir,
    mcp: { registerTool: (name, _config, cb) => { tools[name] = cb; } },
    call: async (method, args) => ({ method, args }),
    log: (...a) => logged.push(a.join(' ')),
  });

  assert.deepEqual(Object.keys(tools), ['firefox_plain', 'firefox_image']);
  const ok = await tools.firefox_plain({ a: 1 });
  assert.deepEqual(JSON.parse(ok.content[0].text), { method: 'plain', args: { a: 1 } });
  assert.equal((await tools.firefox_image({})).content[0].type, 'image');
  const refused = await tools.firefox_plain({ refuse: true });
  assert.deepEqual(refused, { isError: true, content: [{ type: 'text', text: 'refused' }] });

  assert.deepEqual(seen[0], ['before', 'plain']);
  assert.deepEqual(seen[1], ['after', 'plain', { method: 'plain', args: { a: 1 } }, undefined]);
  assert.deepEqual(seen.at(-1), ['after', 'plain', undefined, 'refused']);
  assert.equal(logged.length, 3);
  assert.match(logged[0], /broken hook/);
});

test('addToResult adds fields to objects, and a text block to lists and images', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-loader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'demo.js'), `export default function register(api) {
    let note = {};
    api.onEvent('note', (data) => { note = data; });
    api.addToResult(async () => note);
    api.addToResult(() => { throw new Error('broken extra'); });
    api.tool('object', '', {}, async () => ({ a: 1 }));
    api.tool('nothing', '', {}, async () => undefined);
    api.tool('list', '', {}, async () => [1, 2]);
    api.tool('image', '', {}, async () => ({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }));
  }`);
  const tools = {};
  let emit;
  await loadTools({
    dir, call: async () => {}, log: () => {},
    mcp: { registerTool: (name, _config, cb) => { tools[name] = cb; } },
    onEvent: (event, fn) => { assert.equal(event, 'note'); emit = fn; },
  });
  const all = async () => Object.fromEntries(await Promise.all(Object.keys(tools).map(async (n) => [n.slice(8),
    (await tools[n]({})).content.map((c) => (c.type === 'text' ? JSON.parse(c.text) : c.type))])));
  assert.deepEqual(await all(), { object: [{ a: 1 }], nothing: [{}], list: [[1, 2]], image: ['image'] });
  emit({ extra: 'x' });
  assert.deepEqual(await all(), {
    object: [{ a: 1, extra: 'x' }], nothing: [{ extra: 'x' }], list: [[1, 2], { extra: 'x' }], image: ['image', { extra: 'x' }],
  });
});
