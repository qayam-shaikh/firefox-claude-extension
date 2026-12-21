// E2E for the Claude tab group (headless). Run: node test-e2e/features/tabgroup.mjs
import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const WS = 47917;
const HTTP = 8777;
const PAGE = `http://127.0.0.1:${HTTP}/tabgroup.html`;
const NOT_SHARED = /isn't shared with Claude/;

// Added to the temp copy of the extension only: stands in for what the user does by
// hand. Loading "#e2e-<cmd>" in a tab runs <cmd> on it.
const USER = `
browser.tabs.onUpdated.addListener(async (tabId, info) => {
  const cmd = ((info.url || "").split("#e2e-")[1] || "");
  if (cmd === "ungroup") await browser.tabs.ungroup([tabId]);
  if (cmd === "off") await browser.storage.local.set({ onlyClaudeGroup: false });
  if (cmd === "on") await browser.storage.local.set({ onlyClaudeGroup: true });
  if (cmd.startsWith("report")) {
    const groups = (await browser.tabGroups.query({})).map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed }));
    const tab = await browser.tabs.get(tabId);
    await browser.tabs.executeScript(tabId, { code: "document.title = " + JSON.stringify(JSON.stringify({ mine: tab.groupId, groups })) });
  }
});
`;
const patchExtension = async (dir) => {
  await writeFile(path.join(dir, 'e2e-user.js'), USER);
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.background.scripts.push('e2e-user.js');
  await writeFile(file, JSON.stringify(manifest));
};

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

async function run(config, body) {
  const h = await startHarness({ wsPort: WS, httpPort: HTTP, fixturesDir, startUrl: PAGE + '?users-own', config, patchExtension });
  const { tool } = h;
  const open = async (q) => (await tool('new_tab', { url: `${PAGE}?${q}` })).tabId;
  const user = async (tabId, cmd) => { await tool('navigate', { tabId, url: `${PAGE}#e2e-${cmd}` }); await sleep(500); };
  let n = 0;
  const report = async (tabId) => {
    await user(tabId, `report${++n}`);
    return JSON.parse((await tool('get_text', { tabId })).title);
  };
  try {
    await sleep(1500);
    await body({ tool, open, user, report });
  } finally {
    await h.cleanup();
  }
}

await run({}, async ({ tool, open, user, report }) => {
  const own = (await tool('list_tabs'))[0].tabId;
  let a;
  let b;
  let groupId;
  await check('new tab goes into one orange, expanded "Claude" group', async () => {
    a = await open('a');
    await sleep(800);
    const r = await report(a);
    assert.equal(r.groups.length, 1);
    assert.deepEqual({ ...r.groups[0], id: 0 }, { id: 0, title: 'Claude', color: 'orange', collapsed: false });
    assert.equal(r.mine, r.groups[0].id);
    groupId = r.mine;
  });
  await check('second new tab reuses the group', async () => {
    b = await open('b');
    await sleep(800);
    const r = await report(b);
    assert.equal(r.groups.length, 1);
    assert.equal(r.mine, groupId);
  });
  await check('list_tabs has inClaudeGroup and group', async () => {
    const list = await tool('list_tabs');
    const by = (id) => list.find((t) => t.tabId === id);
    assert.deepEqual([by(own).inClaudeGroup, by(own).group], [false, null]);
    assert.deepEqual([by(a).inClaudeGroup, by(a).group], [true, 'Claude']);
    assert.deepEqual(Object.keys(by(a)), ['tabId', 'windowId', 'url', 'title', 'active', 'inClaudeGroup', 'group']);
  });
  await check('group_tabs refuses the user\'s tab', async () => {
    await assert.rejects(tool('group_tabs', { action: 'add', tabIds: [own] }), /only tabs you opened/);
    assert.equal((await tool('list_tabs')).find((t) => t.tabId === own).inClaudeGroup, false);
  });
  await check('group removed -> recreated on the next new tab', async () => {
    assert.deepEqual((await tool('group_tabs', { action: 'remove' })).changed, [a, b]);
    assert.ok((await tool('list_tabs')).every((t) => !t.inClaudeGroup));
    const c = await open('c');
    await sleep(800);
    const r = await report(c);
    assert.equal(r.groups.length, 1);
    assert.equal(r.mine, r.groups[0].id);
    assert.notEqual(r.mine, groupId);
    assert.deepEqual((await tool('group_tabs', { action: 'add', tabIds: [a] })).changed, [a]);
  });
  await check('a tab the user drags out cannot be put back', async () => {
    await user(a, 'ungroup');
    await assert.rejects(tool('group_tabs', { action: 'add', tabIds: [a] }), /only tabs you opened/);
  });
});

await run({ onlyClaudeGroup: true }, async ({ tool, open, user }) => {
  let hidden;
  await check('nothing shared: list is empty, default tab is an error', async () => {
    assert.deepEqual((await tool('list_tabs')).map((t) => t.hiddenTabs), [1]);
    await assert.rejects(tool('get_text', {}), /firefox_new_tab/);
  });
  let mine;
  await check('new tab works, also as the default tab', async () => {
    mine = await open('mine');
    await sleep(800);
    assert.match((await tool('get_text', {})).url, /\?mine$/);
  });
  await check('the user\'s tab is hidden from list_tabs, count only', async () => {
    const list = await tool('list_tabs');
    assert.deepEqual(list.map((t) => t.tabId), [mine, undefined]);
    assert.equal(list[1].hiddenTabs, 1);
    assert.doesNotMatch(JSON.stringify(list), /users-own/);
  });
  await check('every method on the user\'s tab is refused', async () => {
    for (let id = 1; id < 20 && !hidden; id++) {
      if (id === mine) continue;
      const e = await tool('get_text', { tabId: id }).then(() => null, (err) => err);
      if (e && NOT_SHARED.test(e.message)) hidden = id;
    }
    assert.ok(hidden, 'no refused tab found');
    const calls = [
      ['screenshot', {}], ['navigate', { url: PAGE + '?taken' }], ['eval_js', { code: '1' }], ['snapshot', {}],
      ['click', { selector: '#p' }], ['reload', {}], ['activate_tab', {}], ['close_tab', {}],
    ];
    for (const [name, args] of calls) await assert.rejects(tool(name, { ...args, tabId: hidden }), NOT_SHARED, name);
    await assert.rejects(tool('group_tabs', { action: 'add', tabIds: [hidden] }), NOT_SHARED);
  });
  await check('switching the setting applies at once', async () => {
    await user(mine, 'off');
    const list = await tool('list_tabs');
    assert.equal(list.length, 2);
    assert.match((await tool('get_text', { tabId: hidden })).url, /\?users-own$/);
    await user(mine, 'on');
    await assert.rejects(tool('get_text', { tabId: hidden }), NOT_SHARED);
  });
  await check('dragged out of the group: refused', async () => {
    await tool('navigate', { tabId: mine, url: `${PAGE}#e2e-ungroup` }).catch(() => {});
    await sleep(500);
    await assert.rejects(tool('get_text', { tabId: mine }), NOT_SHARED);
  });
});

console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
