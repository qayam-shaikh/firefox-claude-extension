// Shared e2e setup: a patched copy of the extension, a fixture server, Firefox (through
// web-ext, throwaway profile) and an MCP client talking to server/index.js.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const req = createRequire(path.join(root, 'server', 'package.json'));
const { Client } = await import(req.resolve('@modelcontextprotocol/sdk/client/index.js'));
const { StdioClientTransport } = await import(req.resolve('@modelcontextprotocol/sdk/client/stdio.js'));

const CONNECT_MS = 60000;
const CALL_MS = 120000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', (e) => reject(new Error(`port ${port} is not free (${e.code})`)));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
  });
}

function killGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

/** Rewrite values in the copied config.js (one `key: value,` per line). */
async function patchConfig(dir, values) {
  const file = path.join(dir, 'config.js');
  let src = await readFile(file, 'utf8');
  for (const [key, value] of Object.entries(values)) {
    const line = new RegExp(`^(\\s*${key}\\s*:\\s*)([^,\\n]+?)(?=\\s*(?:,|//|$))`, 'm');
    if (!line.test(src)) throw new Error(`key "${key}" not found in extension/config.js; cannot set it for the test`);
    src = src.replace(line, (_, head) => head + JSON.stringify(value));
  }
  await writeFile(file, src);
}

export async function startHarness({
  wsPort, httpPort, fixturesDir, startUrl, headless = true, firefoxArgs = [], config = {}, readyError,
  prefs = {}, // about:config values for the throwaway profile
  env = {}, // extra environment variables for the MCP server process
  patchExtension = async (dir) => {}, // may edit the extension copy before Firefox starts
}) {
  const groups = []; // process group leaders we started, and nothing else
  let client = null;
  let tmp = null;
  let cleaning = null;

  function cleanup() {
    cleaning ??= (async () => {
      // Client first: the server and the uinput helper exit, releasing any held key/button.
      await client?.close().catch((e) => console.error('cleanup: client:', e.message));
      for (const child of [...groups].reverse()) {
        if (!child.pid || !killGroup(child.pid, 'SIGTERM')) continue;
        for (let i = 0; i < 30 && killGroup(child.pid, 0); i++) await sleep(100);
        killGroup(child.pid, 'SIGKILL');
      }
      if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e) => console.error('cleanup: temp dir:', e.message));
      for (const sig of SIGNALS) process.off(sig, onSignal);
    })();
    return cleaning;
  }

  function onSignal(sig) {
    console.error(`\n${sig}: cleaning up`);
    cleanup().finally(() => process.exit(130));
  }
  for (const sig of SIGNALS) process.on(sig, onSignal);

  // A signal can arrive between two setup steps: never start anything after that.
  const alive = () => { if (cleaning) throw new Error('aborted'); };

  function start(command, args, options) {
    alive();
    const child = spawn(command, args, { detached: true, ...options });
    child.on('error', (e) => console.error(`${command}:`, e.message));
    groups.push(child);
    return child;
  }

  async function call(name, args = {}) {
    return client.callTool({ name: name.startsWith('firefox_') ? name : `firefox_${name}`, arguments: args }, undefined, { timeout: CALL_MS });
  }

  /** Parsed JSON for text results, the raw content array otherwise (images); throws on isError. */
  async function tool(name, args) {
    const r = await call(name, args);
    const first = r.content?.[0];
    if (r.isError) throw new Error(`${name}: ${first?.text}`);
    return r.content?.length === 1 && first.type === 'text' ? JSON.parse(first.text) : r.content;
  }

  try {
    await assertPortFree(wsPort);
    await assertPortFree(httpPort);

    // On disk, not in /tmp: that is often RAM, and a Firefox profile takes about 100 MB.
    // web-ext leaves its profile behind when it is killed, so it gets a TMPDIR we delete.
    const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'firefox-claude-e2e');
    await mkdir(base, { recursive: true });
    tmp = await mkdtemp(path.join(base, 'run-'));
    const extensionDir = path.join(tmp, 'extension');
    const tmpDir = path.join(tmp, 'tmp');
    await mkdir(tmpDir);
    await cp(path.join(root, 'extension'), extensionDir, { recursive: true });
    await patchConfig(extensionDir, { askBeforeNewSites: false, ...config, port: wsPort });
    await patchExtension(extensionDir);

    start('python3', ['-I', '-m', 'http.server', String(httpPort), '--bind', '127.0.0.1', '--directory', path.resolve(fixturesDir)], { stdio: 'ignore' });

    // web-ext's default profile is a throwaway one.
    const webExt = start('npx', ['--yes', 'web-ext', 'run', '--source-dir', extensionDir, '--no-input', '--arg=--new-instance',
      ...(headless ? ['--arg=--headless'] : []),
      ...firefoxArgs.map((a) => `--arg=${a}`),
      ...Object.entries(prefs).map(([name, value]) => `--pref=${name}=${value}`),
      ...(startUrl ? ['--start-url', startUrl] : [])], { cwd: tmpDir, env: { ...process.env, TMPDIR: tmpDir }, stdio: ['ignore', 2, 2] });

    // Port 1: a test must never reach the user's own Firefox through trusted input.
    const serverEnv = { ...process.env, FIREFOX_CLAUDE_BIDI_PORT: '1', ...env, FIREFOX_CLAUDE_PORT: String(wsPort) };
    delete serverEnv.FIREFOX_CLAUDE_HELPER_CMD; // e2e tests must never use a fake helper
    alive();
    client = new Client({ name: 'e2e', version: '1' });
    await client.connect(new StdioClientTransport({ command: 'node', args: [path.join(root, 'server', 'index.js')], cwd: root, env: serverEnv, stderr: 'inherit' }));

    const end = Date.now() + CONNECT_MS;
    for (;;) {
      alive();
      const r = await call('list_tabs');
      if (!r.isError || readyError?.test(r.content[0].text)) break;
      if (!/not connected/.test(r.content[0].text)) throw new Error(r.content[0].text);
      if (webExt.exitCode !== null) throw new Error(`web-ext exited early (code ${webExt.exitCode})`);
      if (Date.now() > end) throw new Error(`extension never connected (${CONNECT_MS / 1000}s)`);
      await sleep(1000);
    }
  } catch (e) {
    await cleanup();
    throw e;
  }

  return { client, tool, cleanup };
}
