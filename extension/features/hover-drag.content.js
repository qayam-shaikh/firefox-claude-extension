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
      const r = el.getBoundingClientRect();
      return { el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    if (typeof spec.x === "number" && typeof spec.y === "number") {
      el = deepFromPoint(spec.x, spec.y);
      if (!el) throw new Error("No element at coordinates " + spec.x + "," + spec.y);
      return { el, x: spec.x, y: spec.y };
    }
    throw new Error(what + " needs a ref, selector, or x and y.");
  }

  function fire(el, type, init, Ctor) {
    const bubbles = !/enter$|leave$/.test(type);
    return el.dispatchEvent(new (Ctor || MouseEvent)(type, Object.assign({ bubbles, cancelable: bubbles, composed: true, view: window }, init)));
  }

  function scrollTo(spec) {
    const el = findEl(spec);
    if (el) el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }

  // What a real pointer at the element's centre would be over, if that is part of it.
  function hitIn({ el, x, y }) {
    const hit = deepFromPoint(x, y);
    return hit && __claudeChain(hit).includes(el) ? hit : el;
  }

  function hover(p) {
    scrollTo(p);
    const spot = resolve(p, "hover");
    const target = hitIn(spot);
    __claudePointer(target, eventAt(spot, spot, { buttons: 0 }), 0);
    const note = hoverNote(target);
    return note ? { note } : {};
  }

  // Selectors of a list, without splitting inside :is(a, b).
  function selectors(list) {
    const out = [""];
    let depth = 0;
    for (const c of list) {
      if (c === "(") depth++;
      else if (c === ")") depth--;
      if (c === "," && !depth) out.push("");
      else out[out.length - 1] += c;
    }
    return out.map((s) => s.trim());
  }

  const SHOWS = ["display", "visibility", "opacity", "height", "max-height", "transform", "clip-path", "left", "top"];

  // The :hover selectors of the style rules we can read that may show something.
  function hoverRules(rules, parents, out) {
    for (const rule of rules) {
      if (rule.media && !window.matchMedia(rule.media.mediaText).matches) continue;
      let own = parents;
      if (rule.selectorText) {
        // Nested rules name their parent "&".
        own = selectors(rule.selectorText).flatMap((s) => (s.includes("&") ? parents.map((up) => s.replaceAll("&", up)) : [s]));
      }
      // Declarations inside a nested @media have no selector of their own.
      if (rule.style && SHOWS.some((name) => rule.style.getPropertyValue(name))) {
        out.push(...own.filter((s) => s.includes(":hover") && !/:not\([^)]*:hover/.test(s)));
      }
      try {
        const inner = rule.styleSheet ? rule.styleSheet.cssRules : rule.cssRules;
        if (inner) hoverRules(inner, own, out);
      } catch (e) { /* from another origin */ }
    }
  }

  function hidden(el, pseudo) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
    const cs = getComputedStyle(el, pseudo);
    if (pseudo) return cs.content === "none" || cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0";
    const r = el.getBoundingClientRect();
    return r.width < 2 || r.height < 2 || r.right + window.scrollX <= 0 || r.bottom + window.scrollY <= 0 || cs.clipPath !== "none";
  }

  // Script can't make anything match :hover, so say when the page's CSS would have shown
  // something. Each rule is tried with the hovered elements written in place of ":hover".
  function hoverNote(target) {
    const over = __claudeChain(target);
    const path = (el) => {
      const up = el.parentElement;
      return up ? path(up) + " > :nth-child(" + (Array.prototype.indexOf.call(up.children, el) + 1) + ")"
        : el === document.documentElement ? ":root" : ":nth-child(" + (Array.prototype.indexOf.call(el.parentNode.children, el) + 1) + ")";
    };
    for (const root of new Set(over.map((el) => el.getRootNode()))) {
      const found = [];
      let sheets = Array.from(root.styleSheets);
      try { sheets = sheets.concat(Array.from(root.adoptedStyleSheets)); } catch (e) { /* not readable */ }
      for (const sheet of sheets) {
        try { if (!sheet.disabled) hoverRules(sheet.cssRules, [], found); } catch (e) { /* from another origin */ }
      }
      const here = ":is(" + over.filter((el) => el.getRootNode() === root).map(path).join(", ") + ")";
      for (const selector of found) {
        const pseudo = (selector.match(/::?(before|after)$/) || [])[0];
        const wanted = (pseudo ? selector.slice(0, -pseudo.length) || "*" : selector).replaceAll(":hover", here);
        let shown;
        try { shown = Array.from(root.querySelectorAll(wanted)).find((el) => hidden(el, pseudo)); } catch (e) { continue; }
        if (shown) {
          return "The page shows " + __claudeDescribe(shown) + " on hover with CSS only (:hover), which synthetic events can't trigger. "
            + "Click the hidden item directly by selector, or use trusted input or firefox_real_hover if enabled.";
        }
      }
    }
    return undefined;
  }

  // Our pointer's own id, so capture calls for the user's real mouse are left alone.
  const POINTER = 7331;

  // For where the page needs time, not just a turn. Background tabs make this about a second,
  // so only a few per call.
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  const eventAt = (p, last, more) => Object.assign({
    clientX: p.x, clientY: p.y, screenX: p.x + window.mozInnerScreenX, screenY: p.y + window.mozInnerScreenY,
    movementX: p.x - last.x, movementY: p.y - last.y, button: 0, buttons: 1,
  }, more);

  const pointer = (el, type, init) => fire(el, type,
    Object.assign({ pointerId: POINTER, pointerType: "mouse", isPrimary: true, pressure: init.buttons ? 0.5 : 0 }, init), PointerEvent);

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
    const source = __claudeChain(el).find((n) => n.matches("[draggable=true], a[href], img"));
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
    let target = null, accepted = false, last = points[0];
    const send = (el, type, p, more) => fire(el, type, eventAt(p, last, Object.assign({ dataTransfer }, more)), DragEvent);
    async function over(p) {
      await nextTask();
      send(source, "drag", p);
      const next = deepFromPoint(p.x, p.y) || document.documentElement;
      if (next !== target) {
        send(next, "dragenter", p, { relatedTarget: target });
        if (target) send(target, "dragleave", p, { relatedTarget: next });
        target = next;
      }
      dataTransfer.dropEffect = defaultEffect(dataTransfer.effectAllowed, source);
      // A target accepts the drop by cancelling dragover.
      accepted = !send(next, "dragover", p);
      last = p;
    }
    // Libraries finish setting up the drag in a timer.
    await wait(20);
    for (const p of points) await over(p);
    // A hand rests on the target before letting go, while the mouse keeps sending dragover.
    // Sortable lists ignore those while their items are still moving.
    await wait(200);
    await over(end);
    await over(end);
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
    // Scroll for both ends before measuring either: the page mustn't move once the button is
    // down. A point means what is there now, so it moves along with that.
    const ends = [resolve(p.from, "drag from"), resolve(p.to, "drag to")].map(({ el, x, y }) => {
      const r = el.getBoundingClientRect();
      return { el, dx: x - r.left, dy: y - r.top };
    });
    scrollTo(p.from);
    scrollTo(p.to);
    const [from, to] = ends.map(({ el, dx, dy }) => {
      const r = el.getBoundingClientRect();
      return { el, x: Math.round(r.left + dx), y: Math.round(r.top + dy) };
    });
    const hit = deepFromPoint(from.x, from.y);
    const start = hit && __claudeChain(hit).includes(from.el) ? hit : from.el;
    const slider = start.matches("input[type=range]") ? start : null;
    const value = slider && slider.value;
    const capture = __claudeCapture(POINTER);
    try {
      let captured = null, last = from;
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
      __claudePointer(start, rest, POINTER);
      // A cancelled pointerdown silences mousemove and mouseup for as long as the button is down.
      const mouse = pointer(start, "pointerdown", eventAt(from, from));
      let source = !mouse || fire(start, "mousedown", eventAt(from, from)) ? dragSource(start) : null;

      const points = path(from, to);
      for (let i = 0; i < points.length; i++) {
        await nextTask();
        const init = eventAt(points[i], last);
        const target = receiver(points[i], init);
        __claudePointer(target, init, POINTER, mouse);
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
        // Libraries start a drag in a timer.
        if (i === 0) await wait(20);
      }

      // A hand rests before letting go. Without this a map takes the drag for a fling.
      await wait(100);
      const end = points[points.length - 1];
      const up = eventAt(end, last, { buttons: 0 });
      const target = receiver(end, up);
      __claudePointer(target, up, POINTER, mouse, false);
      pointer(target, "pointerup", up);
      if (mouse) fire(target, "mouseup", up);
      if (captured) pointer(captured, "lostpointercapture", up);
      if (slider && slider.value === value) return { note: "A synthetic drag does not move a slider; set it with firefox_form_input." };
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
