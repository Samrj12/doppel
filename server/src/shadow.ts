// EXPERIMENT: check the virtual tree (vtree.ts) against full reads during normal use.
// Runs after a snapshot has been returned and never affects a result. On only when the file
// ~/.doppel/shadow exists; writes ~/.doppel/shadow.jsonl.
//
// The log is about structure, not content: it holds the site's host, roles, and which field
// differed. Page text, values and addresses are never written.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AX, DomView, PROPS, VTree } from "./vtree";

const DIR = process.env.DOPPEL_SHADOW_DIR ?? join(homedir(), ".doppel");
const LOG = join(DIR, "shadow.jsonl");
export const shadowEnabled = (): boolean => existsSync(join(DIR, "shadow"));

let code = "";
const version = (): string => {
  try {
    code ||= createHash("sha1").update(readFileSync(fileURLToPath(new URL("./vtree.ts", import.meta.url)))).digest("hex").slice(0, 8);
  } catch {
    code = "bundled";
  }
  return code;
};

type Cdp = <T = any>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
interface Line {
  key: string; // element identity
  role: string;
  name: string;
  value: string;
  state: string;
}

// The exposed nodes in reading order, as comparable parts.
function linesOf(nodes: Iterable<AX>, rootId: string): Line[] {
  const by = new Map<string, AX>();
  for (const n of nodes) by.set(n.nodeId, n);
  const out: Line[] = [];
  const seen = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    const n = by.get(id);
    if (!n || seen.has(id)) continue;
    seen.add(id);
    const role = String(n.role?.value ?? "");
    if (role === "InlineTextBox") continue;
    if (!n.ignored && role !== "none" && role !== "generic") {
      const state = (n.properties ?? []).filter((p) => PROPS.has(p.name)).map((p) => `${p.name}=${String(p.value?.value)}`).sort().join(" ");
      out.push({ key: String(n.backendDOMNodeId ?? ""), role, name: String(n.name?.value ?? ""), value: String(n.value?.value ?? ""), state });
    }
    for (let i = (n.childIds?.length ?? 0) - 1; i >= 0; i--) stack.push(n.childIds![i]);
  }
  return out;
}
const same = (a: Line, b: Line): boolean => a.key === b.key && a.role === b.role && a.name === b.name && a.value === b.value && a.state === b.state;

// What differs, without saying what the page says.
function describe(ours: Line[], truth: Line[]): string[] {
  const O = new Map(ours.map((l) => [l.key, l]));
  const T = new Map(truth.map((l) => [l.key, l]));
  const kinds = new Map<string, number>();
  const note = (k: string) => kinds.set(k, (kinds.get(k) ?? 0) + 1);
  for (const [k, t] of T) {
    const o = O.get(k);
    if (!o) note(`missing ${t.role}`);
    else for (const f of ["role", "name", "value", "state"] as const) if (o[f] !== t[f]) note(`${t.role}: ${f}`);
  }
  for (const [k, o] of O) if (!T.has(k)) note(`left over ${o.role}`);
  if (!kinds.size) note("order");
  return [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k} x${n}`);
}

export class ShadowCheck {
  private tree: VTree | null = null;
  private running = false;
  private off = false;

  /** `moved` changes whenever the agent acts or the page navigates. */
  constructor(private cdp: Cdp, private moved: () => string, private host: () => Promise<string>) {}

  reset(): void {
    this.tree = null;
  }

  async run(): Promise<void> {
    if (this.running || this.off) return; // a skipped look is simply covered by the next one
    this.running = true;
    const rec: Record<string, unknown> = { at: new Date().toISOString(), code: version() };
    try {
      rec.host = await this.host();
      if (!this.tree) {
        const t = new VTree(this.cdp);
        await t.full();
        this.tree = t;
        return;
      }
      const tree = this.tree;
      const before = new Map(linesOf(tree.nodes.values(), tree.rootId).map((l) => [l.key, l]));
      for (let attempt = 1; attempt <= 3; attempt++) {
        const start = this.moved();
        const t0 = performance.now();
        const u = await tree.update();
        const t1 = performance.now();
        const full = await this.cdp<{ nodes: AX[] }>("Accessibility.getFullAXTree", {}, 30000);
        const t2 = performance.now();
        const [dom, focus] = [await DomView.take(this.cdp), await tree.focused()];
        const still = dom.same(tree.dom) && focus === tree.focus && this.moved() === start;
        const ours = linesOf(tree.nodes.values(), tree.rootId);
        const truth = linesOf(full.nodes, full.nodes[0].nodeId);
        const equal = ours.length === truth.length && ours.every((l, i) => same(l, truth[i]));
        if (!still && !equal) continue; // the page moved between the two reads: no verdict
        const changed = truth.filter((l) => !before.has(l.key) || !same(before.get(l.key)!, l)).length;
        Object.assign(rec, { result: equal ? "match" : "MISMATCH", mode: u.mode, why: u.why, dirty: u.dirty, reads: u.reads, changed, lines: truth.length, attempt, patchMs: Math.round(t1 - t0), fullMs: Math.round(t2 - t1) });
        if (!equal) {
          rec.diff = describe(ours, truth);
          this.tree = null; // start over from the truth
        }
        break;
      }
      rec.result ??= "moving";
    } catch (e) {
      const msg = (e as Error).message;
      this.tree = null;
      if (msg.includes("blocked by Doppel security policy")) {
        this.off = true;
        rec.result = "off: the extension needs a reload";
      } else {
        rec.result = "error"; // usually the tab closed or navigated away
        rec.why = msg.replace(/\d{4,}/g, "N").slice(0, 90); // our own or Chrome's wording, never page text
      }
    } finally {
      this.running = false;
      if (rec.result) {
        try {
          appendFileSync(LOG, JSON.stringify(rec) + "\n");
        } catch {
          /* the log is best effort */
        }
      }
    }
  }
}
