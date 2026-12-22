// Headless e2e for firefox_form_input / firefox_form_fill.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarness } from '../lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const httpPort = 8773;
const url = `http://127.0.0.1:${httpPort}/forms.html`;
const h = await startHarness({ wsPort: 47913, httpPort, fixturesDir: path.join(here, 'fixtures') });

let failed = 0;
let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}
const ok = (c, m) => { if (!c) throw new Error('assert: ' + m); };
const eq = (a, b) => ok(JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} != ${JSON.stringify(b)}`);

try {
  const { tabId } = await h.tool('new_tab', { url });
  await sleep(1500);
  const set = (selector, value) => h.tool('form_input', { tabId, selector, value });
  const js = async (code) => (await h.tool('eval_js', { tabId, code })).result;
  const fails = async (p, re) => {
    let got;
    try { await p; } catch (e) { got = e.message; }
    ok(got && re.test(got), `expected error ${re}, got ${got}`);
  };

  await check('checkbox set, no-op, indeterminate', async () => {
    eq(await set('#cb', true), { type: 'checkbox', checked: true, changed: true });
    await js('events.length = 0');
    eq(await set('#cb', true), { type: 'checkbox', checked: true, changed: false });
    eq(await js('events'), []);
    eq((await set('#cb', false)).checked, false);
    await set('#ind', false);
    eq(await js('[ind.checked, ind.indeterminate]'), [false, false]);
  });
  await check('ARIA checkbox and switch', async () => {
    eq((await set('#aria-cb', true)).checked, true);
    eq((await set('#aria-sw', true)).changed, false);
    eq((await set('#aria-sw', false)).checked, false);
    await fails(set('#aria-dead', true), /did not change/);
  });
  await check('radio by value, label, true; ARIA radiogroup', async () => {
    eq((await set('#r-s', 'l')).value, 'l');
    eq(await js('document.querySelector("[name=size]:checked").value'), 'l');
    eq((await set('#r-s', 'Medium')).value, 'm');
    eq((await set('#r-s', true)).value, 's');
    await fails(set('#r-s', false), /can't be unchecked/);
    await fails(set('#r-s', 'xl'), /Available: s \(Small\), m \(Medium\), l \(Large\)/);
    eq((await set('#rg', 'Blue')).value, 'Blue');
    eq(await js('[...rg.children].map((r) => r.getAttribute("aria-checked"))'), ['false', 'true']);
  });
  await check('select single and multiple', async () => {
    eq((await set('#sel', 'Banana')).value, 'b');
    eq((await set('#sel', 'a')).selected, [{ value: 'a', label: 'Apple' }]);
    eq((await set('#multi', ['1', 'Three'])).selected.map((o) => o.value), ['1', '3']);
    eq((await set('#multi', [])).selected, []);
    await fails(set('#sel', 'c'), /disabled/);
    await fails(set('#sel', 'zzz'), /Available: .*a \(Apple\)/);
  });
  await check('text, email, password, textarea, maxlength', async () => {
    eq(await set('#text', 'hello'), { type: 'text', value: 'hello' });
    eq((await set('#email', 'a@b.co')).value, 'a@b.co');
    eq(await set('#pw', 'hunter2'), { type: 'password', value: '(hidden)', length: 7 });
    eq((await set('#ta', 'line1\nline2')).value, 'line1\nline2');
    await fails(set('#short', 'abcd'), /allows 3/);
    ok((await js('events')).includes('change:text'), 'no change event');
  });
  await check('number and range limits', async () => {
    eq((await set('#num', 35)).value, '35');
    await fails(set('#num', 200), /above the maximum \(min=0, max=100, step=5\)/);
    await fails(set('#num', 7), /step/);
    await fails(set('#num', 'ten'), /not a number/);
    eq(await js('num.value'), '35');
    eq(await set('#range', 4), { type: 'range', value: '4' });
    const r = await set('#range', 50);
    ok(r.value === '10' && /clamped/.test(r.note), JSON.stringify(r));
  });
  await check('date, time, month, week, datetime-local, color', async () => {
    for (const [sel, v] of [['#date', '2026-02-28'], ['#time', '13:45'], ['#month', '2026-07'], ['#week', '2026-W30'], ['#dt', '2026-07-01T09:30'], ['#color', '#ff8800']]) {
      eq((await set(sel, v)).value, v);
    }
    await fails(set('#date', '28/02/2026'), /YYYY-MM-DD/);
    await fails(set('#date', '2019-01-01'), /below the minimum/);
    await fails(set('#time', '9am'), /HH:MM/);
    await fails(set('#month', 'July'), /YYYY-MM/);
    await fails(set('#week', '30'), /YYYY-Www/);
    await fails(set('#dt', 'tomorrow'), /YYYY-MM-DDTHH:MM/);
    await fails(set('#color', 'red'), /#rrggbb/);
  });
  await check('contenteditable', async () => {
    eq(await set('#ce', 'new words'), { type: 'contenteditable', value: 'new words' });
    eq(await js('ce.textContent'), 'new words');
    eq((await set('#ce', '')).value.trim(), '');
  });
  // Editors with their own text (fixtures/editors.js), in front and then in a background tab.
  const editorChecks = async (where) => {
    const own = (id) => js(`editors['${id}'].text()`);
    const reset = (id, text = '') => js(`editors['${id}'].reset(${JSON.stringify(text)}); document.activeElement.blur()`);
    const press = (key) => h.tool('press_key', { tabId, key, mode: 'dom' });
    await check(`${where}editors that insert by themselves get the text once, and keep it`, async () => {
      for (const id of ['late', 'redraw']) {
        await reset(id, 'old');
        eq((await set(`#${id}`, 'new')).value.trim(), 'new');
        await press('z');
        await sleep(100);
        eq(await own(id), 'newz');
      }
      eq(await js('editors.redraw.broken()'), 0);
    });
    await check(`${where}code editors are replaced, not added to`, async () => {
      for (const [id, target] of [['cm', '#cm textarea'], ['cm', '#cm'], ['own-code', '#own-code textarea']]) {
        await reset(id, 'old text');
        eq((await set(target, 'a(\n  b')).type, 'code editor');
        eq(await own(id), 'a(\n  b');
        await set(target, '');
        eq(await own(id), '');
      }
      eq(await set('#boxless', 'plain'), { type: 'textarea', value: 'plain' }); // its parent has no box
    });
    await check(`${where}a date segment`, async () => {
      await reset('day');
      eq(await set('#day', '22'), { type: 'spinbutton', value: '22' });
      eq((await set('#day', '7')).value, '07');
      eq((await set('#day', '7')).value, '07'); // the same again is no failure
      await press('3'); // the page's own digits, not only what is drawn
      eq(await own('day'), '73');
    });
  };
  await editorChecks('');
  const front = (await h.tool('new_tab', { url: `http://127.0.0.1:${httpPort}/bidi2.html` })).tabId;
  while (!await js('document.hidden')) await sleep(100);
  await editorChecks('in the background: ');
  await h.tool('activate_tab', { tabId });

  await check('refuses disabled, readonly, file, button, missing', async () => {
    await fails(set('#dis', 'x'), /disabled/);
    await fails(set('#ro', 'x'), /read-only/);
    await fails(set('#file', 'x'), /firefox_upload_file/);
    await fails(set('#btn', 'x'), /firefox_click/);
    await fails(set('#nope', 'x'), /No element matches selector/);
    await fails(h.tool('form_input', { tabId, ref: 'e999', value: 'x' }), /take a new snapshot/);
  });
  await check('ref from snapshot', async () => {
    const snap = await h.tool('snapshot', { tabId });
    const el = snap.elements.find((e) => e.name === 'Checkbox');
    eq((await h.tool('form_input', { tabId, ref: el.ref, value: true })).checked, true);
  });
  await check('controlled inputs keep the value', async () => {
    // Sanity: a bare assignment from the page is reverted, so the fixture does its job.
    await js('controlled.value = "raw"; controlled.dispatchEvent(new Event("input", { bubbles: true }))');
    await sleep(100);
    eq(await js('controlled.value'), '');
    eq((await set('#controlled', 'react')).value, 'react');
    eq((await set('#ctl-cb', true)).checked, true);
    await sleep(100);
    eq(await js('[controlled.value, controlled.dataset.state, document.getElementById("ctl-cb").dataset.state]'), ['react', 'react', 'true']);
  });
  await check('reverted and reformatted values', async () => {
    await fails(set('#locked', 'x'), /reverted/);
    const r = await set('#phone', '5551234');
    ok(r.value === '555-1234' && /reformatted/.test(r.note), JSON.stringify(r));
  });
  await check('form_fill stops at first failure', async () => {
    await fails(h.tool('form_fill', { tabId, submit: true, fields: [{ selector: '#text', value: 'one' }, { selector: '#dis', value: 'x' }, { selector: '#ta', value: 'never' }] }),
      /Field 2 of 3 \(#dis\) failed: .*disabled.*Filled before it: #text\. The form was not submitted/);
    eq(await js('[document.getElementById("text").value, ta.value === "never"]'), ['one', false]);
  });
  await check('form_fill submit blocked by required field', async () => {
    await fails(h.tool('form_fill', { tabId, submit: true, fields: [{ selector: '#first', value: 'x' }] }), /invalid fields\. need: /);
    eq(await js('location.pathname'), '/forms.html');
  });
  await check('form_fill submit without a form', async () => {
    await fails(h.tool('form_fill', { tabId, submit: true, fields: [{ selector: '#orphan', value: 'x' }] }), /not inside a <form>/);
  });
  await check('form_fill submit runs submit handlers', async () => {
    const r = await h.tool('form_fill', { tabId, submit: true, fields: [{ selector: '#spa-name', value: 'Ada' }] });
    ok(r.submitted && r.filled[0].value === 'Ada', JSON.stringify(r));
    eq(await js('log.textContent'), 'SPA Ada');
  });
  await check('form_fill submit that navigates', async () => {
    const r = await h.tool('form_fill', { tabId, submit: true, fields: [{ selector: '#first', value: 'a' }, { selector: '#need', value: 'b' }] });
    ok(r.submitted && r.filled.length === 2, JSON.stringify(r));
    await sleep(1000);
    const t = (await h.tool('list_tabs')).find((x) => x.tabId === tabId);
    ok(t.url.endsWith('forms-done.html?first=a&need=b'), t.url);
  });
} finally {
  await h.cleanup();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
