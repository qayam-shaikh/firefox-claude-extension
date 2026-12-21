"use strict";
// Records request metadata per tab for firefox_network_requests.
// Listeners are non-blocking: they never modify, delay or cancel traffic.
// Never records headers, cookies or bodies. Memory only.
(() => {
  const MAX_PER_TAB = 500;
  const MAX_URL = 2000;
  const tabs = new Map(); // tabId -> { list, inFlight: Map(requestId -> entry), navId }

  const TYPES = {
    main_frame: "document", sub_frame: "document", script: "script", xmlhttprequest: "xhr",
    image: "image", imageset: "image", stylesheet: "stylesheet", font: "font", media: "media",
    websocket: "websocket",
  };

  const cut = (s) => (s.length > MAX_URL ? s.slice(0, MAX_URL) : s);
  const isPrivate = (d) => d.incognito === true || d.cookieStoreId === "firefox-private";
  const newBuffer = () => ({ list: [], inFlight: new Map(), navId: null, host: null });
  const hostOf = (url) => { try { return new URL(url).host; } catch (e) { return ""; } };

  // One entry per redirect hop: onBeforeRedirect closes a hop, then Firefox
  // fires onBeforeRequest again with the same requestId for the next one.
  function onBeforeRequest(d) {
    if (d.tabId < 0 || isPrivate(d)) return;
    let buf = tabs.get(d.tabId);
    // A new top-level navigation starts a fresh list (redirect hops keep it).
    if (!buf || (d.type === "main_frame" && buf.navId !== d.requestId)) {
      buf = newBuffer();
      tabs.set(d.tabId, buf);
    }
    if (d.type === "main_frame") { buf.navId = d.requestId; buf.host = hostOf(d.url); }
    const entry = {
      requestId: d.requestId, url: cut(d.url), method: d.method, type: TYPES[d.type] || "other",
      status: null, statusText: undefined, start: d.timeStamp, ms: null, size: undefined,
      fromCache: false, error: undefined,
    };
    buf.list.push(entry);
    buf.inFlight.set(d.requestId, entry);
    if (buf.list.length > MAX_PER_TAB) {
      const old = buf.list.shift();
      if (buf.inFlight.get(old.requestId) === old) buf.inFlight.delete(old.requestId);
    }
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

  const filter = { urls: ["<all_urls>"] };
  browser.webRequest.onBeforeRequest.addListener(onBeforeRequest, filter);
  browser.webRequest.onBeforeRedirect.addListener(finish, filter);
  browser.webRequest.onCompleted.addListener(finish, filter);
  browser.webRequest.onErrorOccurred.addListener(finish, filter);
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
      // Back/forward can show another site without a request, leaving the previous site's
      // list behind. Never report one site's requests as another's.
      if (buf && buf.host !== null && buf.host !== hostOf(tab.url)) {
        return { url: cut(tab.url || ""), total: 0, requests: [], note: "Nothing recorded for this page yet. Reload it to record its requests." };
      }
      const matches = (buf ? buf.list : []).filter((e) =>
        (!urlPattern || e.url.includes(urlPattern)) &&
        (!type || e.type === type) &&
        (!failedOnly || failed(e)));
      const result = {
        url: cut(tab.url || ""),
        total: matches.length,
        requests: matches.slice(Math.max(0, matches.length - limit)).map(publicEntry),
      };
      // Keep navId so a redirect of a navigation in progress does not look new.
      if (clear && buf) { buf.list = []; buf.inFlight.clear(); }
      return result;
    },
  });
})();
