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
      tabs: { onRemoved: event('onRemoved'), get: async () => ({ url: tabUrl }) },
    },
    registerMethods: (m) => Object.assign(methods, m),
    resolveTabId: async (p) => p.tabId ?? 1,
    getTab: async (id) => ({ id, url: tabUrl, incognito: privateTabs.has(id) }),
  });
  let time = 1000;
  // documentUrl: by default a request comes from the page the tab shows.
  const fire = (name, details) => events[name].fn({ tabId: 1, method: 'GET', type: 'xmlhttprequest', frameId: 0, documentUrl: tabUrl, timeStamp: (time += 10), ...details });
  const start = (requestId, extra) => fire('onBeforeRequest', { requestId, url: `http://site/${requestId}`, ...extra });
  const done = (requestId, extra) => fire('onCompleted', { requestId, statusCode: 200, statusLine: 'HTTP/1.1 200 OK', fromCache: false, ...extra });
  // Results come from another vm realm, so normalise them for deepEqual.
  const get = async (p = {}) => JSON.parse(JSON.stringify(await methods.network_requests(p)));
  const show = (url) => { tabUrl = url; };
  // A top-level page load that replaces the page: the request starts while the old one shows.
  const load_ = async (id, url) => {
    start(id, { type: 'main_frame', url });
    show(url);
    done(id, { type: 'main_frame' });
  };
  const urls = async (p) => (await get(p)).requests.map((e) => e.url);
  return { events, privateTabs, fire, start, done, get, urls, show, load: load_ };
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
  n.show('http://site/nav2');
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

const A = 'https://bank.example/account?token=1';
const B = 'https://other.example/';

test("one site's requests are never listed under another site (back/forward cache)", async () => {
  const n = load();
  await n.load('a', A);
  n.start('a1', { url: 'https://api.example/a1' }); // the URL's own host doesn't matter
  await n.load('b', B);
  n.start('b1', { url: 'https://api.example/b1' });
  await new Promise(setImmediate); // B replaced A, so A's list is dropped
  n.show(A); // Back: from Firefox's page cache, no request
  assert.match((await n.get()).note, /Reload/);
  n.start('a2', { url: 'https://api.example/a2' });
  assert.deepEqual(await n.urls(), ['https://api.example/a2']);
  n.show(B); // Forward, also from the cache
  n.start('b2', { url: 'https://api.example/b2' });
  assert.deepEqual(await n.urls(), [B, 'https://api.example/b1', 'https://api.example/b2']);
});

test('back before the new page asked for anything restores the old list', async () => {
  const n = load();
  await n.load('a', A);
  await n.load('b', B);
  n.show(A);
  assert.deepEqual(await n.urls(), [A]);
});

test('a site with nothing recorded gets a note, not another list', async () => {
  const n = load();
  await n.load('a', A);
  n.show(B);
  const hidden = await n.get();
  assert.equal(hidden.total, 0);
  assert.deepEqual(hidden.requests, []);
  assert.match(hidden.note, /Reload/);
});

test('a download or a 204 leaves the page and its list', async () => {
  const n = load();
  await n.load('a', A);
  n.start('x', { url: 'https://bank.example/x' });
  n.start('dl', { type: 'main_frame', url: 'https://bank.example/file.zip' });
  // Still loading, the page is still shown.
  assert.deepEqual(await n.urls(), [A, 'https://bank.example/x', 'https://bank.example/file.zip']);
  n.done('dl', { type: 'main_frame' });
  n.done('x'); // a request from before the click still completes
  const r = await n.get();
  assert.equal(r.total, 3);
  assert.equal(r.requests[1].status, 200);
});

test('several downloads with no read between them, then more requests and a pushState', async () => {
  const n = load();
  await n.load('a', A);
  for (const id of ['d1', 'd2', 'd3']) {
    n.start(id, { type: 'main_frame', url: `https://bank.example/${id}` });
    n.done(id, { type: 'main_frame' });
  }
  n.start('later', { url: 'https://bank.example/later' });
  await new Promise(setImmediate);
  n.show('https://bank.example/pushed'); // history.pushState
  assert.deepEqual((await n.urls()).map((u) => u.split('/').pop()), ['account?token=1', 'd1', 'd2', 'd3', 'later']);
});

test('a new page of the same site starts a fresh list, also for a reload and pushState keeps it', async () => {
  const n = load();
  await n.load('a', 'https://bank.example/one');
  await n.load('b', 'https://bank.example/two');
  assert.deepEqual(await n.urls(), ['https://bank.example/two']);
  await n.load('c', 'https://bank.example/two'); // reload
  assert.equal((await n.get()).total, 1);
  n.show('https://bank.example/three');
  assert.equal((await n.get()).total, 1);
});

test('a reload of a page with a #fragment starts a fresh list', async () => {
  const n = load();
  n.show('https://bank.example/one#top');
  n.start('old', { url: 'https://bank.example/old' });
  n.start('r', { type: 'main_frame', url: 'https://bank.example/one' });
  n.done('r', { type: 'main_frame' });
  assert.deepEqual(await n.urls(), ['https://bank.example/one']);
});

test('redirect hops to another host stay with the page they led to', async () => {
  const n = load();
  n.show(B);
  n.start('r', { type: 'main_frame', url: 'http://bank.example/' });
  n.fire('onBeforeRedirect', { requestId: 'r', type: 'main_frame', statusCode: 301 });
  n.start('r', { type: 'main_frame', url: 'https://www.bank.example/' });
  n.show('https://www.bank.example/');
  n.done('r', { type: 'main_frame' });
  assert.deepEqual(await n.urls(), ['http://bank.example/', 'https://www.bank.example/']);
});

test("requests from frames belong to the top page", async () => {
  const n = load();
  await n.load('a', A);
  const frame = { frameId: 5, documentUrl: 'https://ads.example/', frameAncestors: [{ url: 'https://mid.example/' }, { url: A }] };
  n.start('f', { url: 'https://ads.example/f', ...frame });
  assert.equal((await n.get()).total, 2);
  n.show('https://ads.example/');
  assert.equal((await n.get()).total, 0);
});

test('clear also empties the list kept while a download is loading', async () => {
  const n = load();
  await n.load('a', A);
  n.start('dl', { type: 'main_frame', url: 'https://bank.example/big.zip' });
  assert.equal((await n.get({ clear: true })).total, 2);
  assert.equal((await n.get()).total, 0);
});
