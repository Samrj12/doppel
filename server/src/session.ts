// A TabSession owns everything for ONE tab: its attach state, its [ref] -> node
// map, and all the per-tab operations (navigate, snapshot, click, type, ...).
// The SessionManager (Doppel, in tools.ts) holds a Map<tabId, TabSession> so we
// can drive many tabs at once without their state colliding.
//
// We deliberately never call Runtime.enable on the hot path (DOM / Accessibility /
// Page / Input only), so we don't trip the classic Runtime.enable CDP-detection
// leak. Runtime.evaluate is used ONLY in evalForDiagnostics (stealth self-check).

import { Bridge, CdpEvent } from "./bridge";

// AX roles worth surfacing to the agent as actionable targets.
const ACTIONABLE = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "listbox",
  "option",
]);

// Structural / container roles that have no useful box to click.
const STRUCTURAL = new Set([
  "RootWebArea",
  "WebArea",
  "none",
  "presentation",
  "generic",
  "InlineTextBox",
  "LineBreak",
]);

interface AXValue {
  value?: unknown;
}
interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  backendDOMNodeId?: number;
}

// Container roles that are named but never directly clickable (their child
// links/buttons are what matter). Dropped from non-interactive snapshots to cut
// noise on dense pages (e.g. a filter sidebar of list/heading facets).
const CONTAINER = new Set(["list", "listitem"]);
const DEFAULT_SNAPSHOT_LIMIT = 500;
const FRAME_MS = 24; // ~1.5 frames; poll cadence for the actionability loop

// Special (non-printable) keys, with the CDP fields Chromium expects.
const SPECIAL_KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
};

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// A box-model "content" quad is [x1,y1, x2,y2, x3,y3, x4,y4].
function quadsEqual(a: number[], b: number[]): boolean {
  for (let i = 0; i < 8; i++) if (Math.abs(a[i] - b[i]) > 0.5) return false;
  return true;
}
function quadCenter(q: number[]): { x: number; y: number } {
  return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
}
function quadBounds(q: number[]): { minX: number; minY: number; maxX: number; maxY: number } {
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}
// Is `inner` visually contained within `outer` (with 1px slack)? Used to treat a
// hit-test on a child node (e.g. a <span> inside a button) as hitting the target.
function boundsContain(outer: number[], inner: number[]): boolean {
  const o = quadBounds(outer);
  const i = quadBounds(inner);
  return i.minX >= o.minX - 1 && i.minY >= o.minY - 1 && i.maxX <= o.maxX + 1 && i.maxY <= o.maxY + 1;
}
// Area of a content quad (shoelace over its 4 corners). Used to pick the largest
// visible piece of a multi-quad (wrapped) element.
function quadArea(q: number[]): number {
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    a += xs[i] * ys[j] - xs[j] * ys[i];
  }
  return Math.abs(a) / 2;
}

export interface Point {
  x: number;
  y: number;
}

export class TabSession {
  readonly tabId: number;
  private bridge: Bridge;
  private snapshotMap = new Map<number, number>(); // ref -> backendDOMNodeId
  private attached = false;

  constructor(bridge: Bridge, tabId: number) {
    this.bridge = bridge;
    this.tabId = tabId;
  }

  /** Called by the manager when Chrome tears down this tab's debugger session. */
  markDetached(): void {
    this.attached = false;
  }

  /** Public entry the manager uses to attach eagerly when opening a tab. */
  async attach(): Promise<void> {
    await this.ensureAttached();
  }

  private async ensureAttached(): Promise<void> {
    if (this.attached) return;
    await this.bridge.attach(this.tabId);
    this.attached = true;
  }

  // Every CDP call is bound to THIS tab's id. The session never touches another tab.
  private cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    return this.bridge.cdp<T>(method, params, this.tabId, timeoutMs);
  }

  /** Resolve once a one-shot CDP event arrives for THIS tab. */
  private waitForEvent(method: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const onEvt = (m: CdpEvent) => {
        if (m.method !== method || m.tabId !== this.tabId) return;
        cleanup();
        resolve(m.params);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.bridge.off("cdpEvent", onEvt);
      };
      this.bridge.on("cdpEvent", onEvt);
    });
  }

  async navigate(url: string): Promise<{ url: string }> {
    await this.ensureAttached();
    await this.cdp("Page.enable");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.navigate", { url });
    await loaded;
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ url: string }> }>(
      "Page.getNavigationHistory"
    ).catch(() => null);
    const finalUrl = hist?.entries?.[hist.currentIndex]?.url ?? url;
    return { url: finalUrl };
  }

  // Back/forward by jumping to the adjacent navigation-history entry.
  private async historyGo(delta: number): Promise<{ url: string }> {
    await this.ensureAttached();
    await this.cdp("Page.enable");
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>(
      "Page.getNavigationHistory"
    );
    const target = hist.entries[hist.currentIndex + delta];
    if (!target) throw new Error(delta < 0 ? "no page to go back to" : "no page to go forward to");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.navigateToHistoryEntry", { entryId: target.id });
    await loaded;
    return { url: target.url };
  }

  async goBack(): Promise<{ url: string }> {
    return this.historyGo(-1);
  }

  async goForward(): Promise<{ url: string }> {
    return this.historyGo(1);
  }

  async reload(ignoreCache = false): Promise<{ url: string }> {
    await this.ensureAttached();
    await this.cdp("Page.enable");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.reload", { ignoreCache });
    await loaded;
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ url: string }> }>(
      "Page.getNavigationHistory"
    ).catch(() => null);
    return { url: hist?.entries?.[hist.currentIndex]?.url ?? "" };
  }

  async snapshot(
    opts: { interactive?: boolean; grep?: string; offset?: number; limit?: number } = {}
  ): Promise<string> {
    await this.ensureAttached();
    await this.cdp("DOM.enable").catch(() => undefined);
    await this.cdp("Accessibility.enable").catch(() => undefined);

    const { nodes } = await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {});
    this.snapshotMap.clear();

    // Pass 1: build candidates and assign STABLE refs over the whole filtered set,
    // so grep hits and page-2 elements keep clickable refs. interactive => only
    // actionable roles; otherwise named nodes too, minus container noise.
    const candidates: Array<{ line: string; hay: string }> = [];
    let ref = 0;
    for (const n of nodes) {
      if (n.ignored) continue;
      const role = n.role?.value as string | undefined;
      if (!role || STRUCTURAL.has(role)) continue;
      const name = typeof n.name?.value === "string" ? (n.name!.value as string).trim() : "";
      const value = typeof n.value?.value === "string" ? n.value.value : "";
      const isActionable = ACTIONABLE.has(role);
      if (opts.interactive) {
        if (!isActionable) continue;
      } else {
        if (!isActionable && !name) continue;
        if (!isActionable && CONTAINER.has(role)) continue;
      }
      if (n.backendDOMNodeId == null) continue;

      ref++;
      this.snapshotMap.set(ref, n.backendDOMNodeId);
      const valStr = value ? ` value=${JSON.stringify(value)}` : "";
      const named = name ? ` ${JSON.stringify(name)}` : "";
      candidates.push({ line: `[${ref}] ${role}${named}${valStr}`, hay: `${role} ${name} ${value}` });
    }

    // Pass 2: grep (regex, case-insensitive; falls back to substring on bad pattern).
    let filtered = candidates;
    if (opts.grep) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(opts.grep, "i");
      } catch {
        re = null;
      }
      const lower = opts.grep.toLowerCase();
      filtered = candidates.filter((c) => (re ? re.test(c.hay) : c.hay.toLowerCase().includes(lower)));
    }

    // Pass 3: paginate (offset + limit are view-only; refs already stable).
    const total = filtered.length;
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const limit = Math.max(1, Math.floor(opts.limit ?? DEFAULT_SNAPSHOT_LIMIT));
    const page = filtered.slice(offset, offset + limit);

    if (!page.length) {
      if (total === 0) {
        return opts.grep ? `(no elements match grep ${JSON.stringify(opts.grep)})` : "(no actionable elements found)";
      }
      return `(offset ${offset} is past the ${total} matching elements)`;
    }

    const shownEnd = offset + page.length;
    let header = "";
    if (offset > 0 || shownEnd < total) {
      const more = shownEnd < total ? ` - ${total - shownEnd} more, raise offset to page` : "";
      const qual = `${opts.grep ? ` matching ${JSON.stringify(opts.grep)}` : ""}${opts.interactive ? " (interactive)" : ""}`;
      header = `showing ${offset + 1}-${shownEnd} of ${total}${qual}${more}\n`;
    }
    return header + page.map((c) => c.line).join("\n");
  }

  private requireRef(ref: number): number {
    const id = this.snapshotMap.get(ref);
    if (id == null) throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    return id;
  }

  // --- Actionability engine -------------------------------------------------

  // Resolve the element's click geometry. Prefer DOM.getContentQuads: an element
  // wrapped across lines has several quads, and the bounding-box center can fall
  // in the gap between them and miss. Pick the largest visible quad. Fall back to
  // the box model's single content quad.
  private async resolveQuad(backendNodeId: number): Promise<number[] | null> {
    const cq = await this.cdp<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId }, 3000).catch(() => null);
    if (cq?.quads?.length) {
      let best: number[] | null = null;
      let bestArea = 0;
      for (const q of cq.quads) {
        if (q.length < 8) continue;
        const area = quadArea(q);
        if (area > bestArea) {
          bestArea = area;
          best = q;
        }
      }
      if (best && bestArea >= 1) return best;
    }
    const box = await this.cdp<{ model?: { content: number[]; width: number; height: number } }>(
      "DOM.getBoxModel",
      { backendNodeId },
      3000
    ).catch(() => null);
    if (box?.model && box.model.width > 0 && box.model.height > 0) return box.model.content;
    return null;
  }

  // Wait until the element is genuinely interactable, then return its click
  // point. All checks are CDP-side reads (invisible to the page): geometry for
  // attached+visible+stable, and a hit-test for "is this pixel actually us".
  private async waitActionable(backendNodeId: number, timeoutMs = 5000): Promise<Point> {
    const deadline = Date.now() + timeoutMs;
    await this.cdp("DOM.enable").catch(() => undefined);

    let lastQuad: number[] | null = null;
    let stableHits = 0;
    let reason = "element not found";

    while (Date.now() < deadline) {
      await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 3000).catch(() => undefined);

      // attached + visible? (content quads preferred, box model fallback)
      const quad = await this.resolveQuad(backendNodeId);
      if (!quad) {
        reason = "not visible (no box)";
        stableHits = 0;
        lastQuad = null;
        await delay(FRAME_MS);
        continue;
      }

      // stable? (bounding box unchanged across consecutive samples)
      if (lastQuad && quadsEqual(lastQuad, quad)) stableHits++;
      else stableHits = 0;
      lastQuad = quad;
      if (stableHits < 1) {
        reason = "not stable (still moving/animating)";
        await delay(FRAME_MS);
        continue;
      }

      const { x, y } = quadCenter(quad);

      // hit-testable? (clicking the center lands on us, not an overlay)
      if (!(await this.isHittable(backendNodeId, x, y, quad))) {
        reason = "covered by another element";
        await delay(FRAME_MS);
        continue;
      }

      return { x, y };
    }
    throw new Error(`element [backendNodeId ${backendNodeId}] not actionable within ${timeoutMs}ms (${reason})`);
  }

  private async isHittable(targetId: number, x: number, y: number, targetQuad: number[]): Promise<boolean> {
    const hit = await this.cdp<{ backendNodeId?: number }>(
      "DOM.getNodeForLocation",
      { x: Math.round(x), y: Math.round(y) },
      3000
    ).catch(() => null);
    if (!hit?.backendNodeId) return false;
    if (hit.backendNodeId === targetId) return true;
    // Topmost node is something else: tolerate it only if it sits inside our box
    // (a descendant like a <span> in a button still routes the click to us).
    const hitBox = await this.cdp<{ model?: { content: number[] } }>(
      "DOM.getBoxModel",
      { backendNodeId: hit.backendNodeId },
      3000
    ).catch(() => null);
    if (hitBox?.model?.content) return boundsContain(targetQuad, hitBox.model.content);
    return false;
  }

  private async dispatchClick(x: number, y: number): Promise<void> {
    // NOTE: the FIRST input to a freshly-opened background (active:false) tab can
    // stall ~5s (Chrome render-throttle warmup). Generous timeout absorbs that
    // one-time cost; it's a ceiling, warm clicks return in single-digit ms. The
    // real warmup fix (pre-warm on open) is on the optimization list.
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 12000);
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, 12000);
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 1, clickCount: 1 }, 12000);
  }

  async click(ref: number): Promise<{ clicked: number; x: number; y: number }> {
    await this.ensureAttached();
    const backendNodeId = this.requireRef(ref);
    const { x, y } = await this.waitActionable(backendNodeId);
    await this.dispatchClick(x, y);
    return { clicked: ref, x, y };
  }

  async type(ref: number, text: string): Promise<{ typed: number }> {
    await this.ensureAttached();
    const backendNodeId = this.requireRef(ref);
    // Focus via a trusted click at the (actionability-verified) center, then
    // insert the whole string in one trusted op (fires a trusted input event,
    // so React/controlled inputs update; can't hang/half-fill mid-string).
    const { x, y } = await this.waitActionable(backendNodeId);
    await this.dispatchClick(x, y);
    await this.cdp("Input.insertText", { text }, 5000);
    return { typed: [...text].length };
  }

  async pressKey(name: string): Promise<{ key: string }> {
    await this.ensureAttached();
    const k = SPECIAL_KEYS[name];
    if (!k) {
      throw new Error(`unsupported key '${name}'. Supported: ${Object.keys(SPECIAL_KEYS).join(", ")}`);
    }
    const base: Record<string, unknown> = {
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      nativeVirtualKeyCode: k.keyCode,
      ...(k.text ? { text: k.text } : {}),
    };
    await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", ...base }, 5000);
    await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base }, 5000);
    return { key: name };
  }

  async hover(ref: number): Promise<{ hovered: number; x: number; y: number }> {
    await this.ensureAttached();
    const backendNodeId = this.requireRef(ref);
    const { x, y } = await this.waitActionable(backendNodeId);
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 12000);
    return { hovered: ref, x, y };
  }

  // Poll the accessibility tree until `text` appears (or timeout). AX names cover
  // most visible text, so this avoids injecting page JS. Returns whether it showed.
  async waitForText(text: string, timeoutMs = 10000): Promise<boolean> {
    await this.ensureAttached();
    await this.cdp("Accessibility.enable").catch(() => undefined);
    const needle = text.toLowerCase();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tree = await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}).catch(() => null);
      if (tree?.nodes) {
        for (const n of tree.nodes) {
          const name = typeof n.name?.value === "string" ? n.name.value.toLowerCase() : "";
          const val = typeof n.value?.value === "string" ? n.value.value.toLowerCase() : "";
          if (name.includes(needle) || val.includes(needle)) return true;
        }
      }
      await delay(200);
    }
    return false;
  }

  async screenshot(
    opts: { fullPage?: boolean; format?: "png" | "jpeg" | "webp"; quality?: number } = {}
  ): Promise<{ data: string; format: "png" | "jpeg" | "webp" }> {
    await this.ensureAttached();
    const format = opts.format ?? "png";
    const params: Record<string, unknown> = { format, captureBeyondViewport: !!opts.fullPage };
    if ((format === "jpeg" || format === "webp") && opts.quality != null) {
      params.quality = Math.max(0, Math.min(100, Math.round(opts.quality)));
    }
    const r = await this.cdp<{ data: string }>("Page.captureScreenshot", params, 15000);
    return { data: r.data, format };
  }

  /** Diagnostics only (stealth self-check). NOT used by the snapshot/click hot path. */
  async evalForDiagnostics(expression: string): Promise<unknown> {
    await this.ensureAttached();
    const r = await this.cdp<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    return r?.result?.value;
  }
}
