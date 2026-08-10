const allowEvalInput = document.getElementById("allowEval");

chrome.storage.local.get("doppelAllowEval").then(({ doppelAllowEval }) => {
  allowEvalInput.checked = !!doppelAllowEval;
});

// Diagnostics toggle applies immediately.
allowEvalInput.addEventListener("change", async () => {
  await chrome.storage.local.set({ doppelAllowEval: allowEvalInput.checked });
});
