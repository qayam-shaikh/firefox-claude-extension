// LIVE test of the firefox_real_* tools: node test-e2e/real.mjs
// WARNING: moves the REAL cursor and types on the REAL keyboard. See README.md.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const req = createRequire(path.join(root, 'server', 'package.json'));
const { Client } = await import(req.resolve('@modelcontextprotocol/sdk/client/index.js'));
const { StdioClientTransport } = await import(req.resolve('@modelcontextprotocol/sdk/client/stdio.js'));

const WS_PORT = 47901; // not 47823: a running Claude session already holds that one
const HTTP_PORT = 8766;
const BASE = `http://127.0.0.1:${HTTP_PORT}`;

let client = null;
let webExt = null;
let http = null;
let tmp = null;
let aborted = false;
let userActive = false; // the real-input guard tripped: stop, don't fight the user
const USER_ACTIVITY = /You moved the mouse or typed|You're using the mouse/;
let cleaning = null;

// ---- cleanup ----
function killGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

function cleanup() {
  cleaning ??= (async () => {
    // Client first: the server and the uinput helper exit, releasing any held key/button.
    await client?.close().catch((e) => console.error('cleanup: client:', e.message));
    if (webExt?.pid && killGroup(webExt.pid, 'SIGTERM')) {
      for (let i = 0; i < 30 && killGroup(webExt.pid, 0); i++) await sleep(100);
      killGroup(webExt.pid, 'SIGKILL');
    }
    http?.kill();
    if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e) => console.error('cleanup: temp dir:', e.message));
  })();
  return cleaning;
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    aborted = true;
    console.error(`\n${sig}: cleaning up`);
    cleanup().finally(() => process.exit(130));
  });
}

// ---- setup helpers ----
function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', (e) => reject(new Error(`port ${port} is not free (${e.code})`)));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
  });
}

async function copyExtension() {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'firefox-claude-real-'));
  await cp(path.join(root, 'extension'), tmp, { recursive: true });
  const file = path.join(tmp, 'background.js');
  const src = await readFile(file, 'utf8');
  const pattern = 'const DEFAULT_PORT = 47823';
  if (!src.includes(pattern)) throw new Error(`"${pattern}" not found in extension/background.js; cannot move the test to port ${WS_PORT}`);
  await writeFile(file, src.replace(pattern, `const DEFAULT_PORT = ${WS_PORT}`));
}

// ---- MCP helpers ----
async function raw(name, args = {}) {
  if (aborted) throw new Error('aborted');
  return client.callTool({ name: 'firefox_' + name, arguments: args }, undefined, { timeout: 120000 });
}
async function J(name, args) {
  const r = await raw(name, args);
  const t = r.content?.[0]?.text;
  if (r.isError) throw new Error(`${name}: ${t}`);
  return JSON.parse(t);
}

const results = {};
const ok = (c, m) => { if (!c) throw new Error('assert: ' + m); };
async function check(name, fn) {
  if (aborted || userActive) return;
  try { await fn(); results[name] = 'PASS'; console.log(`PASS ${name}`); }
  catch (e) {
    results[name] = 'FAIL';
    console.log(`FAIL ${name}: ${e.message}`);
    if (USER_ACTIVITY.test(e.message)) userActive = true;
  }
}

const names = [
  'a click by selector',
  'b click by ref',
  'c double-click and right-click',
  'd hover',
  'e type and clear',
  'f type and submit',
  'g drag',
  'h wheel scroll',
  'i browser UI (ctrl+l, address bar)',
];

async function tests(tabId) {
  const js = async (code) => (await J('eval_js', { tabId, code })).result;
  // Page events arrive asynchronously after the real input, so poll.
  async function until(code, pred, what, ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await js(code);
      if (pred(v)) return v;
      if (Date.now() > end) throw new Error(`assert: ${what}; got ${JSON.stringify(v)}`);
      await sleep(100);
    }
  }
  // Value check for typed text; on failure show what the page actually received.
  async function typed(code, pred, what) {
    try {
      await until(code, pred, what, 3000);
    } catch (e) {
      console.log('keylog:', JSON.stringify(await js('window.__keylog')));
      throw e;
    }
  }
  // A failing real_type is as interesting as a wrong value.
  async function realType(args) {
    try {
      await J('real_type', args);
    } catch (e) {
      console.log('keylog:', JSON.stringify(await js('window.__keylog').catch(() => null)));
      throw e;
    }
  }
  const resetLog = () => js('window.__log.length = 0; 0');
  const logged = (entry) => until('window.__log', (l) => l.includes(entry), `log has "${entry}"`);

  await check(names[0], async () => {
    await resetLog();
    await J('real_click', { tabId, selector: '#btn' });
    await logged('click trusted=true');
  });

  await check(names[1], async () => {
    const snap = await J('snapshot', { tabId });
    const btn = snap.elements.find((e) => e.tag === 'button' && e.name === 'Click me');
    ok(btn, 'button not in snapshot');
    await sleep(600); // don't merge with the previous click into a double-click
    await resetLog();
    await J('real_click', { tabId, ref: btn.ref });
    await logged('click trusted=true');
  });

  await check(names[2], async () => {
    await resetLog();
    await J('real_click', { tabId, selector: '#dbl', double: true });
    await logged('dblclick trusted=true');
    await J('real_click', { tabId, selector: '#ctx', button: 'right' });
    await logged('contextmenu trusted=true');
    await J('real_key', { tabId, combo: 'Escape' });
  });

  await check(names[3], async () => {
    // Start somewhere else so mouseenter really fires (calibration may have crossed the box).
    await J('real_hover', { tabId, selector: '#btn' });
    await resetLog();
    await J('real_hover', { tabId, selector: '#hover' });
    await logged('hover trusted=true');
  });

  await check(names[4], async () => {
    const text = 'Hello World 123!';
    await js('document.getElementById("name").value = ""; window.__keys.trusted = 0; window.__keys.untrusted = 0; window.__keylog.length = 0; 0');
    await realType({ tabId, selector: '#name', text });
    await typed('document.getElementById("name").value', (v) => v === text, `value is "${text}"`);
    const keys = await js('window.__keys');
    ok(keys.trusted >= 16 && keys.untrusted === 0, 'keydowns ' + JSON.stringify(keys));
    await realType({ tabId, selector: '#name', text: 'Bye', clear: true });
    await typed('document.getElementById("name").value', (v) => v === 'Bye', 'value is "Bye" after clear');
  });

  await check(names[5], async () => {
    await resetLog();
    await js('window.__keylog.length = 0; 0');
    await realType({ tabId, selector: '#q', text: 'search me', submit: true });
    await typed('window.__log', (l) => l.includes('submit search me'), 'log has "submit search me"');
  });

  await check(names[6], async () => {
    const from = await js('(() => { const r = document.getElementById("drag").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
    const before = await js('document.getElementById("drag").offsetLeft');
    await J('real_drag', { tabId, from: { selector: '#drag' }, to: { x: from.x + 300, y: from.y } });
    await until('window.__dragLeft', (v) => v - before >= 200, `__dragLeft increased by >= 200 from ${before}`);
  });

  await check(names[7], async () => {
    await js('window.scrollTo(0, 0); 0');
    await J('real_scroll', { tabId, notches: 5 });
    await until('window.scrollY', (y) => y > 0, 'scrollY > 0');
    await sleep(600); // let smooth scrolling finish
    const down = await js('window.scrollY');
    await J('real_scroll', { tabId, notches: -5 });
    await until('window.scrollY', (y) => y < down, `scrollY went back up from ${down}`);
  });
  await js('window.scrollTo(0, 0); 0').catch(() => {});

  await check(names[8], async () => {
    const url = BASE + '/page2.html';
    await J('real_key', { tabId, combo: 'ctrl+l' });
    await sleep(300);
    await J('real_type', { text: url });
    await J('real_key', { combo: 'Enter' });
    const end = Date.now() + 10000;
    while (!(await J('list_tabs')).some((t) => t.url === url)) {
      ok(Date.now() < end, 'no tab reached ' + url);
      await sleep(250);
    }
  });
}

async function main() {
  await assertPortFree(WS_PORT);
  await assertPortFree(HTTP_PORT);
  await copyExtension();

  http = spawn('python3', ['-m', 'http.server', String(HTTP_PORT), '--bind', '127.0.0.1', '--directory', here], { stdio: 'ignore' });
  http.on('error', (e) => console.error('http.server:', e.message));

  // Visible Firefox with a throwaway profile (web-ext's default). Own process group for cleanup.
  webExt = spawn('npx', ['--yes', 'web-ext', 'run', '--source-dir', tmp, '--no-input', '--arg=--new-instance',
    '--start-url', BASE + '/real.html'], { cwd: os.tmpdir(), detached: true, stdio: ['ignore', 2, 2] });
  webExt.on('error', (e) => console.error('web-ext:', e.message));

  const env = { ...process.env, FIREFOX_CLAUDE_PORT: String(WS_PORT) };
  delete env.FIREFOX_CLAUDE_HELPER_CMD; // this test must use the real helper
  delete env.FIREFOX_CLAUDE_IDLE_CMD;   // and the real idle monitor
  client = new Client({ name: 'e2e-real', version: '1' });
  await client.connect(new StdioClientTransport({ command: 'node', args: [path.join(root, 'server', 'index.js')], cwd: root, env, stderr: 'inherit' }));

  // Wait for the extension to connect and the fixture tab to exist.
  const end = Date.now() + 60000;
  let tab = null;
  while (!tab) {
    const r = await raw('list_tabs');
    if (!r.isError) tab = JSON.parse(r.content[0].text).find((t) => t.url === BASE + '/real.html');
    else if (!/not connected/.test(r.content[0].text)) throw new Error(r.content[0].text);
    if (tab) break;
    if (webExt.exitCode !== null) throw new Error(`web-ext exited early (code ${webExt.exitCode})`);
    if (Date.now() > end) throw new Error(r.isError ? 'extension never connected (60s)' : 'real.html tab never appeared (60s)');
    await sleep(1000);
  }
  await J('activate_tab', { tabId: tab.tabId });
  await J('wait_for', { tabId: tab.tabId, selector: '#log' });

  process.stderr.write('\n*** HANDS OFF THE MOUSE AND KEYBOARD — real input test starts in ');
  for (let n = 5; n > 0; n--) {
    process.stderr.write(`${n}..`);
    await sleep(1000);
  }
  process.stderr.write(' ***\n\n');

  await tests(tab.tabId);
}

let fatal = false;
try {
  await main();
} catch (e) {
  fatal = true;
  console.error('FATAL:', e.message);
} finally {
  if (!aborted) {
    console.log('\n=== SUMMARY ===');
    for (const n of names) console.log((results[n] ?? 'FAIL (not run)').padEnd(15), n);
    if (userActive) console.log('ABORTED: user activity');
  }
  await cleanup();
}
// On abort the signal handler sets the exit code.
if (!aborted) process.exit(userActive ? 3 : !fatal && names.every((n) => results[n] === 'PASS') ? 0 : 1);
