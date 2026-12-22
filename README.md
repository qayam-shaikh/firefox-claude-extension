# firefox-claude

This lets Claude Code use your Firefox. It has two parts:

- an **extension** (a small add-on) inside Firefox
- a **server** (a small program) that Claude Code starts by itself

## What Claude can do now

All names start with `firefox_`.

| Purpose | Tool | What it does |
|---|---|---|
| Tabs | `firefox_list_tabs` | Lists open tabs |
| | `firefox_new_tab` | Opens a tab |
| | `firefox_close_tab` | Closes a tab |
| | `firefox_activate_tab` | Switches to a tab |
| | `firefox_group_tabs` | Moves tabs Claude opened into or out of the "Claude" group |
| Moving around | `firefox_navigate` | Goes to a web address |
| | `firefox_go_back` | Back |
| | `firefox_go_forward` | Forward |
| | `firefox_reload` | Reloads |
| Reading | `firefox_get_text` | Reads the page text |
| | `firefox_snapshot` | Lists buttons, links and boxes, each with a short code |
| | `firefox_screenshot` | Takes a picture: visible part, whole page, one area or one item. Can save it as a file |
| | `firefox_wait_for` | Waits for something to appear |
| Clicking and typing | `firefox_click` | Clicks, double-clicks or right-clicks |
| | `firefox_type` | Types into a box, or over what is selected |
| | `firefox_press_key` | Presses a key or a combination, like Enter or `ctrl+a` |
| | `firefox_scroll` | Scrolls the page or a box, up, down or sideways |
| | `firefox_hover` | Points at something, to open a menu |
| | `firefox_drag` | Drags something |
| Forms and files | `firefox_form_input` | Sets one box, tick or list |
| | `firefox_form_fill` | Fills several at once, and can send the form |
| | `firefox_select_option` | Picks from a drop-down list |
| | `firefox_upload_file` | Gives files from your computer to a website |
| Finding problems | `firefox_console_logs` | Reads the page's error messages |
| | `firefox_network_requests` | Lists what the page loaded and what failed |
| | `firefox_eval_js` | Runs code (JavaScript) in the page |
| Pop-ups | `firefox_dialogs` | Lists pop-ups that were answered automatically |
| | `firefox_dialog_answer` | Sets the answer for the next pop-up |
| Recording | `firefox_gif_start` | Starts recording a tab as a GIF (moving picture) |
| | `firefox_gif_stop` | Stops and saves it, in `~/Pictures/firefox-claude/` |
| | `firefox_gif_status` | Says if it is recording |
| Window and permission | `firefox_resize_window` | Changes the window size |
| | `firefox_site_permissions` | Checks if you allowed this site. It cannot change anything |
| Real mouse and keyboard (extra) | `firefox_real_click` | Clicks with your real mouse |
| | `firefox_real_hover` | Moves your real mouse over something |
| | `firefox_real_drag` | Drags with your real mouse |
| | `firefox_real_scroll` | Turns your real mouse wheel |
| | `firefox_real_type` | Types on your real keyboard |
| | `firefox_real_key` | Presses a key combination, like `ctrl+t` |

## Setup

You need Firefox 142 or newer and Node 24 or newer.

1. Install the server parts:
   ```
   cd ~/Projects/firefox-claude/server && npm install
   ```
2. Tell Claude Code about it:
   ```
   claude mcp add --scope user firefox -- node /home/qayam-shaikh/Projects/firefox-claude/server/index.js
   ```
3. Add the extension. Pick one way.

   **Quick.** It is gone when Firefox restarts.
   1. Type `about:debugging` in the address bar.
   2. Click **This Firefox**.
   3. Click **Load Temporary Add-on**.
   4. Pick `extension/manifest.json`.

   **Permanent.** Free, but Mozilla has to sign it.
   1. Get a key and secret at https://addons.mozilla.org/developers/addon/api/key/
   2. Run:
      ```
      export AMO_JWT_ISSUER=your-key AMO_JWT_SECRET=your-secret
      ~/Projects/firefox-claude/scripts/sign.sh
      ```
   3. Type `about:addons` in the address bar.
   4. Click the gear, then **Install Add-on From File**.
   5. Pick the `.xpi` file in `web-ext-artifacts/`.
4. Restart Claude Code.
5. Click the extension's icon. It should say **Connected**.

### After an update

1. Run `npm install` in `server/` again.
2. Reload the extension:
   - Quick install: `about:debugging` → **This Firefox** → **Reload**.
   - Permanent install: raise `version` in `extension/manifest.json`, then sign and install again.
3. Restart Claude Code.
4. Reload web pages that were already open.

## Everyday use

### The "Allow Claude?" window

A small window opens the first time Claude wants to use a site. Click with the mouse or touchpad. The keyboard does not work there. The buttons wake up after a moment.

| Button | What happens |
|---|---|
| **Allow once** | This tab only, until it leaves the site. At most 1 hour. |
| **Always allow** | No more questions for this site. |
| **Don't allow** | Claude is refused for 10 minutes. |

- Closing the window means no.
- Answer within about 20 seconds, or Claude gets an error. The window stays open. Answer it, then ask Claude to try again.
- While it is open, Claude can do nothing else.
- `www.example.com` and `example.com` count as one site. `mail.example.com` is a different site.

### The Claude tab group

Tabs that Claude opens go into an orange group called **Claude**.

To share only some tabs:

1. Click the extension's icon.
2. Turn on **Only let Claude use its own tab group**.
3. Drag a tab into the group to share it. Drag it out to stop.

### Pop-ups

A page can show a pop-up with "OK" or "Cancel". If it happens while Claude is clicking, typing or moving around in that tab, it is answered for you. Messages are closed. Questions get **Cancel**, unless Claude first chose **OK** for the next one. Claude is told right away what it said and what was answered.

Reading a page or taking a picture does not change how pop-ups behave.

### The extension's icon

| Item | What it does | Starts |
|---|---|---|
| **Ask before new sites** | Shows the "Allow Claude?" window | On |
| **Allow real mouse & keyboard** | Lets the real mouse tools work (needs extra setup) | On |
| **Put Claude's tabs in a group** | Uses the Claude group | On |
| **Only let Claude use its own tab group** | Hides your other tabs from Claude | Off |
| **Always allowed sites** | Click **Remove** to take a site back | Empty |
| **Port** | The connection number. Leave it at 47823 | 47823 |
| **Stop Claude now** | Disconnects Claude | |

After **Stop Claude now**, Claude stays disconnected, even after a restart. To undo it, click **Let Claude connect again**.

## Extra 1: real mouse and keyboard

Claude normally acts inside the page. Some sites ignore that. This extra moves your **real** mouse and types on your **real** keyboard. It can also use things outside the page, like the address bar.

Works on Linux with GNOME (Wayland).

**Cost:**
- Any program running as you can then fake your mouse and keyboard.
- Your mouse moves, so wait with your hands off.
- The Firefox window must be visible, not covered or minimised.

**Turn on (once):**

1. Run:
   ```
   pkexec /home/qayam-shaikh/Projects/firefox-claude/scripts/setup-real-input.sh
   ```
2. Type your password in the window that appears.

**Turn off:**

1. Run:
   ```
   pkexec /home/qayam-shaikh/Projects/firefox-claude/scripts/remove-real-input.sh
   ```
2. Read the last lines. **Access is gone** means it worked. If they say **Access is NOT gone**, restart the computer.
3. Close Claude Code. A program that was already using the access keeps it until it closes.

**What protects you:**
- It clicks only after the page sees the mouse in the right place.
- If you move the mouse or type, it stops. This check needs GNOME.
- When typing into a box on a page, it checks that each letter arrived.
- When typing elsewhere, such as the address bar, it cannot check.
- The switch **Allow real mouse & keyboard** turns it off.

## Extra 2: trusted input

This makes Claude's normal clicks and typing look real to websites. Your mouse does not move. It also works in tabs you are not looking at. It is **off** unless you turn it on.

**Recommendation: leave it off for everyday browsing.**

**Cost, while it is on:**
- Any program on this computer can control Firefox, **with no password**. That includes your logged-in sites.
- Websites see `navigator.webdriver = true`. They may treat you as a bot (puzzles, blocked logins).
- The address bar is striped and shows a robot icon.
- Firefox **does not start** if port 47829 is already taken.
- If you quit Firefox during a download, the download is cancelled without asking.

**Turn on:**

1. Run `~/Projects/firefox-claude/scripts/enable-trusted-input.sh`
2. Quit Firefox completely.
3. Start it from the app menu or dock. Starting it from a terminal does not turn it on.
4. Type `about:config` and check that `remote.prefs.recommended` is `false`. If it is not, turn trusted input off.

**Turn off:**

1. Run `~/Projects/firefox-claude/scripts/disable-trusted-input.sh`
2. Quit Firefox completely and start it again.

**If port 47829 is taken,** pick another number, for example 47830. This also works if trusted input is already on.

1. Run `~/Projects/firefox-claude/scripts/enable-trusted-input.sh 47830`
2. Tell the server the same number:
   ```
   claude mcp remove --scope user firefox
   claude mcp add --scope user firefox --env FIREFOX_CLAUDE_BIDI_PORT=47830 -- node /home/qayam-shaikh/Projects/firefox-claude/server/index.js
   ```
3. Restart Firefox and Claude Code.

## Safety

- Claude can read and act on your pages, including sites where you are logged in.
- The permission window limits Claude's Firefox tools only. It does not limit other programs, or commands Claude runs on your computer.
- Claude can see the name and address of every tab, and can close any tab. To hide your tabs, use **Only let Claude use its own tab group**.
- Code Claude runs on an allowed site can contact other sites.
- `firefox_upload_file` sends your files to a website. Do not set Claude Code to approve it automatically.
- Web pages cannot connect to the server.

## Limits

**Pages**
- Claude can only go to normal web addresses (`http` and `https`).
- Firefox blocks extensions on its own pages (`about:`) and on addons.mozilla.org.
- Claude often cannot reach things inside a frame (a page placed inside a page).
- Some websites don't allow running extra code in their pages. `firefox_eval_js` doesn't work there. The other tools do.

**Clicking and typing (without the extras)**
- Some sites ignore Claude's clicks and typing. Try an extra.
- Firefox's own shortcuts (like `ctrl+t`) and right-click menu don't work. Claude has its own tools for most shortcuts.
- Copy and paste keys don't work. Claude reads and types the text instead.
- Drop-down lists and date, file or colour pickers don't open, and clicking a slider doesn't move it. Claude sets them another way.
- Ctrl+click and middle-click don't open a new tab. Claude opens the link in a new tab itself.
- Dragging doesn't select text.
- Some menus open only under a real mouse. Claude is told, and clicks the hidden item directly.
- A click also reaches things behind a banner. Claude is told when something is in the way.
- Claude can't click or type inside a frame.

**Trusted input**
- Some kinds of drag and drop still use the normal method.
- It cannot use Firefox shortcuts like `ctrl+t`. Copy, cut and paste keys are blocked, so your clipboard stays as it is.
- Only one Claude session can use it at a time.

**Real mouse and keyboard**
- It types only what a US keyboard can type.
- It will not type while a Firefox settings or add-ons page is in front.
- It can still use Firefox's own menus and shortcuts on a normal page.

**Pop-ups**
- For about 5 seconds after Claude acts in a tab, pop-ups there are answered for you. This happens even if you caused them.
- A pop-up from a frame (a page inside a page) may still appear while it loads, and wait for you.

**Permission and tab group**
- "Allow once" and "Don't allow" are forgotten when Firefox restarts.
- Any tab group named **Claude** is shared, even one you made yourself.
- A link opened from a shared tab may land in the group, so it is shared too.
- Dragging a tab out does not stop an action already running.

**Forms and files**
- Some custom drop-downs and date pickers need clicks instead.
- "Form sent" does not mean the website accepted it.
- Uploads: 10 files and 25 MB at most. No folders.
- Claude refuses to upload hidden files (names starting with a dot), Windows `AppData` and system folders. Any other file you can read can be uploaded.

**Pictures and recordings**
- A very long page may be cut off or shrunk.
- Claude can take pictures of a tab you are not looking at.
- One recording at a time, at most 10 minutes or 300 pictures. Some recordings stop earlier because of size.
- A recording only adds a picture when Claude does something. Colours can look banded.
- The window cannot be moved. Your desktop may refuse a size.

**Error messages and loading lists**
- They start when the page loads. Reload the page if they are empty.
- The newest items can be missing for a moment.
- Private windows are never in the loading list.
- Web addresses are shown in full, including any secret codes in them.
- Firefox's developer tools show `page-hooks.js` as the source of page messages.

## Fixing problems

| Symptom | What to do |
|---|---|
| Icon says **Disconnected** | 1. Open Claude Code. 2. Run `claude mcp list` and check `firefox` is there. 3. Check the port is the same (47823). |
| Icon says **Stopped** | Click **Let Claude connect again**. |
| "Firefox extension not connected" | Open Firefox. Click the extension's icon. If it says **Stopped**, click **Let Claude connect again**. If not, load the extension again. |
| "In use by another Claude session" | Close the other Claude Code session. This one takes over within 5 seconds. |
| "Waiting for the user to allow" | Answer the "Allow Claude?" window. Ask Claude to try again. |
| "The user didn't allow" this site | Wait 10 minutes, or restart Firefox. |
| "This tab isn't shared with Claude" | Drag the tab into the Claude group, or turn off the "Only" switch. |
| "Claude can't use this page", "This is a blank page" or "Cannot control this page" | Go to a normal web page. |
| "Permission check isn't loaded" | Reload the extension. Restart Claude Code. |
| Claude cannot find an item | Ask it to take a new snapshot. |
| A click, key or typing does nothing | Ask Claude why, and to check for pop-ups. Or use an extra. |
| "Firefox isn't visible under the cursor" | Bring the Firefox window to the front. |
| "No access to /dev/uinput" | Do the turn-on steps for Extra 1. |
| "Trusted input is taken" | Close the other program or session, or restart Firefox. |
| Firefox does not start | Run `~/Projects/firefox-claude/scripts/disable-trusted-input.sh`. |

## For developers

### How it connects

`Claude Code <-stdio MCP-> server/ (Node) <-WebSocket 127.0.0.1:47823-> extension/`

Details: [PROTOCOL.md](PROTOCOL.md).

### Folders

| Path | What is in it |
|---|---|
| `server/index.js`, `server/loader.js` | MCP server, WebSocket, tool loading |
| `server/tools/` | One file per feature: the tools Claude sees |
| `server/realinput.js`, `server/uinput_helper.py` | Real mouse and keyboard |
| `server/bidi.js` | Trusted input |
| `server/test/` | Unit tests |
| `extension/background.js`, `extension/content.js` | Core of the extension |
| `extension/features/` | One file (or pair) per feature |
| `extension/features/keys.content.js` | What each pressed key does |
| `extension/popup.*`, `extension/approve.*` | The icon's menu and the permission window |
| `extension/config.js` | Default settings |
| `scripts/` | Setup, signing, packaging (`build.sh` makes an unsigned one) |
| `test-e2e/` | Tests in a real Firefox |

### Add a feature

1. Add `server/tools/<name>.js`. It is loaded automatically. Export `register({ tool, call, z, ... })`. `tool('name', ...)` adds `firefox_` in front of the name.
2. Add `extension/features/<name>.js`. Use `registerMethods({ x })`. Wrap the file in `(() => { ... })()`.
3. List that file in `background.scripts` in `extension/manifest.json`.
4. If it needs code inside the page, add `<name>.content.js`, use `__claudeRegister`, and pass the file to `page()`.
5. Check the safety rules. New methods need site permission by default (`permissions.js`). A method with no tab goes in `NO_DEFAULT_TAB` (`tabgroup.js`). Decide if it counts as using a tab for pop-ups (`dialogs.js`).
6. Add tests, and update both documents.

### Tests

| Command | What it does |
|---|---|
| `npm test` (in `server/`) | Unit tests. No Firefox. |
| `test-e2e/run-all.sh` | Tests in a hidden Firefox. `run-all.sh forms gif` runs only those. |
| `test-e2e/run-when-idle.sh` | **Moves your real cursor and types.** Waits until you are away for 3 minutes. Needs Extra 1. |
