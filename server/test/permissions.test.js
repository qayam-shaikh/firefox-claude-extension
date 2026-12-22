// Decision logic of extension/features/permissions.js, run in a vm with a fake browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/features/permissions.js', import.meta.url), 'utf8');
const EXT = 'moz-extension://abc/';
const DENIED = /didn't allow/;

function event() {
  const fns = [];
  return { addListener: (f) => fns.push(f), emit: (...a) => fns.map((f) => f(...a)) };
}

// timeoutScale shrinks the 22s approval wait.
async function load({ storage = {}, tabs = [], config = {}, earlierHooks = [] } = {}) {
  const store = { ...storage };
  const tabMap = new Map(tabs.map((t) => [t.id, { status: 'complete', ...t }]));
  const windows = [];
  const onUpdated = event(); const onRemoved = event(); const onWindowRemoved = event(); const onMessage = event();
  const env = { active: tabs[0]?.id, connects: 0, reconnects: 0, loadedEvent: null, nextTab: 50 };
  let nextWindow = 100;
  const browser = {
    storage: { local: {
      get: async (keys) => Object.fromEntries([keys].flat().filter((k) => k in store).map((k) => [k, structuredClone(store[k])])),
      set: async (o) => { Object.assign(store, structuredClone(o)); },
    } },
    runtime: { id: 'me@local', getURL: (p) => EXT + p, onMessage },
    tabs: {
      get: async (id) => { if (!tabMap.has(id)) throw new Error('no tab'); return { ...tabMap.get(id) }; },
      query: async () => [{ ...tabMap.get(env.active) }],
      onUpdated, onRemoved,
    },
    windows: {
      create: async (o) => { const w = { id: nextWindow++, url: o.url }; windows.push(w); return w; },
      remove: async (id) => { windows.find((w) => w.id === id).closed = true; onWindowRemoved.emit(id); },
      onRemoved: onWindowRemoved,
    },
  };
  const methods = {
    list_tabs: async () => [], get_text: async (p) => ({ text: 'secret of tab ' + p.tabId }),
    navigate: async (p) => { if (env.slow) return env.slow(p); env.setUrl(p.tabId, env.redirect || p.url); return { url: env.redirect || p.url, title: 'T' }; },
    new_tab: async (p) => {
      if (env.noNewTabs) throw new Error('no window');
      const id = env.nextTab++;
      tabMap.set(id, { id, url: p.url, status: 'complete', ...env.opening });
      return { tabId: id };
    },
  };
  const context = {
    browser, URL, crypto, console, methods, CONFIG: { askBeforeNewSites: true, claudeTabGroup: true, onlyClaudeGroup: false, ...config },
    setTimeout: (f, ms, ...a) => setTimeout(f, ms / (env.timeoutScale || 1), ...a), clearTimeout,
    window: { addEventListener: (_, f) => { env.loadedEvent = f; } },
    beforeHooks: [...earlierHooks], addBeforeHook: (f) => context.beforeHooks.push(f),
    registerMethods: (o) => Object.assign(methods, o),
    resolveTabId: async (p) => p.tabId ?? env.active,
    getTab: (id) => browser.tabs.get(id), waitComplete: async () => {},
    connect: () => { env.connects++; }, reconnectNow: () => { env.reconnects++; context.connect(); },
  };
  vm.createContext(context);
  context.siteGateReady = false;
  vm.runInContext(code, context);
  assert.equal(context.siteGateReady, false, 'calls allowed before every method is wrapped');
  env.loadedEvent();
  assert.equal(context.siteGateReady, true);
  const update = (id, changes, info) => { Object.assign(tabMap.get(id), changes); onUpdated.emit(id, info, { ...tabMap.get(id) }); };
  env.update = update;
  env.setUrl = (id, url) => update(id, { url }, { url });
  env.loaded = (id) => update(id, { status: 'complete' }, { status: 'complete' });
  env.addTab = (t) => tabMap.set(t.id, { status: 'complete', ...t });
  env.closeTab = (id) => { tabMap.delete(id); onRemoved.emit(id); };
  env.run = async (method, params = {}) => {
    for (const h of context.beforeHooks) await h(method, params);
    return methods[method] ? methods[method](params) : {};
  };
  env.open = () => windows.filter((w) => !w.closed);
  env.windows = windows;
  env.send = (msg, sender) => onMessage.emit(msg, sender).find((r) => r !== undefined);
  env.page = (w = env.open()[0]) => ({ id: 'me@local', url: w.url, tab: { windowId: w.id } });
  env.opened = async () => {
    for (let i = 0; !env.open().length; i++) { assert.ok(i < 2000, 'no question opened'); await tick(); }
  };
  env.answer = async (decision) => {
    await env.opened();
    const w = env.open()[0];
    const id = new URL(w.url).searchParams.get('id');
    return env.send({ type: 'perm_answer', id, decision }, env.page(w));
  };
  env.popup = (msg) => env.send(msg, { id: 'me@local', url: EXT + 'popup.html' });
  env.store = store;
  env.context = context;
  env.close = (w) => { w.closed = true; onWindowRemoved.emit(w.id); };
  await tick();
  return env;
}

const tick = () => new Promise((r) => setImmediate(r));
const tab = (id, url) => ({ id, url });
const site = 'https://example.com/a';
// Run a call that must ask; answer it; return the call's outcome.
async function decided(env, decision, method, params) {
  const call = env.run(method, params);
  call.catch(() => {});
  await env.answer(decision);
  return call;
}
// Which host does this call ask about? Denies it.
async function asksFor(env, method, params) {
  const call = env.run(method, params);
  const failed = assert.rejects(call, DENIED);
  await env.opened();
  const id = new URL(env.open()[0].url).searchParams.get('id');
  const { host } = await env.send({ type: 'perm_question', id }, env.page());
  await env.answer('deny');
  await failed;
  return host;
}

test('a new site asks; allow once, always and deny', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  assert.deepEqual(await decided(env, 'once', 'get_text', {}), { text: 'secret of tab 1' });
  await env.run('get_text', {});
  assert.equal(env.windows.length, 1);
  assert.equal(env.store.allowedSites, undefined);

  env.setUrl(1, 'https://other.test/');
  await decided(env, 'always', 'get_text', {});
  assert.deepEqual(env.store.allowedSites, ['other.test']);

  env.setUrl(1, 'https://no.test/');
  await assert.rejects(decided(env, 'deny', 'get_text', {}), DENIED);
  await assert.rejects(env.run('get_text', {}), DENIED); // remembered: no new window
  assert.equal(env.windows.length, 3);
});

test('closing the window means no', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  const call = env.run('get_text', {});
  const failed = assert.rejects(call, DENIED);
  await env.opened();
  env.close(env.open()[0]);
  await failed;
});

test('host matching is exact', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['example.com'] } });
  for (const ok of ['http://example.com/x', 'https://EXAMPLE.com:443/', 'https://user:pw@example.com/']) {
    env.setUrl(1, ok);
    await env.run('get_text', {});
  }
  assert.equal(env.windows.length, 0);
  const others = [
    ['https://example.com.evil.com/', 'example.com.evil.com'],
    ['https://example.com@evil.com/', 'evil.com'],
    ['https://path.test/example.com', 'path.test'],
    ['https://evilexample.com/', 'evilexample.com'],
    ['https://sub.example.com/', 'sub.example.com'],
    ['https://example.com:8443/', 'example.com:8443'],
    ['https://example.com./', 'example.com.'],
    ['https://exаmple.com/', 'xn--exmple-4nf.com'], // Cyrillic a
  ];
  for (const [url, host] of others) {
    env.setUrl(1, url);
    assert.equal(await asksFor(env, 'get_text', {}).catch((e) => { throw new Error(url + ' ' + e.message); }), host, url);
  }
});

test('destinations: only full http(s) addresses, gated by where they lead', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  for (const url of ['file:///etc/passwd', 'data:text/html,x', 'javascript:alert(1)', 'blob:https://example.com/x',
    'view-source:https://example.com', 'about:config', 'moz-extension://abc/approve.html', 'approve.html', 'example.com', 'ftp://example.com/']) {
    await assert.rejects(env.run('navigate', { url }), /Claude can't use|Not a full web address/, url);
    await assert.rejects(env.run('new_tab', { url }), /Claude can't use|Not a full web address/, url);
  }
  assert.equal(env.windows.length, 0);
  await env.run('new_tab', {});
  await env.run('new_tab', { url: 'about:blank' });
  // The current site is irrelevant; the destination is what gets asked about.
  assert.equal(await asksFor(env, 'navigate', { url: 'https://dest.test/p' }), 'dest.test');
});

test('unknown methods with a tab are gated; the ungated list is exact', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  for (const m of ['list_tabs', 'close_tab', 'activate_tab', 'real_input_allowed', 'gif_target', 'site_permissions']) {
    await env.context.beforeHooks[0](m, { tabId: 1 });
  }
  assert.equal(env.windows.length, 0);
  assert.equal(await asksFor(env, 'some_future_method', {}), 'example.com');
});

test('everything else is refused while a question is open', async () => {
  const env = await load({ tabs: [tab(1, site), tab(2, 'https://ok.test/')], storage: { allowedSites: ['ok.test'] } });
  const call = env.run('get_text', { tabId: 1 });
  await env.opened();
  for (const [m, p] of [['list_tabs'], ['activate_tab', { tabId: 2 }], ['close_tab', { tabId: 2 }], ['real_input_allowed'], ['site_permissions'],
    ['focus_state', { tabId: 1 }], ['pointer_target', { tabId: 1 }], ['get_text', { tabId: 2 }], ['navigate', { tabId: 1, url: 'https://ok.test/' }],
    ['new_tab', {}], ['new_tab', { url: 'https://third.test/' }]]) {
    await assert.rejects(env.run(m, { ...p }), /Nothing else runs/, m);
  }
  assert.equal(env.open().length, 1);
  await env.answer('once');
  await call;
});

test('after the timeout the window stays; a retry works once decided', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  env.timeoutScale = 1000;
  await assert.rejects(env.run('get_text', {}), /Waiting for the user to allow example\.com/);
  await assert.rejects(env.run('get_text', {}), /Waiting for the user to allow example\.com/);
  assert.equal(env.windows.length, 1);
  assert.equal(env.open().length, 1);
  await env.answer('once');
  await env.run('get_text', {});
});

test('new_tab allow once binds to the tab it creates, also on a retry', async () => {
  const env = await load({ tabs: [tab(1, 'about:newtab')] });
  env.timeoutScale = 1000;
  await assert.rejects(env.run('new_tab', { url: site }), /Waiting/);
  await env.answer('once');
  await env.run('new_tab', { url: site });
  await env.run('get_text', { tabId: 50 });
  env.addTab(tab(2, site));
  assert.equal(await asksFor(env, 'get_text', { tabId: 2 }), 'example.com');
});

test('two new tabs at once: allow once is for one of them, the other asks before it loads', async () => {
  const env = await load({ tabs: [tab(1, 'about:blank')] });
  const calls = [env.run('new_tab', { url: site }), env.run('new_tab', { url: site })];
  const ended = Promise.allSettled(calls);
  await env.answer('once');
  await env.answer('deny');
  assert.deepEqual((await ended).map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(env.nextTab, 51);
  assert.equal(env.windows.length, 2);
  assert.deepEqual(await env.run('get_text', { tabId: 50 }), { text: 'secret of tab 50' });
});

test('a new tab that fails does not leave its allow once behind', async () => {
  const env = await load({ tabs: [tab(1, 'about:blank')] });
  env.noNewTabs = true;
  await assert.rejects(decided(env, 'once', 'new_tab', { url: site }), /no window/);
  env.noNewTabs = false;
  assert.equal(await asksFor(env, 'new_tab', { url: site }), 'example.com');
});

test('allow once ends on leaving the site, after an hour, and with the tab', async (t) => {
  const env = await load({ tabs: [tab(1, site), tab(2, site)] });
  await decided(env, 'once', 'get_text', { tabId: 1 });
  env.setUrl(1, 'https://example.com/b');
  await env.run('get_text', { tabId: 1 });
  env.setUrl(1, 'https://away.test/');
  env.setUrl(1, site);
  await decided(env, 'once', 'get_text', { tabId: 1 });
  assert.equal(env.windows.length, 2);

  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3600001);
  // Date is per vm context, so move its clock too.
  vm.runInContext(`Date.now = () => ${now + 3600001}`, env.context);
  const late = env.run('get_text', { tabId: 1 });
  await env.answer('once');
  await late;
  assert.equal(env.windows.length, 3);
});

test('allow once for a destination survives until arrival, not a redirect elsewhere', async () => {
  const env = await load({ tabs: [tab(1, 'https://ok.test/')], storage: { allowedSites: ['ok.test'] } });
  await decided(env, 'once', 'navigate', { url: site });
  await env.run('get_text', {});

  env.setUrl(1, 'https://ok.test/');
  env.redirect = 'https://elsewhere.test/private?token=1';
  const out = await decided(env, 'once', 'navigate', { url: site });
  assert.equal(out.url, 'https://elsewhere.test/');
  assert.equal(out.title, '');
  assert.match(out.note, /elsewhere\.test/);
  env.redirect = null;
  env.setUrl(1, site);
  assert.equal(await asksFor(env, 'get_text', {}), 'example.com');
});

test('the tab is pinned: switching tabs during the wait changes nothing', async () => {
  const env = await load({ tabs: [tab(1, site), tab(2, 'https://bank.test/')] });
  const params = {};
  const call = env.run('get_text', params);
  await env.opened();
  env.active = 2;
  await env.answer('once');
  assert.deepEqual(await call, { text: 'secret of tab 1' });
  assert.equal(params.tabId, 1);
  assert.equal(params.claudeHost, 'example.com');
});

test('a tabId pinned by an earlier hook is kept, and earlier hooks run again after a wait', async () => {
  let runs = 0;
  const earlier = async (m, p) => { runs++; p.tabId ??= 2; };
  const env = await load({ tabs: [tab(1, 'https://front.test/'), tab(2, site)], earlierHooks: [earlier] });
  const params = {};
  await decided(env, 'once', 'get_text', params);
  assert.equal(params.tabId, 2);
  assert.equal(runs, 2);
});

test('the site is checked again after the wait', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  const call = env.run('get_text', {});
  const failed = assert.rejects(call, DENIED);
  await env.opened();
  env.setUrl(1, 'https://bank.test/');
  await env.answer('once'); // approves example.com only
  await env.opened();
  assert.equal(env.open().length, 1, 'asks again, about the new site');
  const id = new URL(env.open()[0].url).searchParams.get('id');
  assert.equal((await env.send({ type: 'perm_question', id }, env.page())).host, 'bank.test');
  await env.answer('deny');
  await failed;
});

test('a result is thrown away if the tab moved while the method ran', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['example.com'] } });
  const params = {};
  for (const h of env.context.beforeHooks) await h('get_text', params);
  env.setUrl(1, 'https://bank.test/');
  await assert.rejects(env.context.methods.get_text(params), /thrown away/);
});

test('keyboard: both the front tab and the named tab; never privileged pages', async () => {
  const tabs = [tab(1, 'https://ok.test/'), tab(2, 'about:config'), tab(3, 'about:newtab'), tab(4, site)];
  for (const asking of [true, false]) {
    const env = await load({ tabs, storage: { allowedSites: ['ok.test'], askBeforeNewSites: asking } });
    await env.run('focus_state', {});
    env.active = 3;
    await env.run('focus_state', {});
    await assert.rejects(env.run('focus_state', { tabId: 2 }), /keyboard can't be used/);
    env.active = 2;
    await assert.rejects(env.run('focus_state', { tabId: 1 }), /keyboard can't be used/);
    for (const url of ['about:addons', 'about:preferences', 'about:debugging', 'moz-extension://abc/popup.html', 'file:///x']) {
      env.setUrl(2, url);
      await assert.rejects(env.run('focus_state', {}), /keyboard can't be used/, url);
    }
  }
  const env = await load({ tabs, storage: { allowedSites: ['ok.test'] } });
  env.active = 4; // an unapproved page is in front of the allowed tab that was named
  assert.equal(await asksFor(env, 'focus_state', { tabId: 1 }), 'example.com');
});

test('blank pages have nothing to read', async () => {
  const env = await load({ tabs: [tab(1, 'about:blank')] });
  await assert.rejects(env.run('get_text', {}), /blank page/);
  await env.run('go_back', {});
});

test('asking off: no questions', async () => {
  const env = await load({ tabs: [tab(1, site)], config: { askBeforeNewSites: false } });
  await env.run('get_text', {});
  await env.run('navigate', { url: 'https://other.test/' });
  assert.equal(env.windows.length, 0);
});

test('only our own pages can grant or change anything', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  const call = env.run('get_text', {});
  await env.opened();
  const w = env.open()[0];
  const id = new URL(w.url).searchParams.get('id');
  const answer = { type: 'perm_answer', id, decision: 'always' };
  const good = env.page(w);
  for (const sender of [
    { ...good, url: site },
    { ...good, url: EXT + 'popup.html' },
    { ...good, url: 'https://evil.com/' + EXT + 'approve.html' },
    { ...good, url: EXT + 'approve.html.evil' },
    { ...good, id: 'other@ext' },
    { ...good, tab: { windowId: 1 } },
    { ...good, tab: undefined },
    { id: 'me@local' },
  ]) {
    await assert.rejects(env.send(answer, sender), /Not allowed/, JSON.stringify(sender));
  }
  assert.deepEqual({ ...(await env.send({ ...answer, id: 'guess' }, good)) }, { gone: true });
  await assert.rejects(env.send({ ...answer, decision: 'yes' }, good), /Not allowed/);
  for (const msg of [{ type: 'perm_set', key: 'askBeforeNewSites', value: false }, { type: 'perm_stop', value: false }, { type: 'perm_state' }]) {
    await assert.rejects(env.send(msg, { id: 'me@local', url: site, tab: { windowId: 1 } }), /Not allowed/);
    await assert.rejects(env.send(msg, good), /Not allowed/);
  }
  await assert.rejects(env.popup({ type: 'perm_set', key: 'allowedSites', value: true }), /Not allowed/);
  assert.equal(env.store.allowedSites, undefined);
  assert.equal(env.store.askBeforeNewSites, undefined);
  await env.answer('once');
  await call;
  assert.equal(env.context.methods.perm_answer, undefined);
});

test('popup: remove a site; stop disconnects, drops grants and survives a restart', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['a.test', 'b.test'] } });
  assert.deepEqual([...(await env.popup({ type: 'perm_remove', host: 'a.test' })).allowed], ['b.test']);
  await decided(env, 'once', 'get_text', {});
  env.context.connect();
  assert.equal(env.connects, 1);

  await env.popup({ type: 'perm_stop', value: true });
  assert.equal(env.connects, 1);
  env.context.connect();
  assert.equal(env.connects, 1, 'no reconnect while stopped');
  await assert.rejects(env.run('list_tabs', {}), /Stop Claude now/);
  await assert.rejects(env.run('get_text', {}), /Stop Claude now/);

  await env.popup({ type: 'perm_stop', value: false });
  assert.equal(env.connects, 2);
  assert.equal(await asksFor(env, 'get_text', {}), 'example.com');

  const again = await load({ storage: { stopped: true } });
  again.context.connect();
  assert.equal(again.connects, 0);
});

test('site_permissions reports only the current tab', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['secret.test'] } });
  const out = await env.run('site_permissions', {});
  assert.deepEqual({ ...out }, { askingBeforeNewSites: true, tabId: 1, site: 'example.com', status: 'not_allowed_yet' });
});

test('www. and the bare name are one site, nothing else is', async () => {
  const env = await load({ tabs: [tab(1, 'https://www.example.com/a')], storage: { allowedSites: ['example.com'] } });
  const params = {};
  await env.run('get_text', params);
  assert.equal(params.claudeHost, 'www.example.com', 'the page must still check its exact host');
  await env.run('navigate', { url: 'https://example.com/' });
  assert.equal(env.windows.length, 0);
  const others = [
    ['https://www2.example.com/', 'www2.example.com'],
    ['https://wwwexample.com/', 'wwwexample.com'],
    ['https://www.www.example.com/', 'www.example.com'],
    ['https://www.example.com:8443/', 'example.com:8443'],
    ['https://www.example.com.evil.test/', 'example.com.evil.test'],
    ['https://www.com/', 'www.com'],
  ];
  for (const [url, host] of others) {
    env.setUrl(1, url);
    assert.equal(await asksFor(env, 'get_text', {}), host, url);
  }

  // "Allow once" survives the usual example.com -> www.example.com redirect.
  const once = await load({ tabs: [tab(1, site)] });
  await decided(once, 'once', 'get_text', {});
  once.setUrl(1, 'https://www.example.com/');
  await once.run('get_text', {});
  assert.equal(once.windows.length, 1);
});

test('readable: page text is only shown for allowed sites', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['ok.test'] } });
  const { readable } = env.context.claudeSites;
  assert.equal(await readable('https://www.ok.test/x', 1), true);
  assert.equal(await readable(site, 1), false);
  assert.equal(await readable('about:blank', 1), false);
  const off = await load({ tabs: [tab(1, site)], config: { askBeforeNewSites: false } });
  assert.equal(await off.context.claudeSites.readable(site, 1), true);
});

// Every method the other features add.
const FEATURE_METHODS = ['form_input', 'form_fill', 'upload_file', 'capture_info', 'screenshot', 'resize_window',
  'console_logs', 'dialogs', 'dialog_answer', 'network_requests', 'bidi_mark', 'hover', 'drag', 'group_tabs'];

test('other features are gated like any page access', async () => {
  for (const method of FEATURE_METHODS) {
    const env = await load({ tabs: [tab(1, site)] });
    assert.equal(await asksFor(env, method, method === 'group_tabs' ? { tabIds: [1], action: 'add' } : {}), 'example.com', method);
  }
});

test('the GIF recorder never opens the question by itself', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  await env.run('gif_target', {});
  await assert.rejects(env.run('gif_frame', { tabId: 1 }), /isn't allowed yet/);
  await assert.rejects(env.run('gif_locate', { tabId: 1, selector: 'a' }), /isn't allowed yet/);
  assert.equal(env.windows.length, 0);
  await decided(env, 'once', 'get_text', {});
  await env.run('gif_frame', { tabId: 1 });
});

test('resizing and grouping work where there is no website', async () => {
  const env = await load({ tabs: [tab(1, 'about:newtab'), tab(2, 'https://ok.test/')], storage: { allowedSites: ['ok.test'] } });
  await env.run('resize_window', { width: 500 });
  await env.run('group_tabs', { action: 'add' });
  await env.run('group_tabs', { tabIds: [2, 99], action: 'add' });
  assert.equal(env.windows.length, 0);
  env.addTab(tab(3, site));
  assert.equal(await asksFor(env, 'group_tabs', { tabIds: [2, 3], action: 'add' }), 'example.com');
});

// ---- the end of allow once ----

// A new tab the user allowed once for `site`, as Firefox has it right after creating it.
async function onceInNewTab(opening = { url: 'about:blank', status: 'loading' }) {
  const env = await load({ tabs: [tab(1, 'about:newtab')] });
  env.opening = opening;
  await decided(env, 'once', 'new_tab', { url: site });
  return env;
}
const asksAgain = async (env, id) => assert.equal(await asksFor(env, 'get_text', { tabId: id }), 'example.com');
const stillAllowed = async (env, id) => {
  await env.run('get_text', { tabId: id });
  assert.equal(env.windows.length, 1);
};

test('new_tab that redirects elsewhere: the grant ends, coming back asks again', async () => {
  const env = await onceInNewTab();
  env.setUrl(50, 'https://b.test/landed');
  env.loaded(50);
  env.setUrl(50, site);
  await asksAgain(env, 50);
});

test('new_tab whose page commits before the grant knows its tab', async () => {
  const env = await onceInNewTab({ url: site });
  env.setUrl(50, 'https://b.test/');
  env.setUrl(50, site);
  await asksAgain(env, 50);
});

test('new_tab that has already moved on when the grant learns its tab', async () => {
  for (const status of ['loading', 'complete']) {
    const env = await onceInNewTab({ url: 'https://b.test/', status });
    env.setUrl(50, site);
    await asksAgain(env, 50);
  }
});

test('allow once does not end while the first page is on its way', async () => {
  for (const landed of ['https://www.example.com/a', 'http://example.com/other/path', site]) {
    const env = await onceInNewTab();
    env.loaded(50); // the empty tab
    env.setUrl(50, 'about:blank');
    env.setUrl(50, landed);
    env.loaded(50);
    await stillAllowed(env, 50);
  }
  const download = await onceInNewTab(); // the tab stays blank
  download.loaded(50);
  download.setUrl(50, site);
  await stillAllowed(download, 50);
});

test('a slow navigate keeps its grant until the page is there', async () => {
  const env = await load({ tabs: [tab(1, 'https://ok.test/')], storage: { allowedSites: ['ok.test'] } });
  // As after waitComplete gives up: the tab still loads and still shows the old page.
  env.slow = async (p) => { env.update(p.tabId, { status: 'loading' }, { status: 'loading' }); return {}; };
  env.timeoutScale = 1000;
  await decided(env, 'once', 'navigate', { url: site });
  env.setUrl(1, 'https://ok.test/#top'); // the old page, still there
  env.loaded(1); // its cancelled load ends
  env.setUrl(1, site);
  env.loaded(1);
  await stillAllowed(env, 1);
});

test('a destination that lands back on the old site ends the grant', async () => {
  const env = await load({ tabs: [tab(1, 'https://ok.test/')], storage: { allowedSites: ['ok.test'] } });
  env.redirect = 'https://ok.test/login';
  await decided(env, 'once', 'navigate', { url: site });
  env.setUrl(1, site);
  await asksAgain(env, 1);
});

test('a tab that left the site while the question was open gets no grant', async () => {
  const env = await load({ tabs: [tab(1, site)], storage: { allowedSites: ['ok.test'] } });
  const call = env.run('get_text', {});
  await env.opened();
  env.setUrl(1, 'https://ok.test/');
  await env.answer('once');
  await call;
  env.setUrl(1, site);
  await asksAgain(env, 1);
});

test('one window for two calls about one site; a closed tab leaves no question behind', async () => {
  const env = await load({ tabs: [tab(1, site)] });
  const calls = [env.run('get_text', {}), env.run('get_text', {})];
  const failed = Promise.all(calls.map((c) => assert.rejects(c, /No tab|no tab/)));
  await env.opened();
  await tick();
  assert.equal(env.windows.length, 1);
  env.closeTab(1);
  await env.answer('once');
  await failed;
  assert.equal(env.windows.length, 1);
});
