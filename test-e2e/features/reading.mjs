// E2E for reading pages: web components, truncation, frames and page changes (headless).
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const WS = 47941;
const HTTP = 8801;
const BASE = `http://127.0.0.1:${HTTP}`;
const here = path.dirname(fileURLToPath(import.meta.url));

const h = await startHarness({ wsPort: WS, httpPort: HTTP, fixturesDir: path.join(here, 'fixtures'), startUrl: `${BASE}/reading.html` });

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

try {
  await sleep(1500);
  const tabId = (await h.tool('list_tabs')).find((t) => t.url.includes('reading.html')).tabId;
  const t = (name, args = {}) => h.tool(name, { tabId, ...args });
  const js = async (code) => (await t('eval_js', { code })).result;
  const log = () => js('log.splice(0)');
  const goto = async (page) => { await t('navigate', { url: `${BASE}/${page}` }); await sleep(300); };
  const elements = async (args) => (await t('snapshot', args)).elements;
  const refOf = async (name) => {
    const found = (await elements()).find((e) => e.name === name);
    assert.ok(found, `no element named ${name}`);
    return found.ref;
  };

  await check('snapshot: open, closed and nested components, at their place', async () => {
    const names = (await elements()).map((e) => e.name);
    assert.deepEqual(names, ['Before', 'Deep button', 'Light child', 'Shut', 'Name', 'Agree', '', 'Query', 'Menu', 'After',
      'Labelled in the component', 'first', 'second', 'Drawn'], names.join(' | '));
  });

  await check('snapshot: an SVG link has its address', async () => {
    assert.equal((await elements()).find((e) => e.name === 'Drawn')?.href, `${BASE}/reading-plain.html`);
  });

  await check('snapshot: names from slots and from aria-labelledby inside the component', async () => {
    const names = (await elements()).map((e) => e.name);
    assert.ok(names.includes('Deep button'), names.join(' | '));
    assert.ok(names.includes('Labelled in the component'), names.join(' | '));
  });

  await check('click: refs inside open-then-closed and closed roots, and by point', async () => {
    await log();
    await t('click', { ref: await refOf('Deep button') });
    await t('click', { ref: await refOf('Shut') });
    assert.deepEqual(await log(), ['deep', 'shut']);
    const shot = await t('screenshot', { ref: await refOf('Shut') });
    assert.match(shot[1].text, /element/);
    const [, x, y] = shot[1].text.match(/x=(\d+) y=(\d+)/);
    await t('click', { x: +x + 5, y: +y + 5 });
    assert.deepEqual(await log(), ['shut']);
  });

  await check('type and press_key in a closed root, with submit', async () => {
    await log();
    const ref = await refOf('Name');
    await t('type', { ref, text: 'Ada' });
    const r = await t('type', { ref, text: ' Lovelace', submit: true });
    assert.equal(r.note, undefined, r.note);
    assert.deepEqual(await log(), ['sent Ada Lovelace']);
    await t('press_key', { key: 'Backspace' });
    assert.equal(await js('vault.peek("nm")'), 'Ada Lovelac');
  });

  await check('form_input, form_fill, select_option and hover with refs inside', async () => {
    await log();
    await t('form_input', { ref: await refOf('Agree'), value: true });
    assert.equal(await js('vault.peek("ck")'), true);
    await t('form_fill', { fields: [{ selector: '#sel', value: 'Banana' }, { ref: await refOf('Query'), value: 'cats' }] });
    assert.deepEqual([await js('vault.peek("sel")'), await js('vault.peek("q")')], ['b', 'cats']);
    await t('select_option', { selector: '#sel', value: 'a' });
    assert.equal(await js('vault.peek("sel")'), 'a');
    await t('hover', { ref: await refOf('Menu') });
    assert.deepEqual(await log(), ['menu over']);
    const [, x, y] = (await t('screenshot', { ref: await refOf('Menu') }))[1].text.match(/x=(\d+) y=(\d+)/);
    await t('hover', { selector: '#before' });
    await t('hover', { x: +x + 5, y: +y + 5 });
    assert.deepEqual(await log(), ['menu over'], 'by point');
  });

  await check('screenshot of an element by selector inside a component', async () => {
    const shot = await t('screenshot', { selector: '#menu' });
    assert.match(shot[1].text, /element #menu .*80x20/);
  });

  await check('finder: document first, then components in page order; errors as before', async () => {
    await log();
    await t('click', { selector: '.dup' }); // #after comes later in the page than the closed one
    assert.deepEqual(await log(), []);
    assert.equal(await js('document.activeElement.id'), 'after');
    const shot = await t('screenshot', { selector: '.twice' });
    const box = await js('(() => { const r = document.querySelector("x-labels").shadowRoot.querySelector(".twice").getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; })()');
    assert.match(shot[1].text, new RegExp(`x=${box[0]} y=${box[1]} `));
    await assert.rejects(t('click', { selector: '#nope' }), /No element matches selector #nope/);
    await assert.rejects(t('click', { ref: 'e999' }), /No element matches ref e999 — take a new snapshot/);
    await assert.rejects(t('click', { selector: '[[' }), /Invalid CSS selector: \[\[/);
    await assert.rejects(t('wait_for', { selector: '[[' }), /Invalid CSS selector: \[\[/);
  });

  await check('get_text: component text in place, slots filled, hidden parts left out', async () => {
    const { text } = await t('get_text');
    const squeezed = text.replace(/\n+/g, '\n');
    assert.match(squeezed, /Before *\n?Card title\nBody text of the card\. Light child\nCARD\nDeep button\nfallback text/, JSON.stringify(text));
    assert.match(text, /Closed part\nShut/);
    assert.match(text, /Labelled in the component/);
    assert.match(text, /Chart label/);
    assert.doesNotMatch(text, /never shown|invisible|no title/);
    assert.equal(text.split('Closed part').length, 2, 'the hidden component must not show');
  });

  await check('wait_for: text and selector inside components', async () => {
    assert.equal((await t('wait_for', { text: 'Closed part', timeoutMs: 1000 })).found, true);
    assert.equal((await t('wait_for', { selector: '#deep', timeoutMs: 1000 })).found, true);
    assert.equal((await t('wait_for', { text: 'never shown', timeoutMs: 500 })).found, false);
  });

  await check('truncation: says what was left out, and only then', async () => {
    const all = await t('snapshot');
    assert.deepEqual(Object.keys(all).sort(), ['elements', 'title', 'url']);
    const cut = await t('snapshot', { maxItems: 3 });
    assert.equal(cut.elements.length, 3);
    assert.deepEqual([cut.truncated, cut.total], [true, all.elements.length]);
    assert.match(cut.note, /3 of \d+ .*maxItems/);
    const whole = await t('get_text');
    assert.deepEqual(Object.keys(whole).sort(), ['text', 'title', 'url']);
    const part = await t('get_text', { maxChars: 10 });
    assert.deepEqual([part.text.length, part.truncated, part.total], [10, true, whole.text.length]);
    assert.match(part.note, /10 of \d+ .*maxChars/);
  });

  await check('scroll: a page that takes the wheel is told as such', async () => {
    const r = await t('scroll', { selector: '#wheel', dy: 50 });
    assert.match(r.note, /used the wheel itself.*screenshot/);
  });

  await check('guard: a page without components gives its innerText', async () => {
    await goto('reading-plain.html');
    const { text } = await t('get_text');
    assert.equal(text, await js('document.body.innerText'));
    assert.match(text, /a slot outside components/);
  });

  await check('frames: listed when visible, with their address', async () => {
    await goto('reading-frames.html');
    const frames = (await elements()).filter((e) => e.role === 'iframe');
    assert.deepEqual(frames.map((f) => f.href.split('?')[1]), ['one', 'two', 'three', 'four', 'small']);
    assert.deepEqual(frames.slice(0, 3).map((f) => f.name), ['Payment form', 'Second', '']);
  });

  await check('frames: get_text names up to three of the useful ones', async () => {
    const { note, truncated } = await t('get_text');
    assert.match(note, /frames is not included \(4 on this page\).*firefox_new_tab/);
    assert.deepEqual(note.match(/\?\w+/g), ['?one', '?two', '?three']);
    assert.equal(truncated, undefined);
  });

  await check('reading while the page keeps being replaced', async () => {
    for (let round = 0; round < 6; round++) {
      await t('navigate', { url: `${BASE}/reading-go.html?n=8&r=${round}${round % 2 ? '&nocache' : ''}` });
      for (let i = 0; i < 4; i++) {
        await t('snapshot');
        await t('get_text');
      }
    }
  });

  for (const [what, query] of [['kept in the back/forward cache', '?later'], ['not cached', '?later&nocache']]) {
    await check(`wait_for lives through a page change (old page ${what})`, async () => {
      await goto(`reading-go.html${query}`);
      assert.equal((await t('wait_for', { text: 'Arrived at last', timeoutMs: 8000 })).found, true);
      await goto(`reading-go.html${query}`);
      assert.equal((await t('wait_for', { selector: '.done', timeoutMs: 8000 })).found, true);
    });
  }

  await check('guard: a command that reached the page is not sent twice', async () => {
    await goto('reading-go.html?nocache');
    await js('sessionStorage.runs = 0');
    await assert.rejects(t('eval_js', { code: 'sessionStorage.runs++; location.href = "reading-plain.html"; new Promise(() => {})' }), /did not respond/);
    await sleep(800);
    assert.equal(await js('sessionStorage.runs'), '1');
  });
} finally {
  await h.cleanup();
}
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
