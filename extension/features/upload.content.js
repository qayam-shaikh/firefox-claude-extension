"use strict";
// Puts files into a file input, or drops them on a drop zone. Injected after content.js.
(function () {
  if (window.__claudeUploadInjected) return;
  window.__claudeUploadInjected = true;

  function findTarget(p) {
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
    throw new Error("upload_file needs a ref or selector: the file input, its button or label, or a drop zone.");
  }

  const isFileInput = (el) => !!el && el.tagName === "INPUT" && el.type === "file";

  // The target itself, a file input inside it, or the one its label controls. null = treat as drop zone.
  function findFileInput(el) {
    if (isFileInput(el)) return el;
    const inside = el.querySelectorAll('input[type="file"]');
    if (inside.length > 1) {
      throw new Error("That element contains " + inside.length + " file inputs. Target one of them with a more specific selector, e.g. input[name=\"...\"].");
    }
    if (inside.length === 1) return inside[0];
    const label = el.closest("label");
    if (label && isFileInput(label.control)) return label.control;
    for (const l of el.labels || []) if (isFileInput(l.control)) return l.control;
    return null;
  }

  // Same rules as the HTML accept attribute: ".ext", "type/*" or "type/subtype".
  function accepts(accept, name, type) {
    const tokens = String(accept || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (!tokens.length) return true;
    const n = name.toLowerCase();
    const m = type.toLowerCase();
    return tokens.some((t) => {
      if (t.startsWith(".")) return n.endsWith(t);
      if (t.endsWith("/*")) return m.startsWith(t.slice(0, -1));
      return m === t;
    });
  }

  // File and DataTransfer are built with the page's own constructors, so page
  // script can read them without Xray "permission denied" errors.
  function buildTransfer(files) {
    const pw = window.wrappedJSObject;
    const dt = new pw.DataTransfer();
    for (const f of files) {
      const parts = cloneInto([Uint8Array.fromBase64(f.data)], window);
      dt.items.add(new pw.File(parts, f.name, cloneInto({ type: f.type }, window)));
    }
    return dt;
  }

  const describe = (list) => Array.from(list, (f) => ({ name: f.name, size: f.size, type: f.type }));

  function setInput(input, files) {
    if (input.disabled) throw new Error("That file input is disabled. The page may need another step first.");
    if (files.length > 1 && !input.multiple) {
      throw new Error("That file input accepts only one file; you gave " + files.length + ". Upload one at a time.");
    }
    const bad = files.filter((f) => !accepts(input.accept, f.name, f.type));
    if (bad.length) {
      throw new Error("The page does not accept " + bad.map((f) => f.name + " (" + f.type + ")").join(", ") +
        ". This input accepts: " + input.accept + ". Pick a file of an accepted type.");
    }
    input.files = buildTransfer(files).files;
    const set = describe(input.files);
    if (set.length !== files.length) throw new Error("The browser did not put the files into the input.");
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const out = { files: set, mode: "input" };
    if (input.files.length !== set.length) {
      out.note = "The page cleared the input after the change event (many sites do once they have read the file). Check the page to confirm.";
    }
    return out;
  }

  function dropOn(el, files) {
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    const pw = window.wrappedJSObject;
    const dt = buildTransfer(files);
    const init = cloneInto({
      bubbles: true, cancelable: true, composed: true, dataTransfer: dt,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }, window, { wrapReflectors: true });
    let handled = false;
    for (const type of ["dragenter", "dragover", "drop"]) {
      const ev = new pw.DragEvent(type, init);
      el.dispatchEvent(ev);
      if (ev.defaultPrevented) handled = true;
    }
    return {
      files: files.map((f) => ({ name: f.name, size: Uint8Array.fromBase64(f.data).length, type: f.type })),
      mode: "drop",
      note: handled
        ? "Dropped on the element and the page handled the event. The page decides whether it accepted the files; check it."
        : "Dropped on the element but nothing handled the event, so it is probably not a drop zone. Target the file input or the drop area instead.",
    };
  }

  function upload_file(p) {
    const el = findTarget(p);
    const input = findFileInput(el);
    return input ? setInput(input, p.files) : dropOn(el, p.files);
  }

  __claudeRegister({ upload_file });
})();
