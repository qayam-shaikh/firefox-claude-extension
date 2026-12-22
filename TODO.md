# To do

## Not tested yet

- The scripts that turn trusted input on and off, and `scripts/remove-real-input.sh`, on a real system. Their tests use copies and stand-ins.

## Known gaps

1. Nothing works inside a frame (a page inside a page): click, type, forms, upload, pictures of one item.
2. Two `firefox_new_tab` calls at the same moment for one new site: one "Allow once" loads both tabs. Only one can be read, the other asks again.
3. If `firefox_new_tab` fails after "Allow once", that permission waits for the next new tab to the same site, for up to 1 hour.
4. Zooming or resizing during a GIF recording crops later pictures or gives them a white strip. Fix: scale them to fit in `server/tools/gif.js`.
5. Drags without trusted input don't select text.
6. Not built on purpose: a chat panel in the browser.
