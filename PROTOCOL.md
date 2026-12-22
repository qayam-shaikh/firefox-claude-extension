# firefox-claude protocol (v1)

Claude Code <-stdio MCP-> server/ (Node) <-WebSocket-> extension/ (Firefox WebExtension, MV2)

## Transport

- The server listens on `ws://127.0.0.1:47823`. Env `FIREFOX_CLAUDE_PORT` overrides it.
- The extension uses the port saved by the popup, else `CONFIG.port` (47823). Both sides must match.
- The server rejects any upgrade whose `Origin` does not start with `moz-extension://` (blocks web pages).
- The extension connects from its persistent background page and retries every 2 s. It does not connect while "Stop Claude now" is in effect.
- One extension connection at a time: a new one replaces the old one, and pending calls fail with `Extension connection replaced`.
- If the port is taken (another Claude session), MCP still starts. Calls fail with `Firefox bridge is in use by another Claude session (port 47823).` The server retries every 5 s.
- The server exits when its stdin closes.

## Messages (JSON text frames)

| Direction | Message |
|---|---|
| extension -> server, on connect | `{"type":"hello","version":1,"browser":"firefox <ver>"}` |
| server -> extension | `{"id":"<uuid>","type":"call","method":"<name>","params":{...}}` |
| extension -> server | `{"id":"<uuid>","type":"result","ok":true,"data":<any>}` |
| extension -> server | `{"id":"<uuid>","type":"result","ok":false,"error":"<message>"}` |
| extension -> server, unprompted | `{"type":"event","event":"dialog","data":{...}}` |
| server -> extension, every 20 s | `{"type":"ping"}` |
| extension -> server | `{"type":"pong"}` |

- Events have no `id` and get no reply.
- A `dialog` event reports a page pop-up (alert, confirm, prompt) that was answered automatically: `{tabId, type, message, answer}`. `answer` is `"dismissed"` (alert), `true`/`false` (confirm), text or `null` (prompt). The message is replaced by a placeholder if the user hasn't allowed that site.
- The result of the tool that is running, or else the next one, lists them once as `popups`, with a `popupsNote` if a question was answered "no". In an object result these are extra fields; after a list or an image they are an extra text block. After tools that act on a page the server waits 50 ms for such events.
- A call times out after 30 s (`Timed out after 30s waiting for Firefox (<method>)`). Other server errors: `Firefox extension not connected. ...`, `Extension disconnected`.

## MCP layer

- Tool `firefox_<name>` usually calls method `<name>` with the same arguments. The result is JSON text. A failure is an MCP error result with the message.
- Exceptions: `screenshot` (also uses `capture_info`, returns an image and text), `upload_file` (the server reads the files), `click`, `type`, `press_key`, `scroll`, `hover`, `drag` (see "Trusted input"), `resize_window` (adds a `note`), `gif_*` and `real_*` (run in the server).

## Checks before every method

Hooks run in this order, then the method:

1. **Tab group** (`features/tabgroup.js`)
2. **Permissions** (`features/permissions.js`)
3. **Dialogs** (`features/dialogs.js`)

If the permission script fails to load, or stops half-way, the extension refuses every call: `The extension's permission check isn't loaded, so nothing is allowed. ...`

### 1. Tab group

Does nothing unless `onlyClaudeGroup` is on. Then:

- A call with no `tabId`, `tabIds` or `windowId` gets the default shared tab put into `params.tabId`. Not for `list_tabs`, `new_tab`, `real_input_allowed`, `group_tabs`, `close_tab`, `activate_tab`.
- Every named tab or window must be in a group titled `Claude`. `focus_state` also requires the front tab to be.
- Errors: `This tab isn't shared with Claude. ...`, `No tab is shared with Claude right now. ...`, `Only the Claude tab group is shared, but this Firefox has no tab group support. ...`

### 2. Permissions

Applies to every method unless listed as ungated. A site is the URL's host plus any non-default port. `www.example.com` and `example.com` are the same site. Other subdomains are different sites.

- Ungated: `list_tabs`, `close_tab`, `activate_tab`, `real_input_allowed`, `gif_target`, `site_permissions`.
- `go_back`, `go_forward`, `reload`, `resize_window` ask on websites, and also work on blank and internal pages.
- `gif_locate`, `gif_frame` are checked but never open the question: `<host> isn't allowed yet. ...`
- `navigate` and `new_tab` are checked against the destination. Only http(s) and blank pages are accepted.
- `focus_state` checks both the named tab and the front tab, and refuses internal pages even when asking is off.
- `group_tabs` checks each named tab's site.
- While asking is on, the tab's exact host (with any `www.`) is pinned into `params.claudeHost`, and `content.js` refuses if the tab has moved: `The tab moved to another site before this could run. Try again.`
- The call waits up to 22 s for the user. The window stays open. While it is open other calls are refused.
- After the method, results that carry page content are thrown away if the tab moved to a site that is not allowed. For `navigate`, `go_back`, `go_forward`, `reload` the reply is instead `{url: "<origin>/" or "", title: "", note}`.
- Grants: "once" lasts for that tab until it leaves the site, at most 1 hour. "Don't allow" lasts 10 minutes. Neither survives an extension restart. "Always" is stored. A redirect to another site counts as leaving. If the tab has left the site before the user answers, "once" grants nothing.
- Only `approve.html` and `popup.html` can change permissions or settings. No method can.

Errors:

- `The user pressed "Stop Claude now" in the extension popup. ...`
- `Waiting for the user to allow <host> in the Firefox window that just opened. ...`
- `Waiting for the user to answer the permission question for <host> in Firefox. ...`
- `The user didn't allow <host>. Don't retry for 10 minutes; ...`
- `The permission question was cancelled. Try again.` / `Could not open the permission question: ...`
- `Claude can't use <what>. Only normal web pages (http or https) can be used; ...`
- `Not a full web address: <url>. Include http:// or https://.`
- `This is a blank page, so there is nothing to read or use. ...`
- `The keyboard can't be used while a Firefox settings, add-ons or other internal page is open. ...`
- `The tab moved to <host> while this was running, so the result was thrown away. Try again.`

### 3. Dialogs

Methods that act on a page (click, type, navigate and similar) mark the tab as in use for 5 s. A navigation keeps it in use until the page has loaded, `wait_for` for as long as it may wait. Methods that only look do not count (`SKIP` in `dialogs.js`).

While a tab is in use, its top-level page requests are held for a few milliseconds (1 s at most) until the new page is marked, so a pop-up shown during loading is answered too.

While a tab is in use: `alert` is dismissed, `confirm` returns false, `prompt` returns null, unless `dialog_answer` set an answer. Otherwise the normal browser dialog shows. It also shows after 20 automatic answers within 2 s, so a page that asks until it hears "yes" cannot loop forever. `beforeunload` is not touched.

## Common method behaviour

`tabId` is optional unless noted. Default: the active tab of the last-focused window (with `onlyClaudeGroup`, a shared tab).

`ref` comes from `snapshot` (`data-claude-ref="eN"`). `selector` is a CSS selector. Only the top document is searched, not frames. Both are looked up in the document first, then inside shadow roots, open and closed, in page order; a selector cannot reach from outside a shadow root into it (`my-card button`).

Errors any method can return:

- `Unknown method '<name>'`
- `No tab with id <n> exists. Use list_tabs to see open tabs.`
- `No active tab found. Open a tab first.`

Methods that run code in the page can also return:

- `Cannot control this page (<url>). ...`
- `Could not inject into the page: ...`
- `The page did not respond ...`. If nothing in the page got the command (it was just replaced), it is first injected and sent again up to three times; `get_text` and `snapshot` also when the page went away while working on it
- `No element matches ref <ref> — take a new snapshot`
- `No element matches selector <selector>` / `Invalid CSS selector: <selector>`

For `click`, `type`, `press_key`: if the page unloads before replying, the result is `{navigated: true}`.

In a tab that isn't in front, or while another program is in use, Firefox moves the focus without telling the page. The extension then sends `blur`, `focusout`, `focus` and `focusin` itself, also after trusted input; `change` follows for an edited field.

## Methods: tabs and navigation

| Method and params | Result | Own errors |
|---|---|---|
| `list_tabs {}` | `[{tabId, windowId, url, title, active, inClaudeGroup, group}]`. With `onlyClaudeGroup` and hidden tabs, the last item is `{hiddenTabs, note}` | |
| `new_tab {url?}` | `{tabId}`. The tab joins the Claude group if enabled | `Could not put the new tab into the Claude tab group: ...` |
| `close_tab {tabId}` | `{}` | `close_tab needs a tabId.` |
| `activate_tab {tabId}` | `{}`. Also focuses the window | `activate_tab needs a tabId.` |
| `navigate {tabId?, url}` | `{url, title}` after load (waits up to 30 s) | `navigate needs a url.` |
| `go_back {tabId?}`, `go_forward {tabId?}` | `{url, title, note?}`. `note` when the page did not change: `The page did not change: there is most likely nothing to go back (or forward) to in this tab's history.` | |
| `reload {tabId?}` | `{url, title}` | |
| `group_tabs {tabIds?, action: "add"\|"remove"}` | `{changed: [tabId], skipped: [{tabId, reason}]}`. Default tabs: all opened by `new_tab` since the extension started | `group_tabs needs action "add" or "remove".`, `Tab <n> can't be changed: only tabs you opened ...`, `The Claude tab group is turned off. ...`, `This Firefox has no tab group support, ...` |

## Methods: reading and page actions

| Method and params | Result | Own errors |
|---|---|---|
| `get_text {tabId?, maxChars?=50000}` | `{url, title, text, truncated?, total?, note?}`. `document.body.innerText`; on pages with shadow roots, composed with their content and slotted text where it is shown. `truncated` and `total` (characters) when `maxChars` cut it. `note` also names up to three addresses of visible frames (at least 200x100) whose text is not included | |
| `snapshot {tabId?, maxItems?=300}` | `{url, title, elements: [{ref, role, tag, name, value?, href?}], truncated?, total?, note?}`. Visible interactive elements, also inside shadow roots (a component's shadow content before its own children). Frames of at least 30x16 are listed with role `iframe`, `name` from `title` or `aria-label` and `href` their address. Password values are left out. `truncated`, `total` and `note` when there are more than `maxItems` | |
| `eval_js {tabId?, code}` | `{result}` (page context, JSON; promises awaited) | `eval_js needs a code string.`, `This site's Content Security Policy doesn't allow ...`, `Page code failed: ...` |
| `wait_for {tabId?, selector? \| text?, timeoutMs?=10000}` | `{found}`. `text` is looked for in the text `get_text` gives. Keeps waiting while the page changes. A wait near or over 30 s hits the call timeout | `wait_for needs a selector or text.` |
| `click {tabId?, ref? \| selector? \| x, y, button?="left"\|"right"\|"middle", count?=1 (1 to 3), modifiers?=[] (ctrl, shift, alt, meta)}` | `{note?}`. Synthetic pointer and mouse events in Firefox's order, plus focus, caret and word (2) or paragraph (3) selection. The pointer comes from where it last was (see "The pointer without trusted input"). Right sends `contextmenu`; right and middle send `auxclick`. If something else covers the element named by `ref`/`selector`, the click still goes to the element and `note` names what covers it (not for parts of the element or of its label). A left click with ctrl, meta or shift on a link does not follow it. See "Notes without trusted input" | `click needs a ref, selector, or x and y.`, `No element at coordinates x,y`, `button must be left, right or middle.`, `count must be 1, 2 or 3.`, `modifiers may only contain ctrl, shift, alt and meta.` |
| `type {tabId?, ref? \| selector?, text, clear?=false, submit?=false}` | `{note?}`. Sets the value of an input or textarea and fires `input`/`change`; in an editable area inserts the text. With `ref`/`selector` it goes at the end, without at the caret, replacing what is selected; `clear` replaces everything. `submit` presses Enter: in a one-line field as `press_key` does; in a textarea or editable area it sends the Enter key events and, unless the page cancels them or has already submitted, calls `form.requestSubmit()` once. No line break is added. Code editors (Monaco, CodeMirror, Ace, a textarea that only takes the keyboard) get the text as a `paste`, so no brackets or indentation are added: `clear` presses ctrl+a first, a `ref`/`selector` without it presses ctrl+End (terminals get the paste only). A contenteditable date segment (`role=spinbutton`) gets one key press per character, after Delete with `clear`. `note`: `The element could not take the focus, so Enter was not pressed.`, `Enter was sent, but there is no form to send. If the page did not react, click its send button.` or `Enter was sent, but the form was not sent. If the page did not react, look for an empty required field or click its send button.` | `type needs a text string.`, `No element to type into. ...`, `That element is not a text field.`, `The editor could not take the focus. ...`, `The element could not take the focus. ...` (date segment) |
| `press_key {tabId?, key, repeat?=1 (1 to 100)}` | `{note?}`. `key` is one character or a key name, with optional `ctrl+`, `shift+`, `alt+`, `meta+`. Sends key events to the focused element and, unless the page cancels them, does the key's usual job (see "Keys without trusted input") | `press_key needs a key.`, `repeat must be a whole number from 1 to 100.`, `Unknown modifier "<x>". Use ctrl, shift, alt or meta.`, `Unknown key "<x>". Use a single character or a name like Enter, Escape, Tab, ArrowDown, F5.` |
| `scroll {tabId?, ref? \| selector?, dy?=600, dx?=0}` (CSS px; positive is down and right; `dy` is 0 if only `dx` is given) | With `ref`/`selector` and no `dy`/`dx`: scrolls the element into view, `{}`. Else sends a `wheel` event and, unless the page cancels it, scrolls: with `ref`/`selector` that element or the nearest ancestor that can move that way, else the page; without, the page, or if it can't move, the scrollable area in the middle of the screen. `{scrolled: {x, y}, note?}` is the distance really moved. `note`: `Nothing moved: there is nothing to scroll further in that direction here.` or `Nothing moved: the page used the wheel itself, so a map or viewer may have zoomed or moved. Take a screenshot to see.` | |
| `select_option {tabId?, ref? \| selector?, value}` | `{}`. `value` matches option value or text | `select_option needs a ref or selector pointing at a <select>.`, `No option with value or label '...'` |
| `hover {tabId?, ref? \| selector? \| x, y}` | `{note?}`. Synthetic events; the pointer comes from where it last was. `note`, when a style rule would show something on `:hover` that is still hidden: `The page shows <element> on hover with CSS only (:hover), which synthetic events can't trigger. ...` (style sheets the page takes from another origin may not be readable) | `hover needs a ref, selector, or x and y.` |
| `drag {tabId?, from: {ref?\|selector?\|x,y}, to: {...}}` | `{note?}`. Synthetic pointer and mouse events: about 6 px, then 8 steps, each to the element under that point, or to the one that captured the pointer. For draggable sources, HTML5 drag events, unless the page cancels `dragstart`. Does not select text. The pointer rests before letting go: timers of about 20 and 100 ms (HTML5 drag: 20 ms after `dragstart`, 200 ms at the end point, then two more `dragover`s), about a second each in a background tab. `note`: `The page didn't accept the drop under the end point, so nothing was dropped.` or `A synthetic drag does not move a slider; set it with firefox_form_input.` | `drag needs both from and to.` |

### The pointer without trusted input

`click`, `hover` and `drag` share one pointer place per page. Moving it sends Firefox's events in Firefox's order: `pointerout`, `pointerleave`, `pointerover`, `pointerenter`, `pointermove`, then the same for the mouse; `enter` and `leave` go to every element entered or left, parents included. If the element under the pointer has left the page, the move starts from the nearest of its parents that is still there.

### Keys without trusted input

`features/keys.content.js` sends keydown, keypress (Enter and typed characters) and keyup, and performs the default action itself. A link followed with Enter is left to Firefox.

| Key | Usual job done |
|---|---|
| A character, space | Typed into a text field or editable area. Space also presses a button, checkbox or radio, else scrolls |
| Enter | New line in a textarea or editable area, presses a button, follows a link, sends a form from a one-line field |
| Tab, shift+Tab | Moves the focus |
| Backspace, Delete | Deletes; with ctrl, a word |
| Arrows, Home, End, PageUp, PageDown | Moves the caret; changes a `<select>`, radio, slider or number field (arrows only for number); else scrolls |
| Escape | Closes a popover or modal dialog, clears a search field |
| ctrl+a, meta+a | Selects all |
| ctrl+z, ctrl+shift+z | Undo, redo in a text field or editable area |

### Notes without trusted input

`click`:

- `The element is disabled, so the click did nothing.`
- `A synthetic middle click does not open a new tab or window. Use firefox_new_tab with <url>` (also `modified click`)
- `The page received the right click, but Firefox's own context menu does not open in this mode.`
- `This link opens in a new tab. Check firefox_list_tabs; if Firefox blocked it, use firefox_new_tab with <url>`
- `The click landed on a frame; this mode can't reach the elements inside it.`
- `A synthetic click can't open the dropdown; use firefox_select_option.`
- `A synthetic click can't open the native picker.`
- `A synthetic click does not move a slider; set it with firefox_form_input.`

`press_key`:

- `The page received <combo>, but the browser's own action for it does not run in this mode.` For shortcuts with a substitute it ends `...in this mode: <what to use>.` (ctrl+t, ctrl+w, reload, back and forward, tab switching, ctrl+l, copy and paste keys)
- `The focus is inside a frame, which this mode can't send keys into. Nothing was pressed.`
- `The field is read-only or disabled, so nothing was deleted.` / `... so nothing was typed.`
- `This field type has no caret access, so one character was deleted instead of a word.`
- `This field type gives no access to the caret, so it was not moved.`
- `Firefox did not insert the text. Use firefox_type instead.`
- `A synthetic key press can't open the dropdown; use firefox_select_option.` / `... can't search a dropdown; use firefox_select_option.`
- `A synthetic key press can't open the native picker.`
- `A synthetic key press can't edit a date or time field; use firefox_type.`
- `A synthetic key press does not open a new tab or window; use firefox_new_tab with <url>`

## Methods: forms and upload

| Method and params | Result | Own errors |
|---|---|---|
| `form_input {tabId?, ref? \| selector?, value}` | New state, by control: `{type, checked, changed}`, `{type:"radio", checked, value, changed}`, `{type, value, selected, changed}` (select), `{type, value, note?}` (text-like; password as `"(hidden)"` with `length`). Rich text is inserted as `type` with `clear` does it. Code editors and date segments are replaced the same way as by `type`: `{type:"code editor", value, note}` (the value sent; the editor's own text can't be read back) and `{type:"spinbutton", value}` | `A value is required.`, `Pass a ref ... or a selector.`, `That control is disabled ...`, `... read-only ...`, `This is a file input. ...`, `That element is not a form control with a value. ...`, `The page reverted the change. ...`, format, range and option errors |
| `form_fill {tabId?, fields: [{ref?\|selector?, value}], submit?}` | `{filled: [{field, ...state}], submitted?}` | `Field i of n (...) failed: ... Filled before it: ...`, `Not submitted, the form has invalid fields. ...`, `... not inside a <form> ...` |
| `upload_file {tabId?, ref? \| selector?, files: [{name, type, data}]}` (`data` is base64) | `{files: [{name, size, type}], mode: "input"\|"drop", note?}` | `upload_file needs a ref or selector: ...`, `That element contains <n> file inputs. ...`, `That file input is disabled. ...`, `... accepts only one file ...`, `The page does not accept ...` |

The server checks files first: absolute paths, regular files, at most 10 and 25 MB in total. It resolves symlinks and refuses any path part starting with `.`, any `AppData` folder, `Library` in a macOS home folder, and `/etc`, `/proc`, `/sys`, `/dev`, `/root`, `/var`.

## Methods: screenshots, window, recording

| Method and params | Result | Own errors |
|---|---|---|
| `capture_info {tabId?, ref? \| selector?}` | `{scrollX, scrollY, innerWidth, innerHeight, docWidth, docHeight, docLeft, element?: {x, y, width, height}}`. May scroll the element into view | `That element has no visible size ...` |
| `screenshot {tabId?, scale?=1, rect?, format?="png", quality?}` | `{dataUrl}`. Uses `tabs.captureTab`, so the tab is not switched to. `rect` is in page CSS px; scale 1 is 1 image px per CSS px | `This tab is unloaded. ...`, `Could not take a screenshot of this tab: ...` |
| `resize_window {tabId?, width?, height?, state?}` | `{width, height, state, innerWidth, innerHeight}` (actual values) | `resize_window needs width, height or state.`, `Firefox refused to change the window: ...` |
| `gif_target {tabId?}` | `{tabId}` | |
| `gif_locate {tabId, ref?, selector?, onlyIfOutside?}` | `{x, y}` or `{}` | |
| `gif_frame {tabId, maxWidth}` | `{dataUrl, viewportWidth}` (PNG) | |

The `firefox_screenshot` tool takes `{tabId?, fullPage?, region?, ref?, selector?, scale? (0.1 to 4), saveTo?}`, one area mode at most. `saveTo` also writes the image to a new file (absolute path ending in `.png`; `.jpg` if it had to be sent as JPEG). It keeps the longest side within 7900 px and the data within 4 MB of base64, by switching to JPEG or lowering the scale.

GIF tools (server only): `gif_start {tabId?, maxWidth?=800 (100 to 1600)}`, `gif_stop {path?, save?=true}` -> `{path, frames, seconds, bytes, note?}` or `{discarded, frames}`, `gif_status {}`. One recording; it stops capturing at 300 frames, 10 minutes or 64 MB. Default file `~/Pictures/firefox-claude/<YYYY-MM-DD_HH-MM-SS>.gif`; a given path must be absolute, end in `.gif` and not exist.

## Methods: logs, network, pop-ups, permissions

| Method and params | Result | Own errors |
|---|---|---|
| `console_logs {tabId?, level?, pattern?, limit?=100, clear?}` | `{url, entries: [{level, text, time, source?, frame?}], note?}`. All frames; 500 entries per frame, 2000 characters each. `level`: error, warn, info, log, debug | `level must be one of ...`, `Cannot read logs from this page ...` |
| `network_requests {tabId?, urlPattern?, type?, failedOnly?, limit?=100, clear?}` | `{url, total, requests: [{url, method, type, status, statusText?, ms, size?, fromCache, error?, time}], note?}`. 500 per tab; no headers or bodies. Lists only requests made by pages on the host the tab shows now. A new page starts a fresh list; a download, a 204 or `pushState` keeps it | `Network requests are not recorded in private windows. ...` |
| `dialogs {tabId?}` | `{url, dialogs: [{type, message, answer, time, frame?}]}`. Last 100 per tab; text from a site the user hasn't allowed is hidden | |
| `dialog_answer {tabId?, accept, text?}` | `{armed: true, expiresInSeconds: 30}`. Next dialog of the top page only | `dialog_answer needs accept: true or false.`, `Cannot set a dialog answer on this page. ...` |
| `site_permissions {}` | `{askingBeforeNewSites, tabId, site, status}`. `status`: `always_allowed`, `allowed_once`, `refused_by_user`, `not_allowed_yet`, `not_a_website` | |

## Methods: support for trusted and real input

| Method and params | Result | Own errors |
|---|---|---|
| `bidi_mark {action, tabId?, ref?, selector?, x?, y?, from?, to?, caret?: "end"\|"all"}` | `{tabId, docId, marker, width, height, hidden, kind, point?, from?, to?}`. Puts `data-claude-bidi=<marker>` on the page. Points: `{x, y, blocked?, draggable?, picker?}` | `drag needs both from and to.` |
| `pointer_target {tabId?, ref? \| selector? \| x, y, noScroll?}` | `{x, y, rect?, innerWidth, innerHeight, devicePixelRatio, windowId, tabId}`. Activates and focuses; no target means the viewport centre | `The target element has no visible size.`, `... outside the visible area.`, `Coordinates x,y are outside the WxH viewport.` |
| `pointer_watch {tabId?}` | `{}`. Starts listening for pointer events and clears the last one | |
| `pointer_last {tabId?, ref?, selector?}` | `{seen, clientX?, clientY?, isTrusted?, onTarget?}` | |
| `key_watch {tabId?}` | `{}`. Counts trusted non-modifier keydowns from zero | |
| `key_count {tabId?}` | `{trusted}`; `null` if this document was never watched | |
| `focus_state {tabId?}` | `{appFocused, windowFocused, docHasFocus, activeIsEditable, activeRef?}`. Unscriptable pages report no document focus | |
| `real_input_allowed {}` | `{allowed}`: the popup switch, default true | |

## Trusted input (WebDriver BiDi)

`click`, `type`, `press_key`, `scroll`, `hover`, `drag` tools take `mode`:

- `auto` (default): trusted if possible, else synthetic.
- `trusted`: trusted or an error.
- `dom`: synthetic.

The result has `mode`. A `dom` result also has the method's own fields; its `note` includes why `auto` fell back, when there is a reason to give. A `trusted` result is only `{mode}` (no `scrolled`, no notes). `scroll` with a `ref`/`selector` and no `dy`/`dx` always uses `dom`.

Right and middle clicks are never trusted: `auto` uses `dom`, and if connected says why in `note`; `trusted` fails with `A trusted right click would open Firefox's own menu on screen. Use mode "dom" or "auto".` or `A trusted middle click would paste the user's selected text into the page. Use mode "dom" or "auto".`

- Server connects to `ws://127.0.0.1:47829/session` (env `FIREFOX_CLAUDE_BIDI_PORT`). Firefox listens there only if started with `--remote-debugging-port` (`scripts/enable-trusted-input.sh [port]`).
- One session, opened on the first trusted action with dialog handling set to `ignore`, ended when the server exits. A failed connection is not retried for 10 s. Commands time out after 15 s.
- Every action starts with `bidi_mark`, so all the checks above apply. The server then finds the browsing context holding the marker and sends `input.performActions`.
- A failure after input started is reported and never repeated.
- Fallbacks in `auto`: right and middle clicks, shift+click on a link, covered or off-screen target, native pickers, non-text fields, newlines for a single-line field, hidden tab scrolling, HTML5 drag, copy, cut and paste shortcuts, unknown key or modifier names, control characters.
- Newlines are typed as Shift+Enter. `submit` presses Enter.
- A trusted drag takes time: 8 moves of 30 ms each, then 100 ms at rest before the release, so that a map does not take it for a fling.

---

# Real input: real OS mouse and keyboard

Claude Code <-MCP-> server/index.js --(JSON lines over stdin/stdout)--> server/uinput_helper.py --> /dev/uinput --> GNOME (Wayland). The extension (above) verifies where the cursor landed.

## Access

`/dev/uinput` is root-only by default. `scripts/setup-real-input.sh` (run with pkexec) installs `/etc/udev/rules.d/70-firefox-claude-uinput.rules`:

    KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"

then reloads udev and re-triggers `/dev/uinput`. `scripts/remove-real-input.sh` (pkexec) deletes the rule and takes the access away at once.

## uinput_helper.py (Python 3, stdlib only, run as `python3 -I`)

Creates two virtual devices:

- `firefox-claude pointer`: absolute `ABS_X`/`ABS_Y` 0..32767, left/right/middle buttons, wheel.
- `firefox-claude keyboard`: `KEY_ESC`..`KEY_MICMUTE`.

After creating them it waits 1 s and prints `{"ready":true}`. Without access it prints `{"ready":false,"error":"No access to /dev/uinput. Run: pkexec <abs path>/scripts/setup-real-input.sh"}` and exits 1. It releases held keys and buttons and exits on stdin EOF. `FIREFOX_CLAUDE_HELPER_CMD` (JSON array) replaces the command.

One request per line, one reply per line: `{"id":..,"ok":true}` or `{"id":..,"ok":false,"error":"..."}`.

| Request | Notes |
|---|---|
| `{"cmd":"move","x","y"}` | Device units 0..32767 |
| `{"cmd":"button","button":"left\|right\|middle","action":"down\|up\|click","count":1\|2}` | Click holds 20 ms; double click 60 ms apart |
| `{"cmd":"wheel","dy","dx"}` | Notches; positive `dy` scrolls down |
| `{"cmd":"key","combo":"ctrl+shift+t"}` | Modifiers: ctrl/control, shift, alt, super/meta/win. Keys: letters, digits, F1-F12, Enter, Escape, Tab, Backspace, Delete, Space, Home, End, PageUp, PageDown, arrows, Insert, punctuation |
| `{"cmd":"type","text":"..."}` | US layout; the whole text is checked first. Keys held 20 ms with 20 ms between (GNOME drops faster typing) |
| `{"cmd":"ping"}` | |

`--dry-run` does not open `/dev/uinput`; it logs events to stderr.

## Tools

All refuse if `real_input_allowed` is false or the helper is unavailable.

- `firefox_real_click {tabId?, ref?|selector?|x,y, button?="left", double?=false}`
- `firefox_real_hover {tabId?, ref?|selector?|x,y}`
- `firefox_real_drag {tabId?, from:{ref?|selector?|x,y}, to:{...}}`
- `firefox_real_scroll {tabId?, ref?|selector?|x,y, notches?=3}` (-50 to 50, negative is up)
- `firefox_real_type {tabId?, ref?|selector?, text, clear?=false, submit?=false}` -> `{typed}`
- `firefox_real_key {tabId?, combo}`

## Mapping and safety (server/realinput.js)

Wayland does not tell clients where windows are, so the server calibrates `client = a * device + b` per axis.

1. `pointer_watch`, then probe a 9x7 grid of device points (centre first, about 40 ms each) until the page sees one. A second pass waits 120 ms.
2. Probe a second point toward the viewport centre (halving the step if unseen), then a far one to reduce error.
3. The map is cached per window, viewport size and devicePixelRatio. Every move is verified: the page must report a trusted event within 3 px (and on the target if `ref`/`selector` was given). One recalibration, then `Firefox isn't visible under the cursor. ...`. A covered target gives `Another element is covering the target ...`. No button is pressed without verification.
4. Moves are animated so the user can watch.
5. Typing sends one character per request. Before each: `appFocused` is required. With `ref`/`selector` the element is clicked first, focus must be an editable field, and each keystroke must show up in `key_count` within 600 ms, else it stops without retrying. Without them it types wherever focus is in Firefox, with no confirmation.
6. User-activity guard: idle time comes from GNOME Mutter's IdleMonitor (`FIREFOX_CLAUDE_IDLE_CMD`, a JSON array, replaces the command). A tool waits up to 3 s for the user to be idle for 1 s, else errors. Before each press, wheel and keystroke, input newer than the server's own stops it: `You moved the mouse or typed, so I stopped.` A busy desktop can note the server's own event up to 250 ms late, so within that time it looks again after 100 ms and stops only if there was more input. Without an idle monitor the guard is off.
