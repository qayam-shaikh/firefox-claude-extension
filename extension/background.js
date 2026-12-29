"use strict";
// Persistent background page: holds the WebSocket to the local MCP server.
// Core only. Feature scripts (features/*.js, loaded after this one) use these globals:
// registerMethods, addBeforeHook, sendEvent, page, resolveTabId, getTab, waitComplete.

const DEFAULT_PORT = CONFIG.port;
const RECONNECT_MS = 2000;
let ws = null;
let port = DEFAULT_PORT;
let reconnectTimer = null;

function connected() {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, RECONNECT_MS);
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  let sock;
  try {
    sock = new WebSocket("ws://127.0.0.1:" + port);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = async () => {
    let ver = "";
    try { ver = (await browser.runtime.getBrowserInfo()).version; } catch (e) { /* ignore */ }
    sock.send(JSON.stringify({ type: "hello", version: 1, browser: "firefox " + ver }));
  };
  sock.onmessage = (ev) => onMessage(sock, ev.data);
  sock.onclose = () => { if (ws === sock) ws = null; scheduleReconnect(); };
  sock.onerror = () => { /* onclose follows */ };
}

function reconnectNow(newPort) {
  if (newPort) port = newPort;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const old = ws;
  ws = null;
  if (old) { old.onclose = null; try { old.close(); } catch (e) { /* ignore */ } }
  connect();
}

// Set by features/permissions.js once every method is behind the permission check.
// Until then, or if that script fails to load, every call is refused.
let siteGateReady = false;

async function onMessage(sock, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  if (msg.type === "ping") { sock.send(JSON.stringify({ type: "pong" })); return; }
  if (msg.type !== "call") return;
  let reply;
  try {
    if (!siteGateReady) throw new Error("The extension's permission check isn't loaded, so nothing is allowed. Try again in a moment. If it keeps failing, the user should turn the extension off and on in about:addons.");
    const fn = methods[msg.method];
    if (!fn) throw new Error("Unknown method '" + msg.method + "'");
    const params = msg.params || {};
    for (const hook of beforeHooks) await hook(msg.method, params);
    const data = await fn(params);
    reply = { id: msg.id, type: "result", ok: true, data: data === undefined ? {} : data };
  } catch (e) {
    reply = { id: msg.id, type: "result", ok: false, error: (e && e.message) || String(e) };
  }
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
}

// ---- extension points for feature scripts ----
// Tell the server about something that happened between or during calls.
function sendEvent(event, data) {
  if (connected()) ws.send(JSON.stringify({ type: "event", event, data }));
}

const beforeHooks = [];

// Run fn(method, params) before every method, in registration order; throwing refuses the call.
function addBeforeHook(fn) {
  beforeHooks.push(fn);
}

// Add methods the server can call. All or nothing: a duplicate name throws.
function registerMethods(obj) {
  for (const name of Object.keys(obj)) {
    if (Object.prototype.hasOwnProperty.call(methods, name)) throw new Error("Method '" + name + "' is already registered");
  }
  Object.assign(methods, obj);
}

// ---- OS focus tracking (real input) ----
// WINDOW_ID_NONE means another application has the keyboard.
let appFocused = false;
let sawFocusEvent = false;
browser.windows.onFocusChanged.addListener((windowId) => {
  sawFocusEvent = true;
  appFocused = windowId !== browser.windows.WINDOW_ID_NONE;
});
browser.windows.getLastFocused().then((w) => {
  if (!sawFocusEvent) appFocused = !!w.focused;
}, () => {});

// ---- helpers ----
async function resolveTabId(params) {
  if (params.tabId !== undefined && params.tabId !== null) return params.tabId;
  const shared = await claudeTabs.defaultTabId(); // features/tabgroup.js
  if (shared !== null) return shared;
  let tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) tabs = await browser.tabs.query({ active: true });
  if (!tabs.length) throw new Error("No active tab found. Open a tab first.");
  return tabs[0].id;
}

async function getTab(tabId) {
  try { return await browser.tabs.get(tabId); } catch (e) {
    throw new Error("No tab with id " + tabId + " exists. Use list_tabs to see open tabs.");
  }
}

// Resolve when the tab finishes loading. Start this BEFORE triggering the
// navigation so a fast (cached) load can't finish before we listen. Same-page
// (hash) navigations never fire "loading", so after 1.5s we also accept a tab
// that is already complete.
function waitComplete(tabId, maxMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    let poll = null;
    const finish = () => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      clearInterval(poll);
      resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    browser.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, maxMs);
    setTimeout(() => {
      if (done) return;
      poll = setInterval(() => {
        browser.tabs.get(tabId).then((t) => { if (t.status === "complete") finish(); }, finish);
      }, 250);
    }, 1500);
  });
}

async function urlTitle(tabId) {
  const t = await getTab(tabId);
  return { url: t.url, title: t.title };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let sendCount = 0;
const heard = new Set(); // commands that content.js said it got

const pageGone = (message, reached) => Object.assign(new Error(message), { pageGone: true, reached });

// Send a command to the page. It can be replaced under our feet, right after a navigation
// above all, so try again where that can do no harm: nothing got the command, or it only reads.
async function page(params, cmd, extraFiles = []) {
  const tabId = await resolveTabId(params);
  for (let left = 3; ; left--) {
    try {
      return await sendToPage(tabId, params, cmd, extraFiles);
    } catch (e) {
      if (!e.pageGone) throw e;
      if (left && (!e.reached || cmd === "snapshot" || cmd === "get_text")) { await pause(300); continue; }
      // A click/Enter that navigates away can unload the page before it replies.
      if (e.reached && ["click", "type", "press_key"].includes(cmd)) return { navigated: true };
      throw e;
    }
  }
}

// Inject content.js (it guards against double injection), then each of extraFiles, and
// send the command. Extra files are injected on every call: they must be safe to run twice.
async function sendToPage(tabId, params, cmd, extraFiles) {
  const tab = await getTab(tabId);
  if (!/^(https?|file|ftp):/i.test(tab.url || "") && tab.url !== "about:blank") {
    throw new Error("Cannot control this page (" + (tab.url || "unknown") + "). Firefox blocks extensions on about:, addons and other privileged pages. Navigate to a normal web page first.");
  }
  try {
    for (const file of ["content.js", ...extraFiles]) {
      await browser.tabs.executeScript(tabId, { file, runAt: "document_idle" });
    }
  } catch (e) {
    throw pageGone("Could not inject into the page: " + e.message, false);
  }
  const id = ++sendCount;
  let res, why = "";
  try {
    res = await browser.tabs.sendMessage(tabId, { cmd, params, id });
  } catch (e) {
    why = " (" + e.message + ")";
  }
  const reached = heard.delete(id);
  // No answer at all: the page went away, or a new one is there that has no content.js yet.
  if (!res) throw pageGone("The page did not respond" + why + ". It may still be loading; try again.", reached);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

// Firefox reports nothing when there is no page to go to, so watch for any sign of a move.
async function travel(params, go, direction) {
  const tabId = await resolveTabId(params);
  const before = (await getTab(tabId)).url;
  let moved = false;
  const seen = (id, info) => { if (id === tabId && (info.status === "loading" || info.url)) moved = true; };
  browser.tabs.onUpdated.addListener(seen);
  try {
    const loaded = waitComplete(tabId);
    await browser.tabs[go](tabId);
    await loaded;
  } finally {
    browser.tabs.onUpdated.removeListener(seen);
  }
  const data = await urlTitle(tabId);
  if (moved || data.url !== before) return data;
  return { ...data, note: "The page did not change: there is most likely nothing to go " + direction + " to in this tab's history." };
}

const methods = {
  async list_tabs() {
    const tabs = await browser.tabs.query({});
    return claudeTabs.listTabs(tabs);
  },
  async new_tab({ url }) {
    const t = await claudeTabs.createTab(url ? { url } : {});
    return { tabId: t.id };
  },
  async close_tab({ tabId }) {
    if (tabId === undefined) throw new Error("close_tab needs a tabId.");
    await getTab(tabId);
    await browser.tabs.remove(tabId);
    return {};
  },
  async activate_tab({ tabId }) {
    if (tabId === undefined) throw new Error("activate_tab needs a tabId.");
    const t = await getTab(tabId);
    await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(t.windowId, { focused: true });
    return {};
  },
  async navigate(params) {
    if (!params.url) throw new Error("navigate needs a url.");
    const tabId = await resolveTabId(params);
    await getTab(tabId);
    const loaded = waitComplete(tabId);
    await browser.tabs.update(tabId, { url: params.url });
    await loaded;
    return urlTitle(tabId);
  },
  go_back: (p) => travel(p, "goBack", "back"),
  go_forward: (p) => travel(p, "goForward", "forward"),
  async reload(params) {
    const tabId = await resolveTabId(params);
    const loaded = waitComplete(tabId);
    await browser.tabs.reload(tabId);
    await loaded;
    return urlTitle(tabId);
  },
  get_text: (p) => page(p, "get_text"),
  snapshot: (p) => page(p, "snapshot"),
  click: (p) => page(p, "click"),
  type: (p) => page(p, "type", ["features/keys.content.js"]),
  press_key: (p) => page(p, "press_key", ["features/keys.content.js"]),
  async scroll(p) {
    const tab = await getTab(await resolveTabId(p));
    // Lets a tab that isn't in front draw at normal speed for a moment: see nextFrame() in content.js.
    if (!tab.active) await browser.tabs.warmup(tab.id).catch(() => {});
    return page({ ...p, tabId: tab.id }, "scroll");
  },
  select_option: (p) => page(p, "select_option"),
  // Asked again from here: that outlives a page change, and these timers aren't slowed
  // down in a background tab.
  async wait_for(p) {
    const end = Date.now() + (p.timeoutMs || 10000);
    for (;;) {
      let lost = null;
      try {
        if ((await page(p, "wait_for")).found) return { found: true };
      } catch (e) {
        if (!e.pageGone) throw e;
        lost = e;
      }
      if (Date.now() >= end) {
        if (lost) throw lost;
        return { found: false };
      }
      await pause(200);
    }
  },
  eval_js: (p) => page(p, "eval_js"),
  async pointer_target(params) {
    const tabId = await resolveTabId(params);
    const t = await getTab(tabId);
    await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(t.windowId, { focused: true });
    await new Promise((r) => setTimeout(r, 100));
    const data = await page(Object.assign({}, params, { tabId }), "pointer_target");
    return Object.assign(data, { windowId: t.windowId, tabId });
  },
  pointer_watch: (p) => page(p, "pointer_watch"),
  pointer_last: (p) => page(p, "pointer_last"),
  key_watch: (p) => page(p, "key_watch"),
  key_count: (p) => page(p, "key_count"),
  async focus_state(params) {
    const tabId = await resolveTabId(params);
    const t = await getTab(tabId);
    const win = await browser.windows.get(t.windowId);
    let doc;
    try {
      doc = await page(Object.assign({}, params, { tabId }), "focus_state");
    } catch (e) {
      // Privileged pages (about:newtab etc.) can't be scripted; typing into browser UI must still work.
      doc = { docHasFocus: false, activeIsEditable: false };
    }
    return Object.assign({ appFocused, windowFocused: win.focused }, doc);
  },
  async real_input_allowed() {
    const s = await browser.storage.local.get("realInput");
    return { allowed: s.realInput !== false };
  },
};

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.claudeHeard) heard.add(msg.claudeHeard);
  if (msg && msg.type === "popup_status") return Promise.resolve({ connected: connected(), port });
  if (msg && msg.type === "popup_reconnect") {
    return browser.storage.local.set({ port: msg.port }).then(() => { reconnectNow(msg.port); return {}; });
  }
  return undefined;
});

browser.storage.local.get("port").then((s) => {
  if (s && Number.isInteger(s.port)) port = s.port;
  connect();
}, () => connect());
