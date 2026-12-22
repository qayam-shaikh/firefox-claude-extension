"use strict";
// press_key without trusted input. Browsers run a key's default action only for real
// input, so after dispatching the events we perform that action ourselves. The reference
// is what Firefox does for a real key press (test-e2e/features/input.mjs compares both).
(function () {
  if (window.__claudeKeysInjected) return;
  window.__claudeKeysInjected = true;

  // ---- parsing (same names as keyActions() in server/tools/input.js) ----
  const own = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

  const MODIFIERS = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", meta: "meta", super: "meta", cmd: "meta" };
  const MODIFIER_KEYS = {
    ctrl: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
    shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
    alt: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
    meta: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
  };

  const NAMED = {};
  function named(names, key, keyCode, code = key) {
    for (const n of names.split(" ")) NAMED[n] = { key, code, keyCode };
  }
  named("enter return", "Enter", 13);
  named("escape esc", "Escape", 27);
  named("tab", "Tab", 9);
  named("backspace", "Backspace", 8);
  named("delete del", "Delete", 46);
  named("insert", "Insert", 45);
  named("arrowleft left", "ArrowLeft", 37);
  named("arrowup up", "ArrowUp", 38);
  named("arrowright right", "ArrowRight", 39);
  named("arrowdown down", "ArrowDown", 40);
  named("pageup", "PageUp", 33);
  named("pagedown", "PageDown", 34);
  named("end", "End", 35);
  named("home", "Home", 36);
  for (let i = 1; i <= 12; i++) named("f" + i, "F" + i, 111 + i);

  // US layout, with Firefox's key codes: [code, keyCode, plain, shifted]
  const PUNCTUATION = [
    ["Semicolon", 59, ";", ":"], ["Equal", 61, "=", "+"], ["Comma", 188, ",", "<"], ["Minus", 173, "-", "_"],
    ["Period", 190, ".", ">"], ["Slash", 191, "/", "?"], ["Backquote", 192, "`", "~"], ["BracketLeft", 219, "[", "{"],
    ["Backslash", 220, "\\", "|"], ["BracketRight", 221, "]", "}"], ["Quote", 222, "'", "\""],
  ];
  const SHIFTED_DIGITS = ")!@#$%^&*(";

  function characterKey(ch, shift) {
    if (ch === " ") return { key: " ", code: "Space", keyCode: 32, char: true };
    if (/^[a-z]$/i.test(ch)) {
      const up = ch.toUpperCase();
      return { key: shift ? up : ch, code: "Key" + up, keyCode: up.charCodeAt(0), char: true };
    }
    const digit = /^[0-9]$/.test(ch) ? Number(ch) : SHIFTED_DIGITS.indexOf(ch);
    if (digit >= 0 && ch.length === 1) {
      return { key: shift ? SHIFTED_DIGITS[digit] : ch, code: "Digit" + digit, keyCode: 48 + digit, char: true };
    }
    const p = PUNCTUATION.find((row) => row[2] === ch || row[3] === ch);
    if (p) return { key: shift ? p[3] : ch, code: p[0], keyCode: p[1], char: true };
    return { key: ch, code: "", keyCode: 0, char: true };
  }

  // "ctrl+a" -> { mods: ["ctrl"], main: { key, code, keyCode, char } | null, modifier }
  function parseKey(combo) {
    const parts = combo === "+" ? ["+"] : combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
    const name = parts.pop();
    const mods = parts.map((part) => {
      const m = own(MODIFIERS, part.toLowerCase());
      if (!m) throw new Error("Unknown modifier \"" + part + "\". Use ctrl, shift, alt or meta.");
      return m;
    });
    const modifier = own(MODIFIERS, name.toLowerCase());
    if (modifier) return { mods: [...new Set([...mods, modifier])], main: null };
    const special = name.toLowerCase() === "space" ? characterKey(" ") : own(NAMED, name.toLowerCase());
    if (special) return { mods: [...new Set(mods)], main: special };
    if ([...new Intl.Segmenter().segment(name)].length !== 1) {
      throw new Error("Unknown key \"" + name + "\". Use a single character or a name like Enter, Escape, Tab, ArrowDown, F5.");
    }
    return { mods: [...new Set(mods)], main: characterKey(name, mods.includes("shift")) };
  }

  // ---- page helpers ----
  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el || document.body || document.documentElement;
  }
  const isPage = (el) => !el || el === document.body || el === document.documentElement;
  const tag = (el) => (el && el.tagName) || "";
  const TEXT_INPUT = /^(text|search|url|tel|password|email|number)$/;
  const isTextControl = (el) => tag(el) === "TEXTAREA" || (tag(el) === "INPUT" && TEXT_INPUT.test(el.type));
  const isRich = (el) => !!el && el.isContentEditable && !isTextControl(el) && tag(el) !== "INPUT";
  const locked = (el) => el.matches(":disabled") || el.readOnly === true;

  // The next element up, the way events travel: through slots and out of shadow roots.
  const up = (node) => node.assignedSlot || node.parentElement || node.getRootNode().host || null;

  // Like document.querySelectorAll, but also inside components.
  function deepAll(selector, root = document) {
    const inner = [...root.querySelectorAll("*")].filter((el) => el.shadowRoot);
    return [...root.querySelectorAll(selector), ...inner.flatMap((el) => deepAll(selector, el.shadowRoot))];
  }

  // The open modal dialog that the focus is in, else the last one.
  function topDialog() {
    for (let n = deepActive(); n; n = up(n)) if (n.matches("dialog:modal")) return n;
    return deepAll("dialog:modal").pop();
  }

  // A macrotask that background tabs don't slow down the way they do timers.
  const nextTask = () => new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });

  function emit(type, key, mods, target = deepActive()) {
    const charCode = type === "keypress" ? (key.key === "Enter" ? 13 : key.key.codePointAt(0)) : 0;
    return target.dispatchEvent(new KeyboardEvent(type, {
      key: key.key,
      code: key.code,
      keyCode: type === "keypress" ? charCode : key.keyCode,
      which: type === "keypress" ? charCode : key.keyCode,
      charCode,
      location: key.location || 0,
      ctrlKey: mods.has("ctrl"),
      shiftKey: mods.has("shift"),
      altKey: mods.has("alt"),
      metaKey: mods.has("meta"),
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
    }));
  }

  const inputEvent = (el, type, inputType, data) => el.dispatchEvent(new InputEvent(type, {
    bubbles: true, composed: true, cancelable: type === "beforeinput", inputType, data,
  }));

  function setValue(el, value) {
    const proto = tag(el) === "TEXTAREA" ? HTMLTextAreaElement.prototype
      : tag(el) === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  // input + change, as Firefox sends after it changed a control's value itself.
  function changed(el) {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Edits go through execCommand: beforeinput/input, undo history and framework value
  // trackers then behave as they do for typing.
  const exec = (command, value) => document.execCommand(command, false, value === undefined ? null : value);

  // ---- words and lines in a text value ----
  const SPACE = /\s/;
  const WORD = /[\p{L}\p{N}\p{M}_]/u;
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
  const classOf = (c) => (SPACE.test(c) ? "space" : CJK.test(c) ? "cjk" : WORD.test(c) ? "word" : "punct");

  // Where ctrl+arrow lands, following Firefox on Linux.
  function wordBoundary(text, from, step) {
    let i = from;
    const at = () => (step > 0 ? text[i] : text[i - 1]);
    const is = (cls) => at() !== undefined && classOf(at()) === cls;
    const skip = (cls) => { const start = i; while (is(cls)) i += step; return i !== start; };
    const skipWord = () => (is("cjk") ? skip("cjk") : skip("word"));
    skip("space");
    const punct = skip("punct");
    if (!skipWord() && punct && skip("space")) skipWord();
    if (step > 0) skip("punct");
    return i;
  }

  const lineStart = (v, i) => v.lastIndexOf("\n", i - 1) + 1;
  const lineEnd = (v, i) => { const n = v.indexOf("\n", i); return n === -1 ? v.length : n; };

  function charStep(text, from, step) {
    const bounds = [...new Intl.Segmenter().segment(text)].map((s) => s.index).concat(text.length);
    if (step > 0) return bounds.find((b) => b > from) ?? text.length;
    return bounds.filter((b) => b < from).pop() ?? 0;
  }

  // Up/Down keep the column they started from while pressed repeatedly.
  const columns = new WeakMap();

  function verticalTarget(el, from, lines) {
    const v = el.value;
    const memory = columns.get(el);
    const column = memory && memory.at === from ? memory.column : from - lineStart(v, from);
    let start = lineStart(v, from);
    for (let n = 0; n < Math.abs(lines); n++) {
      if (lines < 0) {
        if (start === 0) return { at: 0, column };
        start = lineStart(v, start - 1);
      } else {
        const end = lineEnd(v, start);
        if (end === v.length) return { at: v.length, column };
        start = end + 1;
      }
    }
    return { at: Math.min(start + column, lineEnd(v, start)), column };
  }

  function visibleLines(el) {
    const style = getComputedStyle(el);
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
    return Math.max(1, Math.floor(el.clientHeight / line) - 1);
  }

  // Caret keys in input/textarea. email and number inputs have no selection API.
  function moveCaret(el, key, mods) {
    if (el.selectionStart === null) return false;
    const v = el.value;
    const extend = mods.has("shift"), ctrl = mods.has("ctrl");
    const start = el.selectionStart, end = el.selectionEnd;
    const backward = el.selectionDirection === "backward";
    const anchor = backward ? end : start;
    let focus = backward ? start : end;
    const multi = tag(el) === "TEXTAREA";
    const selected = start !== end;
    let column;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const step = key === "ArrowLeft" ? -1 : 1;
      if (ctrl) focus = wordBoundary(v, focus, step);
      else if (selected && !extend) focus = step < 0 ? start : end;
      else focus = charStep(v, focus, step);
    } else if (key === "Home") {
      focus = ctrl || !multi ? 0 : lineStart(v, focus);
    } else if (key === "End") {
      focus = ctrl || !multi ? v.length : lineEnd(v, focus);
    } else {
      const down = key === "ArrowDown" || key === "PageDown";
      if (!multi) focus = down ? v.length : 0;
      else {
        const lines = key.startsWith("Page") ? visibleLines(el) : 1;
        const to = verticalTarget(el, focus, down ? lines : -lines);
        focus = to.at;
        column = to.column;
      }
    }
    if (!extend) el.setSelectionRange(focus, focus);
    else el.setSelectionRange(Math.min(anchor, focus), Math.max(anchor, focus), focus < anchor ? "backward" : "forward");
    if (column !== undefined) columns.set(el, { at: focus, column });
    return true;
  }

  // In a background tab a focused editable can be without a caret, and edits would do nothing.
  function ensureCaret(el) {
    const sel = window.getSelection();
    if (sel.rangeCount && editingHost(el).contains(sel.anchorNode)) return;
    sel.collapse(editingHost(el), 0);
  }

  function moveRichCaret(key, mods) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return false;
    const ctrl = mods.has("ctrl");
    const alter = mods.has("shift") ? "extend" : "move";
    const back = key === "ArrowLeft" || key === "ArrowUp" || key === "Home";
    if (ctrl && (key === "Home" || key === "End")) {
      const host = editingHost(deepActive());
      const range = document.createRange();
      range.selectNodeContents(host);
      const node = back ? range.startContainer : range.endContainer;
      const offset = back ? range.startOffset : range.endOffset;
      if (alter === "extend") sel.extend(node, offset); else sel.collapse(node, offset);
      return true;
    }
    const granularity = key === "Home" || key === "End" ? "lineboundary"
      : key === "ArrowUp" || key === "ArrowDown" ? "line" : ctrl ? "word" : "character";
    if (alter === "move" && !sel.isCollapsed && granularity === "character") {
      if (back) sel.collapseToStart(); else sel.collapseToEnd();
      return true;
    }
    const direction = key === "ArrowLeft" ? "left" : key === "ArrowRight" ? "right" : back ? "backward" : "forward";
    sel.modify(alter, direction, granularity);
    return true;
  }

  // PageUp/PageDown also carry the caret a screenful of lines.
  function pageRichCaret(el, key, mods) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const host = editingHost(el);
    const alter = mods.has("shift") ? "extend" : "move";
    const direction = key === "PageDown" ? "forward" : "backward";
    const lines = Math.max(1, Math.floor(window.innerHeight / (fontHeight(host) || 16)));
    for (let i = 0; i < lines; i++) {
      const node = sel.focusNode, offset = sel.focusOffset;
      sel.modify(alter, direction, "line");
      if (!host.contains(sel.focusNode)) { // left the editable: stay at its edge
        if (alter === "extend") sel.extend(node, offset); else sel.collapse(node, offset);
        break;
      }
      if (sel.focusNode === node && sel.focusOffset === offset) break;
    }
  }

  function editingHost(el) {
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    return el;
  }

  // Backspace/Delete. Returns a note when it could not do what a keyboard would.
  function erase(el, forward, mods) {
    if (!isTextControl(el) && !isRich(el)) return undefined; // nothing to delete, as with a real key
    if (locked(el)) return "The field is read-only or disabled, so nothing was deleted.";
    const command = forward ? "forwardDelete" : "delete";
    let note;
    if (mods.has("ctrl")) {
      if (isRich(el)) {
        const sel = window.getSelection();
        if (sel.isCollapsed) sel.modify("extend", forward ? "forward" : "backward", "word");
      } else if (el.selectionStart === null) {
        note = "This field type has no caret access, so one character was deleted instead of a word.";
      } else if (el.selectionStart === el.selectionEnd) {
        const from = el.selectionStart;
        const to = wordBoundary(el.value, from, forward ? 1 : -1);
        el.setSelectionRange(Math.min(from, to), Math.max(from, to));
      }
    }
    exec(command);
    return note;
  }

  function insert(el, ch) {
    if (locked(el)) return "The field is read-only or disabled, so nothing was typed.";
    if (!exec("insertText", ch)) return "Firefox did not insert the text. Use firefox_type instead.";
    return undefined;
  }

  // ---- scrolling ----
  const canvas = document.createElement("canvas").getContext("2d");

  function fontHeight(el) {
    const s = getComputedStyle(el);
    canvas.font = s.fontStyle + " " + s.fontWeight + " " + s.fontSize + " " + s.fontFamily;
    const m = canvas.measureText("x");
    return Math.round(m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) || Math.round(parseFloat(s.fontSize) * 1.2);
  }

  function canScroll(el, axis, dir) {
    const root = document.scrollingElement || document.documentElement;
    const size = axis === "y" ? el.clientHeight : el.clientWidth;
    const full = axis === "y" ? el.scrollHeight : el.scrollWidth;
    const at = axis === "y" ? el.scrollTop : el.scrollLeft;
    if (full - size < 1 || (dir < 0 ? at <= 0 : at >= full - size - 1)) return false;
    const prop = axis === "y" ? "overflowY" : "overflowX";
    if (el === root) {
      return [el, document.body].every((n) => !n || !/hidden|clip/.test(getComputedStyle(n)[prop]));
    }
    return tag(el) === "TEXTAREA" || /auto|scroll|overlay/.test(getComputedStyle(el)[prop]);
  }

  function scroller(from, axis, dir) {
    const root = document.scrollingElement || document.documentElement;
    for (let el = from; el && el !== document.body && el !== root; el = el.parentElement || (el.getRootNode().host || null)) {
      if (canScroll(el, axis, dir)) return el;
    }
    return canScroll(root, axis, dir) ? root : null;
  }

  function scrollKey(from, key, mods) {
    const axis = key === "ArrowLeft" || key === "ArrowRight" ? "x" : "y";
    const dir = /^(ArrowUp|ArrowLeft|PageUp|Home)$/.test(key) || (key === " " && mods.has("shift")) ? -1 : 1;
    const el = scroller(from, axis, dir);
    if (!el) return;
    const line = fontHeight(el);
    const height = el.clientHeight;
    let amount;
    if (key === "Home" || key === "End") amount = el.scrollHeight;
    else if (axis === "x") amount = 50;
    else if (key.startsWith("Arrow")) amount = 3 * line;
    else amount = height - Math.min(Math.floor(height / 10), 2 * line);
    el.scrollBy({ [axis === "x" ? "left" : "top"]: dir * amount, behavior: "instant" });
  }

  // ---- focus navigation ----
  const FOCUSABLE = "a[href], area[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable], audio[controls], video[controls]";

  function tabStop(el) {
    if (!el.matches(FOCUSABLE)) return isScrollStop(el);
    if (el.matches(":disabled") || (tag(el) === "INPUT" && el.type === "hidden")) return false;
    if (tag(el) === "SUMMARY" && !el.hasAttribute("tabindex")) {
      const details = el.parentElement;
      if (tag(details) !== "DETAILS" || details.querySelector(":scope > summary") !== el) return false;
    }
    if (el.hasAttribute("contenteditable") && !el.isContentEditable && !el.hasAttribute("tabindex")
      && !el.matches("a[href], button, input, select, textarea")) return false;
    return true;
  }

  // Firefox also stops on scroll containers that have nothing focusable inside.
  function isScrollStop(el) {
    if (el === document.body || el === document.documentElement) return false;
    if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) return false;
    if (!el.clientHeight || el.querySelector(FOCUSABLE)) return false;
    const s = getComputedStyle(el);
    return /auto|scroll/.test(s.overflowY) || /auto|scroll/.test(s.overflowX);
  }

  const shown = (el) => (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0);

  // The elements of one tab-order scope (document, shadow root or slot), in the order Tab visits them.
  function tabOrder(nodes) {
    const items = [];
    const walk = (el) => {
      if (el.hasAttribute("inert")) return;
      const index = el.hasAttribute("tabindex") ? el.tabIndex : 0;
      const scope = el.shadowRoot ? el.shadowRoot.children : tag(el) === "SLOT" && el.assignedElements().length ? el.assignedElements() : null;
      const stop = tabStop(el) && index >= 0 && shown(el);
      if (scope) {
        if (index >= 0) items.push({ index, list: [...(stop && !el.shadowRoot?.delegatesFocus ? [el] : []), ...tabOrder(scope)] });
        return;
      }
      if (stop) items.push({ index, list: [el] });
      for (const child of el.children) walk(child);
    };
    for (const node of nodes) walk(node);
    const positive = items.filter((i) => i.index > 0).sort((a, b) => a.index - b.index);
    return [...positive, ...items.filter((i) => i.index === 0)].flatMap((i) => i.list);
  }

  // A radio group is one stop: the checked button, else the first.
  function radioStops(list, current) {
    const group = (el) => (tag(el) === "INPUT" && el.type === "radio" && el.name ? el : null);
    const same = (a, b) => a.name === b.name && a.form === b.form && a.getRootNode() === b.getRootNode();
    return list.filter((el) => {
      if (!group(el) || el === current) return true;
      if (current && group(current) && same(el, current)) return false;
      const members = list.filter((o) => group(o) && same(el, o));
      const chosen = members.find((o) => o.checked) || members[0];
      return el === chosen;
    });
  }

  // From somewhere that isn't a stop, Firefox goes to the nearest one in document order.
  function neighbour(list, from, back) {
    // Shadow content is compared through its host.
    const outer = (el) => { while (el.getRootNode() !== from.getRootNode() && el.getRootNode().host) el = el.getRootNode().host; return el; };
    const following = (a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
    const sorted = [...list].sort((a, b) => (following(outer(a), outer(b)) || following(a, b) ? -1 : 1));
    const after = (el) => following(from, outer(el));
    return back ? sorted.filter((el) => !after(el) && !from.contains(el)).pop() : sorted.find(after);
  }

  function moveFocus(back) {
    const active = deepActive();
    const modal = topDialog();
    let list = tabOrder(modal ? [modal] : [document.documentElement]);
    list = radioStops(list, isPage(active) ? null : active);
    if (!list.length) return;
    // Where to start: the focused element, else where the last click put the caret.
    const from = isPage(active) ? window.getSelection().anchorNode : active;
    let next;
    const at = list.indexOf(from);
    if (at !== -1) next = list[at + (back ? -1 : 1)];
    else if (from && !isPage(from)) next = neighbour(list, from, back);
    else next = back ? list[list.length - 1] : list[0];
    if (!next) {
      // Past the last stop a real keyboard moves to the browser's own toolbar.
      __claudeFocus(null);
      window.getSelection().removeAllRanges();
      return;
    }
    __claudeFocus(next, { focusVisible: true });
    if (tag(next) === "INPUT" && TEXT_INPUT.test(next.type)) next.select();
  }

  // ---- Enter, space, arrows on controls ----
  const isButtonInput = (el) => tag(el) === "INPUT" && /^(button|submit|reset|image|file|color)$/.test(el.type);
  const BLOCKS_SUBMIT = /^(text|search|url|tel|email|password|date|month|week|time|datetime-local|number)$/;

  // HTML "implicit submission".
  function implicitSubmit(input) {
    const form = input.form;
    if (!form) return;
    const controls = [...form.getRootNode().querySelectorAll("button, input")].filter((c) => c.form === form);
    const button = controls.find((c) => (tag(c) === "BUTTON" ? c.type === "submit" : c.type === "submit" || c.type === "image"));
    if (button) {
      if (!button.matches(":disabled")) button.click();
      return;
    }
    if (controls.filter((c) => tag(c) === "INPUT" && BLOCKS_SUBMIT.test(c.type)).length > 1) return;
    form.requestSubmit();
  }

  // Firefox sends "change" before submitting. It already tracks edits made with
  // execCommand and sends it on blur, so blur and refocus to have it do that now.
  function commit(el) {
    const start = el.selectionStart, end = el.selectionEnd;
    const hold = (e) => e.stopImmediatePropagation();
    const types = ["blur", "focus", "focusin", "focusout"];
    for (const t of types) window.addEventListener(t, hold, true);
    __claudeFocus(null);
    __claudeFocus(el, { preventScroll: true });
    for (const t of types) window.removeEventListener(t, hold, true);
    if (start !== null && start !== undefined) el.setSelectionRange(start, end);
  }

  function enter(el, mods) {
    const t = tag(el);
    if (t === "TEXTAREA" || isRich(el)) {
      if (locked(el)) return undefined;
      if (mods.has("ctrl")) return undefined;
      exec(t === "TEXTAREA" || mods.has("shift") ? "insertLineBreak" : "insertParagraph");
      return undefined;
    }
    // Firefox follows a link on the Enter keypress by itself, even a synthetic one.
    if (t === "A" && el.hasAttribute("href")) {
      if (mods.has("ctrl") || mods.has("shift")) return "A synthetic key press does not open a new tab or window; use firefox_new_tab with " + el.href;
      return undefined;
    }
    if (t === "BUTTON" || t === "SUMMARY" || isButtonInput(el)) {
      el.click();
      if (t === "INPUT" && /^(file|color)$/.test(el.type)) return "A synthetic key press can't open the native picker.";
      return undefined;
    }
    if (t === "SELECT") return "A synthetic key press can't open the dropdown; use firefox_select_option.";
    if (t === "INPUT") {
      if (!mods.has("ctrl") && TEXT_INPUT.test(el.type) && !inputEvent(el, "beforeinput", "insertLineBreak", null)) return undefined;
      commit(el);
      implicitSubmit(el);
    }
    return undefined;
  }

  function spaceActivates(el) {
    const t = tag(el);
    return t === "BUTTON" || t === "SUMMARY" || (t === "INPUT" && (isButtonInput(el) || el.type === "checkbox" || el.type === "radio"));
  }

  function radioArrow(el, key) {
    const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
    const group = [...el.getRootNode().querySelectorAll("input[type=radio]")]
      .filter((r) => r.name === el.name && r.form === el.form && !r.matches(":disabled") && shown(r));
    const next = el.name ? group[(group.indexOf(el) + step + group.length) % group.length] : null;
    if (!next || next === el) return;
    __claudeFocus(next, { focusVisible: true });
    next.click();
  }

  function selectKey(el, key) {
    const usable = [...el.options].map((o, i) => ({ o, i })).filter(({ o }) => !o.matches(":disabled")).map(({ i }) => i);
    if (!usable.length) return;
    const now = el.selectedIndex;
    let next;
    if (key === "Home") next = usable[0];
    else if (key === "End") next = usable[usable.length - 1];
    else {
      const down = key === "ArrowDown" || key === "ArrowRight" || key === "PageDown";
      const count = key.startsWith("Page") ? Math.max(1, (el.size || 20) - 1) : 1;
      const rest = down ? usable.filter((i) => i > now) : usable.filter((i) => i < now).reverse();
      next = rest.length ? rest[Math.min(count, rest.length) - 1] : now;
    }
    if (next === now) return;
    el.selectedIndex = next;
    changed(el);
  }

  // The sum without the noise of binary fractions (1.1 - 1 = 0.10000000000000009).
  const sum = (a, b) => Number((a + b).toFixed(10));

  function rangeKey(el, key) {
    const min = el.min === "" ? 0 : Number(el.min);
    const max = el.max === "" ? 100 : Number(el.max);
    const step = Number(el.step) > 0 ? Number(el.step) : 1; // step="any" too
    const page = Math.max(step, (max - min) / 10);
    const right = getComputedStyle(el).direction === "rtl" ? -step : step;
    const by = { ArrowUp: step, ArrowDown: -step, ArrowRight: right, ArrowLeft: -right, PageUp: page, PageDown: -page };
    const before = el.value;
    // Firefox keeps the value inside the range and on a step.
    setValue(el, String(key === "Home" ? min : key === "End" ? max : sum(Number(before), by[key])));
    if (el.value !== before) changed(el);
  }

  // stepUp() and stepDown() refuse step="any". There Firefox's own keys move by 1, up to the
  // last whole step before the maximum.
  function stepBy(el, by) {
    if (el.step.trim().toLowerCase() !== "any") { if (by > 0) el.stepUp(); else el.stepDown(); return; }
    const now = Number(el.value);
    const min = el.min === "" ? -Infinity : Number(el.min);
    let max = el.max === "" ? Infinity : Number(el.max);
    if (max !== Infinity) {
      const steps = max - (el.min === "" ? Number(el.defaultValue) : min);
      max = sum(max, Math.floor(steps) - steps);
    }
    if (by > 0 ? now >= max : now <= min) return;
    setValue(el, String(Math.min(max, Math.max(min, sum(now, by)))));
  }

  function numberStep(el, key) {
    if (locked(el)) return;
    const before = el.value;
    stepBy(el, key === "ArrowUp" ? 1 : -1);
    const after = el.value;
    if (after === before) return;
    setValue(el, before);
    if (!inputEvent(el, "beforeinput", "insertReplacementText", after)) return;
    setValue(el, after);
    inputEvent(el, "input", "insertReplacementText", after);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function escape(el) {
    const popover = deepAll("[popover]:popover-open").filter((p) => p.popover === "auto").pop();
    const dialog = topDialog();
    if (popover && (!dialog || dialog.contains(popover))) { popover.hidePopover(); return undefined; }
    if (dialog) {
      // Not requestClose(): Firefox ignores it without a recent user gesture.
      if (dialog.getAttribute("closedby") === "none" || !dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) return undefined;
      dialog.close();
      // Firefox only moves the focus out of the closed dialog later; a real key up arrives after that.
      const active = deepActive();
      for (let n = active; n; n = up(n)) if (n === dialog) { active.blur(); break; }
      return undefined;
    }
    if (tag(el) === "INPUT" && el.type === "search" && el.value !== "" && !locked(el)) {
      if (inputEvent(el, "beforeinput", "insertReplacementText", "")) {
        setValue(el, "");
        inputEvent(el, "input", "insertReplacementText", "");
      }
    }
    return undefined;
  }

  // ---- the default action of one key ----
  const NAVIGATION = /^(ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/;

  function browserShortcut(key, mods) {
    const k = key.length === 1 ? key.toLowerCase() : key;
    const pressed = [...["ctrl", "shift", "alt", "meta"].filter((m) => mods.has(m)), k].join("+");
    const combo = pressed.replace(/^meta\+/, "ctrl+"); // cmd+t means what ctrl+t means
    let tool;
    if (/^(ctrl\+t|ctrl\+n)$/.test(combo)) tool = "use firefox_new_tab";
    else if (/^(ctrl\+w|ctrl\+F4)$/.test(combo)) tool = "use firefox_close_tab";
    else if (/^(F5|ctrl\+r|ctrl\+shift\+r|ctrl\+F5)$/.test(combo)) tool = "use firefox_reload";
    else if (combo === "alt+ArrowLeft") tool = "use firefox_go_back";
    else if (combo === "alt+ArrowRight") tool = "use firefox_go_forward";
    else if (/^(ctrl\+v|ctrl\+shift\+v|shift\+Insert)$/.test(combo)) tool = "the clipboard is not used; use firefox_type to enter text";
    else if (/^(ctrl\+c|ctrl\+x|ctrl\+Insert|shift\+Delete)$/.test(combo)) tool = "the clipboard is not used; read text with firefox_get_text";
    else if (/^(ctrl\+Tab|ctrl\+shift\+Tab|ctrl\+PageUp|ctrl\+PageDown)$/.test(combo)) tool = "use firefox_activate_tab";
    else if (combo === "ctrl+l") tool = "use firefox_navigate";
    return "The page received " + pressed + ", but the browser's own action for it does not run in this mode" + (tool ? ": " + tool : "") + ".";
  }

  // Runs after keydown/keypress went through uncancelled. Returns a note or undefined.
  function act(key, mods) {
    const el = deepActive();
    const name = key.key;
    const ctrl = mods.has("ctrl"), shift = mods.has("shift"), alt = mods.has("alt"), meta = mods.has("meta");
    const lower = name.toLowerCase();
    if (isRich(el)) ensureCaret(el);

    if ((ctrl || meta) && !alt && !shift && lower === "a") {
      if (isTextControl(el)) el.select();
      else exec("selectAll");
      return undefined;
    }
    if (ctrl && !alt && !meta && lower === "z" && (isTextControl(el) || isRich(el))) {
      exec(shift ? "redo" : "undo");
      return undefined;
    }
    if (alt || meta) return browserShortcut(name, mods);

    if (name === "Enter") return enter(el, mods);
    if (name === "Tab") {
      if (ctrl) return browserShortcut(name, mods);
      moveFocus(shift);
      return undefined;
    }
    if (name === "Backspace" || name === "Delete") {
      if (name === "Delete" && shift) return browserShortcut(name, mods);
      return erase(el, name === "Delete", mods);
    }
    if (NAVIGATION.test(name)) {
      if (ctrl && name.startsWith("Page")) return browserShortcut(name, mods);
      const arrow = name.startsWith("Arrow");
      if (isTextControl(el)) {
        if (el.type === "number" && (name === "ArrowUp" || name === "ArrowDown")) numberStep(el, name);
        else if (name.startsWith("Page") && tag(el) !== "TEXTAREA") scrollKey(el, name, mods);
        else if (!moveCaret(el, name, mods)) return "This field type gives no access to the caret, so it was not moved.";
        return undefined;
      }
      if (isRich(el)) {
        if (!name.startsWith("Page")) moveRichCaret(name, mods);
        else {
          // Moving the caret also scrolls to it, so put the page back before the page scroll.
          const x = window.scrollX, y = window.scrollY;
          pageRichCaret(el, name, mods);
          window.scrollTo({ left: x, top: y, behavior: "instant" });
          scrollKey(el, name, mods);
        }
        return undefined;
      }
      if (tag(el) === "SELECT") { selectKey(el, name); return undefined; }
      if (tag(el) === "INPUT" && el.type === "radio" && arrow) { radioArrow(el, name); return undefined; }
      if (tag(el) === "INPUT" && el.type === "range") { rangeKey(el, name); return undefined; }
      if (tag(el) === "INPUT" && /^(date|time|datetime-local|month|week)$/.test(el.type)) {
        return "A synthetic key press can't edit a date or time field; use firefox_type.";
      }
      if (ctrl && arrow) return browserShortcut(name, mods);
      scrollKey(el, name, mods);
      return undefined;
    }
    if (name === "Escape") return ctrl ? browserShortcut(name, mods) : escape(el);
    if (ctrl) return browserShortcut(name, mods);
    if (/^F\d+$/.test(name)) return browserShortcut(name, mods);
    if (!key.char) return ctrl || shift ? browserShortcut(name, mods) : undefined; // Insert

    if (isTextControl(el) || isRich(el)) return insert(el, name);
    if (name === " " && !spaceActivates(el)) {
      if (tag(el) === "SELECT") return "A synthetic key press can't open the dropdown; use firefox_select_option.";
      scrollKey(el, name, mods);
      return undefined;
    }
    if (tag(el) === "SELECT") return "A synthetic key press can't search a dropdown; use firefox_select_option.";
    if (tag(el) === "INPUT" && /^(date|time|datetime-local|month|week)$/.test(el.type)) {
      return "A synthetic key press can't edit a date or time field; use firefox_type.";
    }
    return undefined;
  }

  // keydown, keypress, default action, keyup. `cancelled`: the page dealt with the key itself.
  async function tapKey(key, mods) {
    let allowed = emit("keydown", key, mods);
    const typed = key.key === "Enter" || (key.char && !mods.has("ctrl") && !mods.has("alt") && !mods.has("meta"));
    if (allowed && typed) allowed = emit("keypress", key, mods);
    let note;
    const target = deepActive();
    const activate = key.key === " " && !mods.has("ctrl") && !mods.has("alt") && !mods.has("meta") && spaceActivates(target);
    if (allowed && !activate) note = act(key, mods);
    await nextTask(); // a real key comes up later: queued events (toggle, close) get in first
    const released = emit("keyup", key, mods);
    // Space presses a button when the key comes up.
    if (allowed && activate && released && deepActive() === target) target.click();
    return { note, cancelled: !allowed };
  }

  async function pressKey(p) {
    if (!p.key) throw new Error("press_key needs a key.");
    const repeat = p.repeat === undefined ? 1 : p.repeat;
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) throw new Error("repeat must be a whole number from 1 to 100.");
    const { mods, main } = parseKey(String(p.key));
    const inFrame = /^I?FRAME$/.test(tag(deepActive()));
    if (inFrame) return { note: "The focus is inside a frame, which this mode can't send keys into. Nothing was pressed." };
    __claudeTellFocus(); // the page may have put the focus here itself, without hearing of it
    const held = new Set();
    for (const m of mods) { held.add(m); emit("keydown", MODIFIER_KEYS[m], held); }
    let note, cancelled;
    for (let i = 0; i < repeat && main; i++) {
      if (i > 0) await nextTask();
      const tap = await tapKey(main, held);
      note = tap.note || note;
      cancelled = tap.cancelled;
    }
    for (const m of [...mods].reverse()) { held.delete(m); emit("keyup", MODIFIER_KEYS[m], held); }
    return { note, cancelled };
  }

  async function press_key(p) {
    const { note } = await pressKey(p);
    return note ? { note } : {};
  }

  window.__claudeParseKey = parseKey;
  window.__claudePressKey = pressKey;
  __claudeRegister({ press_key });
})();
