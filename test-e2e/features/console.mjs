// E2E for console capture and dialogs (headless): node test-e2e/features/console.mjs
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const HTTP = 8771;
const BASE = `http://127.0.0.1:${HTTP}`;

// Stand-in for the native confirm(), installed before page-hooks.js wraps it, so the
// test can see "the browser's own dialog was called" without opening one.
async function fakeNativeConfirm(dir) {
  const file = path.join(dir, 'features', 'page-hooks.js');
  const stub = `(function () {
  if (window.__claudeHooks) return;
  let calls = 0;
  exportFunction(function () {
    document.documentElement.setAttribute("data-native-confirm", String(++calls));
    return true;
  }, window, { defineAs: "confirm" });
})();
`;
  const src = await readFile(file, 'utf8');
  assert.ok(src.includes('"use strict";\n'));
  await writeFile(file, src.replace('"use strict";\n', `"use strict";\n${stub}`));
}

const { tool, cleanup } = await startHarness({
  wsPort: 47911,
  httpPort: HTTP,
  fixturesDir: fileURLToPath(new URL('fixtures', import.meta.url)),
  patchExtension: fakeNativeConfirm,
});

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

try {
  const { tabId } = await tool('new_tab', { url: `${BASE}/console.html` });
  await sleep(2000);
  const run = async (code) => (await tool('eval_js', { tabId, code })).result;
  const state = () => run('[document.getElementById("out").textContent, document.documentElement.getAttribute("data-native-confirm")]');
  const logs = (args) => tool('console_logs', { tabId, ...args });
  const dialogs = async () => (await tool('dialogs', { tabId })).dialogs;
  const click = (selector) => tool('click', { tabId, selector });

  await check('logs of each level, iframe, circular object', async () => {
    const { entries } = await logs();
    const has = (level, text) => entries.some((e) => e.level === level && e.text.startsWith(text));
    assert.ok(has('log', 'a log line 7') && has('info', 'an info line') && has('warn', 'a warn line')
      && has('error', 'an error line') && has('debug', 'a debug line'), JSON.stringify(entries));
    const all = entries.map((e) => e.text).join('\n');
    assert.match(all, /an error line Error: inside/);
    assert.match(all, /\{name: "circle", self: \[Object\]\} <body>/);
    const framed = entries.find((e) => e.text === 'hello from the frame');
    assert.equal(framed?.frame, `${BASE}/console_frame.html`);
  });

  await check('uncaught error and unhandled rejection', async () => {
    const { entries } = await logs({ level: 'error' });
    assert.ok(entries.some((e) => e.source?.startsWith('uncaught') && e.text.includes('boom uncaught')), JSON.stringify(entries));
    assert.ok(entries.some((e) => e.source === 'unhandledrejection' && e.text.includes('boom rejected')), JSON.stringify(entries));
  });

  await check('pattern, limit, clear', async () => {
    assert.deepEqual((await logs({ pattern: 'warn line' })).entries.map((e) => e.level), ['warn']);
    assert.equal((await logs({ limit: 2 })).entries.length, 2);
    assert.ok((await logs({ clear: true })).entries.length > 2);
    assert.equal((await logs()).entries.length, 0);
    await run('console.log("from eval"); 0');
    assert.deepEqual((await logs()).entries.map((e) => e.text), ['from eval']);
  });

  await check('confirm during a click is dismissed and recorded', async () => {
    const t = Date.now();
    const r = await click('#ask');
    assert.ok(Date.now() - t < 5000, 'click hung');
    assert.deepEqual(r.popups?.map((d) => [d.type, d.message, d.answer]), [['confirm', 'Delete account?', false]], JSON.stringify(r));
    assert.match(r.popupsNote, /firefox_dialog_answer/);
    assert.equal((await click('#out')).popups, undefined, 'mentioned twice');
    assert.deepEqual(await state(), ['false', null]);
    const last = (await dialogs()).at(-1);
    assert.deepEqual([last.type, last.message, last.answer], ['confirm', 'Delete account?', false]);
  });

  await check('alert and prompt do not block', async () => {
    await click('#warn');
    assert.equal((await state())[0], 'after alert');
    await click('#name');
    assert.equal((await state())[0], 'null');
    assert.deepEqual((await dialogs()).slice(-2).map((d) => [d.type, d.answer]), [['alert', 'dismissed'], ['prompt', null]]);
  });

  await check('dialog_answer accepts exactly once', async () => {
    await tool('dialog_answer', { tabId, accept: true });
    await click('#ask');
    assert.deepEqual(await state(), ['true', null]);
    await click('#ask');
    assert.deepEqual(await state(), ['false', null]);
    await tool('dialog_answer', { tabId, accept: true, text: 'Ada' });
    await click('#name');
    assert.equal((await state())[0], 'Ada');
  });

  await check('after 5s without Claude the native confirm is called', async () => {
    const before = (await dialogs()).length;
    await click('#later');
    await sleep(8500); // no page method in between, or the tab would count as active
    assert.deepEqual(await state(), ['true', '1']);
    assert.equal((await dialogs()).length, before);
  });

  await check('a page that asks until it hears "yes" gets the real dialog, not an endless loop', async () => {
    await tool('navigate', { tabId, url: `${BASE}/console.html` });
    assert.equal(await run('let n = 0; while (!confirm("Agree?") && n < 5000) n++; n'), 20);
    assert.equal((await state())[1], '1'); // the 21st was the browser's own (the stand-in says yes)
    await sleep(2100);
  });

  await check('looking at a tab leaves its dialogs to the user', async () => {
    await run('setTimeout(() => { document.getElementById("out").textContent = String(confirm("mine?")); }, 7000); 0');
    await sleep(5500); // Claude's last action is over
    await tool('get_text', { tabId });
    await tool('screenshot', { tabId });
    await sleep(2500);
    assert.equal((await tool('get_text', { tabId })).text.includes('true'), true, 'answered automatically');
    assert.ok(!(await dialogs()).some((d) => d.message === 'mine?'));
  });

  await check('strict CSP page: hooks work, confirm on load is dismissed', async () => {
    const r = await tool('navigate', { tabId, url: `${BASE}/console_csp.html` });
    assert.equal(r.title, 'CSP fixture');
    // eval_js is blocked by this CSP, so read the page text (the stub would give "true").
    assert.equal((await tool('get_text', { tabId })).text.trim(), 'false');
    assert.ok((await logs()).entries.some((e) => e.text === 'csp page log'));
    assert.equal((await dialogs()).at(-1).message, 'CSP confirm?');
  });

  await check('confirm on load during navigate and reload is dismissed (10 loads)', async () => {
    const seen = [];
    await tool('navigate', { tabId, url: `${BASE}/console_load.html` });
    seen.push(await state());
    for (let i = 0; i < 9; i++) {
      await sleep(5500 * (i % 4 === 0)); // some from an idle tab
      await tool('reload', { tabId });
      seen.push(await state());
    }
    assert.deepEqual(seen, Array(10).fill(['false', null]), 'per load [answer, native calls]: ' + JSON.stringify(seen));
  });
  await check('confirm on load after a link click, history and new_tab', async () => {
    await tool('navigate', { tabId, url: `${BASE}/console.html` });
    await click('#go');
    await sleep(1000);
    assert.deepEqual(await state(), ['false', null], 'click');
    await tool('go_back', { tabId });
    await tool('go_forward', { tabId });
    await sleep(500);
    const [answer, native] = await state();
    assert.ok(answer === 'false' && native === null, 'history: ' + answer + ' ' + native);
    const other = (await tool('new_tab', { url: `${BASE}/console_load.html?new` })).tabId;
    await sleep(2000);
    const r = await tool('eval_js', { tabId: other, code: 'document.getElementById("out").textContent' });
    assert.equal(r.result, 'false', 'new_tab');
  });
  // alert() has no stand-in here: a real one would block the tab and hang the next call.
  await check('a real alert on load never blocks: link click, back, forward (5 rounds)', async () => {
    for (let i = 0; i < 5; i++) {
      await tool('navigate', { tabId, url: `${BASE}/console.html` });
      await click('#goalert');
      await sleep(i % 2 ? 700 : 200);
      assert.equal((await state())[0], 'went on', `click, round ${i}`);
      const t = Date.now();
      await tool('go_back', { tabId });
      await tool('go_forward', { tabId });
      assert.equal((await state())[0], 'went on', `forward, round ${i}`);
      assert.ok(Date.now() - t < 5000, `back and forward took ${Date.now() - t} ms`);
    }
  });
  await check('a load Claude did not cause is native again', async () => {
    await tool('navigate', { tabId, url: `${BASE}/console_load.html` });
    for (let i = 0; i < 3; i++) {
      await run('setTimeout(() => location.reload(), 7000); 0');
      await sleep(10000); // the tab is in the background, where timers can run late
      const seen = [...await state(), ...await run('[performance.getEntriesByType("navigation")[0].type, Math.round(performance.now())]')];
      assert.deepEqual(seen.slice(0, 2), ['true', '1'], JSON.stringify(seen));
    }
  });
} finally {
  await cleanup();
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
