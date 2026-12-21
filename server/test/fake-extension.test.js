import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const index = fileURLToPath(new URL('../index.js', import.meta.url));

async function freePort() {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

async function connectExt(port, origin) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));
    if (m.type !== 'call') return;
    let data;
    if (m.method === 'list_tabs') data = [{ tabId: 1, windowId: 1, url: 'https://example.com/', title: 'Example', active: true }];
    else if (m.method === 'screenshot') data = { dataUrl: 'data:image/png;base64,' + PNG };
    else return ws.send(JSON.stringify({ id: m.id, type: 'result', ok: false, error: 'nope' }));
    ws.send(JSON.stringify({ id: m.id, type: 'result', ok: true, data }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', version: 1, browser: 'firefox test' }));
  return ws;
}

test('server bridges MCP tools to fake extension', async () => {
  const port = await freePort();
  const transport = new StdioClientTransport({
    command: process.execPath, args: [index],
    env: { ...process.env, FIREFOX_CLAUDE_PORT: String(port) }, stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'firefox_list_tabs'));

    // not connected yet
    const r0 = await client.callTool({ name: 'firefox_list_tabs', arguments: {} });
    assert.equal(r0.isError, true);
    assert.match(r0.content[0].text, /Firefox extension not connected/);

    // bad origins rejected
    for (const origin of ['http://evil.com', undefined]) {
      const bad = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
      const code = await new Promise((resolve) => {
        bad.on('error', () => {});
        bad.on('open', () => resolve(-1));
        bad.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        bad.on('close', () => resolve(0));
      });
      assert.notEqual(code, -1, `origin ${origin} must be rejected`);
    }

    const ws = await connectExt(port, 'moz-extension://test');
    await new Promise((r) => setTimeout(r, 100));

    const r1 = await client.callTool({ name: 'firefox_list_tabs', arguments: {} });
    assert.ok(!r1.isError);
    assert.equal(JSON.parse(r1.content[0].text)[0].title, 'Example');

    const r2 = await client.callTool({ name: 'firefox_screenshot', arguments: {} });
    assert.equal(r2.content[0].type, 'image');
    assert.equal(r2.content[0].mimeType, 'image/png');
    assert.equal(r2.content[0].data, PNG);

    const r3 = await client.callTool({ name: 'firefox_click', arguments: { ref: 'e1' } });
    assert.equal(r3.isError, true);
    assert.equal(r3.content[0].text, 'nope');

    // A pop-up the extension answered shows up in the next result, once.
    ws.send(JSON.stringify({ type: 'event', event: 'dialog', data: { tabId: 1, type: 'confirm', message: 'Delete?', answer: false } }));
    ws.send(JSON.stringify({ type: 'event', event: 'unknown', data: {} }));
    await new Promise((r) => setTimeout(r, 100));
    const r4 = await client.callTool({ name: 'firefox_list_tabs', arguments: {} });
    assert.equal(JSON.parse(r4.content[1].text).popups[0].message, 'Delete?');
    const r5 = await client.callTool({ name: 'firefox_list_tabs', arguments: {} });
    assert.equal(r5.content.length, 1);
    ws.close();
  } finally {
    await client.close();
  }
});
