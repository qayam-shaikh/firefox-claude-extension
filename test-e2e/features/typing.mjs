// firefox_type without trusted input: forms are sent exactly once, rich text grows at the end. (headless)
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const httpPort = 8792;
const BASE = `http://127.0.0.1:${httpPort}`;
const LIMIT_MS = 10000;
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

const h = await startHarness({ wsPort: 47932, httpPort, fixturesDir });
const { tool } = h;
let failed = 0;
let tabId;

const js = async (code) => (await tool('eval_js', { tabId, code })).result;
const type = (selector, text, more) => tool('type', { tabId, selector, text, mode: 'dom', ...more });
const send = (selector, text) => type(selector, text, { submit: true });
const value = (id) => js(`document.getElementById('${id}').value`);
const html = (id) => js(`document.getElementById('${id}').innerHTML`);
const set = (id, markup) => js(`document.getElementById('${id}').innerHTML = ${JSON.stringify(markup)}`);
// The text as shown, so <br> and paragraphs both count as line ends.
const shown = async (id) => (await js(`document.getElementById('${id}').innerText`)).replace(/\n+$/, '');
const submits = async () => (await js('log.splice(0)')).filter((e) => e.startsWith('submit '));
const sent = () => js('sent.splice(0)');

async function check(name, fn) {
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${LIMIT_MS / 1000}s`)), LIMIT_MS); });
  const run = async () => {
    await js('log.splice(0); sent.splice(0); document.activeElement.blur()');
    await fn();
  };
  try { await Promise.race([run(), limit]); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.replace(/\s*\n\s*/g, ' ')}`); }
  finally { clearTimeout(timer); }
}

async function open() {
  tabId = (await tool('new_tab', { url: `${BASE}/typing.html` })).tabId;
  await tool('wait_for', { tabId, selector: '#handled p' });
}

// Run again in a tab that isn't in front, so each starts from an empty field.
const important = [
  ['a form is sent once, one input and one change', async () => {
    await js('q.value = ""');
    await send('#q', 'hello');
    await sleep(200);
    assert.deepEqual(await js('log.splice(0)'), ['input q', 'change q', 'submit normal']);
  }],
  ['a page that handles Enter sends once', async () => {
    await js('ownq.value = ""');
    await send('#ownq', 'hi');
    await sleep(200);
    assert.deepEqual(await sent(), ['ownq hi']);
    assert.deepEqual(await submits(), []);
  }],
  ['a search box without a form gets keyCode 13', async () => {
    await js('search.value = ""');
    await send('#search', 'cats');
    assert.deepEqual(await sent(), ['search cats']);
  }],
  ['a chat textarea sends, without a line break', async () => {
    await js('chat.value = ""');
    await send('#chat', 'yo');
    assert.deepEqual(await sent(), ['chat yo']);
    assert.equal(await value('chat'), 'yo');
  }],
  ['a chat contenteditable sends, without a line break', async () => {
    await set('richchat', '');
    await send('#richchat', 'yo');
    assert.deepEqual(await sent(), ['richchat yo']);
    assert.equal(await shown('richchat'), 'yo');
  }],
  ['a form is sent from a textarea, once', async () => {
    await js('document.getElementById("body").value = ""');
    await send('#body', 'post');
    await sleep(200);
    assert.deepEqual(await submits(), ['submit post']);
    assert.equal(await value('body'), 'post');
  }],
  ['rich text grows at the end and keeps its formatting', async () => {
    await set('doc', '<p>one <b>bold</b> two</p>\n');
    await type('#doc', ' three');
    assert.equal(await shown('doc'), 'one bold two three');
    assert.equal(await js('doc.querySelector("b").textContent'), 'bold');
  }],
  ['an editor that follows selectionchange inserts at the end', async () => {
    await set('tracked', '<p>first</p>');
    await type('#tracked', ' last');
    assert.equal(await shown('tracked'), 'first last');
  }],
];

// Editors with their own text (fixtures/editors.js).
const reset = (id, text = '') => js(`editors['${id}'].reset(${JSON.stringify(text)})`);
const text = (id) => js(`editors['${id}'].text()`);
const CODE = 'function f() {\n  return "(";\n}';
const editors = [
  ['an editor that reads the selection in a timer gets the text at the end', async () => {
    await reset('late', 'first');
    await type('#late', ' last');
    assert.equal(await text('late'), 'first last');
    await type('#late', 'new', { clear: true });
    assert.equal(await text('late'), 'new');
  }],
  ['an editor that redraws in a timer gets the text once', async () => {
    await reset('redraw', 'old');
    await type('#redraw', 'new', { clear: true });
    await type('#redraw', ' more');
    assert.equal(await text('redraw'), 'new more');
    await type('#redraw', 'a\nb', { clear: true });
    assert.equal(await text('redraw'), 'a\nb');
    assert.equal(await js('editors.redraw.broken()'), 0);
  }],
  ['code editors: clear replaces, a ref appends at the end', async () => {
    for (const [id, target] of [['cm', '#cm textarea'], ['cm', '#cm pre'], ['own-code', '#own-code textarea']]) {
      await reset(id, 'old\ntext');
      await type(target, CODE, { clear: true });
      assert.equal(await text(id), CODE, target);
      await reset(id, 'start');
      await type(target, ' // hi');
      assert.equal(await text(id), 'start // hi', target);
      await tool('type', { tabId, text: '!', mode: 'dom' });
      assert.equal(await text(id), 'start // hi!', `${target}, at the caret`);
      await type(target, '', { clear: true });
      assert.equal(await text(id), '', target);
    }
  }],
  ['a terminal gets the text once', async () => {
    await reset('term');
    await type('#term textarea', 'help', { submit: true });
    assert.equal(await text('term'), 'help\r');
    await tool('type', { tabId, text: 'ls', mode: 'dom' });
    assert.equal(await text('term'), 'help\rls');
  }],
  ['a date segment takes digits', async () => {
    await reset('day');
    await type('#day', '22');
    assert.equal(await text('day'), '22');
    await type('#day', '7', { clear: true });
    assert.equal(await text('day'), '07');
  }],
  ['a field that resets itself after getting the focus keeps the text', async () => {
    await reset('picker');
    await type('#picker', '2025-03-15');
    await sleep(100);
    assert.equal(await text('picker'), '2025-03-15');
  }],
];

try {
  await open();
  for (const [name, fn] of editors) await check(name, fn);
  for (const [name, fn] of important) await check(name, fn);

  await check('a keydown handler that does not cancel: one submit', async () => {
    await send('#keyedq', 'x');
    await sleep(200);
    assert.deepEqual((await js('log.splice(0)')).filter((e) => /^(keydown|submit)/.test(e)), ['keydown 13', 'submit keyed']);
  });
  await check('a textarea whose page cancels Enter: nothing more', async () => {
    await send('#caughtq', 'mine');
    await sleep(200);
    assert.deepEqual(await sent(), ['caughtq mine']);
    assert.deepEqual(await submits(), []);
  });
  await check('a page that submits on keyup: one submit', async () => {
    await send('#onupq', 'up');
    await sleep(200);
    assert.deepEqual(await submits(), ['submit onup']);
  });
  await check('a form inside a component: one submit', async () => {
    await js('inner.getElementById("insideq").focus()');
    await tool('type', { tabId, text: 'in', submit: true, mode: 'dom' });
    await sleep(200);
    assert.deepEqual(await submits(), ['submit inside']);
    assert.equal(await js('inner.getElementById("insideq").value'), 'in');
  });
  await check('a form is sent from rich text, once', async () => {
    await send('#boxedrich', 'r');
    await sleep(200);
    assert.deepEqual(await submits(), ['submit boxed']);
    assert.equal(await shown('boxedrich'), 'r');
  });
  await check('textarea and rich text without a form say so', async () => {
    for (const id of ['loose', 'looserich']) {
      const { note } = await send(`#${id}`, 'z');
      assert.match(note ?? '', /Enter was sent, but there is no form/);
    }
    assert.equal(await value('loose'), 'z');
    assert.equal(await shown('looserich'), 'z');
  });
  await check('a form that Enter does not send says so', async () => {
    await js(`document.body.insertAdjacentHTML('beforeend', '<form id="pair"><input id="pair1"><input id="pair2"></form><form id="need"><input id="need1"><input required><button>Go</button></form>')`);
    for (const id of ['pair1', 'need1']) assert.match((await send(`#${id}`, 'z')).note ?? '', /the form was not sent/, id);
    assert.match((await send('#react', 'z')).note ?? '', /there is no form to send/);
    await js('react.value = ""; model = ""');
    assert.deepEqual(await submits(), []);
    for (const id of ['q', 'ownq', 'keyedq', 'search']) assert.equal((await send(`#${id}`, 'z')).note, undefined, id);
  });
  await check('a field that cannot take the focus: Enter is not pressed elsewhere', async () => {
    await js('q.value = "other"');
    await tool('click', { tabId, selector: '#q' });
    await js('log.splice(0)');
    const { note } = await tool('type', { tabId, selector: '#offq', text: 'a', submit: true, mode: 'dom' });
    assert.match(note ?? '', /could not take the focus/);
    await sleep(200);
    assert.deepEqual(await submits(), []);
  });
  const typeHere = (text) => tool('type', { tabId, text, mode: 'dom' });
  const press = (key, repeat = 1) => tool('press_key', { tabId, key, repeat, mode: 'dom' });
  await check('without a ref: over what is selected, else at the caret', async () => {
    for (const id of ['q', 'chat', 'doc']) {
      const text = () => (id === 'doc' ? shown('doc') : value(id));
      if (id === 'doc') await set('doc', '<p>old text</p>');
      else await js(`${id}.value = 'old text'`);
      await tool('click', { tabId, selector: id === 'doc' ? '#doc p' : `#${id}`, count: 3, mode: 'dom' });
      await typeHere('new');
      assert.equal(await text(), 'new', id);
      await press('ArrowLeft', 2);
      await typeHere('12');
      await typeHere('3');
      assert.equal(await text(), 'n123ew', id);
    }
  });
  await check('a controlled input that rewrites its value', async () => {
    await type('#react', 'ab');
    await type('#react', 'cd');
    assert.equal(await js('model'), 'ABCD');
    assert.equal(await value('react'), 'ABCD');
  });
  await check('rich text: appends after the last block', async () => {
    await set('doc', '<p>a</p><ul><li><i>b</i></li></ul>');
    await type('#doc', 'c');
    assert.equal((await shown('doc')).replace(/\n+/g, '\n'), 'a\nbc');
    assert.equal(await js('doc.querySelector("li").textContent'), 'bc');
  });
  await check('rich text: a ref to one paragraph appends there', async () => {
    await set('doc', '<p id="p1">a</p><p>b</p>');
    await type('#p1', '1');
    assert.deepEqual(await js('[...doc.children].map((p) => p.textContent)'), ['a1', 'b']);
  });
  await check('rich text: clear replaces everything', async () => {
    await set('doc', '<p>one <b>bold</b></p><p>two</p>');
    await type('#doc', 'new', { clear: true });
    assert.equal(await shown('doc'), 'new');
    await type('#doc', '', { clear: true });
    assert.equal(await shown('doc'), '');
  });
  await check('rich text that cannot take the focus keeps its formatting', async () => {
    await set('hidden', '<p><b>keep</b></p>');
    await type('#hidden', ' more');
    assert.equal(await html('hidden'), '<p><b>keep</b> more</p>');
  });
  await check('an editor that inserts by itself gets the text once', async () => {
    await type('#handled', '!');
    assert.equal(await html('handled'), '<p>own!</p>');
  });
  await check('several lines arrive as lines', async () => {
    await type('#lines', 'a\nb\n\nc');
    assert.equal(await value('lines'), 'a\nb\n\nc');
    await type('#richlines', 'a\nb\n\nc');
    assert.equal(await shown('richlines'), 'a\nb\n\nc');
    await set('doc', '<p>top</p>');
    await type('#doc', '1\r\n2');
    assert.equal(await shown('doc'), 'top1\n2');
  });

  const front = (await tool('new_tab', { url: `${BASE}/bidi2.html` })).tabId;
  await check('the tab goes to the background', async () => {
    assert.equal((await tool('list_tabs')).find((t) => t.active).tabId, front);
    while (!await js('document.hidden')) await sleep(100);
  });
  for (const [name, fn] of [...important, ...editors]) await check(`in the background: ${name}`, fn);
  // A tab that was never in front has had no caret anywhere.
  await open();
  await tool('activate_tab', { tabId: front });
  for (const [name, fn] of important.slice(-2)) await check(`never focused, in the background: ${name}`, fn);
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e.stack}`);
} finally {
  await h.cleanup();
}
process.exit(failed ? 1 : 0);
