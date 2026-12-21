// If the permission script fails to load, nothing at all may work.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const HTTP = 8784;
const breakIt = {
  'syntax error': (src) => src.replace('(() => {', '(() => { this is not javascript'),
  'error half-way': (src) => src.replace('  addBeforeHook(gate);', '  throw new Error("broken");'),
};

let failed = 0;
for (const [how, edit] of Object.entries(breakIt)) {
  const h = await startHarness({
    wsPort: 47924, httpPort: HTTP, startUrl: `http://127.0.0.1:${HTTP}/console.html`,
    fixturesDir: fileURLToPath(new URL('fixtures', import.meta.url)),
    config: { askBeforeNewSites: true },
    readyError: /permission check isn't loaded/,
    async patchExtension(dir) {
      const file = path.join(dir, 'features', 'permissions.js');
      const src = await readFile(file, 'utf8');
      assert.notEqual(edit(src), src, 'nothing was broken');
      await writeFile(file, edit(src));
    },
  });
  try {
    for (const [name, args] of [['get_text', {}], ['list_tabs', {}], ['click', { selector: '#ask' }], ['eval_js', { code: '1' }],
      ['navigate', { url: `http://127.0.0.1:${HTTP}/console.html` }], ['new_tab', {}], ['screenshot', {}]]) {
      await assert.rejects(h.tool(name, args), /permission check isn't loaded/, name);
    }
    console.log(`PASS permission script with a ${how}: every call is refused`);
  } catch (e) { failed++; console.log(`FAIL permission script with a ${how}: ${e.message}`); }
  finally { await h.cleanup(); }
}
process.exit(failed ? 1 : 0);
