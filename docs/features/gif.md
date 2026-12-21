# GIF recording

Records one tab while Claude works and saves an animated GIF.

- `firefox_gif_start {tabId?, maxWidth?=800}`: start recording a tab (default: the active one).
- `firefox_gif_stop {path?, save?=true}` -> `{path, frames, seconds, bytes}`: save (default `~/Pictures/firefox-claude/<YYYY-MM-DD_HH-MM-SS>.gif`) or, with `save:false`, discard.
- `firefox_gif_status {}`: whether a recording is running, frame count, and why capturing stopped.

A frame is taken at the start, after each firefox_* call on the recorded tab, and just before stop.
Clicks (`firefox_click` and `firefox_real_click`) are marked with a red ring. Frame delays are the real
time between actions, clamped to 0.4-2.5 s; identical frames are merged.

## Limits

- One recording at a time. 300 frames, 10 minutes or 64 MB of frames, then capturing stops (stop still saves).
- No ring for `firefox_real_drag`, or for clicks made by the user. A click that loads a new page shows its ring on the new page.
- Changes that happen with no tool call (animations, late loading) are only seen at the next call.
- Privileged pages (about:, add-ons) can't be captured; those frames are skipped.
- Frames have at most 256 colours, so photos and gradients show banding.

## Security notes

- Only the recorded tab is captured, without switching to it. Recording starts only through `firefox_gif_start`.
- Frames stay in the server's memory and are written only to the GIF. Anything visible in the tab ends up in it.
- A custom path must be absolute, end in `.gif` and not exist yet; nothing is ever overwritten.

## Extension methods

- `gif_target {tabId?}` -> `{tabId}`
- `gif_locate {tabId, ref?, selector?, onlyIfOutside?}` -> `{x, y}` or `{}` (scrolls the element the way the click will)
- `gif_frame {tabId, maxWidth}` -> `{dataUrl, viewportWidth}` (PNG from `tabs.captureTab`)

## Testing

Unit: `server/test/gif.test.js`. Headless e2e: `node test-e2e/features/gif.mjs` (ports 47916/8776).
The ring for `firefox_real_click` is not covered by the e2e test (it would move the real mouse).
