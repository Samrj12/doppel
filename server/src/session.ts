// A TabSession owns everything for ONE tab: its attach state, its [ref] -> node
// map, and all the per-tab operations (navigate, snapshot, click, type, ...).
// The SessionManager (Doppel, in tools.ts) holds a Map<tabId, TabSession> so we
// can drive many tabs at once without their state colliding.
//
// We deliberately never call Runtime.enable on the hot path (DOM / Accessibility /
// Page / Input only), so we don't trip the classic Runtime.enable CDP-detection
// leak. Runtime.evaluate is used ONLY in evalForDiagnostics (stealth self-check).

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Bridge, CdpEvent } from "./bridge";
import { TabCapture, NetFilter, ConsoleFilter, filterRegex } from "./capture";
import { DomIndex, DomSnapshot, SNAPSHOT_STYLES } from "./dom";
import { ShadowCheck, shadowEnabled } from "./shadow";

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
  "DisclosureTriangleGrouped", // the same, in a <details name> accordion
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
  sid?: string; // child session of the cross-site iframe it lives in
  ignored?: boolean;
  ignoredReasons?: Array<{ name: string }>;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  clickable?: boolean; // clickable per the DOM although its role is not actionable
}

// Roles that meaningfully GROUP actionable elements; shown (ref-less) as context
// lines so the agent sees which controls belong together (e.g. radios in a
// radiogroup, fields in a form). Pure wrapper roles (generic/none) stay collapsed.
const GROUPING = new Set([
  "radiogroup", "group", "list", "listitem", "table", "row", "rowgroup", "grid",
  "gridcell", "menu", "menubar", "tablist", "toolbar", "listbox", "tree", "treegrid",
  "tabpanel", "form", "search", "navigation", "main", "region", "dialog", "alertdialog",
  "article", "banner", "contentinfo", "complementary", "figure", "feed", "Iframe",
]);
// Pure-text roles. A text node that just repeats a neighbouring control's name is
// noise (the control already carries the name), so it gets deduped out.
const TEXT_ROLES = new Set(["StaticText", "text", "LineBreak", "caption"]);
const DEFAULT_SNAPSHOT_LIMIT = 500;
const MAX_QUERY = 60; // longest link query string printed without urls:true
const SHOT_WIDTH = 1456;       // px, widest screenshot of the visible page
const LONG_PAGE = 7000;        // chars; a page shorter than this is shown whole at first look
const FIRST_LOOK = 6000;       // chars to show of a longer one. Less would mean asking again, which costs more
const ALWAYS_SHOWN = new Set(["alert", "status", "log", "alertdialog", "dialog"]);
const MAX_TEXT = 160;         // longest text printed in a whole-page look
const MAX_TEXT_CHANGED = 600; // and in a report of changes, where it is what the caller came for
const MAX_OPTIONS = 12;       // longest option list printed in full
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
  dpr: number; // screen pixels per CSS pixel
}

// Minimal shape of a CDP DOM.Node, for walking a target's subtree (ids + kids +
// pseudo-elements). ::before/::after own the pixels they paint (e.g. an icon-font
// glyph) but hang off a separate `pseudoElements` array, not `children`.
interface CdpNode {
  backendNodeId?: number;
  nodeName?: string;
  nodeType?: number;
  shadowRoots?: CdpNode[];
  distributedNodes?: CdpNode[]; // light-DOM nodes a <slot> renders in its place
  attributes?: string[];
  children?: CdpNode[];
  pseudoElements?: CdpNode[];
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

// Identifies one DOM node of the tab: backend ids are unique only within a renderer, and
// a cross-site iframe has its own (sid = its child session; none for the page itself).
export interface NodeRef {
  id: number;
  sid?: string;
}
const nodeKey = (n: NodeRef): string => `${n.sid ?? ""}/${n.id}`;
const axKey = (n: AXNode): string => `${n.sid ?? ""}/${n.backendDOMNodeId}`;

// --- Snapshot rendering (pure functions; unit-testable without a browser) ----

interface RenderItem {
  key: string; // identity of the element across snapshots of the same document
  depth: number;
  role: string;
  name: string;
  ref?: number;
  flags: string;
  value: string;
  url?: string;
  note?: string; // printed in place of the element, for lines that stand for several
}

function axText(v: AXValue | undefined): string {
  return typeof v?.value === "string" ? v.value : typeof v?.value === "number" ? String(v.value) : "";
}

// A node the agent can act on: it carries a [ref].
function isTarget(n: AXNode): boolean {
  return !n.ignored && n.backendDOMNodeId != null && (ACTIONABLE.has(axText(n.role)) || !!n.clickable);
}
// Chrome's own verdict that nobody can see or use this node, whatever box it reports
// (collapsed `hidden=until-found` content, inert content, content behind a modal).
const UNUSABLE = new Set(["notRendered", "notVisible", "inertElement", "inertSubtree", "activeModalDialog"]);
const isUnusable = (n: AXNode): boolean => !!n.ignored && !!n.ignoredReasons?.some((r) => UNUSABLE.has(r.name));
const squash = (t: string): string => t.replace(/\s+/g, " ").trim();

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
  withinNode?: NodeRef;
  since?: SeenPage; // report only what differs from this, when that is shorter
  onSeen?: (page: SeenPage, changesOnly: boolean) => void; // the page as it is now
  onScreen?: Set<string> | null; // a first look: when the page is long, these come first (null: unknown)
  withinRole?: string;
  urls?: boolean;
}

// Turn the flat AX node list into an indented tree: actionable elements (each
// with a [ref]) nested under the named containers that group them. Structural
// wrappers collapse (their children take their slot); only actionable nodes get
// a ref. interactive=true keeps only branches that contain actionables; otherwise
// named text/headings stay visible too.
//
// refOf supplies the [ref] of a node; it is the caller's job to keep that stable.
export function buildSnapshotTree(
  nodes: AXNode[],
  opts: SnapshotOpts,
  refOf: (node: AXNode) => number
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
  const showUrls = !!opts.urls || !!opts.grep || !!opts.withinNode || !!opts.withinRole;

  // The page's own origin, so same-site links can print as a path.
  const pageUrl = roots.map((r) => axProp(r, "url")).find((u): u is string => typeof u === "string");
  const origin = pageUrl && URL.canParse(pageUrl) ? new URL(pageUrl).origin : "";
  const linkUrl = (raw: string): string => {
    if (!URL.canParse(raw)) return raw;
    const u = new URL(raw);
    const path = (u.origin === origin ? "" : u.origin === "null" ? u.protocol : u.origin) + u.pathname;
    const rest = u.search + u.hash;
    // Long query strings are tracking payloads far more often than not; urls:true prints them.
    return path + (rest.length > MAX_QUERY && !opts.urls ? "?…" : rest);
  };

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

    if (isTarget(node)) {
      const url = roleStr === "link" && showUrls ? axProp(node, "url") : undefined;
      const self: RenderItem = { key: keyOf(node), depth: 0, role: roleStr, name, flags: flagsOf(node), value, url: typeof url === "string" ? linkUrl(url) : undefined };
      self.ref = refOf(node);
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
      const self: RenderItem = { key: keyOf(node), depth: 0, role: roleStr, name, flags: flagsOf(node), value };
      return { items: [self, ...deeper(childItems)], actionable: childAct };
    }
    return { items: childItems, actionable: childAct }; // drop self; children rise
  }

  let items: RenderItem[] = [];
  if (opts.withinNode) {
    // Scope to one element's subtree.
    const want = nodeKey(opts.withinNode);
    const target = nodes.find((n) => axKey(n) === want);
    if (!target) return "(within: that element is not on the current page - take a fresh snapshot)";
    items = build(target.nodeId).items;
  } else if (opts.withinRole) {
    // Scope to region(s) by container role (e.g. "dialog", "form", "navigation"),
    // or by a region's accessible name (e.g. "Customers mention"). Surrounding
    // quotes are part of how a name is written, not of the name itself.
    const want = squash(opts.withinRole).replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
    const shown = nodes.filter((n) => !n.ignored);
    let targets = shown.filter((n) => axText(n.role).toLowerCase() === want);
    if (!targets.length) {
      targets = shown.filter((n) => squash(axText(n.name)).toLowerCase() === want && !TEXT_ROLES.has(axText(n.role)) && axText(n.role) !== "InlineTextBox");
      // The region itself rather than, say, the heading that names it.
      const regions = targets.filter((n) => GROUPING.has(axText(n.role)));
      if (regions.length) targets = regions;
    }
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

  const printedUrl = new Map<string, number>(); // url -> the [ref] whose line shows it
  const narrowed = !!opts.grep || !!opts.withinNode || !!opts.withinRole;
  let maxText = narrowed ? Infinity : MAX_TEXT;
  const render = (it: RenderItem): string => {
    const indent = "  ".repeat(it.depth);
    if (it.note) return indent + it.note;
    const cut = it.name.length > maxText;
    if (it.role === "StaticText" && it.ref == null) return `${indent}${JSON.stringify(cut ? it.name.slice(0, maxText).trimEnd() + "…" : it.name)}${cut ? ` (+${it.name.length - maxText} chars)` : ""}`;
    const nm = !it.name ? "" : cut ? ` ${JSON.stringify(it.name.slice(0, maxText).trimEnd() + "…")} (+${it.name.length - maxText} chars)` : ` ${JSON.stringify(it.name)}`;
    const rf = it.ref != null ? ` [${it.ref}]` : "";
    const vl = it.value ? ` value=${JSON.stringify(it.value)}` : "";
    let ul = "";
    if (it.url) {
      const first = printedUrl.get(it.url);
      if (first == null && it.ref != null) printedUrl.set(it.url, it.ref);
      ul = first != null && it.url.length > 20 ? ` url=[${first}]` : ` url=${it.url}`;
    }
    return `${indent}${it.role}${nm}${rf}${vl}${it.flags}${ul}`;
  };
  const hay = (it: RenderItem): string => {
    // Include the printed `"name"` form too, so a pattern written against the
    // rendered line (e.g. `button "S"`) matches, not only the bare name (`S`).
    const q = it.name ? ` ${JSON.stringify(it.name)}` : "";
    return `${it.role}${q} ${it.name} ${it.value}${it.flags}`;
  };
  const found = (re: RegExp, it: RenderItem): boolean => re.test(hay(it)) || (it.role === "StaticText" && re.test(JSON.stringify(it.name)));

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

  if (opts.onSeen) {
    giveKeys(items);
    maxText = MAX_TEXT_CHANGED;
    const changes = opts.since ? changesSince(opts.since, items, render) : null;
    maxText = MAX_TEXT;
    const whole = changes == null ? 0 : items.reduce((n, it) => n + it.depth * 2 + it.name.length + it.role.length + it.value.length + 12, 0);
    const brief = changes != null && changes.length < Math.max(400, whole * 0.6);
    opts.onSeen(new SeenPage(items), brief);
    if (brief) return banner + changes;
    printedUrl.clear();
  }

  // grep: keep matching items PLUS their ancestor chain (so a hit shows its group
  // path, not a context-less line). Ancestors come from a running depth stack.
  let kept = items;
  let outlined = "";
  if (opts.grep) {
    const re = filterRegex(opts.grep);
    const matches = (it: RenderItem) => found(re, it);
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

  if (!narrowed) kept = foldOptions(kept);
  if (opts.onScreen !== undefined) {
    const f = firstLook(kept, opts.onScreen, render);
    printedUrl.clear();
    if (f) {
      kept = f.items;
      outlined = f.note;
    }
  }
  if (!narrowed) kept = joinText(kept);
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
  return banner + outlined + header + page.map(render).join("\n");
}

// Text Chrome generates (CSS content) has no element of its own; it is identified by
// giveKeys() from what is around it.
const keyOf = (n: AXNode): string => (n.backendDOMNodeId != null ? axKey(n) : "");

function giveKeys(items: RenderItem[]): void {
  const used = new Map<string, number>();
  const path: RenderItem[] = [];
  for (const it of items) {
    path.length = Math.min(path.length, it.depth);
    if (!it.key) it.key = `${path[it.depth - 1]?.key ?? ""}|${it.role}|${it.name}`;
    const n = used.get(it.key) ?? 0; // one element can appear as more than one line
    used.set(it.key, n + 1);
    if (n) it.key += `#${n}`;
    path[it.depth] = it;
  }
}

// What the page looked like at the last look the agent got, to report changes against.
export class SeenPage {
  readonly at = new Map<string, { order: number; look: string; label: string; focused: boolean; ref?: number; parent: string }>();
  constructor(items: RenderItem[]) {
    const path: string[] = [];
    items.forEach((it, order) => {
      path.length = Math.min(path.length, it.depth);
      this.at.set(it.key, { order, ref: it.ref, parent: path[it.depth - 1] ?? "", ...SeenPage.look(it) });
      path[it.depth] = it.key;
    });
  }
  static look(it: RenderItem): { look: string; label: string; focused: boolean } {
    const flags = it.flags.split(" ").filter((f) => f && f !== "focused");
    return {
      look: JSON.stringify([it.role, it.name, it.value, flags, it.url]),
      label: `${it.role === "StaticText" && it.ref == null ? "" : it.role + (it.name ? " " : "")}${it.name ? JSON.stringify(it.name) : ""}${it.ref != null ? ` [${it.ref}]` : ""}`,
      focused: it.flags.split(" ").includes("focused"),
    };
  }
}

// A year or country list is hundreds of lines the caller rarely wants to read. Show how it
// starts, what is chosen, and how it ends. `only` limits folding to those items.
function foldOptions(items: RenderItem[], only?: Set<RenderItem>): RenderItem[] {
  const out: RenderItem[] = [];
  for (let i = 0; i < items.length; ) {
    let end = i;
    while (end < items.length && items[end].role === "option" && items[end].depth === items[i].depth && (!only || only.has(items[end]))) end++;
    const run = items.slice(i, end);
    if (run.length <= MAX_OPTIONS) {
      out.push(...(run.length ? run : [items[i]]));
      i = Math.max(end, i + 1);
      continue;
    }
    const middle = run.slice(3, -1);
    const chosen = middle.filter((it) => /\b(selected|focused|checked)\b/.test(it.flags));
    out.push(...run.slice(0, 3), ...chosen);
    out.push({ ...run[3], key: "", ref: undefined, note: `(${middle.length - chosen.length} more options; doppel_snapshot grep finds one)` });
    out.push(run[run.length - 1]);
    i = end;
  }
  return out;
}

// What to show of a long page nobody has seen yet. Everything on screen, as a person would
// see it; then the headings of the rest, then its controls, until there is enough. Null when
// the page is short enough to show whole.
function firstLook(items: RenderItem[], onScreen: Set<string> | null, render: (it: RenderItem) => string): { items: RenderItem[]; note: string } | null {
  const cost = items.map((it) => render(it).length + 1);
  if (cost.reduce((a, b) => a + b, 0) <= LONG_PAGE) return null;
  const above: number[][] = []; // the lines each one sits under
  const path: number[] = [];
  items.forEach((it, i) => {
    path.length = Math.min(path.length, it.depth);
    above[i] = path.filter((p) => p != null);
    path[it.depth] = i;
  });
  const keep = new Set<number>();
  let spent = 0;
  const take = (want: (it: RenderItem) => boolean): void => {
    items.forEach((it, i) => {
      if (keep.has(i) || !want(it)) return;
      const add = [...above[i], i].filter((x) => !keep.has(x));
      const c = add.reduce((n, x) => n + cost[x], 0);
      if (spent + c > FIRST_LOOK) return;
      add.forEach((x) => keep.add(x));
      spent += c;
    });
  };
  take((it) => ALWAYS_SHOWN.has(it.role) || (!!onScreen?.has(it.key.split("#")[0]) && !GROUPING.has(it.role)));
  take((it) => it.role === "heading");
  take((it) => it.ref != null || !!it.note);
  const out = items.filter((_, i) => !keep.has(i));
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const lines = out.filter((it) => it.ref == null && !GROUPING.has(it.role)).length;
  return {
    items: items.filter((_, i) => keep.has(i)),
    note: `long page: what is on screen, then headings and controls further down. Left out: ${count(out.filter((it) => it.ref != null).length, "control")}, ${count(lines, "line")} of text; doppel_snapshot with grep or within shows them.\n`,
  };
}

// Short pieces of text side by side ("USD" "189" "per night") share a line.
function joinText(items: RenderItem[]): RenderItem[] {
  const short = (it: RenderItem): boolean => it.role === "StaticText" && it.ref == null && !it.note && it.name.length <= 40;
  const out: RenderItem[] = [];
  for (let i = 0; i < items.length; ) {
    let end = i;
    let len = 0;
    while (end < items.length && short(items[end]) && items[end].depth === items[i].depth && len + items[end].name.length <= 120) len += items[end++].name.length + 3;
    if (end - i > 1) out.push({ ...items[i], note: items.slice(i, end).map((it) => JSON.stringify(it.name)).join(" ") });
    else out.push(items[i]);
    i = Math.max(end, i + 1);
  }
  return out;
}

const MAX_GONE = 25; // removed lines listed one by one

function changesSince(old: SeenPage, items: RenderItem[], render: (it: RenderItem) => string): string {
  const present = new Set(items.map((it) => it.key));
  const gone = new Map([...old.at].filter(([k]) => !present.has(k)));
  // Pages often redraw a section as it was. A new line that reads exactly like one that
  // went is that line; only a control's [ref] is news.
  const twins = new Map<string, string[]>();
  for (const [k, v] of gone) (twins.get(v.look) ?? twins.set(v.look, []).get(v.look)!).push(k);

  const mark: string[] = [];
  const note: string[] = [];
  const oldOrder: number[] = [];
  items.forEach((it, i) => {
    const now = SeenPage.look(it);
    let was = old.at.get(it.key);
    if (!was) {
      const twin = twins.get(now.look)?.shift();
      if (twin != null) {
        was = gone.get(twin)!;
        gone.delete(twin);
        if (it.ref != null) note[i] = was.ref != null ? ` (was [${was.ref}])` : "";
      }
    }
    if (was && it.role !== "ListMarker") oldOrder.push(was.order); // bullets are all alike
    // Losing focus is implied by something else gaining it.
    mark[i] = !was ? "+" : was.look !== now.look || note[i] != null || (now.focused && !was.focused) ? "~" : "";
  });
  const moved = oldOrder.length - longestRise(oldOrder);
  if (!mark.some(Boolean) && !gone.size && !moved) return "(nothing on the page changed)";

  // Each new or changed line, under the unchanged lines that contain it.
  const keep = new Array<boolean>(items.length).fill(false);
  const path: number[] = [];
  items.forEach((it, i) => {
    path.length = Math.min(path.length, it.depth);
    if (mark[i]) {
      keep[i] = true;
      for (const p of path) if (p != null) keep[p] = true;
    }
    path[it.depth] = i;
  });
  const added = new Set(items.filter((_, i) => mark[i] === "+"));
  const shown = foldOptions(items.filter((_, i) => keep[i]), added);
  const at = new Map(items.map((it, i) => [it, i]));
  const out = shown.map((it) => {
    const i = at.get(it);
    return i == null ? `+ ${render(it)}` : `${mark[i] || " "} ${render(it)}${note[i] ?? ""}`;
  });

  // A section that went is one line, with how much was in it.
  const inside = new Map<string, number>();
  const tops: string[] = [];
  for (const [k, v] of gone) {
    let top = "";
    for (let p = v.parent; p; p = old.at.get(p)?.parent ?? "") if (gone.has(p)) top = p;
    if (top) inside.set(top, (inside.get(top) ?? 0) + 1);
    else tops.push(k);
  }
  for (const k of tops.slice(0, MAX_GONE)) out.push(`- ${gone.get(k)!.label}${inside.has(k) ? ` and ${inside.get(k)} inside` : ""}`);
  if (tops.length > MAX_GONE) out.push(`- (${tops.length - MAX_GONE} more gone)`);
  if (moved) out.push(`(${moved} unchanged line${moved > 1 ? "s" : ""} moved; doppel_snapshot shows the new order)`);
  return out.join("\n");
}

// Length of the longest increasing run (not necessarily adjacent): the lines that kept
// their relative order. The rest moved.
function longestRise(a: number[]): number {
  const tails: number[] = [];
  for (const x of a) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = x;
  }
  return tails.length;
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
      if (parent?.ref != null && parent.value.trim().toLowerCase() === n.trim()) drop[i] = true;
      const prev = items[i - 1];
      const next = items[i + 1];
      if (dup(parent) || (prev?.ref != null && dup(prev)) || (next?.ref != null && dup(next))) drop[i] = true;
    }
    stack.push(i);
  }
  return items.filter((_, i) => !drop[i]);
}

// DOM.scrollIntoViewIfNeeded takes its rect in screen pixels, unlike everything around it.
const screenRect = (r: { x: number; y: number; width: number; height: number }, dpr: number) => ({ x: r.x * dpr, y: r.y * dpr, width: r.width * dpr, height: r.height * dpr });

// Copies of the files under a new folder, keeping their names (the page sees only names).
// They stay until this server exits, since the page may read them at any later point.
function freshCopies(paths: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "doppel-upload-"));
  uploadDirs.add(dir);
  return paths.map((p, i) => {
    const sub = join(dir, String(i));
    mkdirSync(sub);
    const to = join(sub, basename(p));
    copyFileSync(p, to);
    return to;
  });
}
const uploadDirs = new Set<string>();
process.once("exit", () => {
  for (const d of uploadDirs) rmSync(d, { recursive: true, force: true });
});

const SUGGEST_CAP_MS = 1000;    // longest wait for a suggestion list to open after typing
const REACTS_TO_TYPING = new Set(["Enter", "Tab", "ArrowDown", "ArrowUp"]);
const CLOSING_CAP_MS = 450;     // closing animations of common dialog libraries take 150 to 300ms
const DIALOG_WAIT_MS = 1200;    // how long a dialog may cover a target before we report it
const MAX_LAYER_CONTROLS = 12;
const FRAME_READ_CAP_MS = 5000; // max wait for one cross-site iframe, so a hung one can't stall the page
const SETTLE_CAP_MS = 1000;     // max wait for a page to stop adding to itself
const QUIET_MS = 120;           // how long it must have stopped for
const ATTACH_CAP_MS = 30000;   // max wait for a tab to finish attaching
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
// Geometry of one element we may click: the target itself, one of its <label>s, or the
// container it stands for. Quads are relative to its own renderer's viewport.
interface Geom {
  id: number;
  quads: number[][] | null;
}
// How a cross-site iframe sits in its parent: the <iframe> element, where its content box
// starts, and the parent-space vectors of one CSS pixel along x and y inside the frame.
interface FrameLink {
  sid?: string; // the parent's session
  owner: number;
  origin: Point;
  ux: Point;
  uy: Point;
  vp: Viewport; // the parent's viewport
}
interface Sample {
  geoms: Geom[];
  vp: Viewport;
  path: FrameLink[]; // innermost first; empty for the page itself
}
// The nodes a click may land on and still be a click on the target.
interface Owned {
  nodes: Set<number>;
  nested: Map<number, number>; // nodes of other controls inside the target -> that control
  slottedText: Set<number>;
}
interface Probe {
  local: Point;
  hosts: Point[]; // the same pixel in each FrameLink's parent
  page: Point; // the same pixel in the page's viewport
}
interface Target {
  node: NodeRef;
  role: string;
  labels: number[];
}
// Where to act: x, y on the page for reporting; `at` in the element's own renderer, which
// is where input goes. (Routed through the page, input reaches a cross-site iframe only
// once the browser has drawn it in place, which a background tab may never do.)
type ActPoint = Point & { at: Point; sid?: string; attrs: Record<string, string>; keyboard?: string }; // keyboard: press this key instead, the element has focus

const add = (o: Point, ux: Point, uy: Point, p: Point): Point => ({ x: o.x + ux.x * p.x + uy.x * p.y, y: o.y + ux.y * p.x + uy.y * p.y });
const inside = (p: Point, vp: Viewport): boolean => p.x >= 0 && p.y >= 0 && p.x <= vp.w && p.y <= vp.h;

export class TabSession {
  readonly tabId: number;
  private bridge: Bridge;
  // A [ref] belongs to one DOM node for as long as its document lives, and a number is
  // never reused (across tabs either), so an old ref can go stale but never retarget.
  private static nextRef = 1;
  private refs = new Map<number, Target>();
  private refByNode = new Map<string, number>();
  private clickableIds = new Map<string | undefined, Set<number>>(); // the same, for role-less clickables
  private controls = new Map<string | undefined, Set<number>>(); // renderer -> nodes with an actionable role in the last snapshot
  private frames = new Map<string, { parent?: string; frameId: string }>(); // cross-site iframes: child session -> place
  private lostTo: string | null = null; // the page Chrome ended our session over, while the tab is still open
  private typedInto: Target | null = null; // what the last action typed into, until the next key press or click
  private mayHaveClosed = false; // a click or key press since the last look
  private acts = 0; // bumps on every input, for the shadow check
  private shadow = shadowEnabled()
    ? new ShadowCheck(
        (m, p = {}, ms = 15000) => this.bridge.cdp(m, p, this.tabId, ms, undefined, m === "DOMSnapshot.captureSnapshot"),
        () => `${this.acts}/${this.docGen}/${this.navSeq}`,
        async () => {
          const url = (await this.currentEntry())?.url ?? "";
          return URL.canParse(url) ? new URL(url).host : "";
        }
      )
    : null;
  private seen: { gen: number; page: SeenPage } | null = null; // the last whole-page look the agent got
  private uploads = new Map<string, string>(); // file input -> the paths last set on it
  private attached = false;
  private capture = new TabCapture(); // buffered network + console for THIS tab
  private onCdpEvt: ((m: CdpEvent) => void) | null = null; // persistent capture listener
  private runtimeConsole = false; // Tier-2 full page console (Runtime.enable) opt-in

  // Page lifecycle, kept current from the Page event stream (no polling).
  private mainFrameId: string | null = null;
  private docGen = 0; // bumps on every main-frame cross-document commit
  private loadedGen = 0; // docGen whose load event has fired
  private pageFocused = false; // the pointer has been on this page
  private navRequested = false; // the page asked for a main-frame navigation; the browser hasn't started it yet
  private navPending = false; // a main-frame cross-document navigation started but has not committed
  private navSeq = 0; // bumps when a main-frame cross-document navigation starts
  private sameDocSeq = 0; // bumps when the main frame navigates within its document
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

  /**
   * Called by the manager when Chrome tears down this tab's debugger session. `url` is
   * what the tab shows now, if it is still open.
   */
  markDetached(url?: string): void {
    this.attached = false;
    this.lostTo = url ?? null;
    this.seen = null;
    this.shadow?.reset();
    this.frames.clear();
    // What the page does while we are detached is unseen, so no ref can be trusted after.
    this.refs.clear();
    this.refByNode.clear();
    this.runtimeConsole = false;
    this.navRequested = this.navPending = false;
    this.pageFocused = false;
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

  private async ensureAttached(leaving = false, again = true): Promise<void> {
    if (this.attached) return;
    await this.bridge.attach(this.tabId, leaving);
    this.attached = true;
    this.lostTo = null;
    this.listen(); // subscribe before enabling, so no event is missed
    // All independent, so sent together (one renderer round trip, in order).
    // Focus emulation: Doppel's tabs open active:false, and Chrome occlusion-throttles
    // a backgrounded tab so synthetic input would silently no-op; emulating focus makes
    // input land without bringing the tab to front (Playwright/Puppeteer's trick).
    // Page: lifecycle + dialog events. Network + Log: read-only capture (stealth-safe).
    // All of it is required: a tab that misses its page events would look frozen, so a
    // failure here fails the attach. The time allowed covers a browser that is starting up.
    const setup = <T>(method: string, params: Record<string, unknown> = {}) => this.cdp<T>(method, params, ATTACH_CAP_MS);
    // An extension from before 0.9.0 refuses some of these by policy; it works without iframes.
    const unlessRefused = <T>(p: Promise<T>) =>
      p.catch((e: Error) => {
        if (e.message.includes("blocked by Doppel security policy")) return null;
        throw e;
      });
    try {
      const [frames] = await Promise.all([
        unlessRefused(setup<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")),
        setup("Emulation.setFocusEmulationEnabled", { enabled: true }),
        setup("Page.enable"),
        setup("DOM.enable"),
        setup("Accessibility.enable"),
        setup("Network.enable", { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 20_000_000 }),
        setup("Log.enable"),
        unlessRefused(setup("Performance.enable")), // counters only, for stillGrowing()
        unlessRefused(setup("Target.setAutoAttach")), // cross-site iframes
      ]);
      if (frames) this.mainFrameId = frames.frameTree.frame.id;
    } catch (e) {
      this.markDetached(this.lostTo ?? undefined);
      if (!again) throw e;
      // The page changed while attaching. Attach to what the tab shows now, which either
      // works or reports why it can't.
      await this.ensureAttached(leaving, false);
    }
  }

  // One persistent per-tab listener: network + console capture, and page lifecycle.
  // Retroactive by design: the agent can ask what the page already did.
  private listen(): void {
    if (this.onCdpEvt) return;
    this.onCdpEvt = (m: CdpEvent) => {
      if (m.tabId !== this.tabId) return;
      const method = m.method;
      if (method.startsWith("Target.")) this.onFrameEvent(method, m.params, m.sessionId);
      if (m.sessionId && method === "Page.frameNavigated") this.forgetRefs(m.sessionId);
      if (m.sessionId) return; // the rest describes the page itself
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

  // A cross-site iframe appeared or went away. Its own iframes report through it.
  private onFrameEvent(method: string, params: unknown, parent?: string): void {
    const p = params as { sessionId: string; targetInfo?: { targetId: string; type: string } };
    if (method === "Target.attachedToTarget" && p.targetInfo?.type === "iframe") {
      this.frames.set(p.sessionId, { parent, frameId: p.targetInfo.targetId });
      for (const m of ["Page.enable", "DOM.enable", "Accessibility.enable", "Target.setAutoAttach"]) {
        this.cdp(m, {}, 5000, p.sessionId).catch(() => undefined);
      }
    } else if (method === "Target.detachedFromTarget") {
      this.dropFrame(p.sessionId);
    }
  }
  // A frame's session outlives its document, and its next document may run in another
  // renderer that hands out the same node ids again.
  private forgetRefs(sid: string): void {
    for (const [ref, t] of this.refs) {
      if (t.node.sid !== sid) continue;
      this.refs.delete(ref);
      this.refByNode.delete(nodeKey(t.node));
    }
  }
  private dropFrame(sid: string): void {
    this.frames.delete(sid);
    this.forgetRefs(sid);
    for (const [child, f] of [...this.frames]) if (f.parent === sid) this.dropFrame(child);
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
        // normally here when the input is acknowledged (the browser's start event may not be).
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
        this.pageFocused = false;
        this.refs.clear();
        this.refByNode.clear();
        this.uploads.clear();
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
        if (this.isMainFrame(p.frameId)) this.sameDocSeq++;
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
    const loaded = await this.waitUntil(() => !this.pageLoading() || !!this.dialog || !this.attached, loadCapMs);
    const quiet = await this.waitUntil(() => this.capture.inflightForAction() === 0 || !!this.dialog || !this.attached, netCapMs);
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
    const r = await this.cdp<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId }, 30000).catch(() => null);
    this.capture.setBody(requestId, r ? { text: r.body, base64: r.base64Encoded } : null);
  }

  // Every CDP call is bound to THIS tab's id. The session never touches another tab.
  // `sid` addresses a cross-site iframe's renderer instead of the page's.
  private cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000, sid?: string): Promise<T> {
    return this.bridge.cdp<T>(method, params, this.tabId, timeoutMs, sid);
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
  private async runNavigation(command: Promise<unknown>): Promise<void> {
    const gen = this.docGen;
    const same = this.sameDocSeq;
    let reply: { errorText?: string; isDownload?: boolean } | null = null;
    let failed: Error | null = null;
    void command.then(
      (r) => {
        reply = (r ?? {}) as { errorText?: string; isDownload?: boolean };
        this.wake();
      },
      (e: Error) => {
        failed = e;
        this.wake();
      }
    );
    const deadline = Date.now() + LOAD_CAP_MS;
    const refused = () => (reply?.isDownload ? "the URL is a file download, not a page" : reply?.errorText);
    const done = await this.waitUntil(
      () => (this.docGen !== gen ? !this.pageLoading() : this.sameDocSeq !== same || !!refused() || (!!failed && !this.navPending)) || !!this.dialog || !this.attached,
      LOAD_CAP_MS
    );
    this.assertNoDialog();
    if (!this.attached) {
      throw new Error(
        this.lostTo
          ? `navigation was taken over: the tab now shows ${this.lostTo}, which Chrome does not let Doppel control (usually an ad blocker or another extension blocking the URL). The tab is still open; navigate to a different URL`
          : "the tab was closed during the navigation"
      );
    }
    // Chrome shows its own error page for a failed load, which also arrives as a new
    // document. An abort after one arrived is just the page moving on again.
    const why = refused();
    if (why && why !== "net::ERR_ABORTED" && this.docGen === gen) {
      // Let that error page arrive, so the next navigation doesn't take it for its own.
      await this.waitUntil(() => (this.docGen !== gen && !this.pageLoading()) || !this.attached, NAV_START_CAP_MS);
    }
    if (why && (this.docGen === gen || why !== "net::ERR_ABORTED")) throw new Error(`navigation failed: ${why}`);
    if (failed && this.docGen === gen) throw failed;
    if (!done && this.docGen === gen) throw new Error(`navigation did not complete within ${LOAD_CAP_MS / 1000}s`);
    // An interstitial (consent, sign-in sync) forwards to the real page as soon as it
    // loads; follow it, so the page reported is the one that was asked for.
    do {
      await this.waitReady(Math.max(0, deadline - Date.now()), NET_QUIET_CAP_MS);
    } while ((this.navRequested || this.navPending) && !this.dialog && this.attached && Date.now() < deadline);
  }

  async navigate(url: string): Promise<{ url: string; title?: string; loading?: boolean }> {
    await this.ensureAttached(true);
    this.assertNoDialog();
    this.capture.bumpAction();
    await this.runNavigation(this.cdp("Page.navigate", { url }, LOAD_CAP_MS));
    return { ...(await this.landed(url)), loading: this.pageLoading() || undefined };
  }

  // Where the tab ended up. It must still be a web page; if not, it is sent to
  // about:blank rather than left there.
  private async landed(fallbackUrl: string): Promise<{ url: string; title?: string }> {
    const entry = await this.currentEntry();
    const url = entry?.url ?? fallbackUrl;
    if (!/^https?:\/\//i.test(url) && url !== "about:blank") {
      await this.cdp("Page.navigate", { url: "about:blank" }).catch(() => undefined);
      throw new Error("navigation blocked: it did not land on a web page");
    }
    return { url, title: entry?.title };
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
    return this.landed(target.url);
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
    return this.landed("about:blank");
  }

  async snapshot(
    opts: { interactive?: boolean; grep?: string; offset?: number; limit?: number; within?: number | string; settle?: boolean; urls?: boolean; changes?: boolean; onBrief?: () => void } = {}
  ): Promise<string> {
    await this.ensureAttached();
    this.assertNoDialog();
    if (opts.grep) filterRegex(opts.grep); // reject a bad pattern before doing any work
    return this.withBusy(async () => {
      // `within` scopes the snapshot: a ref (number) to that element's subtree, or a
      // container role/name (string) like "dialog".
      const withinRole = typeof opts.within === "string" ? opts.within : undefined;
      const withinNode = typeof opts.within === "number" ? this.requireRef(opts.within).node : undefined;

      const giveUp = Date.now() + LOAD_CAP_MS;
      const read = async (): Promise<{ nodes: AXNode[]; settling: boolean }> => {
        // Never read a half-navigated page: wait out an in-flight main-frame navigation
        // and the page's own data fetches (both event-driven, capped).
        let stillBusy = await this.waitReady(opts.settle ? LOAD_CAP_MS : 10000, NET_QUIET_CAP_MS);
        this.assertNoDialog();
        // After an action the tree can still be hydrating. When asked to settle, also wait
        // while the page is still adding to itself, capped.
        let growing = !!opts.settle && (await this.stillGrowing());
        // A request or navigation the action set off can be announced only after the action
        // was acknowledged, so look again now that the page has gone quiet.
        const deadline = Date.now() + LOAD_CAP_MS;
        while (opts.settle && !stillBusy && !this.dialog && Date.now() < deadline && (this.navRequested || this.pageLoading() || this.capture.inflightForAction() > 0)) {
          stillBusy = await this.waitReady(LOAD_CAP_MS, NET_QUIET_CAP_MS);
          this.assertNoDialog();
          growing = await this.stillGrowing();
        }
        const [nav, doc] = [this.navSeq, this.docGen];
        let nodes = await this.readPage();
        // A dialog that was open before a click or key press may be fading out because of it.
        const dialog = opts.settle && this.mayHaveClosed ? nodes.find(isModal) : undefined;
        if (dialog?.backendDOMNodeId != null && this.seen?.page.at.has(axKey(dialog)) && (await this.goesAway(dialog))) nodes = await this.readPage();
        // Only a page that stayed put while it was read is the current one. This covers a
        // navigation announced just after the click that caused it was acknowledged.
        if (!stillBusy && (this.navSeq !== nav || this.docGen !== doc) && Date.now() < giveUp) return read();
        this.mayHaveClosed = false;
        return { nodes, settling: stillBusy || growing };
      };
      const page = await read().catch(async (e: Error) => {
        // Chrome ended the debugger session mid-read (the tab changed renderer under it).
        // Reading has no side effects, so attach again and read the page that is there now.
        if (!(await this.waitUntil(() => !this.attached, 500))) throw e;
        await this.ensureAttached();
        return read();
      });

      // Only a look at the whole page can serve as, or be compared with, the last one.
      const whole = !opts.interactive && !opts.grep && !opts.offset && opts.within == null;
      const since = opts.changes && this.seen?.gen === this.docGen ? this.seen.page : undefined;
      const onSeen = (p: SeenPage, brief: boolean): void => {
        this.seen = { gen: this.docGen, page: p };
        if (brief) opts.onBrief?.();
      };
      const tree = buildSnapshotTree(
        page.nodes,
        { interactive: opts.interactive, grep: opts.grep, offset: opts.offset, limit: opts.limit, withinNode, withinRole, urls: opts.urls, ...(whole ? { since, onSeen, ...(opts.changes ? { onScreen: await this.drawnOnScreen() } : {}) } : {}) },
        (n) => this.refOf(n)
      );
      if (this.shadow) setTimeout(() => void this.shadow?.run(), 0); // after this result is on its way
      return page.settling
        ? `${tree}\n\n(page still settling; if an expected control is missing, doppel_wait_for it or re-snapshot.)`
        : tree;
    });
  }

  // Did an open dialog close within the time closing animations take?
  private async goesAway(dialog: AXNode): Promise<boolean> {
    const deadline = Date.now() + CLOSING_CAP_MS;
    while (Date.now() < deadline) {
      const r = await this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: dialog.backendDOMNodeId, fetchRelatives: false }, 5000, dialog.sid).catch(() => null);
      const n = r?.nodes?.[0];
      if (!n || n.ignored || !isModal(n)) return true;
      await delay(50);
    }
    return false;
  }

  // Wait for the page to stop building itself (late-hydrating islands), capped: neither its
  // DOM nodes nor its event listeners have grown for a moment. Chrome keeps both counts, so
  // asking is nearly free however big the page is. Returns whether it was still growing.
  private async stillGrowing(): Promise<boolean> {
    const deadline = Date.now() + SETTLE_CAP_MS;
    let peak: number[] = [];
    let quietSince = Date.now();
    for (;;) {
      const r = await this.cdp<{ metrics: Array<{ name: string; value: number }> }>("Performance.getMetrics", {}, 5000).catch(() => null);
      if (!r) return delay(QUIET_MS).then(() => false); // an older extension refuses it
      const now = ["Nodes", "JSEventListeners"].map((n) => r.metrics.find((m) => m.name === n)?.value ?? 0);
      if (now.some((v, i) => v > (peak[i] ?? 0))) quietSince = Date.now(); // a drop is only garbage collection
      peak = now.map((v, i) => Math.max(v, peak[i] ?? 0));
      if (Date.now() - quietSince >= QUIET_MS) return false;
      if (Date.now() >= deadline) return true;
      await delay(QUIET_MS / 4);
    }
  }

  private async domIndex(sid: string | undefined, capMs: number): Promise<DomIndex | null> {
    const [snap, m] = await Promise.all([
      this.cdp<DomSnapshot>("DOMSnapshot.captureSnapshot", { computedStyles: SNAPSHOT_STYLES }, capMs, sid).catch(() => null),
      this.cdp<{ layoutViewport: { clientWidth: number }; cssLayoutViewport: { clientWidth: number } }>("Page.getLayoutMetrics", {}, capMs, sid).catch(() => null),
    ]);
    return snap && new DomIndex(snap, m && m.cssLayoutViewport.clientWidth > 0 ? m.layoutViewport.clientWidth / m.cssLayoutViewport.clientWidth : 1);
  }

  // The whole page as one accessibility tree: every visible frame grafted under its
  // <iframe>, plus the clickable elements only the DOM knows about.
  private async readPage(textOnly = false): Promise<AXNode[]> {
    const sids: Array<string | undefined> = [undefined, ...this.frames.keys()];
    const parts = await Promise.all(
      sids.map((sid) =>
        this.readRenderer(sid, textOnly).catch((e: Error) => {
          if (sid === undefined) throw e;
          return null; // the iframe went away while being read
        })
      )
    );
    const byKey = new Map<string, AXNode>();
    const nodes: AXNode[] = [];
    if (!textOnly) {
      this.controls.clear();
      this.clickableIds.clear();
    }
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      const part = parts[i];
      if (!part) continue;
      if (sid !== undefined) {
        // Parents come first in `frames`, so the host <iframe> is already in the tree,
        // unless it (or the frame around it) is hidden.
        const f = this.frames.get(sid);
        const host = f && part.owner != null ? byKey.get(nodeKey({ id: part.owner, sid: f.parent })) : undefined;
        if (!host || host.ignored || !part.nodes.length) continue;
        (host.childIds ??= []).push(part.nodes[0].nodeId);
      }
      for (const n of part.nodes) {
        nodes.push(n);
        if (n.backendDOMNodeId != null) byKey.set(axKey(n), n);
      }
      const controls = new Set<number>();
      const clickable = new Set<number>();
      const labels = new Set<number>();
      for (const n of part.nodes) {
        if (!isTarget(n)) continue;
        controls.add(n.backendDOMNodeId!);
        for (const l of labelIdsOf(n)) labels.add(l);
      }
      for (const c of part.dom?.clickables(controls, labels) ?? []) {
        let node = byKey.get(nodeKey({ id: c.id, sid }));
        if (!node) {
          const under = c.ancestors.map((id) => byKey.get(nodeKey({ id, sid }))).find(Boolean);
          if (!under || isUnusable(under)) continue;
          node = { nodeId: `dom/${sid ?? ""}/${c.id}`, sid, backendDOMNodeId: c.id, ignored: true };
          (under.childIds ??= []).push(node.nodeId);
          nodes.push(node);
          byKey.set(axKey(node), node);
        }
        if (isUnusable(node)) continue;
        node.clickable = true;
        if (node.ignored || !axText(node.role) || STRUCTURAL.has(axText(node.role))) {
          node.ignored = false;
          node.role = { value: "clickable" };
        }
        if (!axText(node.name).trim()) node.name = { value: c.name };
        clickable.add(c.id);
      }
      if (!textOnly) {
        this.controls.set(sid, controls);
        this.clickableIds.set(sid, clickable);
      }
    }
    return nodes;
  }

  // One renderer's frames (the page and its same-site iframes, or one cross-site iframe).
  private async readRenderer(sid: string | undefined, textOnly: boolean): Promise<{ nodes: AXNode[]; dom: DomIndex | null; owner?: number }> {
    type Tree = { frame: { id: string }; childFrames?: Tree[] };
    const place = sid !== undefined ? this.frames.get(sid) : undefined;
    const ownerOf = (frameId: string, session?: string) =>
      this.cdp<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }, 5000, session).then((r) => r.backendNodeId).catch(() => undefined);
    const [main, tree, dom, owner] = await Promise.all([
      this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, sid === undefined ? 30000 : FRAME_READ_CAP_MS, sid),
      this.cdp<{ frameTree: Tree }>("Page.getFrameTree", {}, 5000, sid).catch(() => null),
      textOnly ? null : this.domIndex(sid, sid === undefined ? 30000 : FRAME_READ_CAP_MS),
      place ? ownerOf(place.frameId, place.parent) : undefined,
    ]);

    // AX node ids are only unique within a frame.
    const own = (list: AXNode[], frameId: string): AXNode[] =>
      list.map((n) => ({ ...n, sid, nodeId: `${frameId}/${n.nodeId}`, childIds: n.childIds?.map((c) => `${frameId}/${c}`) }));
    const nodes = own(main.nodes, tree?.frameTree.frame.id ?? sid ?? "");
    const graft = async (frames: Tree[], into: AXNode[]): Promise<void> => {
      await Promise.all(
        frames.map(async (f) => {
          const id = await ownerOf(f.frame.id, sid);
          const host = into.find((n) => n.backendDOMNodeId === id && !n.ignored);
          if (!host) return; // hidden frame
          const r = await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId: f.frame.id }, 30000, sid).catch(() => null);
          if (!r?.nodes.length) return;
          const mine = own(r.nodes, f.frame.id);
          (host.childIds ??= []).push(mine[0].nodeId);
          nodes.push(...mine);
          await graft(f.childFrames ?? [], mine);
        })
      );
    };
    await graft(tree?.frameTree.childFrames ?? [], nodes.slice());
    if (sid === undefined) this.pageDom = dom;
    return { nodes, dom, owner };
  }

  private pageDom: DomIndex | null = null; // the page's own DOM at the last readPage

  // Keys of what the page is showing right now.
  private async drawnOnScreen(): Promise<Set<string> | null> {
    const vp = await this.viewportMetrics().catch(() => null);
    if (!vp || !this.pageDom) return null;
    return new Set([...this.pageDom.drawnBetween(vp.sy, vp.sy + vp.h)].map((id) => nodeKey({ id })));
  }

  private refOf(n: AXNode): number {
    const key = axKey(n);
    let ref = this.refByNode.get(key);
    if (ref == null) this.refByNode.set(key, (ref = TabSession.nextRef++));
    this.refs.set(ref, { node: { id: n.backendDOMNodeId!, sid: n.sid }, role: axText(n.role), labels: labelIdsOf(n) });
    return ref;
  }

  private requireRef(ref: number): Target {
    const t = this.refs.get(ref);
    if (t) return t;
    if (ref >= TabSession.nextRef) throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    throw new Error(`ref ${ref} is not from this tab's current page (it navigated or was reconnected, or the ref belongs to another tab); take a fresh doppel_snapshot`);
  }

  // --- Actionability engine -------------------------------------------------

  // Resolve ALL of the element's content quads (a line-wrapped element has one per
  // line), largest first. Falls back to the box model's single content quad. We
  // keep every quad so the hit-test can probe multiple real pixels of the element.
  private async resolveQuads(backendNodeId: number, sid?: string): Promise<number[][] | null> {
    const cq = await this.cdp<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId }, 5000, sid).catch(() => null);
    const quads = (cq?.quads ?? []).filter((q) => q.length >= 8 && quadArea(q) >= 1);
    if (quads.length) return quads.sort((a, b) => quadArea(b) - quadArea(a));
    const box = await this.cdp<{ model?: { content: number[]; width: number; height: number } }>(
      "DOM.getBoxModel",
      { backendNodeId },
      5000,
      sid
    ).catch(() => null);
    if (box?.model && quadArea(box.model.content) >= 1) return [box.model.content];
    return null;
  }

  // One geometry sample: the quads of each candidate, the viewport, and (inside a
  // cross-site iframe) where that frame sits on the page. Independent reads, sent together.
  private async sampleGeometry(ids: number[], sid?: string): Promise<Sample> {
    const [vp, path, ...quads] = await Promise.all([this.viewportMetrics(sid), this.framePath(sid), ...ids.map((id) => this.resolveQuads(id, sid))]);
    return { geoms: ids.map((id, i) => ({ id, quads: quads[i] })), vp, path };
  }

  private async framePath(sid?: string): Promise<FrameLink[]> {
    const path: Array<Promise<FrameLink>> = [];
    for (let cur = sid; cur !== undefined; ) {
      const f = this.frames.get(cur);
      if (!f) throw new Error("the iframe this element was in is gone; take a fresh doppel_snapshot");
      path.push(this.frameLink(f.frameId, f.parent));
      cur = f.parent;
    }
    return Promise.all(path);
  }
  private async frameLink(frameId: string, sid?: string): Promise<FrameLink> {
    const [{ backendNodeId: owner }, vp] = await Promise.all([
      this.cdp<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }, 5000, sid),
      this.viewportMetrics(sid),
    ]);
    const { model } = await this.cdp<{ model: { content: number[]; border: number[]; width: number; height: number } }>("DOM.getBoxModel", { backendNodeId: owner }, 5000, sid);
    // width/height are untransformed CSS px of the border box; its quad is what they became.
    const b = model.border;
    return {
      sid,
      owner,
      vp,
      origin: { x: model.content[0], y: model.content[1] },
      ux: { x: (b[2] - b[0]) / model.width, y: (b[3] - b[1]) / model.width },
      uy: { x: (b[6] - b[0]) / model.height, y: (b[7] - b[1]) / model.height },
    };
  }

  // The pixels of a sample worth hit-testing, in priority order (target first). Only
  // points visible in the viewport of the element's frame and of every frame around it.
  private probesOf(s: Sample, closer = false): Probe[] {
    const out: Probe[] = [];
    for (const g of s.geoms) {
      if (!g.quads) continue;
      const pts = quadProbePoints(g.quads[0], 0.5);
      if (closer) pts.push(...quadProbePoints(g.quads[0], 0.9).slice(1)); // near the corners too
      if (g.quads[1]) pts.push(quadCenter(g.quads[1]));
      for (const p of pts) {
        const local = { x: Math.round(p.x), y: Math.round(p.y) };
        if (!inside(local, s.vp)) continue;
        const hosts: Point[] = [];
        let at = local;
        for (const l of s.path) hosts.push((at = add(l.origin, l.ux, l.uy, at)));
        if (hosts.every((h, i) => inside(h, s.path[i].vp))) out.push({ local, hosts, page: { x: Math.round(at.x), y: Math.round(at.y) } });
      }
    }
    return out;
  }

  // The topmost node at a probe, in the element's own frame; or, when something in a
  // surrounding frame covers the iframe there, that node.
  private async hitTest(p: Probe, s: Sample, sid?: string): Promise<NodeRef | null> {
    const at = (pt: Point, vp: Viewport, session?: string) =>
      this.cdp<{ backendNodeId?: number }>(
        "DOM.getNodeForLocation",
        { x: Math.round(pt.x + vp.sx), y: Math.round(pt.y + vp.sy) }, // hit-testing is in document space
        5000,
        session
      ).then((r) => r.backendNodeId, () => undefined);
    const [own, ...outer] = await Promise.all([at(p.local, s.vp, sid), ...s.path.map((l, i) => at(p.hosts[i], l.vp, l.sid))]);
    for (let i = outer.length - 1; i >= 0; i--) {
      const id = outer[i];
      if (id != null && id !== s.path[i].owner) return { id, sid: s.path[i].sid };
    }
    return own != null ? { id: own, sid } : null;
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
  //
  // When nothing of the control is exposed, the page may have built it from two parts: an
  // accessible element and the visible content that is actually clicked. standIns() finds
  // that content from the DOM's structure.
  private async waitActionable(target: Target, timeoutMs = 5000): Promise<ActPoint> {
    const { id, sid } = target.node;
    const deadline = Date.now() + timeoutMs;
    // Clicking the label of a dropdown focuses it without opening it, so that is no stand-in.
    const ids = target.role === "combobox" ? [id] : [id, ...target.labels];

    let reason = "element not found";
    let scrollTo: number | null = id; // scroll on entry; again only if off-screen
    let prev: Sample | null = null;
    let owned: Owned | null = null;
    let lookedForStandIns = false;
    let centred = false;
    let onTop: { node: NodeRef; beside: number } | null = null; // what covered the target last
    let dialogSince = 0;
    let idle = 0;
    const adoptStandIns = async (own: Owned): Promise<boolean> => {
      if (lookedForStandIns) return false;
      lookedForStandIns = true;
      const s = await this.standIns(target.node);
      if (!s) return false;
      for (const n of s.nodes) own.nodes.add(n);
      if (!ids.includes(s.aim)) ids.push(s.aim);
      return true;
    };

    while (Date.now() < deadline) {
      const probes: Probe[] = prev ? this.probesOf(prev, idle > 0) : [];
      const scrollP: Promise<string> = scrollTo != null ? this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: scrollTo }, 5000, sid).then(() => "", (e: Error) => e.message) : Promise.resolve("");
      scrollTo = null;
      const base: Sample | null = prev;
      const [scrolled, sample, own, hits, desc]: [string, Sample, Owned, Array<NodeRef | null>, { nodeName: string; attrs: Record<string, string> } | null] = await Promise.all([
        scrollP,
        this.sampleGeometry(ids, sid),
        owned ?? this.ownedNodes(ids, target.node),
        Promise.all(probes.map((p) => this.hitTest(p, base!, sid))),
        this.nodeDescriptor(target.node),
      ]);
      // Chrome says so when the node is gone, or still in memory but out of the document.
      if (!desc || scrolled.includes("Node is detached from document")) throw new Error("this element is no longer on the page (the page re-rendered it); take a fresh doppel_snapshot");
      const { attrs } = desc;
      const enabled = isEnabledAttrs(attrs);
      owned = own;

      if (!sample.geoms.some((g) => g.quads)) {
        reason = "not visible";
        prev = null;
        scrollTo = id;
        // Component libraries draw their own checkbox or dropdown and keep the real <input>
        // with no visible area, for the keyboard. Use it as a keyboard user does.
        const key =
          desc.nodeName !== "INPUT" ? null
          : attrs["type"] === "checkbox" || attrs["type"] === "radio" ? "Space"
          : target.role === "combobox" ? (attrs["aria-expanded"] === "true" ? "Escape" : "ArrowDown")
          : null;
        if (enabled && key) {
          const focused = await this.cdp("DOM.focus", { backendNodeId: id }, 5000, sid).then(() => true, () => false);
          if (focused) return { x: 0, y: 0, at: { x: 0, y: 0 }, attrs, keyboard: key };
        } else {
          await adoptStandIns(own);
        }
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
      let cover: NodeRef | null = null;
      let exposed = false;
      for (let i = 0; i < probes.length; i++) {
        const hit = hits[i];
        if (!hit) continue;
        if (hit.sid === sid && own.nodes.has(hit.id)) {
          if (enabled) return { ...probes[i].page, at: probes[i].local, sid, attrs };
          exposed = true;
          break;
        }
        const inner = hit.sid === sid ? own.nested.get(hit.id) : undefined;
        cover ??= inner != null ? { id: inner, sid } : hit; // probes are target-first, so this names what covers the target itself
      }

      if (exposed) {
        reason = "disabled";
      } else if (!probes.length) {
        reason = "off-viewport";
        scrollTo = sample.geoms.find((g) => g.quads)?.id ?? id;
      } else if (cover) {
        const seen = sample.geoms.find((g) => g.quads)!;
        const blocker = await this.describeCover(cover, target.node, own.slottedText);
        if (blocker.sameElement) {
          own.nodes.add(cover.id);
          continue;
        }
        if (cover.sid === sid && !blocker.dialog) {
          if (await adoptStandIns(own)) {
            prev = null;
            continue;
          }
          // A control laid over the target as part of the same widget takes its clicks.
          if (enabled && blocker.clickable && (await this.isProxy(cover, target.node, sample.vp))) {
            const p = this.probesOf(sample)[0];
            return { ...p.page, at: p.local, sid, attrs };
          }
        }
        if (cover.sid === sid && !blocker.dialog && !centred) {
          centred = true;
          if ((await this.domIndex(sid, 15000))?.isPinnedOver(cover.id, id, sample.vp)) {
            await this.centre(target.node, seen.quads![0], sample.vp);
            prev = null;
            continue;
          }
        }
        reason = `covered by ${blocker.label}`;
        // The target as the covering frame sees it: itself, or the <iframe> it is inside.
        const beside = cover.sid === sid ? id : sample.path.find((l) => l.sid === cover!.sid)?.owner;
        onTop = beside != null ? { node: { id: blocker.dialog ?? cover.id, sid: cover.sid }, beside } : null;
        // Other covers may be on their way out (a spinner, a closing menu). An open dialog
        // stays until someone answers it, so there is no point waiting out the clock.
        if (blocker.dialog) {
          dialogSince ||= Date.now();
          if (Date.now() - dialogSince > DIALOG_WAIT_MS) break;
        } else {
          dialogSince = 0;
        }
      } else {
        reason = "covered";
        onTop = null;
      }
      prev = sample;
      idle++;
      await delay(Math.min(300, 60 * 1.5 ** (idle - 1))); // capped backoff while non-actionable
    }
    const help = reason.startsWith("covered by") && onTop ? await this.whatIsOnTop(onTop.node, onTop.beside).catch(() => "") : "";
    throw new Error(`element not actionable (${reason})${help}`);
  }

  // Scroll so the element sits mid-screen. Chrome only scrolls what is out of view, so ask
  // for a screen-high area around the element; it moves every scrolling panel it is in.
  private async centre(n: NodeRef, quad: number[], vp: Viewport): Promise<void> {
    const b = quadBounds(quad);
    const h = b.maxY - b.minY;
    const rect = screenRect({ x: 0, y: (h - vp.h) / 2, width: Math.max(1, b.maxX - b.minX), height: vp.h }, vp.dpr);
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: n.id, rect }, 5000, n.sid).catch(() => undefined);
  }

  private async isProxy(cover: NodeRef, target: NodeRef, vp: Viewport): Promise<boolean> {
    return (await this.domIndex(target.sid, 15000))?.isProxy(cover.id, target.id, vp) ?? false;
  }

  // Describe the layer covering a target, with refs for its controls, so the caller can
  // decide whether it needs an answer or just closing. Doppel never closes it by itself.
  private async whatIsOnTop(cover: NodeRef, beside: number): Promise<string> {
    const layer = (await this.domIndex(cover.sid, 15000))?.layerOf(cover.id, beside);
    if (!layer) return "";
    const nodes = await this.readPage();
    const refOf = (n: AXNode) => this.refOf(n);
    const inside = buildSnapshotTree(nodes, { interactive: true, withinNode: { id: layer.id, sid: cover.sid }, limit: 200 }, refOf);
    const controls = inside.split("\n").filter((l) => /^\s*\S+.*\[\d+\]/.test(l) && !l.startsWith("modal open:")).map((l) => l.trim());
    const text = layer.text ? `\nOn top: ${JSON.stringify(layer.text)}` : "";
    if (!controls.length) return `${text}\nIt has no controls to use. Try Escape, or doppel_screenshot to see it.`;
    const more = controls.length > MAX_LAYER_CONTROLS ? `\n  (${controls.length - MAX_LAYER_CONTROLS} more; doppel_snapshot shows all)` : "";
    return `${text}\n${controls.slice(0, MAX_LAYER_CONTROLS).map((l) => `  ${l}`).join("\n")}${more}\nAnswer or close it, whichever fits the task, then try again.`;
  }

  private async standIns(n: NodeRef): Promise<{ aim: number; nodes: Set<number> } | null> {
    return (await this.domIndex(n.sid, 15000))?.standIns(n.id, this.controls.get(n.sid) ?? new Set()) ?? null;
  }

  private sameGeometry(a: Sample, b: Sample): boolean {
    if (a.geoms.length !== b.geoms.length || a.path.length !== b.path.length) return false;
    for (let i = 0; i < a.path.length; i++) {
      const [p, q] = [a.path[i], b.path[i]];
      if (Math.abs(p.origin.x - q.origin.x) > 0.5 || Math.abs(p.origin.y - q.origin.y) > 0.5) return false;
      if (p.vp.sx !== q.vp.sx || p.vp.sy !== q.vp.sy) return false;
    }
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
  private async describeCover(
    cover: NodeRef,
    target: NodeRef,
    slottedText: Set<number>
  ): Promise<{ label: string; clickable: boolean; dialog?: number; sameElement?: boolean }> {
    const path = (n: NodeRef) =>
      this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: n.id, fetchRelatives: true }, 5000, n.sid).then((r) => r.nodes ?? [], () => []);
    const [node, ax, own] = await Promise.all([this.describe(cover, 1), path(cover), path(target)]);
    // Text slotted into the target hit-tests as its light-DOM parent, the component's host.
    if (node?.children?.some((c) => c.backendNodeId != null && slottedText.has(c.backendNodeId))) return { label: "", clickable: false, sameElement: true };
    // A dialog blocks what is outside it, not its own content.
    const dlg = ax.find((n) => !n.ignored && (axText(n.role) === "dialog" || axText(n.role) === "alertdialog"));
    if (dlg && !(cover.sid === target.sid && own.some((n) => n.backendDOMNodeId === dlg.backendDOMNodeId))) {
      const nm = axText(dlg.name).trim();
      return { label: `${axText(dlg.role)}${nm ? ` ${JSON.stringify(nm)}` : ""}`, clickable: false, dialog: dlg.backendDOMNodeId ?? cover.id };
    }
    if (!node?.nodeName) return { label: "another element", clickable: false };
    const attrs = attrMap(node.attributes);
    return { label: nodeLabel(node.nodeName, attrs), clickable: isClickableNode(node.nodeName, attrs) || node.nodeName === "INPUT" };
  }

  // The layout viewport in CSS px: its visible size (to reject off-screen probes) and
  // its scroll offset (to convert viewport points into the document space that
  // DOM.getNodeForLocation hit-tests in).
  private async viewportMetrics(sid?: string): Promise<Viewport> {
    const { cssLayoutViewport: lv, layoutViewport: real } = await this.cdp<{ cssLayoutViewport: { clientWidth: number; clientHeight: number; pageX: number; pageY: number }; layoutViewport: { clientWidth: number } }>(
      "Page.getLayoutMetrics",
      {},
      5000,
      sid
    );
    return { w: lv.clientWidth, h: lv.clientHeight, sx: lv.pageX, sy: lv.pageY, dpr: lv.clientWidth > 0 ? real.clientWidth / lv.clientWidth : 1 };
  }

  // Every node a click may land on and still count as hitting the target: the full
  // subtrees of the target and of its labels, including what they paint that is not a
  // child: shadow content, slotted content, and ::before/::after. Another control inside
  // (a link in a label, a button on a card) does something else, so it is kept apart.
  private async ownedNodes(ids: number[], target: NodeRef): Promise<Owned> {
    const { sid } = target;
    const own: Owned = { nodes: new Set(ids), nested: new Map(), slottedText: new Set() };
    const controls = this.controls.get(sid);
    const clickable = this.clickableIds.get(sid);
    const mine = new Set(ids);
    const collect = async (id: number): Promise<void> => {
      const root = await this.describe({ id, sid }, -1);
      const slotted: number[] = [];
      const walk = (n: CdpNode, inside?: number): void => {
        const nid = n.backendNodeId;
        if (nid != null) {
          if (inside == null && !mine.has(nid) && (controls?.has(nid) || clickable?.has(nid) || (n.nodeType === 1 && isClickableNode(n.nodeName ?? "", attrMap(n.attributes))))) inside = nid;
          if (inside != null) own.nested.set(nid, inside);
          else own.nodes.add(nid);
        }
        for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.pseudoElements ?? [])]) walk(c, inside);
        for (const c of n.distributedNodes ?? []) {
          if (c.backendNodeId == null || own.nodes.has(c.backendNodeId)) continue;
          if (c.nodeType === 3) own.slottedText.add(c.backendNodeId);
          else slotted.push(c.backendNodeId);
        }
      };
      if (root) walk(root);
      await Promise.all(slotted.map(collect));
    };
    await Promise.all(ids.map(collect));
    return own;
  }

  private async describe(n: NodeRef, depth: number): Promise<CdpNode | null> {
    const r = await this.cdp<{ node?: CdpNode }>("DOM.describeNode", { backendNodeId: n.id, depth, pierce: true }, 5000, n.sid).catch(() => null);
    return r?.node ?? null;
  }

  private async nodeDescriptor(n: NodeRef): Promise<{ nodeName: string; attrs: Record<string, string> } | null> {
    const node = await this.describe(n, 0);
    return node?.nodeName ? { nodeName: node.nodeName, attrs: attrMap(node.attributes) } : null;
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
  // The first input on a page marks it focused in every process that draws a part of it,
  // and a process whose frame has no focus yet then hands focus to the top page. Bring the
  // pointer over the page first, so that is done before a field in an iframe takes focus.
  private async enterPage(p: ActPoint): Promise<void> {
    if (p.sid !== undefined && !this.pageFocused) await this.inputOrDialog(this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y }, 12000));
    this.pageFocused = true;
  }

  private async dispatchClick(p: ActPoint, modifiers = 0): Promise<void> {
    await this.enterPage(p);
    const { x, y } = p.at;
    this.capture.bumpAction(); // new correlation window: requests from this click/type get tagged
    // The FIRST input to a freshly-opened background tab can stall (render-throttle
    // warmup); the generous timeout absorbs it. Warm clicks return in milliseconds.
    this.acts++;
    this.mayHaveClosed = true;
    const send = (type: string, rest: object = {}) => this.cdp("Input.dispatchMouseEvent", { type, x, y, modifiers, ...rest }, 12000, p.sid);
    const button = { button: "left", buttons: 1, clickCount: 1 };
    const pressed = Promise.all([send("mouseMoved"), send("mousePressed", button)]);
    // Chrome runs these in order. If it ended the debugger session after confirming the
    // press, the release got through and is what replaced the page: the click happened, and
    // only its reply was lost.
    const released = send("mouseReleased", button).catch(async (e: Error) => {
      await pressed;
      if (!(await this.waitUntil(() => !this.attached, 500)) || this.lostTo === null) throw e;
      this.navSeq++;
    });
    await this.inputOrDialog(Promise.all([pressed, released]));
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

  async click(ref: number): Promise<{ clicked: number; x: number; y: number; how?: "keyboard" | "option"; navigated?: boolean; popup?: string; dialog?: DialogInfo }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const target = this.requireRef(ref);
    return this.withBusy(async () => {
      const nav = this.navSeq;
      const pop = this.popupSeq;
      if (target.role === "option" && (await this.nodeDescriptor(target.node))?.nodeName === "OPTION") {
        this.capture.bumpAction();
        await this.inputOrDialog(this.bridge.selectOption(this.tabId, target.node.id, target.node.sid));
        return { clicked: ref, x: 0, y: 0, how: "option" as const, ...this.effects(nav, pop) };
      }
      const p = await this.waitActionable(target);
      const { x, y } = p;
      if (p.keyboard) {
        await this.pressKey(p.keyboard);
        return { clicked: ref, x, y, how: "keyboard" as const, ...this.effects(nav, pop) };
      }
      const newTab = opensNewTab(p.attrs);
      await this.dispatchClick(p, newTab ? NEW_TAB_MODIFIER : 0);
      // This link opens a tab, but its event can trail the click's acknowledgement. The
      // page may also have cancelled the click, hence the cap.
      if (newTab) await this.waitUntil(() => this.popupSeq !== pop || this.navSeq !== nav || !!this.dialog, NAV_START_CAP_MS);
      return { clicked: ref, x, y, ...this.effects(nav, pop) };
    });
  }

  // Insert text at the caret. A field that already has focus keeps its caret and
  // selection, so text typed after Control+a replaces what was selected. Otherwise the
  // field is clicked and the caret moved to the end of what it holds: a click alone would
  // leave it wherever the pointer happened to land. `replace` selects everything first.
  async type(ref: number, text: string, replace = false): Promise<{ typed: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const target = this.requireRef(ref);
    return this.withBusy(async () => {
      let field = await this.fieldState(target.node);
      const hadFocus = field.focused;
      if (!field.focused) {
        const p = await this.waitActionable(target);
        if (p.keyboard) throw new Error(`ref ${ref} is a ${target.role} that does not take typing; click it instead`);
        await this.dispatchClick(p);
        if (this.dialog) return { typed: 0 };
        field = await this.fieldState(target.node);
        if (replace && !field.focused) throw new Error(`ref ${ref} did not take focus, so its content can't be replaced; click the field that opened, then type into it`);
        if (field.focused && field.value && !replace) await this.editCommand("End", 35, "moveToEndOfDocument");
      } else {
        this.capture.bumpAction();
      }
      // Trusted input events, so React/controlled inputs update; one op for the whole
      // string, so it can't hang half-filled.
      if (replace && field.value) {
        await this.editCommand("a", 65, "selectAll");
        if (!text) await this.pressKey("Delete");
      }
      if (text) {
        await this.inputOrDialog(this.cdp("Input.insertText", { text }, 12000));
        this.typedInto = target;
        // Text goes to whatever has focus. If that is nothing, it went nowhere.
        if (!hadFocus && !this.dialog && !this.navRequested && !this.pageLoading() && (await this.fieldState(target.node)).value === field.value && (await this.nothingFocused()))
          throw new Error(`ref ${ref} did not keep focus, so nothing was typed; try again`);
      }
      return { typed: [...text].length };
    });
  }

  // Whether no element has focus, in the page or any iframe. Chrome marks a document
  // focused either way; that only counts if the document itself is what is being edited.
  private async nothingFocused(): Promise<boolean> {
    const nodes = await this.readPage(true).catch(() => null);
    const focused = nodes?.filter((n) => axProp(n, "focused") === true);
    if (!focused || focused.some((n) => axText(n.role) !== "RootWebArea")) return false;
    const editable = await Promise.all(
      focused.map(async (n) => {
        const r = await this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: n.backendDOMNodeId, fetchRelatives: false }, 5000, n.sid).catch(() => null);
        return !r?.nodes?.[0] || axProp(r.nodes[0], "editable") != null;
      })
    );
    return !editable.includes(true);
  }

  private async fieldState(n: NodeRef): Promise<{ focused: boolean; value: string }> {
    const r = await this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: n.id, fetchRelatives: false }, 5000, n.sid).catch(() => null);
    const ax = r?.nodes?.[0];
    return { focused: !!ax && axProp(ax, "focused") === true, value: ax ? axText(ax.value) : "" };
  }

  // A Control chord carried out as the named editing command, whatever the platform binds.
  private async editCommand(key: string, keyCode: number, command: string): Promise<void> {
    const ev = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: keyCode, modifiers: 2 };
    await Promise.all([
      this.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...ev, commands: [command] }, 5000),
      this.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...ev }, 5000),
    ]);
  }

  // Enter, Tab and the arrows mean something else once the page has reacted to what was
  // typed: Enter picks the suggestion instead of sending the form. A person sees the list
  // before pressing it, so give the page the same chance. A suggestion field gets until its
  // list opens, capped; any other field until the page is quiet.
  private async letTypingLand(): Promise<void> {
    const t = this.typedInto;
    if (!t) return;
    await this.waitReady(0, NET_QUIET_CAP_MS);
    await this.stillGrowing();
    if (t.role !== "combobox" && t.role !== "searchbox") return;
    const deadline = Date.now() + SUGGEST_CAP_MS;
    while (Date.now() < deadline) {
      const r = await this.cdp<{ nodes?: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: t.node.id, fetchRelatives: false }, 5000, t.node.sid).catch(() => null);
      const open = r?.nodes?.[0] && axProp(r.nodes[0], "expanded");
      if (open === undefined || open === null) return; // it doesn't say it has a list
      if (open === true || open === "true") break;
      await delay(50);
    }
    await this.stillGrowing(); // the list itself
  }

  // A key or chord: "Enter", "Shift+Tab", "Control+a", "a", "O", "ArrowDown".
  async pressKey(name: string): Promise<{ key: string; navigated?: boolean; popup?: string; dialog?: DialogInfo }> {
    await this.ensureAttached();
    this.assertNoDialog();
    this.capture.bumpAction();
    this.acts++;
    this.mayHaveClosed = true;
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
    if (REACTS_TO_TYPING.has(keyName)) await this.letTypingLand();
    this.typedInto = null;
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
    const { id, sid } = this.requireRef(ref).node;
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: id }, 5000, sid);
    return { scrolled: ref };
  }

  // Scroll the page itself by whole viewports (default one) or to an end. Asks for the
  // exact target rectangle, so it lands at once even in a background tab, where Chrome
  // does not run wheel-scroll animations.
  async scrollPage(to: "up" | "down" | "top" | "bottom", pages = 1): Promise<{ y: number; height: number; viewport: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    this.capture.bumpAction();
    const read = () =>
      this.cdp<{ cssLayoutViewport: { clientWidth: number; clientHeight: number; pageX: number; pageY: number }; layoutViewport: { clientWidth: number }; cssContentSize: { height: number } }>("Page.getLayoutMetrics", {}, 5000);
    const [m, doc] = await Promise.all([read(), this.cdp<{ root: CdpNode }>("DOM.getDocument", { depth: 1 }, 5000)]);
    const html = doc.root.children?.find((n) => n.nodeType === 1)?.backendNodeId;
    if (html == null) throw new Error("this page has no document to scroll");
    const view = m.cssLayoutViewport.clientHeight;
    const dpr = m.layoutViewport.clientWidth / m.cssLayoutViewport.clientWidth || 1;
    const last = Math.max(0, m.cssContentSize.height - view);
    const from = m.cssLayoutViewport.pageY;
    const want = to === "top" ? 0 : to === "bottom" ? last : from + (to === "down" ? 1 : -1) * pages * view;
    const y = Math.min(last, Math.max(0, want));
    if (y !== from) {
      // The rect is relative to <html>'s border box, which a page may offset by a margin.
      const top = (await this.boxTop(html)) + from;
      await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: html, rect: screenRect({ x: m.cssLayoutViewport.pageX, y: y - top, width: 1, height: view }, dpr) }, 5000);
    }
    const now = await read();
    return { y: now.cssLayoutViewport.pageY, height: now.cssContentSize.height, viewport: view };
  }
  private async boxTop(id: number): Promise<number> {
    const r = await this.cdp<{ model: { border: number[] } }>("DOM.getBoxModel", { backendNodeId: id }, 5000);
    return r.model.border[1];
  }

  async hover(ref: number): Promise<{ hovered: number; x: number; y: number }> {
    await this.ensureAttached();
    this.assertNoDialog();
    const target = this.requireRef(ref);
    return this.withBusy(async () => {
      const p = await this.waitActionable(target);
      const { x, y, at, sid } = p;
      if (p.keyboard) throw new Error("this control has no visible area to hover");
      await this.enterPage(p);
      await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...at }, 12000, sid);
      return { hovered: ref, x, y };
    });
  }

  // Find the <input type=file> for an upload: `ref` may BE the input, or a button/label
  // that wraps a hidden file input. Walk the ref's own subtree for the first file input.
  private async resolveFileInput(node: NodeRef): Promise<number | null> {
    const root = await this.describe(node, -1);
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
      n.shadowRoots?.forEach(walk);
    };
    walk(root ?? undefined);
    return found;
  }

  // Set local file(s) on a file input directly - no native OS picker. `ref` can point at
  // the input or a wrapper/label containing it; we resolve the real <input type=file> and
  // DOM.setFileInputFiles fires the trusted `change` event so the page uploads as normal.
  // Paths must be absolute and are existence-checked by the caller (mcp layer).
  async uploadFiles(ref: number, paths: string[]): Promise<{ files: string[] }> {
    await this.ensureAttached();
    const { node } = this.requireRef(ref);
    const inputId = await this.resolveFileInput(node);
    if (inputId == null) {
      throw new Error(`ref ${ref} is not a file input (no <input type=file> found in it)`);
    }
    // Chrome fires no change event when an input is given the paths it already holds, even
    // if the page has since discarded the file or its content differs. Same-named copies
    // under a new path are a new choice.
    const key = nodeKey({ id: inputId, sid: node.sid });
    const same = this.uploads.get(key) === paths.join("\n");
    const files = same ? freshCopies(paths) : paths;
    this.capture.bumpAction();
    await this.cdp("DOM.setFileInputFiles", { files, backendNodeId: inputId }, 10000, node.sid);
    this.uploads.set(key, paths.join("\n"));
    return { files: paths };
  }

  // The element's "signature" - what changes when a click registers. A stepper encodes
  // its live count in its own aria-label ("... Current Quantity N"); inputs carry a value.
  // Read via describeNode (already allowlisted). Empty if unreadable.
  private async elementSignature(node: NodeRef): Promise<string> {
    const d = await this.nodeDescriptor(node);
    return d ? `${d.attrs["aria-label"] ?? ""}|${d.attrs["value"] ?? ""}` : "";
  }

  /** The element's signature right now (capture before a batch action, for settleAfter). */
  async signatureOf(ref: number): Promise<string> {
    return this.elementSignature(this.requireRef(ref).node);
  }

  // Click, then CONFIRM it registered by watching the element's signature change. Some
  // controls silently debounce a too-fast repeat: the button never disables and the count
  // updates optimistically, yet a follow-up click arriving inside the debounce is dropped
  // with no DOM signal. A swallowed click leaves the signature unchanged, so we re-click
  // with backoff until it changes or we run out of tries. On the happy path the signature
  // changes within a frame and we return with no added delay. Used for same-target click
  // bursts in a batch (e.g. 10x "+"). Only for a control seen to report its state this way:
  // on any other an unchanged signature says nothing, and a retry would be an extra click.
  async clickConfirmed(ref: number, before: string, tries = 5): Promise<boolean> {
    for (let t = 0; t < tries; t++) {
      await this.click(ref);
      if (await this.waitSignatureChange(ref, before, 120)) return true;
      if (t + 1 < tries) await delay(60 * (t + 1)); // swallowed: back off past the debounce, then retry
    }
    return false;
  }

  private async waitSignatureChange(ref: number, before: string, capMs: number): Promise<boolean> {
    const { node } = this.requireRef(ref);
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      const sig = await this.elementSignature(node);
      if (sig && sig !== before) return true;
      await delay(FRAME_MS);
    }
    return false;
  }

  // Poll the accessibility tree until `text` appears (or timeout). AX names cover
  // most visible text, so this avoids injecting page JS. Returns whether it showed.
  async waitForText(text: string, timeoutMs = 10000): Promise<boolean> {
    await this.ensureAttached();
    const needle = text.toLowerCase();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.assertNoDialog();
      const nodes = await this.readPage(true).catch(() => []);
      if (nodes.some((n) => axText(n.name).toLowerCase().includes(needle) || axText(n.value).toLowerCase().includes(needle))) return true;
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
    if (!opts.fullPage) {
      // A picture's cost to the caller grows with its pixels; past this width it reads no better.
      const m = await this.cdp<{ cssLayoutViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }; layoutViewport: { clientWidth: number } }>("Page.getLayoutMetrics", {}, 5000).catch(() => null);
      const v = m?.cssLayoutViewport;
      const real = m?.layoutViewport.clientWidth ?? 0; // in device pixels
      if (v && real > SHOT_WIDTH) params.clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: SHOT_WIDTH / real };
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
    opts: { body?: "none" | "response" | "request" | "both"; headers?: boolean; maxBytes?: number } = {}
  ): Promise<string> {
    await this.ensureAttached();
    const want = opts.body ?? "response";
    const r = this.capture.reqByReqid(reqid);
    if (r && (want === "response" || want === "both") && !r.body && !r.bodyTried) {
      await this.fetchBody(r.requestId);
    }
    return this.capture.networkDetail(reqid, {
      includeReqBody: want === "request" || want === "both",
      includeRespBody: want === "response" || want === "both",
      headers: opts.headers,
      maxBytes: opts.maxBytes,
    });
  }

  /** The full response body for a reqid (for saveToFile). */
  async bodyOf(reqid: number): Promise<{ text: string; base64: boolean } | undefined> {
    const r = this.capture.reqByReqid(reqid);
    if (r && !r.body && !r.bodyTried) await this.fetchBody(r.requestId);
    return r?.body;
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
