// E2E for firefox_network_requests in headless Firefox.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const HTTP = 8772;
const BASE = `http://127.0.0.1:${HTTP}`;
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// A server that never answers (in-flight and aborted requests) and a port with nothing on it.
const slow = http.createServer(() => {});
const slowPort = await listen(slow);
const spare = net.createServer();
const closedPort = await listen(spare);
await new Promise((resolve) => spare.close(resolve));

// A page with a link that only downloads a file and one that answers 204 (the fixture server
// can't set headers).
const files = http.createServer((req, res) => {
  if (req.url === '/file') res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="network-file.bin"' }).end('data');
  else if (req.url === '/nothing') res.writeHead(204).end();
  else if (req.url === '/page') res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><a id="file" href="/file">file</a> <a id="nothing" href="/nothing">nothing</a>');
  else res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
});
await new Promise((resolve) => files.listen(8794, '127.0.0.1', resolve));
const FILES = 'http://127.0.0.1:8794';

// Firefox saves downloads without asking: point its download folder at a temporary one.
const config = await mkdtemp(path.join(os.tmpdir(), 'network-e2e-'));
const downloads = path.join(config, 'downloads');
await writeFile(path.join(config, 'user-dirs.dirs'), `XDG_DOWNLOAD_DIR="${downloads}"\n`);
process.env.XDG_CONFIG_HOME = config;

const h = await startHarness({ wsPort: 47912, httpPort: HTTP, fixturesDir: path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures') });
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

try {
  const { tabId } = await h.tool('new_tab');
  await sleep(500);
  const list = (args = {}) => h.tool('network_requests', { tabId, ...args });
  const find = (r, end) => r.requests.filter((e) => e.url.endsWith(end));
  // webRequest events reach the extension a little after the page (and navigate) is
  // done, so poll until the list shows what the test expects, then assert on it.
  async function listWhen(args, ready) {
    const end = Date.now() + 5000;
    for (;;) {
      const r = await list(args);
      if (ready(r) || Date.now() > end) return r;
      await sleep(100);
    }
  }
  const PAGE = `${BASE}/network.html?closed=${closedPort}&slow=${slowPort}`;
  await h.tool('navigate', { tabId, url: PAGE });
  assert.equal((await h.tool('wait_for', { tabId, text: 'finished', timeoutMs: 15000 })).found, true, 'fixture did not finish');
  const all = await listWhen({}, (r) => r.requests.some((e) => e.url.endsWith('/abort') && e.error));
  console.log(JSON.stringify(all, null, 1));

  await check('document first, script and image recorded', () => {
    assert.equal(all.url, PAGE);
    assert.equal(all.total, all.requests.length);
    assert.deepEqual([all.requests[0].url, all.requests[0].type, all.requests[0].status], [PAGE, 'document', 200]);
    for (const [end, type] of [['network-script.js', 'script'], ['network-image.svg', 'image']]) {
      const [e] = find(all, end);
      assert.deepEqual([e?.type, e?.status, e?.method], [type, 200, 'GET'], end);
      assert.ok(e.size > 0 && e.ms >= 0 && !Number.isNaN(Date.parse(e.time)), JSON.stringify(e));
    }
  });
  await check('fetch ok and cached', () => {
    const [first, second] = find(all, 'two.html?ok');
    assert.deepEqual([first.type, first.status, first.statusText, first.fromCache], ['xhr', 200, 'OK', false]);
    assert.equal(second.fromCache, true);
  });
  await check('404', () => assert.equal(find(all, '/network-missing')[0]?.status, 404));
  await check('closed port', () => {
    const [e] = find(all, '/refused');
    assert.deepEqual([e.status, e.error], [null, 'NS_ERROR_CONNECTION_REFUSED']);
  });
  await check('redirect: one entry per hop', () => {
    const [a] = find(all, '/network-redirect');
    const [b] = find(all, '/network-redirect/');
    assert.deepEqual([a?.status, b?.status], [301, 200]);
  });
  await check('in flight and aborted', () => {
    const [hang] = find(all, '/hang');
    assert.deepEqual([hang.status, hang.ms, hang.error], [null, null, undefined]);
    assert.ok(find(all, '/abort')[0].error, 'aborted request has no error');
  });
  await check('filters', async () => {
    const failures = (await list({ failedOnly: true })).requests.map((e) => new URL(e.url).pathname).sort();
    assert.deepEqual(failures, ['/abort', '/network-missing', '/refused']);
    assert.deepEqual((await list({ type: 'script' })).requests.map((e) => e.url), [`${BASE}/network-script.js`]);
    assert.equal((await list({ urlPattern: 'two.html' })).total, 2);
    const last = await list({ limit: 2 });
    assert.equal(last.total, all.total);
    assert.deepEqual(last.requests.map((e) => e.url), all.requests.slice(-2).map((e) => e.url));
  });
  await check('navigation resets the list', async () => {
    await h.tool('navigate', { tabId, url: `${BASE}/network-two.html` });
    const r = await listWhen({}, (l) => l.requests[0]?.url.endsWith('two.html') && l.requests[0].status);
    assert.deepEqual(r.requests.map((e) => [e.url, e.type, e.status]), [[`${BASE}/network-two.html`, 'document', 200]]);
  });
  await check('redirected navigation keeps both hops', async () => {
    await h.tool('navigate', { tabId, url: `${BASE}/network-redirect` });
    const r = await listWhen({ type: 'document' }, (l) => l.requests.length === 2 && l.requests[1].status);
    assert.deepEqual(r.requests.map((e) => [e.url, e.status]), [[`${BASE}/network-redirect`, 301], [`${BASE}/network-redirect/`, 200]]);
  });
  await check("going back to another site doesn't show the first site's requests", async () => {
    await h.tool('navigate', { tabId, url: `http://localhost:${HTTP}/network-two.html?secret=1` });
    const there = await listWhen({}, (l) => l.requests[0]?.url.includes('secret=1') && l.requests[0].status);
    assert.equal(there.total, 1, JSON.stringify(there));
    await h.tool('go_back', { tabId });
    const back = await list();
    console.log('after going back:', JSON.stringify(back));
    assert.equal(new URL(back.url).host, `127.0.0.1:${HTTP}`);
    assert.ok(!JSON.stringify(back.requests).includes('localhost'), 'the other site is listed');
    await h.tool('reload', { tabId });
    await listWhen({}, (l) => l.requests[0]?.status);
  });
  await check('back and forward through the page cache: each site keeps its own requests', async () => {
    const a = `${BASE}/network-ping.html?a`;
    const b = `http://localhost:${HTTP}/network-ping.html?b`;
    const pings = (r, host) => r.requests.filter((e) => e.url.endsWith(`ping=${host}`)).length;
    const js = async (code) => (await h.tool('eval_js', { tabId, code })).result;
    const only = (r, host, other) =>
      assert.deepEqual(r.requests.filter((e) => new URL(e.url).hostname !== host).map((e) => e.url), [], `${other} is listed under ${host}`);
    await h.tool('navigate', { tabId, url: a });
    await listWhen({ limit: 500 }, (r) => pings(r, '127.0.0.1') > 0);
    await h.tool('navigate', { tabId, url: b });
    await listWhen({ limit: 500 }, (r) => pings(r, 'localhost') > 0);

    await h.tool('go_back', { tabId });
    assert.equal(await js('window.fromPageCache'), true, 'A was not restored from the page cache');
    await sleep(800);
    const onA = await list({ limit: 500 });
    only(onA, '127.0.0.1', 'localhost');
    const before = pings(onA, '127.0.0.1');
    assert.ok(before > 0, `A's requests are missing: ${onA.note}`);
    assert.ok(pings(await listWhen({ limit: 500 }, (r) => pings(r, '127.0.0.1') > before), '127.0.0.1') > before, 'new requests of A are missing');

    await h.tool('go_forward', { tabId });
    assert.equal(await js('window.fromPageCache'), true, 'B was not restored from the page cache');
    await sleep(800);
    const onB = await list({ limit: 500 });
    only(onB, 'localhost', '127.0.0.1');
    assert.ok(pings(onB, 'localhost') > 0, `B's requests are missing: ${onB.note}`);
  });
  await check('a download or a 204 keeps the page\'s list, pushState too', async () => {
    const page = `${FILES}/page`;
    const js = (code) => h.tool('eval_js', { tabId, code });
    await h.tool('navigate', { tabId, url: page });
    await js('fetch("/early").then(() => 1)');
    await listWhen({}, (r) => find(r, '/early')[0]?.status);
    const expect = async (ends, what) => {
      const r = await listWhen({}, (l) => ends.every((end) => find(l, end)[0]?.status));
      assert.equal(r.url.startsWith(FILES), true, r.url);
      for (const end of ends) assert.ok(find(r, end).length, `${what}: ${end} is missing from ${JSON.stringify(r.requests.map((e) => e.url))} ${r.note ?? ''}`);
    };
    await h.tool('click', { tabId, selector: '#file' });
    await sleep(1500);
    await expect(['/page', '/early', '/file'], 'after a download');
    assert.ok((await readdir(downloads)).includes('network-file.bin'), 'the file was not downloaded');
    await h.tool('click', { tabId, selector: '#nothing' });
    await sleep(800);
    await js('fetch("/late").then(() => 1)');
    await expect(['/page', '/early', '/file', '/nothing', '/late'], 'after a 204');
    await js('history.pushState(null, "", "/pushed"); 1');
    await expect(['/page', '/late'], 'after pushState');
  });
  await check('clear', async () => {
    assert.ok((await list({ clear: true })).total > 0);
    assert.equal((await list()).total, 0);
  });
  await check('unknown tab', () => assert.rejects(h.tool('network_requests', { tabId: 999999 }), /No tab with id/));
} finally {
  await h.cleanup();
  slow.closeAllConnections();
  slow.close();
  files.closeAllConnections();
  files.close();
  await rm(config, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) failed` : 'all network checks passed');
process.exit(failed ? 1 : 0);
