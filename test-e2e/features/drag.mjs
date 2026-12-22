// firefox_drag with synthetic events, against pages that behave like drag libraries. (headless)
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const httpPort = 8793;
const BASE = `http://127.0.0.1:${httpPort}`;
const LIMIT_MS = 10000;
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));

const h = await startHarness({ wsPort: 47933, httpPort, fixturesDir });
const { tool } = h;
let failed = 0;
let tabId;

const js = async (code) => (await tool('eval_js', { tabId, code })).result;
const state = (name) => js(`state.${name}`);
const drag = (from, to) => tool('drag', { tabId, from: typeof from === 'string' ? { selector: from } : from, to: typeof to === 'string' ? { selector: to } : to, mode: 'dom' });
// The point of a track that puts its handle at the far right.
const end = (track) => js(`(() => { const r = document.getElementById("${track}").getBoundingClientRect(); return { x: r.right - 10, y: r.top + r.height / 2 }; })()`);

async function check(name, fn) {
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${LIMIT_MS / 1000}s`)), LIMIT_MS); });
  const fresh = async () => { await tool('navigate', { tabId, url: `${BASE}/drag.html` }); await fn(); };
  try { await Promise.race([fresh(), limit]); console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.replace(/\s+/g, ' ')}`); }
  finally { clearTimeout(timer); }
}

async function documentSlider() {
  await drag('#docThumb', await end('docTrack'));
  const s = await state('doc');
  assert.equal(s.value, 100);
  assert.equal(s.down, false, 'button still down');
  assert.ok(s.moves >= 8, `${s.moves} moves`);
  assert.ok(s.buttons.every((b) => b === 1), 'buttons ' + s.buttons);
  assert.equal(s.moved, 400, 'sum of movementX');
}

async function captured() {
  const s = await state('cap');
  assert.equal(s.captured, true, 'setPointerCapture failed in the page');
  assert.equal(s.down, false, 'button still down');
  assert.equal(s.lost, true, 'no lostpointercapture');
  assert.equal(await js('Element.prototype.setPointerCapture === realCapture'), true, 'the page was left with our stand-in');
  return s;
}

async function captureSlider() {
  await drag('#capThumb', await end('capTrack'));
  assert.equal((await captured()).value, 100);
}

async function captureClick() {
  await tool('click', { tabId, selector: '#capThumb', mode: 'dom' });
  await captured();
}

async function sortable() {
  await drag('#s1', '#s3');
  const s = await state('sort');
  assert.equal(s.down, false, 'button still down');
  assert.equal(s.order, 's2 s3 s1 s4');
}

async function nativeDrop() {
  const r = await drag('#card', '#right');
  assert.equal(r.note, undefined);
  assert.equal(await js('document.getElementById("card").parentElement.id'), 'right');
  const log = await state('dnd');
  const types = log.map((e) => `${e.type} ${e.at}`);
  assert.equal(types[0], 'dragstart card');
  const at = (t) => types.indexOf(t);
  assert.ok(at('dragenter way') > 0 && at('dragover way') > at('dragenter way') && at('dragleave way') > at('dragover way'), types.join(', '));
  assert.ok(at('dragenter right') > at('dragover way'), types.join(', '));
  assert.ok(types.slice(0, at('drop right')).filter((t) => t === 'dragover right').length >= 2, types.join(', '));
  assert.deepEqual(log.at(-1), { type: 'dragend', at: 'card', effect: 'move' });
}

async function slowList() {
  await drag('#w1', '#w4');
  assert.equal(await js('[...$("slow").children].map((li) => li.textContent).join("")'), '2341');
}

async function restsBeforeRelease() {
  await drag('#map', await js('(() => { const r = $("map").getBoundingClientRect(); return { x: r.right - 10, y: r.top + 30 }; })()'));
  const { rested } = await state('map');
  assert.ok(rested >= 80, `let go ${rested} ms after the last move`);
}

async function lateStart() {
  await drag('#l1', '#l3');
  assert.equal((await state('late')).order, 'l2 l3 l1');
}

try {
  tabId = (await tool('new_tab', { url: `${BASE}/drag.html` })).tabId;

  await check('slider with mouse events on document', documentSlider);
  await check('slider that captures the pointer', captureSlider);
  await check('click on something that captures the pointer', captureClick);
  await check('<img> handle that cancels dragstart', async () => {
    await drag('#imgThumb', await end('imgTrack'));
    const s = await state('img');
    assert.equal(s.value, 100);
    assert.equal(s.down, false, 'button still down');
    assert.equal(s.cancelled, undefined, 'pointercancel although the drag was refused');
  });
  await check('sortable list with a start distance', sortable);
  await check('a target more than a screen away, from an element and from a point', async () => {
    const more = () => js('for (let i = 0; i < 80; i++) { const li = document.createElement("li"); li.id = "x" + i; li.textContent = i; $("sort").append(li); } 0');
    for (const point of [false, true]) {
      if (point) await tool('navigate', { tabId, url: `${BASE}/drag.html` });
      await more();
      const at = await js('(() => { const r = $("s2").getBoundingClientRect(); return { x: r.x + 30, y: r.y + 5 }; })()');
      await drag(point ? at : '#s2', '#x70');
      const s = await state('sort');
      assert.equal(s.down, false, 'button still down');
      assert.equal(await js('$("s2").previousElementSibling.id'), 'x70', point ? 'from a point' : 'from an element');
    }
  });
  await check('native drag and drop between lists', nativeDrop);
  await check('native drag that sets no effectAllowed', async () => {
    await drag('#plain', '#right');
    assert.equal(await js('document.getElementById("plain").parentElement.id'), 'right');
  });
  await check('a sortable list that ignores dragover while items move', slowList);
  await check('the pointer rests before letting go', restsBeforeRelease);
  await check('a library that starts the drag in a timer', lateStart);
  await check('a target that refuses the drop', async () => {
    const r = await drag('#card', '#refuse');
    assert.match(r.note ?? '', /didn't accept the drop/);
    const types = (await state('dnd')).map((e) => `${e.type} ${e.at}`);
    assert.ok(!types.includes('drop refuse'), types.join(', '));
    assert.ok(types.includes('dragleave refuse'), types.join(', '));
    assert.equal(types.at(-1), 'dragend card');
    assert.equal((await state('dnd')).at(-1).effect, 'none');
  });
  await check('moves reach elements inside a shadow root', async () => {
    const box = await js('(() => { const r = document.getElementById("host").getBoundingClientRect(); return { x: r.left, y: r.top + 12 }; })()');
    await drag({ x: box.x + 10, y: box.y }, { x: box.x + 400, y: box.y });
    const seen = await state('shadow');
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) assert.ok(seen.includes(`enter ${id}`) && seen.includes(`move ${id}`), `${id}: ${seen.join(', ')}`);
  });

  const front = (await tool('new_tab', { url: `${BASE}/bidi2.html` })).tabId;
  const behind = (fn) => async () => {
    while (!await js('document.hidden')) await sleep(100);
    await fn();
    assert.equal((await tool('list_tabs')).find((t) => t.active).tabId, front);
  };
  await check('in the background: slider that captures the pointer', behind(captureSlider));
  await check('in the background: click on something that captures the pointer', behind(captureClick));
  await check('in the background: sortable list', behind(sortable));
  await check('in the background: sortable list that ignores dragover', behind(slowList));
  await check('in the background: rest before letting go', behind(restsBeforeRelease));
  await check('in the background: library that starts in a timer', behind(lateStart));
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e.stack}`);
} finally {
  await h.cleanup();
}
process.exit(failed ? 1 : 0);
