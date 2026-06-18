const tokenInput = document.getElementById("token");
const statusEl = document.getElementById("status");

chrome.storage.local.get("doppelToken").then(({ doppelToken }) => {
  if (doppelToken) tokenInput.value = doppelToken;
});

document.getElementById("save").addEventListener("click", async () => {
  const token = tokenInput.value.trim();
  await chrome.storage.local.set({ doppelToken: token });
  statusEl.textContent = token ? "Saved. Reconnecting..." : "Cleared.";
  setTimeout(() => (statusEl.textContent = ""), 2500);
});
