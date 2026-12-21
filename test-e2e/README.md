# E2E test (real Firefox)

Needs `server/node_modules` installed. From the repository root:

    node test-e2e/run.mjs

It starts its own fixture server (port 8770, `FIXTURE_PORT` overrides), a headless Firefox with a throwaway profile, a copy of the extension pointed at port 47910 and its own MCP server, prints PASS/FAIL per tool and cleans up. A running Claude session on 47823 is not disturbed.

New tests can use `lib/harness.mjs`: `startHarness({ wsPort, httpPort, fixturesDir, startUrl, headless, firefoxArgs, config, env, patchExtension })` returns `{ client, tool(name, args), cleanup() }`. `config` overrides keys of `extension/config.js` in the copy (`askBeforeNewSites` defaults to false there), `env` adds variables for the MCP server, `patchExtension(dir)` may edit the copy before Firefox starts.

## Real input live test

**Warning: this moves your real cursor and types on your real keyboard.** Keep your hands off both once the countdown starts. Ctrl+C aborts and cleans up.

Prerequisite (once):

    pkexec "$PWD/scripts/setup-real-input.sh"     # from the repository root

Run from the repository root:

    node test-e2e/real.mjs

It starts its own fixture server (port 8766), a visible Firefox with a throwaway profile, and a copy of the extension pointed at port 47901, so a running Claude session on 47823 is not disturbed. It prints PASS/FAIL per test, cleans up, and exits 0 only if everything passed. Needs `server/node_modules` installed. The Firefox window must stay visible (not covered or minimised). The popup's "Allow real mouse & keyboard" off switch is covered by unit tests, not here.
