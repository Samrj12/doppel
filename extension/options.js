const tokenInput = document.getElementById("token");
const statusEl = document.getElementById("status");
const allowEvalInput = document.getElementById("allowEval");

chrome.storage.local.get(["doppelToken", "doppelAllowEval"]).then(({ doppelToken, doppelAllowEval }) => {
  if (doppelToken) tokenInput.value = doppelToken;
  allowEvalInput.checked = !!doppelAllowEval;
});

document.getElementById("save").addEventListener("click", async () => {
  const token = tokenInput.value.trim();
  await chrome.storage.local.set({ doppelToken: token });
  statusEl.textContent = token ? "Saved. Reconnecting..." : "Cleared.";
  setTimeout(() => (statusEl.textContent = ""), 2500);
});

// Diagnostics toggle applies immediately (no reconnect needed).
allowEvalInput.addEventListener("change", async () => {
  await chrome.storage.local.set({ doppelAllowEval: allowEvalInput.checked });
});
