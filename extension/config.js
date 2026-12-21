"use strict";
// Extension settings. First background script, so every other script can read CONFIG.
// Keep one key per line: the e2e harness rewrites the values.
var CONFIG = {
  port: 47823, // WebSocket port of the local MCP server (the popup setting, kept in storage, wins)
  askBeforeNewSites: true, // ask the user before Claude acts on a site for the first time
  claudeTabGroup: true, // put the tabs Claude opens into a "Claude" tab group
  onlyClaudeGroup: false, // let Claude act only on tabs in that group
};
