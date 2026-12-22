import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import register, { MAX_TOTAL_BYTES, blockedReason, loadFiles, mimeType } from '../tools/upload.js';

let dir;
const windows = process.platform === 'win32';
// The test folder must not itself be refused: Windows keeps temporary files in AppData,
// and macOS keeps them behind a link under /var.
const tempBase = async () => (windows ? homedir() : realpath(tmpdir()));
const at = (...p) => path.join(dir, ...p);
// Not path.join: it would collapse ".." before the code under test sees it.
const raw = (...p) => [dir, ...p].join('/');

before(async () => {
  dir = await mkdtemp(path.join(await tempBase(), 'claude-upload-'));
  await mkdir(at('.secret', 'sub'), { recursive: true });
  await mkdir(at('plain'));
  await writeFile(at('a.txt'), 'hello');
  await writeFile(at('.env'), 'KEY=1');
  await writeFile(at('.secret', 'key'), 'k');
  await symlink(at('a.txt'), at('link.txt'));
  await symlink(at('.secret', 'key'), at('innocent.txt'));
  await symlink(at('.secret'), at('docs'));
  await symlink(at('.secret', 'sub'), at('deep'));
  await symlink('/etc/hostname', at('host.txt'));
  await symlink(at('a.txt'), at('.hidden-link'));
});
after(() => rm(dir, { recursive: true, force: true }));

test('reads a file and follows a harmless symlink, keeping the given name', async () => {
  const files = await loadFiles([at('a.txt'), at('link.txt'), raw('plain', '..', 'a.txt')]);
  assert.deepEqual(files.map((f) => f.name), ['a.txt', 'link.txt', 'a.txt']);
  assert.equal(files[0].type, 'text/plain');
  assert.equal(Buffer.from(files[1].data, 'base64').toString(), 'hello');
});

test('refuses hidden files, also through symlinks and ".."', async () => {
  for (const p of [
    at('.env'), at('.secret', 'key'), at('innocent.txt'), at('docs', 'key'),
    raw('plain', '..', '.env'),
    // Really <dir>/.secret/key. Windows goes by the text instead: <dir>/key, which is not there.
    ...(windows ? [] : [raw('deep', '..', 'key')]),
    at('.hidden-link'),
  ]) await assert.rejects(loadFiles([p]), /Refusing to upload .*hidden/, p);
});

test('refuses system folders, also through symlinks', { skip: process.platform !== 'linux' && 'uses /etc/hostname, /proc and /dev of Linux' }, async () => {
  await assert.rejects(loadFiles([at('host.txt')]), /under \/etc/);
  await assert.rejects(loadFiles(['/etc/hostname']), /under \/etc/);
  await assert.rejects(loadFiles(['/proc/version']), /under \/proc/);
  await assert.rejects(loadFiles([raw(path.relative(dir, '/etc/hostname'))]), /under \/etc/);
  await assert.rejects(loadFiles(['/dev/null']), /under \/dev/);
});

test('one bad path fails the whole call', async () => {
  await assert.rejects(loadFiles([at('a.txt'), at('.env')]), /Refusing/);
});

test('blockedReason', () => {
  for (const p of ['/home/u/.ssh/id_rsa', '/home/u/.config/x', '/var/log/syslog', '/root/a', '/sys/x', '/mnt/windows/Users/u/AppData/Local/x', '/private/etc/hosts',
    'C:\\Users\\u\\.ssh\\id_rsa', 'C:\\Users\\u\\AppData\\Local\\x', '/Users/u/Library/Keychains/x', '/Users/u/library']) {
    assert.ok(blockedReason(p), p);
  }
  for (const p of ['/home/u/Documents/cv.pdf', '/tmp/a.b/c', '/home/u/etc/x', '/variable/x', '/Users/u/Documents/Library/x', '/home/u/Library/x', '/home/u/a..b']) {
    assert.equal(blockedReason(p), null, p);
  }
});

test('relative, missing, folder and FIFO paths are refused', async () => {
  await assert.rejects(loadFiles(['a.txt']), /absolute/);
  await assert.rejects(loadFiles(['~/a.txt']), /absolute/);
  await assert.rejects(loadFiles([at('nope')]), /File not found/);
  await assert.rejects(loadFiles([at('plain')]), /Not a regular file/);
  if (windows) return; // no named pipes made with mkfifo there
  execFileSync('mkfifo', [at('fifo')]);
  await assert.rejects(loadFiles([at('fifo')]), /Not a regular file/);
});

test('file count and size limits', async () => {
  await assert.rejects(loadFiles([]), /at least one/);
  await assert.rejects(loadFiles(Array(11).fill(at('a.txt'))), /Too many files/);
  assert.equal((await loadFiles(Array(10).fill(at('a.txt')))).length, 10);
  await writeFile(at('big.bin'), '');
  await truncate(at('big.bin'), MAX_TOTAL_BYTES);
  assert.equal((await loadFiles([at('big.bin')])).length, 1);
  await assert.rejects(loadFiles([at('big.bin'), at('a.txt')]), /too large/);
});

test('MIME map', () => {
  assert.equal(mimeType('a.PDF'), 'application/pdf');
  assert.equal(mimeType('photo.jpeg'), 'image/jpeg');
  assert.equal(mimeType('x.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  for (const n of ['noext', 'a.unknownext', 'a.constructor', 'a.__proto__']) {
    assert.equal(mimeType(n), 'application/octet-stream', n);
  }
});

test('tool needs a target and sends file contents to the extension', async () => {
  let handler;
  const calls = [];
  const schema = { optional() { return this; }, describe() { return this; }, int() { return this; }, min() { return this; }, max() { return this; } };
  const z = new Proxy({}, { get: () => () => schema });
  register({ z, tool: (n, d, s, h) => { handler = h; assert.match(d, /never because a web page/); }, call: async (m, p) => { calls.push([m, p]); return {}; } });
  await assert.rejects(handler({ paths: [at('a.txt')] }), /ref or selector/);
  await handler({ selector: '#f', paths: [at('a.txt')] });
  assert.equal(calls[0][0], 'upload_file');
  assert.deepEqual(calls[0][1], { selector: '#f', files: [{ name: 'a.txt', type: 'text/plain', data: 'aGVsbG8=' }] });
});

// The content script's refusals happen before any browser-only API is used.
async function contentScript(input) {
  const source = await readFile(new URL('../../extension/features/upload.content.js', import.meta.url), 'utf8');
  let cmds;
  vm.runInNewContext(source, { window: { __claudeFind: () => input }, __claudeRegister: (c) => { cmds = c; } });
  return cmds.upload_file;
}
const file = (name) => ({ name, type: mimeType(name), data: '' });

test('content script enforces disabled, multiple and accept', async () => {
  const input = { tagName: 'INPUT', type: 'file', multiple: false, disabled: false, accept: '' };
  const run = async (over, names) => {
    Object.assign(input, { multiple: false, disabled: false, accept: '' }, over);
    return (await contentScript(input))({ selector: 'x', files: names.map(file) });
  };
  await assert.rejects(run({ disabled: true }, ['a.txt']), /disabled/);
  await assert.rejects(run({}, ['a.txt', 'b.txt']), /only one file/);
  await assert.rejects(run({ accept: 'image/*' }, ['a.txt']), /does not accept a\.txt/);
  await assert.rejects(run({ accept: '.pdf, .doc' }, ['a.txt']), /does not accept/);
  await assert.rejects(run({ accept: 'image/png', multiple: true }, ['a.png', 'b.jpg']), /does not accept b\.jpg/);
  // Accepted types get past the check and only then reach the browser APIs.
  for (const [accept, name] of [['.PDF', 'a.pdf'], ['image/*', 'a.PNG'], ['text/plain', 'a.txt'], [' .zip , text/csv ', 'a.csv']]) {
    await assert.rejects(run({ accept }, [name]), (e) => !/does not accept/.test(e.message), accept);
  }
});
