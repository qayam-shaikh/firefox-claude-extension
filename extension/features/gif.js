"use strict";
// GIF recording: the extension only captures frames and finds click targets. The server
// decides when to capture and builds the GIF. Nothing here activates or focuses a tab.
(function () {
  // Runs as a content script. Returns the centre of the click target in viewport pixels.
  // It scrolls exactly like the click that follows, so the position is still right afterwards.
  function locateScript(spec) {
    let el = null;
    try {
      el = spec.ref ? document.querySelector('[data-claude-ref="' + CSS.escape(spec.ref) + '"]')
        : document.querySelector(spec.selector);
    } catch (e) { return null; }
    if (!el) return null;
    let r = el.getBoundingClientRect();
    const outside = r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight;
    if (!spec.onlyIfOutside || outside) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      r = el.getBoundingClientRect();
    }
    if (!r.width || !r.height) return null;
    return {
      x: (Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2,
      y: (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2,
    };
  }

  async function run(tabId, code) {
    const results = await browser.tabs.executeScript(tabId, { code, runAt: "document_start" });
    return results && results[0];
  }

  registerMethods({
    async gif_target(params) {
      const tabId = await resolveTabId(params);
      await getTab(tabId);
      return { tabId };
    },

    async gif_locate({ tabId, ref, selector, onlyIfOutside }) {
      if (!ref && !selector) return {};
      const spec = JSON.stringify({ ref, selector, onlyIfOutside: !!onlyIfOutside });
      const point = await run(tabId, "(" + locateScript + ")(" + spec + ")");
      return point || {};
    },

    async gif_frame({ tabId, maxWidth }) {
      const tab = await getTab(tabId);
      const zoom = await browser.tabs.getZoom(tabId);
      let width = tab.width / zoom; // the page's width in CSS px
      try { width = (await run(tabId, "window.innerWidth")) || width; } catch (e) { /* page can't be scripted */ }
      const options = { format: "png" };
      // Without an explicit scale a HiDPI screen gives frames at devicePixelRatio. Firefox also
      // multiplies the scale by the page zoom, so divide that out.
      if (width) options.scale = Math.min(1, (maxWidth || 800) / width) / zoom;
      const dataUrl = await browser.tabs.captureTab(tabId, options);
      return { dataUrl, viewportWidth: width };
    },
  });
})();
