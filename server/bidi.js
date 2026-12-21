// Minimal WebDriver BiDi client for trusted input. Firefox only offers it when
// started with --remote-debugging-port; it listens on 127.0.0.1 with no password.
import WebSocket from 'ws';

const DEFAULT_PORT = 47829;
const RECHECK_MS = 10000;
const COMMAND_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 2000;
// session.new is only answered once Firefox has finished opening its first window.
const SESSION_TIMEOUT_MS = 10000;

export const HOW_TO_ENABLE = 'To enable trusted input: run scripts/enable-trusted-input.sh, then quit Firefox completely and start it again.';

export class BidiUnavailable extends Error {
  constructor(message, { taken = false } = {}) {
    super(message);
    this.taken = taken;
  }
}

export function createBidi({ port = Number(process.env.FIREFOX_CLAUDE_BIDI_PORT) || DEFAULT_PORT, log = () => {}, recheckMs = RECHECK_MS, commandTimeoutMs = COMMAND_TIMEOUT_MS, now = Date.now } = {}) {
  let ws = null; // set only once our session exists
  let connecting = null;
  let failure = null; // { error, at }
  let nextId = 0;
  const pending = new Map();

  function request(sock, method, params, timeoutMs) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Firefox did not answer ${method} within ${timeoutMs / 1000}s (is a dialog open on the page?).`));
      }, timeoutMs);
      pending.set(id, { sock, resolve, reject, timer });
      sock.send(JSON.stringify({ id, method, params }), (err) => {
        if (!err || !pending.has(id)) return;
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`Lost the connection to Firefox during ${method}.`));
      });
    });
  }

  function onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.type === 'success') p.resolve(msg.result);
    else p.reject(new Error(`${msg.error || 'BiDi error'}: ${msg.message || ''}`));
  }

  function onClose(sock) {
    if (ws === sock) ws = null;
    for (const [id, p] of pending) {
      if (p.sock !== sock) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error('Lost the connection to Firefox.'));
    }
  }

  function open() {
    return new Promise((resolve, reject) => {
      // Always the loopback address; no Origin header (Firefox rejects any Origin).
      const sock = new WebSocket(`ws://127.0.0.1:${port}/session`, { handshakeTimeout: CONNECT_TIMEOUT_MS, perMessageDeflate: false });
      sock.once('open', () => resolve(sock));
      sock.on('error', () => reject(new BidiUnavailable(`Trusted input is not available (no Firefox BiDi server on port ${port}). ${HOW_TO_ENABLE}`)));
      sock.on('message', onMessage);
      sock.on('close', () => onClose(sock));
    });
  }

  async function start() {
    const sock = await open();
    try {
      // "ignore": the default would silently dismiss alert/confirm/file dialogs
      // in the user's own browsing for as long as our session lives.
      await request(sock, 'session.new', { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } } }, SESSION_TIMEOUT_MS);
    } catch (e) {
      sock.close();
      if (/Maximum number of active sessions/i.test(e.message)) {
        throw new BidiUnavailable(`Trusted input is taken: another program (or another Claude session) holds Firefox's only BiDi session on port ${port}. Close it, or restart Firefox.`, { taken: true });
      }
      throw new BidiUnavailable(`Trusted input is not available: ${e.message}`);
    }
    ws = sock;
    log('BiDi session started on port', port);
  }

  // Resolves once we hold a session; rejects with BidiUnavailable.
  async function connect() {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    if (failure && now() - failure.at < recheckMs) throw failure.error;
    connecting ||= start()
      .then(() => { failure = null; })
      .catch((error) => { failure = { error, at: now() }; throw error; })
      .finally(() => { connecting = null; });
    return connecting;
  }

  async function send(method, params = {}, timeoutMs = commandTimeoutMs) {
    await connect();
    return request(ws, method, params, timeoutMs);
  }

  // Synchronous on purpose so it also works from process.on('exit'): Firefox
  // keeps a session alive after a mere disconnect, which would lock everyone out.
  function close() {
    const sock = ws;
    ws = null;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    sock.send(JSON.stringify({ id: ++nextId, method: 'session.end', params: {} }));
    sock.close();
  }

  return { port, connect, send, close };
}

let shared = null;

// One client per MCP server process, ended when the process ends.
export function sharedBidi({ log } = {}) {
  if (shared) return shared;
  shared = createBidi({ log });
  process.on('exit', () => shared.close());
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => process.exit(0));
  return shared;
}
