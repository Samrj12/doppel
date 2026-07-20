// Doppel popup - a thin status panel. It asks the service worker for the current
// bridge state and renders it; Reconnect and Options just poke the worker.

const dot = document.getElementById("dot");
const state = document.getElementById("state");
const hint = document.getElementById("hint");
const reconnectBtn = document.getElementById("reconnect");
const optionsLink = document.getElementById("options");

function render(s) {
  const connected = !!(s && s.connected);
  dot.classList.toggle("on", connected);
  if (connected) {
    state.textContent = "Connected";
    hint.textContent = `Bridge live on port ${s.port}.`;
  } else if (s && !s.hasToken) {
    state.textContent = "No token";
    hint.textContent = "Paste the token printed by the Doppel server in Options, then Reconnect.";
  } else {
    state.textContent = "Disconnected";
    hint.textContent = "The Doppel server is not reachable. Start it, then Reconnect.";
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: "doppel-status-request" }, (resp) => {
    if (chrome.runtime.lastError) {
      render({ connected: false, hasToken: true });
      return;
    }
    render(resp);
  });
}

reconnectBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "doppel-reconnect" }, () => {
    // give the socket a moment to come up before re-reading state
    setTimeout(refresh, 600);
  });
});

optionsLink.addEventListener("click", () => chrome.runtime.openOptionsPage());

refresh();
