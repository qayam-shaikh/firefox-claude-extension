import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../extension/features/network.js', import.meta.url), 'utf8');

function load() {
  const events = {};
  const event = (name) => ({ addListener: (fn, ...rest) => { events[name] = { fn, rest }; } });
  const methods = {};
  const privateTabs = new Set();
  let tabUrl = 'http://site/';
  const names = ['onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'];
  vm.runInNewContext(SOURCE, {
    URL, // a bare vm context has no web globals
    browser: {
      webRequest: Object.fromEntries(names.map((n) => [n, event(n)])),
      tabs: { onRemoved: event('onRemoved') },
    },
    registerMethods: (m) => Object.assign(methods, m),
    resolveTabId: async (p) => p.tabId ?? 1,
    getTab: async (id) => ({ id, url: tabUrl, incognito: privateTabs.has(id) }),
  });
  let time = 1000;
  const fire = (name, details) => events[name].fn({ tabId: 1, method: 'GET', type: 'xmlhttprequest', timeStamp: (time += 10), ...details });
  const start = (requestId, extra) => fire('onBeforeRequest', { requestId, url: `http://site/${requestId}`, ...extra });
  const done = (requestId, extra) => fire('onCompleted', { requestId, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', fromCache: false, ...extra });
  // Results come from another vm realm, so normalise them for deepEqual.
  const get = async (p = {}) => JSON.parse(JSON.stringify(await methods.network_requests(p)));
  return { events, privateTabs, fire, start, done, get, show: (url) => { tabUrl = url; } };
}

test('listeners are non-blocking and ask for no headers or bodies', () => {
  const { events } = load();
  for (const n of ['onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']) {
    assert.equal(events[n].rest.length, 1, n);
    assert.deepEqual(Object.keys(events[n].rest[0]), ['urls']);
  }
});

test('completed, failed and in-flight entries', async () => {
  const n = load();
  n.start('a');
  n.done('a', { responseSize: 321, fromCache: true });
  n.start('b', { method: 'POST' });
  n.fire('onErrorOccurred', { requestId: 'b', error: 'NS_ERROR_CONNECTION_REFUSED' });
  n.start('c');
  const r = await n.get();
  assert.equal(r.url, 'http://site/');
  assert.equal(r.total, 3);
  const [a, b, c] = r.requests;
  assert.deepEqual(a, { url: 'http://site/a', method: 'GET', type: 'xhr', status: 200, statusText: 'OK', ms: 10, size: 321, fromCache: true, time: new Date(1010).toISOString() });
  assert.equal(b.status, null);
  assert.equal(b.method, 'POST');
  assert.equal(b.error, 'NS_ERROR_CONNECTION_REFUSED');
  assert.deepEqual([c.status, c.ms, c.error], [null, null, undefined]);
});

test('each redirect hop is its own entry', async () => {
  const n = load();
  n.start('r');
  n.fire('onBeforeRedirect', { requestId: 'r', statusCode: 302, statusLine: 'HTTP/1.1 302 Found' });
  n.start('r', { url: 'http://site/final' });
  n.done('r');
  const r = await n.get();
  assert.deepEqual(r.requests.map((e) => [e.url, e.status]), [['http://site/r', 302], ['http://site/final', 200]]);
});

test('filters: urlPattern, type, failedOnly, limit', async () => {
  const n = load();
  n.start('app.js', { type: 'script' });
  n.done('app.js');
  n.start('pic', { type: 'imageset' });
  n.done('pic', { statusCode: 404, statusLine: 'HTTP/2.0 404 ' });
  n.start('api');
  n.fire('onErrorOccurred', { requestId: 'api', error: 'x' });
  n.start('beacon', { type: 'beacon' });
  const urls = async (p) => (await n.get(p)).requests.map((e) => e.url.slice(12));
  assert.deepEqual(await urls({ urlPattern: 'ap' }), ['app.js', 'api']);
  assert.deepEqual(await urls({ type: 'image' }), ['pic']);
  assert.deepEqual(await urls({ type: 'other' }), ['beacon']);
  assert.deepEqual(await urls({ failedOnly: true }), ['pic', 'api']);
  assert.deepEqual(await urls({ limit: 2 }), ['api', 'beacon']);
  assert.equal((await n.get({ limit: 2 })).total, 4);
});

test('clear empties the list and ignores late events', async () => {
  const n = load();
  n.start('a');
  assert.equal((await n.get({ clear: true })).total, 1);
  n.done('a');
  assert.equal((await n.get()).total, 0);
});

test('top-level navigation resets the list but keeps itself and its redirects', async () => {
  const n = load();
  n.start('old');
  n.start('frame', { type: 'sub_frame' });
  n.start('nav', { type: 'main_frame' });
  n.fire('onBeforeRedirect', { requestId: 'nav', statusCode: 301 });
  n.start('nav', { type: 'main_frame', url: 'http://site/nav2' });
  n.done('old');
  const r = await n.get();
  assert.deepEqual(r.requests.map((e) => [e.url, e.type, e.status]), [['http://site/nav', 'document', 301], ['http://site/nav2', 'document', null]]);
});

test('caps at 500 per tab, cuts URLs, drops closed tabs, skips private and tabless', async () => {
  const n = load();
  for (let i = 0; i < 510; i++) n.start(`q${i}`);
  let r = await n.get({ limit: 500 });
  assert.equal(r.total, 500);
  assert.equal(r.requests[0].url, 'http://site/q10');
  n.done('q0');
  n.start('long', { url: 'http://site/' + 'x'.repeat(5000) });
  r = await n.get({ limit: 1 });
  assert.equal(r.requests[0].url.length, 2000);
  n.events.onRemoved.fn(1);
  assert.equal((await n.get()).total, 0);
  n.start('p', { tabId: 2, incognito: true });
  n.start('p2', { tabId: 2, cookieStoreId: 'firefox-private' });
  n.start('bg', { tabId: -1 });
  assert.equal((await n.get({ tabId: 2 })).total, 0);
  assert.equal((await n.get({ tabId: -1 })).total, 0);
  n.privateTabs.add(3);
  await assert.rejects(n.get({ tabId: 3 }), /private windows/);
});

test("one site's requests are never listed under another site (back/forward cache)", async () => {
  const n = load();
  n.start('nav', { type: 'main_frame', url: 'https://bank.example/account?token=1' });
  n.done('nav');
  n.start('x');
  n.show('https://other.example/'); // went back: no request, so the old list is still there
  const hidden = await n.get();
  assert.equal(hidden.total, 0);
  assert.deepEqual(hidden.requests, []);
  assert.match(hidden.note, /Reload/);
  n.show('https://bank.example/account');
  assert.equal((await n.get()).total, 2);
});
