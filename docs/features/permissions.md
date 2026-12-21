# Per-site permissions

- `firefox_site_permissions {}`: read-only; whether asking is on, and the status of the current tab's site.

## How it works

- Before Claude reads or acts on a site, Firefox asks: Allow once (this tab until it leaves the site, at most 1 hour), Always allow, or Don't allow (remembered 10 minutes). Closing the window means no.
- A site is the exact hostname plus any non-default port. `example.com` does not include `sub.example.com`.
- The call waits 22 s, then fails; the window stays open and a later retry works. While it is open every other call is refused.
- `navigate` and `new_tab` are checked against the destination. Only http(s) and blank pages are accepted.
- Every method is checked unless listed: `list_tabs`, `close_tab`, `activate_tab`, `real_input_allowed`, `gif_target`, `site_permissions`. The GIF recorder's `gif_frame` and `gif_locate` are checked but never open the question.
- Server tools that drive Firefox without the extension (BiDi) must first call a gated extension method for the same tab.
- Popup: ask before new sites, real input, tab group switches, allowed sites with Remove, Stop Claude now.

## Security notes

- Only `approve.html` and `popup.html` can change permissions; no method can.
- Controls that give access react only to a real pointer click and are disabled for 700 ms. Keyboard activation is ignored.
- The checked tab id is pinned into the call, the site is re-checked after waiting, `content.js` refuses if the tab has moved to another host, and results from a tab that moved are thrown away.
- The real keyboard is refused while a privileged page (about:config, about:addons, extension pages) is in front.

## Limits

- This limits Claude's Firefox tools only. A program or a shell running as the same user can get around it (edit the extension, drive `/dev/uinput`, use a BiDi port).
- The real keyboard can still use Firefox's own menus, dialogs and shortcuts while a normal page is in front.
- `list_tabs` shows the address and title of every tab, and any tab can be closed.
- Code run with `eval_js` on an allowed site can navigate, open tabs and send requests to other sites.
- Screenshots and request lists of an allowed page include embedded content from other sites.
- "Allow once" and "Don't allow" are forgotten when Firefox restarts.
