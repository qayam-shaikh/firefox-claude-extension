// Page input tools. "trusted" goes through WebDriver BiDi (isTrusted events, no
// cursor movement, background tabs work); "dom" is the synthetic-event path.
import { sharedBidi } from '../bidi.js';
import { ref, selector, SNAP, tabId } from '../schemas.js';

const BATCH = 50; // characters per performActions
const CONTEXT_TIMEOUT_MS = 3000;
const SEGMENTS = new Intl.Segmenter();

const KEYS = {
  // \uE006 is Return (code "Enter"); \uE007 would be the numeric keypad's Enter.
  enter: '\uE006', return: '\uE006', escape: '\uE00C', esc: '\uE00C', tab: '\uE004', backspace: '\uE003', delete: '\uE017', del: '\uE017', space: ' ',
  arrowleft: '\uE012', arrowup: '\uE013', arrowright: '\uE014', arrowdown: '\uE015',
  left: '\uE012', up: '\uE013', right: '\uE014', down: '\uE015',
  pageup: '\uE00E', pagedown: '\uE00F', end: '\uE010', home: '\uE011', insert: '\uE016',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, String.fromCharCode(0xE031 + i)])),
};
const MODIFIERS = { ctrl: '\uE009', control: '\uE009', shift: '\uE008', alt: '\uE00A', meta: '\uE03D', super: '\uE03D', cmd: '\uE03D' };

// Nothing has been sent yet and the synthetic path can still do the job.
class NotTrustable extends Error {}

const own = (table, name) => (Object.hasOwn(table, name) ? table[name] : undefined);
const tap = (value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }];
const withKeys = (mods, value, repeat = 1) => [
  ...mods.map((m) => ({ type: 'keyDown', value: m })),
  ...Array.from({ length: repeat }, () => tap(value)).flat(),
  ...[...mods].reverse().map((m) => ({ type: 'keyUp', value: m })),
];

// "ctrl+a" -> key actions; the key is tapped `repeat` times while the modifiers stay down.
// extension/features/keys.content.js parses the same way: keep the two in step.
export function keyActions(combo, repeat = 1) {
  const parts = combo === '+' ? ['+'] : combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+');
  const name = parts.pop();
  const mods = parts.map((p) => {
    const m = own(MODIFIERS, p.toLowerCase());
    if (!m) throw new NotTrustable(`Unknown modifier "${p}". Use ctrl, shift, alt or meta.`);
    return m;
  });
  let value = own(KEYS, name.toLowerCase()) ?? own(MODIFIERS, name.toLowerCase());
  if (value === undefined) {
    if ([...SEGMENTS.segment(name)].length !== 1) throw new NotTrustable(`Unknown key "${name}". Use a single character or a name like Enter, Escape, Tab, ArrowDown, F5.`);
    value = mods.includes(MODIFIERS.shift) && name.length === 1 ? name.toUpperCase() : name;
  }
  const paste = (value.toLowerCase() === 'v' && (mods.includes(MODIFIERS.ctrl) || mods.includes(MODIFIERS.meta)))
    || (value === KEYS.insert && mods.includes(MODIFIERS.shift));
  // A real paste would put whatever the user last copied into the page.
  if (paste) throw new NotTrustable("Pasting is blocked because it would hand the user's clipboard to the page. Use firefox_type instead.");
  // A real copy or cut would replace it: ctrl/meta+c, +x, +Insert, and shift+Delete.
  const ctrl = mods.includes(MODIFIERS.ctrl) || mods.includes(MODIFIERS.meta);
  const shift = mods.includes(MODIFIERS.shift);
  const alt = mods.includes(MODIFIERS.alt);
  const copy = (ctrl && !shift && !alt && (['c', 'x'].includes(value.toLowerCase()) || value === KEYS.insert))
    || (shift && !alt && !mods.includes(MODIFIERS.ctrl) && value === KEYS.delete);
  if (copy) throw new NotTrustable("Copy and cut are blocked so the user's clipboard is not overwritten.");
  return withKeys(mods, value, repeat);
}

// One entry (keyDown + keyUp, or shift+Enter) per character, grouped in batches.
export function typingBatches(text, size = BATCH) {
  const chars = Array.from(SEGMENTS.segment(text.replace(/\r\n?/g, '\n')), (s) => s.segment);
  const actions = chars.map((c) => {
    // Shift+Enter is a line break; a bare Enter would send the message in chat apps.
    if (c === '\n') return withKeys([MODIFIERS.shift], KEYS.enter);
    // Control characters and the private-use range are command keys to WebDriver.
    if (/[\u0000-\u001f\u007f\uE000-\uF8FF]/.test(c)) throw new NotTrustable('The text contains a tab or control character, which would press a command key.');
    return tap(c);
  });
  const batches = [];
  for (let i = 0; i < actions.length; i += size) batches.push(actions.slice(i, i + size).flat());
  return batches;
}

const move = (p, duration = 0) => ({ type: 'pointerMove', x: p.x, y: p.y, duration, origin: 'viewport' });
const mouse = (actions) => [{ type: 'pointer', id: 'firefox-claude-mouse', parameters: { pointerType: 'mouse' }, actions }];
const keyboard = (actions) => [{ type: 'key', id: 'firefox-claude-keys', actions }];
const clickAt = (p, count = 1) => mouse([move(p), ...Array.from({ length: count }, () => [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]).flat()]);

// A click with the modifier keys held: two input sources, one action per tick.
export function clickActions(point, count = 1, modifiers = []) {
  const [pointer] = clickAt(point, count);
  if (!modifiers.length) return [pointer];
  const keys = modifiers.map((m) => MODIFIERS[m]);
  const idle = (n) => Array.from({ length: n }, () => ({ type: 'pause' }));
  return [
    ...keyboard([
      ...keys.map((value) => ({ type: 'keyDown', value })),
      ...idle(pointer.actions.length),
      ...[...keys].reverse().map((value) => ({ type: 'keyUp', value })),
    ]),
    { ...pointer, actions: [...idle(keys.length), ...pointer.actions] },
  ];
}

function usable(point, what) {
  if (!point) throw new Error(`${what} needs a ref, selector, or x and y.`);
  if (point.blocked) throw new NotTrustable(`A real pointer can't reach the target: ${point.blocked}.`);
  return point;
}

// Runs in a BiDi sandbox, so the page can't intercept it.
const CLAIM_MARKER = `(marker) => {
  const root = document.documentElement;
  if (!root || root.getAttribute("data-claude-bidi") !== marker) return false;
  root.removeAttribute("data-claude-bidi");
  return true;
}`;

export default function register({ tool, call, log, z, bidi = sharedBidi({ log }) }) {
  async function findContext(marker) {
    const { contexts } = await bidi.send('browsingContext.getTree', { maxDepth: 0 });
    const candidates = contexts.filter((c) => /^(https?:|file:|ftp:|data:|about:blank)/.test(c.url));
    const found = await Promise.allSettled(candidates.map((c) => bidi.send('script.callFunction', {
      functionDeclaration: CLAIM_MARKER,
      arguments: [{ type: 'string', value: marker }],
      target: { context: c.context, sandbox: 'firefox-claude' },
      awaitPromise: false,
    }, CONTEXT_TIMEOUT_MS)));
    const hits = candidates.filter((c, i) => found[i].value?.result?.value === true);
    if (hits.length !== 1) throw new Error('Could not find the page to send input to: it navigated or reloaded (or the BiDi port belongs to another Firefox), so nothing was sent. Take a new snapshot and retry, or use mode "dom".');
    return hits[0].context;
  }

  // Every BiDi action starts here: bidi_mark is what runs the extension's permission checks.
  async function mark(action, params) {
    const info = await call('bidi_mark', { ...params, action });
    if (!info?.marker) throw new Error('The page did not respond. It may still be loading; try again.');
    return info;
  }

  async function perform(context, actions) {
    try {
      await bidi.send('input.performActions', { context, actions });
    } catch (e) {
      await bidi.send('input.releaseActions', { context }, CONTEXT_TIMEOUT_MS).catch(() => {});
      throw new Error(`Trusted input failed part-way (${e.message}). Some of it may have happened, so it was not repeated. Check the page before retrying.`);
    }
  }

  // One trusted action at a time: they share the BiDi input state.
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  async function withMode({ mode = 'auto', ...args }, method, trusted) {
    const dom = async (why) => {
      const data = await call(method, args);
      const note = [why, data.note].filter(Boolean).join(' ');
      return { ...data, mode: 'dom', ...(note && { note }) };
    };
    if (mode === 'dom') return dom();
    try {
      await bidi.connect();
    } catch (e) {
      if (mode === 'trusted') throw e;
      return dom(e.taken ? e.message : undefined);
    }
    try {
      await serial(() => trusted(args));
    } catch (e) {
      if (!(e instanceof NotTrustable)) throw e;
      if (mode === 'trusted') throw new Error(`${e.message} Use mode "dom" or "auto".`);
      return dom(e.message);
    }
    return { mode: 'trusted' };
  }

  async function typeTrusted({ tabId, ref, selector, text, clear, submit }) {
    if (typeof text !== 'string') throw new Error('type needs a text string.');
    const target = { tabId, ref, selector };
    const caret = clear ? 'all' : 'end';
    const aimed = !!(ref || selector);
    // Without a target, type where the caret is, over what is selected, as a keyboard does.
    let info = await mark('type', aimed ? target : { ...target, ...(clear && { caret }) });
    if (info.kind === 'none') throw new Error('No element to type into. Pass a ref or selector.');
    if (info.kind === 'other') throw new NotTrustable('This is not a plain text field, so it can only be set with synthetic events.');
    if (info.kind === 'line' && /[\r\n]/.test(text)) throw new NotTrustable('This is a single-line field: remove the newlines and use submit:true.');
    const batches = typingBatches(text); // refuses bad text before anything is sent
    if (clear) batches.unshift(tap(KEYS.delete));
    if (submit) batches.push(tap(KEYS.enter));

    // Later marks go to the same tab and must find the same document.
    const { docId, tabId: tab } = info;
    const same = (next, done) => {
      if (next.docId !== docId) throw new Error(`The page changed while typing, so I stopped after ${done} of ${batches.length} key batches. Check the page before retrying.`);
      return next;
    };
    if (aimed) {
      const point = usable(info.point, 'type');
      await perform(await findContext(info.marker), clickAt(point));
      info = same(await mark('type', { ...target, tabId: tab, caret }), 0);
    }
    for (let i = 0; i < batches.length; i++) {
      if (i > 0) info = same(await mark('type', { tabId: tab }), i);
      await perform(await findContext(info.marker), keyboard(batches[i]));
    }
  }

  const x = z.number().optional().describe('Viewport x in CSS pixels (use with y).');
  const y = z.number().optional().describe('Viewport y in CSS pixels (use with x).');
  const mode = z.enum(['auto', 'dom', 'trusted']).optional().describe('auto (default): trusted events if enabled, else synthetic. trusted: isTrusted events or fail. dom: synthetic.');
  const endpoint = z.object({ ref, selector, x, y });

  tool('click', 'Click an element by ref (from firefox_snapshot), CSS selector, or x/y coordinates.' + SNAP,
    {
      tabId, ref, selector, x, y,
      button: z.enum(['left', 'right', 'middle']).optional().describe('Default left. right opens the page context menu handler.'),
      count: z.number().int().min(1).max(3).optional().describe('2 double-clicks, 3 triple-clicks.'),
      modifiers: z.array(z.enum(['ctrl', 'shift', 'alt', 'meta'])).optional().describe('Keys held during the click.'),
      mode,
    },
    (a) => withMode(a, 'click', async ({ button = 'left', count = 1, modifiers = [], ...args }) => {
      // Never through BiDi: these act on the user's screen and selection, not just the page.
      if (button !== 'left') throw new NotTrustable(`A trusted ${button} click would ${button === 'right' ? "open Firefox's own menu on screen" : "paste the user's selected text into the page"}.`);
      const info = await mark('click', args);
      const point = usable(info.point, 'click');
      if (point.link && modifiers.includes('shift')) throw new NotTrustable("A trusted shift+click on a link would open a new window or tab in front of the user.");
      if (point.picker) throw new NotTrustable('A real click here would open a native picker on screen (use firefox_select_option for a <select>).');
      await perform(await findContext(info.marker), clickActions(point, count, modifiers));
    }));

  tool('type', 'Type text at the end of an input/textarea/contenteditable by ref or selector. Without either: at the caret, replacing what is selected.' + SNAP,
    { tabId, ref, selector, text: z.string(), clear: z.boolean().optional().describe('Clear existing value first.'), submit: z.boolean().optional().describe('Press Enter / submit the form afterwards.'), mode },
    (a) => withMode(a, 'type', typeTrusted));

  tool('press_key', 'Press a key or combo on the focused element, e.g. "Enter", "Escape", "Tab", "ArrowDown", "ctrl+a". Does what the key normally does (type, submit, move focus, scroll).',
    { tabId, key: z.string(), repeat: z.number().int().min(1).max(100).optional().describe('Press it this many times. Default 1.'), mode },
    (a) => withMode(a, 'press_key', async ({ tabId: id, key, repeat = 1 }) => {
      if (!key) throw new Error('press_key needs a key.');
      const actions = keyActions(key, repeat);
      const info = await mark('press_key', { tabId: id });
      await perform(await findContext(info.marker), keyboard(actions));
    }));

  tool('scroll', 'Scroll an element into view (ref/selector only), or scroll by dy/dx pixels: that element or its scrollable parent, else the page or its main scrollable area. Default dy 600.',
    { tabId, ref, selector, dy: z.number().optional(), dx: z.number().optional().describe('Horizontal pixels, positive is right.'), mode },
    async (a) => {
      // Scrolling something into view is not an input event.
      if ((a.ref || a.selector) && a.dy === undefined && a.dx === undefined) return withMode({ ...a, mode: 'dom' }, 'scroll');
      return withMode(a, 'scroll', async ({ tabId: id, ref: r, selector: s, dx, dy }) => {
        const info = await mark('scroll', { tabId: id, ref: r, selector: s });
        if (info.hidden) throw new NotTrustable("A wheel event doesn't scroll a tab that isn't visible.");
        const point = info.point ? usable(info.point, 'scroll') : { x: info.width / 2, y: info.height / 2 };
        await perform(await findContext(info.marker), [{ type: 'wheel', id: 'firefox-claude-wheel', actions: [
          { type: 'scroll', x: Math.floor(point.x), y: Math.floor(point.y), deltaX: Math.round(dx ?? 0), deltaY: Math.round(dy ?? (dx === undefined ? 600 : 0)), duration: 0, origin: 'viewport' },
        ] }]);
      });
    });

  tool('hover', 'Hover over an element or point, to open menus or tooltips.' + SNAP,
    { tabId, ref, selector, x, y, mode },
    (a) => withMode(a, 'hover', async (args) => {
      const info = await mark('hover', args);
      const point = usable(info.point, 'hover');
      await perform(await findContext(info.marker), mouse([move(point)]));
    }));

  tool('drag', 'Drag from one element or point to another (sliders, sortable lists, drag and drop). Both must fit in the viewport together.',
    { tabId, from: endpoint, to: endpoint, mode },
    (a) => withMode(a, 'drag', async (args) => {
      const info = await mark('drag', args);
      const from = usable(info.from, 'drag from');
      const to = usable(info.to, 'drag to');
      if (from.draggable) throw new NotTrustable("Firefox can't complete HTML5 drag-and-drop with trusted events.");
      // Moves that take time, and a rest before letting go: else a map takes the drag for a fling.
      const steps = Array.from({ length: 8 }, (_, i) => move({ x: from.x + (to.x - from.x) * (i + 1) / 8, y: from.y + (to.y - from.y) * (i + 1) / 8 }, 30));
      await perform(await findContext(info.marker), mouse([
        move(from), { type: 'pointerDown', button: 0 }, ...steps, move(to), { type: 'pause', duration: 100 }, { type: 'pointerUp', button: 0 },
      ]));
    }));

  tool('select_option', 'Choose an option in a <select> by value.' + SNAP, { tabId, ref, selector, value: z.string() });
  tool('wait_for', 'Wait until a CSS selector or text appears. Returns {found}.', { tabId, selector, text: z.string().optional(), timeoutMs: z.number().int().positive().optional().describe('Default 10000.') });
}
