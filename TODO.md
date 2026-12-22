# To do

## Not tested yet

- The whole thing on Windows and macOS, by a person. The server's unit tests run there.
- Firefox-based browsers such as Zen, LibreWolf, Waterfox and Floorp.
- Typing into Ace editors and terminals (xterm) on real websites. The tests use small stand-ins for the editors.
- The scripts that turn trusted input on and off, and `scripts/remove-real-input.sh`, on a real system. Their tests use copies and stand-ins.
- Typing with the real keyboard while Caps Lock is on. Its test uses a stand-in for the keyboard light.

## Known gaps

1. Nothing works inside a frame (a page inside a page): click, type, forms, upload, pictures of one item. Claude is told that a frame is there.
2. Drags without trusted input don't select text and don't end in a `click`.
3. A long command can wait until its time is up if the page moves to the back/forward cache meanwhile. `wait_for` can't.
4. Not built on purpose: a chat panel in the browser.
