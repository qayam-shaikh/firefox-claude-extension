// Window resize (background). Background scripts share one global scope: wrap code in an IIFE.
(function () {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // The window manager applies changes asynchronously (or not at all): wait until the
  // window stops changing, at most 3s.
  async function settled(windowId) {
    let last = "";
    let same = 0;
    let win;
    for (let i = 0; i < 30; i++) {
      await sleep(100);
      win = await browser.windows.get(windowId);
      const now = [win.width, win.height, win.state].join();
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 3) break;
    }
    return win;
  }

  async function viewport(windowId) {
    // Only the shown tab is certain to have been laid out at the new size.
    const [tab] = await browser.tabs.query({ active: true, windowId });
    try {
      const info = await page({ tabId: tab.id }, "capture_info", ["features/capture.content.js"]);
      return { innerWidth: info.innerWidth, innerHeight: info.innerHeight };
    } catch (e) {
      // Privileged pages can't be scripted.
      const zoom = await browser.tabs.getZoom(tab.id);
      const t = await browser.tabs.get(tab.id);
      return { innerWidth: Math.round(t.width / zoom), innerHeight: Math.round(t.height / zoom) };
    }
  }

  registerMethods({
    async resize_window(params) {
      const tab = await getTab(await resolveTabId(params));
      const windowId = tab.windowId;
      const size = {};
      if (params.width) size.width = params.width;
      if (params.height) size.height = params.height;
      const resizing = Object.keys(size).length > 0;
      const state = resizing ? "normal" : params.state;
      if (!state) throw new Error("resize_window needs width, height or state.");

      let win = await browser.windows.get(windowId);
      try {
        if (win.state !== state) {
          await browser.windows.update(windowId, { state });
          win = await settled(windowId);
        }
        if (resizing) {
          await browser.windows.update(windowId, size);
          win = await settled(windowId);
        }
      } catch (e) {
        throw new Error("Firefox refused to change the window: " + e.message);
      }
      return Object.assign({ width: win.width, height: win.height, state: win.state }, await viewport(windowId));
    },
  });
})();
