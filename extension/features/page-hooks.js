"use strict";
// Runs at document_start in every frame. Records console output and errors, and
// answers alert/confirm/prompt without blocking while Claude is using the tab.
// Everything recorded here comes from the page and is only ever treated as text.
(function () {
  if (window.__claudeHooks) return;

  const MAX_ENTRIES = 500;
  const MAX_TEXT = 2000;
  const MAX_ITEMS = 10;
  const ANSWER_TTL_MS = 30000;
  const MAX_ANSWERS = 20; // automatic answers per ANSWERS_MS
  const ANSWERS_MS = 2000;
  const buffer = [];
  let activeUntil = 0; // Claude is using this tab until then
  let armed = null; // answer for the next dialog only
  let answered = []; // times of recent automatic answers

  const isTop = window.top === window;
  const cut = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s);

  // Shallow and bounded on purpose. Arguments arrive through Xray wrappers, so
  // looking at them does not run page getters or toString().
  function format(v, depth) {
    try {
      if (typeof v === "string") return depth ? JSON.stringify(v.slice(0, 200)) : cut(v);
      if (v === null || (typeof v !== "object" && typeof v !== "function")) return String(v).slice(0, 200);
      if (typeof v === "function") return "[function]";
      const kind = Object.prototype.toString.call(v).slice(8, -1);
      if (/(Error|Exception)$/.test(kind)) {
        return cut((v.name || "Error") + ": " + (v.message || "") + (depth || !v.stack ? "" : "\n" + String(v.stack).slice(0, 600)));
      }
      if (typeof v.nodeName === "string") return "<" + v.nodeName.toLowerCase() + (v.id ? "#" + String(v.id).slice(0, 50) : "") + ">";
      if (kind === "Array") {
        if (depth) return "Array(" + v.length + ")";
        const items = [];
        for (let i = 0; i < v.length && i < MAX_ITEMS; i++) items.push(format(v[i], 1));
        return cut("[" + items.join(", ") + (v.length > MAX_ITEMS ? ", \u2026 " + v.length + " items" : "") + "]");
      }
      // Only plain objects are enumerated: typed arrays etc. can have millions of keys.
      if (kind !== "Object" || depth) return "[" + kind + "]";
      const parts = [];
      for (const k in v) {
        if (parts.length >= MAX_ITEMS) { parts.push("\u2026"); break; }
        parts.push(k.slice(0, 80) + ": " + format(v[k], 1));
      }
      return cut("{" + parts.join(", ") + "}");
    } catch (e) {
      return "[unreadable]";
    }
  }

  // console.log("%s is %d", a, b) style substitution, then the other arguments.
  function formatArgs(args) {
    let rest = args;
    let text = "";
    if (typeof args[0] === "string" && args[0].indexOf("%") !== -1) {
      let i = 1;
      text = cut(args[0]).replace(/%([sdifoOc%])/g, (m, c) => {
        if (c === "%") return "%";
        if (i >= args.length) return m;
        const v = args[i++];
        return c === "c" ? "" : format(v, 0);
      });
      rest = args.slice(i);
    } else if (args.length) {
      text = format(args[0], 0);
      rest = args.slice(1);
    }
    for (let i = 0; i < rest.length && text.length < MAX_TEXT; i++) text += " " + format(rest[i], 0);
    return cut(text);
  }

  function record(level, text, source) {
    const entry = { level, text: cut(text), time: Date.now() };
    if (source) entry.source = source.slice(0, 500);
    buffer.push(entry);
    if (buffer.length > MAX_ENTRIES) buffer.shift();
  }

  const page = window.wrappedJSObject;
  const exportOpts = (name) => ({ defineAs: name, allowCrossOriginArguments: true });

  function hookConsole(name) {
    const con = page.console;
    const original = con[name];
    if (typeof original !== "function") return;
    exportFunction(function (...args) {
      try {
        if (name !== "assert") record(name, formatArgs(args));
        else if (!args[0]) record("error", "Assertion failed: " + formatArgs(args.slice(1)));
      } catch (e) { /* never throw into the page */ }
      try { Reflect.apply(original, con, args); } catch (e) { /* ditto */ }
    }, con, exportOpts(name));
  }

  // "Ask again until they say yes" would loop forever on automatic answers and freeze
  // the tab. After a burst of them the user gets the real dialog and can deal with it.
  function tooMany() {
    const now = Date.now();
    answered = answered.filter((t) => now - t < ANSWERS_MS);
    if (answered.length >= MAX_ANSWERS) return true;
    answered.push(now);
    return false;
  }

  function answerDialog(type, args) {
    let accept = false;
    let text;
    // Single use, and only for the top page: an embedded frame must not take it.
    if (armed && isTop) {
      if (Date.now() < armed.expires) { accept = armed.accept; text = armed.text; }
      armed = null;
    }
    let answer;
    if (type === "confirm") answer = accept;
    else if (type === "prompt") {
      if (!accept) answer = null;
      else if (typeof text === "string") answer = text;
      else answer = typeof args[1] === "string" ? args[1] : "";
    }
    const rec = { type, message: args.length ? format(args[0], 0) : "", answer: answer === undefined ? "dismissed" : answer, time: Date.now() };
    if (!isTop) rec.frame = location.href.slice(0, 500);
    try {
      browser.runtime.sendMessage({ claudeHooks: "dialog", record: rec }).catch(() => {});
    } catch (e) { /* ignore */ }
    return answer;
  }

  function hookDialog(type) {
    const original = page[type];
    if (typeof original !== "function") return;
    exportFunction(function (...args) {
      try {
        // Not Claude's doing: the user gets the normal browser dialog.
        // __claudeLoadUntil is set by dialogs.js on a page Claude is loading.
        const inUse = Date.now() < activeUntil || Date.now() < window.__claudeLoadUntil;
        if (!inUse || tooMany()) return Reflect.apply(original, page, args);
        return answerDialog(type, args);
      } catch (e) {
        return type === "confirm" ? false : type === "prompt" ? null : undefined;
      }
    }, window, exportOpts(type));
  }

  for (const n of ["log", "info", "warn", "error", "debug", "assert"]) {
    try { hookConsole(n); } catch (e) { /* leave the native one */ }
  }
  for (const n of ["alert", "confirm", "prompt"]) {
    try { hookDialog(n); } catch (e) { /* leave the native one */ }
  }

  window.addEventListener("error", (e) => {
    try {
      const where = e.filename ? " " + e.filename + ":" + e.lineno + ":" + e.colno : "";
      record("error", String(e.message) + (e.error && e.error.stack ? "\n" + String(e.error.stack).slice(0, 600) : ""), "uncaught" + where);
    } catch (err) { /* ignore */ }
  });
  window.addEventListener("unhandledrejection", (e) => {
    try {
      let reason;
      try { reason = format(e.reason, 0); } catch (err) { reason = "[unreadable]"; }
      record("error", "Unhandled promise rejection: " + reason, "unhandledrejection");
    } catch (err) { /* ignore */ }
  });

  window.__claudeHooks = {
    read(clear) {
      const out = { top: isTop, url: location.href, entries: buffer.slice() };
      if (clear) buffer.length = 0;
      return out;
    },
  };

  const setActive = (ms) => { activeUntil = Date.now() + ms; };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return undefined;
    if (msg.claudeHooks === "active") setActive(msg.ms);
    else if (msg.claudeHooks === "answer") {
      armed = { accept: msg.accept === true, text: msg.text, expires: Date.now() + ANSWER_TTL_MS };
      return Promise.resolve(true);
    }
    return undefined;
  });

  // A page Claude is loading right now missed the "active" message: ask for it.
  try {
    browser.runtime.sendMessage({ claudeHooks: "hello" }).then((r) => {
      if (r && r.activeMs > 0) setActive(r.activeMs);
    }, () => {});
  } catch (e) { /* ignore */ }
})();
