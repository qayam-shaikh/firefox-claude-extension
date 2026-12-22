"use strict";
// Set form controls directly and report the resulting state. Injected on demand after content.js.
// Everything read from the page is data only: nothing here changes what gets executed.
(function () {
  if (window.__claudeFormsInjected) return;
  window.__claudeFormsInjected = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SETTLE_MS = 60;

  const FORMATS = {
    date: ["YYYY-MM-DD", /^\d{4,}-\d\d-\d\d$/],
    time: ["HH:MM or HH:MM:SS", /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?$/],
    month: ["YYYY-MM", /^\d{4,}-(0[1-9]|1[0-2])$/],
    week: ["YYYY-Www (e.g. 2026-W07)", /^\d{4,}-W(0[1-9]|[1-4]\d|5[0-3])$/],
    "datetime-local": ["YYYY-MM-DDTHH:MM", /^\d{4,}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?$/],
  };

  function validDay(y, m, d) {
    return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(2000 + (y % 400), m, 0)).getUTCDate();
  }

  // "" clears the field. Throws with the expected format.
  function checkFormat(type, v) {
    if (v === "") return v;
    const [hint, re] = FORMATS[type];
    let ok = re.test(v);
    if (ok && (type === "date" || type === "datetime-local")) {
      const [y, m, d] = v.split("T")[0].split("-").map(Number);
      ok = validDay(y, m, d);
    }
    if (ok && type === "week" && v.endsWith("W53")) {
      // A year has 53 weeks if it starts on a Thursday, or is a leap year starting on a Wednesday.
      const y = 2000 + (parseInt(v, 10) % 400);
      const first = new Date(Date.UTC(y, 0, 1)).getUTCDay();
      ok = first === 4 || (first === 3 && validDay(y, 2, 29));
    }
    if (!ok) throw new Error("'" + v + "' is not a valid " + type + " value. Expected format: " + hint + ".");
    return v;
  }

  function toBool(v) {
    if (v === true || v === "true") return true;
    if (v === false || v === "false") return false;
    throw new Error("This control takes true or false.");
  }

  function toText(v) {
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
    throw new Error("This control takes a string or a number.");
  }

  function toNumberText(v) {
    const s = toText(v).trim();
    if (s !== "" && !Number.isFinite(Number(s))) throw new Error("'" + s + "' is not a number.");
    return s;
  }

  const clean = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

  // options: [{value, label}]. Exact value wins over label. Returns the index or -1.
  function matchOption(options, wanted) {
    const w = String(wanted);
    let i = options.findIndex((o) => o.value === w);
    if (i < 0) i = options.findIndex((o) => clean(o.label) === clean(w));
    return i;
  }

  function listOptions(options) {
    const shown = options.slice(0, 30).map((o) => (o.value === clean(o.label) ? o.value : o.value + " (" + clean(o.label) + ")"));
    return shown.join(", ") + (options.length > 30 ? ", ..." : "");
  }

  if (typeof __claudeFormsExports === "object") {
    // Unit tests load this file in a sandbox and check the pure helpers.
    Object.assign(__claudeFormsExports, { checkFormat, toBool, toText, toNumberText, matchOption, listOptions });
  }

  // ---- DOM ----

  function find(p) {
    let el = null;
    if (p.ref) {
      el = document.querySelector('[data-claude-ref="' + CSS.escape(p.ref) + '"]');
      if (!el) throw new Error("No element matches ref " + p.ref + " \u2014 take a new snapshot");
    } else if (p.selector) {
      try { el = document.querySelector(p.selector); } catch (e) { throw new Error("Invalid CSS selector: " + p.selector); }
      if (!el) throw new Error("No element matches selector " + p.selector);
    } else {
      throw new Error("Pass a ref (from firefox_snapshot) or a selector.");
    }
    return el.tagName === "LABEL" && el.control ? el.control : el;
  }

  function role(el) {
    return (el.getAttribute("role") || "").toLowerCase();
  }

  // Firefox has no month/week picker and reports those inputs as "text", so read the attribute too.
  function kindOf(el) {
    const tag = el.tagName;
    if (tag === "SELECT") return "select";
    if (tag === "TEXTAREA") return "textarea";
    if (tag === "INPUT") {
      const attr = (el.getAttribute("type") || "").toLowerCase();
      return attr === "month" || attr === "week" ? attr : el.type;
    }
    const r = role(el);
    if (r === "checkbox" || r === "switch" || r === "menuitemcheckbox") return "aria-checkbox";
    if (r === "radio" || r === "menuitemradio") return "aria-radio";
    if (r === "radiogroup") return "radiogroup";
    if (el.isContentEditable) return "contenteditable";
    return null;
  }

  const READONLY_APPLIES = ["textarea", "text", "search", "email", "url", "tel", "password", "number", "date", "time", "month", "week", "datetime-local"];

  function refuseLocked(el, kind) {
    if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") {
      throw new Error("That control is disabled, so it can't be set. The page may enable it after other fields are filled.");
    }
    if ((READONLY_APPLIES.includes(kind) && el.readOnly) || el.getAttribute("aria-readonly") === "true") {
      throw new Error("That control is read-only, so it can't be set. Look for a picker or button that fills it and use firefox_click.");
    }
  }

  function emit(el, inputType, data) {
    const init = { bubbles: true, composed: true };
    el.dispatchEvent(inputType ? new InputEvent("input", Object.assign({ inputType, data }, init)) : new Event("input", init));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const REVERTED = "The page reverted the change. Try firefox_click or firefox_type (or the firefox_real_* tools) instead.";

  // After a re-render the node may have been replaced; find the new one if we can.
  async function settle(el, p) {
    await sleep(SETTLE_MS);
    if (el.isConnected) return el;
    try { return find(p); } catch (e) { return null; }
  }

  const replaced = (result) => Object.assign(result, { note: "The page replaced the element after the change; take a new snapshot to check it." });

  async function setCheckbox(el, p, value) {
    const want = toBool(value);
    const matches = (e) => e.checked === want && !e.indeterminate;
    if (matches(el)) return { type: "checkbox", checked: want, changed: false };
    __claudeFocus(el);
    el.click();
    if (el.isConnected && !matches(el) && el.checked !== want) el.click(); // indeterminate needs two
    const now = await settle(el, p);
    if (!now) return replaced({ type: "checkbox", checked: want });
    if (now.checked !== want) throw new Error(REVERTED);
    return { type: "checkbox", checked: now.checked, changed: true };
  }

  function radioLabel(el) {
    const labels = el.labels && el.labels.length ? Array.from(el.labels).map((l) => l.innerText).join(" ") : "";
    return clean(el.getAttribute("aria-label") || labels || el.innerText);
  }

  const radioValue = (el) => (el.tagName === "INPUT" ? el.value : el.getAttribute("data-value") || el.getAttribute("value") || radioLabel(el));

  function radioGroup(el, kind) {
    if (kind === "radiogroup") return Array.from(el.querySelectorAll('input[type=radio], [role=radio]'));
    if (kind === "radio") {
      if (!el.name) return [el];
      return Array.from(el.getRootNode().querySelectorAll("input[type=radio]")).filter((r) => r.name === el.name && r.form === el.form);
    }
    const box = el.closest("[role=radiogroup], [role=menu]");
    return box ? Array.from(box.querySelectorAll("[role=radio], [role=menuitemradio]")) : [el];
  }

  const isChecked = (el) => (el.tagName === "INPUT" ? el.checked : el.getAttribute("aria-checked") === "true");

  async function setRadio(el, p, kind, value) {
    if (value === false || value === "false") {
      const group = radioGroup(el, kind);
      if (!group.some((r) => radioValue(r) === "false" || radioLabel(r) === "false")) {
        throw new Error("A radio button can't be unchecked. Select another option in the group instead.");
      }
    }
    let target = el;
    if (value !== true) {
      const group = radioGroup(el, kind);
      const options = group.map((r) => ({ value: radioValue(r), label: radioLabel(r) }));
      const i = matchOption(options, value);
      if (i >= 0) target = group[i];
      else if (value !== "true" || kind === "radiogroup") {
        throw new Error("No radio option with value or label '" + value + "'. Available: " + listOptions(options));
      }
    } else if (kind === "radiogroup") {
      throw new Error("Pass the value or label of the option to select in this radio group.");
    }
    refuseLocked(target, kind === "radio" ? "radio" : "aria-radio");
    const result = { type: "radio", checked: true, value: radioValue(target) };
    if (isChecked(target)) return Object.assign(result, { changed: false });
    __claudeFocus(target);
    target.click();
    // A selector like input[value=a] still names the same radio after a re-render; a group match may not.
    await sleep(SETTLE_MS);
    if (!target.isConnected) return replaced(result);
    if (!isChecked(target)) throw new Error(REVERTED);
    return Object.assign(result, { changed: true });
  }

  async function setAriaCheckbox(el, p, value) {
    const want = toBool(value);
    const state = (e) => e.getAttribute("aria-checked");
    if (state(el) === String(want)) return { type: role(el), checked: want, changed: false };
    __claudeFocus(el);
    el.click();
    let now = await settle(el, p);
    if (now && state(now) !== String(want) && state(now) === "mixed") { now.click(); now = await settle(now, p); }
    if (!now) return replaced({ type: role(el), checked: want });
    if ((state(now) === "true") !== want) {
      throw new Error("Clicking it did not change its checked state. Try firefox_click or firefox_real_click on it.");
    }
    return { type: role(now), checked: want, changed: true };
  }

  const optionInfo = (o) => ({ value: o.value, label: o.label });

  async function setSelect(el, p, value) {
    if (typeof value === "boolean") throw new Error("A <select> takes an option value or visible label.");
    const wanted = Array.isArray(value) ? value : [value];
    if (!el.multiple && wanted.length !== 1) throw new Error("This <select> takes exactly one value.");
    const opts = Array.from(el.options);
    const infos = opts.map(optionInfo);
    const chosen = wanted.map((w) => {
      const i = matchOption(infos, w);
      if (i < 0) throw new Error("No option with value or label '" + w + "'. Available: " + listOptions(infos));
      if (opts[i].matches(":disabled")) throw new Error("Option '" + w + "' is disabled.");
      return opts[i];
    });
    const selectedNow = (e) => Array.from(e.selectedOptions).map((o) => o.value);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const before = selectedNow(el);
    const expected = opts.filter((o) => chosen.includes(o)).map((o) => o.value);
    const result = (e) => ({ type: e.type, value: e.value, selected: Array.from(e.selectedOptions).map(optionInfo) });
    if (chosen.every((o) => o.selected) && el.selectedOptions.length === new Set(chosen).size) {
      return Object.assign(result(el), { changed: false });
    }
    const setSelected = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, "selected").set;
    __claudeFocus(el);
    if (el.multiple) for (const o of opts) setSelected.call(o, chosen.includes(o));
    else setSelected.call(chosen[0], true);
    emit(el);
    const now = await settle(el, p);
    if (!now) return replaced({ type: el.type, value: expected[0] });
    const after = selectedNow(now);
    if (!same(after, expected)) {
      if (same(after, before)) throw new Error(REVERTED);
      return Object.assign(result(now), { changed: true, note: "The page changed the selection to something else." });
    }
    return Object.assign(result(now), { changed: true });
  }

  function nativeSet(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  // A detached copy has the same type/min/max/step, so we can validate without touching the page.
  function checkLimits(el, v) {
    const probe = el.cloneNode(false);
    probe.disabled = false;
    probe.readOnly = false;
    probe.value = v;
    if (v !== "" && probe.value === "") throw new Error("The browser does not accept '" + v + "' for this field.");
    const s = probe.validity;
    const limits = ["min", "max", "step"].filter((a) => el.hasAttribute(a)).map((a) => a + "=" + el.getAttribute(a)).join(", ");
    const why = s.rangeUnderflow ? "below the minimum" : s.rangeOverflow ? "above the maximum" : s.stepMismatch ? "not on an allowed step" : "";
    if (why) throw new Error("'" + v + "' is " + why + (limits ? " (" + limits + ")" : " (default step)") + ". Choose an allowed value.");
  }

  function prepare(el, kind, value) {
    if (kind === "number") {
      const v = toNumberText(value);
      checkLimits(el, v);
      return v;
    }
    if (kind === "range") {
      const v = toNumberText(value);
      if (v === "") throw new Error("A range slider needs a number.");
      return v;
    }
    const v = toText(value);
    if (FORMATS[kind]) {
      checkFormat(kind, v);
      if (el.type === kind) checkLimits(el, v);
      return v;
    }
    if (kind === "color") {
      if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error("'" + v + "' is not a valid color. Expected format: #rrggbb (e.g. #ff8800).");
      return v.toLowerCase();
    }
    if (el.maxLength >= 0 && v.length > el.maxLength) {
      throw new Error("The value has " + v.length + " characters but this field allows " + el.maxLength + ".");
    }
    return kind === "textarea" ? v.replace(/\r\n?/g, "\n") : v;
  }

  async function setValue(el, p, kind, value) {
    const wanted = prepare(el, kind, value);
    const secret = kind === "password";
    const before = el.value;
    __claudeFocus(el);
    nativeSet(el, wanted);
    const accepted = el.value; // the browser may have sanitised or clamped it
    emit(el, "insertReplacementText", secret ? null : accepted);
    const now = await settle(el, p);
    const state = (v) => (secret ? { type: kind, value: "(hidden)", length: v.length } : { type: kind, value: v });
    if (!now) return replaced(state(accepted));
    const notes = [];
    if (kind === "range" && Number(accepted) !== Number(wanted)) {
      notes.push("The browser clamped or rounded " + wanted + " to " + accepted + " (min=" + (now.min || 0) + ", max=" + (now.max || 100) + ", step=" + (now.step || 1) + ").");
    } else if (accepted !== wanted && !secret) {
      notes.push("The browser adjusted the value you gave.");
    }
    if (now.value !== accepted) {
      if (now.value === before) throw new Error(REVERTED);
      notes.push("The page reformatted the value.");
    }
    const result = state(now.value);
    if (notes.length) result.note = notes.join(" ");
    return result;
  }

  const squash = (s) => s.replace(/\u00a0/g, " ").replace(/\n+/g, "\n").trim();

  async function setEditable(el, p, value) {
    const wanted = toText(value).replace(/\r\n?/g, "\n");
    const before = el.innerText;
    await window.__claudeTypeRich(el, wanted, true);
    const now = await settle(el, p);
    if (!now) return replaced({ type: "contenteditable", value: wanted });
    const result = { type: "contenteditable", value: now.innerText };
    if (squash(now.innerText) !== squash(wanted)) {
      if (squash(now.innerText) === squash(before)) throw new Error(REVERTED);
      result.note = "The page reformatted the text.";
    }
    return result;
  }

  // Code editors and date segments, typed into the way firefox_type does it.
  async function setOwnText(own, p, value) {
    const wanted = toText(value);
    refuseLocked(own.el, "textarea");
    own.el.scrollIntoView({ block: "center", behavior: "instant" });
    const before = own.el.innerText;
    await own.put(wanted, true, true);
    // The editor's text is in its own model, which can't be read from here.
    if (own.type === "code editor") return { type: own.type, value: wanted, note: "Check the editor's text with firefox_get_text or a screenshot." };
    const now = await settle(own.el, p);
    if (!now) return replaced({ type: own.type, value: wanted });
    if (now.innerText === before && squash(before) !== squash(wanted)) throw new Error(REVERTED);
    return { type: own.type, value: now.innerText };
  }

  async function setControl(p) {
    if (p.value === undefined || p.value === null) throw new Error("A value is required.");
    const el = find(p);
    const own = window.__claudeOwnText(el);
    if (own) return setOwnText(own, p, p.value);
    const kind = kindOf(el);
    if (kind === "file") throw new Error("This is a file input. Use firefox_upload_file to attach files.");
    if (!kind || ["hidden", "button", "submit", "reset", "image"].includes(kind)) {
      throw new Error("That element is not a form control with a value. Use firefox_click for buttons and custom widgets.");
    }
    if (kind !== "radiogroup") refuseLocked(el, kind);
    el.scrollIntoView({ block: "center", behavior: "instant" });
    if (kind === "checkbox") return setCheckbox(el, p, p.value);
    if (kind === "radio" || kind === "aria-radio" || kind === "radiogroup") return setRadio(el, p, kind, p.value);
    if (kind === "aria-checkbox") return setAriaCheckbox(el, p, p.value);
    if (kind === "select") return setSelect(el, p, p.value);
    if (kind === "contenteditable") return setEditable(el, p, p.value);
    return setValue(el, p, kind, p.value);
  }

  const describe = (f) => (f.ref ? "ref " + f.ref : f.selector || "(no target)");

  function fieldName(el) {
    const label = el.labels && el.labels.length ? clean(el.labels[0].innerText) : "";
    return (el.name || el.id || el.getAttribute("aria-label") || label || el.tagName.toLowerCase()).slice(0, 80);
  }

  function submitForm(form) {
    if (!form.noValidate) {
      const bad = Array.from(form.elements).filter((e) => e.willValidate && !e.validity.valid);
      if (bad.length) {
        form.reportValidity();
        const list = bad.slice(0, 20).map((e) => fieldName(e) + ": " + clean(e.validationMessage).slice(0, 200));
        throw new Error("Not submitted, the form has invalid fields. " + list.join("; ") + ". Fix them and submit again.");
      }
    }
    let event = null;
    const seen = (e) => { event = e; };
    window.addEventListener("submit", seen, true);
    try { HTMLFormElement.prototype.requestSubmit.call(form); }
    finally { window.removeEventListener("submit", seen, true); }
    if (!event) throw new Error("The browser did not submit the form. Click its submit button with firefox_click.");
  }

  async function fill(p) {
    if (!Array.isArray(p.fields) || !p.fields.length) throw new Error("fields must be a non-empty list.");
    const filled = [];
    const done = [];
    let form = null;
    for (let i = 0; i < p.fields.length; i++) {
      const f = p.fields[i];
      try {
        // Look the form up first: a re-render may replace the field afterwards.
        const el = find(f);
        const owner = el.form || el.closest("form");
        filled.push(Object.assign({ field: describe(f) }, await setControl(f)));
        if (owner) form = owner;
        done.push(describe(f));
      } catch (e) {
        throw new Error("Field " + (i + 1) + " of " + p.fields.length + " (" + describe(f) + ") failed: " + e.message
          + " Filled before it: " + (done.join(", ") || "none") + "." + (p.submit ? " The form was not submitted." : ""));
      }
    }
    if (!p.submit) return { filled };
    if (!form || !form.isConnected) {
      throw new Error("All fields were filled, but they are not inside a <form>, so nothing was submitted. Use firefox_click on the submit button.");
    }
    try { submitForm(form); }
    catch (e) { throw new Error("All " + done.length + " fields were filled. " + e.message); }
    return { filled, submitted: true };
  }

  __claudeRegister({ forms_set: setControl, forms_fill: fill });
})();
