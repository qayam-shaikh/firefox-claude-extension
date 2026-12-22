# To do

## Not tested yet

- The scripts that turn trusted input on and off, and `scripts/remove-real-input.sh`, on a real system. Their tests use copies and stand-ins.
- Typing with the real keyboard while Caps Lock is on. Its test uses a stand-in for the keyboard light.

## Known gaps

1. Nothing works inside a frame (a page inside a page): click, type, forms, upload, pictures of one item.
2. Drags without trusted input don't select text and don't end in a `click`.
3. Not built on purpose: a chat panel in the browser.
