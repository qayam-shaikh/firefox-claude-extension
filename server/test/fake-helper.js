// Stands in for uinput_helper.py in tests: records every command to FAKE_HELPER_LOG, touches no device.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.env.FAKE_HELPER_NOT_READY) {
  console.log(JSON.stringify({ ready: false, error: 'No access to /dev/uinput (fake)' }));
  process.exit(1);
}
console.log(JSON.stringify({ ready: true }));
// FAKE_USER_ON = {cmd, action?, nth?, brief?}: "the user touches the mouse" when that command arrives.
// With brief, our next event resets the idle time, as on a real desktop: only a check made
// before that event can see the touch.
const userOn = JSON.parse(process.env.FAKE_USER_ON || 'null');
let matches = 0;
let touched = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  appendFileSync(process.env.FAKE_HELPER_LOG, JSON.stringify({ ...msg, t: Date.now() }) + '\n');
  if (touched && userOn.brief) writeFileSync(process.env.FAKE_IDLE_FILE, '100000');
  if (userOn && msg.cmd === userOn.cmd && (!userOn.action || msg.action === userOn.action) && ++matches === (userOn.nth ?? 1)) {
    writeFileSync(process.env.FAKE_IDLE_FILE, '0');
    touched = true;
  }
  console.log(JSON.stringify({ id: msg.id, ok: true }));
});
