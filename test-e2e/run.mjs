// E2E: node test-e2e/run.mjs  (starts its own fixture server, headless Firefox and MCP server)
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startHarness } from './lib/harness.mjs';

const WS_PORT = 47910; // not 47823: a running Claude session may hold that one
const HTTP_PORT = Number(process.env.FIXTURE_PORT) || 8770;
const BASE = `http://127.0.0.1:${HTTP_PORT}`;

let harness;
try {
  harness = await startHarness({ wsPort: WS_PORT, httpPort: HTTP_PORT, fixturesDir: path.dirname(fileURLToPath(import.meta.url)), startUrl: 'about:blank' });
} catch (e) {
  console.log('FAIL:', e.message);
  process.exit(2);
}
const J = harness.tool;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
async function check(name, fn) {
  try { await fn(); results[name] = 'PASS'; console.log(`PASS ${name}`); }
  catch (e) { results[name] = 'FAIL'; console.log(`FAIL ${name}: ${e.message}`); }
}
const ok = (c, m) => { if (!c) throw new Error('assert: ' + m); };

let tab, tab2;
await check('list_tabs', async () => { const t = await J('list_tabs'); ok(Array.isArray(t) && t.length >= 1 && 'tabId' in t[0], JSON.stringify(t)); });
await check('new_tab', async () => { const r = await J('new_tab', { url: BASE + '/index.html' }); tab = r.tabId; ok(Number.isInteger(tab), 'tabId'); await sleep(1500); });
await check('activate_tab', async () => { await J('activate_tab', { tabId: tab }); const t = (await J('list_tabs')).find((x) => x.tabId === tab); ok(t.active, 'tab active'); });
await check('get_text', async () => { const r = await J('get_text', { tabId: tab }); ok(r.text.includes('Fixture One') && r.title === 'Fixture One', JSON.stringify(r).slice(0, 200)); });
let snap;
await check('snapshot', async () => {
  snap = await J('snapshot', { tabId: tab });
  ok(snap.elements.length >= 8, 'few elements ' + snap.elements.length);
  ok(snap.elements.every((e) => /^e\d+$/.test(e.ref)), 'refs');
});
const find = (pred) => snap.elements.find(pred);
await check('type', async () => {
  const inp = find((e) => e.tag === 'input' && e.name === 'Text box'), ta = find((e) => e.tag === 'textarea'), ce = find((e) => e.name?.startsWith('ce:'));
  ok(inp && ta && ce, 'elements missing: ' + JSON.stringify([!!inp, !!ta, !!ce]));
  await J('type', { tabId: tab, ref: inp.ref, text: 'hello' });
  await J('type', { tabId: tab, ref: ta.ref, text: 'multi\nline' });
  await J('type', { tabId: tab, ref: ce.ref, text: ' typed' });
  await J('type', { tabId: tab, selector: '#t', text: ' world' });
  const v = await J('eval_js', { tabId: tab, code: '[document.getElementById("t").value, document.getElementById("ta").value, document.getElementById("ce").textContent]' });
  ok(v.result[0] === 'hello world' && v.result[1] === 'multi\nline' && v.result[2].includes('typed'), JSON.stringify(v));
  await J('type', { tabId: tab, selector: '#t', text: 'new', clear: true });
  const v2 = await J('eval_js', { tabId: tab, code: 'document.getElementById("t").value' });
  ok(v2.result === 'new', 'clear: ' + v2.result);
  await J('type', { tabId: tab, selector: '#q', text: 'zzz', submit: true });
  await sleep(200);
  const g = await J('get_text', { tabId: tab });
  ok(g.text.includes('Submitted: zzz'), 'submit result');
});
await check('click', async () => {
  const b = find((e) => e.tag === 'button' && e.name === 'Click me');
  ok(b, 'button');
  await J('click', { tabId: tab, ref: b.ref });
  ok((await J('get_text', { tabId: tab })).text.includes('Clicked!'), 'text not changed');
});
await check('select_option', async () => {
  const s = find((e) => e.tag === 'select');
  await J('select_option', { tabId: tab, ref: s.ref, value: 'b' });
  const v = await J('eval_js', { tabId: tab, code: 'document.getElementById("sel").value' });
  ok(v.result === 'b', JSON.stringify(v));
});
await check('press_key', async () => {
  await J('eval_js', { tabId: tab, code: 'window.__keys=[];document.getElementById("t").addEventListener("keydown",e=>window.__keys.push(e.key));document.getElementById("t").focus();0' });
  await J('click', { tabId: tab, selector: '#t' });
  await J('press_key', { tabId: tab, key: 'Escape' });
  const v = await J('eval_js', { tabId: tab, code: 'window.__keys' });
  ok(v.result.includes('Escape'), JSON.stringify(v));
});
await check('scroll', async () => {
  await J('scroll', { tabId: tab, dy: 0 + 500 });
  const a = (await J('eval_js', { tabId: tab, code: 'window.scrollY' })).result;
  ok(a > 100, 'scrollY ' + a);
  await J('scroll', { tabId: tab, selector: '#bottom' });
  const b = (await J('eval_js', { tabId: tab, code: 'window.scrollY' })).result;
  ok(b > a, 'scroll into view ' + b);
  await J('scroll', { tabId: tab, dy: -99999 });
});
await check('wait_for', async () => {
  await J('reload', { tabId: tab });
  const r = await J('wait_for', { tabId: tab, selector: '#late', timeoutMs: 8000 });
  ok(r.found === true, 'late not found');
  const r2 = await J('wait_for', { tabId: tab, text: 'nonexistent-xyz', timeoutMs: 600 });
  ok(r2.found === false, 'should time out');
});
await check('eval_js', async () => {
  const v = await J('eval_js', { tabId: tab, code: 'window.fixtureValue + 1' });
  ok(v.result === 43, JSON.stringify(v));
});
await check('screenshot', async () => {
  const c = (await J('screenshot', { tabId: tab }))[0];
  ok(c.type === 'image' && c.mimeType === 'image/png', 'type');
  const buf = Buffer.from(c.data, 'base64');
  ok(buf.length > 500 && buf.subarray(1, 4).toString() === 'PNG', 'png bytes ' + buf.length);
  console.log(`  screenshot ${buf.length} bytes`);
});
await check('navigate', async () => {
  const r = await J('navigate', { tabId: tab, url: BASE + '/page2.html' });
  ok(r.title === 'Fixture Two' && r.url.endsWith('page2.html'), JSON.stringify(r));
});
await check('go_back', async () => { const r = await J('go_back', { tabId: tab }); ok(r.url.endsWith('index.html'), JSON.stringify(r)); });
await check('go_forward', async () => { const r = await J('go_forward', { tabId: tab }); ok(r.url.endsWith('page2.html'), JSON.stringify(r)); });
await check('reload', async () => { const r = await J('reload', { tabId: tab }); ok(r.title === 'Fixture Two', JSON.stringify(r)); });
await check('close_tab', async () => {
  const r = await J('new_tab', { url: BASE + '/index.html' }); tab2 = r.tabId; await sleep(800);
  await J('close_tab', { tabId: tab2 });
  ok(!(await J('list_tabs')).some((t) => t.tabId === tab2), 'still listed');
});
// link click through
await J('navigate', { tabId: tab, url: BASE + '/index.html' }).catch(() => {});
try {
  const s = await J('snapshot', { tabId: tab });
  const l = s.elements.find((e) => e.tag === 'a');
  await J('click', { tabId: tab, ref: l.ref }); await sleep(1000);
  const t = (await J('list_tabs')).find((x) => x.tabId === tab);
  console.log(t.url.endsWith('page2.html') ? 'info: link click navigated OK' : 'WARN: link click did not navigate ' + t.url);
} catch (e) { console.log('WARN link click:', e.message); }
await J('close_tab', { tabId: tab }).catch(() => {});

const names = ['list_tabs','new_tab','close_tab','activate_tab','navigate','go_back','go_forward','reload','screenshot','get_text','snapshot','click','type','press_key','scroll','select_option','wait_for','eval_js'];
console.log('\n=== SUMMARY ===');
let bad = 0;
for (const n of names) { const r = results[n] || 'FAIL(not run)'; if (r !== 'PASS') bad++; console.log(r.padEnd(5), 'firefox_' + n); }
await harness.cleanup();
process.exit(bad ? 1 : 0);
