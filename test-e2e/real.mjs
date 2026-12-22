// LIVE test of the firefox_real_* tools: node test-e2e/real.mjs
// WARNING: moves the REAL cursor and types on the REAL keyboard. See README.md.
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { idleSource, userTouched } from '../server/realinput.js';
import { startHarness } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const WS_PORT = 47901; // not 47823: a running Claude session already holds that one
const HTTP_PORT = 8766;
const BASE = `http://127.0.0.1:${HTTP_PORT}`;

// The user must have been away since this moment. run-when-idle.sh passes the start of its
// countdown; by hand, allow a second for the Enter key that launched the test to come up.
const AWAY_SINCE = Number(process.env.FIREFOX_CLAUDE_AWAY_SINCE) || Date.now() + 1000;

let harness = null;
let idle = null;
let lastOwnAt = AWAY_SINCE; // any input after this is the user's: set again after each real_* call
let realStarted = false;
let aborted = false;
let userActive = false; // the real-input guard tripped: stop, don't fight the user
const USER_ACTIVITY = /You moved the mouse or typed|You're using the mouse|whether you're using the computer/;
const USER_THERE = "You used the mouse or keyboard (or the idle time can't be read), so the live test stopped.";

// The harness cleans up and exits on these; here we only stop testing and skip the summary.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { aborted = true; });

// The server only guards while a tool runs, and accepts a user who paused for a second.
// Between tools it is up to us: one touch ends the whole run.
async function stillAway() {
  if (!userActive) {
    const before = Date.now();
    const ms = await idle();
    const reading = typeof ms === 'number' ? { ms, at: (before + Date.now()) / 2 } : null;
    userActive = userTouched(reading, lastOwnAt);
  }
  if (userActive) throw new Error(USER_THERE);
}

async function J(name, args) {
  if (aborted) throw new Error('aborted');
  await stillAway();
  const real = name.startsWith('real_');
  if (real) realStarted = true;
  try {
    return await harness.tool(name, args);
  } catch (e) {
    if (USER_ACTIVITY.test(e.message)) userActive = true; // even if the caller swallows it
    throw e;
  } finally {
    if (real) {
      await sleep(150); // a busy desktop notes our last event late
      lastOwnAt = Date.now();
    }
  }
}

const results = {};
const ok = (c, m) => { if (!c) throw new Error('assert: ' + m); };
async function check(name, fn) {
  if (aborted || userActive) return;
  try { await fn(); results[name] = 'PASS'; console.log(`PASS ${name}`); }
  catch (e) {
    results[name] = 'FAIL';
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

const names = [
  'a click by selector',
  'b click by ref',
  'c double-click and right-click',
  'd hover',
  'e type and clear',
  'f type and submit',
  'g drag',
  'h wheel scroll',
  'i browser UI (ctrl+l, address bar)',
];

async function tests(tabId) {
  const js = async (code) => (await J('eval_js', { tabId, code })).result;
  // Page events arrive asynchronously after the real input, so poll.
  async function until(code, pred, what, ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await js(code);
      if (pred(v)) return v;
      if (Date.now() > end) throw new Error(`assert: ${what}; got ${JSON.stringify(v)}`);
      await sleep(100);
    }
  }
  // Value check for typed text; on failure show what the page actually received.
  async function typed(code, pred, what) {
    try {
      await until(code, pred, what, 3000);
    } catch (e) {
      console.log('keylog:', JSON.stringify(await js('window.__keylog')));
      throw e;
    }
  }
  // A failing real_type is as interesting as a wrong value.
  async function realType(args) {
    try {
      await J('real_type', args);
    } catch (e) {
      console.log('keylog:', JSON.stringify(await js('window.__keylog').catch(() => null)));
      throw e;
    }
  }
  const resetLog = () => js('window.__log.length = 0; 0');
  const logged = (entry) => until('window.__log', (l) => l.includes(entry), `log has "${entry}"`);

  await check(names[0], async () => {
    await resetLog();
    await J('real_click', { tabId, selector: '#btn' });
    await logged('click trusted=true');
  });

  await check(names[1], async () => {
    const snap = await J('snapshot', { tabId });
    const btn = snap.elements.find((e) => e.tag === 'button' && e.name === 'Click me');
    ok(btn, 'button not in snapshot');
    await sleep(600); // don't merge with the previous click into a double-click
    await resetLog();
    await J('real_click', { tabId, ref: btn.ref });
    await logged('click trusted=true');
  });

  await check(names[2], async () => {
    await resetLog();
    await J('real_click', { tabId, selector: '#dbl', double: true });
    await logged('dblclick trusted=true');
    await J('real_click', { tabId, selector: '#ctx', button: 'right' });
    await logged('contextmenu trusted=true');
    await J('real_key', { tabId, combo: 'Escape' });
  });

  await check(names[3], async () => {
    // Start somewhere else so mouseenter really fires (calibration may have crossed the box).
    await J('real_hover', { tabId, selector: '#btn' });
    await resetLog();
    await J('real_hover', { tabId, selector: '#hover' });
    await logged('hover trusted=true');
  });

  await check(names[4], async () => {
    const text = 'Hello World 123!';
    await js('document.getElementById("name").value = ""; window.__keys.trusted = 0; window.__keys.untrusted = 0; window.__keylog.length = 0; 0');
    await realType({ tabId, selector: '#name', text });
    await typed('document.getElementById("name").value', (v) => v === text, `value is "${text}"`);
    const keys = await js('window.__keys');
    ok(keys.trusted >= 16 && keys.untrusted === 0, 'keydowns ' + JSON.stringify(keys));
    await realType({ tabId, selector: '#name', text: 'Bye', clear: true });
    await typed('document.getElementById("name").value', (v) => v === 'Bye', 'value is "Bye" after clear');
  });

  await check(names[5], async () => {
    await resetLog();
    await js('window.__keylog.length = 0; 0');
    await realType({ tabId, selector: '#q', text: 'search me', submit: true });
    await typed('window.__log', (l) => l.includes('submit search me'), 'log has "submit search me"');
  });

  await check(names[6], async () => {
    const from = await js('(() => { const r = document.getElementById("drag").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
    const before = await js('document.getElementById("drag").offsetLeft');
    await J('real_drag', { tabId, from: { selector: '#drag' }, to: { x: from.x + 300, y: from.y } });
    await until('window.__dragLeft', (v) => v - before >= 200, `__dragLeft increased by >= 200 from ${before}`);
  });

  await check(names[7], async () => {
    await js('window.scrollTo(0, 0); 0');
    await J('real_scroll', { tabId, notches: 5 });
    await until('window.scrollY', (y) => y > 0, 'scrollY > 0');
    await sleep(600); // let smooth scrolling finish
    const down = await js('window.scrollY');
    await J('real_scroll', { tabId, notches: -5 });
    await until('window.scrollY', (y) => y < down, `scrollY went back up from ${down}`);
  });
  await js('window.scrollTo(0, 0); 0').catch(() => {});

  await check(names[8], async () => {
    const url = BASE + '/page2.html';
    await J('real_key', { tabId, combo: 'ctrl+l' });
    await sleep(300);
    await J('real_type', { text: url });
    await J('real_key', { combo: 'Enter' });
    const end = Date.now() + 10000;
    while (!(await J('list_tabs')).some((t) => t.url === url)) {
      ok(Date.now() < end, 'no tab reached ' + url);
      await sleep(250);
    }
  });
}

async function main() {
  delete process.env.FIREFOX_CLAUDE_IDLE_CMD; // this test must use the real idle monitor
  idle = idleSource();
  process.stderr.write('Real input test: keep your hands off the mouse and keyboard from now on.\n');
  // Visible Firefox.
  harness = await startHarness({ wsPort: WS_PORT, httpPort: HTTP_PORT, fixturesDir: here, startUrl: BASE + '/real.html', headless: false });

  // Wait for the fixture tab to exist.
  const end = Date.now() + 60000;
  let tab = null;
  while (!(tab = (await J('list_tabs')).find((t) => t.url === BASE + '/real.html'))) {
    if (Date.now() > end) throw new Error('real.html tab never appeared (60s)');
    await sleep(1000);
  }
  await J('activate_tab', { tabId: tab.tabId });
  await J('wait_for', { tabId: tab.tabId, selector: '#log' });

  process.stderr.write('\n*** HANDS OFF THE MOUSE AND KEYBOARD — real input test starts in ');
  for (let n = 5; n > 0; n--) {
    process.stderr.write(`${n}..`);
    await sleep(1000);
    await stillAway();
  }
  process.stderr.write(' ***\n\n');

  await tests(tab.tabId);
}

let fatal = false;
try {
  await main();
} catch (e) {
  fatal = true;
  if (!userActive) console.error('FATAL:', e.message);
} finally {
  if (!aborted && userActive && !realStarted) {
    console.log("\nYou're using the computer, so the real input test didn't run. Nothing was moved or typed.");
  } else if (!aborted) {
    console.log('\n=== SUMMARY ===');
    for (const n of names) console.log((results[n] ?? 'FAIL (not run)').padEnd(15), n);
    if (userActive) console.log('ABORTED: user activity');
  }
  await harness?.cleanup();
}
// On abort the signal handler sets the exit code.
if (!aborted) process.exit(userActive ? 3 : !fatal && names.every((n) => results[n] === 'PASS') ? 0 : 1);
