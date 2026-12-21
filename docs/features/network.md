# Network requests

- `firefox_network_requests {tabId?, urlPattern?, type?, failedOnly?, limit?, clear?}`: a tab's recent requests (URL, method, type, status, statusText, ms, size, fromCache, error, time), newest last. `total` counts all matches before `limit`.

## Behaviour
- Metadata only. Headers, cookies and request/response bodies are never captured. Listeners are non-blocking.
- Kept in memory only: last 500 per tab, URLs cut to 2000 characters, dropped when the tab closes.
- Every redirect hop is its own entry. In-flight requests have `status: null` and `ms: null`.
- `failedOnly` means a network error (refused, aborted, blocked) or status 400 and up.
- A new top-level navigation resets the tab's list and keeps the navigation request. `clear` empties the whole list, not only the matches.

## Limits
- Firefox delivers `webRequest` events a moment late (up to about 0.3 s seen here), so a read right after a page load can miss the newest entries or show the previous page.
- Only requests made while the extension is running. Reload the page if the list is empty.
- Back/forward served from Firefox's page cache, `pushState` and `about:` pages make no navigation request, so the previous list stays.
- A link that turns into a download is a top-level request and also resets the list.
- Requests with no tab (service workers, other extensions, browser internals) are not recorded.
- Some in-memory cache hits (for example repeated images) never reach `webRequest`.

## Security
- Private windows are never recorded.
- URLs can hold tokens in query strings, and they are shown to Claude as they are.
