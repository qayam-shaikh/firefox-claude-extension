// E2E for firefox_upload_file, headless: node test-e2e/features/upload.mjs
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../lib/harness.mjs';

const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const httpPort = 8774;
const url = `http://127.0.0.1:${httpPort}/upload.html`;

// Upload sources must live outside the worktree: hidden folders are refused.
const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-upload-e2e-'));
const sources = {};
async function source(name, data) {
  const file = path.join(dir, name);
  await writeFile(file, data);
  sources[name] = { name, size: data.length, sha: createHash('sha256').update(data).digest('hex') };
  return file;
}

let h;
let bad = 0;
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { bad++; console.log(`FAIL ${name}: ${e.message}`); }
}

try {
  const bin = await source('blob.bin', randomBytes(70000)); // every byte value
  const txt = await source('note.txt', Buffer.from('h\u00e9llo \u4e16\u754c\n'));
  const png = await source('pic.png', randomBytes(300));
  const pdf = await source('cv.pdf', Buffer.from('%PDF-1.4 test'));
  const big = await source('big.bin', randomBytes(25 * 1024 * 1024));
  const secret = await source('.env', Buffer.from('KEY=1'));

  h = await startHarness({ wsPort: 47914, httpPort, fixturesDir });
  const { tabId } = await h.tool('new_tab', { url });
  await h.tool('wait_for', { tabId, selector: '#log' });
  await sleep(500);

  const upload = (selector, paths) => h.tool('upload_file', { tabId, selector, paths });
  const refused = (selector, paths, pattern) => assert.rejects(upload(selector, paths), pattern);
  // What page script saw, once it has recorded `names` under `key`.
  async function pageSaw(key, names) {
    let entry;
    for (let i = 0; i < 50; i++) {
      const log = JSON.parse((await h.tool('eval_js', { tabId, code: 'document.getElementById("log").textContent' })).result);
      entry = log[key];
      if (entry?.error) throw new Error(entry.error);
      if (entry && entry.files.map((f) => f.name).join() === names.join()) break;
      await sleep(100);
    }
    assert.ok(entry, `page recorded nothing for ${key}`);
    assert.deepEqual(entry.files.map(({ name, size, sha }) => ({ name, size, sha })), names.map((n) => sources[n]));
    return entry;
  }

  await check('visible input, exact bytes', async () => {
    const r = await upload('#visible', [bin]);
    assert.equal(r.mode, 'input');
    assert.deepEqual(r.files, [{ name: 'blob.bin', size: 70000, type: 'application/octet-stream' }]);
    const e = await pageSaw('visible', ['blob.bin']);
    assert.deepEqual(e.events, ['input', 'change']);
  });
  await check('ref from snapshot, UTF-8 text and MIME type', async () => {
    const snap = await h.tool('snapshot', { tabId });
    const el = snap.elements.find((e) => e.tag === 'input' && e.ref);
    const r = await h.tool('upload_file', { tabId, ref: el.ref, paths: [txt] });
    assert.equal(r.files[0].type, 'text/plain');
    assert.equal((await pageSaw('visible', ['note.txt'])).files[0].type, 'text/plain');
  });
  await check('hidden input behind label[for]', async () => {
    const r = await upload('#lbl', [png]);
    assert.equal(r.mode, 'input');
    await pageSaw('hidden', ['pic.png']);
  });
  await check('hidden input inside a wrapping label', async () => {
    assert.equal((await upload('#wraptext', [pdf])).mode, 'input');
    await pageSaw('wrapped', ['cv.pdf']);
  });
  await check('multiple files', async () => {
    const r = await upload('#multi', [txt, png, bin]);
    assert.equal(r.files.length, 3);
    await pageSaw('multi', ['note.txt', 'pic.png', 'blob.bin']);
  });
  await check('25 MB file (the limit)', async () => {
    assert.equal((await upload('#visible', [big])).files[0].size, sources['big.bin'].size);
    await pageSaw('visible', ['big.bin']);
  });
  await check('page that clears the input after reading', async () => {
    const r = await upload('#clearing', [txt]);
    assert.match(r.note, /cleared the input/);
    await pageSaw('clearing', ['note.txt']);
  });
  await check('wrong type refused', async () => {
    await refused('#hidden', [txt], /does not accept note\.txt/);
    await refused('#wrapped', [png], /accepts: \.pdf/);
    await pageSaw('hidden', ['pic.png']); // unchanged
  });
  await check('second file on a single input refused', () => refused('#visible', [txt, png], /only one file/));
  await check('ambiguous container refused', () => refused('#two', [txt], /2 file inputs/));
  await check('unknown selector', () => refused('#missing', [txt], /No element matches selector/));
  await check('hidden file refused by the server', () => refused('#visible', [secret], /Refusing to upload/));
  await check('drop zone, exact bytes', async () => {
    const r = await upload('#drop', [bin, txt]);
    assert.equal(r.mode, 'drop');
    assert.match(r.note, /handled the event/);
    assert.deepEqual(r.files.map((f) => f.size), [70000, sources['note.txt'].size]);
    const e = await pageSaw('drop', ['blob.bin', 'note.txt']);
    assert.deepEqual(e.events, ['dragenter', 'dragover', 'drop']);
  });
  await check('element that is no drop zone says so', async () => {
    const r = await upload('#nodrop', [txt]);
    assert.equal(r.mode, 'drop');
    assert.match(r.note, /nothing handled/);
  });
} catch (e) {
  bad++;
  console.log('FAIL setup:', e.message);
} finally {
  await h?.cleanup();
  await rm(dir, { recursive: true, force: true });
}
console.log(bad ? `${bad} FAILED` : 'ALL PASS');
process.exit(bad ? 1 : 0);
