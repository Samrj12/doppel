// Doppel offscreen document - the only MV3 context with window.matchMedia.
// Its single job: tell the service worker whether the browser is in dark mode,
// and ping it again whenever that flips, so the toolbar icon stays legible.

const mq = window.matchMedia("(prefers-color-scheme: dark)");

function report() {
  chrome.runtime.sendMessage({ type: "doppel-theme", isDark: mq.matches });
}

mq.addEventListener("change", report);
report();
