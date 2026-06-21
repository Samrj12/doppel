// Standalone latency + stealth harness. No MCP involved - this drives the bridge
// directly so we can measure the real cost of each CDP round-trip against your
// actual browser profile, and confirm we look human.
//
// Run:  npm run latency   (then load the extension if it isn't already)

import { Bridge } from "./bridge";
import { Doppel } from "./tools";
import { getToken, tokenPath } from "./auth";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);

function ms(n: number): string {
  return `${n.toFixed(1)}ms`;
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const r = await fn();
  console.log(`  ${label.padEnd(26)} ${ms(performance.now() - t0)}`);
  return r;
}

async function main() {
  const token = getToken();
  const bridge = new Bridge(PORT, token);
  console.log(`\n[doppel] bridge listening on ws://127.0.0.1:${PORT}`);
  console.log(`[doppel] auth token: ${token}`);
  console.log(`[doppel] (stored at ${tokenPath()}) - paste into extension options if not connected.`);
  console.log("[doppel] load the unpacked extension in Chrome/Edge; waiting for it to connect...\n");

  await bridge.waitForExtension(120000);
  console.log("[doppel] extension connected\n");

  const w = new Doppel(bridge);

  // Open a scratch tab inside Doppel's own tab group so we never touch your tabs.
  const tabId = await timed("openTab (Doppel group)", () => w.openTab("about:blank"));
  console.log(`  -> scratch tabId ${tabId}\n`);

  await timed("navigate example.com", () => w.navigate("https://example.com/"));

  // Stealth self-check. Runtime.evaluate is gated by the security allowlist, so
  // this needs the "diagnostics" toggle enabled in the Doppel extension options.
  try {
    const webdriver = await w.evalForDiagnostics("navigator.webdriver");
    const ua = await w.evalForDiagnostics("navigator.userAgent");
    console.log(`\n  navigator.webdriver = ${JSON.stringify(webdriver)}   (want: false or undefined)`);
    console.log(`  userAgent           = ${ua}\n`);
  } catch (e) {
    console.log(`\n  stealth self-check skipped: ${(e as Error).message}`);
    console.log(`  (enable "diagnostics" in the Doppel extension options to run it)\n`);
  }

  // Snapshot timing - average of 3.
  let snap = "";
  for (let i = 1; i <= 3; i++) {
    snap = await timed(`snapshot #${i}`, () => w.snapshot());
  }
  console.log("\n  --- first lines of snapshot ---");
  console.log(
    snap
      .split("\n")
      .slice(0, 12)
      .map((l) => "  " + l)
      .join("\n")
  );
  console.log("  -------------------------------\n");

  // Click the first ref to measure native-input dispatch latency.
  try {
    await timed("click [1]", () => w.click(1));
    await new Promise((r) => setTimeout(r, 400));
    await timed("snapshot after click", () => w.snapshot());
  } catch (e) {
    console.log("  click skipped:", (e as Error).message);
  }

  console.log("\n[doppel] done.\n");
  process.exit(0);
}

main().catch((e) => {
  console.error("[doppel] error:", e);
  process.exit(1);
});
