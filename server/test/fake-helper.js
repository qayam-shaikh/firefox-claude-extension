// Stands in for uinput_helper.py in tests: records every command to FAKE_HELPER_LOG, touches no device.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.env.FAKE_HELPER_NOT_READY) {
  console.log(JSON.stringify({ ready: false, error: 'No access to /dev/uinput (fake)' }));
  process.exit(1);
}
console.log(JSON.stringify({ ready: true }));
// FAKE_USER_ON = {cmd, action?, nth?}: "the user touches the mouse" when that command arrives.
const userOn = JSON.parse(process.env.FAKE_USER_ON || 'null');
let matches = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  appendFileSync(process.env.FAKE_HELPER_LOG, JSON.stringify({ ...msg, t: Date.now() }) + '\n');
  if (userOn && msg.cmd === userOn.cmd && (!userOn.action || msg.action === userOn.action) && ++matches === (userOn.nth ?? 1)) {
    writeFileSync(process.env.FAKE_IDLE_FILE, '0');
  }
  console.log(JSON.stringify({ id: msg.id, ok: true }));
});
