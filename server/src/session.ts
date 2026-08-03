// A TabSession owns everything for ONE tab: its attach state, its [ref] -> node
// map, and all the per-tab operations (navigate, snapshot, click, type, ...).
// The SessionManager (Doppel, in tools.ts) holds a Map<tabId, TabSession> so we
// can drive many tabs at once without their state colliding.
//
// We deliberately never call Runtime.enable on the hot path (DOM / Accessibility /
// Page / Input only), so we don't trip the classic Runtime.enable CDP-detection
// leak. Runtime.evaluate is used ONLY in evalForDiagnostics (stealth self-check).

import { Bridge, CdpEvent } from "./bridge";
import { TabCapture, NetFilter, ConsoleFilter } from "./capture";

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
  "spinbutton",
  "ColorWell",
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
  value?: string | boolean | number;
}
interface AXProperty {
  name: string;
  value?: AXValue;
}
interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

// Roles that meaningfully GROUP actionable elements; shown (ref-less) as context
// lines so the agent sees which controls belong together (e.g. radios in a
// radiogroup, fields in a form). Pure wrapper roles (generic/none) stay collapsed.
const GROUPING = new Set([
  "radiogroup", "group", "list", "listitem", "table", "row", "rowgroup", "grid",
  "gridcell", "menu", "menubar", "tablist", "toolbar", "listbox", "tree", "treegrid",
  "tabpanel", "form", "search", "navigation", "main", "region", "dialog", "alertdialog",
  "article", "banner", "contentinfo", "complementary", "figure", "feed",
]);
// Pure-text roles. A text node that just repeats a neighbouring control's name is
// noise (the control already carries the name), so it gets deduped out.
const TEXT_ROLES = new Set(["StaticText", "text", "LineBreak", "caption"]);
const DEFAULT_SNAPSHOT_LIMIT = 500;
const FRAME_MS = 24; // ~1.5 frames; poll cadence for the actionability loop
const EAGER_BODY_CAP = 262144; // 256KB: max size to eagerly cache an XHR/Fetch response body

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
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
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

// Minimal shape of a CDP DOM.Node, for walking a target's subtree (ids + kids +
// pseudo-elements). ::before/::after own the pixels they paint (e.g. an icon-font
// glyph) but hang off a separate `pseudoElements` array, not `children`.
interface CdpNode {
  backendNodeId?: number;
  nodeName?: string;
  attributes?: string[];
  children?: CdpNode[];
  pseudoElements?: CdpNode[];
}

// Axis-aligned quad covering ALL of an element's content quads (its full extent).
function unionQuad(quads: number[][]): number[] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const q of quads) {
    const b = quadBounds(q);
    minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY);
  }
  return [minX, minY, maxX, minY, maxX, maxY, minX, maxY];
}
// Probe points inside a quad: its center, then points pulled `t` of the way from
// the center toward each corner. Lets a thin or partly-occluded element still
// offer a pixel it genuinely owns, instead of betting everything on the center.
function quadProbePoints(q: number[], t: number): Point[] {
  const c = quadCenter(q);
  const pts: Point[] = [c];
  for (let i = 0; i < 8; i += 2) pts.push({ x: c.x + (q[i] - c.x) * t, y: c.y + (q[i + 1] - c.y) * t });
  return pts;
}
// Flat CDP attributes array [name,value,name,value,...] -> lower-cased map.
function attrMap(attrs: string[] | undefined): Record<string, string> {
  const m: Record<string, string> = {};
  if (attrs) for (let i = 0; i + 1 < attrs.length; i += 2) m[attrs[i].toLowerCase()] = attrs[i + 1];
  return m;
}
// Is this node a clickable control? Used to decide whether an element that fully
// covers our target is a legit click proxy (its own <a>/<button>) vs a real
// blocker (a modal/banner div). Tag-based, with input-type and ARIA-role fallbacks.
function isClickableNode(nodeName: string, attrs: Record<string, string>): boolean {
  const tag = nodeName.toLowerCase();
  if (tag === "a" || tag === "button" || tag === "select" || tag === "textarea") return true;
  if (tag === "input") return ["submit", "button", "image", "checkbox", "radio", "reset"].includes((attrs["type"] || "text").toLowerCase());
  return ["button", "link", "menuitem", "menuitemcheckbox", "tab", "checkbox", "radio", "option"].includes((attrs["role"] || "").toLowerCase());
}
// Short label for an occluding node so a "covered by ..." error names a real thing.
function nodeLabel(nodeName: string, attrs: Record<string, string>): string {
  const tag = nodeName.toLowerCase();
  const hint = attrs["aria-label"] || attrs["role"] || attrs["type"] || attrs["id"] || (attrs["class"] || "").split(/\s+/)[0] || "";
  return hint ? `<${tag}> ${hint}` : `<${tag}>`;
}

// --- Snapshot rendering (pure functions; unit-testable without a browser) ----

interface RenderItem {
  depth: number;
  role: string;
  name: string;
  ref?: number;
  flags: string;
  value: string;
}

function axText(v: AXValue | undefined): string {
  return v && typeof v.value === "string" ? v.value : "";
}

// Count the actionable (ref-worthy) nodes in a raw AX tree. Used as a cheap stability
// signal: while late hydration is still adding controls, this keeps changing.
function countActionable(nodes: AXNode[]): number {
  let n = 0;
  for (const node of nodes) if (!node.ignored && ACTIONABLE.has(axText(node.role))) n++;
  return n;
}

// Tier-1 element STATE, read straight from the AX properties already in the tree
// (free; no extra CDP calls). Raw DOM attributes (type=, href=) are NOT in the AX
// tree - those need DOMSnapshot.captureSnapshot, a next-extension-version add.
function flagsOf(node: AXNode): string {
  const props = node.properties || [];
  const get = (n: string): unknown => props.find((p) => p.name === n)?.value?.value;
  const out: string[] = [];
  if (get("disabled") === true || get("disabled") === "true") out.push("disabled");
  const checked = get("checked");
  if (checked === true || checked === "true") out.push("checked");
  else if (checked === "mixed") out.push("checked=mixed");
  const expanded = get("expanded");
  if (expanded === true || expanded === "true") out.push("expanded");
  else if (expanded === false || expanded === "false") out.push("collapsed");
  if (get("selected") === true || get("selected") === "true") out.push("selected");
  if (get("required") === true || get("required") === "true") out.push("required");
  if (get("readonly") === true || get("readonly") === "true") out.push("readonly");
  const invalid = get("invalid");
  if (invalid && invalid !== "false") out.push("invalid");
  if (get("pressed") === true || get("pressed") === "true") out.push("pressed");
  return out.length ? " " + out.join(" ") : "";
}

// Turn the flat AX node list into an indented tree: actionable elements (each
// with a [ref]) nested under the named containers that group them. Structural
// wrappers collapse (their children take their slot); only actionable nodes get
// a ref. interactive=true keeps only branches that contain actionables; otherwise
// named text/headings stay visible too. Populates refMap (ref -> backendDOMNodeId).
export function buildSnapshotTree(
  nodes: AXNode[],
  opts: { interactive?: boolean; grep?: string; offset?: number; limit?: number; withinBackendId?: number; withinRole?: string },
  refMap: Map<number, number>
): string {
  const byId = new Map<string, AXNode>();
  const childSet = new Set<string>();
  for (const n of nodes) {
    byId.set(n.nodeId, n);
    for (const c of n.childIds || []) childSet.add(c);
  }
  const roots = nodes.filter((n) => !childSet.has(n.nodeId));
  const interactive = !!opts.interactive;

  let ref = 0;
  const visited = new Set<string>();

  // DFS returning render items at depths RELATIVE to this subtree (root at 0),
  // plus how many actionable elements the subtree contains. A kept node pushes
  // its children one level deeper; a collapsed/dropped node lets its children
  // rise into its slot (depth unchanged).
  function build(nodeId: string): { items: RenderItem[]; actionable: number } {
    if (visited.has(nodeId)) return { items: [], actionable: 0 };
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return { items: [], actionable: 0 };

    const built = (node.childIds || []).map(build);
    const childItems = built.flatMap((c) => c.items);
    const childAct = built.reduce((s, c) => s + c.actionable, 0);
    const deeper = (items: RenderItem[]) => items.map((it) => ({ ...it, depth: it.depth + 1 }));

    const roleStr = axText(node.role);
    const name = axText(node.name).trim();
    const value = axText(node.value);

    // Collapse: ignored nodes and structural wrappers contribute only children.
    if (node.ignored || !roleStr || STRUCTURAL.has(roleStr)) {
      return { items: childItems, actionable: childAct };
    }

    if (ACTIONABLE.has(roleStr)) {
      const self: RenderItem = { depth: 0, role: roleStr, name, flags: flagsOf(node), value };
      if (node.backendDOMNodeId != null) {
        ref++;
        refMap.set(ref, node.backendDOMNodeId);
        self.ref = ref;
      }
      return { items: [self, ...deeper(childItems)], actionable: 1 + childAct };
    }

    // Context node (no ref): grouping containers that actually bracket actionables,
    // and - non-interactive only - any named node, so page text/headings stay visible.
    let showContext = false;
    if (GROUPING.has(roleStr)) showContext = childAct >= 2 || (!!name && childAct >= 1);
    if (!interactive && !showContext && name) showContext = true;

    if (showContext) {
      const self: RenderItem = { depth: 0, role: roleStr, name, flags: flagsOf(node), value };
      return { items: [self, ...deeper(childItems)], actionable: childAct };
    }
    return { items: childItems, actionable: childAct }; // drop self; children rise
  }

  let items: RenderItem[] = [];
  if (opts.withinBackendId != null) {
    // Scope to one element's subtree via its backend id.
    const target = nodes.find((n) => n.backendDOMNodeId === opts.withinBackendId);
    if (!target) return "(within: that element is not on the current page - take a fresh snapshot)";
    items = build(target.nodeId).items;
  } else if (opts.withinRole) {
    // Scope to region(s) matching a role (e.g. "dialog", "form", "navigation").
    const wr = opts.withinRole.toLowerCase();
    const targets = nodes.filter((n) => axText(n.role).toLowerCase() === wr);
    if (!targets.length) return `(within: no "${opts.withinRole}" region on the current page)`;
    for (const t of targets) items = items.concat(build(t.nodeId).items);
  } else {
    for (const r of roots) items = items.concat(build(r.nodeId).items);
  }

  // Dedup: drop a pure-text node whose name just repeats its parent or an
  // adjacent control (e.g. a button's own "Submit" text, or a field's label
  // sitting next to the input that already carries that name). Genuine
  // standalone paragraphs - with no matching neighbour - stay.
  {
    const stack: number[] = [];
    const drop: boolean[] = new Array(items.length).fill(false);
    for (let i = 0; i < items.length; i++) {
      while (stack.length && items[stack[stack.length - 1]].depth >= items[i].depth) stack.pop();
      const it = items[i];
      if (TEXT_ROLES.has(it.role) && it.ref == null && it.name) {
        const n = it.name.toLowerCase();
        const dup = (o: RenderItem | undefined) => !!o && o.name.toLowerCase() === n;
        const parent = stack.length ? items[stack[stack.length - 1]] : undefined;
        const prev = items[i - 1];
        const next = items[i + 1];
        if (dup(parent) || (prev?.ref != null && dup(prev)) || (next?.ref != null && dup(next))) drop[i] = true;
      }
      stack.push(i);
    }
    items = items.filter((_, i) => !drop[i]);
  }

  const render = (it: RenderItem): string => {
    const indent = "  ".repeat(it.depth);
    const nm = it.name ? ` ${JSON.stringify(it.name)}` : "";
    const rf = it.ref != null ? ` [${it.ref}]` : "";
    const vl = it.value ? ` value=${JSON.stringify(it.value)}` : "";
    return `${indent}${it.role}${nm}${rf}${vl}${it.flags}`;
  };
  const hay = (it: RenderItem): string => {
    // Include the printed `"name"` form too, so a pattern written against the
    // rendered line (e.g. `button "S"`) matches, not only the bare name (`S`).
    const q = it.name ? ` ${JSON.stringify(it.name)}` : "";
    return `${it.role}${q} ${it.name} ${it.value}${it.flags}`;
  };

  // grep: keep matching items PLUS their ancestor chain (so a hit shows its group
  // path, not a context-less line). Ancestors come from a running depth stack.
  let kept = items;
  if (opts.grep) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(opts.grep, "i");
    } catch {
      re = null;
    }
    const lower = opts.grep.toLowerCase();
    const matches = (it: RenderItem) => (re ? re.test(hay(it)) : hay(it).toLowerCase().includes(lower));
    const include = new Array(items.length).fill(false);
    const stack: number[] = [];
    for (let i = 0; i < items.length; i++) {
      while (stack.length && items[stack[stack.length - 1]].depth >= items[i].depth) stack.pop();
      if (matches(items[i])) {
        include[i] = true;
        for (const a of stack) include[a] = true;
      }
      stack.push(i);
    }
    kept = items.filter((_, i) => include[i]);
  }

  const total = kept.length;
  if (total === 0) {
    return opts.grep ? `(no elements match grep ${JSON.stringify(opts.grep)})` : "(no actionable elements found)";
  }
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(1, Math.floor(opts.limit ?? DEFAULT_SNAPSHOT_LIMIT));
  const page = kept.slice(offset, offset + limit);
  if (!page.length) return `(offset ${offset} is past the ${total} matching elements)`;

  const shownEnd = offset + page.length;
  let header = "";
  if (offset > 0 || shownEnd < total) {
    const more = shownEnd < total ? ` - ${total - shownEnd} more, raise offset to page` : "";
    const qual = `${opts.grep ? ` matching ${JSON.stringify(opts.grep)}` : ""}${interactive ? " (interactive)" : ""}`;
    header = `showing ${offset + 1}-${shownEnd} of ${total}${qual}${more}\n`;
  }
  return header + page.map(render).join("\n");
}

export class TabSession {
  readonly tabId: number;
  private bridge: Bridge;
  private snapshotMap = new Map<number, number>(); // ref -> backendDOMNodeId
  private attached = false;
  private capture = new TabCapture(); // buffered network + console for THIS tab
  private onCdpEvt: ((m: CdpEvent) => void) | null = null; // persistent capture listener
  private runtimeConsole = false; // Tier-2 full page console (Runtime.enable) opt-in

  constructor(bridge: Bridge, tabId: number) {
    this.bridge = bridge;
    this.tabId = tabId;
  }

  /** Called by the manager when Chrome tears down this tab's debugger session. */
  markDetached(): void {
    this.attached = false;
    this.runtimeConsole = false;
    if (this.onCdpEvt) {
      this.bridge.off("cdpEvent", this.onCdpEvt);
      this.onCdpEvt = null;
    }
  }

  /** Public entry the manager uses to attach eagerly when opening a tab. */
  async attach(): Promise<void> {
    await this.ensureAttached();
  }

  private async ensureAttached(): Promise<void> {
    if (this.attached) return;
    await this.bridge.attach(this.tabId);
    this.attached = true;
    // Doppel's tabs open active:false (no focus steal), but Chrome occlusion-
    // throttles a backgrounded tab: it stops compositing, so synthetic input
    // (Input.dispatch*) doesn't hit-test and clicks/types silently no-op (CDP
    // devtools-protocol#89). Emulating focus makes the renderer treat the tab as
    // focused/active so trusted input lands, WITHOUT bringing it to front - the
    // same trick Playwright/Puppeteer use for backgrounded pages. Best-effort:
    // older extensions don't allowlist it, in which case this no-ops.
    await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000).catch(() => undefined);
    await this.startCapture();
  }

  // Enable read-only Network + Log capture on attach (both stealth-safe, no
  // Runtime.enable) and subscribe to this tab's CDP event stream to buffer it.
  // Retroactive by design: the agent can ask what the page already did.
  private async startCapture(): Promise<void> {
    if (this.onCdpEvt) return;
    this.onCdpEvt = (m: CdpEvent) => {
      if (m.tabId !== this.tabId) return;
      const method = m.method;
      if (method.startsWith("Network.")) {
        const { finished, xhr } = this.capture.ingestNetwork(method, m.params);
        if (finished && xhr && this.capture.eligibleEagerBody(finished, EAGER_BODY_CAP)) void this.fetchBody(finished);
      } else if (method === "Log.entryAdded") {
        this.capture.ingestLog(m.params);
      } else if (method === "Runtime.consoleAPICalled") {
        this.capture.ingestRuntimeConsole(m.params);
      } else if (method === "Runtime.exceptionThrown") {
        this.capture.ingestRuntimeException(m.params);
      }
    };
    this.bridge.on("cdpEvent", this.onCdpEvt);
    await this.cdp("Network.enable", { maxTotalBufferSize: 5_000_000, maxResourceBufferSize: 3_000_000 }, 3000).catch(() => undefined);
    await this.cdp("Log.enable", {}, 3000).catch(() => undefined);
  }

  // Fetch + cache a response body (eagerly for XHR/Fetch on finish, or lazily on a
  // detail request). Records the attempt even on failure so we don't retry forever
  // and the detail view can say the body was evicted.
  private async fetchBody(requestId: string): Promise<void> {
    const r = await this.cdp<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId }, 5000).catch(() => null);
    this.capture.setBody(requestId, r ? { text: r.body, base64: r.base64Encoded } : null);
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

  async navigate(url: string): Promise<{ url: string; title?: string }> {
    await this.ensureAttached();
    this.capture.bumpAction();
    await this.cdp("Page.enable");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.navigate", { url });
    await loaded;
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ url: string; title?: string }> }>(
      "Page.getNavigationHistory"
    ).catch(() => null);
    const entry = hist?.entries?.[hist.currentIndex];
    const finalUrl = entry?.url ?? url;
    // The final URL after any redirect must still be web; if not, return to
    // about:blank rather than staying on it.
    if (!/^https?:\/\//i.test(finalUrl) && finalUrl !== "about:blank") {
      await this.cdp("Page.navigate", { url: "about:blank" }).catch(() => undefined);
      throw new Error("navigation blocked: landed on a non-web URL after redirect");
    }
    return { url: finalUrl, title: entry?.title };
  }

  // Back/forward by jumping to the adjacent navigation-history entry.
  private async historyGo(delta: number): Promise<{ url: string; title?: string }> {
    await this.ensureAttached();
    await this.cdp("Page.enable");
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ id: number; url: string; title?: string }> }>(
      "Page.getNavigationHistory"
    );
    const target = hist.entries[hist.currentIndex + delta];
    if (!target) throw new Error(delta < 0 ? "no page to go back to" : "no page to go forward to");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.navigateToHistoryEntry", { entryId: target.id });
    await loaded;
    return { url: target.url, title: target.title };
  }

  async goBack(): Promise<{ url: string; title?: string }> {
    return this.historyGo(-1);
  }

  async goForward(): Promise<{ url: string; title?: string }> {
    return this.historyGo(1);
  }

  async reload(ignoreCache = false): Promise<{ url: string; title?: string }> {
    await this.ensureAttached();
    await this.cdp("Page.enable");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.cdp("Page.reload", { ignoreCache });
    await loaded;
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ url: string; title?: string }> }>(
      "Page.getNavigationHistory"
    ).catch(() => null);
    const entry = hist?.entries?.[hist.currentIndex];
    return { url: entry?.url ?? "", title: entry?.title };
  }

  async snapshot(
    opts: { interactive?: boolean; grep?: string; offset?: number; limit?: number; within?: number | string; settle?: boolean } = {}
  ): Promise<string> {
    await this.ensureAttached();
    await this.cdp("DOM.enable").catch(() => undefined);
    await this.cdp("Accessibility.enable").catch(() => undefined);

    // `within` scopes the snapshot: a ref (number) to that element's subtree, or a
    // container role (string) like "dialog"/"form". A ref is resolved to its backend
    // id before the ref map is cleared for this snapshot.
    const withinRole = typeof opts.within === "string" ? opts.within : undefined;
    const withinBackendId = typeof opts.within === "number" ? this.requireRef(opts.within) : undefined;

    // After an action the tree can still be hydrating. When asked to settle, wait ONLY
    // while the actionable set is still changing (the same stability idiom the click
    // gate uses), capped so a chatty page never blocks; a standalone snapshot reads once.
    let nodes: AXNode[];
    let settling = false;
    if (opts.settle) {
      const s = await this.settledAXTree();
      nodes = s.nodes;
      settling = s.settling;
    } else {
      nodes = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {})).nodes;
    }

    this.snapshotMap.clear();
    const tree = buildSnapshotTree(
      nodes,
      { interactive: opts.interactive, grep: opts.grep, offset: opts.offset, limit: opts.limit, withinBackendId, withinRole },
      this.snapshotMap
    );
    return settling
      ? `${tree}\n\n(page still settling; if an expected control is missing, doppel_wait_for it or re-snapshot.)`
      : tree;
  }

  // Read the AX tree, waiting only while its actionable-element count is still changing
  // (late-hydrating islands), capped. settling=true means it was still changing at the cap.
  private async settledAXTree(): Promise<{ nodes: AXNode[]; settling: boolean }> {
    const deadline = Date.now() + 1000;
    let prev = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {})).nodes;
    let prevCount = countActionable(prev);
    while (Date.now() < deadline) {
      await delay(120);
      const next = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {})).nodes;
      const nextCount = countActionable(next);
      if (nextCount === prevCount) return { nodes: next, settling: false };
      prev = next;
      prevCount = nextCount;
    }
    return { nodes: prev, settling: true };
  }

  private requireRef(ref: number): number {
    const id = this.snapshotMap.get(ref);
    if (id == null) throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    return id;
  }

  // --- Actionability engine -------------------------------------------------

  // Resolve ALL of the element's content quads (a line-wrapped element has one per
  // line), largest first. Falls back to the box model's single content quad. We
  // keep every quad so the hit-test can probe multiple real pixels of the element.
  private async resolveQuads(backendNodeId: number): Promise<number[][] | null> {
    const cq = await this.cdp<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId }, 3000).catch(() => null);
    const quads = (cq?.quads ?? []).filter((q) => q.length >= 8 && quadArea(q) >= 1);
    if (quads.length) return quads.sort((a, b) => quadArea(b) - quadArea(a));
    const box = await this.cdp<{ model?: { content: number[]; width: number; height: number } }>(
      "DOM.getBoxModel",
      { backendNodeId },
      3000
    ).catch(() => null);
    if (box?.model && box.model.width > 0 && box.model.height > 0) return [box.model.content];
    return null;
  }

  // Wait until the element is genuinely interactable, then return its viewport
  // click point. All checks are CDP-side reads (invisible to the page): geometry
  // for attached+visible+stable, and a hit-test for "is this pixel actually us".
  private async waitActionable(backendNodeId: number, timeoutMs = 5000): Promise<Point> {
    const deadline = Date.now() + timeoutMs;
    await this.cdp("DOM.enable").catch(() => undefined);

    let lastQuad: number[] | null = null;
    let stableHits = 0;
    let reason = "element not found";
    let vp: { w: number; h: number } | null = null; // viewport size; cached, refreshed if off-screen
    let needScroll = true;                           // scroll into view on entry, then only if off-screen
    const owned: { set: Set<number> | null } = { set: null }; // target subtree; resolved at most once
    let idle = 0;                                    // consecutive non-actionable results, for backoff

    while (Date.now() < deadline) {
      if (needScroll) {
        await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 3000).catch(() => undefined);
        needScroll = false;
      }

      // attached + visible? (content quads preferred, box model fallback)
      const quads = await this.resolveQuads(backendNodeId);
      if (!quads) {
        reason = "not visible";
        stableHits = 0;
        lastQuad = null;
        await delay(FRAME_MS);
        continue;
      }

      // stable? (largest quad unchanged across consecutive samples)
      const largest = quads[0];
      if (lastQuad && quadsEqual(lastQuad, largest)) stableHits++;
      else stableHits = 0;
      lastQuad = largest;
      if (stableHits < 1) {
        reason = "not stable";
        await delay(FRAME_MS);
        continue;
      }

      // Content quads are viewport-relative (like getBoundingClientRect) - the same
      // space as the hit-test and the click dispatch - so there is NO coordinate
      // transform. getLayoutMetrics is used ONLY for the visible-viewport bounds, to
      // reject probes that fell off-screen. Cached; refreshed only if we go off-screen.
      if (!vp) vp = (await this.viewportMetrics()) ?? { w: Infinity, h: Infinity };

      const found = await this.findClickPoint(backendNodeId, quads, vp, owned);
      // A control mid-async-update (e.g. a cart stepper that briefly toggles its own
      // aria-disabled while it PATCHes) is geometrically stable and hit-testable, yet
      // silently absorbs clicks. Require it to be enabled too, so a rapid same-target
      // burst doesn't fire into that dead window.
      if (found.point && (await this.isEnabled(backendNodeId))) return found.point;

      if (found.point) {
        reason = "disabled";
      } else if (found.offscreen) {
        reason = "off-viewport";
        needScroll = true; // not in the visible area: scroll again + refresh metrics next pass
        vp = null;
      } else {
        reason = found.covered ? `covered by ${found.covered}` : "covered";
      }
      idle++;
      await delay(Math.min(300, 60 * 1.5 ** (idle - 1))); // capped backoff while non-actionable
    }
    throw new Error(`element [backendNodeId ${backendNodeId}] not actionable within ${timeoutMs}ms (${reason})`);
  }

  // Decide WHERE, or WHETHER, to click. Probe several points the element owns; the
  // first whose topmost node is the target (or a descendant, whose click bubbles up
  // to us) is the click point. No area-ratio guessing: we click a pixel the browser
  // confirms belongs to us. If every owned pixel is occluded, accept ONLY when the
  // covering node is itself a clickable control that fully wraps us (Amazon's
  // transparent <input type=submit> over its button, a full-card <a> over a result
  // title): clicking it does the same thing. Any other cover (a modal, a banner) is
  // a real block, reported by tag so the failure names a real element.
  private async findClickPoint(
    targetId: number,
    quads: number[][],
    vp: { w: number; h: number },
    owned: { set: Set<number> | null }
  ): Promise<{ point?: Point; covered?: string; offscreen?: boolean }> {
    const extent = unionQuad(quads);
    const candidates = quadProbePoints(quads[0], 0.5);
    if (quads[1]) candidates.push(quadCenter(quads[1]));

    let onScreen = false; // did any probe land inside the visible viewport at all?
    let cover: { id: number; box: number[] | null } | null = null;
    for (const p of candidates) {
      const x = Math.round(p.x); // quads are already viewport-relative; use directly
      const y = Math.round(p.y);
      if (x < 0 || y < 0 || x > vp.w || y > vp.h) continue; // off the visible viewport
      onScreen = true;
      const hit = await this.cdp<{ backendNodeId?: number }>("DOM.getNodeForLocation", { x, y }, 3000).catch(() => null);
      if (!hit?.backendNodeId) continue;
      if (hit.backendNodeId === targetId) return { point: { x, y } }; // direct hit: no lookup
      // Else: is the hit inside our subtree (a descendant whose box can be LARGER
      // than the <a>'s own quad)? A DOM fact. Resolve the subtree once, memoized.
      if (!owned.set) owned.set = await this.subtreeIds(targetId);
      if (owned.set.has(hit.backendNodeId)) return { point: { x, y } };
      if (!cover) cover = { id: hit.backendNodeId, box: await this.boxOf(hit.backendNodeId) };
    }

    // No pixel of ours was on screen -> the element isn't scrolled into view (distinct
    // from being occluded), so the caller can scroll again and report it truthfully.
    if (!onScreen) return { offscreen: true };

    // Nothing we own is exposed. Is the thing on top a clickable control that
    // wraps us? Then clicking it is the intended action; otherwise it's a real block.
    if (cover) {
      const d = await this.nodeDescriptor(cover.id);
      const wraps = cover.box ? boundsContain(cover.box, extent) : false;
      if (d && wraps && isClickableNode(d.nodeName, d.attrs)) {
        const c = quadCenter(quads[0]);
        return { point: { x: Math.round(c.x), y: Math.round(c.y) } };
      }
      return { covered: d ? nodeLabel(d.nodeName, d.attrs) : `node ${cover.id}` };
    }
    // The corner probes resolved no node (they can fall on transparent quad area).
    // Hit-test the element's center to name whatever is actually on top, so the
    // "covered" error points at a real element the caller can act on.
    {
      const cc = quadCenter(quads[0]);
      const cx = Math.round(cc.x);
      const cy = Math.round(cc.y);
      if (cx >= 0 && cy >= 0 && cx <= vp.w && cy <= vp.h) {
        const hit = await this.cdp<{ backendNodeId?: number }>("DOM.getNodeForLocation", { x: cx, y: cy }, 3000).catch(() => null);
        if (hit?.backendNodeId && hit.backendNodeId !== targetId) {
          const d = await this.nodeDescriptor(hit.backendNodeId);
          if (d) return { covered: nodeLabel(d.nodeName, d.attrs) };
        }
      }
    }
    return { covered: "another element" };
  }

  // Visible size (CSS px) of the layout viewport, used ONLY to reject probe points
  // that fell outside the visible area. Content quads are already viewport-relative,
  // so no scroll offset is needed. Null if unavailable.
  private async viewportMetrics(): Promise<{ w: number; h: number } | null> {
    const m = await this.cdp<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>(
      "Page.getLayoutMetrics",
      {},
      3000
    ).catch(() => null);
    const lv = m?.cssLayoutViewport;
    if (!lv) return null;
    return { w: lv.clientWidth, h: lv.clientHeight };
  }

  // The target's own backendNodeId plus ALL descendants' (entire subtree), including
  // pseudo-elements. Lets the hit-test accept a click landing anywhere in the element's
  // own subtree - however deep the child boxes are, or when the pixel resolves to a
  // ::before/::after (e.g. an icon-font glyph on a descendant <i>) that owns its paint
  // but lives outside `children`. Falls back to just the target on failure.
  private async subtreeIds(backendNodeId: number): Promise<Set<number>> {
    const ids = new Set<number>([backendNodeId]);
    const r = await this.cdp<{ node?: CdpNode }>("DOM.describeNode", { backendNodeId, depth: -1, pierce: true }, 3000).catch(() => null);
    const walk = (n?: CdpNode): void => {
      if (!n) return;
      if (typeof n.backendNodeId === "number") ids.add(n.backendNodeId);
      n.children?.forEach(walk);
      n.pseudoElements?.forEach(walk);
    };
    walk(r?.node);
    return ids;
  }

  private async boxOf(backendNodeId: number): Promise<number[] | null> {
    const box = await this.cdp<{ model?: { content: number[] } }>("DOM.getBoxModel", { backendNodeId }, 3000).catch(() => null);
    return box?.model?.content ?? null;
  }

  private async nodeDescriptor(backendNodeId: number): Promise<{ nodeName: string; attrs: Record<string, string> } | null> {
    const r = await this.cdp<{ node?: { nodeName?: string; attributes?: string[] } }>("DOM.describeNode", { backendNodeId }, 3000).catch(() => null);
    if (!r?.node?.nodeName) return null;
    return { nodeName: r.node.nodeName, attrs: attrMap(r.node.attributes) };
  }

  // Is the element enabled, or disabled? Reads its own `disabled` / `aria-disabled`
  // attributes: a native `disabled` attribute disables by its mere presence, and a
  // stepper toggles `aria-disabled` while its async update is in flight. One
  // describeNode read (already allowlisted; no Runtime.enable). Unreadable -> enabled
  // (fail-open, so a control we can't inspect never becomes a false "not actionable").
  private async isEnabled(backendNodeId: number): Promise<boolean> {
    const d = await this.nodeDescriptor(backendNodeId);
    if (!d) return true;
    if ("disabled" in d.attrs) return false;
    return d.attrs["aria-disabled"] !== "true";
  }

  private async dispatchClick(x: number, y: number): Promise<void> {
    this.capture.bumpAction(); // new correlation window: requests from this click/type get tagged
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
    this.capture.bumpAction();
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

  async scroll(ref: number): Promise<{ scrolled: number }> {
    await this.ensureAttached();
    this.capture.bumpAction();
    const backendNodeId = this.requireRef(ref);
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 5000);
    return { scrolled: ref };
  }

  async hover(ref: number): Promise<{ hovered: number; x: number; y: number }> {
    await this.ensureAttached();
    const backendNodeId = this.requireRef(ref);
    const { x, y } = await this.waitActionable(backendNodeId);
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 12000);
    return { hovered: ref, x, y };
  }

  // Find the <input type=file> for an upload: `ref` may BE the input, or a button/label
  // that wraps a hidden file input. Walk the ref's own subtree for the first file input.
  private async resolveFileInput(backendNodeId: number): Promise<number | null> {
    const r = await this.cdp<{ node?: CdpNode }>(
      "DOM.describeNode",
      { backendNodeId, depth: -1, pierce: true },
      3000
    ).catch(() => null);
    let found: number | null = null;
    const walk = (n?: CdpNode): void => {
      if (!n || found != null) return;
      const isFile =
        n.nodeName?.toUpperCase() === "INPUT" && attrMap(n.attributes)["type"]?.toLowerCase() === "file";
      if (isFile && typeof n.backendNodeId === "number") {
        found = n.backendNodeId;
        return;
      }
      n.children?.forEach(walk);
    };
    walk(r?.node);
    return found;
  }

  // Set local file(s) on a file input directly - no native OS picker. `ref` can point at
  // the input or a wrapper/label containing it; we resolve the real <input type=file> and
  // DOM.setFileInputFiles fires the trusted `change` event so the page uploads as normal.
  // Paths must be absolute and are existence-checked by the caller (mcp layer).
  async uploadFiles(ref: number, paths: string[]): Promise<{ files: string[] }> {
    await this.ensureAttached();
    await this.cdp("DOM.enable").catch(() => undefined);
    const inputId = await this.resolveFileInput(this.requireRef(ref));
    if (inputId == null) {
      throw new Error(`ref ${ref} is not a file input (no <input type=file> found in it)`);
    }
    await this.cdp("DOM.setFileInputFiles", { files: paths, backendNodeId: inputId }, 10000);
    return { files: paths };
  }

  // The element's "signature" - what changes when a click registers. A stepper encodes
  // its live count in its own aria-label ("... Current Quantity N"); inputs carry a value.
  // Read via describeNode (already allowlisted). Empty if unreadable.
  private async elementSignature(backendNodeId: number): Promise<string> {
    const d = await this.nodeDescriptor(backendNodeId);
    return d ? `${d.attrs["aria-label"] ?? ""}|${d.attrs["value"] ?? ""}` : "";
  }

  /** The element's signature right now (capture before a batch action, for settleAfter). */
  async signatureOf(ref: number): Promise<string> {
    return this.elementSignature(this.requireRef(ref));
  }

  // Click, then CONFIRM it registered by watching the element's signature change. Some
  // controls silently debounce a too-fast repeat: the button never disables and the count
  // updates optimistically, yet a follow-up click arriving inside the debounce is dropped
  // with no DOM signal. A swallowed click leaves the signature unchanged, so we re-click
  // with backoff until it changes or we run out of tries. On the happy path the signature
  // changes within a frame and we return with no added delay. Used for same-target click
  // bursts in a batch (e.g. 10x "+").
  async clickConfirmed(ref: number, before: string, tries = 5): Promise<void> {
    for (let t = 0; t < tries; t++) {
      await this.click(ref);
      if (await this.waitSignatureChange(ref, before, 120)) return;
      await delay(60 * (t + 1)); // swallowed: back off past the debounce, then retry
    }
  }

  private async waitSignatureChange(ref: number, before: string, capMs: number): Promise<boolean> {
    const backendNodeId = this.requireRef(ref);
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      const sig = await this.elementSignature(backendNodeId);
      if (sig && sig !== before) return true;
      await delay(FRAME_MS);
    }
    return false;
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
          const name = axText(n.name).toLowerCase();
          const val = axText(n.value).toLowerCase();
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
    let r: { data: string };
    try {
      r = await this.cdp<{ data: string }>("Page.captureScreenshot", params, 15000);
    } catch {
      // Busy pages or cross-origin iframes can occasionally stall the first capture;
      // retry once with a longer window before giving up.
      r = await this.cdp<{ data: string }>("Page.captureScreenshot", params, 30000);
    }
    return { data: r.data, format };
  }

  // --- Network + console capture (read-only; buffered from the CDP event stream) ---

  async networkList(f: NetFilter): Promise<string> {
    await this.ensureAttached();
    return this.capture.networkList(f);
  }

  // Full detail for one request. Lazily fetches the response body if it wasn't
  // eager-cached (XHR/Fetch are cached on finish; this covers everything else).
  async networkDetail(
    reqid: number,
    opts: { body?: "none" | "response" | "request" | "both"; maxBytes?: number } = {}
  ): Promise<string> {
    await this.ensureAttached();
    const want = opts.body ?? "response";
    const r = this.capture.reqByReqid(reqid);
    if (r && (want === "response" || want === "both") && !r.body && !r.bodyTried) {
      await this.fetchBody(r.requestId);
    }
    return this.capture.networkDetail(reqid, { includeReqBody: want === "request" || want === "both", maxBytes: opts.maxBytes });
  }

  /** The cached full response body for a reqid (for saveToFile), if fetched. */
  bodyOf(reqid: number): { text: string; base64: boolean } | undefined {
    return this.capture.reqByReqid(reqid)?.body;
  }

  // Console + JS errors. Default is the stealth-safe Log domain (errors/warnings/
  // network failures). pageConsole=true opts into full page console.log via
  // Runtime.enable (detectable while on, off by default); false turns it back off.
  async consoleList(f: ConsoleFilter & { pageConsole?: boolean }): Promise<string> {
    await this.ensureAttached();
    let note = "";
    if (f.pageConsole === true && !this.runtimeConsole) {
      await this.cdp("Runtime.enable", {}, 3000).catch(() => undefined);
      this.runtimeConsole = true;
      note = "(page console on: Runtime enabled, detectable by hostile pages; captures from now on)\n";
    } else if (f.pageConsole === false && this.runtimeConsole) {
      await this.cdp("Runtime.disable", {}, 3000).catch(() => undefined);
      this.runtimeConsole = false;
    }
    return note + this.capture.consoleList(f);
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
