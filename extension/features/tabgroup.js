"use strict";
// The "Claude" tab group: tabs Claude opens go into it, and with onlyClaudeGroup on
// it is also the list of tabs Claude may see and act on.
(() => {
  const TITLE = "Claude";
  const COLOR = "orange";
  const NONE = -1; // tabs.Tab.groupId of an ungrouped tab
  const NOT_SHARED = "This tab isn't shared with Claude. The user can drag it into the Claude tab group, or turn this off in the extension popup.";
  const NO_SHARED_TAB = "No tab is shared with Claude right now. Open one with firefox_new_tab, or the user can drag a tab into the Claude tab group.";
  const NO_GROUPS = "Only the Claude tab group is shared, but this Firefox has no tab group support. The user can turn that setting off in the extension popup.";

  const settings = { claudeTabGroup: CONFIG.claudeTabGroup !== false, onlyClaudeGroup: CONFIG.onlyClaudeGroup === true };
  // Tabs opened by new_tab since the extension started. A tab the user takes out of
  // the group is dropped, so Claude can't put it back.
  const opened = new Set();
  const leaving = new Set(); // tabs we are ungrouping ourselves
  let queue = Promise.resolve(); // one group change at a time, so there is one group per window

  // ---- settings ----
  const changed = new Set(); // keys changed while the first read was still running
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const key of Object.keys(settings)) {
      if (!changes[key]) continue;
      changed.add(key);
      apply(key, changes[key].newValue);
    }
  });
  function apply(key, value) {
    settings[key] = typeof value === "boolean" ? value : CONFIG[key] === true;
  }
  const ready = browser.storage.local.get(Object.keys(settings)).then((stored) => {
    for (const key of Object.keys(stored || {})) {
      if (key in settings && !changed.has(key)) apply(key, stored[key]);
    }
  }, () => {});

  // ---- groups ----
  const supported = () => !!(browser.tabs.group && browser.tabs.ungroup && browser.tabGroups);

  async function groupOf(tab) {
    if (!supported() || typeof tab.groupId !== "number" || tab.groupId === NONE) return null;
    try { return await browser.tabGroups.get(tab.groupId); } catch (e) { return null; }
  }

  async function isShared(tab) {
    const g = await groupOf(tab);
    return !!g && g.title === TITLE;
  }

  // Looked up by title every time: survives an extension restart and a deleted group.
  async function findGroup(windowId) {
    const groups = await browser.tabGroups.query({ windowId });
    const g = groups.find((x) => x.title === TITLE);
    return g ? g.id : null;
  }

  function addToGroup(tab) {
    const run = queue.then(async () => {
      const groupId = await findGroup(tab.windowId);
      if (groupId !== null) {
        await browser.tabs.group({ tabIds: [tab.id], groupId });
        return;
      }
      // Without createProperties Firefox would move the tab to the current window.
      const id = await browser.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      await browser.tabGroups.update(id, { title: TITLE, color: COLOR, collapsed: false });
    });
    queue = run.catch(() => {});
    return run;
  }

  // ---- what Claude may touch ----
  async function assertShared(tabId) {
    let tab;
    try { tab = await browser.tabs.get(tabId); } catch (e) { return; } // the method reports "no tab with id"
    if (!await isShared(tab)) throw new Error(NOT_SHARED);
  }

  async function activeTab(query) {
    const tabs = await browser.tabs.query(Object.assign({ active: true }, query));
    return tabs[0];
  }

  // null = no restriction, the caller picks the default tab as usual.
  async function defaultTabId() {
    await ready;
    if (!settings.onlyClaudeGroup) return null;
    if (!supported()) throw new Error(NO_GROUPS);
    const active = await activeTab({ lastFocusedWindow: true });
    if (active && await isShared(active)) return active.id;
    const tabs = await browser.tabs.query({});
    tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    for (const t of tabs) if (await isShared(t)) return t.id;
    throw new Error(NO_SHARED_TAB);
  }

  // Methods that never act on "the current tab". close_tab and activate_tab must be
  // given a tabId (checked above all else); inventing one would close the default tab.
  const NO_DEFAULT_TAB = new Set(["list_tabs", "new_tab", "real_input_allowed", "group_tabs", "close_tab", "activate_tab"]);

  // Runs before every method, including ones this file has never heard of: anything
  // that names a tab or window is checked. A call without a target has the default tab
  // pinned into params.tabId, so the method (and later hooks) act on the tab that was
  // checked even if the user switches tabs in between.
  addBeforeHook(async (method, params) => {
    await ready;
    if (!settings.onlyClaudeGroup) return;
    const p = params || {};
    const given = (v) => v !== undefined && v !== null;
    if (!NO_DEFAULT_TAB.has(method) && !given(p.tabId) && !given(p.tabIds) && !given(p.windowId)) {
      p.tabId = await defaultTabId(); // throws when nothing is shared
    }
    const ids = [p.tabId].concat(p.tabIds).filter((id) => id !== undefined && id !== null);
    if (ids.length && !supported()) throw new Error(NO_GROUPS);
    for (const id of ids) await assertShared(id);
    if (p.windowId !== undefined && p.windowId !== null) {
      const t = await activeTab({ windowId: p.windowId });
      if (t && !await isShared(t)) throw new Error(NOT_SHARED);
    }
    // Real keystrokes go to whatever tab is in front, not to the tab named.
    if (method === "focus_state") {
      const t = await activeTab({ lastFocusedWindow: true });
      if (!t || !await isShared(t)) throw new Error(NOT_SHARED);
    }
  });

  // ---- used by list_tabs / new_tab ----
  async function listTabs(tabs) {
    await ready;
    const out = [];
    let hidden = 0;
    for (const t of tabs) {
      const g = await groupOf(t);
      const inClaudeGroup = !!g && g.title === TITLE;
      if (settings.onlyClaudeGroup && !inClaudeGroup) { hidden++; continue; }
      out.push({ tabId: t.id, windowId: t.windowId, url: t.url, title: t.title, active: t.active, inClaudeGroup, group: (g && g.title) || null });
    }
    if (hidden) {
      out.push({ hiddenTabs: hidden, note: hidden + " other tab(s) are not shared with Claude. The user can drag a tab into the Claude tab group to share it." });
    }
    return out;
  }

  async function createTab(props) {
    await ready;
    const only = settings.onlyClaudeGroup;
    if (only && !supported()) throw new Error(NO_GROUPS);
    const tab = await browser.tabs.create(props);
    opened.add(tab.id);
    if (supported() && (settings.claudeTabGroup || only)) {
      try {
        await addToGroup(tab);
      } catch (e) {
        // Grouping is cosmetic, unless the group is what lets Claude use the tab.
        if (only) {
          await browser.tabs.remove(tab.id);
          throw new Error("Could not put the new tab into the Claude tab group: " + e.message + ". Try again in a normal window.");
        }
      }
    }
    return tab;
  }

  browser.tabs.onRemoved.addListener((tabId) => { opened.delete(tabId); leaving.delete(tabId); });
  browser.tabs.onUpdated.addListener((tabId, info) => {
    if (info.groupId !== NONE) return;
    if (!leaving.delete(tabId)) opened.delete(tabId);
  });

  registerMethods({
    async group_tabs({ tabIds, action }) {
      await ready;
      if (action !== "add" && action !== "remove") throw new Error('group_tabs needs action "add" or "remove".');
      if (!supported()) throw new Error("This Firefox has no tab group support, so there is nothing to do.");
      if (action === "add" && !settings.claudeTabGroup && !settings.onlyClaudeGroup) {
        throw new Error("The Claude tab group is turned off. The user can turn it on in the extension popup.");
      }
      const ids = tabIds || [...opened];
      // Check all of them first, so a refused call changes nothing.
      for (const id of ids) {
        if (!opened.has(id)) {
          throw new Error("Tab " + id + " can't be changed: only tabs you opened with firefox_new_tab (and the user hasn't taken out of the group) can. Ask the user to drag it themselves.");
        }
      }
      const done = [];
      const skipped = [];
      for (const id of ids) {
        let tab;
        try { tab = await browser.tabs.get(id); } catch (e) { skipped.push({ tabId: id, reason: "closed" }); continue; }
        const g = await groupOf(tab);
        if (action === "add") {
          if (g) { skipped.push({ tabId: id, reason: g.title === TITLE ? "already in the Claude group" : "in another group" }); continue; }
          if (settings.onlyClaudeGroup) throw new Error(NOT_SHARED);
          if (tab.pinned) { skipped.push({ tabId: id, reason: "pinned" }); continue; }
          await addToGroup(tab);
        } else {
          if (!g || g.title !== TITLE) { skipped.push({ tabId: id, reason: "not in the Claude group" }); continue; }
          leaving.add(id);
          await browser.tabs.ungroup([id]);
        }
        done.push(id);
      }
      return { changed: done, skipped };
    },
  });

  globalThis.claudeTabs = { createTab, listTabs, defaultTabId };
})();
