// Per-site permissions (background). Background scripts share one global scope: wrap code in an IIFE.
//
// Default deny: every method is checked against the site of the tab it will act on, unless
// it is in UNGATED. Only extension pages can grant anything; no method can.
(() => {
  "use strict";
  const WAIT_MS = 22000; // the server gives up on a call after 30s
  const ONCE_MS = 60 * 60 * 1000;
  const DENY_MS = 10 * 60 * 1000;

  // Need no site: they return no page content and cannot act inside a page.
  const UNGATED = new Set(["list_tabs", "close_tab", "activate_tab", "real_input_allowed",
    "gif_target", "site_permissions"]);
  // Read nothing: on a website they ask like anything else, but they also work on blank
  // and internal pages (leaving one through history, resizing its window).
  const NO_CONTENT = new Set(["go_back", "go_forward", "reload", "resize_window"]);
  // Called by the GIF recorder on its own, around other tools: they never open the question.
  const NEVER_ASK = new Set(["gif_locate", "gif_frame"]);
  // Parts of real (or trusted) input: refused outright while a question is open.
  const INPUT = new Set(["focus_state", "real_input_allowed", "pointer_target", "pointer_watch",
    "pointer_last", "key_watch", "key_count", "bidi_mark", "hover", "drag"]);
  // Their results carry no page content worth discarding if the tab has moved on meanwhile
  // (and failing them after they acted would mislead). Every other result is re-checked.
  const ACTIONS = new Set(["click", "type", "press_key", "scroll", "select_option", "form_input", "form_fill",
    "upload_file", "dialog_answer", "focus_state", "pointer_target", "pointer_watch", "pointer_last",
    "key_watch", "key_count", "hover", "drag", "resize_window", "group_tabs"]);
  const NAVIGATES = new Set(["navigate", "go_back", "go_forward", "reload"]);
  const BLANK_PAGES = new Set(["blank", "newtab", "home", "privatebrowsing"]);
  const BOOLEAN_SETTINGS = ["askBeforeNewSites", "claudeTabGroup", "onlyClaudeGroup", "realInput"];

  const STOPPED = "The user pressed \"Stop Claude now\" in the extension popup. Stop, and ask them before doing anything else in Firefox.";

  // ---- pure helpers ----

  // www.example.com belongs to whoever owns example.com. Asking twice for one site
  // would only teach people to click yes without reading.
  const siteOf = (host) => (/^www\.[^.]+\.[^.]/.test(host) ? host.slice(4) : host);

  // Sites are identified by URL.host without a leading "www.": otherwise exact, scheme
  // independent, non-default port included, international names in their ASCII
  // (punycode) form, user@ ignored. exactHost is the host as it is.
  function classify(url) {
    let u;
    try { u = new URL(url); } catch (e) { return { kind: "invalid" }; }
    if (u.protocol === "http:" || u.protocol === "https:") return { kind: "site", host: siteOf(u.host), exactHost: u.host, href: u.href, origin: u.origin };
    if (u.protocol === "about:") return { kind: BLANK_PAGES.has(u.pathname) ? "blank" : "privileged", href: u.href };
    if (["moz-extension:", "resource:", "chrome:"].includes(u.protocol)) return { kind: "privileged" };
    return { kind: "refused", scheme: u.protocol };
  }

  const refusedText = (what) => "Claude can't use " + what + ". Only normal web pages (http or https) can be used; go to one with firefox_navigate.";
  const waitingText = (host) => "Waiting for the user to allow " + host + " in the Firefox window that just opened. Ask them, then try again.";
  const busyText = (host) => "Waiting for the user to answer the permission question for " + host + " in Firefox. Nothing else runs until they do. Ask them, then try again.";
  const deniedText = (host) => "The user didn't allow " + host + ". Don't retry for 10 minutes; do something else, or ask them.";

  // ---- state ----
  // Allow once: { tabId (null = the next new tab; the params of a new_tab call = the tab that
  // call is opening), host, until, arrived, from (the address the tab showed when the user
  // answered, if Claude is about to take it elsewhere) }
  const grants = [];
  const denied = new Map(); // host -> until
  let pending = null; // the one open question
  let stopped = null; // null until read from storage
  let wantsConnection = false;

  async function settings() {
    const s = await browser.storage.local.get([...BOOLEAN_SETTINGS, "allowedSites"]);
    const bool = (key, fallback) => (typeof s[key] === "boolean" ? s[key] : fallback);
    return {
      asking: bool("askBeforeNewSites", CONFIG.askBeforeNewSites !== false),
      claudeTabGroup: bool("claudeTabGroup", CONFIG.claudeTabGroup !== false),
      onlyClaudeGroup: bool("onlyClaudeGroup", CONFIG.onlyClaudeGroup === true),
      realInput: bool("realInput", true),
      allowed: Array.isArray(s.allowedSites) ? s.allowedSites.filter((h) => typeof h === "string") : [],
    };
  }

  // One read-modify-write of the site list at a time.
  let writing = Promise.resolve();
  function editAllowed(edit) {
    writing = writing.catch(() => {}).then(async () => {
      const { allowed } = await settings();
      await browser.storage.local.set({ allowedSites: edit(allowed) });
    });
    return writing;
  }

  function prune() {
    const now = Date.now();
    for (let i = grants.length - 1; i >= 0; i--) if (grants[i].until <= now) grants.splice(i, 1);
    for (const [host, until] of denied) if (until <= now) denied.delete(host);
  }

  function dropGrants(test) {
    for (let i = grants.length - 1; i >= 0; i--) if (test(grants[i])) grants.splice(i, 1);
  }

  // Is the grant over, now that its tab shows url? Notes arrival. Until then the tab may
  // still be blank, or on the page it is leaving (which may change its own address).
  function over(g, url, loaded) {
    const at = classify(url);
    if (at.host === g.host) { g.arrived = true; return false; }
    if (g.arrived) return true;
    if (at.kind === "blank") return false;
    if (g.from === null) return true;
    const page = (u) => u.split("#")[0];
    return loaded ? page(url) !== page(g.from) : at.host !== classify(g.from).host;
  }

  // tabId null = a tab that does not exist yet (new_tab).
  function isAllowed(s, host, tabId) {
    prune();
    return s.allowed.includes(host) || grants.some((g) => g.tabId === tabId && g.host === host);
  }

  // ---- the question ----

  function openQuestion({ host, tabId, leaving = false }, originTabId) {
    let resolve;
    const p = {
      id: crypto.randomUUID(), host, tabId, leaving, originTabId, windowId: null, deciding: false,
      promise: new Promise((r) => { resolve = r; }),
    };
    p.resolve = resolve;
    pending = p; // before any await: from here on everything else is refused
    p.opened = browser.windows.create({
      type: "popup", url: browser.runtime.getURL("approve.html") + "?id=" + p.id, width: 460, height: 400,
    }).then((w) => { p.windowId = w.id; }, (e) => {
      if (pending === p) pending = null;
      p.resolve({ error: "Could not open the permission question: " + e.message });
    });
    return p;
  }

  async function decide(decision) {
    const p = pending;
    if (!p || p.deciding) return;
    p.deciding = true;
    try {
      if (decision === "always") {
        denied.delete(p.host);
        await editAllowed((list) => (list.includes(p.host) ? list : [...list, p.host]));
      } else if (decision === "once") {
        denied.delete(p.host);
        let arrived = false;
        let from = null;
        if (p.tabId !== null) {
          try {
            const { url } = await getTab(p.tabId);
            arrived = classify(url).host === p.host;
            if (p.leaving) from = url;
          } catch (e) { /* tab closed */ }
        }
        // A tab asked about where it was, and no longer there, has already left.
        if (p.tabId === null || p.leaving || arrived) {
          grants.push({ tabId: p.tabId, host: p.host, until: Date.now() + ONCE_MS, arrived, from });
        }
      } else if (decision === "deny") {
        denied.set(p.host, Date.now() + DENY_MS);
      }
      await p.opened;
      if (p.windowId !== null) await browser.windows.remove(p.windowId).catch(() => {});
    } finally {
      if (pending === p) pending = null;
      p.resolve({ decision });
    }
  }

  async function ask(need, deadline) {
    prune();
    if (denied.has(need.host)) throw new Error(deniedText(need.host));
    if (pending && pending.host !== need.host) throw new Error(busyText(pending.host));
    if (!pending) {
      let origin = need.tabId;
      if (origin === null) origin = await resolveTabId({}).catch(() => null);
      // Someone else may have asked while we looked up the tab.
      if (pending && pending.host !== need.host) throw new Error(busyText(pending.host));
      if (!pending) openQuestion(need, origin);
    }
    let timer;
    const answer = await Promise.race([
      pending.promise,
      new Promise((r) => { timer = setTimeout(r, Math.max(0, deadline - Date.now()), null); }),
    ]);
    clearTimeout(timer);
    if (!answer) throw new Error(waitingText(need.host));
    if (answer.error) throw new Error(answer.error);
    if (answer.decision === "deny") throw new Error(deniedText(need.host));
    if (answer.decision === "cancel") throw new Error(stopped ? STOPPED : "The permission question was cancelled. Try again.");
  }

  // ---- the check ----

  // Returns null when the call may run now, or { host, tabId } when the user must be
  // asked. Throws to refuse. Pins params.tabId so the method acts on the checked tab.
  async function check(method, params) {
    const s = await settings();
    const clear = () => { if (pending) throw new Error(busyText(pending.host)); return null; };
    if (pending && (UNGATED.has(method) || INPUT.has(method) || NEVER_ASK.has(method))) clear();
    if (UNGATED.has(method)) return null;

    // host null: nothing to ask about.
    const need = (host, tabId) => (host === null || !s.asking || isAllowed(s, host, tabId) ? clear() : { host, tabId });
    const pin = async () => {
      if (params.tabId === undefined || params.tabId === null) {
        // While the question is open, "the active tab" would be the question itself.
        params.tabId = pending && pending.originTabId !== null ? pending.originTabId : await resolveTabId(params);
      }
      return params.tabId;
    };

    if (method === "new_tab" || method === "navigate") {
      if (method === "navigate") await pin();
      if (!params.url) return clear(); // blank new tab; navigate reports the missing url itself
      const dest = classify(params.url);
      if (dest.kind === "invalid") throw new Error("Not a full web address: " + params.url + ". Include http:// or https://.");
      if (dest.kind === "privileged" || dest.kind === "refused") throw new Error(refusedText(String(params.url).slice(0, 100)));
      params.url = dest.href; // Firefox must load exactly what was checked
      if (dest.kind === "blank") return clear();
      const question = need(dest.host, method === "navigate" ? params.tabId : null);
      if (!question && method === "new_tab") {
        // One answer, one tab: taken before another call can count on it too.
        const grant = grants.find((g) => g.tabId === null && g.host === dest.host);
        if (grant) grant.tabId = params;
      }
      return question && { ...question, leaving: method === "navigate" };
    }

    if (method === "focus_state") return checkKeyboard(s, await pin(), need, params);
    if (method === "group_tabs") return checkGroup(params, need);

    const tabId = await pin();
    let tab = await getTab(tabId);
    let at = classify(tab.url);
    if (s.asking && at.kind === "blank" && tab.status === "loading" && !NO_CONTENT.has(method)) {
      await waitComplete(tabId, 10000); // a new tab is about:blank until its page commits
      tab = await getTab(tabId);
      at = classify(tab.url);
    }
    if (at.kind === "site") {
      // content.js refuses if the tab has moved to another host by the time it runs.
      if (s.asking) params.claudeHost = at.exactHost;
      return need(at.host, tabId);
    }
    if (NO_CONTENT.has(method) || !s.asking) return clear();
    if (at.kind === "blank") throw new Error("This is a blank page, so there is nothing to read or use. Go to a web page with firefox_navigate.");
    throw new Error(refusedText("this page (" + String(tab.url).slice(0, 100) + ")"));
  }

  // Every named tab's site. With none named (all of Claude's own tabs), the current one.
  async function checkGroup(params, need) {
    const named = Array.isArray(params.tabIds) && params.tabIds.length ? params.tabIds : [await resolveTabId(params)];
    let result = null;
    for (const id of named) {
      let tab;
      try { tab = await getTab(id); } catch (e) { continue; } // group_tabs reports closed tabs
      const at = classify(tab.url);
      if (at.kind === "site") result = result || need(at.host, id);
    }
    return result || need(null, null);
  }

  // Real keystrokes go to whatever is in front, not to the tab that was named, so both
  // are checked. Privileged pages are refused even when asking is off.
  async function checkKeyboard(s, tabId, need, params) {
    const [front] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!front) throw new Error("No active tab found. Open a tab first.");
    let result = null;
    for (const id of new Set([front.id, tabId])) {
      const at = classify((await getTab(id)).url);
      if (at.kind === "blank") continue;
      if (at.kind !== "site") {
        throw new Error("The keyboard can't be used while a Firefox settings, add-ons or other internal page is open. Switch to a web page with firefox_activate_tab.");
      }
      if (s.asking && id === tabId) params.claudeHost = at.exactHost;
      result = result || need(at.host, id);
    }
    return result;
  }

  async function gate(method, params) {
    delete params.claudeHost;
    await loaded;
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (stopped) throw new Error(STOPPED);
      delete params.claudeHost;
      const need = await check(method, params).catch((e) => {
        throw pending ? new Error(busyText(pending.host)) : e; // say why, not "blank page"
      });
      if (!need) break;
      if (NEVER_ASK.has(method) && !pending) {
        throw new Error(need.host + " isn't allowed yet. Use it with another tool, such as firefox_get_text, to ask the user.");
      }
      await ask(need, deadline);
      // Time has passed: run the hooks registered before this one again (tab group),
      // then loop to check the tab's site again.
      for (const hook of beforeHooks) {
        if (hook === gate) break;
        await hook(method, params);
      }
    }
    // Last, with no await after it.
    if (stopped) throw new Error(STOPPED);
    if (pending) throw new Error(busyText(pending.host));
  }

  // ---- after the method ----

  async function afterwards(method, params, data) {
    if (method === "new_tab") {
      const grant = grants.find((g) => g.tabId === params);
      if (grant && data) {
        grant.tabId = data.tabId;
        // The page may have committed, even moved on, before the grant knew its tab.
        try {
          const { url, status } = await browser.tabs.get(data.tabId);
          if (over(grant, url, status === "complete")) dropGrants((g) => g === grant);
        } catch (e) { dropGrants((g) => g === grant); }
      }
      return data;
    }
    if (UNGATED.has(method) || ACTIONS.has(method)) return data;
    let tab;
    try { tab = await browser.tabs.get(params.tabId); } catch (e) { return data; }
    // A grant for a destination that redirected elsewhere must not linger. A tab still
    // loading may be on its way there: tabs.onUpdated sees where it ends up.
    if (method === "navigate" && tab.status === "complete") dropGrants((g) => g.tabId === params.tabId && !g.arrived);
    const s = await settings();
    if (!s.asking) return data;
    const at = classify(tab.url);
    const fine = at.kind === "blank" || (at.kind === "site" && isAllowed(s, at.host, params.tabId));
    if (NAVIGATES.has(method)) {
      if (fine) return data;
      return {
        url: at.kind === "site" ? at.origin + "/" : "",
        title: "",
        note: "The tab is now on " + (at.host || "a page Claude can't use") + ", which the user hasn't allowed. They will be asked when you next use it.",
      };
    }
    if (!fine) throw new Error("The tab moved to " + (at.host || "another page") + " while this was running, so the result was thrown away. Try again.");
    return data;
  }

  // Wrap once every background script has registered its methods.
  window.addEventListener("DOMContentLoaded", () => {
    for (const name of Object.keys(methods)) {
      const fn = methods[name];
      methods[name] = async (params) => {
        try {
          return await afterwards(name, params, await fn(params));
        } finally {
          dropGrants((g) => g.tabId === params); // a new tab that never came
        }
      };
    }
    // background.js refuses every call before this. The hook is missing if this script
    // failed half-way.
    siteGateReady = beforeHooks.includes(gate);
  });

  // ---- leaving a site ends "allow once" ----
  browser.tabs.onUpdated.addListener((tabId, info, tab) => {
    const left = (url, loaded) => dropGrants((g) => g.tabId === tabId && over(g, url, loaded));
    if (info.url) left(info.url, false);
    if (info.status === "complete") left(tab.url, true);
  });
  browser.tabs.onRemoved.addListener((tabId) => dropGrants((g) => g.tabId === tabId));
  browser.windows.onRemoved.addListener((windowId) => {
    if (pending && pending.windowId === windowId) decide("deny");
  });

  // ---- stop ----
  // background.js reconnects by itself; holding back connect() is what keeps us offline.
  const realConnect = connect;
  connect = function () {
    wantsConnection = true;
    if (stopped === false) realConnect();
  };

  const loaded = browser.storage.local.get("stopped").then((s) => s.stopped === true, () => false).then((value) => {
    stopped = value;
    if (stopped) reconnectNow(); // drops a connection made before this was read
    else if (wantsConnection) realConnect();
  });

  async function setStopped(value) {
    await loaded;
    stopped = value;
    if (value) {
      grants.length = 0;
      await decide("cancel");
    }
    await browser.storage.local.set({ stopped: value });
    reconnectNow(); // closes the socket; connect() above reopens it only when not stopped
  }

  // ---- messages from our own pages ----
  function fromPage(sender, name) {
    return !!sender && sender.id === browser.runtime.id && typeof sender.url === "string"
      && sender.url.split(/[?#]/)[0] === browser.runtime.getURL(name);
  }

  const refuse = () => Promise.reject(new Error("Not allowed."));

  async function fromQuestion(msg, sender) {
    const p = pending;
    if (!p || msg.id !== p.id) return { gone: true };
    await p.opened;
    if (!sender.tab || sender.tab.windowId !== p.windowId) return refuse();
    if (msg.type === "perm_question") return { host: p.host };
    if (!["once", "always", "deny"].includes(msg.decision)) return refuse();
    await decide(msg.decision);
    return {};
  }

  async function fromPopup(msg) {
    await loaded;
    if (msg.type === "perm_set") {
      if (!BOOLEAN_SETTINGS.includes(msg.key) || typeof msg.value !== "boolean") return refuse();
      await browser.storage.local.set({ [msg.key]: msg.value });
      if (msg.key === "askBeforeNewSites" && !msg.value) await decide("cancel");
    } else if (msg.type === "perm_remove") {
      await editAllowed((list) => list.filter((h) => h !== msg.host));
      dropGrants((g) => g.host === msg.host);
    } else if (msg.type === "perm_stop") {
      await setStopped(msg.value === true);
    } else if (msg.type !== "perm_state") {
      return refuse();
    }
    return Object.assign(await settings(), { stopped });
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("perm_")) return undefined;
    if (msg.type === "perm_question" || msg.type === "perm_answer") {
      return fromPage(sender, "approve.html") ? fromQuestion(msg, sender) : refuse();
    }
    return fromPage(sender, "popup.html") ? fromPopup(msg) : refuse();
  });

  addBeforeHook(gate);

  // For feature scripts that send page text without being asked for it.
  globalThis.claudeSites = {
    async readable(url, tabId) {
      const s = await settings();
      const at = classify(url);
      return !s.asking || (at.kind === "site" && isAllowed(s, at.host, tabId));
    },
  };

  registerMethods({
    async site_permissions() {
      const s = await settings();
      const tab = await getTab(await resolveTabId({}));
      const at = classify(tab.url);
      let status = "not_a_website";
      if (at.kind === "site") {
        prune();
        if (s.allowed.includes(at.host)) status = "always_allowed";
        else if (grants.some((g) => g.tabId === tab.id && g.host === at.host)) status = "allowed_once";
        else status = denied.has(at.host) ? "refused_by_user" : "not_allowed_yet";
      }
      return { askingBeforeNewSites: s.asking, tabId: tab.id, site: at.host || null, status };
    },
  });
})();
