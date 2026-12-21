#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { createRealInput } from './realinput.js';

const PORT = Number(process.env.FIREFOX_CLAUDE_PORT) || 47823;
const CALL_TIMEOUT_MS = 30000;
const PING_MS = 20000;
const NOT_CONNECTED = 'Firefox extension not connected. Open Firefox with the firefox-claude extension loaded.';
const IN_USE = `Firefox bridge is in use by another Claude session (port ${PORT}).`;

const log = (...a) => console.error('[firefox-claude]', ...a);

let socket = null;
let bridgeInUse = false;
const pending = new Map();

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
      }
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

const tabId = z.number().int().optional().describe('Tab id from firefox_list_tabs. Defaults to the active tab of the last-focused window.');
const ref = z.string().optional().describe('Element ref (e.g. "e12") from firefox_snapshot.');
const selector = z.string().optional().describe('CSS selector (use if no ref).');
const SNAP = ' Call firefox_snapshot first to get element refs.';

const tools = [
  ['list_tabs', 'List all open Firefox tabs (tabId, windowId, url, title, active).', {}],
  ['new_tab', 'Open a new tab, optionally at a URL. Returns its tabId.', { url: z.string().optional() }],
  ['close_tab', 'Close a tab.', { tabId: z.number().int() }],
  ['activate_tab', 'Switch to a tab.', { tabId: z.number().int() }],
  ['navigate', 'Navigate a tab to a URL and wait for load. Returns final url and title.', { tabId, url: z.string() }],
  ['go_back', 'Go back in tab history.', { tabId }],
  ['go_forward', 'Go forward in tab history.', { tabId }],
  ['reload', 'Reload a tab.', { tabId }],
  ['screenshot', 'Screenshot the visible area of a tab as a PNG image (activates the tab first).', { tabId }],
  ['get_text', 'Get the visible text (document.body.innerText) of a page.', { tabId, maxChars: z.number().int().positive().optional().describe('Default 50000.') }],
  ['snapshot', 'List interactive elements on the page with refs (eN), role, name, value, href. Call this BEFORE firefox_click, firefox_type, firefox_select_option or firefox_scroll with a ref; refs go stale after page changes, so re-snapshot.', { tabId, maxItems: z.number().int().positive().optional().describe('Default 300.') }],
  ['click', 'Click an element by ref (from firefox_snapshot), CSS selector, or x/y coordinates.' + SNAP, { tabId, ref, selector, x: z.number().optional(), y: z.number().optional() }],
  ['type', 'Type text into an input/textarea/contenteditable by ref or selector.' + SNAP, { tabId, ref, selector, text: z.string(), clear: z.boolean().optional().describe('Clear existing value first.'), submit: z.boolean().optional().describe('Press Enter / submit the form afterwards.') }],
  ['press_key', 'Press a key on the focused element, e.g. "Enter", "Escape", "Tab", "ArrowDown".', { tabId, key: z.string() }],
  ['scroll', 'Scroll an element into view (ref/selector) or scroll the page by dy pixels (default 600).', { tabId, ref, selector, dy: z.number().optional() }],
  ['select_option', 'Choose an option in a <select> by value.' + SNAP, { tabId, ref, selector, value: z.string() }],
  ['wait_for', 'Wait until a CSS selector or text appears. Returns {found}.', { tabId, selector, text: z.string().optional(), timeoutMs: z.number().int().positive().optional().describe('Default 10000.') }],
  ['eval_js', 'Run JavaScript in the page context; result is JSON-serialised.', { tabId, code: z.string() }],
];

const mcp = new McpServer({ name: 'firefox', version: '0.1.0' });

for (const [method, description, shape] of tools) {
  mcp.registerTool(`firefox_${method}`, { description, inputSchema: shape }, async (args) => {
    try {
      const data = await call(method, args);
      if (method === 'screenshot') {
        const url = data?.dataUrl;
        const m = typeof url === 'string' && url.match(/^data:(image\/[\w+.-]+);base64,(.*)$/s);
        if (!m) throw new Error('Extension returned an invalid screenshot');
        return { content: [{ type: 'image', data: m[2], mimeType: 'image/png' }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(data ?? {}) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  });
}

const real = createRealInput({ call, log });

const x = z.number().optional().describe('Viewport x in CSS pixels (use with y).');
const y = z.number().optional().describe('Viewport y in CSS pixels (use with x).');
const target = { tabId, ref, selector, x, y };
const endpoint = z.object({ ref, selector, x, y });
const REAL = ' This moves the user\'s REAL cursor/keyboard. The Firefox window must be visible on screen (not covered or minimised). Prefer the non-"real" firefox_* tools unless the site ignores synthetic events or you need browser UI or keyboard shortcuts.';

const realTools = [
  ['click', 'Click with the real mouse, by ref, CSS selector or x/y.', { ...target, button: z.enum(['left', 'right', 'middle']).optional().describe('Default left.'), double: z.boolean().optional().describe('Double-click.') }],
  ['hover', 'Move the real mouse over an element or point.', target],
  ['drag', 'Drag with the real mouse (left button) from one element/point to another. Both must fit in the viewport together.', { tabId, from: endpoint, to: endpoint }],
  ['scroll', 'Scroll with the real mouse wheel over an element or point (default: middle of the page).', { ...target, notches: z.number().int().min(-50).max(50).optional().describe('Wheel notches, default 3 (down). Negative scrolls up.') }],
  ['type', 'Type with the real keyboard (US layout: ASCII, newline, tab). With ref/selector the element is clicked first; without, text goes wherever focus is inside Firefox (e.g. the address bar after ctrl+l).', { tabId, ref, selector, text: z.string(), clear: z.boolean().optional().describe('Select all and delete first.'), submit: z.boolean().optional().describe('Press Enter afterwards.') }],
  ['key', 'Press a real key combination, e.g. "ctrl+l", "ctrl+t", "Escape", "alt+Left". Works on browser UI.', { tabId, combo: z.string() }],
];

for (const [name, description, shape] of realTools) {
  mcp.registerTool(`firefox_real_${name}`, { description: description + REAL, inputSchema: shape }, async (args) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await real[name](args)) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  });
}

startBridge();
await mcp.connect(new StdioServerTransport());
// Exit when Claude Code closes our stdin, so a dead session never keeps holding the port.
for (const ev of ['end', 'close']) process.stdin.on(ev, () => process.exit(0));
log('MCP server ready');
