"use strict";
// bidi_mark: put a one-time marker in the page and describe the target, so the
// server can find the matching BiDi browsing context.
(function () {
  if (window.__claudeBidiInjected) return;
  window.__claudeBidiInjected = true;

  const ATTR = "data-claude-bidi";
  const TEXT_TYPES = /^(text|search|url|tel|password|email|number)$/;

  const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  // Lets the server notice that the page was replaced between two batches.
  const docId = randomHex();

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

  function kindOf(el) {
    if (!el) return "none";
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") return "frame";
    if (el.isContentEditable) return "rich";
    if (el.tagName === "TEXTAREA") return "multiline";
    if (el.tagName === "INPUT" && TEXT_TYPES.test(el.type)) return "line";
    return "other";
  }

  function hits(el, x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot && hit !== el) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit) return false;
    if (el === hit || el.contains(hit)) return true;
    const label = hit.closest("label");
    return !!label && label.control === el;
  }

  // Elements that start a native HTML5 drag, or open a native picker when really clicked.
  const draggable = (el) => {
    const source = el && el.closest("[draggable], a[href], img");
    return !!source && source.getAttribute("draggable") !== "false";
  };
  const opensPicker = (el) => {
    const hit = el && ((el.closest("label") || {}).control || el);
    return !!hit && (hit.tagName === "SELECT" || (hit.tagName === "INPUT" && /^(file|color|date|time|datetime-local|month|week)$/.test(hit.type)));
  };

  // Centre of the visible part of el, scrolling it into view if needed.
  function locate(el, noScroll) {
    const w = window.innerWidth, h = window.innerHeight;
    let r = el.getBoundingClientRect();
    if (!noScroll && (r.left < 0 || r.top < 0 || r.right > w || r.bottom > h)) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      r = el.getBoundingClientRect();
    }
    const left = Math.max(r.left, 0), right = Math.min(r.right, w);
    const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, h);
    if (right <= left || bottom <= top) return { blocked: "the element has no visible area" };
    const x = (left + right) / 2, y = (top + bottom) / 2;
    if (!hits(el, x, y)) return { x, y, blocked: "the element is covered by another element" };
    return { x, y };
  }

  function pointAt(spec, noScroll) {
    const found = findEl(spec);
    const point = found ? locate(found, noScroll) : rawPoint(spec);
    if (point && !point.blocked) {
      const el = found || document.elementFromPoint(point.x, point.y);
      point.draggable = draggable(el);
      point.picker = opensPicker(el);
      point.link = !!__claudeLinkAt(point.x, point.y);
    }
    return point;
  }

  function rawPoint(spec) {
    if (typeof spec.x === "number" && typeof spec.y === "number") {
      if (spec.x < 0 || spec.y < 0 || spec.x >= window.innerWidth || spec.y >= window.innerHeight) {
        return { x: spec.x, y: spec.y, blocked: "the coordinates are outside the " + window.innerWidth + "x" + window.innerHeight + " viewport" };
      }
      return { x: spec.x, y: spec.y };
    }
    return null;
  }

  // Put the keyboard focus on the field: caret at the end, or everything selected.
  function prepare(el, caret) {
    __claudeFocus(el, { preventScroll: true });
    if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      if (caret === "end") range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } else if (caret === "all") {
      el.select();
    } else {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* email/number have no caret API */ }
    }
  }

  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el === document.body || el === document.documentElement ? null : el;
  }

  function bidi_mark(p) {
    const out = { docId, width: window.innerWidth, height: window.innerHeight, hidden: document.visibilityState === "hidden" };
    if (p.from || p.to) {
      if (!p.from || !p.to) throw new Error("drag needs both from and to.");
      // Scroll for the source first, then the target, then measure both again.
      for (const spec of [p.from, p.to]) pointAt(spec);
      out.from = pointAt(p.from, true);
      out.to = pointAt(p.to, true);
      if (!out.from || !out.to) throw new Error("drag from/to each need a ref, selector, or x and y.");
    } else {
      const point = pointAt(p);
      if (point) out.point = point;
    }
    const target = findEl(p);
    const el = target || deepActive();
    out.kind = kindOf(el);
    if (p.caret && (out.kind === "line" || out.kind === "multiline" || out.kind === "rich")) prepare(el, p.caret);
    out.marker = randomHex();
    document.documentElement.setAttribute(ATTR, out.marker);
    return out;
  }

  // Real input can move the focus silently too (see __claudeTellFocus in content.js). By the
  // time the button or key comes up it has moved, so tell the page then.
  for (const type of ["mouseup", "keyup"]) window.addEventListener(type, (e) => { if (e.isTrusted) __claudeTellFocus(); }, true);

  __claudeRegister({ bidi_mark });
})();
