import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../../extension/features/tabgroup.js', import.meta.url), 'utf8');
const NOT_SHARED = /isn't shared with Claude/;
const event = () => { const l = []; return { addListener: (f) => l.push(f), emit: (...a) => l.forEach((f) => f(...a)) }; };

// A tiny in-memory Firefox: tabs, groups, storage.
function load({ stored = {}, groupsApi = true, config = {} } = {}) {
  const tabs = new Map();
  const groups = new Map();
  let nextTab = 1;
  let nextGroup = 100;
  const onRemoved = event();
  const onUpdated = event();
  const onChanged = event();
  const addTab = (t = {}) => {
    const tab = { id: nextTab++, windowId: 1, groupId: -1, active: false, pinned: false, lastAccessed: nextTab, url: 'https://x.test/', title: 't', ...t };
    tabs.set(tab.id, tab);
    return tab;
  };
  const addGroup = (title, windowId = 1) => { const g = { id: nextGroup++, title, windowId }; groups.set(g.id, g); return g; };
  const setGroup = (id, groupId) => { tabs.get(id).groupId = groupId; onUpdated.emit(id, { groupId }); };
  const browser = {
    storage: { local: { get: async () => ({ ...stored }) }, onChanged },
    tabs: {
      onRemoved,
      onUpdated,
      get: async (id) => { if (!tabs.has(id)) throw new Error('none'); return { ...tabs.get(id) }; },
      query: async (q) => [...tabs.values()].filter((t) => (q.active === undefined || t.active === q.active)
        && (q.windowId === undefined || t.windowId === q.windowId) && (!q.lastFocusedWindow || t.windowId === 1)),
      create: async (p) => addTab(p),
      remove: async (id) => { tabs.delete(id); onRemoved.emit(id); },
      ...(groupsApi && {
        group: async ({ tabIds, groupId, createProperties }) => {
          const gid = groupId ?? addGroup('', createProperties.windowId).id;
          tabIds.forEach((id) => setGroup(id, gid));
          return gid;
        },
        ungroup: async (ids) => ids.forEach((id) => setGroup(id, -1)),
      }),
    },
    ...(groupsApi && {
      tabGroups: {
        get: async (id) => { if (!groups.has(id)) throw new Error('none'); return groups.get(id); },
        query: async ({ windowId }) => [...groups.values()].filter((g) => g.windowId === windowId),
        update: async (id, p) => Object.assign(groups.get(id), p),
      },
    }),
  };
  const methods = {};
  let hook;
  const ctx = vm.createContext({
    browser,
    CONFIG: { claudeTabGroup: true, onlyClaudeGroup: false, ...config },
    registerMethods: (m) => Object.assign(methods, m),
    addBeforeHook: (h) => { hook = h; },
  });
  vm.runInContext(code, ctx);
  // Values from the vm realm have foreign prototypes; normalise for deepEqual.
  const plain = async (p) => JSON.parse(JSON.stringify(await p));
  return {
    api: ctx.claudeTabs,
    hook: (m, p = {}) => hook(m, p),
    group: (p) => plain(methods.group_tabs(p)),
    list: () => plain(ctx.claudeTabs.listTabs([...tabs.values()])),
    set: (k, v) => onChanged.emit({ [k]: { newValue: v } }, 'local'),
    tabs, groups, addTab, addGroup, setGroup,
  };
}

test('new tabs share one Claude group per window', async () => {
  const f = load();
  const [a, b] = await Promise.all([f.api.createTab({}), f.api.createTab({})]);
  const c = await f.api.createTab({ windowId: 2 });
  assert.equal(f.tabs.get(a.id).groupId, f.tabs.get(b.id).groupId);
  assert.notEqual(f.tabs.get(c.id).groupId, f.tabs.get(a.id).groupId);
  assert.equal(f.groups.size, 2);
  assert.deepEqual([...f.groups.values()].map((g) => [g.title, g.color, g.collapsed, g.windowId]), [['Claude', 'orange', false, 1], ['Claude', 'orange', false, 2]]);
});

test('an existing group is found by title, a deleted one is recreated', async () => {
  const f = load();
  const old = f.addGroup('Claude');
  const a = await f.api.createTab({});
  assert.equal(f.tabs.get(a.id).groupId, old.id);
  f.groups.delete(old.id);
  const b = await f.api.createTab({});
  assert.notEqual(f.tabs.get(b.id).groupId, old.id);
  assert.equal(f.groups.get(f.tabs.get(b.id).groupId).title, 'Claude');
});

test('setting off, or no groups API: normal tabs', async () => {
  for (const opts of [{ stored: { claudeTabGroup: false } }, { groupsApi: false }]) {
    const f = load(opts);
    const a = await f.api.createTab({});
    assert.equal(f.tabs.get(a.id).groupId, -1);
    assert.equal((await f.list())[0].inClaudeGroup, false);
  }
});

test('list_tabs adds inClaudeGroup and group; restriction hides the rest without leaking', async () => {
  const f = load();
  f.addTab({ url: 'https://secret.test/', title: 'secret' });
  f.addTab({ groupId: f.addGroup('Work').id, title: 'work' });
  await f.api.createTab({});
  assert.deepEqual((await f.list()).map((t) => [t.inClaudeGroup, t.group]), [[false, null], [false, 'Work'], [true, 'Claude']]);
  f.set('onlyClaudeGroup', true);
  const list = await f.list();
  assert.equal(list.length, 2);
  assert.equal(list[1].hiddenTabs, 2);
  assert.doesNotMatch(JSON.stringify(list), /secret|Work|work/);
});

test('restriction refuses every method that targets another tab, and reacts to changes', async () => {
  const f = load({ stored: { onlyClaudeGroup: true } });
  const mine = f.addTab({ active: true });
  const shared = await f.api.createTab({});
  for (const m of ['get_text', 'screenshot', 'navigate', 'eval_js', 'pointer_target', 'close_tab', 'activate_tab', 'some_future_method']) {
    await assert.rejects(f.hook(m, { tabId: mine.id }), NOT_SHARED, m);
    await f.hook(m, { tabId: shared.id });
  }
  await assert.rejects(f.hook('x', { tabIds: [shared.id, mine.id] }), NOT_SHARED);
  await assert.rejects(f.hook('x', { windowId: 1 }), NOT_SHARED);
  await assert.rejects(f.hook('focus_state', { tabId: shared.id }), NOT_SHARED, 'the front tab gets the keys');
  await f.hook('list_tabs');
  await f.hook('x', { tabId: 999 });
  f.set('onlyClaudeGroup', false);
  await f.hook('get_text', { tabId: mine.id });
});

test('default tab: active if shared, else most recently used shared tab, else an error', async () => {
  const f = load({ stored: { onlyClaudeGroup: true } });
  const mine = f.addTab({ active: true });
  await assert.rejects(f.api.defaultTabId(), /firefox_new_tab/);
  const g = f.addGroup('Claude');
  const older = f.addTab({ groupId: g.id, lastAccessed: 1 });
  const newer = f.addTab({ groupId: g.id, lastAccessed: 2 });
  assert.equal(await f.api.defaultTabId(), newer.id);
  mine.active = false;
  older.active = true;
  assert.equal(await f.api.defaultTabId(), older.id);
  f.set('onlyClaudeGroup', false);
  assert.equal(await f.api.defaultTabId(), null);
});

test('restriction without the groups API fails closed', async () => {
  const f = load({ groupsApi: false, config: { onlyClaudeGroup: true } });
  const mine = f.addTab();
  await assert.rejects(f.hook('get_text', { tabId: mine.id }), /no tab group support/);
  await assert.rejects(f.api.defaultTabId(), /no tab group support/);
  await assert.rejects(f.api.createTab({}), /no tab group support/);
  assert.equal(f.tabs.size, 1);
});

test('group_tabs only touches tabs Claude opened', async () => {
  const f = load();
  const mine = f.addTab();
  const a = await f.api.createTab({});
  const b = await f.api.createTab({});
  await assert.rejects(f.group({ action: 'add', tabIds: [a.id, mine.id] }), /only tabs you opened/);
  await assert.rejects(f.group({ action: 'remove', tabIds: [mine.id] }), /only tabs you opened/);
  assert.equal(f.tabs.get(mine.id).groupId, -1);
  assert.deepEqual((await f.group({ action: 'remove' })).changed, [a.id, b.id]);
  assert.deepEqual((await f.group({ action: 'add', tabIds: [a.id] })).changed, [a.id]);
  // Claude may not re-share while restricted.
  f.set('onlyClaudeGroup', true);
  await assert.rejects(f.group({ action: 'add', tabIds: [b.id] }), NOT_SHARED);
  f.set('onlyClaudeGroup', false);
  // The user's own group is left alone.
  f.setGroup(b.id, f.addGroup('Work').id);
  assert.equal((await f.group({ action: 'add', tabIds: [b.id] })).skipped[0].reason, 'in another group');
});

test('a tab the user takes out of the group stays out', async () => {
  const f = load();
  const a = await f.api.createTab({});
  f.setGroup(a.id, -1);
  await assert.rejects(f.group({ action: 'add', tabIds: [a.id] }), /only tabs you opened/);
});

test('restriction pins the checked tab into params, so a tab switch cannot redirect the call', async () => {
  const f = load({ stored: { onlyClaudeGroup: true } });
  const mine = f.addTab();
  const shared = await f.api.createTab({});
  f.tabs.get(shared.id).active = true;
  for (const m of ['get_text', 'screenshot', 'navigate', 'eval_js', 'pointer_target', 'some_future_method']) {
    const params = {};
    await f.hook(m, params);
    assert.equal(params.tabId, shared.id, m);
  }
  const params = { tabId: null };
  await f.hook('get_text', params);
  f.tabs.get(shared.id).active = false;
  mine.active = true;
  assert.equal(params.tabId, shared.id);
  // Never invented for methods without a default tab.
  for (const m of ['list_tabs', 'new_tab', 'real_input_allowed', 'group_tabs', 'close_tab', 'activate_tab']) {
    const p = {};
    await f.hook(m, p);
    assert.equal('tabId' in p, false, m);
  }
  // Nothing shared: refused, not left to resolve later.
  f.tabs.delete(shared.id);
  await assert.rejects(f.hook('get_text', {}), /No tab is shared/);
  f.set('onlyClaudeGroup', false);
  const off = {};
  await f.hook('get_text', off);
  assert.deepEqual(off, {});
});
