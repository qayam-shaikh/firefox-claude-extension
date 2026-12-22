// setup.mjs run for real, with a fake "npm" and a fake "claude" as the only programs in PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SETUP = fileURLToPath(new URL('../../setup.mjs', import.meta.url));

// Records its arguments and keeps mcpServers in ~/.claude.json the way Claude Code does.
const FAKE = `
const fs = require('fs'), path = require('path');
const [tool, ...args] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, args, cwd: process.cwd() }) + '\\n');
if (tool === 'npm') {
  if (process.env.FAKE_NPM_FAIL) { console.error('npm ERR! network unreachable'); process.exit(1); }
  process.exit(0);
}
const file = path.join(process.env.HOME, '.claude.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const servers = config.mcpServers || (config.mcpServers = {});
if (args[1] === 'remove') delete servers[args[4]];
else {
  const name = args[4], dash = args.indexOf('--'), env = {};
  for (let i = 5; i < dash; i += 2) { const at = args[i + 1].indexOf('='); env[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1); }
  if (servers[name]) { console.error('MCP server ' + name + ' already exists'); process.exit(1); }
  servers[name] = { type: 'stdio', command: args[dash + 1], args: args.slice(dash + 2), env };
}
fs.writeFileSync(file, JSON.stringify(config));
`;

// A copy of the project (folder names with spaces) and an empty home.
function sandbox(t, { claude = true } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fc setup ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'my home');
  const bin = path.join(dir, 'fake bin');
  const project = (folder) => {
    const root = path.join(dir, folder);
    mkdirSync(path.join(root, 'server'), { recursive: true });
    copyFileSync(SETUP, path.join(root, 'setup.mjs'));
    writeFileSync(path.join(root, 'server', 'index.js'), '');
    writeFileSync(path.join(root, 'server', 'package.json'), '{"name":"firefox-claude-server"}');
    return { root, index: path.join(root, 'server', 'index.js') };
  };
  mkdirSync(home);
  mkdirSync(bin);
  const fake = path.join(bin, 'fake.cjs');
  writeFileSync(fake, FAKE);
  for (const tool of claude ? ['npm', 'claude'] : ['npm']) {
    if (process.platform === 'win32') {
      writeFileSync(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "%~dp0fake.cjs" ${tool} %*\r\n`);
    } else {
      writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${tool} "$@"\n`);
      chmodSync(path.join(bin, tool), 0o755);
    }
  }

  const here = project('my projects');
  const log = path.join(dir, 'calls.log');
  const config = path.join(home, '.claude.json');
  const run = (args = [], env = {}, from = here) => {
    const clean = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !['PATH', 'CLAUDE_CONFIG_DIR'].includes(key.toUpperCase())));
    return spawnSync(process.execPath, [path.join(from.root, 'setup.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...clean, PATH: bin, HOME: home, USERPROFILE: home, FAKE_LOG: log, ...env },
    });
  };
  return {
    here, project, run,
    calls: (tool) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [])
      .filter((c) => c.tool === tool),
    servers: () => JSON.parse(readFileSync(config, 'utf8')).mcpServers,
    preset: (mcpServers) => writeFileSync(config, JSON.stringify({ mcpServers })),
  };
}

const entry = (index, env = {}) => ({ type: 'stdio', command: 'node', args: [index], env });
const ok = (r) => assert.equal(r.status, 0, r.stderr + r.stdout);

test('first run installs the packages, registers the server and says what is left to do', (t) => {
  const s = sandbox(t);
  const r = s.run();
  ok(r);
  assert.deepEqual(s.calls('npm').map((c) => [c.args, c.cwd]), [[['ci', '--omit=dev'], path.join(s.here.root, 'server')]]);
  assert.deepEqual(s.calls('claude').map((c) => c.args),
    [['mcp', 'add', '--scope', 'user', 'firefox', '--', 'node', s.here.index]]);
  assert.match(r.stdout, /about:debugging#\/runtime\/this-firefox/);
  assert.ok(r.stdout.includes(path.join(s.here.root, 'extension', 'manifest.json')));
});

test('a second run changes nothing', (t) => {
  const s = sandbox(t);
  ok(s.run());
  const r = s.run();
  ok(r);
  assert.match(r.stdout, /already set up/);
  assert.equal(s.calls('claude').length, 1);
});

test('an older copy of this project is replaced and keeps its settings', (t) => {
  const s = sandbox(t);
  const old = s.project('older copy');
  s.preset({ firefox: entry(old.index, { FIREFOX_CLAUDE_BIDI_PORT: '47830' }) });
  const r = s.run();
  ok(r);
  assert.match(r.stdout, /updated "firefox", kept FIREFOX_CLAUDE_BIDI_PORT/);
  assert.deepEqual(s.servers().firefox, entry(s.here.index, { FIREFOX_CLAUDE_BIDI_PORT: '47830' }));
});

test('an entry for a copy that was moved away is replaced', (t) => {
  const s = sandbox(t);
  s.preset({ firefox: entry(path.join(s.here.root, 'firefox-claude', 'server', 'index.js')) });
  ok(s.run());
  assert.deepEqual(s.servers().firefox.args, [s.here.index]);
});

test('someone else\'s server is left alone, and --name works around it', (t) => {
  const s = sandbox(t);
  const other = { type: 'stdio', command: 'npx', args: ['other-firefox-mcp'], env: {} };
  s.preset({ firefox: other });
  const r = s.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /different server named "firefox".*\n.*--name/);
  assert.equal(s.calls('claude').length, 0);

  ok(s.run(['--name', 'firefox-bridge']));
  assert.deepEqual(s.servers(), { firefox: other, 'firefox-bridge': entry(s.here.index) });

  // Updating later needs no --name.
  const again = s.run();
  ok(again);
  assert.match(again.stdout, /"firefox-bridge" is already set up/);

  ok(s.run(['--remove']));
  assert.deepEqual(s.servers(), { firefox: other });
});

test('without a claude command it prints the settings for other apps', (t) => {
  const s = sandbox(t, { claude: false });
  const r = s.run();
  ok(r);
  const json = r.stdout.slice(r.stdout.indexOf('\n{') + 1, r.stdout.indexOf('\n}') + 2);
  assert.deepEqual(JSON.parse(json), { mcpServers: { firefox: { command: 'node', args: [s.here.index] } } });
});

test('--remove takes out only our entry', (t) => {
  const s = sandbox(t);
  ok(s.run());
  const r = s.run(['--remove']);
  ok(r);
  assert.match(r.stdout, /removed "firefox"[\s\S]*about:addons/);
  assert.deepEqual(s.servers(), {});
  assert.equal(s.calls('npm').length, 1);

  ok(s.run(['--remove'])); // nothing left to remove

  s.preset({ firefox: { command: 'npx', args: ['other'] } });
  const refused = s.run(['--remove']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not this project/);
});

test('npm failing stops everything, with its message and no stack trace', (t) => {
  const s = sandbox(t);
  const r = s.run([], { FAKE_NPM_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /packages failed[\s\S]*network unreachable/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.equal(s.calls('claude').length, 0);
});

test('broken Claude settings and unknown options change nothing', (t) => {
  const s = sandbox(t);
  assert.match(s.run(['--force']).stderr, /Unknown option/);
  assert.match(s.run(['--name']).stderr, /--name needs/);
  s.preset({});
  writeFileSync(path.join(s.here.root, '..', 'my home', '.claude.json'), '{broken');
  const r = s.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(s.calls('claude').length, 0);
});
