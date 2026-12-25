// EXPERIMENT: a browser to drive by hand while every step checks the virtual tree against a
// full read. POST {op, ...} to http://127.0.0.1:$LAB_PORT. Evidence goes to $LAB_DIR.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const bg = readFileSync("../extension/background.js", "utf8").replace(/\r\n/g, "\n");
const patched = bg
  .replace('  "Accessibility.enable",', '  "Accessibility.enable", "Accessibility.queryAXTree", "DOM.querySelector", "DOM.pushNodesByBackendIdsToFrontend",')
  // the prototype needs the whole DOM snapshot, and the same trimming on both kinds of AX read
  .replace(/const TRIM = \{.*\};/, 'const TRIM = { "Accessibility.getFullAXTree": trimAxTree, "Accessibility.queryAXTree": trimAxTree, "Accessibility.getPartialAXTree": trimAxTree, "DOMSnapshot.captureSnapshot": (r) => (r.__small ? trimDomSnapshot(r) : r) };');
if (patched === bg) throw new Error("extension patch points moved");
process.env.RIG_BG = join(mkdtempSync(join(tmpdir(), "rbg-")), "bg.js");
writeFileSync(process.env.RIG_BG, patched);
const { launch, PORT } = await import("../rig");
const { Bridge } = await import("../../src/bridge");
const { Doppel } = await import("../../src/tools");
const { VTree, DomView, readable } = await import("../../src/vtree");

const DIR = process.env.LAB_DIR!;
mkdirSync(DIR, { recursive: true });
const CODE = createHash("sha1").update(readFileSync("src/vtree.ts")).digest("hex").slice(0, 8); // which version ran
const rig = await launch();
const bridge = new Bridge(PORT, process.env.DOPPEL_TOKEN);
await bridge.waitForExtension(20000);
const d: any = new Doppel(bridge);
await d.openTab();
let step = 0;
let tree: InstanceType<typeof VTree> | null = null;
let treeTab = -1;
const ms = async <T>(f: () => Promise<T>): Promise<[T, number]> => { const t = performance.now(); const r = await f(); return [r, Math.round(performance.now() - t)]; };

async function check(label: string) {
  const n = String(++step).padStart(3, "0");
  const tab = d.current().tabId;
  const cdp: any = (m: string, p: any = {}, t = 15000) => bridge.cdp(m, p, tab, t);
  const rec: any = { code: CODE, step: n, label, url: (await d.listTabs()).find((t: any) => t.active)?.url };
  if (!tree || treeTab !== tab) {
    tree = null;
    const fresh = new VTree(cdp);
    await fresh.full();
    tree = fresh;
    treeTab = tab;
    rec.result = "baseline";
  } else {
    const before = tree.lines();
    // The page may move while we look. Accept a verdict only if the DOM was identical just
    // before and just after the full read it is compared with; otherwise go again.
    for (let attempt = 1; ; attempt++) {
      const [u, updateMs] = await ms(() => tree!.update());
      const [full, fullMs] = await ms(() => cdp("Accessibility.getFullAXTree", {}, 30000));
      const after = await DomView.take(cdp);
      const still = after.same(tree.dom);
      const ours = tree.lines(), truth = readable((full as any).nodes, (full as any).nodes[0].nodeId);
      const equal = ours.length === truth.length && ours.every((l, i) => l === truth[i]);
      // Every attempt is logged, so a repaired or discarded one stays visible.
      for (const k of ["why", "missing", "split"]) delete rec[k];
      (rec.attempts ??= []).push({ mode: u.mode, why: u.why, equal: null as boolean | null });
      Object.assign(rec, { attempt, ...u, updateMs, fullMs, lines: truth.length });
      rec.attempts[rec.attempts.length - 1].equal = equal;
      rec.attempts[rec.attempts.length - 1].still = still;
      if (still || equal || attempt === 6) {
        rec.result = equal ? "MATCH" : still ? "MISMATCH" : "page kept moving";
        rec.changedLines = truth.filter((l) => !new Set(before).has(l)).length;
        if (!equal) {
          const T = new Set(truth), O = new Set(ours);
          rec.onlyTruth = truth.filter((l) => !O.has(l)).slice(0, 8);
          rec.onlyOurs = ours.filter((l) => !T.has(l)).slice(0, 8);
          await tree.full(); // start the next step from the truth
        }
        writeFileSync(join(DIR, `${n}-before.txt`), before.join("\n"));
        writeFileSync(join(DIR, `${n}-ours.txt`), ours.join("\n"));
        writeFileSync(join(DIR, `${n}-truth.txt`), truth.join("\n"));
        break;
      }
    }
  }
  const shot: any = process.env.NOSHOT ? null : await Promise.race([
    bridge.cdp("Page.captureScreenshot", { format: "jpeg", quality: 45 }, tab, 4000).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 4000)),
  ]);
  if (!shot) rec.noShot = true;
  if (shot) writeFileSync(join(DIR, `${n}.jpg`), Buffer.from(shot.data, "base64"));
  appendFileSync(join(DIR, "log.jsonl"), JSON.stringify(rec) + "\n");
  return rec;
}

const act = async (q: any): Promise<unknown> => {
  switch (q.op) {
    case "nav": return d.navigate(q.url);
    case "snap": return d.snapshot({ settle: true, ...q.opts });
    case "click": return d.click(q.ref);
    case "type": return d.type(q.ref, q.text, q.replace);
    case "key": return d.pressKey(q.key);
    case "hover": return d.hover(q.ref);
    case "scroll": return d.scrollPage(q.to, q.pages);
    case "tabs": return d.listTabs();
    case "select": return d.selectTab(q.tab);
    case "wait": return new Promise((r) => setTimeout(r, q.ms));
    case "check": return null;
    case "quit": setTimeout(async () => { bridge.close(); await rig.close(); process.exit(0); }, 50); return "bye";
    default: throw new Error("unknown op");
  }
};
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", async () => {
    try {
      const q = JSON.parse(body || "{}");
      const r = await act(q);
      const out: any = q.op === "snap" || q.op === "quit" || q.op === "tabs" || q.op === "wait" ? r : { did: r, check: await check(q.label ?? `${q.op} ${q.url ?? q.ref ?? q.key ?? q.to ?? ""} ${q.text ?? ""}`.trim()) };
      res.end(typeof out === "string" ? out : JSON.stringify(out ?? null));
    } catch (e) {
      appendFileSync(join(DIR, "log.jsonl"), JSON.stringify({ code: CODE, result: "action failed", error: (e as Error).message.slice(0, 200) }) + "\n");
      res.writeHead(500).end("ERR " + (e as Error).message);
    }
  });
}).listen(Number(process.env.LAB_PORT ?? 9601), "127.0.0.1", () => console.log("lab ready"));
