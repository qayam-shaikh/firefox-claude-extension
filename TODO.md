# To do

## Start here: the unfinished key and click fix

On branches `feature/focus` (code) and `feature/docs-input` (guide), not in `main`. It makes Enter, Tab, ctrl+a, double and right click and sideways scrolling work in normal mode, also in tabs that aren't in front. 14 of 15 test groups pass.

Left: in the tab in front, typing a letter and then Tab sends the page `change` twice (`input-mouse`, check "Tab commits a typed value"). Most likely from `__claudeFocus()` in `extension/content.js` (commit e4a94d6): the check passes without it. Then squash-merge both branches, run `test-e2e/run-all.sh`, push.

## Open problems

Found by a code review on 2026-12-22, not fixed yet. "Read" means confirmed in the code, "unsure" means reported but not confirmed. None was reproduced in a real Firefox.

1. `type` with `submit: true`, normal mode (`extension/content.js`): ignores whether the page handled Enter itself, then calls `requestSubmit()`. Can send twice. A search box without a form that checks `keyCode` gets nothing. Fix: for an `<input>` use the Enter of `press_key` (inject `features/keys.content.js` for `type`), else submit only if keydown was not cancelled. (read)
2. `type` into rich text without `clear`: the caret is not placed, so text can land at the start. Fix: put the caret at the end first. (unsure)
3. `drag` when the page cancels `dragstart` (`features/hover-drag.content.js`): stops half-way, no move and no mouse up. Fix: use the pointer path then. (read)
4. Real mouse: while finding the pointer (`probe()` in `server/realinput.js`) it does not check for the user, so the mouse keeps moving for some seconds after they take over. Fix: `await guard()` first in `probe()`. (read)
5. Network list (`features/network.js`): after Back then Forward it can show the other site's requests. A download link to another host empties it. Fix: keep the page's host with each request and filter by it. (read)
6. GIF frames ignore page zoom (`features/gif.js`). Fix: divide the scale by `tabs.getZoom`, as `capture.js` does. (read)
7. Trusted `press_key` with ctrl+c, ctrl+x, ctrl+Insert or shift+Delete replaces the user's clipboard (`server/tools/input.js`). Fix: refuse, as for paste. (unsure)
8. `scripts/trusted-input.py`: enabling again with another port keeps the old port but reports the new one. Fix: if the marked port differs, remove the flag and add it again. README says to disable first. (read)
9. `scripts/remove-real-input.sh`: the access can stay until a restart. Fix: `setfacl -b /dev/uinput` before the trigger. (unsure)
10. "Allow once" for `firefox_new_tab` is kept if the page redirects to another site (`features/permissions.js`, `afterwards`). (unsure)
11. `test-e2e/real.mjs` does not check for the user while Firefox starts. Fix: check the idle time before the first move. (read)
12. README: the `scripts/...` commands fail outside the project folder; Firefox 142 or newer is needed; after "Stop Claude now", "not connected" is fixed with **Let Claude connect again**. (read)

Not tested since the rework: the real mouse and keyboard, live (`test-e2e/run-when-idle.sh`). Never run on a real profile: the scripts that turn trusted input on and off.

Clean-up: `.worktrees/`, the `feature/*` branches, `/tmp/fc-real-*`, `/tmp/tmp-*.xpi`.
