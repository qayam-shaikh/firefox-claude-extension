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

  function accessibleName(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.innerText : ""; }).join(" ").trim();
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => l.innerText).join(" ").trim();
      if (t) return t;
    }
    const tag = el.tagName.toLowerCase();
    if (tag !== "select" && tag !== "textarea" && !(tag === "input" && !/^(button|submit|reset)$/.test(el.type))) {
      const t = (el.innerText || "").trim().replace(/\s+/g, " ");
      if (t) return t.slice(0, 120);
    }
    if (tag === "input" && /^(button|submit|reset)$/.test(el.type) && el.value) return el.value;
    return (el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "").trim();
  }

  const SELECTOR = "a[href], button, input, select, textarea, summary, [role], [onclick], [contenteditable]:not([contenteditable=false]), [tabindex]:not([tabindex='-1'])";

  function snapshot(p) {
    const max = p.maxItems || 300;
    const elements = [];
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (elements.length >= max) break;
      if (el.tagName === "INPUT" && el.type === "hidden") continue;
      if (!isVisible(el)) continue;
      let ref = el.getAttribute("data-claude-ref");
      if (!ref) { ref = "e" + (++refCounter); el.setAttribute("data-claude-ref", ref); }
      const item = {
        ref,
        role: el.getAttribute("role") || (el.tagName === "A" ? "link" : el.tagName.toLowerCase()),
        tag: el.tagName.toLowerCase(),
        name: accessibleName(el),
      };
      if ("value" in el && el.type !== "password" && el.value !== "") item.value = String(el.value).slice(0, 200);
      if (el.href) item.href = el.href;
      elements.push(item);
    }
    return { url: location.href, title: document.title, elements };
  }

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

  function fire(el, type, init, Ctor) {
    el.dispatchEvent(new (Ctor || MouseEvent)(type, Object.assign({ bubbles: true, cancelable: true, view: window }, init)));
  }

  async function click(p) {
    let el = findEl(p);
    let x, y;
    if (el) {
      el.scrollIntoView({ block: "center", inline: "center" });
      await sleep(50);
      const r = el.getBoundingClientRect();
      x = r.left + r.width / 2; y = r.top + r.height / 2;
    } else if (typeof p.x === "number" && typeof p.y === "number") {
      x = p.x; y = p.y;
      el = document.elementFromPoint(x, y);
      if (!el) throw new Error("No element at coordinates " + x + "," + y);
    } else {
      throw new Error("click needs a ref, selector, or x and y.");
    }
    const init = { clientX: x, clientY: y, button: 0 };
    fire(el, "pointerover", init, PointerEvent);
    fire(el, "pointerdown", init, PointerEvent);
    fire(el, "mousedown", init);
    if (el.focus) el.focus();
    fire(el, "pointerup", init, PointerEvent);
    fire(el, "mouseup", init);
    el.click();
    return {};
  }

  function setNative(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
  }

  function pressKey(target, key) {
    const init = { key, code: key.length === 1 ? "Key" + key.toUpperCase() : key, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  async function type(p) {
    if (typeof p.text !== "string") throw new Error("type needs a text string.");
    const el = findEl(p) || document.activeElement;
    if (!el || el === document.body) throw new Error("No element to type into. Pass a ref or selector.");
    el.scrollIntoView({ block: "center" });
    el.focus();
    if (el.isContentEditable) {
      if (p.clear) { document.execCommand("selectAll", false, null); document.execCommand("delete", false, null); }
      if (!document.execCommand("insertText", false, p.text)) {
        el.textContent = (p.clear ? "" : el.textContent) + p.text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: p.text, inputType: "insertText" }));
      }
    } else if ("value" in el) {
      setNative(el, p.clear ? p.text : el.value + p.text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: p.text, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      throw new Error("That element is not a text field.");
    }
    if (p.submit) {
      pressKey(el, "Enter");
      const form = el.form || el.closest("form");
      if (form) { await sleep(50); if (form.requestSubmit) form.requestSubmit(); else form.submit(); }
    }
    return {};
  }

  function press_key(p) {
    if (!p.key) throw new Error("press_key needs a key.");
    pressKey(document.activeElement || document.body, p.key);
    return {};
  }

  function scroll(p) {
    const el = findEl(p);
    if (el) el.scrollIntoView({ block: "center" });
    else window.scrollBy({ top: typeof p.dy === "number" ? p.dy : 600, behavior: "instant" });
    return {};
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

  async function wait_for(p) {
    if (!p.selector && !p.text) throw new Error("wait_for needs a selector or text.");
    const end = Date.now() + (p.timeoutMs || 10000);
    do {
      let found = false;
      if (p.selector) {
        try { found = !!document.querySelector(p.selector); } catch (e) { throw new Error("Invalid CSS selector: " + p.selector); }
      } else {
        found = document.body && document.body.innerText.includes(p.text);
      }
      if (found) return { found: true };
      await sleep(200);
    } while (Date.now() < end);
    return { found: false };
  }

  function get_text(p) {
    const max = p.maxChars || 50000;
    return { url: location.href, title: document.title, text: (document.body ? document.body.innerText : "").slice(0, max) };
  }

  // Runs code in the page's own JS context via wrappedJSObject.eval, which is
  // not subject to the page's CSP in Firefox. Falls back to an inline <script>
  // element, which a strict page CSP may block (then we return a clear error).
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
        throw new Error("The page's Content Security Policy blocked running code in the page.");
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
      const hit = document.elementFromPoint(lastPointer.clientX, lastPointer.clientY);
      data.onTarget = !!hit && (hit === target || target.contains(hit));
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
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    const editable = !!el && (el.isContentEditable
      || (el.tagName === "TEXTAREA" && !el.readOnly && !el.disabled)
      || (el.tagName === "INPUT" && !el.readOnly && !el.disabled
        && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/.test(el.type)));
    const data = { docHasFocus: document.hasFocus(), activeIsEditable: editable };
    const ref = el && el.getAttribute("data-claude-ref");
    if (ref) data.activeRef = ref;
    return data;
  }

  __claudeRegister({ pointer_target, pointer_watch, pointer_last, key_watch, key_count, focus_state, snapshot, click, type, press_key, scroll, select_option, wait_for, get_text, eval_js });

  browser.runtime.onMessage.addListener((msg) => {
    const h = __claudeHandlers[msg && msg.cmd];
    if (!h) return undefined;
    // The host the permission check approved: the tab may have navigated since.
    const host = msg.params && msg.params.claudeHost;
    if (typeof host === "string" && host !== location.host) {
      return Promise.resolve({ ok: false, error: "The tab moved to another site before this could run. Try again." });
    }
    return (async () => {
      try { return { ok: true, data: await h(msg.params || {}) }; }
      catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
    })();
  });
})();
