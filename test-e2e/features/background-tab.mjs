// Everyday input (no trusted input) in a tab the user is not looking at. (headless)
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const httpPort = 8790;
const BASE = `http://127.0.0.1:${httpPort}`;
const LIMIT_MS = 10000;
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

const h = await startHarness({ wsPort: 47930, httpPort, fixturesDir });
const { tool } = h;
let failed = 0;
let tabId, front;

const js = async (code) => (await tool('eval_js', { tabId, code })).result;
const value = (id) => js(`document.getElementById(${JSON.stringify(id)}).value`);
const focused = () => js('document.activeElement.id');
const log = () => js('log.splice(0)');
const focusLog = async () => (await log()).filter((e) => /^(focus|focusin|blur|focusout|change) /.test(e));
const click = (selector, more) => tool('click', { tabId, selector, ...more });
const press = (key, more) => tool('press_key', { tabId, key, ...more });
const inFront = async () => (await tool('list_tabs')).find((t) => t.active).tabId;

async function check(name, fn) {
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${LIMIT_MS / 1000}s`)), LIMIT_MS); });
  try { await log(); await Promise.race([fn(), limit]); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
  finally { clearTimeout(timer); }
}

try {
  tabId = (await tool('new_tab', { url: `${BASE}/background.html` })).tabId;
  await tool('wait_for', { tabId, selector: '#panel' });
  const moved = ['blur one', 'focusout one', 'focus two', 'focusin two'];
  await check('in front: focus events come once', async () => {
    await click('#one');
    await log();
    await click('#two');
    assert.deepEqual(await focusLog(), moved);
  });

  const inShadow = async () => {
    await click('#btn');
    await log();
    const [x, y] = await js('(() => { const r = host.shadowRoot.getElementById("s1").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    await tool('click', { tabId, x, y });
    await press('a');
    await press('Tab');
    return (await log()).filter((e) => /^(focus|blur|change) /.test(e));
  };
  const inShadowLog = ['blur btn', 'focus host', 'focus s1', 'change s1', 'blur s1', 'focus s2'];
  await check('in front: focus events inside a component come once', async () => assert.deepEqual(await inShadow(), inShadowLog));

  front = (await tool('new_tab', { url: `${BASE}/bidi2.html` })).tabId;
  await check('the tab goes to the background', async () => {
    await log();
    assert.equal(await inFront(), front);
    while (!await js('document.hidden')) await sleep(100);
  });
  await check('in the background: the same focus events', async () => {
    await click('#one');
    assert.deepEqual(await focusLog(), ['focus one', 'focusin one'], 'it already heard that it lost the focus');
    await click('#two');
    assert.deepEqual(await focusLog(), moved);
  });
  await check('in the background: the same inside a component', async () => assert.deepEqual(await inShadow(), inShadowLog));
  await check('click: button, checkbox, link', async () => {
    await click('#btn');
    assert.ok((await log()).includes('click btn'));
    await click('#box');
    assert.equal(await js('document.getElementById("box").checked'), true);
    await click('#link');
    assert.equal(await js('location.hash'), '#there');
  });
  await check('letters go into the focused field', async () => {
    await click('#one');
    assert.equal(await focused(), 'one');
    for (const key of ['h', 'i', '!']) await press(key);
    assert.equal(await value('one'), 'hi!');
    assert.equal((await log()).filter((e) => e === 'input one').length, 3);
  });
  await check('arrow keys, shift and repeat move the caret', async () => {
    await press('ArrowLeft', { repeat: 2 });
    await press('shift+ArrowRight');
    assert.deepEqual(await js('[one.selectionStart, one.selectionEnd]'), [1, 2]);
  });
  await check('ctrl+a, Backspace', async () => {
    await press('ctrl+a');
    assert.deepEqual(await js('[one.selectionStart, one.selectionEnd]'), [0, 3]);
    await press('Backspace');
    assert.equal(await value('one'), '');
  });
  await check('Enter sends the form once, change comes first', async () => {
    await press('x');
    await log();
    await press('Enter');
    const events = await log();
    assert.equal(events.filter((e) => e === 'submit form').length, 1, events.join(', '));
    assert.ok(events.includes('change one') && events.indexOf('change one') < events.indexOf('submit form'), events.join(', '));
  });
  await check('Tab moves on: the page hears the edit and the move', async () => {
    await press('y');
    await log();
    await press('Tab');
    assert.equal(await focused(), 'two');
    assert.deepEqual(await focusLog(), ['change one', ...moved]);
    await press('shift+Tab');
    assert.equal(await focused(), 'one');
    assert.ok(!(await focusLog()).some((e) => e.startsWith('change')), 'change without an edit');
  });
  await check('a field that the page focused itself', async () => {
    await click('#btn');
    await js('one.focus()');
    await log();
    await press('q');
    await press('Tab');
    assert.deepEqual(await focusLog(), ['blur btn', 'focusout btn', 'focus one', 'focusin one', 'change one', ...moved]);
  });
  await check('firefox_type: one change, focus events', async () => {
    await click('#btn');
    await log();
    await tool('type', { tabId, selector: '#two', text: 'typed' });
    await click('#btn');
    assert.deepEqual(await focusLog(), ['blur btn', 'focusout btn', 'focus two', 'focusin two', 'change two', 'blur two', 'focusout two', 'focus btn', 'focusin btn']);
  });
  await check('Enter in a textarea and in rich text', async () => {
    await click('#area');
    for (const key of ['a', 'Enter', 'b']) await press(key);
    assert.equal(await value('area'), 'a\nb');
    await click('#rich');
    await press('End');
    for (const key of ['Enter', 'z']) await press(key);
    assert.equal((await js('rich.innerText')).trim().replace(/\n+/g, '\n'), 'rich\nz');
  });
  await check('double click selects a word, right click reaches the page', async () => {
    await click('#words', { count: 2 });
    assert.match(await js('getSelection().toString()'), /^\s*(alpha|beta|gamma)?\s*$/);
    assert.ok((await log()).includes('dblclick words'));
    await click('#btn', { button: 'right' });
    assert.ok((await log()).includes('contextmenu btn'));
  });
  await check('scroll the page and a panel, both ways', async () => {
    assert.deepEqual((await tool('scroll', { tabId, dy: 300 })).scrolled, { x: 0, y: 300 });
    assert.equal(await js('scrollY'), 300);
    await js('scrollTo(0, 0)');
    assert.deepEqual((await tool('scroll', { tabId, selector: '#panel', dx: 40, dy: 50 })).scrolled, { x: 40, y: 50 });
  });
  await check('scrolling right after typing is not undone', async () => {
    await js('scrollTo(0, 0)');
    await tool('type', { tabId, selector: '#one', text: 'z' });
    assert.deepEqual((await tool('scroll', { tabId, dy: 300 })).scrolled, { x: 0, y: 300 });
    await sleep(1500);
    assert.equal(await js('scrollY'), 300);
  });
  await check('it stayed in the background', async () => {
    assert.equal(await inFront(), front);
    assert.equal(await js('document.hidden'), true);
  });
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e.stack}`);
} finally {
  await h.cleanup();
}
process.exit(failed ? 1 : 0);
