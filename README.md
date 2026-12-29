<img src="extension/icons/icon.svg" alt="" width="64" height="64">

# Foxhelm: Claude Bridge for Firefox

**Let Claude use your Firefox.** Claude opens pages, reads them, clicks, types, fills in forms and takes screenshots, in the Firefox you already use and on the sites where you are logged in.

Anthropic's own extension, Claude in Chrome, needs Chrome or another Chromium browser. This one does the same kind of work in Firefox. It is a free, open source Firefox extension plus a small MCP server that connects it to Claude Code.

*Unofficial. Not affiliated with Anthropic or Mozilla.*

![The extension fills in a sign-up form in Firefox: name, e-mail, people, lunch, then a click on Sign up](docs/demo.gif)

<sub>Recorded with its own GIF tool.</sub>

## Set it up in 3 minutes

You need [Firefox](https://www.firefox.com) 142 or newer, [Node.js](https://nodejs.org) 20 or newer, and [Claude Code](https://code.claude.com/docs/en/quickstart).

**1. Add the extension.** Open [Foxhelm on addons.mozilla.org](https://addons.mozilla.org/firefox/addon/claude-extension-for-firefox/) in Firefox and click **Add to Firefox**.

**2. Connect Claude Code.** Paste this into a terminal:

```
git clone https://github.com/qayam-shaikh/firefox-claude-extension
cd firefox-claude-extension
node setup.mjs
```

**3. Restart Claude Code and try it:**

```
Open wikipedia.org in Firefox and tell me today's featured article
```

A small window asks if Claude may use the site. Click **Always allow**. That's it.

### Or let Claude set it up

Paste this into Claude Code. It does step 2 and tells you what to click:

```
Set up https://github.com/qayam-shaikh/firefox-claude-extension for me. Follow its AGENTS.md.
```

## What you can ask

- "Compare the prices in my open tabs."
- "Fill in this form with the data from cv.pdf, but don't send it."
- "Open localhost:3000, click through the sign-up and tell me about any errors in the console."
- "Record a GIF of how to change the language on this site."

## What Claude can do

| | |
|---|---|
| **Read** | Page text, buttons and links, screenshots of a page, an area or one item |
| **Act** | Click, type, press keys, scroll, hover, drag, fill in whole forms, upload files, answer pop-ups |
| **Tabs** | Open, close, switch and group tabs, also work in a tab you are not looking at |
| **Find problems** | Console messages, network requests, run JavaScript in the page |
| **Show** | Record what it does as a GIF |
| **Extra** | Your real mouse and keyboard, on Linux with GNOME ([more](docs/GUIDE.md#extra-1-real-mouse-and-keyboard)) |

It works inside web components too, and in editors such as Monaco, CodeMirror, Slate, Lexical, ProseMirror and CKEditor. All tools are listed in the [guide](docs/GUIDE.md#all-tools).

Not possible yet: acting inside a frame (a page inside a page, such as some payment forms). Claude is told when there is one, and can often open it in a tab of its own.

## You stay in control

- Claude asks before it uses a new site: **Allow once**, **Always allow** or **Don't allow**.
- Tabs that Claude opens go into their own group. You can hide all your other tabs from it.
- **Stop Claude now** in the extension's menu cuts the connection at once.
- The extension talks only to the server on your own computer. There is no account and no cloud service. What Claude reads becomes part of your conversation with Claude, like everything else you show it.

Read [Safety](docs/GUIDE.md#safety) before you use it on important sites.

## Claude in Chrome or this extension?

| | Claude in Chrome | Foxhelm |
|---|---|---|
| Browser | Chrome, Edge and other Chromium browsers | Firefox |
| Made by | Anthropic | Independent, unofficial |
| Works with | Claude's side panel and Claude Code | Claude Code and other MCP apps |
| Chat panel in the browser | Yes | No, you chat in Claude Code |
| API key, Bedrock or Vertex in Claude Code | No | Yes, it is a normal MCP server |

(December 2026)

## Questions

### Is there an official Claude extension for Firefox?

Not as of December 2026. Anthropic's extension supports Chromium browsers only. This is a community project.

### Does it work with Claude Desktop, Cursor, VS Code and other apps?

It is a normal local MCP server, so it should work in every app that can start one. `node setup.mjs` prints the settings to paste if you don't have Claude Code. It is tested with Claude Code and with the official MCP Inspector.

### Does it work on Windows and Mac?

It should, but so far only Linux is really tried out. The server's tests run on Windows and macOS too. The real mouse and keyboard extra is for Linux only.

### Does it work in Zen, LibreWolf, Waterfox or Floorp?

Not tested. It needs a browser built on Firefox 142 or newer. Please [tell us](https://github.com/qayam-shaikh/firefox-claude-extension/issues) if you try it.

### How do I update or remove it?

Firefox updates the extension by itself. To update the server, run this in the project folder and restart Claude Code:

```
git pull
node setup.mjs
```

To remove it, run `node setup.mjs --remove` and remove the extension in `about:addons`.

### Something doesn't work

See [Fixing problems](docs/GUIDE.md#fixing-problems), or [open an issue](https://github.com/qayam-shaikh/firefox-claude-extension/issues).

## More

- [Guide](docs/GUIDE.md): everyday use, all tools, extras, safety, limits
- [For developers](docs/DEVELOPING.md) and the [protocol](PROTOCOL.md)
- [For AI agents](AGENTS.md)

If it helps you, a star helps others find it.

[MIT license](LICENSE). Claude is a trademark of Anthropic. Firefox is a trademark of the Mozilla Foundation.
