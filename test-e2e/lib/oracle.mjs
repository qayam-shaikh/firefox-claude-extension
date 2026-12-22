// Shared by the input tests. The browser is the oracle: every scenario runs on two identical
// fresh pages, once with trusted WebDriver BiDi input and once with mode "dom", and both must
// have seen the same events and ended in the same state.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from './harness.mjs';

const fixturesDir = fileURLToPath(new URL('../features/fixtures', import.meta.url));
const CHECK_MS = 10000;
const show = (v) => JSON.stringify(v);

function difference(real, ours) {
  const out = [];
  const n = Math.max(real.log.length, ours.log.length);
  for (let i = 0; i < n; i++) {
    if (isDeepStrictEqual(real.log[i], ours.log[i])) continue;
    out.push(`event ${i} of ${real.log.length}/${ours.log.length}\n    real ${show(real.log[i])}\n    dom  ${show(ours.log[i])}`);
    break;
  }
  for (const k of new Set([...Object.keys(real.state), ...Object.keys(ours.state)])) {
    if (!isDeepStrictEqual(real.state[k], ours.state[k])) out.push(`${k}: real ${show(real.state[k])} dom ${show(ours.state[k])}`);
  }
  return out.join('\n  ');
}

export async function startOracle({ wsPort, httpPort, bidiPort }) {
  const base = `http://127.0.0.1:${httpPort}`;
  const only = process.env.ONLY && new RegExp(process.env.ONLY);
  const h = await startHarness({
    wsPort, httpPort, fixturesDir, firefoxArgs: [`--remote-debugging-port=${bidiPort}`],
    prefs: { 'remote.prefs.recommended': false }, // what enable-trusted-input.sh sets
    env: { FIREFOX_CLAUDE_BIDI_PORT: String(bidiPort) },
  });
  const { tool } = h;
  let failed = 0, page = 0;
  const firstTab = (await tool('list_tabs'))[0].tabId;
  const tabId = (await tool('new_tab', { url: `${base}/input.html` })).tabId;
  await tool('wait_for', { tabId, selector: '#pop' });

  const js = async (code, tab = tabId) => (await tool('eval_js', { tabId: tab, code })).result;

  // Real Tab keys can leave the page for Firefox's own buttons. Then the next page doesn't
  // have the focus either, and gets no focus or change events. Switching tabs gives it back.
  async function ensureFocus() {
    if (await js('document.hasFocus()')) return;
    await tool('activate_tab', { tabId: firstTab });
    await tool('activate_tab', { tabId });
    for (let i = 0; !(await js('document.hasFocus()')); i++) {
      assert.ok(i < 40, 'the test page did not get the focus');
      await sleep(50);
    }
  }

  // A new URL every time, so it is always a full load.
  async function open(setup, file = 'input.html') {
    await tool('navigate', { tabId, url: `${base}/${file}?n=${++page}` });
    await ensureFocus();
    await js(`${setup || ''}; log.length = 0; 0`);
  }

  // Each check names itself first and has its own time limit, so a hang costs seconds.
  async function check(name, fn) {
    if (only && !only.test(name)) return;
    console.log(`RUN ${name}`);
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), CHECK_MS); });
    try { await Promise.race([fn(), limit]); console.log(`PASS ${name}`); }
    catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${e.message}`);
      if (e.message === 'timed out') await open().catch((again) => console.log(`could not reload: ${again.message}`));
    } finally { clearTimeout(timer); }
  }

  // Wait until smooth scrolling (real keys and wheels) has stopped: three equal readings, each
  // after drawing two frames, because on a busy computer a scroll can start late.
  async function settled() {
    let last, same = 0;
    for (let i = 0; i < 40 && same < 2; i++) {
      const now = show(await js(`new Promise((done) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done(
        [scrollX, scrollY, ...[...document.querySelectorAll("[data-scroller]")].flatMap((e) => [e.scrollLeft, e.scrollTop])])))), 60))`));
      same = now === last ? same + 1 : 0;
      last = now;
    }
  }

  async function record(mode, { setup, steps, file }) {
    await open(setup, file);
    const results = [];
    for (const [name, args] of steps) results.push(await tool(name, { tabId, mode, ...args }));
    // These can leave a smooth scroll running (real input, and focus() scrolling to its target).
    if (steps.some(([name, a]) => name === 'scroll' || /Tab|Arrow|Page|Home|End|space/.test(a.key))) await settled();
    else await sleep(30);
    const [log, state] = await js('[log, state()]');
    return { log, state, results };
  }

  // `accept` removes what is allowed to differ from both event logs.
  const compare = (name, setup, steps, accept, file) => check(`same as a real ${name}`, async () => {
    const real = await record('trusted', { setup, steps, file });
    const ours = await record('dom', { setup, steps, file });
    assert.ok(real.results.every((r) => r.mode === 'trusted'), 'the oracle did not run trusted: ' + show(real.results));
    if (accept) for (const run of [real, ours]) run.log = accept(run.log);
    const diff = difference(real, ours);
    assert.ok(!diff, diff);
  });

  async function finish() {
    await h.cleanup();
    console.log(failed ? `\n${failed} FAILED` : '\nall passed');
    process.exit(failed ? 1 : 0);
  }

  return { tool, tabId, base, js, open, check, compare, record, settled, finish };
}

export const K = (key, repeat) => ['press_key', { key, ...(repeat && { repeat }) }];
export const keys = (...list) => list.map((k) => K(k));
export const C = (selector, args) => ['click', { selector, ...args }];
export const el = (id) => `document.getElementById(${JSON.stringify(id)})`;
export const focus = (id) => `${el(id)}.focus()`;
