"use strict";
// Synthetic (isTrusted=false) hover and drag, for when trusted input is off.
(function () {
  if (window.__claudeHoverDragInjected) return;
  window.__claudeHoverDragInjected = true;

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

  // { el, x, y } for a ref/selector (its centre) or a viewport point.
  function resolve(spec, what) {
    let el = findEl(spec);
    if (el) {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    if (typeof spec.x === "number" && typeof spec.y === "number") {
      el = document.elementFromPoint(spec.x, spec.y);
      if (!el) throw new Error("No element at coordinates " + spec.x + "," + spec.y);
      return { el, x: spec.x, y: spec.y };
    }
    throw new Error(what + " needs a ref, selector, or x and y.");
  }

  function fire(el, type, init, Ctor) {
    const bubbles = !/enter$|leave$/.test(type);
    return el.dispatchEvent(new (Ctor || MouseEvent)(type, Object.assign({ bubbles, cancelable: bubbles, composed: true, view: window }, init)));
  }

  const at = (p, buttons) => ({ clientX: p.x, clientY: p.y, button: 0, buttons });

  function enter(p, buttons) {
    fire(p.el, "pointerover", at(p, buttons), PointerEvent);
    fire(p.el, "pointerenter", at(p, buttons), PointerEvent);
    fire(p.el, "mouseover", at(p, buttons));
    fire(p.el, "mouseenter", at(p, buttons));
    fire(p.el, "pointermove", at(p, buttons), PointerEvent);
    fire(p.el, "mousemove", at(p, buttons));
  }

  function hover(p) {
    enter(resolve(p, "hover"), 0);
    return {};
  }

  function drag(p) {
    if (!p.from || !p.to) throw new Error("drag needs both from and to.");
    const from = resolve(p.from, "drag from");
    enter(from, 0);
    fire(from.el, "pointerdown", at(from, 1), PointerEvent);
    const startsDrag = fire(from.el, "mousedown", at(from, 1));
    const to = resolve(p.to, "drag to");
    const source = startsDrag && from.el.closest("[draggable=true], a[href], img");
    if (!source || source.getAttribute("draggable") === "false") {
      enter(to, 1);
      fire(to.el, "pointerup", at(to, 0), PointerEvent);
      fire(to.el, "mouseup", at(to, 0));
      return {};
    }
    const dataTransfer = new DataTransfer();
    const dnd = (el, type, point) => fire(el, type, Object.assign(at(point, 1), { dataTransfer }), DragEvent);
    if (dnd(source, "dragstart", from)) {
      fire(from.el, "pointercancel", at(from, 0), PointerEvent);
      dnd(source, "drag", from);
      dnd(to.el, "dragenter", to);
      // A target accepts the drop by cancelling dragover.
      if (!dnd(to.el, "dragover", to)) dnd(to.el, "drop", to);
      else dnd(to.el, "dragleave", to);
      dnd(source, "dragend", to);
    }
    return {};
  }

  __claudeRegister({ hover, drag });
})();
