// Screenshots (background). Background scripts share one global scope: wrap code in an IIFE.
// The size and coordinate math lives in server/tools/capture.js; this only takes the picture.
(function () {
  "use strict";
  const CONTENT = ["features/capture.content.js"];

  registerMethods({
    capture_info: (params) => page(params, "capture_info", CONTENT),

    // { tabId?, scale?=1 (image px per page CSS px), rect? (page CSS px), format?, quality? } -> { dataUrl }
    // captureTab renders any tab without switching to it.
    async screenshot(params) {
      const tabId = await resolveTabId(params);
      const tab = await getTab(tabId);
      if (tab.discarded) throw new Error("This tab is unloaded. Use firefox_reload or firefox_activate_tab on it first, then retry.");
      // Firefox multiplies the scale by the page zoom; divide it out so scale 1 = 1 image px per CSS px.
      const zoom = await browser.tabs.getZoom(tabId);
      const options = { format: params.format || "png", scale: (params.scale || 1) / zoom };
      if (params.quality) options.quality = params.quality;
      if (params.rect) options.rect = params.rect;
      try {
        return { dataUrl: await browser.tabs.captureTab(tabId, options) };
      } catch (e) {
        throw new Error("Could not take a screenshot of this tab: " + e.message);
      }
    },
  });
})();
