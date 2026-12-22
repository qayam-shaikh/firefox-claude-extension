// Trusted input e2e (headless). Two Firefox runs: with and without the BiDi server.
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';
import { createBidi } from '../../server/bidi.js';

const WS = 47919, HTTP = 8779, BIDI = 9339;
const BASE = `http://127.0.0.1:${HTTP}`;
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

function helpers({ tool }) {
  let tab;
  const js = async (code, tabId = tab) => (await tool('eval_js', { tabId, code })).result;
  return {
    js,
    get tab() { return tab; },
    async open() {
      tab = (await tool('new_tab', { url: `${BASE}/bidi.html` })).tabId;
      await tool('wait_for', { tabId: tab, selector: '#cover' });
      return tab;
    },
    async fresh() {
      await tool('navigate', { tabId: tab, url: `${BASE}/bidi.html` });
    },
    events: (type, id, tabId) => js(`log.filter((e) => e.type === ${JSON.stringify(type)} && ${id === undefined ? 'true' : `e.id === ${JSON.stringify(id)}`})`, tabId),
  };
}

async function run(label, firefoxArgs, body) {
  console.log(`\n== ${label}`);
  const h = await startHarness({
    wsPort: WS, httpPort: HTTP, fixturesDir, firefoxArgs,
    prefs: { 'remote.prefs.recommended': false }, // what enable-trusted-input.sh sets
    env: { FIREFOX_CLAUDE_BIDI_PORT: String(BIDI) },
  });
  try { await body(h, helpers(h)); }
  catch (e) { failed++; console.log(`FAIL ${label}: ${e.stack}`); }
  finally { await h.cleanup(); }
}

await run('with --remote-debugging-port', [`--remote-debugging-port=${BIDI}`], async ({ tool, client }, p) => {
  await p.open();
  const tabId = p.tab;
  const trusted = (r) => assert.equal(r.mode, 'trusted', JSON.stringify(r));

  await check('click is trusted and happens once', async () => {
    trusted(await tool('click', { tabId, selector: '#btn' }));
    assert.deepEqual((await p.events('click', 'btn')).map((e) => e.trusted), [true]);
    assert.equal(await p.js('document.documentElement.hasAttribute("data-claude-bidi")'), false, 'marker left behind');
  });

  await check('click by coordinates and by ref', async () => {
    const at = await p.js('(() => { const r = document.getElementById("btn").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    trusted(await tool('click', { tabId, x: at[0], y: at[1] }));
    const snap = await tool('snapshot', { tabId });
    trusted(await tool('click', { tabId, ref: snap.elements.find((e) => e.name === 'Press').ref }));
    assert.equal((await p.events('click', 'btn')).filter((e) => e.trusted).length, 3);
  });

  await check('typing Unicode, append, clear, long text', async () => {
    const text = 'héllo Wörld — 日本語 ñ 👨‍👩‍👧 {"q":1} A+b';
    trusted(await tool('type', { tabId, selector: '#text', text }));
    assert.equal(await p.js('document.getElementById("text").value'), text);
    assert.ok((await p.events('keydown', 'text')).every((e) => e.trusted));
    trusted(await tool('type', { tabId, selector: '#text', text: '!' }));
    assert.equal(await p.js('document.getElementById("text").value'), text + '!');
    const long = 'abcdefghij'.repeat(23);
    const start = Date.now();
    trusted(await tool('type', { tabId, selector: '#text', text: long, clear: true }));
    console.log(`  230 characters in ${Date.now() - start} ms`);
    assert.equal(await p.js('document.getElementById("text").value'), long);
    trusted(await tool('type', { tabId, selector: '#text', text: '', clear: true }));
    assert.equal(await p.js('document.getElementById("text").value'), '');
  });

  await check('typing without a ref: over what is selected, else at the caret', async () => {
    const text = () => p.js('document.getElementById("text").value');
    trusted(await tool('type', { tabId, selector: '#text', text: 'old text' }));
    trusted(await tool('click', { tabId, selector: '#text', count: 3 }));
    trusted(await tool('type', { tabId, text: 'new' }));
    assert.equal(await text(), 'new');
    trusted(await tool('press_key', { tabId, key: 'ArrowLeft' }));
    trusted(await tool('type', { tabId, text: '12' }));
    assert.equal(await text(), 'ne12w');
    trusted(await tool('type', { tabId, text: '', clear: true }));
    assert.equal(await text(), '');
  });

  await check('textarea and contenteditable, submit', async () => {
    trusted(await tool('type', { tabId, selector: '#area', text: 'one\ntwo' }));
    assert.equal(await p.js('document.getElementById("area").value'), 'one\ntwo');
    trusted(await tool('type', { tabId, selector: '#rich', text: ' more\nnext' }));
    assert.equal((await p.js('document.getElementById("rich").innerText')).replace(/\u00a0/g, ' ').trim(), 'start more\nnext');
    trusted(await tool('type', { tabId, selector: '#text', text: 'zz', submit: true }));
    assert.deepEqual((await p.events('submit', 'form')).map((e) => e.trusted), [true]);
  });

  await check('keys and combos', async () => {
    await p.js('document.getElementById("text").value = "abc"; document.getElementById("text").focus(); log.length = 0');
    trusted(await tool('press_key', { tabId, key: 'Escape' }));
    assert.deepEqual((await p.events('keydown')).map((e) => [e.key, e.trusted]), [['Escape', true]]);
    trusted(await tool('press_key', { tabId, key: 'ctrl+a' }));
    trusted(await tool('press_key', { tabId, key: 'Backspace' }));
    assert.equal(await p.js('document.getElementById("text").value'), '');
    trusted(await tool('press_key', { tabId, key: 'Tab' }));
    assert.notEqual(await p.js('document.activeElement.id'), 'text');
    await assert.rejects(tool('press_key', { tabId, key: 'ctrl+v', mode: 'trusted' }), /clipboard/);
  });

  await check('hover is trusted', async () => {
    trusted(await tool('hover', { tabId, selector: '#hov' }));
    assert.ok((await p.events('mouseover', 'hov')).some((e) => e.trusted));
    assert.equal(await p.js('document.getElementById("hov").matches(":hover")'), true);
  });

  await check('drag with pointer events is trusted', async () => {
    trusted(await tool('drag', { tabId, from: { selector: '#knob' }, to: { selector: '#end' } }));
    const [up] = await p.events('pointerup', 'knob').then(async (e) => (e.length ? e : p.events('pointerup')));
    assert.ok(up?.trusted, JSON.stringify(up));
    assert.ok(parseInt(up.data, 10) > 200, 'knob at ' + up.data);
    assert.ok(await p.js('rested') >= 80, 'let go while still moving: ' + await p.js('rested'));
  });

  await check('HTML5 drag and drop: auto uses synthetic events, trusted refuses', async () => {
    await p.js('log.length = 0');
    const r = await tool('drag', { tabId, from: { selector: '#card' }, to: { selector: '#zone' } });
    assert.equal(r.mode, 'dom');
    assert.match(r.note, /HTML5/);
    assert.deepEqual((await p.events('drop')).map((e) => [e.trusted, e.data]), [[false, 'payload']]);
    await assert.rejects(tool('drag', { tabId, from: { selector: '#card' }, to: { selector: '#zone' }, mode: 'trusted' }), /HTML5/);
  });

  await check('a click still works after a drag', async () => {
    await p.js('log.length = 0');
    trusted(await tool('click', { tabId, selector: '#btn' }));
    assert.equal((await p.events('click', 'btn')).length, 1);
  });

  await check('covered element: auto falls back, trusted refuses', async () => {
    const r = await tool('click', { tabId, selector: '#under' });
    assert.equal(r.mode, 'dom');
    assert.match(r.note, /covered/);
    await assert.rejects(tool('click', { tabId, selector: '#under', mode: 'trusted' }), /covered/);
  });

  await check('shift+click on a link opens nothing in front of the user', async () => {
    const tabs = (await tool('list_tabs')).length;
    await assert.rejects(tool('click', { tabId, selector: '#link', modifiers: ['shift'], mode: 'trusted' }), /in front of the user/);
    const r = await tool('click', { tabId, selector: '#link', modifiers: ['shift'] });
    assert.equal(r.mode, 'dom');
    assert.match(r.note, /in front of the user.*firefox_new_tab with/);
    await sleep(500);
    assert.equal((await tool('list_tabs')).length, tabs);
    assert.match(await p.js('location.pathname'), /bidi\.html/);
  });

  await check('wheel scroll is trusted', async () => {
    await p.js('scrollTo(0, 0); log.length = 0');
    trusted(await tool('scroll', { tabId, dy: 500 }));
    await sleep(700);
    assert.ok((await p.events('wheel')).some((e) => e.trusted), 'no trusted wheel event');
    const y = await p.js('scrollY');
    assert.ok(y > 100, 'scrollY ' + y);
    await p.js('scrollTo(0, 0)');
  });

  await check('background tab gets input without becoming active', async () => {
    await p.fresh();
    const other = (await tool('new_tab', { url: `${BASE}/bidi2.html` })).tabId;
    await sleep(500);
    const active = async () => (await tool('list_tabs')).find((t) => t.active).tabId;
    assert.equal(await active(), other);
    trusted(await tool('click', { tabId, selector: '#btn' }));
    trusted(await tool('type', { tabId, selector: '#text', text: 'behind ü' }));
    trusted(await tool('hover', { tabId, selector: '#hov' }));
    trusted(await tool('press_key', { tabId, key: 'Escape' }));
    const scrolled = await tool('scroll', { tabId, dy: 300 });
    assert.equal(scrolled.mode, 'dom', JSON.stringify(scrolled));
    await sleep(300);
    assert.ok(await p.js('scrollY') > 100, 'background tab did not scroll');
    assert.equal(await active(), other, 'the background tab was activated');
    assert.deepEqual((await p.events('click', 'btn')).map((e) => e.trusted), [true]);
    assert.equal(await p.js('document.getElementById("text").value'), 'behind ü');
    assert.ok((await p.events('mouseover', 'hov')).some((e) => e.trusted), 'no hover');
    await tool('close_tab', { tabId: other });
  });

  await check('a page behind hears about focus and edits, a page in front hears it once', async () => {
    const wanted = 'focus one, click one, input one, change one, blur one, focus two, input two, change two, blur two, focus btn, click btn';
    const edits = async (id) => {
      await js(id, 'log.length = 0');
      trusted(await tool('click', { tabId: id, selector: '#one' }));
      for (const key of ['x', 'Tab', 'y']) trusted(await tool('press_key', { tabId: id, key }));
      trusted(await tool('click', { tabId: id, selector: '#btn' }));
      return (await js(id, 'log.filter((e) => !/^focus(in|out) /.test(e))')).join(', ');
    };
    const js = async (id, code) => (await tool('eval_js', { tabId: id, code })).result;
    const page = (await tool('new_tab', { url: `${BASE}/background.html` })).tabId;
    await tool('wait_for', { tabId: page, selector: '#panel' });
    assert.equal(await edits(page), wanted, 'in front');
    const other = (await tool('new_tab', { url: `${BASE}/bidi2.html` })).tabId;
    while (!await js(page, 'document.hidden')) await sleep(100);
    assert.equal(await edits(page), wanted, 'behind');
    for (const id of [other, page]) await tool('close_tab', { tabId: id });
  });

  await check('a click that navigates is not an error', async () => {
    await p.fresh();
    trusted(await tool('click', { tabId, selector: '#link' }));
    await sleep(1500);
    await tool('wait_for', { tabId, text: 'second page' });
    assert.equal((await tool('list_tabs')).find((t) => t.tabId === tabId).url, `${BASE}/bidi2.html`);
    await p.fresh();
  });

  await check('dom mode on request: hover and HTML5 drag, not trusted', async () => {
    assert.equal((await tool('hover', { tabId, selector: '#hov', mode: 'dom' })).mode, 'dom');
    assert.equal((await tool('drag', { tabId, from: { selector: '#card' }, to: { selector: '#zone' }, mode: 'dom' })).mode, 'dom');
    assert.equal((await tool('drag', { tabId, from: { selector: '#knob' }, to: { selector: '#end' }, mode: 'dom' })).mode, 'dom');
    assert.ok((await p.events('mouseover', 'hov')).some((e) => !e.trusted));
    assert.deepEqual((await p.events('drop')).map((e) => [e.trusted, e.data]), [[false, 'payload']]);
    assert.ok(parseInt(await p.js('document.getElementById("knob").style.left'), 10) > 200);
  });

  await check('our session leaves dialogs for the user', async () => {
    // The page asks 8s after loading, when Claude has stopped using the tab (5s).
    const t = (await tool('new_tab', { url: `${BASE}/bidi-dialog.html` })).tabId;
    await sleep(10500);
    const title = (await tool('list_tabs')).find((x) => x.tabId === t).title;
    assert.equal(title, 'waiting', 'the confirm() was answered automatically');
    await tool('close_tab', { tabId: t });
  });

  console.log('  info: navigator.webdriver =', await p.js('navigator.webdriver'));

  await check('the session is free again after the MCP server exits', async () => {
    const second = createBidi({ port: BIDI });
    await assert.rejects(second.connect(), /taken/);
    await client.close();
    await sleep(500);
    const third = createBidi({ port: BIDI });
    await third.connect();
    third.close();
  });
});

await run('without the flag', [], async ({ tool }, p) => {
  await p.open();
  const tabId = p.tab;

  await check('auto uses synthetic events as before', async () => {
    assert.equal((await tool('click', { tabId, selector: '#btn' })).mode, 'dom');
    assert.equal((await tool('type', { tabId, selector: '#text', text: 'plain' })).mode, 'dom');
    assert.equal((await tool('press_key', { tabId, key: 'Escape' })).mode, 'dom');
    assert.equal((await tool('scroll', { tabId, dy: 200 })).mode, 'dom');
    assert.equal((await tool('hover', { tabId, selector: '#hov' })).mode, 'dom');
    assert.equal(await p.js('document.getElementById("text").value'), 'plain');
    assert.deepEqual((await p.events('click', 'btn')).map((e) => e.trusted), [false]);
    assert.equal(await p.js('navigator.webdriver'), false);
  });

  await check('trusted says how to enable it', async () => {
    await assert.rejects(tool('click', { tabId, selector: '#btn', mode: 'trusted' }), /enable-trusted-input\.sh/);
  });
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
