// Page measurements for screenshots and window resize (content script, injected on demand).
(function () {
  if (window.__claudeCaptureInjected) return;
  window.__claudeCaptureInjected = true;

  // Same lookup and error texts as content.js.
  function findEl(p) {
    if (p.ref) {
      const el = document.querySelector('[data-claude-ref="' + CSS.escape(p.ref) + '"]');
      if (!el) throw new Error("No element matches ref " + p.ref + " \u2014 take a new snapshot");
      return el;
    }
    if (p.selector) {
      let el;
      try { el = document.querySelector(p.selector); } catch (e) { throw new Error("Invalid CSS selector: " + p.selector); }
      if (!el) throw new Error("No element matches selector " + p.selector);
      return el;
    }
    return null;
  }

  function capture_info(p) {
    const el = findEl(p);
    // Only scrolls when the element is not already fully visible.
    if (el) el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const root = document.scrollingElement || document.documentElement;
    const info = {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docWidth: root.scrollWidth,
      docHeight: root.scrollHeight,
      // Right-to-left pages scroll towards negative x.
      docLeft: getComputedStyle(root).direction === "rtl" ? Math.min(0, root.clientWidth - root.scrollWidth) : 0,
    };
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) throw new Error("That element has no visible size (hidden or empty). Pick another one, or screenshot the page.");
      info.element = { x: r.left, y: r.top, width: r.width, height: r.height };
    }
    return info;
  }

  __claudeRegister({ capture_info });
})();
