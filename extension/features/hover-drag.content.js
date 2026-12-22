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
  function resolve(spec, what, scroll = true) {
    let el = findEl(spec);
    if (el) {
      if (scroll) el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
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

  // Our pointer's own id, so capture calls for the user's real mouse are left alone.
  const POINTER = 7331;

  // A macrotask that background tabs don't slow down the way they do timers.
  const nextTask = () => new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });

  function deepFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // el and everything around it, out through shadow roots.
  function chain(el) {
    const out = [];
    for (let n = el; n;) {
      out.push(n);
      const root = n.getRootNode();
      n = n.parentElement || (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? root.host : null);
    }
    return out;
  }

  const eventAt = (p, last, more) => Object.assign({
    clientX: p.x, clientY: p.y, screenX: p.x + window.mozInnerScreenX, screenY: p.y + window.mozInnerScreenY,
    movementX: p.x - last.x, movementY: p.y - last.y, button: 0, buttons: 1,
  }, more);

  const pointer = (el, type, init) => fire(el, type,
    Object.assign({ pointerId: POINTER, pointerType: "mouse", isPrimary: true, pressure: init.buttons ? 0.5 : 0 }, init), PointerEvent);

  // The over/out and enter/leave events of moving from one element to another.
  function cross(prev, next, init, mouse) {
    if (prev === next) return;
    const was = chain(prev), now = chain(next);
    const kinds = [["pointer", (el, type, more) => pointer(el, type, Object.assign({}, init, more, { button: -1 }))]];
    if (mouse) kinds.push(["mouse", (el, type, more) => fire(el, type, Object.assign({}, init, more))]);
    for (const [kind, send] of kinds) {
      if (prev) {
        send(prev, kind + "out", { relatedTarget: next });
        for (const el of was) if (!now.includes(el)) send(el, kind + "leave", { relatedTarget: next });
      }
      send(next, kind + "over", { relatedTarget: prev });
      for (const el of [...now].reverse()) if (!was.includes(el)) send(el, kind + "enter", { relatedTarget: prev });
    }
  }

  // Firefox throws for a pointer that no real device owns, which would stop the page's
  // pointerdown handler half-way. So for the length of a drag, answer for ours.
  function emulateCapture() {
    const proto = window.wrappedJSObject.Element.prototype;
    const state = { el: null, restore };
    const originals = {};
    function replace(name, ours) {
      const original = originals[name] = proto[name];
      exportFunction(function (id) {
        return id === POINTER ? ours(this) : original.call(this, id);
      }, proto, { defineAs: name });
    }
    function restore() { for (const name in originals) proto[name] = originals[name]; }
    replace("setPointerCapture", (el) => { state.el = el; });
    replace("releasePointerCapture", (el) => { if (state.el === el) state.el = null; });
    replace("hasPointerCapture", (el) => state.el === el);
    return state;
  }

  // Like a hand: a few pixels first (libraries start a drag only after some distance),
  // then eight steps along the line.
  function path(a, b) {
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const first = length > 6 ? 6 / length : 1;
    const steps = [first, ...Array.from({ length: 8 }, (_, i) => (i + 1) / 8).filter((f) => f > first)];
    if (steps.length < 2) steps.push(1);
    return steps.map((f) => ({ x: Math.round(a.x + (b.x - a.x) * f), y: Math.round(a.y + (b.y - a.y) * f) }));
  }

  // The element a real press there would start a native drag of, if any.
  function dragSource(el) {
    const source = chain(el).find((n) => n.matches("[draggable=true], a[href], img"));
    return source && source.getAttribute("draggable") !== "false" ? source : null;
  }

  function defaultEffect(allowed, source) {
    if (allowed === "none") return "none";
    if (allowed === "all" || allowed.startsWith("copy")) return "copy";
    if (allowed.startsWith("link")) return "link";
    return allowed === "uninitialized" && source.matches("a[href]") ? "link" : "move";
  }

  const allows = (allowed, effect) => effect !== "none" && (allowed === "all" || allowed === "uninitialized" || allowed.toLowerCase().includes(effect));

  // The rest of an HTML5 drag, once dragstart went through.
  async function nativeDrag(source, dataTransfer, points) {
    const end = points[points.length - 1];
    let target = null, accepted = false, overs = 0, last = points[0];
    const send = (el, type, p, more) => fire(el, type, eventAt(p, last, Object.assign({ dataTransfer }, more)), DragEvent);
    async function over(p) {
      await nextTask();
      send(source, "drag", p);
      const next = deepFromPoint(p.x, p.y) || document.documentElement;
      if (next !== target) {
        send(next, "dragenter", p, { relatedTarget: target });
        if (target) send(target, "dragleave", p, { relatedTarget: next });
        target = next;
        overs = 0;
      }
      dataTransfer.dropEffect = defaultEffect(dataTransfer.effectAllowed, source);
      // A target accepts the drop by cancelling dragover.
      accepted = !send(next, "dragover", p);
      overs++;
      last = p;
    }
    for (const p of points) await over(p);
    // A hand rests on the target before letting go, and libraries count on a second dragover.
    for (let i = 0; i < 3 && overs < 2; i++) await over(end);
    await nextTask();
    const effect = accepted && allows(dataTransfer.effectAllowed, dataTransfer.dropEffect) ? dataTransfer.dropEffect : "none";
    if (effect !== "none") send(target, "drop", end, { buttons: 0 });
    else send(target, "dragleave", end, { buttons: 0 });
    dataTransfer.dropEffect = effect;
    send(source, "dragend", end, { buttons: 0 });
    return effect === "none" ? { note: "The page didn't accept the drop under the end point, so nothing was dropped." } : {};
  }

  async function drag(p) {
    if (!p.from || !p.to) throw new Error("drag needs both from and to.");
    // Scroll for both ends before measuring either: the page mustn't move once the button is down.
    resolve(p.from, "drag from");
    resolve(p.to, "drag to");
    const from = resolve(p.from, "drag from", false);
    const to = resolve(p.to, "drag to", false);
    from.x = Math.round(from.x);
    from.y = Math.round(from.y);
    const hit = deepFromPoint(from.x, from.y);
    const start = hit && chain(hit).includes(from.el) ? hit : from.el;
    const capture = emulateCapture();
    try {
      let over = start, captured = null, last = from;
      // Tell a new capturing element, then pick who gets the pointer's next event.
      const receiver = (point, init) => {
        if (capture.el && !capture.el.isConnected) capture.el = null;
        if (capture.el !== captured) {
          if (captured) pointer(captured, "lostpointercapture", init);
          captured = capture.el;
          if (captured) pointer(captured, "gotpointercapture", init);
        }
        return captured || deepFromPoint(point.x, point.y) || document.documentElement;
      };

      const rest = eventAt(from, from, { buttons: 0 });
      cross(null, start, rest, true);
      pointer(start, "pointermove", Object.assign({}, rest, { button: -1 }));
      fire(start, "mousemove", rest);
      // A cancelled pointerdown silences the mouse events for as long as the button is down.
      const mouse = pointer(start, "pointerdown", eventAt(from, from));
      let source = !mouse || fire(start, "mousedown", eventAt(from, from)) ? dragSource(start) : null;

      const points = path(from, to);
      for (let i = 0; i < points.length; i++) {
        await nextTask();
        const init = eventAt(points[i], last);
        const target = receiver(points[i], init);
        cross(over, target, init, mouse);
        over = target;
        pointer(target, "pointermove", Object.assign({}, init, { button: -1 }));
        if (mouse) fire(target, "mousemove", init);
        last = points[i];
        if (i === 0 && source) {
          const dataTransfer = new DataTransfer();
          // Built by script it starts as "none"; a real drag starts out allowing everything.
          dataTransfer.effectAllowed = "uninitialized";
          // A page that cancels dragstart handles the pointer itself: carry on.
          if (!fire(source, "dragstart", eventAt(from, from, { dataTransfer }), DragEvent)) continue;
          capture.el = null;
          pointer(target, "pointercancel", eventAt(points[i], points[i], { button: -1, buttons: 0 }));
          return await nativeDrag(source, dataTransfer, points);
        }
      }

      await nextTask();
      const end = points[points.length - 1];
      const up = eventAt(end, last, { buttons: 0 });
      const target = receiver(end, up);
      cross(over, target, up, mouse);
      pointer(target, "pointerup", up);
      if (mouse) fire(target, "mouseup", up);
      if (captured) pointer(captured, "lostpointercapture", up);
      return {};
    } finally {
      capture.restore();
    }
  }

  // One drag at a time: there is one button, and overlapping capture stand-ins would not unwind.
  let queue = Promise.resolve();
  const serialDrag = (p) => {
    const run = queue.then(() => drag(p));
    queue = run.catch(() => {});
    return run;
  };

  __claudeRegister({ hover, drag: serialDrag });
})();
