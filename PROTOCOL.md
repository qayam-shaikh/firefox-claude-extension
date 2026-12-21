# firefox-claude protocol (v1)

Claude Code <-stdio MCP-> server/ (Node) <-WebSocket-> extension/ (Firefox WebExtension, MV2)

## Transport
- Server listens on ws://127.0.0.1:47823 (env FIREFOX_CLAUDE_PORT overrides).
- Server MUST reject any upgrade whose Origin header does not start with `moz-extension://` (blocks web pages).
- Extension connects from its persistent background page, reconnects every 2s when disconnected.
- Only one extension connection at a time: a new connection replaces the old one.
- If the port is already in use (another Claude session runs the server), the server still starts MCP but every tool returns an error: "Firefox bridge is in use by another Claude session (port 47823)."

## Messages (JSON text frames)
Extension -> server on connect: {"type":"hello","version":1,"browser":"firefox <ver>"}
Server -> extension:  {"id":"<uuid>","type":"call","method":"<name>","params":{...}}
Extension -> server:  {"id":"<uuid>","type":"result","ok":true,"data":<any>}
                  or  {"id":"<uuid>","type":"result","ok":false,"error":"<message>"}
Server times out a call after 30s (screenshots/navigation included).
Keepalive: server sends {"type":"ping"} every 20s, extension answers {"type":"pong"}.

## Methods (params -> data)
`tabId` is optional everywhere; default = active tab of the last-focused window.
- list_tabs {} -> [{tabId, windowId, url, title, active}]
- new_tab {url?} -> {tabId}
- close_tab {tabId} -> {}
- activate_tab {tabId} -> {}
- navigate {tabId?, url} -> {url, title}         (waits for load complete, max 30s)
- go_back {tabId?} / go_forward {tabId?} / reload {tabId?} -> {url, title}
- screenshot {tabId?} -> {dataUrl}               (PNG of visible area; activates tab first)
- get_text {tabId?, maxChars?=50000} -> {url, title, text}   (document.body.innerText)
- snapshot {tabId?, maxItems?=300} -> {url, title, elements:[{ref, role, tag, name, value?, href?}]}
    Interactive/visible elements (a, button, input, select, textarea, [role], [onclick], [contenteditable]).
    Each gets attribute data-claude-ref="eN" so later calls can target {ref:"eN"}.
- click {tabId?, ref? | selector? | x?,y?} -> {}  (scrollIntoView, then full mouse event sequence + .click())
- type {tabId?, ref? | selector?, text, clear?=false, submit?=false} -> {}
    Focus, set value via native setter + dispatch input/change events (works with React); contenteditable supported; submit = press Enter / form.requestSubmit().
- press_key {tabId?, key} -> {}                  (keydown/keypress/keyup on activeElement, e.g. "Enter","Escape","Tab","ArrowDown")
- scroll {tabId?, ref? | selector? | dy?=600} -> {}
- select_option {tabId?, ref? | selector?, value} -> {}
- wait_for {tabId?, selector? | text?, timeoutMs?=10000} -> {found:boolean}
- eval_js {tabId?, code} -> {result}             (runs in page context via content script; result JSON-serialised)

Errors are plain English, e.g. "No element matches ref e12 — take a new snapshot".

---

# Real input (v2): real OS mouse + keyboard

Synthetic DOM events (v1) can't touch browser UI and some sites ignore them (`isTrusted=false`).
v2 drives the REAL cursor and keyboard through Linux uinput, so events are trusted and the user sees the cursor move.

Claude Code <-MCP-> server/index.js --(JSON lines over stdin/stdout)--> server/uinput_helper.py --> /dev/uinput --> GNOME (Wayland)
                                    \--(WebSocket, v1 transport)--> extension (verifies where the cursor landed)

## Permissions
/dev/uinput is root-only by default. `scripts/setup-real-input.sh` (run once with pkexec) installs
/etc/udev/rules.d/70-firefox-claude-uinput.rules:
  KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"
then reloads udev and re-triggers /dev/uinput so the logged-in seat user gets an rw ACL.
`scripts/remove-real-input.sh` (pkexec) deletes the rule and re-triggers. No other root actions, ever.

## uinput_helper.py (Python 3.14, stdlib only, run as `python3 -I server/uinput_helper.py`)
Creates two virtual devices with the modern API (UI_DEV_SETUP + UI_ABS_SETUP):
- "firefox-claude pointer": EV_ABS ABS_X/ABS_Y range 0..32767 (absolute, so no pointer acceleration),
  EV_KEY BTN_LEFT/BTN_RIGHT/BTN_MIDDLE, EV_REL REL_WHEEL/REL_HWHEEL, EV_SYN. (udev classifies abs+mouse-buttons as ID_INPUT_MOUSE, like a VM tablet.)
- "firefox-claude keyboard": EV_KEY for KEY_ESC..KEY_MICMUTE range, EV_SYN.
After UI_DEV_CREATE it sleeps ~1s so the compositor picks the devices up, then prints {"ready":true}.
If /dev/uinput isn't writable it prints {"ready":false,"error":"No access to /dev/uinput. Run: pkexec <abs path>/scripts/setup-real-input.sh"} and exits 1.
Exits (destroying the devices) on stdin EOF. Releases any held buttons/keys on exit.

Requests (one JSON object per line on stdin) -> one reply line on stdout: {"id":..,"ok":true,...} or {"id":..,"ok":false,"error":"..."}
- {"id","cmd":"move","x":int,"y":int}                       absolute, device units 0..32767
- {"id","cmd":"button","button":"left|right|middle","action":"down|up|click","count":1|2}   click = down,20ms,up (count 2 = double click, 60ms apart)
- {"id","cmd":"wheel","dy":int,"dx":int}                    notches; positive dy = scroll DOWN (sends REL_WHEEL negative)
- {"id","cmd":"key","combo":"ctrl+shift+t"}                 modifiers: ctrl, shift, alt, super; key names: a-z, 0-9, F1-F12, Enter, Escape, Tab, Backspace, Delete, Space, Home, End, PageUp, PageDown, ArrowUp/Down/Left/Right, Insert, and punctuation characters. Case-insensitive.
- {"id","cmd":"type","text":"..."}                          US layout (the user's layout is xkb 'us'); uses shift where needed; Every key is held 20ms, with 20ms before the next (also for `key`): GNOME drops faster typing.
                                                             Validate the WHOLE text first; if any character can't be typed, type nothing and error listing the characters.
- {"id","cmd":"ping"}
`--dry-run` flag: don't open /dev/uinput; instead log every input_event as JSON to stderr (type, code, value) — used by tests.

## New extension methods (same WebSocket call/result format as v1)
- pointer_target {tabId?, ref? | selector? | x?,y?} -> {x, y, rect?, innerWidth, innerHeight, devicePixelRatio, windowId, tabId}
    Activates the tab + focuses its window; scrolls the element into view; x,y = client (CSS px) coords of the element centre, or the given x,y.
- pointer_watch {tabId?} -> {}        Installs (once) capture-phase listeners for mousemove/pointermove/mousedown in the page and clears the "last event".
- pointer_last {tabId?, ref?|selector?} -> {seen:bool, clientX?, clientY?, isTrusted?, onTarget?:bool}
    onTarget (only when ref/selector given) = document.elementFromPoint(clientX, clientY) is the target or inside it.
- key_watch {tabId?} -> {}           Installs (once) a capture-phase keydown listener counting isTrusted, non-modifier keydowns; resets the count.
- key_count {tabId?} -> {trusted}    The count; null if this document was never watched (the page changed).
- focus_state {tabId?} -> {appFocused:bool, windowFocused:bool, docHasFocus:bool, activeIsEditable:bool, activeRef?}
    appFocused comes from browser.windows.onFocusChanged tracking (WINDOW_ID_NONE = Firefox lost OS focus to another app).
- real_input_allowed {} -> {allowed:bool}    Popup toggle "Allow real mouse & keyboard" (storage key realInput, default true).

## New MCP tools (server)
All refuse with a clear error if real_input_allowed is false or the helper isn't available (include the setup command).
- firefox_real_click {tabId?, ref?|selector?|x?,y?, button?="left", double?=false}
- firefox_real_hover {tabId?, ref?|selector?|x?,y?}
- firefox_real_drag  {tabId?, from:{ref?|selector?|x?,y?}, to:{ref?|selector?|x?,y?}}
- firefox_real_scroll {tabId?, ref?|selector?|x?,y?, notches?=3}     (negative = up)
- firefox_real_type  {tabId?, ref?|selector?, text, clear?=false, submit?=false}
- firefox_real_key   {tabId?, combo}       e.g. "ctrl+l", "ctrl+t", "Escape", "alt+Left" (works on browser UI too)

## Mapping + safety (server/realinput.js)
Wayland doesn't tell clients where windows are, so the server CALIBRATES a linear map device->client per window:
  clientX = ax*devX + bx, clientY = ay*devY + by.
1. pointer_watch, then scan a grid of device points (centre first, ~9x7) with `move` + ~40ms wait + pointer_last until one is seen (d1->c1).
   If nothing is seen, one second pass with ~120ms waits.
2. Move to d1 + delta (toward the viewport centre) -> c2; halve delta and retry if not seen. Solve a,b per axis; require a>0.
3. Cache per windowId+innerWidth+innerHeight+devicePixelRatio. Every move is VERIFIED: after the final move, pointer_last (polled every 20ms for up to 300ms) must be seen,
   isTrusted, within 3 px of the expected client point (and onTarget when a ref/selector was given). On failure: recalibrate once (with the slow waits) and retry;
   still failing -> error "Firefox isn't visible under the cursor. Bring the Firefox window to the front (not covered or minimised) and retry."
   NEVER press a button unless verification passed for that exact move.
4. Moves are animated (~8 steps over ~150ms) so the user can watch the cursor glide.
5. Keyboard safety. `type` is sent one character per helper request; before EVERY keystroke:
   - always require focus_state.appFocused (Firefox has OS keyboard focus) — otherwise error and type nothing more;
   - real_type WITH ref/selector: real_click the element first, then also require docHasFocus && activeIsEditable, and after
     the keystroke poll key_count every 15ms (max 600ms) until it has increased. No increase -> stop, never retry:
     "A keystroke didn't reach the page, so I stopped after typing N of M characters." The same applies to clear (ctrl+a, Delete)
     and submit (Enter; if the Enter navigated away, that counts as delivered);
   - real_type WITHOUT ref/selector types wherever focus is inside Firefox (e.g. the address bar after real_key "ctrl+l");
     no acknowledgement is possible there.
6. User-activity guard (real input never fights the user). Idle time = ms since the last input from any device, ours included:
   GNOME Mutter's org.gnome.Mutter.IdleMonitor GetIdletime (env FIREFOX_CLAUDE_IDLE_CMD = JSON array command printing a number
   or gdbus's "(uint64 N,)" replaces it). lastInjectAt = when the helper acknowledged our last move/button/wheel/key/type.
   Input is the user's if idle + 30ms < now - lastInjectAt.
   - Start of every real tool: if idle < 1s and it's the user's, wait up to 3s, else error "You're using the mouse or keyboard
     right now, so I didn't touch them. Real input only runs when you're hands-off."
   - Before every button press/release, wheel and keystroke (and after a failed verification): wait until 50ms after
     lastInjectAt; input since then (and since the tool started) -> release held buttons, error "You moved the mouse or typed, so I stopped."
   - No idle monitor (non-GNOME): logged once, guard skipped.
