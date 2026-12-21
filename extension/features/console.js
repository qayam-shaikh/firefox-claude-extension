"use strict";
// firefox_console_logs: collect what page-hooks.js recorded in every frame.
(function () {
  const LEVELS = ["error", "warn", "info", "log", "debug"];

  function collect(frames, { level, pattern, limit = 100 }) {
    let entries = [];
    for (const f of frames) {
      if (!f) continue;
      for (const e of f.entries) entries.push(f.top ? e : Object.assign({ frame: f.url }, e));
    }
    if (level) entries = entries.filter((e) => e.level === level);
    if (pattern) entries = entries.filter((e) => e.text.includes(pattern));
    entries.sort((a, b) => a.time - b.time);
    return entries.slice(-limit).map((e) => Object.assign({}, e, { time: new Date(e.time).toISOString() }));
  }

  registerMethods({
    async console_logs(params) {
      if (params.level && !LEVELS.includes(params.level)) throw new Error("level must be one of " + LEVELS.join(", ") + ".");
      const tabId = await resolveTabId(params);
      const tab = await getTab(tabId);
      let frames;
      try {
        frames = await browser.tabs.executeScript(tabId, {
          code: "window.__claudeHooks ? window.__claudeHooks.read(" + (params.clear === true) + ") : null",
          allFrames: true,
          matchAboutBlank: true,
          runAt: "document_start",
        });
      } catch (e) {
        throw new Error("Cannot read logs from this page (" + (tab.url || "unknown") + "): " + e.message + ". Navigate to a normal web page first.");
      }
      const out = { url: tab.url, entries: collect(frames, params) };
      if (!frames.some(Boolean)) out.note = "Nothing is being recorded on this page yet. Reload it, then try again.";
      return out;
    },
  });
})();
