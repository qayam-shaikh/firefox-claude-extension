// E2E for per-site permissions: node test-e2e/features/permissions.mjs
// The buttons can't be pressed by a real mouse in headless Firefox, so the temporary copy
// of the extension gets a test-only driver that this script talks to over HTTP. One run
// also presses them with trusted WebDriver BiDi mouse events, to prove a real click works.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WebSocket = createRequire(path.join(here, '..', '..', 'server', 'package.json'))('ws');
const WS_PORT = 47918;
const HTTP_PORT = 8778;
const BIDI_PORT = 9378;
const SHOTS = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'firefox-claude-permissions-shots');

// ---- control server: commands for the driver, and a few extra "sites" ----
const waiting = new Map(); // role -> response of the driver's open poll
const results = new Map(); // command id -> resolve
let nextId = 0;
const PAGE = '<!doctype html><title>Other fixture</title><h1>Private content of another site</h1>';

const control = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url.pathname === '/next') {
    const role = url.searchParams.get('role');
    waiting.get(role)?.end('{}');
    waiting.set(role, res);
    res.on('close', () => { if (waiting.get(role) === res) waiting.delete(role); });
  } else if (url.pathname === '/result') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { const m = JSON.parse(body); results.get(m.id)?.(m); res.end('{}'); });
  } else if (url.pathname === '/redirect') {
    res.writeHead(302, { Location: url.searchParams.get('to') }).end();
  } else {
    res.setHeader('Content-Type', 'text/html');
    res.end(PAGE);
  }
});
await new Promise((r) => control.listen(0, '127.0.0.1', r));
const CTRL = control.address().port;

const A = `http://127.0.0.1:${HTTP_PORT}`;
const B = `http://localhost:${HTTP_PORT}`;
const C = `http://127.0.0.1:${CTRL}`;
const D = `http://localhost:${CTRL}`;
const host = (site) => new URL(site).host;
const pageOf = (site) => (site === A || site === B ? `${site}/permissions.html` : `${site}/`);

/** Send a command to a driver ("bg", "approve" or "popup") and wait for its result. */
async function drive(role, op, args = {}, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (!waiting.has(role)) {
    if (Date.now() > end) throw new Error(`no "${role}" page is listening`);
    await sleep(50);
  }
  const res = waiting.get(role);
  waiting.delete(role);
  const id = ++nextId;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`driver "${role}" did not answer ${op}`)), timeoutMs);
    results.set(id, (m) => { clearTimeout(timer); if (m.error) reject(new Error(m.error)); else resolve(m.value); });
  });
  res.end(JSON.stringify({ id, op, ...args }));
  return done;
}

// Runs inside the temporary copy of the extension only.
const DRIVER = `"use strict";
(() => {
  const CTRL = "http://127.0.0.1:${CTRL}";
  const name = location.pathname.slice(1);
  const role = name === "approve.html" ? "approve" : name === "popup.html" ? "popup" : "bg";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const id = new URLSearchParams(location.search).get("id");
  const fake = (el) => {
    el.click();
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    el.focus();
    for (const type of ["keydown", "keyup"]) for (const key of ["Enter", " "]) el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true }));
  };
  const ops = {
    async state() {
      return {
        host: document.getElementById("host").textContent,
        disabled: [...document.querySelectorAll("button")].map((b) => b.disabled),
        focused: document.activeElement.id,
      };
    },
    async fake({ selector }) { await sleep(900); const all = document.querySelectorAll(selector || "button"); all.forEach(fake); return all.length; },
    // Delayed, so that the result is posted before the window closes.
    async answer({ decision }) { setTimeout(() => browser.runtime.sendMessage({ type: "perm_answer", id, decision }), 200); return true; },
    async message({ message }) { return browser.runtime.sendMessage(message); },
    async close() { setTimeout(() => window.close(), 100); return true; },
    async shot() { return browser.tabs.captureVisibleTab(undefined, { format: "png" }); },
    async where({ selector }) {
      const r = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    },
    async dom() { return document.body.innerText + " | " + [...document.querySelectorAll("[role=switch]")].map((b) => b.dataset.key + "=" + b.getAttribute("aria-checked")).join(" "); },
    async openPopup() { await browser.tabs.create({ url: browser.runtime.getURL("popup.html"), active: false }); return true; },
    async activate({ tabId }) { await browser.tabs.update(tabId, { active: true }); return true; },
    async contentGrant({ tabId, message }) {
      const code = "browser.runtime.sendMessage(" + JSON.stringify(message) + ").then((r) => 'accepted ' + JSON.stringify(r), (e) => 'refused: ' + e.message)";
      return (await browser.tabs.executeScript(tabId, { code }))[0];
    },
    async approveId() {
      const tabs = await browser.tabs.query({});
      const t = tabs.find((x) => x.url.startsWith(browser.runtime.getURL("approve.html")));
      return t ? new URL(t.url).searchParams.get("id") : null;
    },
  };
  (async () => {
    for (;;) {
      let cmd;
      try { cmd = await (await fetch(CTRL + "/next?role=" + role)).json(); } catch (e) { await sleep(500); continue; }
      if (!cmd.op) continue;
      let reply;
      try { reply = { id: cmd.id, value: await ops[cmd.op](cmd) }; } catch (e) { reply = { id: cmd.id, error: e.message }; }
      await fetch(CTRL + "/result", { method: "POST", body: JSON.stringify(reply) });
    }
  })();
})();
`;

async function patchExtension(dir) {
  await writeFile(path.join(dir, 'test-driver.js'), DRIVER);
  for (const page of ['approve.html', 'popup.html']) {
    const file = path.join(dir, page);
    await writeFile(file, (await readFile(file, 'utf8')).replace('</body>', '<script src="test-driver.js"></script></body>'));
  }
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.background.scripts.push('test-driver.js');
  await writeFile(file, JSON.stringify(manifest));
}

// ---- trusted clicks through WebDriver BiDi ----
async function bidiSession() {
  const sock = new WebSocket(`ws://127.0.0.1:${BIDI_PORT}/session`);
  await new Promise((resolve, reject) => { sock.once('open', resolve); sock.once('error', reject); });
  const pending = new Map();
  let id = 0;
  sock.on('message', (raw) => { const m = JSON.parse(raw); pending.get(m.id)?.(m); });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`BiDi ${method}: no answer`)), 10000);
    pending.set(n, (m) => { clearTimeout(timer); if (m.type === 'success') resolve(m.result); else reject(new Error(`BiDi ${method}: ${m.message}`)); });
    sock.send(JSON.stringify({ id: n, method, params }));
  });
  await send('session.new', { capabilities: {} });
  return { send, close: async () => { await send('session.end').catch(() => {}); sock.close(); } };
}

async function trustedClick(bidi, pageName, point) {
  const { contexts } = await bidi.send('browsingContext.getTree', {});
  const context = contexts.find((c) => c.url.includes(pageName));
  if (!context) throw new Error(`BiDi does not list ${pageName}: ${contexts.map((c) => c.url).join(' ')}`);
  await bidi.send('input.performActions', {
    context: context.context,
    actions: [{ type: 'pointer', id: 'm', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', x: point.x, y: point.y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
    ] }],
  });
}

// ---- the test ----
let failed = 0;
const skipped = [];
// Test Firefox only: lets WebDriver BiDi send trusted clicks into our own extension pages.
process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = '1';
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

let harness;
let bidi = null;
try {
  await mkdir(SHOTS, { recursive: true });
  harness = await startHarness({
    wsPort: WS_PORT, httpPort: HTTP_PORT, fixturesDir: path.join(here, 'fixtures'), startUrl: 'about:blank',
    config: { askBeforeNewSites: true }, patchExtension, firefoxArgs: [`--remote-debugging-port=${BIDI_PORT}`],
  });
  const J = harness.tool;
  const fails = (name, args, pattern) => assert.rejects(J(name, args), pattern);
  /** Start a call that needs an answer, and wait until the question is on screen. */
  async function ask(site, name, args) {
    const call = J(name, args);
    call.catch(() => {});
    const end = Date.now() + 15000;
    for (;;) {
      const s = await drive('approve', 'state').catch(() => null);
      if (s?.host === host(site)) return { call, state: s };
      if (Date.now() > end) await call.then(() => { throw new Error('the call went through without asking'); });
      await sleep(100);
    }
  }
  // (the driver sends the decision 200ms after replying)
  const answer = async (decision) => { await drive('approve', 'answer', { decision }); await sleep(800); };
  const refusedElsewhere = () => fails('list_tabs', {}, /Nothing else runs until they do/);
  const shot = async (role, file) => writeFile(path.join(SHOTS, file), Buffer.from((await drive(role, 'shot')).split(',')[1], 'base64'));

  let tab;
  await check('new blank tab needs no permission', async () => {
    tab = (await J('new_tab', {})).tabId;
  });

  await check('a new site blocks the call; fake clicks and keys do nothing; allow once', async () => {
    const { call, state } = await ask(A, 'navigate', { tabId: tab, url: pageOf(A) });
    assert.equal(state.focused, '', 'nothing may have focus');
    await refusedElsewhere();
    await fails('get_text', {}, /Nothing else runs/);
    await drive('approve', 'fake');
    await sleep(500);
    await refusedElsewhere();
    await shot('approve', 'approve.png').catch((e) => console.log('  (no screenshot:', e.message, ')'));
    await answer('once');
    assert.equal((await call).title, 'Permissions fixture');
    assert.match((await J('get_text', { tabId: tab })).text, /Private content/);
    assert.match((await J('get_text', {})).text, /Private content/);
  });

  await check('content scripts and page scripts cannot grant', async () => {
    const { call } = await ask(C, 'new_tab', { url: pageOf(C) });
    const id = await drive('bg', 'approveId');
    assert.ok(id, 'approval id');
    for (const message of [{ type: 'perm_answer', id, decision: 'always' }, { type: 'perm_set', key: 'askBeforeNewSites', value: false }, { type: 'perm_stop', value: false }]) {
      assert.match(await drive('bg', 'contentGrant', { tabId: tab, message }), /^refused: Not allowed/);
    }
    await refusedElsewhere();
    await answer('deny');
    await assert.rejects(call, /didn't allow/);
    await fails('new_tab', { url: pageOf(C) }, /didn't allow/);
    const page = await J('eval_js', { tabId: tab, code: '[typeof browser, typeof chrome]' });
    assert.deepEqual(page.result, ['undefined', 'undefined']);
  });

  await check('always allow is remembered; leaving a site ends allow once', async () => {
    const { call } = await ask(B, 'navigate', { tabId: tab, url: pageOf(B) });
    await answer('always');
    await call;
    const again = await ask(A, 'navigate', { tabId: tab, url: pageOf(A) });
    await answer('once');
    await again.call;
    await J('navigate', { tabId: tab, url: pageOf(B) }); // no question
  });

  await check('site_permissions reports the current tab only', async () => {
    const out = await J('site_permissions', {});
    assert.equal(out.askingBeforeNewSites, true);
    assert.equal(out.site, host(B));
    assert.equal(out.status, 'always_allowed');
  });

  await check('unsafe destinations are refused without asking', async () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,x', 'javascript:alert(1)', 'view-source:' + pageOf(B), 'about:config']) {
      await fails('navigate', { tabId: tab, url }, /Claude can't use|Not a full web address/);
      await fails('new_tab', { url }, /Claude can't use|Not a full web address/);
    }
  });

  await check('a redirect to a site that is not allowed reveals only its address', async () => {
    const out = await J('navigate', { tabId: tab, url: `${B}/permissions.html` });
    assert.equal(out.title, 'Permissions fixture');
    // D redirects to... D is asked for first, then the page lands on 127.0.0.1 of the control server.
    const { call } = await ask(D, 'navigate', { tabId: tab, url: `${D}/redirect?to=${encodeURIComponent(`${A}/permissions.html?token=1`)}` });
    await answer('once');
    const landed = await call;
    assert.equal(landed.url, `${A}/`);
    assert.equal(landed.title, '');
    assert.match(landed.note, /hasn't allowed/);
  });

  await check('switching tabs during the wait does not move the action', async () => {
    const other = (await J('new_tab', {})).tabId;
    await J('navigate', { tabId: other, url: pageOf(B) });
    await J('navigate', { tabId: tab, url: pageOf(B) });
    const to = await ask(D, 'navigate', { tabId: tab, url: pageOf(D) });
    await answer('once');
    await to.call;
    await J('activate_tab', { tabId: tab });
    await J('navigate', { tabId: tab, url: pageOf(B) });
    const reading = await ask(A, 'navigate', { url: pageOf(A) }); // no tabId: the active tab
    await drive('bg', 'activate', { tabId: other });
    await answer('once');
    assert.equal((await reading.call).title, 'Permissions fixture');
    const tabs = await J('list_tabs', {});
    assert.equal(tabs.find((t) => t.tabId === tab).url, pageOf(A));
    assert.equal(tabs.find((t) => t.tabId === other).url, pageOf(B));
    await J('close_tab', { tabId: other });
    await J('activate_tab', { tabId: tab });
  });

  await check('closing the window means no', async () => {
    // C was refused above; a different port of the same server is a different site.
    const site = `http://[::1]:${HTTP_PORT}`;
    const call = J('navigate', { tabId: tab, url: `${site}/permissions.html` });
    call.catch(() => {});
    const end = Date.now() + 15000;
    while ((await drive('approve', 'state').catch(() => null))?.host !== host(site)) {
      assert.ok(Date.now() < end, 'no question');
      await sleep(100);
    }
    await drive('approve', 'close');
    await assert.rejects(call, /didn't allow/);
  });

  await check('a real mouse click works (trusted WebDriver events)', async () => {
    try { bidi = await bidiSession(); } catch (e) { skipped.push(`trusted click: no BiDi (${e.message})`); return; }
    const site = `http://site-e.localhost:${HTTP_PORT}`;
    const call = J('new_tab', { url: `${site}/permissions.html` });
    call.catch(() => {});
    const end = Date.now() + 15000;
    while ((await drive('approve', 'state').catch(() => null))?.host !== host(site)) {
      assert.ok(Date.now() < end, 'no question');
      await sleep(100);
    }
    await sleep(900);
    const point = await drive('approve', 'where', { selector: '#once' });
    try {
      await trustedClick(bidi, 'approve.html', point);
    } catch (e) {
      skipped.push(`trusted click: ${e.message}`);
      await answer('once');
    }
    assert.ok((await call).tabId);
  });

  await check('after the timeout the window stays, and a retry works once allowed', async () => {
    const site = `http://site-f.localhost:${HTTP_PORT}`;
    const url = `${site}/permissions.html`;
    const started = Date.now();
    await fails('navigate', { tabId: tab, url }, /Waiting for the user to allow site-f\.localhost/);
    assert.ok(Date.now() - started >= 21000 && Date.now() - started < 29000, `waited ${Date.now() - started}ms`);
    await refusedElsewhere();
    await answer('once');
    assert.equal((await J('navigate', { tabId: tab, url })).title, 'Permissions fixture');
  });

  await check('popup: fake clicks change nothing; remove, stop and resume work', async () => {
    await drive('bg', 'openPopup');
    assert.equal(await drive('popup', 'fake', { selector: '[role=switch]' }), 4);
    await sleep(1500);
    const dom = await drive('popup', 'dom');
    assert.match(dom, /askBeforeNewSites=true/);
    assert.match(dom, /realInput=true/);
    assert.match(dom, /claudeTabGroup=true/);
    assert.match(dom, /onlyClaudeGroup=false/);
    assert.ok(dom.includes(host(B)), dom);
    // Taking access away works any way it is pressed; giving it back does not.
    assert.equal(await drive('popup', 'fake', { selector: 'li button' }), 1);
    await sleep(1500);
    assert.ok(!(await drive('popup', 'dom')).includes(host(B)), 'site not removed');
    await drive('popup', 'fake', { selector: '#stop' });
    await sleep(3000); // background.js would have reconnected by now
    await fails('list_tabs', {}, /not connected/);
    await drive('popup', 'fake', { selector: '#resume' });
    await sleep(3000);
    await fails('list_tabs', {}, /not connected/);
    await drive('popup', 'message', { message: { type: 'perm_stop', value: false } });
    await sleep(2000);
    await J('list_tabs', {});
    const { call } = await ask(B, 'navigate', { tabId: tab, url: pageOf(B) });
    await answer('deny');
    await assert.rejects(call, /didn't allow/);
    if (bidi) {
      const popupTab = (await J('list_tabs', {})).find((t) => t.url.endsWith('popup.html')).tabId;
      await drive('bg', 'activate', { tabId: popupTab });
      await sleep(500);
      const point = await drive('popup', 'where', { selector: '[data-key=askBeforeNewSites]' });
      await trustedClick(bidi, 'popup.html', point);
      await sleep(1000);
      assert.match(await drive('popup', 'dom'), /askBeforeNewSites=false/);
    } else {
      await drive('popup', 'message', { message: { type: 'perm_set', key: 'askBeforeNewSites', value: false } });
    }
    await J('navigate', { tabId: tab, url: pageOf(B) });
    await J('activate_tab', { tabId: (await J('list_tabs', {})).find((t) => t.url.endsWith('popup.html')).tabId });
    await sleep(500);
    await shot('popup', 'popup.png').catch((e) => console.log('  (no screenshot:', e.message, ')'));
  });
} catch (e) {
  failed++;
  console.log('FAIL: setup:', e.message);
} finally {
  await bidi?.close();
  await harness?.cleanup();
  control.closeAllConnections();
  control.close();
}
for (const s of skipped) console.log('SKIPPED', s);
console.log(failed ? `${failed} FAILED` : `all permission checks passed; screenshots in ${SHOTS}`);
process.exit(failed ? 1 : 0);
