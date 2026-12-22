# For AI agents

This project lets Claude and other AI apps use the user's own Firefox. It has two parts that talk over `ws://127.0.0.1:47823`: a Firefox extension (`extension/`) and a local MCP server (`server/`, Node.js, stdio).

## Set it up for your user

1. Check that they have Firefox 142 or newer (`firefox --version`) and Node.js 20 or newer (`node --version`).
2. Pick a folder that will stay, because the app runs the server from there. Then run:
   ```
   git clone https://github.com/qayam-shaikh/firefox-claude-extension
   cd firefox-claude-extension
   node setup.mjs
   ```
   This installs the server's packages and adds a server named `firefox` to Claude Code, for all projects. It asks nothing and is safe to run again.
   - No Claude Code? It prints the MCP settings to add to the user's app.
   - It says there is a different server named `firefox`? Run `node setup.mjs --name firefox-bridge`.
3. Only a person can add the extension. Give them these steps, with the full path that `setup.mjs` printed:
   1. In Firefox, type `about:debugging#/runtime/this-firefox` in the address bar.
   2. Click **Load Temporary Add-on** and pick `extension/manifest.json` in the project folder.
   3. Quit Claude Code and start it again.
4. After the restart, call `firefox_list_tabs`. A list of tabs means that everything works.

Firefox removes the extension when it closes. Tell the user they can [make it permanent](docs/GUIDE.md#make-it-permanent).

Only if the user asks for it: the scripts in `scripts/` that give access to the real mouse and keyboard or turn on trusted input, and approving `firefox_*` tools automatically. [What they cost](docs/GUIDE.md#extra-1-real-mouse-and-keyboard).

If something fails, see [Fixing problems](docs/GUIDE.md#fixing-problems).

## Change the code

- Read [docs/DEVELOPING.md](docs/DEVELOPING.md) first, and [PROTOCOL.md](PROTOCOL.md) for every method, note and error.
- Unit tests: `cd server && npm ci && npm test`. Browser tests, in a hidden Firefox: `test-e2e/run-all.sh <group>`.
- `test-e2e/real.mjs`, `test-e2e/run-when-idle.sh` and the `firefox_real_*` tools move the user's real mouse and type on their keyboard. Ask before you use them.
