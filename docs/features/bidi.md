# Trusted input (WebDriver BiDi)

Clicks and typing that pages see as real (`event.isTrusted = true`), without moving the user's cursor, also in background tabs.
Needs Firefox to be started with its BiDi server: `scripts/enable-trusted-input.sh` (undo: `scripts/disable-trusted-input.sh`), then quit and restart Firefox.

## Tools

`firefox_click`, `firefox_type`, `firefox_press_key`, `firefox_scroll`, `firefox_hover` (new) and `firefox_drag` (new) take `mode`:

- `auto` (default): trusted when available, otherwise synthetic events as before.
- `trusted`: trusted or an error.
- `dom`: synthetic events.

The result says which mode was used (`mode`, plus `note` when auto had to use `dom`). A trusted action that fails after input started is reported and never repeated.

Extension methods: `bidi_mark` (runs before every BiDi action; params include `action`), `hover`, `drag`.
Server environment: `FIREFOX_CLAUDE_BIDI_PORT` (default 47829, 127.0.0.1 only).

## What turning it on changes (checked on Firefox 162)

- `navigator.webdriver` is `true` on every site for all browsing, also while Claude does nothing. Sites may treat you as a bot (captchas, blocked logins).
- The address bar gets red stripes and a robot icon.
- No password: any program on this computer, run by any user, can connect to 127.0.0.1:47829 and control Firefox completely (all tabs, cookies, install add-ons). Only one session at a time: it is free until the first trusted action and after the MCP server exits.
- Web pages can't connect: any `Origin` header and foreign `Host` names get HTTP 400.
- By default Firefox also applies about 109 "automation" prefs: Safe Browsing, password saving, form autofill, tracking protection, popup blocker, the security delay on permission buttons and more are switched off. The enable script prevents this with `remote.prefs.recommended = false` in `user.js`. Check it in `about:config`.
- Quitting Firefox with downloads running cancels them without asking.
- If the port is already taken Firefox does not start (exit code 69). Use `enable-trusted-input.sh <port>` and set `FIREFOX_CLAUDE_BIDI_PORT` to the same number.
- Only a Firefox started through the changed launcher has it. Starting `firefox` from a terminal, or another link-handler entry, does not.

## Limits

- HTML5 drag-and-drop (`draggable`, links, images) can't be completed with trusted events: `auto` uses synthetic ones. Sliders and other pointer-event drags are trusted.
- A tab that isn't visible can't be scrolled with the wheel: `auto` scrolls it with `dom`.
- `<select>` and file/date/colour inputs are not really clicked (that would open a picker on screen).
- Covered elements: `auto` falls back to `dom`.
- Keys go to the page only, not to browser shortcuts such as ctrl+t. Pasting (ctrl+v, shift+Insert) is blocked so the clipboard can't leak into a page. ctrl+c and ctrl+x do change the clipboard.
- Newlines are typed as Shift+Enter, so chat boxes don't send. `submit` presses a real Enter: it submits single-line fields the way it would for a person (a textarea gets a new line).
- Elements inside iframes can't be targeted by ref or selector (same as before); x/y works.
- If the MCP server is killed with SIGKILL, Firefox keeps its session: trusted input stays "taken" until Firefox restarts.
- `select_option` and `wait_for` are unchanged.

## Tested

`server/test/bidi.test.js` (fake BiDi server) and `test-e2e/features/bidi.mjs` (headless, with and without the flag). Not tried in a visible (non-headless) Firefox, nor with the launcher actually enabled.
