"use strict";
// Trusted input (WebDriver BiDi): the server calls bidi_mark before every BiDi
// action. Going through the extension is what runs the permission checks, which
// BiDi itself would bypass.
(function () {
  const run = (name, file) => (params) => page(params, name, ["features/" + file]);

  registerMethods({
    // Returns the tab it marked, so a multi-step action stays on that tab.
    async bidi_mark(params) {
      const tabId = await resolveTabId(params);
      return Object.assign(await run("bidi_mark", "bidi.content.js")(Object.assign({}, params, { tabId })), { tabId });
    },
    hover: run("hover", "hover-drag.content.js"),
    drag: run("drag", "hover-drag.content.js"),
  });
})();
