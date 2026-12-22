// Small stand-ins that behave like the editors people use. Each is read through window.editors.
(() => {
  const box = document.body.appendChild(document.createElement('div'));
  box.innerHTML = `
    <div id="late" contenteditable></div>
    <div id="redraw" contenteditable></div>
    <div id="cm" class="CodeMirror"><div style="overflow: hidden; width: 3px; height: 0"><textarea></textarea></div><pre></pre></div>
    <div id="own-code"><textarea style="position: absolute; opacity: 0; width: 1px; height: 1em"></textarea><pre></pre></div>
    <div id="term" class="terminal xterm"><textarea style="position: absolute; opacity: 0; width: 0; height: 0"></textarea></div>
    <span id="day" role="spinbutton" contenteditable tabindex="0">DD</span>
    <input id="picker">
    <div style="display: contents"><textarea id="boxless"></textarea></div>`;
  const $ = (id) => document.getElementById(id);
  const editors = window.editors = {};

  // Like Slate: cancels "beforeinput" and inserts where it last read the selection,
  // which it does in a timer after "selectionchange".
  let known = null;
  document.addEventListener('selectionchange', () => setTimeout(() => {
    const s = getSelection();
    if (s.rangeCount && $('late').contains(s.anchorNode)) known = s.getRangeAt(0).cloneRange();
  }));
  $('late').addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'insertText') return;
    e.preventDefault();
    if (!known) { known = document.createRange(); known.setStart($('late').firstChild, 0); }
    known.deleteContents();
    known.insertNode(document.createTextNode(e.data));
    known.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(known);
  });
  editors.late = { reset: (text) => { $('late').innerHTML = `<p>${text}</p>`; known = null; }, text: () => $('late').textContent };

  // Like Lexical: keeps a model, cancels "beforeinput" and redraws in a timer. A change to
  // its DOM that it did not make breaks it.
  const redraw = $('redraw');
  let model = '', broken = 0, all = false;
  const watch = new MutationObserver(() => broken++);
  const render = () => {
    broken += watch.takeRecords().length;
    const p = document.createElement('p');
    p.style.whiteSpace = 'pre-wrap';
    p.append(model || document.createElement('br'));
    redraw.replaceChildren(p);
    watch.takeRecords();
    if (document.activeElement === redraw) getSelection().collapse(p, p.childNodes.length);
  };
  watch.observe(redraw, { subtree: true, childList: true, characterData: true });
  redraw.addEventListener('beforeinput', (e) => {
    e.preventDefault();
    all = !!model && getSelection().toString().length >= model.length;
    if (all) model = '';
    if (e.inputType === 'insertText') model += e.data;
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') model += '\n';
    else if (!all) model = model.slice(0, -1);
    getSelection().collapseToEnd(); // its own selection moves at once, the drawing later
    setTimeout(render);
  });
  redraw.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); model += '\n'; setTimeout(render); }
  });
  editors.redraw = {
    reset: (text) => { model = text; render(); broken = 0; },
    text: () => model,
    broken: () => broken + watch.takeRecords().length,
  };

  // Like CodeMirror 5 and Ace: a textarea only takes the keyboard, the text is in a model.
  for (const id of ['cm', 'own-code']) {
    const input = $(id).querySelector('textarea');
    let text = '', from = 0, to = 0;
    const show = () => { $(id).querySelector('pre').textContent = text; };
    const put = (s) => { text = text.slice(0, from) + s + text.slice(to); from = to = from + s.length; show(); };
    input.addEventListener('paste', (e) => { e.preventDefault(); put(e.clipboardData.getData('text/plain')); });
    input.addEventListener('input', () => { put(input.value); input.value = ''; });
    input.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 'a') { from = 0; to = text.length; }
      else if (e.ctrlKey && e.key === 'End') from = to = text.length;
      else if (e.key === 'Delete') { if (from === to) to = from + 1; put(''); }
      else if (e.key === 'Enter') put('\n');
      else return;
      e.preventDefault();
    });
    editors[id] = { reset: (s) => { text = s; from = to = 0; input.value = ''; show(); }, text: () => text };
  }

  // Like xterm: takes a paste without cancelling it, and typed text from "input".
  const term = $('term').querySelector('textarea');
  let line = '';
  term.addEventListener('paste', (e) => { e.stopPropagation(); line += e.clipboardData.getData('text/plain'); term.value = ''; });
  term.addEventListener('input', (e) => { if (e.inputType === 'insertText') line += e.data; });
  term.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); line += '\r'; } });
  editors.term = { reset: () => { line = ''; }, text: () => line };

  // A date segment: selects itself, takes digits from keydown and nothing else.
  const day = $('day');
  let digits = '';
  day.addEventListener('focus', () => getSelection().selectAllChildren(day));
  day.addEventListener('beforeinput', (e) => e.preventDefault());
  day.addEventListener('keydown', (e) => {
    if (/^\d$/.test(e.key)) digits = (digits + e.key).slice(-2);
    else if (e.key === 'Delete') digits = '';
    else return;
    e.preventDefault();
    day.textContent = digits ? digits.padStart(2, '0') : 'DD';
  });
  editors.day = { reset: () => { digits = ''; day.textContent = 'DD'; }, text: () => day.textContent };

  // Like a date picker: opens in a timer after getting the focus and puts its own value back.
  const picker = $('picker');
  picker.addEventListener('focus', () => {
    const kept = picker.value;
    picker.className = 'open';
    setTimeout(() => { picker.value = kept; });
  });
  editors.picker = { reset: () => { picker.value = ''; picker.className = ''; }, text: () => picker.value };
})();
