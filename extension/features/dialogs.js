"use strict";
// Keeps alert/confirm/prompt from blocking a tab while Claude is using it.
(function () {
  const ACTIVE_MS = 5000;
  const LOAD_MS = 35000; // longest a navigation is waited for, plus margin
  const MAX_RECORDS = 100;
  // Methods that only look, or don't concern a page. They must not change how its
  // dialogs behave: the user may be working in that tab.
  const SKIP = new Set(["list_tabs", "new_tab", "close_tab", "activate_tab", "group_tabs", "resize_window",
    "real_input_allowed", "site_permissions", "console_logs", "network_requests", "dialogs", "dialog_answer",
    "get_text", "snapshot", "capture_info", "screenshot", "gif_target", "gif_locate", "gif_frame"]);
  const NAVIGATION = new Set(["navigate", "go_back", "go_forward", "reload"]);
  const activeUntil = new Map();
  const records = new Map();

  const remaining = (tabId) => Math.max(0, (activeUntil.get(tabId) || 0) - Date.now());

  const loadedAt = new Map(); // tabId -> when it last finished loading
  const onLoaded = new Map(); // tabId -> cleanups waiting for that

  browser.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status !== "complete") return;
    loadedAt.set(tabId, Date.now());
    for (const fn of onLoaded.get(tabId) || []) fn();
    onLoaded.delete(tabId);
  });

  // Inline scripts run before a new page can ask us whether Claude is using the tab.
  // So for a URL Claude is loading, register a tiny script that marks the new document
  // at document_start. Lasts until the tab has loaded; only that exact URL matches.
  async function markLoadOf(url, tabId) {
    const started = Date.now();
    let script;
    try {
      const target = new URL(url);
      target.hash = "";
      script = await browser.contentScripts.register({
        matches: ["<all_urls>"],
        includeGlobs: [target.href, target.href + "#*"],
        js: [{ code: "window.__claudeLoadUntil = Date.now() + " + ACTIVE_MS + ";" }],
        runAt: "document_start",
      });
    } catch (e) {
      return; // not a web page URL
    }
    let gone = false;
    const done = () => {
      if (gone) return;
      gone = true;
      clearTimeout(timer);
      script.unregister().catch(() => {});
    };
    const timer = setTimeout(done, tabId === undefined ? ACTIVE_MS : LOAD_MS);
    if (tabId === undefined) return;
    // A fast page can finish loading while we are still registering.
    if (loadedAt.get(tabId) > started) done();
    else onLoaded.set(tabId, (onLoaded.get(tabId) || []).concat(done));
  }

  // Page loads Claude causes indirectly: clicks, submits, redirects, history.
  browser.webRequest.onBeforeRequest.addListener((d) => {
    if (remaining(d.tabId) > 0) markLoadOf(d.url, d.tabId);
  }, { urls: ["<all_urls>"], types: ["main_frame"] });

  // Never let a stuck page (e.g. a dialog already open) hold up the tool call.
  function tellFrames(tabId) {
    const sent = browser.tabs.sendMessage(tabId, { claudeHooks: "active", ms: remaining(tabId) }).catch(() => {});
    return Promise.race([sent, new Promise((r) => setTimeout(r, 500))]);
  }

  // A navigation counts as Claude activity until the page has loaded.
  function watchLoad(tabId) {
    let loading = false;
    const done = () => {
      browser.tabs.onUpdated.removeListener(listener);
      clearTimeout(noLoad);
      clearTimeout(giveUp);
      activeUntil.set(tabId, Date.now() + ACTIVE_MS);
      tellFrames(tabId);
    };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") loading = true;
      else if (info.status === "complete" && loading) done();
    };
    browser.tabs.onUpdated.addListener(listener);
    const noLoad = setTimeout(() => { if (!loading) done(); }, 1500); // #hash and the like
    const giveUp = setTimeout(done, LOAD_MS - ACTIVE_MS);
  }

  addBeforeHook(async (method, params) => {
    if (method === "new_tab" && params.url) await markLoadOf(params.url);
    if (SKIP.has(method)) return;
    let tabId;
    try { tabId = await resolveTabId(params || {}); } catch (e) { return; }
    let ms = ACTIVE_MS;
    if (NAVIGATION.has(method)) {
      ms = LOAD_MS;
      watchLoad(tabId);
      if (method === "navigate" && params.url) await markLoadOf(params.url, tabId);
      if (method === "reload") await markLoadOf((await getTab(tabId).catch(() => ({}))).url, tabId);
    }
    else if (method === "wait_for") ms += params.timeoutMs || 10000;
    activeUntil.set(tabId, Math.max(activeUntil.get(tabId) || 0, Date.now() + ms));
    await tellFrames(tabId);
  });

  // The server puts this in the result of the tool that is running, so that a click
  // cancelled by "Delete this?" is not mistaken for a success.
  async function report(record, tab) {
    const readable = await claudeSites.readable(tab.url, tab.id);
    sendEvent("dialog", {
      tabId: tab.id, type: record.type, answer: record.answer,
      message: readable ? record.message : "(hidden: the user hasn't allowed this site yet)",
    });
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || !sender.tab) return undefined;
    if (msg.claudeHooks === "hello") return Promise.resolve({ activeMs: remaining(sender.tab.id) });
    if (msg.claudeHooks === "dialog") {
      const list = records.get(sender.tab.id) || [];
      list.push(msg.record);
      if (list.length > MAX_RECORDS) list.shift();
      records.set(sender.tab.id, list);
      report(msg.record, sender.tab).catch(() => {});
    }
    return undefined;
  });

  browser.tabs.onRemoved.addListener((tabId) => { activeUntil.delete(tabId); records.delete(tabId); loadedAt.delete(tabId); onLoaded.delete(tabId); });

  registerMethods({
    async dialogs(params) {
      const tabId = await resolveTabId(params);
      const tab = await getTab(tabId);
      const list = records.get(tabId) || [];
      return { url: tab.url, dialogs: list.map((r) => Object.assign({}, r, { time: new Date(r.time).toISOString() })) };
    },
    async dialog_answer(params) {
      if (typeof params.accept !== "boolean") throw new Error("dialog_answer needs accept: true or false.");
      const tabId = await resolveTabId(params);
      await getTab(tabId);
      let ok = false;
      try {
        ok = await browser.tabs.sendMessage(tabId, { claudeHooks: "answer", accept: params.accept, text: params.text }, { frameId: 0 });
      } catch (e) { /* reported below */ }
      if (ok !== true) throw new Error("Cannot set a dialog answer on this page. Reload it (firefox_reload) and try again.");
      return { armed: true, expiresInSeconds: 30 };
    },
  });
})();
