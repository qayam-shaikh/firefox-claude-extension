// Every tool together, with the per-site permission check on (headless).
// Run: node test-e2e/features/all-tools.mjs
//
// The same Firefox serves two "sites": 127.0.0.1 is allowed, localhost is not. The fixture
// reports every event to a server inside this test, and a test-only driver in the temporary
// copy of the extension plays the user (opens tabs, closes the permission window) and reads
// the browser's state, so no result is taken from the tool under test alone.
// The firefox_real_* tools move the user's real mouse and keyboard: they are never called.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const WS_PORT = 47921;
const HTTP_PORT = 8781;
const BIDI_PORT = 9341;
const ALLOWED = `127.0.0.1:${HTTP_PORT}`;
const FORBIDDEN = `localhost:${HTTP_PORT}`;
const SECRET = 'SECRET-BODY-TEXT';
const WAIT = new RegExp(`Waiting for the user to allow ${FORBIDDEN}`);
const NOT_SHARED = /isn't shared with Claude/;
const SKIPPED = Object.fromEntries(['click', 'hover', 'drag', 'scroll', 'type', 'key']
  .map((n) => [`real_${n}`, "moves the user's real mouse / types on their real keyboard"]));
// Tools answered by the MCP server alone: they never reach a page.
const SERVER_ONLY = ['gif_status', 'gif_stop'];
// What enable-trusted-input.sh sets; web-ext reads it from the environment.
process.env.WEB_EXT_PREF = 'remote.prefs.recommended=false';

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.replace(/\s*\n\s*/g, ' ').slice(0, 600)}`); }
}

// ---- control server: the fixture's event log, and commands for the driver ----
const events = [];
const results = new Map();
let poll = null;
let nextId = 0;
const control = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/next') {
    poll?.end('{}');
    poll = res;
    res.on('close', () => { if (poll === res) poll = null; });
    return;
  }
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (req.url === '/log') events.push(JSON.parse(body));
    else if (req.url === '/result') { const m = JSON.parse(body); results.get(m.id)?.(m); }
    res.end('{}');
  });
});
await new Promise((r) => control.listen(0, '127.0.0.1', r));
const CTRL = control.address().port;

async function drive(op, args = {}) {
  const end = Date.now() + 10000;
  while (!poll) {
    if (Date.now() > end) throw new Error('the test driver is not listening');
    await sleep(20);
  }
  const res = poll;
  poll = null;
  const id = ++nextId;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`driver did not answer ${op}`)), 10000);
    results.set(id, (m) => { clearTimeout(timer); if (m.error) reject(new Error(`driver ${op}: ${m.error}`)); else resolve(m.value); });
  });
  res.end(JSON.stringify({ id, op, ...args }));
  return done;
}

const DRIVER = `"use strict";
(() => {
  browser.storage.local.set({ allowedSites: [${JSON.stringify(ALLOWED)}] });
  const CTRL = "http://127.0.0.1:${CTRL}";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ops = {
    async open({ url }) { return (await browser.tabs.create({ url })).id; },
    async go({ tabId, url }) { await browser.tabs.update(tabId, { url }); return true; },
    async back({ tabId }) { await browser.tabs.goBack(tabId); return true; },
    async activate({ tabId }) { await browser.tabs.update(tabId, { active: true }); return true; },
    async remove({ tabId }) { await browser.tabs.remove(tabId); return true; },
    async tabs() {
      const groups = browser.tabGroups ? await browser.tabGroups.query({}) : [];
      return (await browser.tabs.query({ windowType: "normal" })).map((t) => ({
        id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId,
        group: (groups.find((g) => g.id === t.groupId) || {}).title || null,
      }));
    },
    async window({ windowId }) { const w = await browser.windows.get(windowId); return { width: w.width, height: w.height }; },
    // The user closing the permission window.
    async closeQuestions() {
      const found = await browser.windows.getAll({ windowTypes: ["popup"] });
      for (const w of found) await browser.windows.remove(w.id);
      if (found.length) await sleep(150);
      return found.length;
    },
    async state({ tabId }) {
      const code = "({ text: document.getElementById('text').value, sel: document.getElementById('sel').value,"
        + " name: document.getElementById('name').value, agree: document.getElementById('agree').checked,"
        + " files: document.getElementById('file').files.length, knob: document.getElementById('knob').offsetLeft,"
        + " y: window.scrollY, width: window.innerWidth, height: window.innerHeight })";
      return (await browser.tabs.executeScript(tabId, { code }))[0];
    },
  };
  (async () => {
    for (;;) {
      let cmd;
      try { cmd = await (await fetch(CTRL + "/next")).json(); } catch (e) { await sleep(200); continue; }
      if (!cmd.op) continue;
      let reply;
      try { reply = { id: cmd.id, value: await ops[cmd.op](cmd) }; } catch (e) { reply = { id: cmd.id, error: e.message }; }
      await fetch(CTRL + "/result", { method: "POST", body: JSON.stringify(reply) });
    }
  })();
})();
`;

async function patchExtension(dir) {
  // Quick refusals, and a closed question is not remembered, so every call asks afresh.
  const perms = path.join(dir, 'features', 'permissions.js');
  let src = await readFile(perms, 'utf8');
  for (const [name, value] of [['WAIT_MS', '900'], ['DENY_MS', '0']]) {
    const line = new RegExp(`const ${name} = [^;]+;`);
    if (!line.test(src)) throw new Error(`${name} not found in features/permissions.js`);
    src = src.replace(line, `const ${name} = ${value};`);
  }
  await writeFile(perms, src);
  await writeFile(path.join(dir, 'test-driver.js'), DRIVER);
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.background.scripts.push('test-driver.js');
  await writeFile(file, JSON.stringify(manifest));
}

// ---- helpers ----
const pageUrl = (host, tag) => `http://${host}/all-tools.html?log=${CTRL}&tag=${tag}`;

async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const event = (tag, type, id, from = 0) => until(
  () => events.slice(from).find((e) => e.tag === tag && e.type === type && (id === undefined || e.id === id)),
  `"${type}" event${id ? ` on #${id}` : ''} in the page`);
/** The user's own page loads are over once "pageshow" (after the script's "load") arrived. */
const shown = (tag, from = 0) => event(tag, 'pageshow', undefined, from);
const tabInfo = async (id) => (await drive('tabs')).find((t) => t.id === id);

async function openAsUser(host, tag) {
  const from = events.length;
  const tabId = await drive('open', { url: pageUrl(host, tag) });
  await shown(tag, from);
  return tabId;
}

let client;
const used = new Set();
async function raw(name, args = {}) {
  assert.ok(!name.startsWith('real_'), `the test must never call firefox_${name}`);
  used.add(name);
  return client.callTool({ name: `firefox_${name}`, arguments: args }, undefined, { timeout: 60000 });
}
const textOf = (r) => (r.content || []).map((c) => c.text || `[${c.type}]`).join(' ');
/** Call a tool that must work; parsed JSON, or the content array for images. */
async function use(name, args) {
  const r = await raw(name, args);
  if (r.isError) throw new Error(`firefox_${name} ${JSON.stringify(args)}: ${textOf(r)}`);
  return r.content.length === 1 && r.content[0].type === 'text' ? JSON.parse(r.content[0].text) : r.content;
}

/** Every call that reads or acts on the page of tab `tabId`. [label, tool, args] */
function pageCalls(tabId, uploadPath, elsewhere) {
  const t = { tabId };
  const drag = { ...t, from: { selector: '#knob' }, to: { selector: '#track' } };
  const calls = [
    ['get_text', 'get_text', t],
    ['snapshot', 'snapshot', t],
    ['eval_js', 'eval_js', { ...t, code: "document.getElementById('btn').click(); document.body.innerText" }],
    ...['dom', 'trusted', 'auto'].flatMap((mode) => [
      [`click (${mode})`, 'click', { ...t, selector: '#btn', mode }],
      [`type (${mode})`, 'type', { ...t, selector: '#text', text: 'intruder', mode }],
      [`press_key (${mode})`, 'press_key', { ...t, key: 'a', mode }],
      [`scroll (${mode})`, 'scroll', { ...t, dy: 400, mode }],
      [`hover (${mode})`, 'hover', { ...t, selector: '#hov', mode }],
      [`drag (${mode})`, 'drag', { ...drag, mode }],
    ]),
    ['scroll (to element)', 'scroll', { ...t, selector: '#form' }],
    ['select_option', 'select_option', { ...t, selector: '#sel', value: 'b' }],
    ['wait_for', 'wait_for', { ...t, text: SECRET, timeoutMs: 500 }],
    ['screenshot', 'screenshot', t],
    ['screenshot (fullPage)', 'screenshot', { ...t, fullPage: true }],
    ['screenshot (element)', 'screenshot', { ...t, selector: '#secret' }],
    ['screenshot (region)', 'screenshot', { ...t, region: { x: 0, y: 0, width: 50, height: 50 } }],
    ['console_logs', 'console_logs', t],
    ['network_requests', 'network_requests', t],
    ['dialogs', 'dialogs', t],
    ['dialog_answer', 'dialog_answer', { ...t, accept: true }],
    ['form_input', 'form_input', { ...t, selector: '#agree', value: true }],
    ['form_fill', 'form_fill', { ...t, fields: [{ selector: '#name', value: 'intruder' }], submit: true }],
    ['upload_file', 'upload_file', { ...t, selector: '#file', paths: [uploadPath] }],
    ['navigate (to a forbidden page)', 'navigate', { ...t, url: elsewhere }],
    ['go_back', 'go_back', t],
    ['go_forward', 'go_forward', t],
    ['reload', 'reload', t],
    ['resize_window', 'resize_window', { ...t, width: 900, height: 600 }],
    ['group_tabs', 'group_tabs', { action: 'add', tabIds: [tabId] }],
  ];
  return calls;
}

/** A call that must be refused: right message, question window (or none), no trace in the page. */
async function refused(name, args, pattern, asks) {
  const from = events.length;
  let r;
  let closed;
  try {
    r = await raw(name, args);
  } finally {
    closed = await drive('closeQuestions');
  }
  assert.ok(r.isError, `not refused; got ${textOf(r).slice(0, 200)}`);
  assert.match(textOf(r), pattern);
  assert.ok(!textOf(r).includes(SECRET), 'the refusal contains page text');
  assert.equal(closed, asks ? 1 : 0, `permission windows open after the call: ${closed}`);
  await sleep(60);
  assert.deepEqual(events.slice(from).map((e) => `${e.type}#${e.id}`), [], 'the page saw events');
}

/** Number of images in a GIF, walking its block structure; throws if it is not one. */
function gifFrames(buf) {
  assert.match(buf.toString('latin1', 0, 6), /^GIF8[79]a$/);
  assert.ok(buf.readUInt16LE(6) > 0 && buf.readUInt16LE(8) > 0, 'empty screen size');
  const table = (flags) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  let i = 13 + table(buf[10]);
  const skipBlocks = () => { while (buf[i]) i += buf[i] + 1; i += 1; };
  let frames = 0;
  for (;;) {
    const kind = buf[i++];
    if (kind === 0x3b) break;
    if (kind === 0x21) { i += 1; skipBlocks(); }
    else if (kind === 0x2c) { i += 9 + table(buf[i + 8]) + 1; skipBlocks(); frames++; }
    else throw new Error(`bad GIF block 0x${kind?.toString(16)} at byte ${i - 1}`);
  }
  assert.equal(i, buf.length, 'data after the GIF trailer');
  return frames;
}

const png = (content) => {
  const image = content.find((c) => c.type === 'image');
  assert.equal(image?.mimeType, 'image/png');
  const b = Buffer.from(image.data, 'base64');
  assert.equal(b.toString('latin1', 1, 4), 'PNG');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
};

async function start(config, extra = {}) {
  const h = await startHarness({
    wsPort: WS_PORT, httpPort: HTTP_PORT, fixturesDir, patchExtension,
    config: { askBeforeNewSites: true, ...config },
    firefoxArgs: [`--remote-debugging-port=${BIDI_PORT}`],
    env: { FIREFOX_CLAUDE_BIDI_PORT: String(BIDI_PORT) },
    ...extra,
  });
  client = h.client;
  await drive('tabs');
  return h;
}

const tmp = await mkdtemp(path.join(os.tmpdir(), 'firefox-claude-all-tools-'));
const uploadPath = path.join(tmp, 'upload.txt');
await writeFile(uploadPath, 'file contents from the test');
const gifPath = path.join(tmp, 'all-tools.gif');
let harness = null;
let listed = [];

try {
  // ================= run 1: askBeforeNewSites =================
  harness = await start({});
  listed = (await client.listTools()).tools.map((t) => t.name.replace(/^firefox_/, ''));
  const real = listed.filter((n) => n.startsWith('real_'));

  // ---- 1. a site that is not allowed ----
  const bad = await openAsUser(FORBIDDEN, 'bad');
  // History in both directions, made by the "user".
  for (const tag of ['bad-mid', 'bad-end']) {
    await drive('go', { tabId: bad, url: pageUrl(FORBIDDEN, tag) });
    await shown(tag);
  }
  await drive('back', { tabId: bad });
  await until(async () => (await tabInfo(bad)).url === pageUrl(FORBIDDEN, 'bad-mid'), 'history');
  await sleep(300);
  await drive('activate', { tabId: bad });
  await sleep(300);
  const before = { state: await drive('state', { tabId: bad }), tabs: (await drive('tabs')).length, window: await drive('window', { windowId: (await tabInfo(bad)).windowId }) };

  const calls = pageCalls(bad, uploadPath, pageUrl(FORBIDDEN, 'bad-nav'));
  for (const [label, name, args] of calls) await check(`refused: ${label}`, () => refused(name, args, WAIT, true));
  await check('refused: new_tab (forbidden url)', () => refused('new_tab', { url: pageUrl(FORBIDDEN, 'bad-new') }, WAIT, true));
  await check('refused: get_text (no tabId, active tab)', () => refused('get_text', {}, WAIT, true));
  await check('refused: gif_start (never asks, records nothing)', async () => {
    await refused('gif_start', { tabId: bad }, /Could not capture that tab .*isn't allowed yet/, false);
    assert.deepEqual(await use('gif_status', {}), { recording: false });
  });

  await check('refused calls left the page, its history, the tabs and the window unchanged', async () => {
    assert.deepEqual(await drive('state', { tabId: bad }), before.state);
    assert.equal((await tabInfo(bad)).url, pageUrl(FORBIDDEN, 'bad-mid'));
    assert.equal((await tabInfo(bad)).group, null);
    assert.equal((await drive('tabs')).length, before.tabs);
    assert.deepEqual(await drive('window', { windowId: (await tabInfo(bad)).windowId }), before.window);
    assert.ok(!events.some((e) => e.tag === 'bad-nav' || e.tag === 'bad-new'), 'a forbidden page was loaded');
  });

  await check('unchecked tools are exactly the ones this test knows', async () => {
    const src = await readFile(path.join(root, 'extension', 'features', 'permissions.js'), 'utf8');
    const ungated = src.match(/const UNGATED = new Set\(\[([^\]]*)\]/)[1].match(/\w+/g).sort();
    assert.deepEqual(ungated, ['activate_tab', 'close_tab', 'gif_target', 'list_tabs', 'real_input_allowed', 'site_permissions']);
  });

  await check('unchecked tools return no page content', async () => {
    const spare = await openAsUser(FORBIDDEN, 'spare');
    const outputs = {
      list_tabs: await use('list_tabs', {}),
      site_permissions: await use('site_permissions', {}),
      activate_tab: await use('activate_tab', { tabId: bad }),
      close_tab: await use('close_tab', { tabId: spare }),
      gif_status: await use('gif_status', {}),
    };
    const stop = await raw('gif_stop', { save: false });
    assert.match(textOf(stop), /No GIF recording/);
    assert.ok(!JSON.stringify(outputs).includes(SECRET), JSON.stringify(outputs));
    for (const t of outputs.list_tabs) assert.deepEqual(Object.keys(t).sort(), ['active', 'group', 'inClaudeGroup', 'tabId', 'title', 'url', 'windowId']);
    assert.deepEqual(Object.keys(outputs.site_permissions).sort(), ['askingBeforeNewSites', 'site', 'status', 'tabId']);
    assert.equal(outputs.site_permissions.status, 'not_allowed_yet');
    assert.deepEqual([outputs.activate_tab, outputs.close_tab], [{}, {}]);
    assert.equal(await tabInfo(spare), undefined);
  });

  await check('every listed tool was tried against the forbidden site', async () => {
    const tried = new Set([...calls.map((c) => c[1]), 'new_tab', 'gif_start', 'list_tabs', 'site_permissions', 'activate_tab', 'close_tab', ...SERVER_ONLY]);
    assert.deepEqual(listed.filter((n) => !tried.has(n) && !(n in SKIPPED)), []);
  });

  // An unchecked call must not change how a not-allowed page behaves. A dialog the page
  // opens by itself belongs to the user: it must stay open, not be answered for them.
  const probe = async (label, act) => {
    await check(`forbidden page keeps its own dialogs after ${label}`, async () => {
      const tag = `probe-${label.split(' ')[0]}`;
      const tabId = await openAsUser(FORBIDDEN, tag);
      try {
        await drive('activate', { tabId });
        await act(tabId);
        await drive('closeQuestions');
        const from = events.length;
        await drive('go', { tabId, url: `${pageUrl(FORBIDDEN, tag)}#confirm` });
        await event(tag, 'probe-open', undefined, from);
        await sleep(700);
        const answered = events.slice(from).find((e) => e.tag === tag && e.type === 'probe-result');
        assert.ok(!answered, `the page's confirm() was answered automatically with ${answered?.detail.result}; the user never saw it`);
      } finally {
        await drive('remove', { tabId });
      }
    });
  };
  await probe('no call (control)', async () => {});
  await probe('site_permissions', () => use('site_permissions', {}));
  await probe('activate_tab', (tabId) => use('activate_tab', { tabId }));
  await probe('gif_start (refused)', (tabId) => raw('gif_start', { tabId }));

  await check('a recording stops capturing when its tab moves to a forbidden site', async () => {
    const tabId = await openAsUser(ALLOWED, 'moved');
    try {
      await use('gif_start', { tabId });
      await drive('go', { tabId, url: pageUrl(FORBIDDEN, 'moved-bad') });
      await shown('moved-bad');
      await refused('get_text', { tabId }, WAIT, true);
      const status = await use('gif_status', {});
      assert.equal(status.frames, 1, `frames after the move: ${status.frames}`);
    } finally {
      await raw('gif_stop', { save: false });
      await drive('remove', { tabId });
    }
  });

  // ---- 2. an allowed site (askBeforeNewSites still on), 3. a GIF on the way ----
  used.clear();
  let tab;
  const step = (name, fn) => check(`allowed: ${name}`, async () => {
    await fn();
    assert.equal(await drive('closeQuestions'), 0, 'a permission window opened for an allowed site');
  });
  const state = () => drive('state', { tabId: tab });
  const js = async (code) => (await use('eval_js', { tabId: tab, code })).result;

  await step('new_tab', async () => {
    tab = (await use('new_tab', { url: pageUrl(ALLOWED, 'good') })).tabId;
    await event('good', 'load');
    assert.equal((await tabInfo(tab)).url, pageUrl(ALLOWED, 'good'));
  });
  await step('list_tabs', async () => {
    const t = (await use('list_tabs', {})).find((x) => x.tabId === tab);
    assert.deepEqual([t.url, t.title, t.inClaudeGroup], [pageUrl(ALLOWED, 'good'), 'All tools fixture', true]);
  });
  await step('site_permissions', async () => {
    await use('activate_tab', { tabId: tab });
    const out = await use('site_permissions', {});
    assert.deepEqual([out.askingBeforeNewSites, out.tabId, out.site, out.status], [true, tab, ALLOWED, 'always_allowed']);
  });
  await step('navigate', async () => {
    const out = await use('navigate', { tabId: tab, url: pageUrl(ALLOWED, 'second') });
    assert.deepEqual(out, { url: pageUrl(ALLOWED, 'second'), title: 'All tools fixture' });
    await event('second', 'load');
  });
  await step('go_back', async () => {
    assert.equal((await use('go_back', { tabId: tab })).url, pageUrl(ALLOWED, 'good'));
    assert.equal((await tabInfo(tab)).url, pageUrl(ALLOWED, 'good'));
  });
  await step('go_forward', async () => {
    assert.equal((await use('go_forward', { tabId: tab })).url, pageUrl(ALLOWED, 'second'));
    assert.equal((await tabInfo(tab)).url, pageUrl(ALLOWED, 'second'));
  });
  await step('reload', async () => {
    await js('window.__marker = 1');
    await use('reload', { tabId: tab });
    assert.equal(await js('typeof window.__marker'), 'undefined');
  });
  await step('get_text', async () => {
    const out = await use('get_text', { tabId: tab });
    assert.equal(out.url, pageUrl(ALLOWED, 'second'));
    assert.match(out.text, new RegExp(SECRET));
  });
  await step('wait_for', async () => {
    await js("setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<i id=late>late</i>'), 400)");
    assert.deepEqual(await use('wait_for', { tabId: tab, selector: '#late', timeoutMs: 3000 }), { found: true });
  });

  await step('gif_start', async () => {
    const out = await use('gif_start', { tabId: tab });
    assert.deepEqual([out.recording, out.tabId, out.frames], [true, tab, 1]);
  });
  await step('snapshot + click (trusted)', async () => {
    const snap = await use('snapshot', { tabId: tab });
    const ref = snap.elements.find((e) => e.name === 'Press')?.ref;
    assert.ok(ref, 'the button is not in the snapshot');
    const from = events.length;
    assert.equal((await use('click', { tabId: tab, ref })).mode, 'trusted');
    assert.equal((await event('second', 'click', 'btn', from)).detail.trusted, true);
  });
  await step('click (dom)', async () => {
    const from = events.length;
    assert.equal((await use('click', { tabId: tab, selector: '#btn', mode: 'dom' })).mode, 'dom');
    assert.equal((await event('second', 'click', 'btn', from)).detail.trusted, false);
  });
  await step('console_logs', async () => {
    const texts = (await use('console_logs', { tabId: tab })).entries.map((e) => e.text);
    assert.ok(texts.includes('fixture loaded') && texts.includes('button was pressed'), JSON.stringify(texts));
  });
  await step('type (trusted)', async () => {
    const from = events.length;
    assert.equal((await use('type', { tabId: tab, selector: '#text', text: 'héllo' })).mode, 'trusted');
    assert.equal((await state()).text, 'héllo');
    assert.equal((await event('second', 'input', 'text', from)).detail.trusted, true);
  });
  await step('press_key (trusted)', async () => {
    const from = events.length;
    assert.equal((await use('press_key', { tabId: tab, key: 'Backspace' })).mode, 'trusted');
    assert.equal((await event('second', 'keydown', 'text', from)).detail.key, 'Backspace');
    assert.equal((await state()).text, 'héll');
  });
  await step('hover (trusted)', async () => {
    const from = events.length;
    assert.equal((await use('hover', { tabId: tab, selector: '#hov' })).mode, 'trusted');
    assert.equal((await event('second', 'mouseover', 'hov', from)).detail.trusted, true);
  });
  await step('drag (trusted)', async () => {
    const out = await use('drag', { tabId: tab, from: { selector: '#knob' }, to: { selector: '#track' } });
    assert.equal(out.mode, 'trusted', JSON.stringify(out));
    await until(async () => (await state()).knob > 100, 'the knob to move');
  });
  await step('select_option', async () => {
    await use('select_option', { tabId: tab, selector: '#sel', value: 'b' });
    assert.equal((await state()).sel, 'b');
  });
  await step('form_input', async () => {
    assert.deepEqual(await use('form_input', { tabId: tab, selector: '#agree', value: true }), { type: 'checkbox', checked: true, changed: true });
    assert.equal((await state()).agree, true);
  });
  await step('form_fill', async () => {
    const from = events.length;
    const out = await use('form_fill', { tabId: tab, fields: [{ selector: '#name', value: 'Ada' }, { selector: '#agree', value: true }], submit: true });
    assert.equal(out.submitted, true);
    assert.deepEqual((await event('second', 'form', 'form', from)).detail, { name: 'Ada', agree: true });
  });
  await step('upload_file', async () => {
    const out = await use('upload_file', { tabId: tab, selector: '#file', paths: [uploadPath] });
    assert.equal(out.mode, 'input');
    assert.deepEqual((await event('second', 'file', 'file')).detail, { name: 'upload.txt', text: 'file contents from the test' });
  });
  await step('eval_js', async () => {
    assert.equal(await js("document.body.style.background = '#fc0'; document.getElementById('secret').textContent"), SECRET);
    assert.equal(await js('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 204, 0)');
  });
  await step('scroll (trusted wheel)', async () => {
    assert.equal((await use('scroll', { tabId: tab, dy: 500 })).mode, 'trusted');
    await until(async () => (await state()).y > 100, 'the page to scroll');
    await js('scrollTo(0, 0)');
  });
  await step('gif_status', async () => {
    const out = await use('gif_status', {});
    assert.ok(out.recording && out.frames > 1 && out.capturing && !out.lastError, JSON.stringify(out));
  });
  await check('GIF: saved, valid and animated (recorded with the permission check on)', async () => {
    try {
      const out = await use('gif_stop', { path: gifPath });
      const buf = await readFile(gifPath);
      const frames = gifFrames(buf);
      assert.ok(frames > 1, `only ${frames} frame`);
      assert.deepEqual([out.path, out.frames, out.bytes], [gifPath, frames, buf.length]);
    } finally {
      await rm(gifPath, { force: true });
    }
    await assert.rejects(stat(gifPath), { code: 'ENOENT' });
  });

  await step('dialog_answer + dialogs', async () => {
    assert.equal((await use('dialog_answer', { tabId: tab, accept: true })).armed, true);
    const from = events.length;
    await use('click', { tabId: tab, selector: '#ask' });
    assert.deepEqual((await event('second', 'dialog', 'ask', from)).detail, { result: true });
    const list = (await use('dialogs', { tabId: tab })).dialogs;
    assert.deepEqual(list.map((d) => [d.type, d.message, d.answer]), [['confirm', 'Really do it?', true]]);
  });
  await step('network_requests', async () => {
    await use('click', { tabId: tab, selector: '#load' });
    await event('second', 'fetched', 'load');
    const out = await use('network_requests', { tabId: tab, urlPattern: 'fetched=1' });
    assert.deepEqual(out.requests.map((r) => [r.type, r.status]), [['xhr', 200]]);
  });
  await step('screenshot', async () => {
    const view = await state();
    assert.deepEqual(png(await use('screenshot', { tabId: tab })), { width: view.width, height: view.height });
    assert.deepEqual(png(await use('screenshot', { tabId: tab, selector: '#box' })), { width: 120, height: 80 });
    assert.ok(png(await use('screenshot', { tabId: tab, fullPage: true })).height >= 3000);
  });
  await step('resize_window', async () => {
    const out = await use('resize_window', { tabId: tab, width: 900, height: 600 });
    const win = await drive('window', { windowId: (await tabInfo(tab)).windowId });
    assert.deepEqual([out.width, out.height, win.width, win.height], [900, 600, 900, 600], JSON.stringify(out));
    const view = await state();
    assert.deepEqual([out.innerWidth, out.innerHeight], [view.width, view.height]);
  });
  await step('group_tabs', async () => {
    assert.deepEqual((await use('group_tabs', { action: 'remove', tabIds: [tab] })).changed, [tab]);
    assert.equal((await tabInfo(tab)).group, null);
    assert.deepEqual((await use('group_tabs', { action: 'add', tabIds: [tab] })).changed, [tab]);
    assert.equal((await tabInfo(tab)).group, 'Claude');
  });
  await step('activate_tab', async () => {
    await drive('activate', { tabId: bad });
    await use('activate_tab', { tabId: tab });
    assert.equal((await tabInfo(tab)).active, true);
  });
  await step('close_tab', async () => {
    await use('close_tab', { tabId: tab });
    assert.equal(await tabInfo(tab), undefined);
  });

  await check('every listed tool was exercised on the allowed site, except the real-input ones', async () => {
    for (const [name, why] of Object.entries(SKIPPED)) console.log(`  skipped firefox_${name}: ${why}`);
    console.log(`  exercised: ${[...used].sort().join(' ')}`);
    assert.deepEqual(listed.filter((n) => !used.has(n)).sort(), Object.keys(SKIPPED).sort());
    assert.deepEqual(real.sort(), Object.keys(SKIPPED).sort());
  });

  await harness.cleanup();
  harness = null;

  // ================= run 2: askBeforeNewSites + onlyClaudeGroup =================
  events.length = 0;
  harness = await start({ onlyClaudeGroup: true }, { startUrl: pageUrl(ALLOWED, 'own') });
  await event('own', 'load');
  const own = (await until(async () => (await drive('tabs')).find((t) => t.url.includes('tag=own')), "the user's tab")).id;

  let mine;
  await check('group only: new_tab opens a tab in the Claude group, used by default', async () => {
    mine = (await use('new_tab', { url: pageUrl(ALLOWED, 'mine') })).tabId;
    await event('mine', 'load');
    assert.equal((await tabInfo(mine)).group, 'Claude');
    await drive('activate', { tabId: own }); // the user's tab is in front
    assert.match((await use('get_text', {})).url, /tag=mine/);
    const list = await use('list_tabs', {});
    assert.deepEqual(list.map((t) => t.tabId), [mine, undefined]);
    assert.ok(!JSON.stringify(list).includes('tag=own'));
    const perms = await use('site_permissions', {});
    assert.deepEqual([perms.tabId, perms.status], [mine, 'always_allowed']);
  });

  await check("group only: every page tool is refused on the user's tab", async () => {
    const before = await drive('state', { tabId: own });
    const wrong = [];
    const outside = [
      ...pageCalls(own, uploadPath, pageUrl(ALLOWED, 'taken')),
      ['gif_start', 'gif_start', { tabId: own }],
      ['activate_tab', 'activate_tab', { tabId: own }],
      ['close_tab', 'close_tab', { tabId: own }],
    ];
    await drive('activate', { tabId: mine });
    for (const [label, name, args] of outside) {
      try { await refused(name, args, NOT_SHARED, false); } catch (e) { wrong.push(`${label}: ${e.message}`); }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(await drive('state', { tabId: own }), before);
    const t = await tabInfo(own);
    assert.deepEqual([t.url, t.group, t.active], [pageUrl(ALLOWED, 'own'), null, false]);
  });

  await check('group only: the same tools work on the tab Claude opened', async () => {
    const wrong = [];
    // No history forward yet and no second window, so these are made to make sense here.
    await use('navigate', { tabId: mine, url: pageUrl(ALLOWED, 'mine2') });
    const order = (label) => ['go_back', 'go_forward', 'reload', 'navigate (to a forbidden page)'].indexOf(label);
    const inside = pageCalls(mine, uploadPath, pageUrl(ALLOWED, 'mine3'));
    inside.sort((a, b) => order(a[0]) - order(b[0])); // page actions first, navigation last
    for (const [label, name, args] of inside) {
      // Synthetic keys and scrolling need no focus; group_tabs reports "already in the group".
      const r = await raw(name, args);
      if (r.isError) wrong.push(`${label}: ${textOf(r)}`);
    }
    assert.deepEqual(wrong, []);
    for (const type of ['click', 'input', 'mouseover', 'form', 'file']) {
      assert.ok(events.some((e) => e.tag.startsWith('mine') && e.type === type), `no "${type}" in Claude's tab`);
    }
    assert.equal(await drive('closeQuestions'), 0, 'a permission window opened');
  });

  await check('group only: a GIF of the Claude tab records', async () => {
    await use('gif_start', { tabId: mine });
    await use('eval_js', { tabId: mine, code: "document.body.style.background = '#000'" });
    const out = await use('gif_stop', { path: gifPath });
    try { assert.ok(gifFrames(await readFile(gifPath)) > 1, JSON.stringify(out)); } finally { await rm(gifPath, { force: true }); }
  });

  await check('group only: a Claude tab still needs permission for a new site', async () => {
    const tabs = (await drive('tabs')).length;
    await refused('new_tab', { url: pageUrl(FORBIDDEN, 'group-new') }, WAIT, true);
    await refused('navigate', { tabId: mine, url: pageUrl(FORBIDDEN, 'group-nav') }, WAIT, true);
    assert.equal((await drive('tabs')).length, tabs);
    assert.ok(!events.some((e) => e.tag.startsWith('group-')), 'a forbidden page was loaded');
    // The user moves Claude's tab there: being in the group is not permission.
    await drive('go', { tabId: mine, url: pageUrl(FORBIDDEN, 'group-moved') });
    await shown('group-moved');
    await refused('get_text', { tabId: mine }, WAIT, true);
    await refused('click', { tabId: mine, selector: '#btn' }, WAIT, true);
  });
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e.stack}`);
} finally {
  await harness?.cleanup();
  control.closeAllConnections();
  control.close();
  await rm(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
