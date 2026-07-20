// Smoke test for the Tier-1 spine additions: history navigation (back/forward/
// reload) and multi-tab management (open/list/select/close). Drives the Doppel
// class directly, like verify.ts/latency.ts.
//
// Run:  npm run smoke

import { Bridge } from "./bridge";
import { Doppel } from "./tools";
import { getToken, tokenPath } from "./auth";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);

function assert(cond: boolean, msg: string): void {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) process.exitCode = 1;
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

  // --- History navigation ---
  const t1 = await d.openTab("about:blank");
  await d.navigate("https://example.com/");
  await d.navigate("https://example.org/");
  const back = await d.goBack();
  assert(back.url.includes("example.com"), `goBack -> example.com (got ${back.url})`);
  const fwd = await d.goForward();
  assert(fwd.url.includes("example.org"), `goForward -> example.org (got ${fwd.url})`);
  const rel = await d.reload();
  assert(rel.url.includes("example.org"), `reload stays on example.org (got ${rel.url})`);

  // --- Multi-tab ---
  const t2 = await d.openTab("about:blank");
  await d.navigate("https://example.net/");
  let tabs = await d.listTabs();
  assert(tabs.length === 2, `listTabs shows 2 tabs (got ${tabs.length})`);
  assert(tabs.some((t) => t.tabId === t2 && t.active), `new tab ${t2} is active`);

  d.selectTab(t1);
  tabs = await d.listTabs();
  assert(tabs.some((t) => t.tabId === t1 && t.active), `selectTab made ${t1} active`);

  await d.closeTab(t2);
  tabs = await d.listTabs();
  assert(tabs.length === 1 && tabs[0].tabId === t1, `closeTab dropped ${t2}, 1 left`);

  // --- New Tier-1 tools (active tab t1 is on example.org) ---
  const found = await d.waitForText("Example", 5000);
  assert(found, `waitForText found "Example" on the page`);

  const shot = await d.screenshot();
  assert(shot.data.length > 100, `screenshot returned image data (${shot.data.length} base64 chars)`);

  const snap = await d.snapshot();
  const linkMatch = snap.match(/^\s*link\b.*?\[(\d+)\]/m);
  if (linkMatch) {
    await d.hover(Number(linkMatch[1]));
    assert(true, `hover [${linkMatch[1]}] did not throw`);
  } else {
    console.log("  (no link to hover on this page; skipping hover)");
  }

  // --- Security gate: a non-allowlisted CDP method must be rejected ---
  let blocked = false;
  try {
    await bridge.cdp("Browser.getVersion", {}, t1);
  } catch (e) {
    blocked = /not allowed|blocked/i.test((e as Error).message);
  }
  assert(blocked, "disallowed CDP (Browser.getVersion) is blocked by the security gate");

  // cleanup
  await d.closeTab(t1);

  console.log(`\n[doppel] smoke ${process.exitCode ? "FAILED" : "PASSED"}.\n`);
  process.exit(process.exitCode ?? 0);
}

main().catch((e) => {
  console.error("[doppel] error:", e);
  process.exit(1);
});
