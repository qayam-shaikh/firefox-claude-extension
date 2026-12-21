// extension/background.js in a vm: nothing may run before the permission check is loaded.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/background.js', import.meta.url), 'utf8');

async function load() {
  const sent = [];
  let socket;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    constructor() { socket = this; }
    send(s) { sent.push(JSON.parse(s)); }
  }
  const listener = { addListener() {}, removeListener() {} };
  const context = vm.createContext({
    WebSocket: FakeWebSocket, setTimeout, clearTimeout, setInterval, clearInterval, CONFIG: { port: 1 },
    browser: {
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: listener, getLastFocused: async () => ({ focused: true }) },
      runtime: { onMessage: listener },
      storage: { local: { get: async () => ({}) } },
    },
  });
  vm.runInContext(code, context);
  await new Promise((r) => setImmediate(r));
  const call = async (method) => {
    await socket.onmessage({ data: JSON.stringify({ id: '1', type: 'call', method }) });
    return sent.at(-1);
  };
  return { sent, call, run: (js) => vm.runInContext(js, context) };
}

test('every call is refused until the permission check is in place', async () => {
  const { call, run } = await load();
  run('registerMethods({ probe: async () => ({ secret: 1 }) })');
  for (const method of ['probe', 'list_tabs', 'get_text']) {
    const reply = await call(method);
    assert.equal(reply.ok, false, method);
    assert.match(reply.error, /permission check isn't loaded/);
  }
  run('siteGateReady = true');
  assert.deepEqual((await call('probe')).data, { secret: 1 });
});

test('a hook that throws refuses the call', async () => {
  const { call, run } = await load();
  run('siteGateReady = true; registerMethods({ probe: async () => ({ secret: 1 }) }); addBeforeHook(async () => { throw new Error("no") })');
  assert.deepEqual(await call('probe'), { id: '1', type: 'result', ok: false, error: 'no' });
});

test('events go to the server', async () => {
  const { sent, run } = await load();
  run('sendEvent("dialog", { type: "alert" })');
  assert.deepEqual(sent, [{ type: 'event', event: 'dialog', data: { type: 'alert' } }]);
});
