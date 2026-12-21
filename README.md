# firefox-claude

Lets Claude Code control Firefox: a Node MCP server plus a Firefox extension, linked over a local WebSocket.

## Install

1. `cd server && npm install`
2. Register with Claude Code:
   ```
   claude mcp add --scope user firefox -- node /home/qayam-shaikh/Projects/firefox-claude/server/index.js
   ```
3. Load the extension (pick one):
   - **Quick (temporary):** Firefox → `about:debugging` → This Firefox → Load Temporary Add-on → pick `extension/manifest.json`. Gone after Firefox restarts.
   - **Permanent (free signing):**
     1. Get an API key/secret: https://addons.mozilla.org/developers/addon/api/key/
     2. `export AMO_JWT_ISSUER=... AMO_JWT_SECRET=...` then `scripts/sign.sh`
        (runs `npx web-ext sign --channel unlisted --source-dir extension --api-key=$AMO_JWT_ISSUER --api-secret=$AMO_JWT_SECRET`)
     3. Firefox → `about:addons` → gear → Install Add-on From File → the `.xpi` in `web-ext-artifacts/`.
4. Restart Claude Code. The extension popup should say Connected.

`scripts/build.sh` makes an unsigned package (for checking only).

## Tools

| Tool | What it does |
|---|---|
| `firefox_list_tabs` | List open tabs |
| `firefox_new_tab` | Open a new tab (optional URL) |
| `firefox_close_tab` | Close a tab |
| `firefox_activate_tab` | Switch to a tab |
| `firefox_navigate` | Go to a URL, wait for load |
| `firefox_go_back` | History back |
| `firefox_go_forward` | History forward |
| `firefox_reload` | Reload the page |
| `firefox_screenshot` | PNG of the visible area |
| `firefox_get_text` | Page text (`innerText`) |
| `firefox_snapshot` | List interactive elements with refs (`eN`) |
| `firefox_click` | Click by ref, selector, or x/y |
| `firefox_type` | Type into a field (optional clear/submit) |
| `firefox_press_key` | Press a key (Enter, Escape, Tab...) |
| `firefox_scroll` | Scroll page or element into view |
| `firefox_select_option` | Pick a dropdown option |
| `firefox_wait_for` | Wait for a selector or text |
| `firefox_eval_js` | Run JavaScript in the page |

## Real mouse & keyboard (optional)

The tools above act inside the page. These move the **real cursor** and type on the **real keyboard** (trusted events, also works on browser UI like the address bar). Linux + GNOME Wayland.

**Setup once:** `pkexec ~/Projects/firefox-claude/scripts/setup-real-input.sh` (gives your user access to `/dev/uinput`). Undo: `scripts/remove-real-input.sh`.

| Tool | What it does |
|---|---|
| `firefox_real_click` | Real click (left/right/double) on a ref, selector or x/y |
| `firefox_real_hover` | Move the cursor over an element |
| `firefox_real_drag` | Press, glide, release |
| `firefox_real_scroll` | Mouse wheel over an element |
| `firefox_real_type` | Type with real keys, each key confirmed by the page |
| `firefox_real_key` | Key combo, e.g. `ctrl+l`, `ctrl+t`, `Escape` |

**Safety:**
- Clicks only after the page confirms the cursor is on the target. If Firefox is covered or minimized, nothing is pressed.
- Typing only when Firefox has focus. Every keystroke is confirmed by the page, so at most one key can stray.
- Never fights you: if you move the mouse or type, it stops immediately.
- Off switch: the extension popup has "Allow real mouse & keyboard".
- Note: access to `/dev/uinput` lets any program running as you fake input. Run the undo script if you stop using this.

Live test (moves your cursor for ~1 min): `node test-e2e/real.mjs`, or `test-e2e/run-when-idle.sh` to run it when you're away.

## How it works

`Claude Code <-stdio MCP-> server/ (Node) <-WebSocket 127.0.0.1:47823-> extension/ (Firefox)`

Protocol details: [PROTOCOL.md](PROTOCOL.md).

## Security

- Server listens on localhost only and rejects connections whose Origin is not `moz-extension://`.
- The extension can read and act on any page, including logged-in sites. Only load it in a Firefox profile you are happy for Claude to use.
- `firefox_eval_js` runs arbitrary JavaScript in the page.

## Multiple Claude sessions

Only one session holds the bridge. Other sessions retry every 5s and take over when the first one exits. Until then their tools return "Firefox bridge is in use by another Claude session".

## Troubleshooting

- Popup says **Disconnected**: is a Claude Code session running with the server registered (`claude mcp list`)? Is port 47823 busy?
- Privileged pages (`about:`, addons.mozilla.org, etc.) cannot be controlled.
