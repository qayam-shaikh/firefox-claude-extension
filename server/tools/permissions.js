// Per-site permissions: read-only. Only the user can grant them, in Firefox.
export default function register({ tool }) {
  tool('site_permissions', "Check whether the user is asked before new sites, and whether the current tab's site is allowed. Use when a call failed waiting for permission. Read-only.", {});
}
