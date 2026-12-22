# For developers

## How it connects

`Claude Code <-stdio MCP-> server/ (Node) <-WebSocket 127.0.0.1:47823-> extension/`

Details: [PROTOCOL.md](../PROTOCOL.md).

## Folders

| Path | What is in it |
|---|---|
| `setup.mjs` | Installs the server and tells Claude Code about it |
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
| `scripts/` | Real mouse and trusted input, signing (`sign.sh`), packaging (`build.sh` makes an unsigned one) |
| `scripts/amo-listing.json` | Texts for the page on addons.mozilla.org |
| `test-e2e/` | Tests in a real Firefox |

## Add a feature

1. Add `server/tools/<name>.js`. It is loaded automatically. Export `register({ tool, call, z, ... })`. `tool('name', ...)` adds `firefox_` in front of the name.
2. Add `extension/features/<name>.js`. Use `registerMethods({ x })`. Wrap the file in `(() => { ... })()`.
3. List that file in `background.scripts` in `extension/manifest.json`.
4. If it needs code inside the page, add `<name>.content.js`, use `__claudeRegister`, and pass the file to `page()`.
5. Check the safety rules. New methods need site permission by default (`permissions.js`). A method with no tab goes in `NO_DEFAULT_TAB` (`tabgroup.js`). Decide if it counts as using a tab for pop-ups (`dialogs.js`).
6. Add tests, and update [GUIDE.md](GUIDE.md) and [PROTOCOL.md](../PROTOCOL.md).

## Tests

| Command | What it does |
|---|---|
| `npm test` (in `server/`) | Unit tests. No Firefox. GitHub also runs them on Windows and macOS. |
| `test-e2e/run-all.sh` | Tests in a hidden Firefox. `run-all.sh forms gif` runs only those. |
| `test-e2e/run-when-idle.sh` | **Moves your real cursor and types.** Waits until you are away for 3 minutes. Needs Extra 1. |

## Release

1. Raise `version` in `extension/manifest.json` and `server/package.json`.
2. Run all tests.
3. Push. `scripts/sign.sh listed` sends the extension to addons.mozilla.org (owner only).
