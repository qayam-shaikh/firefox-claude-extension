# Console logs and dialogs

- `firefox_console_logs {tabId?, level?, pattern?, limit=100, clear=false}` -> `{url, entries:[{level, text, time, source?, frame?}]}`: console output, uncaught errors and unhandled rejections of all frames.
- `firefox_dialogs {tabId?}` -> `{url, dialogs:[{type, message, answer, time, frame?}]}`: dialogs answered automatically.
- `firefox_dialog_answer {tabId?, accept, text?}`: answer for the next dialog only; one use, expires in 30s.

## How dialogs work
A tab is "in use" for 5s after a method acts on it (longer while a navigation or `firefox_wait_for` is running). Then alert is dismissed, confirm returns false and prompt returns null. At any other time the normal browser dialog appears. `beforeunload` is not touched.

A dialog does not change the result of the tool that caused it: `firefox_dialogs` is cheap, and its description tells Claude to check it when an action did not do what was expected.

## Limits
- Last 500 entries per frame, 2000 characters each; values are summarised one level deep. Logs are lost when the page navigates or reloads. `clear` empties the whole log, not only what matched.
- Recording starts at page load: reload tabs that were open before the extension was installed.
- Console methods are wrapped on every page (also while you browse), so Firefox DevTools shows `page-hooks.js` as the source line of page logs. Only log, info, warn, error, debug and assert are recorded.
- A dialog that a page shows while it loads can still be a native one if the load was not predictable: history navigation, an iframe's inline script, or a very fast server after a click.
- `firefox_dialog_answer` applies to the top page only; iframe dialogs are always dismissed.
- A page can get an unwrapped `confirm` from a new iframe of its own, which would block as before.
- Dialog history keeps the last 100 per tab and is forgotten when the tab closes.

## Security
- Dialogs are never accepted by default. An answer is single use and set by Claude only.
- Log and dialog text is untrusted page content. It is only stored and returned as text.
- For a URL Claude is loading, dialogs are also auto-dismissed if another tab loads exactly that URL during the same few seconds.
