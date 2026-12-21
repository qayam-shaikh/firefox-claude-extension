"use strict";
const statusEl = document.getElementById("status");
const portEl = document.getElementById("port");
const stopEl = document.getElementById("stop");
const resumeEl = document.getElementById("resume");
const toggles = [...document.querySelectorAll("[data-key]")];
const SETTING = { askBeforeNewSites: "asking" };
let state = null;

const send = (msg) => browser.runtime.sendMessage(msg);

function render() {
  for (const t of toggles) t.setAttribute("aria-checked", String(state[SETTING[t.dataset.key] || t.dataset.key]));
  stopEl.hidden = state.stopped;
  resumeEl.hidden = !state.stopped;
  const list = document.getElementById("sites");
  list.replaceChildren(...state.allowed.map((host) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = host;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => change({ type: "perm_remove", host }));
    item.append(name, remove);
    return item;
  }));
  document.getElementById("none").hidden = state.allowed.length > 0;
}

let shown = "";

async function change(msg) {
  state = await send(msg);
  // Rebuild only on a change, so a button isn't replaced while being clicked.
  const next = JSON.stringify(state);
  if (next !== shown) { shown = next; render(); }
}

async function refresh() {
  let connected = false;
  try {
    await change({ type: "perm_state" });
    const s = await send({ type: "popup_status" });
    connected = !!s.connected;
    if (document.activeElement !== portEl) portEl.value = s.port;
  } catch (e) { /* background not ready */ }
  statusEl.textContent = state && state.stopped ? "Stopped" : connected ? "Connected" : "Disconnected";
  statusEl.className = connected ? "on" : "off";
}

document.getElementById("reconnect").addEventListener("click", async () => {
  const port = parseInt(portEl.value, 10);
  if (!(port > 0 && port < 65536)) return;
  await send({ type: "popup_reconnect", port });
  setTimeout(refresh, 500);
});

for (const t of toggles) {
  onRealClick(t, () => change({ type: "perm_set", key: t.dataset.key, value: t.getAttribute("aria-checked") !== "true" }));
}

// Stopping works any way it is pressed; starting again needs a real click.
stopEl.addEventListener("click", () => change({ type: "perm_stop", value: true }).then(refresh));
onRealClick(resumeEl, () => change({ type: "perm_stop", value: false }).then(refresh));

refresh();
setInterval(refresh, 1000);
