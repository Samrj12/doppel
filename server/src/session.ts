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
  "DisclosureTriangle", // a <details> <summary>: clicking it expands/collapses the section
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

interface AXRelatedNode {
  backendDOMNodeId?: number;
}
interface AXValueSource {
  type?: string;
  nativeSource?: string;
  nativeSourceValue?: { relatedNodes?: AXRelatedNode[] };
}
interface AXValue {
  value?: string | boolean | number;
  sources?: AXValueSource[];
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
// Layout viewport in CSS px: visible size (w, h) and scroll offset (sx, sy).
interface Viewport {
  w: number;
  h: number;
  sx: number;
  sy: number;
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
// Is the element enabled? A native `disabled` attribute disables by its mere presence,
// and a stepper toggles `aria-disabled` while its async update is in flight. Unreadable
// attributes (empty map) count as enabled, so a control we can't inspect is never a
// false "not actionable".
function isEnabledAttrs(attrs: Record<string, string>): boolean {
  return !("disabled" in attrs) && attrs["aria-disabled"] !== "true";
}
// A link the browser opens in a NEW tab. Clicked with the platform's "open in new tab"
// modifier, Chrome opens that tab in the background instead of the foreground, so
// the user's focus never moves; the page sees the same click otherwise.
function opensNewTab(attrs: Record<string, string>): boolean {
  return (attrs["target"] ?? "").trim().toLowerCase() === "_blank" && "href" in attrs;
}
const NEW_TAB_MODIFIER = process.platform === "darwin" ? 4 /* Meta */ : 2; /* Control */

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
  url?: string;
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
  if (get("modal") === true || get("modal") === "true") out.push("modal");
  if (get("focused") === true || get("focused") === "true") out.push("focused");
  return out.length ? " " + out.join(" ") : "";
}

// The <label> elements bound to a form control, from the AX name computation
// (`<label for>` and wrapping `<label>`). Clicking any of them activates the control,
// which is how sites with a visually-hidden <input> under a styled label expect to be
// driven. Free: the full AX tree already carries name sources.
const LABEL_SOURCES = new Set(["label", "labelfor", "labelwrapped"]);
function labelIdsOf(node: AXNode): number[] {
  const ids: number[] = [];
  for (const src of node.name?.sources ?? []) {
    if (src.type !== "relatedElement" || !src.nativeSource || !LABEL_SOURCES.has(src.nativeSource)) continue;
    for (const r of src.nativeSourceValue?.relatedNodes ?? []) if (r.backendDOMNodeId != null) ids.push(r.backendDOMNodeId);
  }
  return ids;
}
function axProp(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}
const isModal = (n: AXNode): boolean => !n.ignored && (axProp(n, "modal") === true || axProp(n, "modal") === "true");

export interface SnapshotOpts {
  interactive?: boolean;
  grep?: string;
  offset?: number;
  limit?: number;
  withinBackendId?: number;
  withinRole?: string;
  urls?: boolean;
}

// Turn the flat AX node list into an indented tree: actionable elements (each
// with a [ref]) nested under the named containers that group them. Structural
// wrappers collapse (their children take their slot); only actionable nodes get
// a ref. interactive=true keeps only branches that contain actionables; otherwise
// named text/headings stay visible too. Populates refMap (ref -> backendDOMNodeId)
// and labels (control backendDOMNodeId -> its <label> backendDOMNodeIds).
//
// Refs are numbered over the WHOLE page in document order, independent of
// within/interactive/grep, so the same control keeps the same [ref] across
// differently-scoped snapshots of the same page.
export function buildSnapshotTree(
  nodes: AXNode[],
  opts: SnapshotOpts,
  refMap: Map<number, number>,
  labels: Map<number, number[]> = new Map()
): string {
  const byId = new Map<string, AXNode>();
  const childSet = new Set<string>();
  for (const n of nodes) {
    byId.set(n.nodeId, n);
    for (const c of n.childIds || []) childSet.add(c);
  }
  const roots = nodes.filter((n) => !childSet.has(n.nodeId));
  const interactive = !!opts.interactive;
  // Link URLs are printed when the snapshot is narrowed (grep/within), where the
  // caller is about to act on specific links, or when explicitly asked for.
  const showUrls = !!opts.urls || !!opts.grep || opts.withinBackendId != null || !!opts.withinRole;

  // Page-wide ref numbering (document order), done once up front.
  const refOf = new Map<string, number>();
  {
    let ref = 0;
    const seen = new Set<string>();
    const stack = roots.map((r) => r.nodeId).reverse();
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      if (!node) continue;
      const role = axText(node.role);
      if (!node.ignored && ACTIONABLE.has(role) && node.backendDOMNodeId != null) {
        refOf.set(id, ++ref);
        refMap.set(ref, node.backendDOMNodeId);
        const lbl = labelIdsOf(node);
        if (lbl.length) labels.set(node.backendDOMNodeId, lbl);
      }
      const kids = node.childIds || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }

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
    let value = axText(node.value);

    // Collapse: ignored nodes and structural wrappers contribute only children.
    if (node.ignored || !roleStr || STRUCTURAL.has(roleStr)) {
      return { items: childItems, actionable: childAct };
    }

    if (ACTIONABLE.has(roleStr)) {
      const url = roleStr === "link" && showUrls ? axProp(node, "url") : undefined;
      const self: RenderItem = { depth: 0, role: roleStr, name, flags: flagsOf(node), value, url: typeof url === "string" ? url : undefined };
      const ref = refOf.get(nodeId);
      if (ref != null) self.ref = ref;
      return { items: [self, ...deeper(childItems)], actionable: 1 + childAct };
    }

    // Context node (no ref): grouping containers that actually bracket actionables,
    // and - non-interactive only - any named node, so page text/headings stay visible.
    let showContext = false;
    if (GROUPING.has(roleStr)) showContext = childAct >= 2 || (!!name && childAct >= 1);
    if (!interactive && !showContext && name) showContext = true;
    if (isModal(node)) showContext = true;

    if (showContext) {
      if (value === name) value = "";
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
    // Scope to region(s) by container role (e.g. "dialog", "form", "navigation"),
    // or by a region's accessible name (e.g. "Customers mention"). Surrounding
    // quotes are part of how a name is written, not of the name itself.
    const want = opts.withinRole.trim().replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
    let targets = nodes.filter((n) => !n.ignored && axText(n.role).toLowerCase() === want);
    if (!targets.length) targets = nodes.filter((n) => !n.ignored && axText(n.name).trim().toLowerCase() === want && (n.childIds?.length ?? 0) > 0);
    if (!targets.length) return `(within: no region with role or name ${JSON.stringify(want)} on the current page)`;
    for (const t of targets) items = items.concat(build(t.nodeId).items);
  } else {
    for (const r of roots) items = items.concat(build(r.nodeId).items);
  }

  // Dedup: drop a pure-text node whose name just repeats its parent or an
  // adjacent control (e.g. a button's own "Submit" text, or a field's label
  // sitting next to the input that already carries that name). Genuine
  // standalone paragraphs - with no matching neighbour - stay.
  items = dedupText(items);

  const render = (it: RenderItem): string => {
    const indent = "  ".repeat(it.depth);
    const nm = it.name ? ` ${JSON.stringify(it.name)}` : "";
    const rf = it.ref != null ? ` [${it.ref}]` : "";
    const vl = it.value ? ` value=${JSON.stringify(it.value)}` : "";
    const ul = it.url ? ` url=${it.url}` : "";
    return `${indent}${it.role}${nm}${rf}${vl}${it.flags}${ul}`;
  };
  const hay = (it: RenderItem): string => {
    // Include the printed `"name"` form too, so a pattern written against the
    // rendered line (e.g. `button "S"`) matches, not only the bare name (`S`).
    const q = it.name ? ` ${JSON.stringify(it.name)}` : "";
    return `${it.role}${q} ${it.name} ${it.value}${it.flags}`;
  };

  // An open modal blocks everything behind it, so it is announced on EVERY
  // snapshot, whatever within/grep/offset would otherwise hide, with its controls.
  const modalNotes: string[] = [];
  for (const m of nodes.filter(isModal)) {
    const label = `${axText(m.role)}${axText(m.name).trim() ? ` ${JSON.stringify(axText(m.name).trim())}` : ""}`;
    const inner = dedupText(visited.has(m.nodeId) ? [] : build(m.nodeId).items).filter((it) => it.ref != null);
    const controls = inner.slice(0, 8).map((it) => `[${it.ref}] ${it.role}${it.name ? ` ${JSON.stringify(it.name)}` : ""}`);
    modalNotes.push(`modal open: ${label} (blocks the page behind it)${controls.length ? `: ${controls.join(", ")}` : ""}`);
  }
  const banner = modalNotes.length ? modalNotes.join("\n") + "\n" : "";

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
    return banner + (opts.grep ? `(no elements match grep ${JSON.stringify(opts.grep)})` : "(no actionable elements found)");
  }
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(1, Math.floor(opts.limit ?? DEFAULT_SNAPSHOT_LIMIT));
  const page = kept.slice(offset, offset + limit);
  if (!page.length) return banner + `(offset ${offset} is past the ${total} matching elements)`;

  const shownEnd = offset + page.length;
  let header = "";
  if (offset > 0 || shownEnd < total) {
    const more = shownEnd < total ? ` - ${total - shownEnd} more, raise offset to page` : "";
    const qual = `${opts.grep ? ` matching ${JSON.stringify(opts.grep)}` : ""}${interactive ? " (interactive)" : ""}`;
    header = `showing ${offset + 1}-${shownEnd} of ${total}${qual}${more}\n`;
  }
  return banner + header + page.map(render).join("\n");
}

function dedupText(items: RenderItem[]): RenderItem[] {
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
  return items.filter((_, i) => !drop[i]);
}

const LOAD_CAP_MS = 20000;     // max wait for a main-frame navigation to finish loading
const NET_QUIET_CAP_MS = 1500; // max wait for the page's own XHR/Fetch to drain
const NAV_START_CAP_MS = 1000; // max wait for the browser to start a navigation the page requested
const MODIFIER_BITS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// Editing shortcuts Chrome only performs for synthetic key events when named as commands.
const CTRL_COMMANDS: Record<string, string> = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };

interface DialogInfo {
  type: string;
  message: string;
}
// Geometry of one element we may click: the target itself, or one of its <label>s.
interface Geom {
  id: number;
  quads: number[][] | null;
}

export class TabSession {
  readonly tabId: number;
  private bridge: Bridge;
  private snapshotMap = new Map<number, number>(); // ref -> backendDOMNodeId
  private labelMap = new Map<number, number[]>(); // control backendDOMNodeId -> its <label> backendDOMNodeIds
  private snapDocGen = -1; // the document generation the current refs belong to
  private attached = false;
  private capture = new TabCapture(); // buffered network + console for THIS tab
  private onCdpEvt: ((m: CdpEvent) => void) | null = null; // persistent capture listener
  private runtimeConsole = false; // Tier-2 full page console (Runtime.enable) opt-in

  // Page lifecycle, kept current from the Page event stream (no polling).
  private mainFrameId: string | null = null;
  private docGen = 0; // bumps on every main-frame cross-document commit
  private loadedGen = 0; // docGen whose load event has fired
  private navRequested = false; // the page asked for a main-frame navigation; the browser hasn't started it yet
  private navPending = false; // a main-frame cross-document navigation started but has not committed
  private navSeq = 0; // bumps when a main-frame cross-document navigation starts
  private popupSeq = 0; // bumps when this page asks for a new tab/window
  private popupUrl = ""; // the URL of the latest one
  private dialog: DialogInfo | null = null; // an open alert/confirm/prompt/beforeunload
  private wakers = new Set<() => void>(); // re-check pending waits on any state change

  // Eager XHR/Fetch body fetches are deferred while an action is running, so they
  // never compete with the action's own round trips on a CPU-starved renderer.
  private busy = 0;
  private bodyQueue: string[] = [];
  private bodyPumping = false;

  constructor(bridge: Bridge, tabId: number) {
    this.bridge = bridge;
    this.tabId = tabId;
  }

  /** Called by the manager when Chrome tears down this tab's debugger session. */
  markDetached(): void {
    this.attached = false;
    this.runtimeConsole = false;
    this.navRequested = this.navPending = false;
    this.dialog = null;
    if (this.onCdpEvt) {
      this.bridge.off("cdpEvent", this.onCdpEvt);
      this.onCdpEvt = null;
    }
    this.wake();
  }

  /** Public entry the manager uses to attach eagerly when opening a tab. */
  async attach(): Promise<void> {
    await this.ensureAttached();
  }

  private async ensureAttached(): Promise<void> {
    if (this.attached) return;
    await this.bridge.attach(this.tabId);
    this.attached = true;
    this.listen(); // subscribe before enabling, so no event is missed
    // All independent, so sent together (one renderer round trip, in order).
    // Focus emulation: Doppel's tabs open active:false, and Chrome occlusion-throttles
    // a backgrounded tab so synthetic input would silently no-op; emulating focus makes
    // input land without bringing the tab to front (Playwright/Puppeteer's trick).
    // Page: lifecycle + dialog events. Network + Log: read-only capture (stealth-safe).
    // Calls an older extension doesn't allowlist simply no-op.
    await Promise.all([
      this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, 3000).catch(() => undefined),
      this.cdp("Page.enable", {}, 5000).catch(() => undefined),
      this.cdp("DOM.enable", {}, 5000).catch(() => undefined),
      this.cdp("Accessibility.enable", {}, 5000).catch(() => undefined),
      this.cdp("Network.enable", { maxTotalBufferSize: 5_000_000, maxResourceBufferSize: 3_000_000 }, 5000).catch(() => undefined),
      this.cdp("Log.enable", {}, 5000).catch(() => undefined),
      this.cdp<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree", {}, 5000)
        .then((r) => {
          this.mainFrameId ??= r.frameTree?.frame?.id ?? null;
        })
        .catch(() => undefined),
    ]);
  }

  // One persistent per-tab listener: network + console capture, and page lifecycle.
  // Retroactive by design: the agent can ask what the page already did.
  private listen(): void {
    if (this.onCdpEvt) return;
    this.onCdpEvt = (m: CdpEvent) => {
      if (m.tabId !== this.tabId) return;
      const method = m.method;
      if (method.startsWith("Network.")) {
        const { finished, xhr } = this.capture.ingestNetwork(method, m.params);
        if (finished && xhr && this.capture.eligibleEagerBody(finished, EAGER_BODY_CAP)) this.queueBody(finished);
        if (method === "Network.loadingFinished" || method === "Network.loadingFailed") this.wake();
      } else if (method.startsWith("Page.")) {
        this.onPageEvent(method, m.params as Record<string, unknown>);
      } else if (method === "Log.entryAdded") {
        this.capture.ingestLog(m.params);
      } else if (method === "Runtime.consoleAPICalled") {
        this.capture.ingestRuntimeConsole(m.params);
      } else if (method === "Runtime.exceptionThrown") {
        this.capture.ingestRuntimeException(m.params);
      }
    };
    this.bridge.on("cdpEvent", this.onCdpEvt);
  }

  private isMainFrame(frameId: unknown): boolean {
    return this.mainFrameId == null || frameId === this.mainFrameId;
  }

  private onPageEvent(method: string, p: Record<string, unknown>): void {
    switch (method) {
      case "Page.frameStartedNavigating": {
        const t = p.navigationType as string;
        if (this.isMainFrame(p.frameId) && t !== "sameDocument" && t !== "historySameDocument") {
          this.navRequested = false;
          this.navPending = true;
          this.navSeq++;
        }
        break;
      }
      case "Page.frameRequestedNavigation": {
        // Renderer-side: emitted while the click/key event is being handled, so it is
        // already here when the input is acknowledged (the browser's start event may not be).
        if (!this.isMainFrame(p.frameId)) break;
        if (p.disposition === "newTab" || p.disposition === "newWindow") {
          // A link opened into a new tab by the browser (e.g. a modifier click).
          this.popupSeq++;
          this.popupUrl = String(p.url ?? "");
        } else if (p.disposition === "currentTab") {
          this.navRequested = true;
          this.navSeq++;
        }
        break;
      }
      case "Page.frameNavigated": {
        const frame = p.frame as { id: string; parentId?: string };
        if (frame.parentId) break;
        this.mainFrameId = frame.id;
        this.docGen++;
        this.navRequested = false;
        this.navPending = false;
        this.capture.resetInflight(); // the old document's requests no longer gate settling
        this.bodyQueue = []; // its bodies are gone with it
        break;
      }
      case "Page.windowOpen":
        // The page is opening a new tab/window (target=_blank link, window.open, form).
        this.popupSeq++;
        this.popupUrl = String(p.url ?? "");
        break;
      case "Page.navigatedWithinDocument":
        if (this.isMainFrame(p.frameId)) this.navRequested = this.navPending = false;
        break;
      case "Page.loadEventFired":
        this.loadedGen = this.docGen;
        break;
      case "Page.frameStoppedLoading":
        // A main-frame load that ends without a load event (cancelled, 204, download)
        // still ends the wait.
        if (this.isMainFrame(p.frameId)) {
          this.navRequested = this.navPending = false;
          this.loadedGen = this.docGen;
        }
        break;
      case "Page.javascriptDialogOpening":
        this.dialog = { type: String(p.type), message: String(p.message ?? "") };
        break;
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        break;
      default:
        return;
    }
    this.wake();
  }

  private wake(): void {
    for (const w of [...this.wakers]) w();
  }

  // Resolve true as soon as `cond` holds (re-checked on every page/network event),
  // or false at the cap. Event-driven: nothing polls.
  private waitUntil(cond: () => boolean, capMs: number): Promise<boolean> {
    if (cond()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.wakers.delete(check);
        resolve(v);
      };
      const check = () => {
        if (cond()) done(true);
      };
      const timer = setTimeout(() => done(false), capMs);
      this.wakers.add(check);
    });
  }

  private pageLoading(): boolean {
    return this.navPending || this.loadedGen !== this.docGen;
  }

  // The page is ready to read: no main-frame navigation in flight, and the XHR/Fetch
  // requests the last action started (the data its render is waiting on) have finished.
  // Requests from before that action (long-polls, streams, analytics) don't gate it.
  // Each wait is bounded by its cap. Returns whether it was still busy at the cap.
  private async waitReady(loadCapMs: number, netCapMs: number): Promise<boolean> {
    // A requested navigation is started by the browser within moments; a page can still
    // cancel it, and no event reports that, so this one wait is short.
    if (this.navRequested) await this.waitUntil(() => !this.navRequested || !!this.dialog, NAV_START_CAP_MS);
    this.navRequested = false;
    const loaded = await this.waitUntil(() => !this.pageLoading() || !!this.dialog, loadCapMs);
    const quiet = await this.waitUntil(() => this.capture.inflightForAction() === 0 || !!this.dialog, netCapMs);
    return !(loaded && quiet);
  }

  // An open JS dialog freezes the page's renderer, so every page op would hang until
  // it is handled. Fail fast and name it instead.
  private assertNoDialog(): void {
    if (!this.dialog) return;
    const msg = this.dialog.message ? `: ${JSON.stringify(this.dialog.message.slice(0, 200))}` : "";
    throw new Error(`a JavaScript ${this.dialog.type} dialog is open${msg}. Handle it with doppel_dialog first.`);
  }

  /** Accept or dismiss the open JS dialog (alert/confirm/prompt/beforeunload). */
  async handleDialog(accept: boolean, promptText?: string): Promise<{ type: string; message: string }> {
    await this.ensureAttached();
    const d = this.dialog;
    if (!d) throw new Error("no JavaScript dialog is open");
    await this.cdp("Page.handleJavaScriptDialog", { accept, ...(promptText != null ? { promptText } : {}) }, 5000);
    this.dialog = null;
    return d;
  }

  // Eager XHR/Fetch body caching, one at a time and only while no action is running.
  private queueBody(requestId: string): void {
    this.bodyQueue.push(requestId);
    void this.pumpBodies();
  }
  private async pumpBodies(): Promise<void> {
    if (this.bodyPumping) return;
    this.bodyPumping = true;
    try {
      while (this.bodyQueue.length && this.busy === 0) await this.fetchBody(this.bodyQueue.shift()!);
    } finally {
      this.bodyPumping = false;
    }
  }
  private async withBusy<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++;
    try {
      return await fn();
    } finally {
      this.busy--;
      if (this.busy === 0) void this.pumpBodies();
    }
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

  private async currentEntry(): Promise<{ url: string; title?: string } | null> {
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ url: string; title?: string }> }>(
      "Page.getNavigationHistory"
    ).catch(() => null);
    return hist?.entries?.[hist.currentIndex] ?? null;
  }

  // Run a navigation command and wait for its outcome from the lifecycle events: a
  // same-document navigation finishes at once; a cross-document one when the NEW
  // document has loaded. The command's own reply is not required (it can be lost
  // across a renderer swap); a committed new document is proof enough.
  private async runNavigation(command: Promise<{ errorText?: string; loaderId?: string } | unknown>): Promise<void> {
    const gen = this.docGen;
    const seq = this.navSeq;
    const reply = command.then(
      (r) => ({ reply: (r ?? {}) as { errorText?: string; loaderId?: string } }),
      (e: Error) => ({ error: e })
    );
    const started = this.waitUntil(() => this.docGen !== gen || this.navSeq !== seq || !!this.dialog, LOAD_CAP_MS).then(() => null);
    const first = await Promise.race([reply, started]);
    if (first && "reply" in first) {
      if (first.reply.errorText) throw new Error(`navigation failed: ${first.reply.errorText}`);
      if (first.reply.loaderId === undefined && this.navSeq === seq && this.docGen === gen) return; // same-document
    } else if (first && "error" in first && this.docGen === gen && this.navSeq === seq) {
      throw first.error;
    }
    this.assertNoDialog();
    const done = await this.waitUntil(() => (this.docGen !== gen && !this.pageLoading()) || !!this.dialog, LOAD_CAP_MS);
    this.assertNoDialog();
    if (!done && this.docGen === gen) throw new Error(`navigation did not complete within ${LOAD_CAP_MS / 1000}s`);
    await this.waitReady(0, NET_QUIET_CAP_MS);
  }

  async navigate(url: string): Promise<{ url: string; title?: string; loading?: boolean }> {
    await this.ensureAttached();
    this.assertNoDialog();
    this.capture.bumpAction();
    await this.runNavigation(this.cdp("Page.navigate", { url }, LOAD_CAP_MS));
    const entry = await this.currentEntry();
    const finalUrl = entry?.url ?? url;
    // The final URL after any redirect must still be web; if not, return to
    // about:blank rather than staying on it.
    if (!/^https?:\/\//i.test(finalUrl) && finalUrl !== "about:blank") {
      await this.cdp("Page.navigate", { url: "about:blank" }).catch(() => undefined);
      throw new Error("navigation blocked: landed on a non-web URL after redirect");
    }
    return { url: finalUrl, title: entry?.title, loading: this.pageLoading() || undefined };
  }

  // Back/forward by jumping to the adjacent navigation-history entry.
  private async historyGo(delta: number): Promise<{ url: string; title?: string }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const hist = await this.cdp<{ currentIndex: number; entries: Array<{ id: number; url: string; title?: string }> }>(
      "Page.getNavigationHistory"
    );
    const target = hist.entries[hist.currentIndex + delta];
    if (!target) throw new Error(delta < 0 ? "no page to go back to" : "no page to go forward to");
    await this.runNavigation(this.cdp("Page.navigateToHistoryEntry", { entryId: target.id }, LOAD_CAP_MS));
    const entry = await this.currentEntry();
    return { url: entry?.url ?? target.url, title: entry?.title ?? target.title };
  }

  async goBack(): Promise<{ url: string; title?: string }> {
    return this.historyGo(-1);
  }

  async goForward(): Promise<{ url: string; title?: string }> {
    return this.historyGo(1);
  }

  async reload(ignoreCache = false): Promise<{ url: string; title?: string }> {
    await this.ensureAttached();
    this.assertNoDialog();
    await this.runNavigation(this.cdp("Page.reload", { ignoreCache }, LOAD_CAP_MS));
    const entry = await this.currentEntry();
    return { url: entry?.url ?? "", title: entry?.title };
  }

  async snapshot(
    opts: { interactive?: boolean; grep?: string; offset?: number; limit?: number; within?: number | string; settle?: boolean; urls?: boolean } = {}
  ): Promise<string> {
    await this.ensureAttached();
    this.assertNoDialog();
    return this.withBusy(async () => {
      // `within` scopes the snapshot: a ref (number) to that element's subtree, or a
      // container role/name (string) like "dialog". A ref is resolved to its backend id
      // before the ref map is replaced for this snapshot.
      const withinRole = typeof opts.within === "string" ? opts.within : undefined;
      const withinBackendId = typeof opts.within === "number" ? this.requireRef(opts.within) : undefined;

      // Never read a half-navigated page: wait out an in-flight main-frame navigation
      // and the page's own data fetches (both event-driven, capped).
      const stillBusy = await this.waitReady(opts.settle ? LOAD_CAP_MS : 10000, NET_QUIET_CAP_MS);
      this.assertNoDialog();

      // After an action the tree can still be hydrating. When asked to settle, also wait
      // while the actionable set is still changing, capped.
      let nodes: AXNode[];
      let settling = stillBusy;
      if (opts.settle) {
        const s = await this.settledAXTree();
        nodes = s.nodes;
        settling = settling || s.settling;
      } else {
        nodes = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, 30000)).nodes;
      }

      this.snapshotMap.clear();
      this.labelMap.clear();
      this.snapDocGen = this.docGen;
      const tree = buildSnapshotTree(
        nodes,
        { interactive: opts.interactive, grep: opts.grep, offset: opts.offset, limit: opts.limit, withinBackendId, withinRole, urls: opts.urls },
        this.snapshotMap,
        this.labelMap
      );
      return settling
        ? `${tree}\n\n(page still settling; if an expected control is missing, doppel_wait_for it or re-snapshot.)`
        : tree;
    });
  }

  // Read the AX tree, waiting only while its actionable-element count is still changing
  // (late-hydrating islands), capped. settling=true means it was still changing at the cap.
  private async settledAXTree(): Promise<{ nodes: AXNode[]; settling: boolean }> {
    const deadline = Date.now() + 1000;
    let prev = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, 30000)).nodes;
    let prevCount = countActionable(prev);
    while (Date.now() < deadline) {
      await delay(120);
      const next = (await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, 30000)).nodes;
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
    if (this.snapDocGen !== this.docGen) throw new Error(`ref ${ref} is from a previous page (the tab has navigated since); take a fresh doppel_snapshot`);
    return id;
  }

  // --- Actionability engine -------------------------------------------------

  // Resolve ALL of the element's content quads (a line-wrapped element has one per
  // line), largest first. Falls back to the box model's single content quad. We
  // keep every quad so the hit-test can probe multiple real pixels of the element.
  private async resolveQuads(backendNodeId: number): Promise<number[][] | null> {
    const cq = await this.cdp<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId }, 5000).catch(() => null);
    const quads = (cq?.quads ?? []).filter((q) => q.length >= 8 && quadArea(q) >= 1);
    if (quads.length) return quads.sort((a, b) => quadArea(b) - quadArea(a));
    const box = await this.cdp<{ model?: { content: number[]; width: number; height: number } }>(
      "DOM.getBoxModel",
      { backendNodeId },
      5000
    ).catch(() => null);
    if (box?.model && box.model.width > 0 && box.model.height > 0) return [box.model.content];
    return null;
  }

  // One geometry sample: the quads of the target and of each of its labels, plus the
  // layout viewport. Independent reads, sent together.
  private async sampleGeometry(ids: number[]): Promise<{ geoms: Geom[]; vp: Viewport }> {
    const [vp, ...quads] = await Promise.all([this.viewportMetrics(), ...ids.map((id) => this.resolveQuads(id))]);
    return {
      geoms: ids.map((id, i) => ({ id, quads: quads[i] })),
      vp: vp ?? { w: Infinity, h: Infinity, sx: 0, sy: 0 },
    };
  }

  // Wait until the element is genuinely interactable, then return its viewport
  // click point. All checks are CDP-side reads (invisible to the page): geometry for
  // attached + visible + stable, a hit-test for "is this pixel actually us", and the
  // enabled state.
  //
  // Round trips are pipelined: CDP executes a tab's commands in order, so independent
  // reads go out together and cost one renderer wake-up instead of one each. Each pass
  // takes a fresh geometry sample AND hit-tests the probe points of the previous one;
  // if the two samples match, the element was stable and those hits are valid.
  //
  // A form control's <label>s count as the control: a click on any of them activates
  // it (how styled radios/checkboxes over a visually-hidden <input> are meant to be
  // used), so they are probed alongside the control itself.
  private async waitActionable(backendNodeId: number, timeoutMs = 5000): Promise<Point & { attrs: Record<string, string> }> {
    const deadline = Date.now() + timeoutMs;
    const ids = [backendNodeId, ...(this.labelMap.get(backendNodeId) ?? [])];

    let reason = "element not found";
    let scrollTo: number | null = backendNodeId; // scroll on entry; again only if off-screen
    let prev: { geoms: Geom[]; vp: Viewport } | null = null;
    let owned: Set<number> | null = null;
    let idle = 0;

    while (Date.now() < deadline) {
      // Probe points of the previous sample, in priority order (target first).
      const probes: Array<{ geom: Geom; x: number; y: number }> = [];
      if (prev) {
        for (const g of prev.geoms) {
          if (!g.quads) continue;
          const pts = quadProbePoints(g.quads[0], 0.5);
          if (g.quads[1]) pts.push(quadCenter(g.quads[1]));
          for (const p of pts) {
            const x = Math.round(p.x);
            const y = Math.round(p.y);
            if (x >= 0 && y >= 0 && x <= prev.vp.w && y <= prev.vp.h) probes.push({ geom: g, x, y });
          }
        }
      }

      const scrollP: Promise<unknown> = scrollTo != null ? this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: scrollTo }, 5000).catch(() => undefined) : Promise.resolve();
      scrollTo = null;
      const sampleP = this.sampleGeometry(ids);
      const ownedP: Promise<Set<number>> = owned ? Promise.resolve(owned) : this.ownedIds(ids);
      const hitsP = Promise.all(
        probes.map((p) =>
          this.cdp<{ backendNodeId?: number }>(
            "DOM.getNodeForLocation",
            { x: p.x + prev!.vp.sx, y: p.y + prev!.vp.sy }, // hit-testing is in document space
            5000
          ).catch(() => null)
        )
      );
      const descP = probes.length ? this.nodeDescriptor(backendNodeId) : Promise.resolve(null);
      const [, sample, own, hits, desc] = await Promise.all([scrollP, sampleP, ownedP, hitsP, descP]);
      const attrs = desc?.attrs ?? {};
      const enabled = isEnabledAttrs(attrs);
      owned = own;
      const mine = own;

      const visible = sample.geoms.some((g) => g.quads);
      if (!visible) {
        reason = "not visible";
        prev = null;
        await delay(FRAME_MS);
        continue;
      }
      if (!prev || !this.sameGeometry(prev, sample)) {
        reason = prev ? "not stable" : reason;
        prev = sample;
        await delay(FRAME_MS);
        continue;
      }

      // Stable: the hits were taken against this exact geometry.
      let cover: number | null = null;
      for (let i = 0; i < probes.length; i++) {
        const hit = hits[i]?.backendNodeId;
        if (hit == null) continue;
        if (mine.has(hit)) {
          if (enabled) return { x: probes[i].x, y: probes[i].y, attrs };
          break;
        }
        cover ??= hit; // probes are target-first, so this names what covers the target itself
      }

      if (probes.length && hits.some((h) => h?.backendNodeId != null && mine.has(h.backendNodeId))) {
        reason = "disabled";
      } else if (!probes.length) {
        reason = "off-viewport";
        scrollTo = sample.geoms.find((g) => g.quads)?.id ?? backendNodeId;
      } else if (cover != null) {
        // Nothing we own is exposed. A clickable control that fully wraps the target
        // (Amazon's transparent <input type=submit> over its button, a full-card <a>)
        // performs the same action, so clicking through it is the intended action.
        const target = sample.geoms.find((g) => g.quads)!;
        const blocker = await this.describeCover(cover, unionQuad(target.quads!));
        if (blocker.passThrough && enabled) {
          const c = quadCenter(target.quads![0]);
          return { x: Math.round(c.x), y: Math.round(c.y), attrs };
        }
        reason = `covered by ${blocker.label}`;
      } else {
        reason = "covered";
      }
      prev = sample;
      idle++;
      await delay(Math.min(300, 60 * 1.5 ** (idle - 1))); // capped backoff while non-actionable
    }
    throw new Error(`element [backendNodeId ${backendNodeId}] not actionable within ${timeoutMs}ms (${reason})`);
  }

  private sameGeometry(a: { geoms: Geom[]; vp: Viewport }, b: { geoms: Geom[]; vp: Viewport }): boolean {
    if (a.vp.sx !== b.vp.sx || a.vp.sy !== b.vp.sy) return false;
    for (let i = 0; i < a.geoms.length; i++) {
      const qa = a.geoms[i].quads;
      const qb = b.geoms[i].quads;
      if (!qa !== !qb) return false;
      if (qa && qb && !quadsEqual(qa[0], qb[0])) return false;
    }
    return true;
  }

  // Name what is on top of the target, or recognise it as a pass-through wrapper.
  // An open modal is named by its accessible name (the actual reason the click is
  // blocked), not by whatever inner node of it happened to be hit.
  private async describeCover(coverId: number, extent: number[]): Promise<{ label: string; passThrough: boolean }> {
    const [d, box, ax] = await Promise.all([
      this.nodeDescriptor(coverId),
      this.boxOf(coverId),
      this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: coverId, fetchRelatives: true }, 5000).catch(() => null),
    ]);
    const dlg = ax?.nodes?.find((n) => !n.ignored && (axText(n.role) === "dialog" || axText(n.role) === "alertdialog"));
    if (dlg) {
      const nm = axText(dlg.name).trim();
      return { label: `${axText(dlg.role)}${nm ? ` ${JSON.stringify(nm)}` : ""}`, passThrough: false };
    }
    const wraps = box ? boundsContain(box, extent) : false;
    if (d && wraps && isClickableNode(d.nodeName, d.attrs)) return { label: nodeLabel(d.nodeName, d.attrs), passThrough: true };
    return { label: d ? nodeLabel(d.nodeName, d.attrs) : "another element", passThrough: false };
  }

  // The layout viewport in CSS px: its visible size (to reject off-screen probes) and
  // its scroll offset (to convert viewport points into the document space that
  // DOM.getNodeForLocation hit-tests in). Null if unavailable.
  private async viewportMetrics(): Promise<Viewport | null> {
    const m = await this.cdp<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number; pageX: number; pageY: number } }>(
      "Page.getLayoutMetrics",
      {},
      5000
    ).catch(() => null);
    const lv = m?.cssLayoutViewport;
    if (!lv) return null;
    return { w: lv.clientWidth, h: lv.clientHeight, sx: lv.pageX, sy: lv.pageY };
  }

  // Every node a click may land on and still count as hitting the target: the full
  // subtrees (pseudo-elements included) of the target and of its labels.
  private async ownedIds(ids: number[]): Promise<Set<number>> {
    const sets = await Promise.all(ids.map((id) => this.subtreeIds(id)));
    const all = new Set<number>();
    for (const s of sets) for (const id of s) all.add(id);
    return all;
  }

  // The target's own backendNodeId plus ALL descendants' (entire subtree), including
  // pseudo-elements. Lets the hit-test accept a click landing anywhere in the element's
  // own subtree - however deep the child boxes are, or when the pixel resolves to a
  // ::before/::after (e.g. an icon-font glyph on a descendant <i>) that owns its paint
  // but lives outside `children`. Falls back to just the target on failure.
  private async subtreeIds(backendNodeId: number): Promise<Set<number>> {
    const ids = new Set<number>([backendNodeId]);
    const r = await this.cdp<{ node?: CdpNode }>("DOM.describeNode", { backendNodeId, depth: -1, pierce: true }, 5000).catch(() => null);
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
    const box = await this.cdp<{ model?: { content: number[] } }>("DOM.getBoxModel", { backendNodeId }, 5000).catch(() => null);
    return box?.model?.content ?? null;
  }

  private async nodeDescriptor(backendNodeId: number): Promise<{ nodeName: string; attrs: Record<string, string> } | null> {
    const r = await this.cdp<{ node?: { nodeName?: string; attributes?: string[] } }>("DOM.describeNode", { backendNodeId }, 5000).catch(() => null);
    if (!r?.node?.nodeName) return null;
    return { nodeName: r.node.nodeName, attrs: attrMap(r.node.attributes) };
  }

  // Input whose handler opens alert/confirm/prompt is not acknowledged until the
  // dialog closes, so wait for the input OR the dialog-opening event, whichever is first.
  private inputOrDialog(p: Promise<unknown>): Promise<void> {
    if (this.dialog) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!this.dialog) return;
        this.wakers.delete(check);
        resolve();
      };
      this.wakers.add(check);
      p.then(
        () => {
          this.wakers.delete(check);
          resolve();
        },
        (e) => {
          this.wakers.delete(check);
          if (this.dialog) resolve();
          else reject(e);
        }
      );
    });
  }

  // mouseMoved -> mousePressed -> mouseReleased, sent together: CDP runs them in order,
  // so they cost one round trip instead of three.
  private async dispatchClick(x: number, y: number, modifiers = 0): Promise<void> {
    this.capture.bumpAction(); // new correlation window: requests from this click/type get tagged
    // The FIRST input to a freshly-opened background tab can stall (render-throttle
    // warmup); the generous timeout absorbs it. Warm clicks return in milliseconds.
    await this.inputOrDialog(
      Promise.all([
        this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers }, 12000),
        this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, modifiers, button: "left", buttons: 1, clickCount: 1 }, 12000),
        this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, modifiers, button: "left", buttons: 1, clickCount: 1 }, 12000),
      ])
    );
  }

  // What a click/keypress set in motion, read from the events that arrived before the
  // input was acknowledged (Chrome emits a navigation request while handling the event).
  private effects(navSeq: number, popupSeq: number): { navigated?: boolean; popup?: string; dialog?: DialogInfo } {
    return {
      ...(this.navSeq !== navSeq ? { navigated: true } : {}),
      ...(this.popupSeq !== popupSeq ? { popup: this.popupUrl } : {}),
      ...(this.dialog ? { dialog: { ...this.dialog } } : {}),
    };
  }

  async click(ref: number): Promise<{ clicked: number; x: number; y: number; navigated?: boolean; popup?: string; dialog?: DialogInfo }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const backendNodeId = this.requireRef(ref);
    return this.withBusy(async () => {
      const { x, y, attrs } = await this.waitActionable(backendNodeId);
      const nav = this.navSeq;
      const pop = this.popupSeq;
      await this.dispatchClick(x, y, opensNewTab(attrs) ? NEW_TAB_MODIFIER : 0);
      return { clicked: ref, x, y, ...this.effects(nav, pop) };
    });
  }

  async type(ref: number, text: string): Promise<{ typed: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const backendNodeId = this.requireRef(ref);
    return this.withBusy(async () => {
      // Focus via a trusted click at the (actionability-verified) point, then insert the
      // whole string in one trusted op (fires a trusted input event, so React/controlled
      // inputs update; can't hang/half-fill mid-string). Sent together: CDP keeps order.
      const { x, y } = await this.waitActionable(backendNodeId);
      this.capture.bumpAction();
      await this.inputOrDialog(
        Promise.all([
          this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 12000),
          this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, 12000),
          this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 1, clickCount: 1 }, 12000),
          this.cdp("Input.insertText", { text }, 12000),
        ])
      );
      return { typed: [...text].length };
    });
  }

  // A key or chord: "Enter", "Shift+Tab", "Control+a", "a", "O", "ArrowDown".
  async pressKey(name: string): Promise<{ key: string; navigated?: boolean; popup?: string; dialog?: DialogInfo }> {
    await this.ensureAttached();
    this.assertNoDialog();
    this.capture.bumpAction();
    const parts = name.length > 1 && name.includes("+") ? name.split("+").map((s) => s.trim()) : [name];
    const keyName = parts.pop()!;
    let modifiers = 0;
    for (const m of parts) {
      const bit = MODIFIER_BITS[m.toLowerCase()];
      if (!bit) throw new Error(`unknown modifier '${m}'. Use Shift, Control, Alt or Meta`);
      modifiers |= bit;
    }
    const shift = (modifiers & 8) !== 0;
    const chord = (modifiers & (1 | 2 | 4)) !== 0; // Alt/Ctrl/Meta: no character is typed
    let ev: Record<string, unknown>;
    const special = SPECIAL_KEYS[keyName];
    if (special) {
      ev = { key: special.key, code: special.code, windowsVirtualKeyCode: special.keyCode, nativeVirtualKeyCode: special.keyCode };
      if (special.text && !chord) ev.text = special.text;
    } else if ([...keyName].length === 1) {
      const lower = keyName.toLowerCase();
      const isLetter = lower !== keyName.toUpperCase();
      const isDigit = /^[0-9]$/.test(keyName);
      const ch = isLetter && shift ? keyName.toUpperCase() : keyName;
      const vk = isLetter ? lower.toUpperCase().charCodeAt(0) : isDigit ? keyName.charCodeAt(0) : 0;
      ev = {
        key: ch,
        code: isLetter ? `Key${lower.toUpperCase()}` : isDigit ? `Digit${keyName}` : "",
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      };
      if (!chord) {
        ev.text = ch;
        ev.unmodifiedText = keyName;
      } else if ((modifiers & (2 | 4)) && CTRL_COMMANDS[lower]) {
        ev.commands = [CTRL_COMMANDS[lower]];
      }
    } else {
      throw new Error(
        `unsupported key '${keyName}'. Use a single character or one of: ${Object.keys(SPECIAL_KEYS).join(", ")}, optionally with Shift/Control/Alt/Meta+`
      );
    }
    if (modifiers) ev.modifiers = modifiers;
    const nav = this.navSeq;
    const pop = this.popupSeq;
    await this.inputOrDialog(
      Promise.all([
        this.cdp("Input.dispatchKeyEvent", { type: ev.text ? "keyDown" : "rawKeyDown", ...ev }, 5000),
        this.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...ev, text: undefined, unmodifiedText: undefined, commands: undefined }, 5000),
      ])
    );
    return { key: name, ...this.effects(nav, pop) };
  }

  async scroll(ref: number): Promise<{ scrolled: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    this.capture.bumpAction();
    const backendNodeId = this.requireRef(ref);
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 5000);
    return { scrolled: ref };
  }

  async hover(ref: number): Promise<{ hovered: number; x: number; y: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const backendNodeId = this.requireRef(ref);
    return this.withBusy(async () => {
      const { x, y } = await this.waitActionable(backendNodeId);
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 12000);
      return { hovered: ref, x, y };
    });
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
