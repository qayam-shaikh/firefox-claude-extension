"use strict";
// Injected on demand by background.js. Guarded against double injection.

// Command handlers, shared with other content files injected after this one (all content
// scripts of the extension share one global per frame). A handler is (params) -> data.
var __claudeHandlers = (typeof __claudeHandlers !== 'undefined' && __claudeHandlers) || {};
function __claudeRegister(h) { Object.assign(__claudeHandlers, h); }

(function () {
  if (window.__claudeBridgeInjected) return;
  window.__claudeBridgeInjected = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let refCounter = 0;

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  }

  // ---- components (shadow DOM) ----
  // Every element in page order, a component's shadow content before its own children.
  // openOrClosedShadowRoot (only content scripts have it) opens closed components too.
  function* allElements(root = document) {
    for (const el of root.querySelectorAll("*")) {
      yield el;
      if (el.openOrClosedShadowRoot) yield* allElements(el.openOrClosedShadowRoot);
    }
  }

  // The first match in the document, else the first inside a component.
  function query(selector) {
    const found = document.querySelector(selector); // throws on a bad selector
    if (found) return found;
    for (const el of allElements()) {
      const inner = el.openOrClosedShadowRoot && el.openOrClosedShadowRoot.querySelector(selector);
      if (inner) return inner;
    }
    return null;
  }

  // Shared with the other content files: the element a ref or selector names, or null without either.
  function findEl(p) {
    if (p.ref) {
      const el = query('[data-claude-ref="' + CSS.escape(p.ref) + '"]');
      if (!el) throw new Error("No element matches ref " + p.ref + " \u2014 take a new snapshot");
      return el;
    }
    if (p.selector) {
      let el;
      try { el = query(p.selector); } catch (e) { throw new Error("Invalid CSS selector: " + p.selector); }
      if (!el) throw new Error("No element matches selector " + p.selector);
      return el;
    }
    return null;
  }
  window.__claudeFind = findEl;

  // ---- text ----
  // innerText knows nothing of shadow content. These are the elements where it is therefore
  // not what is shown: components, their slots, and everything around either.
  function findMixed(elements) {
    const mixed = new Set();
    for (const el of elements) {
      if (!el.openOrClosedShadowRoot && !(el.localName === "slot" && el.getRootNode() !== document)) continue;
      for (let n = el; n && !mixed.has(n); n = n.parentElement) mixed.add(n);
    }
    return mixed;
  }

  // el.innerText with what components show. All that has none is left to Firefox, so a
  // page without components gives exactly its innerText.
  function textOf(el, mixed) {
    if (!mixed.has(el)) return el.innerText || "";
    const parts = [];
    addText(el, getComputedStyle(el), mixed, parts);
    return joinText(parts);
  }

  const NO_TEXT = /^(script|style|template|noscript|iframe|object|embed|img|canvas|video|audio|input|textarea)$/;

  // parts: strings from text nodes ({s}; keep: spaces as they are) and line breaks wanted (numbers).
  function addText(el, style, mixed, parts) {
    const display = style.display;
    if (display === "none" || NO_TEXT.test(el.localName)) return;
    if (el.localName === "br") { parts.push({ s: "\n", keep: true }); return; }
    const breaks = el.localName === "p" ? 2 : /^(inline|contents|ruby|table-cell|table-row|table-column)/.test(display) ? 0 : 1;
    parts.push(breaks);
    const slotted = el.localName === "slot" && el.getRootNode() !== document;
    // SVG has no innerText, so its parts are always walked.
    if (el.innerText !== undefined && (el.localName === "select" || (breaks && !mixed.has(el) && !slotted))) {
      parts.push({ s: el.innerText, keep: true });
    } else if (style.contentVisibility !== "hidden") {
      let nodes = (el.openOrClosedShadowRoot || el).childNodes;
      if (slotted) nodes = el.assignedNodes({ flatten: true }); // or the fallback content
      else if (el.localName === "details" && !el.open) nodes = [...el.children].filter((n) => n.localName === "summary");
      for (const node of nodes) {
        if (node.nodeType === Node.ELEMENT_NODE) addText(node, getComputedStyle(node), mixed, parts);
        else if (node.nodeType === Node.TEXT_NODE && style.visibility === "visible") parts.push(textPart(node.data, style));
      }
    }
    parts.push(breaks);
    if (display === "table-cell" && el.nextElementSibling) parts.push({ s: "\t", keep: true });
    if (display === "table-row" && el.nextElementSibling) parts.push({ s: "\n", keep: true });
  }

  function textPart(data, style) {
    const keep = /pre|break-spaces/.test(style.whiteSpace);
    let s = keep ? data : data.replace(/[ \t\r\n\f]+/g, " ");
    if (style.textTransform === "uppercase") s = s.toUpperCase();
    else if (style.textTransform === "lowercase") s = s.toLowerCase();
    else if (style.textTransform === "capitalize") s = s.replace(/(^|\s)\p{L}/gu, (m) => m.toUpperCase());
    return { s, keep };
  }

  // As innerText does: runs of line breaks become the largest, none at the ends, and no
  // collapsible space next to a break or another space.
  function joinText(parts) {
    let text = "", breaks = 0, loose = false; // loose: text ends in a collapsible space
    for (const part of parts) {
      if (typeof part === "number") { breaks = Math.max(breaks, part); continue; }
      let { s, keep } = part;
      if (!keep && (breaks || !text || /[ \t\n]$/.test(text))) s = s.replace(/^ /, "");
      if (!s) continue;
      if (loose && (breaks || /^[\t\n]/.test(s))) text = text.slice(0, -1);
      if (breaks && text) text += "\n".repeat(breaks);
      text += s;
      breaks = 0;
      loose = !keep && s.endsWith(" ");
    }
    return loose ? text.slice(0, -1) : text;
  }

  const pageText = (elements) => (document.body ? textOf(document.body, findMixed(elements)) : "");

  function accessibleName(el, mixed) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const root = el.getRootNode(); // ids are per component
      const t = lb.split(/\s+/).map((id) => { const n = root.getElementById(id); return n ? textOf(n, mixed) : ""; }).join(" ").trim();
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => textOf(l, mixed)).join(" ").trim();
      if (t) return t;
    }
    const tag = el.tagName.toLowerCase();
    if (tag !== "select" && tag !== "textarea" && !(tag === "input" && !/^(button|submit|reset)$/.test(el.type))) {
      const t = textOf(el, mixed).trim().replace(/\s+/g, " ");
      if (t) return t.slice(0, 120);
    }
    if (tag === "input" && /^(button|submit|reset)$/.test(el.type) && el.value) return el.value;
    return (el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "").trim();
  }

  // ---- frames ----
  // Their content is out of reach, so say that they are there. Not for trackers and the like.
  const isFrame = (el) => el.localName === "iframe" || el.localName === "frame";
  function frameShown(el, width, height) {
    const r = el.getBoundingClientRect();
    return r.width >= width && r.height >= height && r.right + window.scrollX > 0 && r.bottom + window.scrollY > 0
      && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  const frameAddress = (el) => (/^(https?|file):/i.test(el.src) ? el.src : "");

  const SELECTOR = "a[href], button, input, select, textarea, summary, [role], [onclick], [contenteditable]:not([contenteditable=false]), [tabindex]:not([tabindex='-1']), iframe, frame";

  function snapshot(p) {
    const max = p.maxItems || 300;
    const elements = [];
    const all = [...allElements()];
    const mixed = findMixed(all);
    let total = 0;
    for (const el of all) {
      if (!el.matches(SELECTOR)) continue;
      if (el.tagName === "INPUT" && el.type === "hidden") continue;
      const frame = isFrame(el);
      if (frame ? !frameShown(el, 30, 16) : !isVisible(el)) continue;
      total++;
      if (elements.length >= max) continue;
      let ref = el.getAttribute("data-claude-ref");
      if (!ref) { ref = "e" + (++refCounter); el.setAttribute("data-claude-ref", ref); }
      const item = {
        ref,
        role: frame ? "iframe" : el.getAttribute("role") || (el.tagName === "A" ? "link" : el.tagName.toLowerCase()),
        tag: el.tagName.toLowerCase(),
        name: frame ? (el.getAttribute("title") || el.getAttribute("aria-label") || "").trim() : accessibleName(el, mixed),
      };
      if ("value" in el && el.type !== "password" && el.value !== "") item.value = String(el.value).slice(0, 200);
      let href = frame ? frameAddress(el) : el.href;
      // An SVG link has an object here, which can't be sent back.
      if (href && href.baseVal !== undefined) href = new URL(href.baseVal, el.baseURI).href;
      if (href) item.href = href;
      elements.push(item);
    }
    const data = { url: location.href, title: document.title, elements };
    if (total > elements.length) {
      Object.assign(data, { truncated: true, total, note: "Only the first " + elements.length + " of " + total + " elements are listed. Pass maxItems to see more." });
    }
    return data;
  }

  // ---- mouse ----
  function deepFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.openOrClosedShadowRoot) {
      const inner = el.openOrClosedShadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }
  window.__claudeFromPoint = deepFromPoint;

  // The next element up, the way events travel: through slots and out of shadow roots.
  const parentOf = (node) => node.assignedSlot || node.parentElement || (node.getRootNode && node.getRootNode().host) || null;

  // Like el.closest(), across components.
  function closestUp(el, selector) {
    for (let n = el; n; n = parentOf(n)) if (n.matches(selector)) return n;
    return null;
  }

  const LINK = "a[href], area[href]";
  window.__claudeLinkAt = (x, y) => closestUp(deepFromPoint(x, y), LINK);

  function holds(el, node) {
    for (let n = node; n; n = parentOf(n)) if (n === el) return true;
    return false;
  }

  // ---- the pointer: one place for click, hover and drag ----
  // el and everything around it.
  const chain = (el) => { const out = []; for (let n = el; n; n = parentOf(n)) out.push(n); return out; };
  window.__claudeChain = chain;

  // What the pointer was last over, with its parents: they are who hears it leave, also when
  // the element itself is gone by then.
  let under = [];

  // The pointer goes to `next`, with Firefox's events in Firefox's order. `init` is what they
  // all carry. `mouse` is false while a cancelled pointerdown silences mousemove (but not the
  // others); `moves` is false when only what is under the resting pointer changed.
  function pointerTo(next, init, pointerId, mouse = true, moves = true) {
    const was = under.filter((n) => n.isConnected), now = chain(next);
    const prev = was[0] || null;
    under = now;
    const pointer = { pointerId, pointerType: "mouse", isPrimary: true, pressure: init.buttons ? 0.5 : 0, button: -1 };
    for (const kind of ["pointer", "mouse"]) {
      const send = (el, type, relatedTarget) => {
        const bubbles = !/enter|leave/.test(type);
        // A real enter or leave stays inside its shadow root, hence composed.
        const all = Object.assign({}, init, { bubbles, cancelable: bubbles, composed: bubbles, view: window, relatedTarget });
        el.dispatchEvent(kind === "pointer" ? new PointerEvent(kind + type, Object.assign(all, pointer)) : new MouseEvent(kind + type, all));
      };
      if (prev !== next) {
        if (prev) {
          send(prev, "out", next);
          for (const el of was) if (!now.includes(el)) send(el, "leave", next);
        }
        send(next, "over", prev);
        for (const el of [...now].reverse()) if (!was.includes(el)) send(el, "enter", prev);
      }
      if (moves && (mouse || kind === "pointer")) send(next, "move");
    }
  }
  window.__claudePointer = pointerTo;

  function deepActive() {
    let el = document.activeElement;
    while (el && el.openOrClosedShadowRoot && el.openOrClosedShadowRoot.activeElement) el = el.openOrClosedShadowRoot.activeElement;
    return el;
  }

  // While the tab isn't in front, or another program is in use, Firefox moves the focus
  // without telling the page. Sites that check a field when you leave it would not notice,
  // so then the page gets the events from here. `known` is what it was last told.
  const focused = () => { const el = deepActive(); return el === document.body || el === document.documentElement ? null : el; };
  let known = document.hasFocus() ? focused() : null;
  window.addEventListener("focus", () => { known = focused(); }, true);
  window.addEventListener("blur", () => { known = null; }, true);

  // Shared with the other content files. Does nothing if Firefox sent the events itself, as
  // it does while the page has the focus (moves inside one shadow root are not heard above).
  window.__claudeTellFocus = () => {
    const from = known && known.isConnected ? known : null;
    const to = known = focused();
    if (to === from || document.hasFocus()) return;
    const send = (el, type, bubbles, relatedTarget) => el.dispatchEvent(new FocusEvent(type, { bubbles, composed: true, view: window, relatedTarget }));
    // The blur event also makes Firefox send "change" if the field was edited.
    if (from) { send(from, "blur", false, to); send(from, "focusout", true, to); }
    if (to) { send(to, "focus", false, from); send(to, "focusin", true, from); }
  };

  // Moves the focus to an element, or away from the focused one with null.
  window.__claudeFocus = (to, options) => {
    if (to) to.focus(options);
    else if (focused()) focused().blur();
    __claudeTellFocus();
  };

  // setPointerCapture throws for a pointer that Firefox has not seen in this page, which would
  // stop the page's pointerdown handler half-way. So while we send events for a pointer, answer
  // for it here. `el` is the element that captured it. Call restore() afterwards.
  window.__claudeCapture = (pointerId) => {
    const proto = window.wrappedJSObject.Element.prototype;
    const originals = {};
    const state = { el: null, restore() { for (const name in originals) proto[name] = originals[name]; } };
    function replace(name, ours) {
      const original = proto[name];
      try {
        exportFunction(function (id) {
          return id === pointerId ? ours(this) : original.call(this, id);
        }, proto, { defineAs: name });
        originals[name] = original;
      } catch (e) { /* the page locked its prototypes */ }
    }
    replace("setPointerCapture", (el) => { state.el = el; });
    replace("releasePointerCapture", (el) => { if (state.el === el) state.el = null; });
    replace("hasPointerCapture", (el) => state.el === el);
    return state;
  };

  // The label that passes a click on el to its control. What has a use for clicks itself keeps them.
  const OWN_CLICK = "a[href], button, input, select, textarea, details, embed, iframe, audio[controls], video[controls]";
  function labelOf(el) {
    for (let n = el; n; n = parentOf(n)) {
      if (n.tagName === "LABEL") return n;
      if (n.matches(OWN_CLICK)) return null;
    }
    return null;
  }

  const CLICK_FOCUS = "input, select, textarea, button, a[href], area[href], summary, iframe, [tabindex], audio[controls], video[controls]";

  function focusTarget(el) {
    for (let n = el; n; n = parentOf(n)) {
      if (n.matches(CLICK_FOCUS) && !n.matches(":disabled")) return n;
      if (n.isContentEditable && !(n.parentElement && n.parentElement.isContentEditable)) return n;
    }
    return null;
  }

  const isTextField = (el) => el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search|url|tel|password|email|number)$/.test(el.type));
  const kind = (c) => (/\s/.test(c) ? 0 : /[\p{L}\p{N}\p{M}_]/u.test(c) ? 1 : 2);

  // The run of characters of one kind (word, space, punctuation) around offset i.
  function wordAt(text, i) {
    if (!text) return [0, 0];
    let a = Math.min(i, text.length - 1);
    if (i > 0 && (i >= text.length || kind(text[i]) !== 1) && kind(text[i - 1]) === 1) a = i - 1;
    let b = a + 1;
    const k = kind(text[a]);
    while (a > 0 && kind(text[a - 1]) === k) a--;
    while (b < text.length && kind(text[b]) === k) b++;
    return [a, b];
  }

  function blockOf(el) {
    while (el.parentElement && /^(inline|contents)/.test(getComputedStyle(el).display)) el = el.parentElement;
    return el;
  }

  // What a real press does besides its events: move the focus, place the caret, and
  // select the word (count 2) or paragraph (count 3).
  function pressEffects(target, x, y, count, shift) {
    const focusable = focusTarget(target);
    const active = deepActive();
    __claudeFocus(focusable, { preventScroll: true, focusVisible: false });

    const at = document.caretPositionFromPoint(x, y);
    if (focusable && isTextField(focusable)) {
      if (focusable.selectionStart === null) { if (count > 1) focusable.select(); return; }
      const value = focusable.value;
      const offset = at && at.offsetNode === focusable ? at.offset : value.length;
      if (count === 2) focusable.setSelectionRange(...wordAt(value, offset));
      else if (count === 3 && focusable.tagName === "TEXTAREA") {
        const end = value.indexOf("\n", offset);
        focusable.setSelectionRange(value.lastIndexOf("\n", offset - 1) + 1, end === -1 ? value.length : end);
      } else if (count === 3) focusable.select();
      else if (shift && focusable === active) focusable.setSelectionRange(Math.min(focusable.selectionStart, offset), Math.max(focusable.selectionStart, offset));
      else focusable.setSelectionRange(offset, offset);
      return;
    }
    const sel = window.getSelection();
    if (!at || (focusable && !focusable.isContentEditable) || getComputedStyle(target).userSelect === "none") {
      if (!focusable) sel.removeAllRanges();
      return;
    }
    if (shift && sel.rangeCount) { sel.extend(at.offsetNode, at.offset); return; }
    sel.collapse(at.offsetNode, at.offset);
    if (count === 2 && at.offsetNode.nodeType === Node.TEXT_NODE) {
      const [a, b] = wordAt(at.offsetNode.data, at.offset);
      const range = document.createRange();
      range.setStart(at.offsetNode, a);
      range.setEnd(at.offsetNode, b);
      // Only when the point is on the word, not somewhere after the end of a line.
      if ([...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else if (count === 3) {
      const block = blockOf(target);
      if (block !== document.body && block !== document.documentElement) sel.selectAllChildren(block);
    }
  }

  const BUTTONS = { left: 0, middle: 1, right: 2 };
  const BUTTON_BITS = { left: 1, middle: 4, right: 2 };
  const CLICK_MODIFIERS = { ctrl: ["Control", 17], shift: ["Shift", 16], alt: ["Alt", 18], meta: ["Meta", 91] };

  function modifierKey(type, name, held) {
    const [key, keyCode] = CLICK_MODIFIERS[name];
    const target = deepActive() || document.body || document.documentElement;
    target.dispatchEvent(new KeyboardEvent(type, {
      key, keyCode, which: keyCode, code: key + "Left", location: 1, bubbles: true, cancelable: true, composed: true, view: window,
      ctrlKey: held.has("ctrl"), shiftKey: held.has("shift"), altKey: held.has("alt"), metaKey: held.has("meta"),
    }));
  }

  // The events of a real click at (x, y), in Firefox's order.
  function mouseClick(target, x, y, button, count, held, capture) {
    const base = {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y,
      screenX: x + window.mozInnerScreenX, screenY: y + window.mozInnerScreenY,
      ctrlKey: held.has("ctrl"), shiftKey: held.has("shift"), altKey: held.has("alt"), metaKey: held.has("meta"),
    };
    const send = (type, init, Ctor = MouseEvent, el = target) => el.dispatchEvent(new Ctor(type, Object.assign({}, base, init)));
    const pointer = (type, init, el) => send(type, Object.assign({ pointerId: 0, pointerType: "mouse", isPrimary: true }, init), PointerEvent, el);
    const code = BUTTONS[button];
    const down = { button: code, buttons: BUTTON_BITS[button] };
    const up = { button: code, buttons: 0 };

    pointerTo(target, Object.assign({}, base, { button: 0, buttons: 0 }), 0);

    const disabled = !!closestUp(target, ":disabled:not(fieldset)");
    for (let n = 1; n <= count; n++) {
      const suppressed = !pointer("pointerdown", Object.assign({ pressure: 0.5 }, down));
      const holder = capture.el;
      if (holder) pointer("gotpointercapture", Object.assign({ cancelable: false }, down), holder);
      if (disabled) {
        __claudeFocus(null);
      } else if (!suppressed && send("mousedown", Object.assign({ detail: n }, down))) {
        if (button !== "right" || !window.getSelection().toString()) pressEffects(target, x, y, n, held.has("shift"));
      }
      if (button === "right" && !disabled) pointer("contextmenu", down);
      pointer("pointerup", up, holder && !holds(holder, target) ? holder : target);
      if (holder) pointer("lostpointercapture", Object.assign({ cancelable: false }, up), holder);
      capture.el = null;
      if (disabled) continue;
      if (!suppressed) send("mouseup", Object.assign({ detail: n }, up));
      if (button !== "left") { pointer("auxclick", Object.assign({ detail: n }, up)); continue; }
      // A dispatched click runs the element's activation (link, checkbox, submit...) once.
      const notCancelled = pointer("click", Object.assign({ detail: n }, up));
      const label = labelOf(target);
      if (notCancelled && label && label.control && !label.control.matches(":disabled")) {
        __claudeFocus(label.control, { preventScroll: true, focusVisible: false });
      }
      if (n === 2) send("dblclick", Object.assign({ detail: 2 }, up));
    }
    return disabled;
  }

  // Enough of an element to find it again: tag, id or class, and its first words.
  function describe(el) {
    const mark = el.id ? "#" + el.id : el.classList[0] ? "." + el.classList[0] : "";
    const words = (el.textContent || "").trim().split(/\s+/).slice(0, 5).join(" ").slice(0, 40);
    return "<" + el.localName + mark + ">" + (words ? ' "' + words + '"' : "");
  }
  window.__claudeDescribe = describe;

  // The click goes to the element it names, also where a real one would not reach it.
  function coverNote(el, hit, x, y) {
    if (!hit || holds(el, hit) || holds(hit, el)) return undefined;
    // A styled checkbox is covered by parts of its own label.
    if (Array.from(el.labels || []).some((label) => holds(label, hit))) return undefined;
    // Something hidden or off screen is not "covered".
    const r = el.getBoundingClientRect();
    if (!el.checkVisibility({ visibilityProperty: true }) || !r.width || !r.height || x < r.left || x > r.right || y < r.top || y > r.bottom) return undefined;
    let cover = hit;
    while (!cover.id && !cover.classList.length && cover.parentElement && !holds(cover.parentElement, el)) cover = cover.parentElement;
    return "Something else covers this element: " + describe(cover) + ". The click was still sent to the element, but a real click would hit that instead.";
  }

  function clickNote(target, button, held, disabled) {
    if (disabled) return "The element is disabled, so the click did nothing.";
    const link = closestUp(target, LINK);
    if (link && (button === "middle" || (button === "left" && (held.has("ctrl") || held.has("meta") || held.has("shift"))))) {
      return "A synthetic " + (button === "middle" ? "middle" : "modified") + " click does not open a new tab or window. Use firefox_new_tab with " + link.href;
    }
    if (button === "right") return "The page received the right click, but Firefox's own context menu does not open in this mode.";
    if (button === "left" && link && link.target === "_blank") return "This link opens in a new tab. Check firefox_list_tabs; if Firefox blocked it, use firefox_new_tab with " + link.href;
    if (/^I?FRAME$/.test(target.tagName)) return "The click landed on a frame; this mode can't reach the elements inside it.";
    const control = closestUp(target, "select, input") || (labelOf(target) || {}).control;
    if (control && control.tagName === "SELECT") return "A synthetic click can't open the dropdown; use firefox_select_option.";
    if (control && control.tagName === "INPUT" && /^(file|color)$/.test(control.type)) return "A synthetic click can't open the native picker.";
    if (control && control.tagName === "INPUT" && control.type === "range") return "A synthetic click does not move a slider; set it with firefox_form_input.";
    return undefined;
  }

  async function click(p) {
    const button = p.button || "left";
    const count = p.count || 1;
    const held = new Set(p.modifiers || []);
    if (!(button in BUTTONS)) throw new Error("button must be left, right or middle.");
    if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error("count must be 1, 2 or 3.");
    for (const m of held) if (!(m in CLICK_MODIFIERS)) throw new Error("modifiers may only contain ctrl, shift, alt and meta.");

    let el = findEl(p);
    let target;
    let x, y;
    let covered;
    if (el) {
      let r = el.getBoundingClientRect();
      if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        await sleep(50);
        r = el.getBoundingClientRect();
      }
      x = (Math.max(r.left, 0) + Math.min(r.right, window.innerWidth)) / 2;
      y = (Math.max(r.top, 0) + Math.min(r.bottom, window.innerHeight)) / 2;
      // What a real click there would hit, if that is part of the element.
      const hit = deepFromPoint(x, y);
      target = hit && holds(el, hit) ? hit : el;
      covered = coverNote(el, hit, x, y);
    } else if (typeof p.x === "number" && typeof p.y === "number") {
      x = p.x; y = p.y;
      target = deepFromPoint(x, y);
      if (!target) throw new Error("No element at coordinates " + x + "," + y);
    } else {
      throw new Error("click needs a ref, selector, or x and y.");
    }
    x = Math.round(x); // real mouse events carry whole CSS pixels
    y = Math.round(y);

    const down = new Set();
    for (const m of held) { down.add(m); modifierKey("keydown", m, down); }
    // Untrusted modified clicks must not be left to do something other than a real one:
    // without this, Firefox would follow the link in this tab. First in line, because the
    // page may stop the event on its way.
    const newTab = button === "left" && (held.has("ctrl") || held.has("meta") || held.has("shift")) && closestUp(target, LINK);
    const stay = (e) => e.preventDefault();
    if (newTab) window.addEventListener("click", stay, true);
    const capture = __claudeCapture(0); // the mouse's id
    let disabled;
    try {
      disabled = mouseClick(target, x, y, button, count, held, capture);
    } finally {
      capture.restore();
      if (newTab) window.removeEventListener("click", stay, true);
    }
    for (const m of [...down].reverse()) { down.delete(m); modifierKey("keyup", m, down); }
    const note = [covered, clickNote(target, button, held, disabled)].filter(Boolean).join(" ");
    return note ? { note } : {};
  }

  function setNative(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
  }

  // A macrotask that background tabs don't slow down the way they do timers.
  const nextTask = () => new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });

  const isRich = (el) => el.isContentEditable && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);

  function editingHost(el) {
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    return el;
  }

  // The caret position after the last content of el: inside the last paragraph or list
  // item, and before the <br> that editors keep at the end of one.
  function endOf(el) {
    for (let node = el; ;) {
      let last = node.lastChild;
      // Comments and the line breaks of the HTML source are not content.
      while (last && (last.nodeType === Node.COMMENT_NODE || (last.nodeType === Node.TEXT_NODE
        && /^[ \t\r\n]*\n[ \t\r\n]*$/.test(last.data) && !/pre|break/.test(getComputedStyle(node).whiteSpace)))) {
        last = last.previousSibling;
      }
      if (!last) return [node, 0];
      if (last.nodeType === Node.TEXT_NODE) return [last, last.length];
      const at = Array.prototype.indexOf.call(node.childNodes, last);
      if (last.nodeName === "BR") return [node, at];
      if (!last.isContentEditable || /^(HR|IMG|INPUT|TEXTAREA|SELECT|IFRAME|VIDEO|AUDIO|CANVAS|EMBED|OBJECT)$/.test(last.nodeName)
        || /^(inline|contents)/.test(getComputedStyle(last).display)) return [node, at + 1];
      node = last;
    }
  }

  // Focuses, and gives pages that react to it a moment: a date picker opens in a timer and
  // would then put the old text back over what we typed.
  async function focusFor(el) {
    if (deepActive() === el) return;
    const watch = new MutationObserver(() => {});
    watch.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
    __claudeFocus(el);
    const reacted = watch.takeRecords().length;
    watch.disconnect();
    if (reacted) await sleep(50);
  }

  // execCommand, telling whether the page cancelled "beforeinput" to do the edit itself.
  function editCommand(command, value) {
    let before = null;
    const seen = (e) => { before = e; };
    window.addEventListener("beforeinput", seen, true);
    try {
      const done = document.execCommand(command, false, value);
      return { done, cancelled: !!before && before.defaultPrevented };
    } finally {
      window.removeEventListener("beforeinput", seen, true);
    }
  }

  const press = (key) => window.__claudePressKey({ key });

  // The one way into rich text, for type and form_input.
  async function typeRich(el, text, clear, atCaret) {
    const lines = text.replace(/\r\n?/g, "\n");
    const sel = window.getSelection();
    const keep = !clear && atCaret && el.contains(sel.anchorNode) && el.contains(sel.focusNode);
    const place = () => (clear ? sel.selectAllChildren(el) : sel.collapse(...endOf(el)));
    const selected = () => [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset];
    if (!keep) place();
    const wanted = selected();
    // Editors with their own selection hear of this one from "selectionchange", some only
    // after a timer of their own. A timer of ours set now fires after theirs.
    await sleep(50);
    if (!keep && selected().some((v, i) => v !== wanted[i])) { // the page moved it
      place();
      await sleep(50);
    }
    // Without the focus, execCommand would edit whatever else has the caret.
    if (deepActive() === editingHost(el) && el.contains(sel.anchorNode)) {
      // Line by line with Shift+Enter between, as trusted input types it: some editors turn
      // a "\n" inside inserted text into a space. Over a selection, the text takes its place.
      let done = true, cancelled = false;
      for (const [i, line] of lines.split("\n").entries()) {
        if (i) cancelled = (await press("shift+Enter")).cancelled || cancelled;
        if (!line && (i || !clear)) continue;
        const edit = line ? editCommand("insertText", line) : editCommand("delete");
        cancelled = edit.cancelled || cancelled;
        if (!i) done = edit.done;
        if (!done && !cancelled) break;
      }
      // Cancelled: the editor has the text, so leave the page alone.
      if (done || cancelled) return cancelled;
    }
    // Change the page directly, adding nodes so that existing formatting survives.
    const added = document.createDocumentFragment();
    lines.split("\n").forEach((line, i) => {
      if (i) added.append(document.createElement("br"));
      added.append(line);
    });
    if (clear) el.replaceChildren(added);
    else {
      const range = document.createRange();
      range.setStart(...endOf(el));
      range.insertNode(added);
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: lines, inputType: "insertText" }));
  }

  window.__claudeTypeRich = async (el, text, clear) => {
    await focusFor(editingHost(el));
    await typeRich(el, text, clear); // the caller waits before it reads the result
  };

  // ---- controls that keep their own text ----
  const CODE_EDITOR = ".monaco-editor, .CodeMirror, .cm-editor, .ace_editor";

  // A textarea that only stands in for an editor: it takes the keyboard but is not what you see.
  function standIn(el) {
    if (el.matches(".monaco-editor textarea.inputarea, textarea.ime-text-area, textarea.ace_text-input")) return true;
    if (!el.getClientRects().length) return false; // simply hidden
    // No parent at the top of a shadow root; one with "display: contents" has no box to measure.
    const tiny = (n) => { const r = n && n.getClientRects().length && n.getBoundingClientRect(); return !!r && (r.width < 8 || r.height < 8); };
    return getComputedStyle(el).opacity === "0" || tiny(el) || tiny(el.parentElement);
  }

  // The element a code editor takes the keyboard with, given it or a part of the editor.
  function codeInput(el) {
    if (el.closest(".cm-content")) return el.closest(".cm-content");
    if (el.tagName === "TEXTAREA") return standIn(el) ? el : null;
    const editor = !/^(INPUT|SELECT)$/.test(el.tagName) && el.closest(CODE_EDITOR);
    return (editor && [...editor.querySelectorAll("textarea, .cm-content")].find((n) => n.matches(".cm-content") || standIn(n))) || null;
  }

  // False when the page cancelled the paste, which is how an editor says it took it.
  // Firefox fills the event's clipboardData from "dataType" and "data".
  const paste = (el, text) => el.dispatchEvent(new ClipboardEvent("paste",
    { bubbles: true, cancelable: true, composed: true, dataType: "text/plain", data: text }));

  // Code editors take a paste themselves, and unlike typing it adds no brackets or indentation.
  async function pasteCode(el, text, clear, aimed) {
    await focusFor(el);
    // Keys and text would otherwise land somewhere else.
    if (deepActive() !== el) throw new Error("The editor could not take the focus. Try firefox_click on it first.");
    const value = text.replace(/\r\n?/g, "\n");
    const terminal = el.closest(".xterm");
    if (!terminal) { // there these keys mean something else
      if (clear) await press("ctrl+a");
      else if (aimed) await press("ctrl+End");
    }
    if (!value) { if (clear && !terminal) await press("Delete"); return; }
    // A terminal takes the paste without cancelling it.
    if (paste(el, value) && !terminal) document.execCommand("insertText", false, value);
  }

  // Date segments select themselves and take their digits from the keyboard only.
  async function pressText(el, text, clear) {
    await focusFor(el);
    if (deepActive() !== el) throw new Error("The element could not take the focus. Try firefox_click on it first.");
    if (clear) await press("Delete");
    for (const key of text) await press(key); // the page may move on to the next segment
  }

  // How to type into a control that keeps its own text; null for ordinary ones.
  window.__claudeOwnText = (el) => {
    const code = codeInput(el);
    if (code) return { el: code, type: "code editor", put: (text, clear, aimed) => pasteCode(code, text, clear, aimed) };
    if (isRich(el) && el.getAttribute("role") === "spinbutton") return { el, type: "spinbutton", put: (text, clear) => pressText(el, text, clear) };
    return null;
  };

  // One Enter event as a keyboard sends it. False when the page cancelled it.
  function enterEvent(target, type) {
    return target.dispatchEvent(new KeyboardEvent(type, {
      key: "Enter", code: "Enter", keyCode: 13, which: 13, charCode: type === "keypress" ? 13 : 0,
      bubbles: true, cancelable: true, composed: true, view: window,
    }));
  }

  // Sends what was typed. The form must go exactly once, whatever the page does with Enter.
  async function submitTyped(el) {
    const rich = isRich(el);
    const target = rich ? editingHost(el) : el;
    if (deepActive() !== target) return { note: "The element could not take the focus, so Enter was not pressed." };
    const form = el.form || el.closest("form");
    const root = el.getRootNode(); // "submit" events don't leave a shadow root
    let submitted = false;
    const seen = (e) => { if (e.target === form) submitted = true; };
    root.addEventListener("submit", seen, true);
    try {
      let note, cancelled;
      if (!rich && el.tagName !== "TEXTAREA") {
        // In a one-line field Enter does what press_key does.
        ({ note, cancelled } = await window.__claudePressKey({ key: "Enter" }));
      } else {
        // In a chat box or textarea a real Enter adds a line, so send the key and then the form.
        cancelled = !(enterEvent(target, "keydown") && enterEvent(target, "keypress"));
        await nextTask();
        enterEvent(target, "keyup");
        // Submitted: a key handler already did.
        if (!cancelled && !submitted && form) form.requestSubmit();
      }
      // Cancelled: that was the page sending it.
      if (!cancelled && !submitted) {
        note = form ? "Enter was sent, but the form was not sent. If the page did not react, look for an empty required field or click its send button."
          : "Enter was sent, but there is no form to send. If the page did not react, click its send button.";
      }
      return note ? { note } : {};
    } finally {
      root.removeEventListener("submit", seen, true);
    }
  }

  // The text goes at the end or, at the caret, takes the place of what is selected there.
  function typePlain(el, text, clear, atCaret) {
    const value = el.value;
    let start = clear ? 0 : value.length, end = value.length;
    // Some types, such as number and email, don't tell where the caret is.
    const caret = atCaret && !clear && typeof el.selectionStart === "number";
    if (caret) { start = el.selectionStart; end = el.selectionEnd; }
    setNative(el, value.slice(0, start) + text + value.slice(end));
    if (caret) { start += text.replace(/\r\n/g, "\n").length; el.setSelectionRange(start, start); }
  }

  async function type(p) {
    if (typeof p.text !== "string") throw new Error("type needs a text string.");
    const aimed = findEl(p);
    const el = aimed || deepActive();
    if (!el || el === document.body) throw new Error("No element to type into. Pass a ref or selector.");
    const own = window.__claudeOwnText(el);
    if (own) {
      own.el.scrollIntoView({ block: "center" });
      await own.put(p.text, p.clear, !!aimed);
      return p.submit ? submitTyped(own.el) : {};
    }
    el.scrollIntoView({ block: "center" });
    await focusFor(isRich(el) ? editingHost(el) : el);
    if (isRich(el)) {
      // An editor that does the edit itself may draw it later: give it that moment.
      if (await typeRich(el, p.text, p.clear, !aimed)) await sleep(50);
    } else if ("value" in el) {
      typePlain(el, p.text, p.clear, !aimed);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: p.text, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      throw new Error("That element is not a text field.");
    }
    return p.submit ? submitTyped(el) : {};
  }

  // ---- scrolling ----
  const root = () => document.scrollingElement || document.documentElement;

  function canScroll(el, axis, delta) {
    if (!delta) return false;
    const size = axis === "y" ? el.clientHeight : el.clientWidth;
    const full = axis === "y" ? el.scrollHeight : el.scrollWidth;
    const at = axis === "y" ? el.scrollTop : el.scrollLeft;
    if (full - size < 1 || (delta < 0 ? at <= 0 : at >= full - size - 1)) return false;
    const prop = axis === "y" ? "overflowY" : "overflowX";
    if (el === root()) return [el, document.body].every((n) => !n || !/hidden|clip/.test(getComputedStyle(n)[prop]));
    return el.tagName === "TEXTAREA" || /auto|scroll|overlay/.test(getComputedStyle(el)[prop]);
  }

  // el or its nearest ancestor that can move that way; null if only the page is left.
  function scrollableFrom(el, dx, dy) {
    for (; el && el !== document.body && el !== root(); el = parentOf(el)) {
      if (canScroll(el, "x", dx) || canScroll(el, "y", dy)) return el;
    }
    return null;
  }

  // Typing makes Firefox scroll to the text cursor on the next frame. In a hidden tab that
  // frame can come much later and would undo our scroll, so wait for one frame first
  // (an animation needs one to finish). background.js wakes the tab up to make it quick.
  const nextFrame = () => Promise.race([document.documentElement.animate([], 1).finished.catch(() => {}), sleep(1000)]);

  async function scroll(p) {
    const el = findEl(p);
    if (document.hidden) await nextFrame();
    if (el && p.dx === undefined && p.dy === undefined) {
      el.scrollIntoView({ block: "center" });
      return {};
    }
    const dx = typeof p.dx === "number" ? p.dx : 0;
    const dy = typeof p.dy === "number" ? p.dy : typeof p.dx === "number" ? 0 : 600;

    // Where the wheel would turn: over the element, else the middle of the screen.
    let x = window.innerWidth / 2, y = window.innerHeight / 2;
    if (el) {
      let r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        r = el.getBoundingClientRect();
      }
      x = (Math.max(r.left, 0) + Math.min(r.right, window.innerWidth)) / 2;
      y = (Math.max(r.top, 0) + Math.min(r.bottom, window.innerHeight)) / 2;
    }
    const hit = deepFromPoint(x, y) || document.body || document.documentElement;
    const over = el && !holds(el, hit) ? el : hit;

    const page = root();
    let box = el ? scrollableFrom(el, dx, dy) : null;
    if (!box && (el || canScroll(page, "x", dx) || canScroll(page, "y", dy))) box = page;
    if (!box) box = scrollableFrom(hit, dx, dy) || page;

    const before = [box.scrollLeft, box.scrollTop];
    const pageBefore = [window.scrollX, window.scrollY];
    const allowed = over.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, deltaX: dx, deltaY: dy, deltaMode: 0,
    }));
    if (allowed) box.scrollBy({ left: dx, top: dy, behavior: "instant" });
    // Measured, so scroll snapping, limits and pages that scroll on wheel show up.
    let moved = { x: Math.round(box.scrollLeft - before[0]), y: Math.round(box.scrollTop - before[1]) };
    if (!moved.x && !moved.y && box !== page) moved = { x: Math.round(window.scrollX - pageBefore[0]), y: Math.round(window.scrollY - pageBefore[1]) };
    const data = { scrolled: moved };
    if (!moved.x && !moved.y) {
      data.note = allowed ? "Nothing moved: there is nothing to scroll further in that direction here."
        : "Nothing moved: the page used the wheel itself, so a map or viewer may have zoomed or moved. Take a screenshot to see.";
    }
    return data;
  }

  function select_option(p) {
    const el = findEl(p);
    if (!el || el.tagName !== "SELECT") throw new Error("select_option needs a ref or selector pointing at a <select>.");
    const opt = Array.from(el.options).find((o) => o.value === p.value || o.text.trim() === p.value);
    if (!opt) throw new Error("No option with value or label '" + p.value + "'. Available: " + Array.from(el.options).map((o) => o.value).join(", "));
    setNative(el, opt.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return {};
  }

  // One look: background.js asks again and again, so a page change doesn't end the wait.
  function wait_for(p) {
    if (!p.selector && !p.text) throw new Error("wait_for needs a selector or text.");
    if (!p.selector) return { found: pageText(allElements()).includes(p.text) };
    try { return { found: !!query(p.selector) }; } catch (e) { throw new Error("Invalid CSS selector: " + p.selector); }
  }

  function get_text(p) {
    const max = p.maxChars || 50000;
    const all = [...allElements()];
    const text = pageText(all);
    const data = { url: location.href, title: document.title, text: text.slice(0, max) };
    const notes = [];
    if (text.length > max) {
      Object.assign(data, { truncated: true, total: text.length });
      notes.push("Only the first " + max + " of " + text.length + " characters are shown. Pass maxChars to see more.");
    }
    const frames = all.filter((el) => isFrame(el) && frameShown(el, 200, 100));
    if (frames.length) {
      const addresses = [...new Set(frames.map(frameAddress).filter(Boolean))].slice(0, 3);
      notes.push("Text inside frames is not included (" + frames.length + " on this page)."
        + (addresses.length ? " An address can be opened with firefox_new_tab: " + addresses.join(" , ") : ""));
    }
    if (notes.length) data.note = notes.join(" ");
    return data;
  }

  // Runs code in the page's own JS context. A strict page CSP blocks that.
  async function eval_js(p) {
    if (typeof p.code !== "string") throw new Error("eval_js needs a code string.");
    const w = window.wrappedJSObject;
    let json;
    try {
      let res = w.eval(p.code);
      if (res && typeof res.then === "function") {
        res = await new Promise((resolve, reject) => {
          res.then(exportFunction(resolve, window), exportFunction((e) => reject(new Error(String(e))), window));
        });
      }
      json = w.JSON.stringify(res === undefined ? null : res);
    } catch (e) {
      if (e && /CSP|Content Security|blocked/i.test(String(e.message))) {
        // Not run in this content script instead: here it could reach other sites and our own settings.
        throw new Error("This site's Content Security Policy doesn't allow running code in the page. Use the other tools instead, such as firefox_snapshot, firefox_get_text, firefox_click and firefox_form_input.");
      }
      throw new Error("Page code failed: " + (e && e.message ? e.message : String(e)));
    }
    return { result: json === undefined ? null : JSON.parse(json) };
  }

  // ---- real input (v2): where is the real cursor, and what has focus ----
  let lastPointer = null;
  let watching = false;

  function pointer_target(p) {
    const w = window.innerWidth, h = window.innerHeight;
    const out = (x, y, rect) => {
      const data = { x, y, innerWidth: w, innerHeight: h, devicePixelRatio: window.devicePixelRatio };
      if (rect) data.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      return data;
    };
    const el = findEl(p);
    if (el) {
      let r = el.getBoundingClientRect();
      if (!p.noScroll && (r.left < 0 || r.top < 0 || r.right > w || r.bottom > h)) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        r = el.getBoundingClientRect();
      }
      if (r.width === 0 || r.height === 0) throw new Error("The target element has no visible size.");
      // Centre of the part of the element that is inside the viewport.
      const left = Math.max(r.left, 0), right = Math.min(r.right, w);
      const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, h);
      if (right <= left || bottom <= top) throw new Error("The target element is outside the visible area.");
      return out((left + right) / 2, (top + bottom) / 2, r);
    }
    if (typeof p.x === "number" && typeof p.y === "number") {
      if (p.x < 0 || p.y < 0 || p.x >= w || p.y >= h) {
        throw new Error("Coordinates " + p.x + "," + p.y + " are outside the " + w + "x" + h + " viewport.");
      }
      return out(p.x, p.y);
    }
    return out(w / 2, h / 2);
  }

  function recordPointer(e) {
    lastPointer = { clientX: e.clientX, clientY: e.clientY, isTrusted: e.isTrusted };
  }

  function pointer_watch() {
    if (!watching) {
      for (const t of ["mousemove", "pointermove", "mousedown"]) window.addEventListener(t, recordPointer, true);
      watching = true;
    }
    lastPointer = null;
    return {};
  }

  function pointer_last(p) {
    if (!lastPointer) return { seen: false };
    const data = Object.assign({ seen: true }, lastPointer);
    const target = findEl(p);
    if (target) {
      const hit = deepFromPoint(lastPointer.clientX, lastPointer.clientY);
      data.onTarget = !!hit && holds(target, hit);
    }
    return data;
  }

  // Modifiers don't count, so one typed character is exactly one keydown.
  const MODIFIER_KEYS = ["Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "CapsLock"];
  let keyCount = 0;
  let watchingKeys = false;

  function recordKey(e) {
    if (e.isTrusted && !MODIFIER_KEYS.includes(e.key)) keyCount++;
  }

  function key_watch() {
    if (!watchingKeys) {
      window.addEventListener("keydown", recordKey, true);
      watchingKeys = true;
    }
    keyCount = 0;
    return {};
  }

  // null = this document was never watched (the page changed since key_watch).
  function key_count() {
    return { trusted: watchingKeys ? keyCount : null };
  }

  function focus_state() {
    const el = deepActive();
    const editable = !!el && (el.isContentEditable
      || (el.tagName === "TEXTAREA" && !el.readOnly && !el.disabled)
      || (el.tagName === "INPUT" && !el.readOnly && !el.disabled
        && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/.test(el.type)));
    const data = { docHasFocus: document.hasFocus(), activeIsEditable: editable };
    const ref = el && el.getAttribute("data-claude-ref");
    if (ref) data.activeRef = ref;
    return data;
  }

  __claudeRegister({ pointer_target, pointer_watch, pointer_last, key_watch, key_count, focus_state, snapshot, click, type, scroll, select_option, wait_for, get_text, eval_js });

  browser.runtime.onMessage.addListener((msg) => {
    const h = __claudeHandlers[msg && msg.cmd];
    if (!h) return undefined;
    // The host the permission check approved: the tab may have navigated since.
    const host = msg.params && msg.params.claudeHost;
    if (typeof host === "string" && host !== location.host) {
      return Promise.resolve({ ok: false, error: "The tab moved to another site before this could run. Try again." });
    }
    // Tells background.js that the command has arrived: sending it again could now do it twice.
    if (msg.id) browser.runtime.sendMessage({ claudeHeard: msg.id }).catch(() => {});
    return (async () => {
      try { return { ok: true, data: await h(msg.params || {}) }; }
      catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
    })();
  });
})();
