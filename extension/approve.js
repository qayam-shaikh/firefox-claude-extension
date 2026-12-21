"use strict";
(() => {
  const id = new URLSearchParams(location.search).get("id");

  browser.runtime.sendMessage({ type: "perm_question", id }).then((q) => {
    if (!q || !q.host) { window.close(); return; }
    document.getElementById("host").textContent = q.host;
    document.getElementById("idn").hidden = !/(^|\.)xn--/.test(q.host);
    for (const decision of ["once", "always", "deny"]) {
      onRealClick(document.getElementById(decision), () => {
        browser.runtime.sendMessage({ type: "perm_answer", id, decision });
      });
    }
  }, () => window.close());
})();
