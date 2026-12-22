// Page measurements for screenshots and window resize (content script, injected on demand).
(function () {
  if (window.__claudeCaptureInjected) return;
  window.__claudeCaptureInjected = true;

  const findEl = window.__claudeFind; // content.js is injected first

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
