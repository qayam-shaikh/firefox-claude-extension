"use strict";
// Records request metadata per tab for firefox_network_requests.
// Listeners are non-blocking: they never modify, delay or cancel traffic.
// Never records headers, cookies or bodies. Memory only.
(() => {
  const MAX_PER_TAB = 500;
  const MAX_URL = 2000;
  // tabId -> { list, inFlight: Map(requestId -> entry), nav }. nav is the latest top-level request
  // until we know whether its page replaced the old one (a download or 204 doesn't).
  const tabs = new Map();

  const TYPES = {
    main_frame: "document", sub_frame: "document", script: "script", xmlhttprequest: "xhr",
    image: "image", imageset: "image", stylesheet: "stylesheet", font: "font", media: "media",
    websocket: "websocket",
  };

  const cut = (s) => (s.length > MAX_URL ? s.slice(0, MAX_URL) : s);
  const isPrivate = (d) => d.incognito === true || d.cookieStoreId === "firefox-private";
  const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return ""; } };
  const noHash = (url) => String(url).split("#")[0];
  // The host of the top-level page that made the request.
  const pageHost = (d) => hostOf(d.type === "main_frame" ? d.url
    : d.frameId === 0 ? d.documentUrl : d.frameAncestors?.at(-1)?.url);

  function forget(buf, entries) {
    for (const e of entries) if (buf.inFlight.get(e.requestId) === e) buf.inFlight.delete(e.requestId);
  }

  function capped(buf, list) {
    if (list.length > MAX_PER_TAB) forget(buf, list.splice(0, list.length - MAX_PER_TAB));
    return list;
  }

  // The navigation did not replace the page if the tab still shows what it showed when the request
  // started. A URL equal to the requested one is a reload, which does replace it.
  const stayed = (nav, shown) => shown === nav.from && noHash(shown) !== noHash(nav.url);

  // The list of the page shown. Once the navigation is over, its outcome is final.
  async function settle(buf, shown) {
    const nav = buf.nav;
    if (!nav) return buf.list;
    await nav.asked;
    if (buf.nav !== nav) return buf.list;
    const kept = stayed(nav, shown);
    const list = kept ? nav.before.concat(buf.list) : buf.list;
    if (!nav.done) return list.slice(-MAX_PER_TAB);
    buf.nav = null;
    if (kept) buf.list = capped(buf, list);
    else forget(buf, nav.before);
    return buf.list;
  }

  // Start a fresh list, keeping the old one for one step.
  function navigate(tabId, buf, d) {
    const prev = buf.nav;
    const nav = buf.nav = { id: d.requestId, url: d.url, from: undefined, before: buf.list, done: false };
    buf.list = [];
    nav.asked = browser.tabs.get(tabId).then((tab) => {
      nav.from = tab.url;
      if (!prev) return;
      // The previous navigation may not have replaced the page either.
      if (stayed(prev, tab.url)) {
        nav.before.unshift(...prev.before);
        capped(buf, nav.before);
      } else forget(buf, prev.before);
    }, () => {});
  }

  // One entry per redirect hop: onBeforeRedirect closes a hop, then Firefox
  // fires onBeforeRequest again with the same requestId for the next one.
  function onBeforeRequest(d) {
    if (d.tabId < 0 || isPrivate(d)) return;
    let buf = tabs.get(d.tabId);
    if (!buf) tabs.set(d.tabId, buf = { list: [], inFlight: new Map(), nav: null });
    const host = pageHost(d);
    if (d.type === "main_frame") {
      // A new top-level navigation starts a fresh list (redirect hops keep it).
      if (buf.nav?.id !== d.requestId) navigate(d.tabId, buf, d);
      else {
        buf.nav.url = d.url;
        // Earlier hops led to this page, also from another host.
        for (const e of buf.list) if (e.requestId === d.requestId) e.host = host;
      }
    } else if (buf.nav?.done) {
      const { nav } = buf;
      // The answer says nothing about a navigation that started after the question.
      browser.tabs.get(d.tabId).then((tab) => buf.nav === nav && settle(buf, tab.url)).catch(() => {});
    }
    const entry = {
      host, requestId: d.requestId, url: cut(d.url), method: d.method, type: TYPES[d.type] || "other",
      status: null, statusText: undefined, start: d.timeStamp, ms: null, size: undefined,
      fromCache: false, error: undefined,
    };
    buf.list.push(entry);
    buf.inFlight.set(d.requestId, entry);
    capped(buf, buf.list);
  }

  // Close an in-flight entry. Events for requests that are no longer in the
  // list (cleared, evicted, from the previous page) are ignored.
  function finish(d) {
    const buf = tabs.get(d.tabId);
    const entry = buf && buf.inFlight.get(d.requestId);
    if (!entry) return;
    buf.inFlight.delete(d.requestId);
    entry.ms = Math.max(0, Math.round(d.timeStamp - entry.start));
    entry.fromCache = d.fromCache === true;
    if (d.statusCode) {
      entry.status = d.statusCode;
      const text = /^\S+\s+\d+\s+(.+)$/.exec(d.statusLine || "");
      if (text) entry.statusText = text[1].trim().slice(0, 100);
    }
    if (d.responseSize > 0) entry.size = d.responseSize;
    if (d.error) entry.error = String(d.error).slice(0, 200);
  }

  // A request is over (a redirect hop only closes its entry).
  function end(d) {
    const nav = tabs.get(d.tabId)?.nav;
    if (nav && nav.id === d.requestId) nav.done = true;
    finish(d);
  }

  const filter = { urls: ["<all_urls>"] };
  browser.webRequest.onBeforeRequest.addListener(onBeforeRequest, filter);
  browser.webRequest.onBeforeRedirect.addListener(finish, filter);
  browser.webRequest.onCompleted.addListener(end, filter);
  browser.webRequest.onErrorOccurred.addListener(end, filter);
  browser.tabs.onRemoved.addListener((tabId) => { tabs.delete(tabId); });

  const failed = (e) => e.error !== undefined || e.status >= 400;

  function publicEntry(e) {
    const out = { url: e.url, method: e.method, type: e.type, status: e.status };
    if (e.statusText !== undefined) out.statusText = e.statusText;
    out.ms = e.ms;
    if (e.size !== undefined) out.size = e.size;
    out.fromCache = e.fromCache;
    if (e.error !== undefined) out.error = e.error;
    out.time = new Date(e.start).toISOString();
    return out;
  }

  registerMethods({
    async network_requests(params) {
      const tabId = await resolveTabId(params);
      const tab = await getTab(tabId);
      if (tab.incognito) throw new Error("Network requests are not recorded in private windows. Use a normal tab.");
      const { urlPattern, type, failedOnly = false, limit = 100, clear = false } = params;
      const buf = tabs.get(tabId);
      const all = buf ? await settle(buf, tab.url) : [];
      // Back/forward can show another site without a request: never report one site's requests
      // as another's.
      const host = hostOf(tab.url);
      const own = all.filter((e) => e.host === host);
      if (!own.length && all.length) {
        return { url: cut(tab.url || ""), total: 0, requests: [], note: "Nothing recorded for this page yet. Reload it to record its requests." };
      }
      const matches = own.filter((e) =>
        (!urlPattern || e.url.includes(urlPattern)) &&
        (!type || e.type === type) &&
        (!failedOnly || failed(e)));
      const result = {
        url: cut(tab.url || ""),
        total: matches.length,
        requests: matches.slice(Math.max(0, matches.length - limit)).map(publicEntry),
      };
      // Keep nav so a redirect of a navigation in progress does not look new.
      if (clear && buf) {
        buf.list = [];
        if (buf.nav) buf.nav.before = [];
        buf.inFlight.clear();
      }
      return result;
    },
  });
})();
