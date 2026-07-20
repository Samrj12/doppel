// End-to-end proof that trusted native typing drives a real framework's state.
// Loads a TodoMVC SPA (controlled inputs), types a todo, presses Enter, and
// checks the new item actually rendered - i.e. the framework's onChange/onKeyDown
// fired from our CDP key events. If this passes, the React concern is answered.
//
// Run:  npm run verify

import { Bridge } from "./bridge";
import { Doppel } from "./tools";
import { getToken, tokenPath } from "./auth";

// Verbose bridge logging for this diagnostic run (socket lifecycle + per-CDP timing).
process.env.DOPPEL_DEBUG = process.env.DOPPEL_DEBUG ?? "1";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);
const TARGET = "https://demo.playwright.dev/todomvc/";
const TODO = "buy milk via Doppel";

function findRef(snapshot: string, roleRe: RegExp): number | null {
  for (const line of snapshot.split("\n")) {
    // New tree format: "<indent>role \"name\" [ref] ...". Role is the first
    // token; the ref is the bracketed number.
    const m = line.match(/^\s*(\S+).*?\[(\d+)\]/);
    if (m && roleRe.test(m[1])) return Number(m[2]);
  }
  return null;
}

async function main() {
  const token = getToken();
  const bridge = new Bridge(PORT, token);
  console.log(`\n[doppel] bridge on ws://127.0.0.1:${PORT}`);
  console.log(`[doppel] auth token: ${token}`);
  console.log(`[doppel] (stored at ${tokenPath()}) - paste into extension options if not connected.`);
  console.log("[doppel] waiting for extension...\n");
  await bridge.waitForExtension(120000);
  console.log("[doppel] extension connected\n");

  const d = new Doppel(bridge);
  const tabId = await d.openTab("about:blank");
  let passed = false;
  try {
    await d.navigate(TARGET);

    const snap1 = await d.snapshot();
    const inputRef = findRef(snap1, /^(textbox|searchbox)$/);
    if (inputRef == null) {
      console.error("FAIL: could not find the todo textbox in the snapshot. First lines:");
      console.error(snap1.split("\n").slice(0, 20).join("\n"));
    } else {
      console.log(`  found todo input at [${inputRef}]`);

      // Use a batch (type + Enter) in one call - also tests batch on a React app.
      const t0 = performance.now();
      await d.batch([
        { action: "type", ref: inputRef, text: TODO },
        { action: "press_key", key: "Enter" },
      ]);
      console.log(`  batch(type + Enter) in ${(performance.now() - t0).toFixed(0)}ms`);

      await new Promise((r) => setTimeout(r, 500));
      const snap2 = await d.snapshot();
      passed = snap2.includes(TODO);

      console.log(`\n  framework onChange/onKeyDown propagation: ${passed ? "PASS" : "FAIL"}`);
      if (!passed) {
        console.log("  (typed todo did not render; first lines of post-type snapshot:)");
        console.log(snap2.split("\n").slice(0, 20).map((l) => "  " + l).join("\n"));
      }
    }
  } finally {
    // Don't leak the harness tab - close it so verify runs don't pile up debris.
    await d.closeTab(tabId).catch(() => {});
  }
  console.log("\n[doppel] done.\n");
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error("[doppel] error:", e);
  process.exit(1);
});
