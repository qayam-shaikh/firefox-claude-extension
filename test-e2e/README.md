# E2E test (real Firefox)

Needs `server/node_modules` installed. From this folder:

    python3 -m http.server 8765 --bind 127.0.0.1 &          # fixture
    npx --yes web-ext run --source-dir ../extension --no-input --arg=--headless --arg=--new-instance &   # throwaway profile
    node run.mjs                                            # waits up to 40s for the extension, prints PASS/FAIL per tool

Set FIXTURE_PORT if 8765 is taken. Stop the two background processes afterwards (by PID).
Port 47823 must be free (run.mjs spawns its own server/index.js).

## Real input live test

**Warning: this moves your real cursor and types on your real keyboard.** Keep your hands off both once the countdown starts. Ctrl+C aborts and cleans up.

Prerequisite (once):

    pkexec "$PWD/scripts/setup-real-input.sh"     # from the repository root

Run from the repository root:

    node test-e2e/real.mjs

It starts its own fixture server (port 8766), a visible Firefox with a throwaway profile, and a copy of the extension pointed at port 47901, so a running Claude session on 47823 is not disturbed. It prints PASS/FAIL per test, cleans up, and exits 0 only if everything passed. Needs `server/node_modules` installed. The Firefox window must stay visible (not covered or minimised). The popup's "Allow real mouse & keyboard" off switch is covered by unit tests, not here.
