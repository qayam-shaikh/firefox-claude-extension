#!/usr/bin/env node
// Installs or updates the server and tells Claude Code about it: node setup.mjs [--name <name>] [--remove]
// Old Node versions must be able to parse this file, so that they get the message about the version.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NEEDED = 20;
const WINDOWS = process.platform === 'win32';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, 'server', 'index.js');
const MANIFEST = path.join(ROOT, 'extension', 'manifest.json');
const USAGE = 'Usage: node setup.mjs [--name <name>] [--remove]';

const say = (line = '') => console.log(line);

function options(args) {
  const found = { remove: false, name: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--remove') found.remove = true;
    else if (args[i] === '--name' && /^[A-Za-z0-9_-]+$/.test(args[i + 1] || '')) found.name = args[++i];
    else if (args[i] === '--name') throw new Error(`--name needs a name made of letters, numbers, "-" or "_". ${USAGE}`);
    else throw new Error(`Unknown option ${args[i]}. ${USAGE}`);
  }
  return found;
}

// The program's full path from PATH, or null. Looked up here because Windows would also search the current folder.
function which(name) {
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.replace(/"/g, '');
    if (!path.isAbsolute(dir)) continue;
    for (const ext of WINDOWS ? ['.exe', '.cmd', '.bat'] : ['']) {
      const file = path.join(dir, name + ext);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch { /* not here */ }
    }
  }
  return null;
}

// Windows can start .cmd files only through cmd.exe, which needs every part in quotes.
function cmdQuote(arg) {
  if (/["\r\n]|%[^%]*%/.test(arg)) throw new Error(`Windows cannot pass this safely to a .cmd file: ${arg}\nMove the project to a simpler folder, or run the "claude mcp add" command yourself.`);
  return `"${arg.replace(/\\+$/, '$&$&')}"`;
}

function run(file, args, cwd) {
  const options = { cwd, encoding: 'utf8' };
  const r = WINDOWS && /\.(cmd|bat)$/i.test(file)
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map(cmdQuote).join(' ')}"`], { ...options, windowsVerbatimArguments: true })
    : spawnSync(file, args, options);
  const output = `${r.stderr || ''}${r.stdout || ''}`.trim() || (r.error ? r.error.message : '');
  return { ok: r.status === 0, output: output.split('\n').slice(-15).join('\n') };
}

// Claude Code's user settings. Read directly: "claude mcp get" prints text for people and starts the server.
function userServers() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${file} (${e.code}). Check its permissions and run this again.`);
  }
  try {
    return JSON.parse(text).mcpServers || {};
  } catch {
    throw new Error(`${file} is not valid JSON, so nothing was changed. Start Claude Code once to repair it, then run this again.`);
  }
}

function realPath(file) {
  try { return realpathSync(file); } catch { return path.resolve(file); }
}

// Is this entry a copy of this project's server, here or in another folder?
function isOurs(entry) {
  return Array.isArray(entry && entry.args) && entry.args.some((arg) => {
    if (typeof arg !== 'string' || !path.isAbsolute(arg) || path.basename(arg) !== 'index.js') return false;
    if (realPath(arg) === realPath(SERVER)) return true;
    try {
      return JSON.parse(readFileSync(path.join(path.dirname(arg), 'package.json'), 'utf8')).name === 'firefox-claude-server';
    } catch {
      // A copy that has since been moved or deleted: the entry is broken anyway.
      return /[\\/]firefox-claude[^\\/]*[\\/]server[\\/]index\.js$/.test(arg) && !fileExists(arg);
    }
  });
}

function fileExists(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

// Without --name: "firefox", unless this project is registered under another name already.
function pickName(given, servers) {
  if (given) return given;
  if (isOurs(servers.firefox)) return 'firefox';
  return Object.keys(servers).find((name) => isOurs(servers[name])) || 'firefox';
}

const addArgs = (name, env) => ['mcp', 'add', '--scope', 'user', name,
  ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]), '--', 'node', SERVER];

function claudeDo(claude, args) {
  const r = run(claude, args);
  if (!r.ok) throw new Error(`"claude ${args.join(' ')}" failed:\n${r.output}`);
}

function register(claude, given) {
  const servers = userServers();
  const name = pickName(given, servers);
  const old = servers[name];
  if (old && !isOurs(old)) {
    throw new Error(`Claude Code already has a different server named "${name}"; it was left as it is.\nRun again with another name: node setup.mjs --name firefox-bridge`);
  }
  const env = (old && old.env) || {};
  if (old && old.command === 'node' && old.args.length === 1 && old.args[0] === SERVER) {
    say(`Claude Code: "${name}" is already set up.`);
    return;
  }
  const args = addArgs(name, env);
  if (WINDOWS && /\.(cmd|bat)$/i.test(claude)) args.forEach(cmdQuote); // fail before removing anything
  if (old) claudeDo(claude, ['mcp', 'remove', '--scope', 'user', name]);
  claudeDo(claude, args);
  const kept = Object.keys(env);
  say(`Claude Code: ${old ? 'updated' : 'added'} "${name}"${kept.length ? `, kept ${kept.join(', ')}` : ''}.`);
}

function remove(given) {
  const claude = which('claude');
  if (!claude) {
    say('No "claude" command found. Delete the server from your app\'s MCP settings yourself.');
  } else {
    const servers = userServers();
    const name = pickName(given, servers);
    if (!servers[name]) say(`Claude Code: there is no server named "${name}", nothing to remove.`);
    else if (!isOurs(servers[name])) throw new Error(`The server named "${name}" is not this project; it was left as it is.`);
    else {
      claudeDo(claude, ['mcp', 'remove', '--scope', 'user', name]);
      say(`Claude Code: removed "${name}".`);
    }
  }
  say('To remove the extension: open about:addons in Firefox and remove "Unofficial Claude Extension for Firefox".');
  say('A temporary add-on also goes away when you close Firefox.');
}

function install(given) {
  const version = process.versions.node;
  if (Number(version.split('.')[0]) < NEEDED) {
    throw new Error(`Node ${NEEDED} or newer is needed, this is Node ${version}. Install a newer one from https://nodejs.org and run this again.`);
  }
  say(`Node ${version}: new enough (${NEEDED} or newer).`);

  const npm = which('npm');
  if (!npm) throw new Error('The "npm" command was not found. Install Node from https://nodejs.org (npm comes with it).');
  const r = run(npm, ['ci', '--omit=dev'], path.join(ROOT, 'server'));
  if (!r.ok) throw new Error(`Installing the server's packages failed. Check your internet connection and run this again.\n${r.output}`);
  say('Server packages: installed.');

  const claude = which('claude');
  if (claude) register(claude, given);
  else {
    say('No "claude" command found. In another MCP app (Claude Desktop, Cursor, VS Code, ...), add this to its MCP settings:');
    say(JSON.stringify({ mcpServers: { [given || 'firefox']: { command: 'node', args: [SERVER] } } }, null, 2));
    say('(VS Code calls the outer key "servers" instead of "mcpServers".)');
  }

  say();
  say('Now you:');
  say('1. In Firefox, type this in the address bar: about:debugging#/runtime/this-firefox');
  say(`2. Click "Load Temporary Add-on" and pick: ${MANIFEST}`);
  say('   (It stays until Firefox closes.)');
  say(`3. Restart ${claude ? 'Claude Code' : 'your app'}.`);
  say('4. Try: "Open wikipedia.org in Firefox and tell me today\'s featured article"');
}

try {
  const { remove: removing, name } = options(process.argv.slice(2));
  if (removing) remove(name);
  else install(name);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
