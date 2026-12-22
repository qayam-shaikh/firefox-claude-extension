// press_key e2e (headless): every key scenario compared with a real key press (see
// ../lib/oracle.mjs), then what only dom mode has to get right.
import assert from 'node:assert/strict';
import { startOracle, K, keys, C, el, focus } from '../lib/oracle.mjs';

const o = await startOracle({ wsPort: 47923, httpPort: 8783, bidiPort: 9343 });
const { tool, tabId, js, open, check, compare } = o;

// execCommand can't say "a word was deleted": it reports the deletion of the selected range.
const wordDelete = (log) => log.map((e) => (e.inputType?.startsWith('deleteWord') ? { ...e, inputType: e.inputType.replace('Word', 'Content') } : e));

const filled = (id, value, from, to = from) => `${focus(id)}; ${el(id)}.value = ${JSON.stringify(value)}; ${el(id)}.setSelectionRange(${from}, ${to})`;
const TA = 'first line here\nsecond, longer line-x  end\n\nlast';
const inTa = filled('ta', TA, 20);
const inRich = `${focus('rich')}; getSelection().collapse(${el('rich')}.firstChild, 8)`;
const WORDS = 'foo.bar  baz_qux, (x) 12.5 a-b... don\'t "q" é日本 http://x.y/z?a=1 @me #h $5 50% a+=b;  \n  next\tt';

try {
  // ---- keys ----
  await compare('letter', focus('a'), keys('a'));
  await compare('shifted digit and letter', focus('a'), keys('shift+1', 'shift+a', 'Z'));
  await compare('punctuation, non-ASCII, space', focus('a'), keys(';', '=', '-', '/', "'", 'é', 'space', ',', '.', '[', ']', '\\', '`'));
  await compare('modifier alone', focus('a'), keys('meta', 'alt', 'shift', 'ctrl+shift'));
  await compare('letter in textarea and contenteditable', inRich, keys('x', 'space', 'y'));
  await compare('letter with nothing focused', null, keys('a', 'Backspace', 'Delete', 'Insert', 'Enter'));
  await compare('letter in a shadow root', `${el('host')}.shadowRoot.getElementById("shadow1").focus()`, keys('q', 'w', 'Backspace', 'Tab'));
  await compare('maxlength', focus('max'), keys('a', 'b', 'c', 'd'));
  await compare('read-only field', focus('ro'), keys('a', 'Backspace'));
  await compare('number field typing', focus('num'), keys('1', '2', 'Backspace'));
  await compare('number arrows', focus('num'), keys('ArrowUp', 'ArrowUp', 'ArrowDown'));
  const anyStep = (id, value) => `${el(id)}.step = "any"; ${el(id)}.value = "${value}"; ${focus(id)}`;
  await compare('number arrows, step any', anyStep('num', '1.7'), keys('ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown'));
  await compare('number arrows, step any, up to the maximum', `${el('num')}.max = "10.5"; ${anyStep('num', '8.8')}`, keys('ArrowUp', 'ArrowUp', 'ArrowUp'));
  await compare('email and password typing', focus('mail'), keys('a', '@', 'b', 'Backspace', 'Tab'));

  await compare('Enter: change, default button, submit', focus('a'), keys('x', 'Enter'));
  await compare('Enter: the only field of a form', focus('only'), keys('Enter'));
  await compare('Enter: two fields and no button', focus('two1'), keys('z', 'Enter'));
  await compare('Enter: disabled default button', focus('disin'), keys('Enter'));
  await compare('Enter: invalid form', focus('reqin'), keys('Enter'));
  await compare('Enter: checkbox in a form', focus('fcheck'), keys('Enter'));
  await compare('Enter: lone checkbox', focus('check'), keys('Enter'));
  await compare('ctrl+Enter in a field', focus('a'), keys('ctrl+Enter'));
  await compare('Enter on a link', focus('link'), keys('Enter'));
  await compare('Enter on a button', focus('btn'), keys('Enter'));
  await compare('Enter on a submit button', focus('go'), keys('Enter'));
  await compare('Enter on summary', focus('sum'), keys('Enter'));
  await compare('space on a button', focus('btn'), keys('space'));
  await compare('space on a submit button', focus('go'), keys('space'));
  await compare('space on a checkbox', focus('check'), keys('space'));
  await compare('space on a radio', focus('r1'), keys('space'));
  await compare('space on summary', focus('sum'), keys('space'));
  await compare('space on a link scrolls', focus('link'), keys('space'));
  await compare('Enter in textarea', inTa, keys('Enter', 'shift+Enter'));
  await compare('Enter in contenteditable', inRich, keys('Enter'));
  await compare('shift+Enter in contenteditable', inRich, keys('shift+Enter'));

  for (const key of ['Backspace', 'Delete']) {
    await compare(`${key} in textarea`, inTa, keys(key));
    await compare(`${key} in contenteditable`, inRich, keys(key));
    await compare(`ctrl+${key} in textarea`, inTa, keys(`ctrl+${key}`), wordDelete);
    await compare(`ctrl+${key} in contenteditable`, inRich, keys(`ctrl+${key}`), wordDelete);
  }
  await compare('ctrl+Backspace through mixed text', filled('a', WORDS, WORDS.length), [K('ctrl+Backspace', 14)], wordDelete);
  await compare('ctrl+Delete through mixed text', filled('a', WORDS, 0), [K('ctrl+Delete', 14)], wordDelete);
  for (const n of [1, 4, 8, 15, 24]) {
    await compare(`ctrl+ArrowRight x${n}`, filled('ta', WORDS, 0), [K('ctrl+ArrowRight', n)]);
    await compare(`ctrl+ArrowLeft x${n}`, filled('ta', WORDS, WORDS.length), [K('ctrl+ArrowLeft', n)]);
  }
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'ctrl+Home', 'ctrl+End',
    'shift+ArrowLeft', 'shift+ctrl+ArrowRight', 'shift+End', 'shift+Home', 'shift+ArrowDown', 'ctrl+a', 'PageDown']) {
    await compare(`${key} in textarea`, inTa, keys(key));
  }
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'ctrl+ArrowLeft', 'ctrl+ArrowRight',
    'ctrl+Home', 'ctrl+End', 'shift+ArrowLeft', 'shift+ctrl+ArrowRight', 'shift+End', 'shift+Home', 'ctrl+a', 'PageDown']) {
    await compare(`${key} in contenteditable`, inRich, keys(key));
  }
  await compare('column kept over a short line', filled('ta', 'abcdefgh\nij\nklmnopqr', 6), keys('ArrowDown', 'ArrowDown'));
  await compare('arrows in a single-line field', filled('a', 'one two', 2), keys('ArrowUp', 'shift+ArrowDown', 'ArrowLeft', 'ArrowRight'));
  await compare('selection replaced by typing', filled('a', 'hello', 1, 4), keys('X'));
  await compare('ctrl+a then Backspace', filled('a', 'hello', 5), keys('ctrl+a', 'Backspace'));
  await compare('ctrl+a with nothing focused', null, keys('ctrl+a'));
  await compare('undo', focus('a'), keys('a', 'ctrl+z'));
  await compare('undo and redo', focus('a'), keys('a', 'ctrl+z', 'ctrl+shift+z'));

  // ---- controls ----
  await compare('range keys', focus('range'), keys('ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'PageUp', 'PageDown', 'End', 'Home'));
  await compare('range keys, step any', anyStep('range', '20.5'), keys('ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'PageUp', 'PageDown', 'End', 'ArrowUp', 'Home', 'ArrowDown'));
  await compare('range page keys, big step', `${el('range')}.step = "40"; ${focus('range')}`, keys('PageUp', 'PageDown', 'PageDown'));
  await compare('range keys, right to left', `${el('range')}.dir = "rtl"; ${focus('range')}`, keys('ArrowRight', 'ArrowRight', 'ArrowLeft', 'ArrowUp'));
  await compare('radio arrows', focus('r1'), keys('ArrowDown', 'ArrowRight', 'ArrowRight', 'ArrowUp'));
  await compare('select keys', focus('sel'), keys('ArrowDown', 'ArrowDown', 'ArrowUp', 'End', 'Home', 'ArrowUp'));
  await compare('Escape in a search field', `${focus('search')}; ${el('search')}.value = "abc"`, keys('Escape'));
  await compare('Escape closes a modal dialog', `${el('dlg')}.showModal()`, keys('Escape'));
  // A modal dialog inside a component.
  const INNER = `const c = document.body.appendChild(document.createElement("div")); c.attachShadow({ mode: "open" }).innerHTML =
    '<dialog><input id="si"><button id="sb">x</button></dialog>'; window.sdlg = c.shadowRoot.firstChild; sdlg.showModal();
    const plain = state; window.state = () => ({ ...plain(), sdlg: sdlg.open })`;
  await compare('Escape closes a modal dialog inside a component', INNER, keys('Escape'));
  await compare('Tab in a modal dialog inside a component', INNER, keys('Tab'));
  await check('Tab stays in a modal dialog inside a component', async () => {
    await open(INNER);
    const seen = [];
    for (let i = 0; i < 4; i++) { await tool('press_key', { tabId, key: 'Tab', mode: 'dom' }); seen.push(await js('state().focus')); }
    assert.deepEqual(seen, ['sb', 'body', 'si', 'sb']);
  });
  await compare('Escape closes a popover', `${el('pop')}.showPopover()`, keys('Escape'));
  await compare('Tab inside a modal dialog', `${el('dlg')}.showModal()`, keys('Tab'));

  // ---- repeat ----
  await compare('repeated letter', focus('a'), [K('a', 5)]);
  await compare('repeated Backspace', filled('a', 'abcdefgh', 8), [K('Backspace', 3)]);
  await compare('repeated combo', filled('a', 'abcdefgh', 8), [K('shift+ArrowLeft', 3)]);

  // ---- frameworks and pages that handle keys themselves ----
  const REACT = 'input-react.html';
  await compare('typing into a controlled input', focus('name'), keys('a', 'b', 'Backspace', 'c', 'ctrl+a', 'x', 'Tab'), undefined, REACT);
  await compare('typing into a controlled textarea', focus('area'), keys('a', 'Enter', 'b', 'Backspace', 'ctrl+Backspace'), wordDelete, REACT);
  await compare('typing into an input that rewrites its value', focus('upper'), keys('a', 'b', 'c'), undefined, REACT);
  await compare('keys on a page that cancels keydown', focus('blocked'), keys('a', 'Enter', 'Tab', 'Backspace', 'space', 'ctrl+a'), undefined, REACT);

  // ---- dom mode only ----
  const press = (key, extra) => tool('press_key', { tabId, key, mode: 'dom', ...extra });

  await check('a controlled input sees what was typed', async () => {
    await open(focus('name'), REACT);
    for (const k of ['h', 'i', 'Backspace', 'o']) await press(k);
    assert.deepEqual(await js('[model.name, changes]'), ['ho', ['h', 'hi', 'h', 'ho']]);
  });

  await check('browser shortcuts say they did not run, and name the tool', async () => {
    await open(filled('a', 'keep', 0, 4));
    const tabs = (await tool('list_tabs')).length;
    for (const [key, expected] of [['ctrl+c', /clipboard/], ['ctrl+x', /clipboard/], ['ctrl+v', /firefox_type/], ['shift+Insert', /firefox_type/],
      ['ctrl+t', /firefox_new_tab/], ['cmd+t', /firefox_new_tab/], ['F5', /firefox_reload/], ['ctrl+r', /firefox_reload/],
      ['alt+left', /firefox_go_back/], ['ctrl+s', /does not run/]]) {
      const r = await press(key);
      assert.match(r.note || '', expected, key);
    }
    assert.equal((await tool('list_tabs')).length, tabs);
    assert.equal(await js('document.getElementById("a").value'), 'keep');
    assert.equal(await js('log.filter((e) => e.type === "keydown" && e.key === "t").length'), 2, 'the page got the keys');
  });

  await check('no note when the page takes the shortcut, or the key has a default action', async () => {
    await open('addEventListener("keydown", (e) => e.preventDefault())');
    assert.equal((await press('ctrl+s')).note, undefined);
    await open(focus('a'));
    for (const k of ['x', 'ctrl+a', 'Tab', 'Escape', 'Enter']) assert.equal((await press(k)).note, undefined, k);
  });

  await check('fields a synthetic key cannot edit say so', async () => {
    await open(focus('ro'));
    assert.match((await press('a')).note, /read-only/);
    await open(focus('sel'));
    assert.match((await press('space')).note, /firefox_select_option/);
    await open(null, 'input-app.html');
    await js('document.getElementById("frame").focus(); 0');
    assert.match((await press('a')).note, /frame/);
  });

  await check('unknown keys and modifiers are refused in both modes', async () => {
    await open(focus('a'));
    for (const mode of ['dom', 'trusted']) {
      await assert.rejects(press('Banana', { mode }), /Unknown key/);
      await assert.rejects(press('hyper+a', { mode }), /Unknown modifier.*ctrl, shift, alt or meta/);
      await assert.rejects(press('a', { mode, repeat: 101 }), /repeat|100/);
    }
    assert.equal(await js('log.length'), 0);
  });

  await check('key names are case-insensitive and have aliases', async () => {
    await open(focus('a'));
    for (const k of ['RETURN', 'esc', 'Del', 'UP', 'down', 'left', 'ArrowRight', 'f2', 'SPACE']) await press(k);
    assert.deepEqual(await js('log.filter((e) => e.type === "keydown").map((e) => e.key)'),
      ['Enter', 'Escape', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'F2', ' ']);
  });

  await check('a dialog whose cancel is prevented stays open', async () => {
    await open(`${el('dlg')}.showModal(); ${el('dlg')}.addEventListener("cancel", (e) => e.preventDefault())`);
    await press('Escape');
    assert.equal(await js(`${el('dlg')}.open`), true);
  });

  await check('Tab past the last stop starts over', async () => {
    await open(focus('box'));
    await press('Tab');
    assert.equal(await js('state().focus'), 'body');
    await press('Tab');
    assert.equal(await js('state().focus'), 'ti1');
  });

  await check('keys work in a background tab', async () => {
    await open(focus('a'));
    const other = (await tool('new_tab', { url: `${o.base}/input-app.html` })).tabId;
    try {
      const started = Date.now();
      for (const k of ['h', 'i', 'space', 'y', 'o', 'ctrl+Backspace', 'ArrowLeft', 'Delete', 'Enter']) await press(k);
      assert.equal(await js('state().values.a'), 'hi');
      assert.equal(await js('log.filter((e) => e.type === "submit").length'), 1);
      await press('Tab');
      assert.equal(await js('state().focus'), 'b');
      await js(`${focus('rich')}; 0`);
      for (const k of ['ctrl+a', 'n', 'Enter', 'm']) await press(k);
      assert.equal(await js(`${el('rich')}.innerText.trim()`), 'n\nm');
      await js(`${focus('ta')}; 0`);
      await press('z', { repeat: 100 });
      assert.equal(await js(`${el('ta')}.value.length`), 100);
      assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
      assert.equal((await tool('list_tabs')).find((t) => t.active).tabId, other, 'the background tab was activated');
    } finally {
      await tool('close_tab', { tabId: other });
    }
  });
} catch (e) {
  console.log('FAIL setup: ' + e.stack);
  process.exitCode = 1;
}
await o.finish();
