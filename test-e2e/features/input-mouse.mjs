// click, scroll, Tab and scrolling-key e2e (headless): compared with real input (see
// ../lib/oracle.mjs), then what only dom mode has to get right.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startOracle, K, keys, C, el, focus } from '../lib/oracle.mjs';

const o = await startOracle({ wsPort: 47926, httpPort: 8786, bidiPort: 9346 });
const { tool, tabId, base, js, open, check, compare } = o;
const show = (v) => JSON.stringify(v);
// The click a <label> passes on to its control is made by Firefox: after a synthetic click it has no coordinates.
const forwarded = (log) => log.map((e) => (e.type === 'click' && /check$/.test(e.id) ? { ...e, clientX: null, clientY: null } : e));

try {
  // ---- Tab ----
  // The last stop comes at the end: after it, dom mode starts over (see input.mjs).
  for (const n of [1, 4, 8, 14, 19, 22, 26, 30, 33, 35]) await compare(`Tab x${n}`, null, [K('Tab', n)]);
  await compare('Tab from a tabindex=-1 element', focus('tim'), keys('Tab'));
  await compare('shift+Tab from a tabindex=-1 element', focus('tim'), keys('shift+Tab'));
  await compare('Tab from a checked radio', `${el('r2')}.checked = true; ${focus('check')}`, keys('Tab', 'Tab', 'shift+Tab', 'shift+Tab'));
  await compare('Tab after clicking plain text', null, [C('#word'), K('Tab')]);
  await compare('Tab commits a typed value', focus('a'), keys('x', 'Tab'));

  // ---- scrolling keys ----
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', 'End', 'Home', 'space', 'shift+space', 'ctrl+Home', 'ctrl+End']) {
    await compare(`${key} scrolls the page`, 'scrollTo(500, 1000)', keys(key));
  }
  for (const key of ['ArrowDown', 'ArrowRight', 'PageDown', 'End']) await compare(`${key} scrolls a focused box`, focus('box'), keys(key));


  // ---- clicks ----
  for (const id of ['btn', 'btntext', 'check', 'lab', 'wcheck', 'wrap', 'r2', 'link', 'linktext', 'go', 'sum', 'off', 'disbtn', 'ti0', 'tim', 'para', 'word', 'canvas', 'a', 'ta', 'rich', 'host', 'det', 'box']) {
    await compare(`click on #${id}`, null, [C(`#${id}`)], id === 'lab' || id === 'wrap' ? forwarded : undefined);
  }
  // Things with a click of their own inside a label, and plain things in a disabled group.
  const TOP = `document.body.insertAdjacentHTML("afterbegin", '<label id="terms"><input type="checkbox" id="agreecheck"> I accept the <a id="tlink" href="#t">terms</a> '
    + '<span id="tspan" tabindex="0">more</span> <button id="tbtn">b</button></label><fieldset disabled><div id="fdiv">text</div><a id="flink" href="#f">link</a></fieldset>')`;
  for (const id of ['tlink', 'tspan', 'tbtn', 'fdiv', 'flink']) await compare(`click on #${id}`, TOP, [C(`#${id}`)], forwarded);
  await compare('click by coordinates', null, [['click', { x: 60, y: 640 }]]);
  await compare('click moves the focus away', focus('a'), [C('#para')]);
  await compare('click on a button with a listener that cancels mousedown', `${focus('a')}; ${el('btn')}.addEventListener("mousedown", (e) => e.preventDefault())`, [C('#btn')]);
  await compare('click on a checkbox that cancels', `${el('check')}.addEventListener("click", (e) => e.preventDefault())`, [C('#check')]);
  await compare('click places the caret', `${el('a')}.value = "alpha beta gamma delta epsilon zeta eta theta"`, [C('#a')]);
  await compare('double click on a word', null, [C('#word', { count: 2 })]);
  await compare('double click on a button', null, [C('#btn', { count: 2 })]);
  await compare('double click on a checkbox', null, [C('#check', { count: 2 })]);
  await compare('triple click on a paragraph', null, [C('#word', { count: 3 })]);
  const LONG = 'alpha beta gamma delta epsilon zeta eta theta';
  await compare('double click in an input', `${el('a')}.value = ${show(LONG)}`, [C('#a', { count: 2 })]);
  await compare('triple click in an input', `${el('a')}.value = "alpha beta gamma"`, [C('#a', { count: 3 })]);
  const LINES = `${el('ta')}.value = "one two\\nthree four five\\nsix seven eight nine ten\\nx"`;
  await compare('double click in a textarea', LINES, [C('#ta', { count: 2 })]);
  await compare('triple click in a textarea', LINES, [C('#ta', { count: 3 })]);
  await open();
  const [wx, wy] = await js(`(() => { const r = document.createRange(), t = ${el('rich')}.firstChild; r.setStart(t, 6); r.setEnd(t, 11);
    const b = r.getBoundingClientRect(); return [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)]; })()`);
  await compare('double click on a word in a contenteditable', null, [['click', { x: wx, y: wy, count: 2 }]]);
  // Not compared: in the blank space after a line, real Firefox sometimes selects the last word.
  await check('double click after the text selects nothing', async () => {
    await open();
    await tool('click', { tabId, selector: '#rich', count: 2, mode: 'dom' });
    assert.equal(await js('getSelection().toString()'), '');
  });
  await compare('triple click in a contenteditable', null, [C('#rich', { count: 3 })]);
  await compare('ctrl+click on a button', null, [C('#btn', { modifiers: ['ctrl'] })]);
  await compare('click with every modifier', null, [C('#canvas', { modifiers: ['ctrl', 'shift', 'alt', 'meta'] })]);
  await compare('shift+click on text', null, [C('#word', { modifiers: ['shift'] })]);
  await compare('alt+click on a checkbox', null, [C('#check', { modifiers: ['alt'] })]);

  // ---- scrolling: the same distance as a real wheel ----
  const S = (args) => ['scroll', args];
  await compare('wheel down on the page', null, [S({ dy: 500 })]);
  await compare('wheel right and down on the page', null, [S({ dx: 300, dy: 200 })]);
  await compare('wheel up at the top', null, [S({ dy: -200 })]);
  // (A real wheel event moves at most one page of the scroller; dom mode moves exactly dy.)
  await compare('wheel over a box', null, [S({ selector: '#box', dy: 60, dx: 40 })]);

  // ---- dom mode only ----
  const APP = 'input-app.html';
  const click = (args) => tool('click', { tabId, mode: 'dom', ...args });
  const scroll = (args) => tool('scroll', { tabId, mode: 'dom', ...args });

  await check('right click: menu and auxclick events, never a click', async () => {
    await open();
    const r = await click({ selector: '#btn', button: 'right' });
    assert.match(r.note, /context menu/);
    assert.deepEqual(await js('log.map((e) => [e.type, e.button, e.buttons])'),
      [['pointerdown', 2, 2], ['mousedown', 2, 2], ['contextmenu', 2, 2], ['pointerup', 2, 0], ['mouseup', 2, 0], ['auxclick', 2, 0]]);
  });

  await check('middle click: auxclick, never a click', async () => {
    await open();
    await click({ selector: '#btn', button: 'middle' });
    assert.deepEqual(await js('log.map((e) => [e.type, e.button])'),
      [['pointerdown', 1], ['mousedown', 1], ['pointerup', 1], ['mouseup', 1], ['auxclick', 1]]);
  });

  await check('right and middle never go through BiDi', async () => {
    for (const button of ['right', 'middle']) {
      await open();
      await assert.rejects(click({ selector: '#btn', button, mode: 'trusted' }), /trusted (right|middle) click/);
      const r = await click({ selector: '#btn', button, mode: 'auto' });
      assert.equal(r.mode, 'dom');
      assert.match(r.note, /trusted/);
      assert.equal(await js('log.filter((e) => e.type === "auxclick").length'), 1);
    }
  });

  await check('modified and middle clicks on a link neither navigate nor open a tab', async () => {
    // Also when the page stops the event on its way, or the link holds a component.
    const STOPS = 'document.body.addEventListener("click", (e) => e.stopPropagation())';
    const ICON = `${el('link')}.innerHTML = '<span id="icon"></span>'; ${el('icon')}.attachShadow({ mode: "open" }).innerHTML = "<b>icon</b>"`;
    for (const [setup, extra] of [[null, { modifiers: ['ctrl'] }], [null, { modifiers: ['meta'] }], [null, { modifiers: ['shift'] }], [null, { button: 'middle' }],
      [STOPS, { modifiers: ['ctrl'] }], [ICON, { modifiers: ['ctrl'] }]]) {
      await open(setup);
      const tabs = (await tool('list_tabs')).length;
      const r = await click({ selector: '#link', ...extra });
      assert.match(r.note, /firefox_new_tab with http.*#linked/, show(extra));
      await sleep(300);
      assert.equal((await tool('list_tabs')).length, tabs, show(extra));
      assert.equal(await js('location.hash'), '', show(extra));
    }
  });

  await check('a target=_blank link says where to look', async () => {
    await open(null, APP);
    const before = (await tool('list_tabs')).map((t) => t.tabId);
    const r = await click({ selector: '#blank' });
    await sleep(700);
    const opened = (await tool('list_tabs')).filter((t) => !before.includes(t.tabId));
    console.log(`  info: synthetic click on target=_blank opened ${opened.length} tab(s)`);
    assert.match(r.note, /firefox_list_tabs/);
    for (const t of opened) await tool('close_tab', { tabId: t.tabId });
  });

  await check('clicks carry coordinates, on a canvas too', async () => {
    await open();
    await click({ x: 60, y: 640 });
    assert.deepEqual(await js('log.filter((e) => e.type === "click").map((e) => [e.clientX, e.clientY])'), [[60, 640]]);
  });

  await check('a disabled element says so', async () => {
    await open();
    assert.match((await click({ selector: '#off' })).note, /disabled/);
  });

  await check('a click on a select or slider says what to use', async () => {
    await open();
    assert.match((await click({ selector: '#sel' })).note, /firefox_select_option/);
    assert.match((await click({ selector: '#range' })).note, /firefox_form_input/);
  });

  await check('scroll: ref plus dy scrolls that element, and reports the distance', async () => {
    await open();
    assert.deepEqual((await scroll({ selector: '#box', dy: 150, dx: 40 })).scrolled, { x: 40, y: 150 });
    assert.deepEqual(await js('state().box'), [40, 150]);
  });

  await check('scroll: inside an element scrolls its scrollable ancestor', async () => {
    await open(null, APP);
    assert.deepEqual((await scroll({ selector: '#row', dy: 100 })).scrolled, { x: 0, y: 100 });
    assert.deepEqual((await scroll({ selector: '#item', dy: 70 })).scrolled, { x: 0, y: 70 });
    assert.deepEqual(await js('state()'), { main: [0, 100], side: 70, page: [0, 0] });
  });

  await check('scroll: an app page scrolls the pane in the middle', async () => {
    await open(null, APP);
    assert.deepEqual((await scroll({})).scrolled, { x: 0, y: 600 });
    assert.deepEqual((await scroll({ dx: 250 })).scrolled, { x: 250, y: 0 });
    assert.deepEqual(await js('state()'), { main: [250, 600], side: 0, page: [0, 0] });
    assert.equal(await js('wheels'), 2);
  });

  await check('scroll: says when nothing moved', async () => {
    await open(null, APP);
    const top = await scroll({ dy: -100 });
    assert.deepEqual(top.scrolled, { x: 0, y: 0 });
    assert.match(top.note, /Nothing moved/);
    const own = await scroll({ selector: '#own', dy: 100 });
    assert.deepEqual(own.scrolled, { x: 0, y: 0 });
    assert.match(own.note, /used the wheel itself/);
  });

  await check('scroll: default and element-into-view behave as before', async () => {
    await open();
    assert.deepEqual((await scroll({})).scrolled, { x: 0, y: 600 });
    await scroll({ selector: '#link' });
    assert.ok(await js('scrollY < 600'));
  });

  // ---- the pointer keeps its place between calls ----
  const P = 'pointer.html';
  const H = (selector) => ['hover', { selector }];
  await compare('hover one button, then another', null, [H('#a'), H('#b')], undefined, P);
  await compare('hover into a button and back out to it', null, [H('#ab'), ['hover', { x: 25, y: 30 }]], undefined, P);
  const inside = await (async () => {
    await open(null, P);
    return js('(() => { const r = host.shadowRoot.getElementById("s").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
  })();
  await compare('hover into a component and out again', null, [H('#a'), ['hover', inside], H('#b')], undefined, P);
  await compare('click, then hover elsewhere', null, [C('#a'), H('#b')], undefined, P);
  // The drags take different steps (and only the real one ends in a click), so what follows the release is compared.
  const released = (log) => log.slice(log.findIndex((e) => e.startsWith('mouseup ')) + 1).filter((e) => e !== 'click body');
  await compare('drag, then click elsewhere', null, [['drag', { from: { selector: '#a' }, to: { selector: '#b' } }], C('#a')], released, P);

  // The two drags take different steps, so only what both must pass is compared.
  const crossings = (log) => log.filter((e) => /^(pointer|mouse)(down|up|enter)/.test(e) && !/ (html|body) /.test(e)).map((e) => e.split(' ').slice(0, 2).join(' '));
  await compare('drag from something that cancels pointerdown, then hover', 'a.addEventListener("pointerdown", (e) => e.preventDefault())',
    [['drag', { from: { selector: '#a' }, to: { selector: '#b' } }], H('#a')], crossings, P);

  await check('the element under the pointer removed in between: its parents still hear it leave', async () => {
    await open(null, P);
    await tool('hover', { tabId, selector: '#a', mode: 'dom' });
    await js('a.remove(); log.length = 0');
    await tool('hover', { tabId, selector: '#b', mode: 'dom' });
    const got = await js('log');
    for (const want of ['pointerleave wrapA b -1 0', 'mouseleave wrapA b 0 0', 'mouseenter wrapB wrapA 0 0']) assert.ok(got.includes(want), want + ' missing: ' + got.join(', '));
    assert.ok(!got.some((e) => / (a|ab) /.test(e.split(' ').slice(0, 2).join(' ') + ' ')), got.join(', '));
  });

  // ---- notes: said when a user would get something else, and only then ----
  const hoverNote = async (selector) => (await tool('hover', { tabId, selector, mode: 'dom' })).note;
  await check('hover says when only CSS :hover would show something', async () => {
    await open(null, P);
    for (const [selector, shown] of [['#css', '<ul> "Item"'], ['#nested', '<span> "more"'], ['#tailwind', '<i.late> "late"'], ['#tip', '<div.tip#tip>'], ['#shadowmenu', '<em> "inside"']]) {
      const note = await hoverNote(selector);
      assert.match(note ?? '', /on hover with CSS only.*Click the hidden item/, selector);
      assert.ok(note.includes(shown.replace('.tip#tip', '#tip')), selector + ': ' + note);
    }
  });
  await check('hover stays quiet when nothing is left hidden', async () => {
    await open(null, P);
    for (const selector of ['#a', '#fade', '#paint', '#scripted']) assert.equal(await hoverNote(selector), undefined, selector);
  });
  await check('a click on a covered element names what covers it', async () => {
    await open(null, P);
    const r = await tool('click', { tabId, selector: '#under', mode: 'dom' });
    assert.match(r.note ?? '', /covers this element: <div#cookie> "cookie banner".*real click would hit that/);
    assert.ok(await js('log.includes("click under")'), 'the click did not reach the element');
  });
  await check('no covered note for a styled checkbox, own content, a point or a hidden element', async () => {
    await open(null, P);
    for (const args of [{ selector: '#hiddenbox' }, { selector: '#filled' }, { selector: '#gone' }, { x: 40, y: 30 }]) {
      assert.equal((await tool('click', { tabId, mode: 'dom', ...args })).note, undefined, show(args));
    }
  });
  await check('a drag that leaves a range input where it was says what to use', async () => {
    await open(null, P);
    const slide = async (id) => (await tool('drag', { tabId, from: { selector: id }, to: { selector: '#b' }, mode: 'dom' })).note;
    assert.match(await slide('#range') ?? '', /firefox_form_input/);
    assert.equal(await slide('#follows'), undefined, 'the page moved this one');
    assert.equal(await slide('#a'), undefined);
  });
  await check('go_back and go_forward say when there is no page to go to', async () => {
    const other = (await tool('new_tab', { url: `${base}/pointer.html?first` })).tabId;
    await tool('wait_for', { tabId: other, selector: '#a' });
    const go = async (name) => (await tool(name, { tabId: other })).note;
    assert.match(await go('go_back') ?? '', /nothing to go back to/);
    assert.match(await go('go_forward') ?? '', /nothing to go forward to/);
    await tool('navigate', { tabId: other, url: `${base}/pointer.html?second` });
    await tool('eval_js', { tabId: other, code: 'location.hash = "part"; 0' });
    for (const name of ['go_back', 'go_back', 'go_forward', 'go_forward']) assert.equal(await go(name), undefined, name);
    await tool('close_tab', { tabId: other });
  });

  o.leavesPage();
  // Without the last item, which needs scrolling: in a hidden window without the focus,
  // Firefox itself may stop such a scroll half-way.
  await compare('Tab past the last item', `${el('box')}.style.display = "none"`, [K('Tab', 35)]);
  for (const n of [1, 3, 6, 16]) await compare(`shift+Tab x${n}`, null, [K('shift+Tab', n)]);
} catch (e) {
  console.log('FAIL setup: ' + e.stack);
  process.exitCode = 1;
}
await o.finish();
