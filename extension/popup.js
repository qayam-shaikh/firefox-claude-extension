"use strict";
const statusEl = document.getElementById("status");
const portEl = document.getElementById("port");

function render(connected) {
  statusEl.textContent = connected ? "Connected" : "Disconnected";
  statusEl.className = connected ? "on" : "off";
}

async function refresh() {
  try {
    const s = await browser.runtime.sendMessage({ type: "popup_status" });
    render(!!s.connected);
    if (document.activeElement !== portEl) portEl.value = s.port;
  } catch (e) {
    render(false);
  }
}

document.getElementById("reconnect").addEventListener("click", async () => {
  const port = parseInt(portEl.value, 10);
  if (!(port > 0 && port < 65536)) return;
  await browser.runtime.sendMessage({ type: "popup_reconnect", port });
  setTimeout(refresh, 500);
});

const realEl = document.getElementById("real");
browser.storage.local.get("realInput").then((s) => { realEl.checked = s.realInput !== false; });
realEl.addEventListener("change", () => browser.storage.local.set({ realInput: realEl.checked }));

refresh();
setInterval(refresh, 1000);
