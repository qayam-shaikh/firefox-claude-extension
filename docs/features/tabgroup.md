# Claude tab group

- Tabs opened by `firefox_new_tab` go into an orange tab group titled "Claude" (one per window). Setting `claudeTabGroup` (default on).
- `firefox_list_tabs` entries have `inClaudeGroup` and `group` (title or null).
- `firefox_group_tabs {tabIds?, action: "add"|"remove"}` - add/remove tabs Claude opened; never the user's own.
- Setting `onlyClaudeGroup` (default off): Claude sees and acts only on tabs in the group; `list_tabs` ends with `{hiddenTabs, note}` when some are hidden. Dragging a tab in shares it, dragging it out unshares it. New tabs are grouped even if `claudeTabGroup` is off. Without tab group support in Firefox it refuses everything.

## Limits and security notes

- Membership is the group title: any group named "Claude" (also one the user made or renamed) is shared; renaming it unshares it.
- Firefox may itself put a tab opened from a grouped tab (link, window.open) into the group, which shares it.
- Checks happen when a call starts: dragging a tab out does not stop a call already running, and switching tabs during the ~150 ms of a screenshot can capture the new tab.
- Real input: keystrokes are refused unless the front tab is shared, but a shortcut such as ctrl+Tab can still switch tabs (the next action is then refused).
- While restricted, a call without a `tabId` has the checked default tab pinned into its params. A new method that needs no tab must be added to `NO_DEFAULT_TAB` in `features/tabgroup.js`, or it is refused while nothing is shared.
- The check covers calls naming `tabId`, `tabIds` or `windowId` and default-tab calls through `resolveTabId`. Anything that reads tabs another way (event buffers for all tabs, a BiDi connection) must check for itself.
- `firefox_group_tabs` forgets which tabs Claude opened when the extension restarts.
