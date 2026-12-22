// scripts/sign.sh with a stand-in for web-ext, in a copy of the project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const skip = process.platform === 'win32' && 'needs a Unix shell';
const idOf = (file) => JSON.parse(readFileSync(file)).browser_specific_settings.gecko.id;

// Mozilla gives an ID to the first account that signs it.
test('a personal copy gets an ID of its own and keeps it; only "listed" uses the project\'s', { skip }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sign test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (...p) => path.join(dir, ...p);
  for (const d of ['scripts', 'extension']) cpSync(path.join(repo, d), at(d), { recursive: true });
  mkdirSync(at('bin'));
  writeFileSync(at('bin', 'npx'), `#!/bin/sh
while [ "$1" != --source-dir ]; do shift; done
cp "$2/manifest.json" sent.json
mkdir -p web-ext-artifacts && echo signed > web-ext-artifacts/some-name.xpi
`, { mode: 0o755 });
  const env = { ...process.env, PATH: at('bin') + path.delimiter + process.env.PATH, AMO_JWT_ISSUER: 'a', AMO_JWT_SECRET: 'b' };
  const sign = (...args) => { execFileSync('bash', [at('scripts', 'sign.sh'), ...args], { env, stdio: 'pipe' }); return idOf(at('sent.json')); };

  const own = idOf(path.join(repo, 'extension', 'manifest.json'));
  const first = sign();
  assert.notEqual(first, own);
  assert.match(first, /^[\w-]{1,60}@local$/); // Firefox takes at most 80 characters
  assert.equal(sign(), first);
  assert.equal(readFileSync(at('web-ext-artifacts', 'firefox-claude-extension.xpi'), 'utf8'), 'signed\n');
  assert.equal(sign('listed'), own);
  assert.equal(idOf(at('extension', 'manifest.json')), own, 'the project itself is unchanged');
});
