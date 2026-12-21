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
