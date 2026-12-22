#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { loadTools } from './loader.js';
import { createRealInput } from './realinput.js';

const PORT = Number(process.env.FIREFOX_CLAUDE_PORT) || 47823;
const CALL_TIMEOUT_MS = 30000;
const PING_MS = 20000;
const MANIFEST = fileURLToPath(new URL('../extension/manifest.json', import.meta.url));
const NOT_CONNECTED = 'Firefox extension not connected. Ask the user to open Firefox and click the extension\'s icon. '
  + 'If it says Stopped: "Let Claude connect again". No icon: a temporary extension is gone when Firefox closes. Load it again: '
  + `about:debugging#/runtime/this-firefox, "Load Temporary Add-on", then pick ${MANIFEST}`;
const IN_USE = `Firefox bridge is in use by another Claude session (port ${PORT}).`;

const log = (...a) => console.error('[firefox-claude]', ...a);

let socket = null;
let bridgeInUse = false;
const pending = new Map();
const eventHandlers = []; // { event, fn }

function emit(event, data) {
  for (const h of eventHandlers) {
    if (h.event !== event) continue;
    try { h.fn(data); } catch (e) { log(`event handler failed (${event}):`, e?.message ?? String(e)); }
  }
}

function failPending(reason) {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); pending.delete(id); }
}

function startBridge() {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: PORT,
    verifyClient: (info) => typeof info.origin === 'string' && info.origin.startsWith('moz-extension://'),
  });
  wss.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // Another Claude session owns the bridge; take over once it exits.
      if (!bridgeInUse) log(IN_USE, 'Retrying every 5s.');
      bridgeInUse = true;
      setTimeout(() => { wss.close(); startBridge(); }, 5000).unref();
    }
    else log('websocket server error:', err.message);
  });
  wss.on('listening', () => { bridgeInUse = false; log(`listening on ws://127.0.0.1:${PORT}`); });
  wss.on('connection', (ws) => {
    if (socket && socket !== ws) { failPending('Extension connection replaced'); socket.terminate(); }
    socket = ws;
    log('extension connected');
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'hello') log('hello', JSON.stringify(msg));
      else if (msg.type === 'result' && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data); else p.reject(new Error(msg.error || 'Unknown extension error'));
      } else if (msg.type === 'event') emit(msg.event, msg.data);
    });
    ws.on('close', () => { if (socket === ws) { socket = null; failPending('Extension disconnected'); log('extension disconnected'); } });
    ws.on('error', (e) => log('socket error:', e.message));
  });
}

setInterval(() => {
  if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'ping' }));
}, PING_MS).unref();

function call(method, params = {}) {
  if (bridgeInUse) return Promise.reject(new Error(IN_USE));
  if (!socket || socket.readyState !== 1) return Promise.reject(new Error(NOT_CONNECTED));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out after ${CALL_TIMEOUT_MS / 1000}s waiting for Firefox (${method})`));
    }, CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, type: 'call', method, params }));
  });
}

const mcp = new McpServer({ name: 'firefox', version: '0.4.0' });
await loadTools({
  dir: fileURLToPath(new URL('./tools', import.meta.url)),
  mcp, call, log,
  realInput: createRealInput({ call, log }),
  onEvent: (event, fn) => { eventHandlers.push({ event, fn }); },
});

startBridge();
await mcp.connect(new StdioServerTransport());
// Exit when Claude Code closes our stdin, so a dead session never keeps holding the port.
for (const ev of ['end', 'close']) process.stdin.on(ev, () => process.exit(0));
log('MCP server ready');
