// EXPERIMENT (branch virtual-tree): keep our own copy of the page's accessibility tree and
// update it like a virtual DOM. A complete but cheap DOM snapshot says what changed; the
// accessibility data is re-read only there. Not wired into the tools.

export interface AX {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}
type Cdp = <T = any>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;

const STYLES = ["display", "visibility", "content-visibility"];
const ID_REFS = ["aria-labelledby", "aria-describedby", "aria-details", "aria-owns", "aria-controls", "aria-activedescendant", "aria-errormessage", "aria-flowto", "for", "list", "popovertarget"];
// A change to one of these can alter what is exposed anywhere on the page.
const CONTROLS = new Set(["INPUT", "SELECT", "TEXTAREA", "BUTTON"]);
const HIDES = ["inert", "aria-hidden"];
const TEXTUAL = new Set(["StaticText", "LineBreak", "ListMarker"]);
const PAGE_WIDE = ["aria-modal", "popover"];

// One look at the DOM: a fingerprint per node, plus the structure needed to reason about it.
export class DomView {
  readonly print = new Map<number, string>();
  readonly parent = new Map<number, number>();
  readonly attrs = new Map<number, Record<string, string>>();
  readonly tag = new Map<number, string>();
  readonly byHtmlId = new Map<string, number[]>(); // an id can repeat across shadow roots
  readonly url: string;
  readonly root: number;
  fetchMs = 0;
  buildMs = 0;
  constructor(snap: any) {
    const S: string[] = snap.strings;
    const d = snap.documents[0]; // the main document; each frame would get its own view
    const N = d.nodes;
    const n = N.nodeType.length;
    const rare = (r: any): Map<number, unknown> => new Map((r?.index ?? []).map((i: number, k: number) => [i, r.value ? r.value[k] : 1]));
    const text = rare(N.textValue), input = rare(N.inputValue), checked = rare(N.inputChecked), selected = rare(N.optionSelected), pseudo = rare(N.pseudoType);
    const layout = new Map<number, string>();
    d.layout.nodeIndex.forEach((i: number, k: number) => {
      const [, , w, h] = d.layout.bounds[k];
      // Whether it is drawn and what text it draws (covers ::before content); not where.
      const s = `${d.layout.styles[k].map((x: number) => S[x]).join()}/${w > 0 && h > 0 ? 1 : 0}/${d.layout.text[k] >= 0 ? S[d.layout.text[k]] : ""}`;
      layout.set(i, (layout.get(i) ?? "") + s);
    });
    const id: number[] = N.backendNodeId;
    const kids: number[][] = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) if (N.parentIndex[i] >= 0) kids[N.parentIndex[i]].push(id[i]);
    this.root = id[0];
    this.url = `${S[d.documentURL]} ${S[d.baseURL]}`;
    for (let i = 0; i < n; i++) {
      const a: Record<string, string> = {};
      const raw: number[] = N.attributes[i] ?? [];
      for (let k = 0; k + 1 < raw.length; k += 2) a[S[raw[k]]] = S[raw[k + 1]] ?? "";
      this.attrs.set(id[i], a);
      this.tag.set(id[i], S[N.nodeName[i]] ?? "");
      if (a.id) (this.byHtmlId.get(a.id) ?? this.byHtmlId.set(a.id, []).get(a.id)!).push(id[i]);
      if (N.parentIndex[i] >= 0) this.parent.set(id[i], id[N.parentIndex[i]]);
      const { style: _s, ...rest } = a; // inline style matters only through what is drawn
      void _s;
      const str = (m: Map<number, unknown>) => (m.has(i) ? S[m.get(i) as number] : "");
      this.print.set(id[i], JSON.stringify([rest, N.nodeValue[i] >= 0 ? S[N.nodeValue[i]] : "", str(text), str(input), checked.has(i), selected.has(i), str(pseudo), layout.get(i) ?? null, kids[i]]));
    }
  }
  static async take(cdp: Cdp): Promise<DomView> {
    const t0 = performance.now();
    const raw = await cdp("DOMSnapshot.captureSnapshot", { computedStyles: STYLES }, 30000);
    const t1 = performance.now();
    const v = new DomView(raw);
    v.fetchMs = Math.round(t1 - t0);
    v.buildMs = Math.round(performance.now() - t1);
    return v;
  }
  same(o: DomView): boolean {
    if (this.print.size !== o.print.size) return false;
    for (const [k, v] of this.print) if (o.print.get(k) !== v) return false;
    return true;
  }
  *up(id: number): Generator<number> {
    for (let p = this.parent.get(id); p != null; p = this.parent.get(p)) yield p;
  }
}

export interface Update {
  mode: "same" | "patch" | "full";
  why?: string;
  dirty: number;
  regions: number;
  reads: number;
  missing?: number;
  split?: string;
}

export class VTree {
  dom!: DomView;
  nodes = new Map<string, AX>(); // AXNodeId -> node
  private byDom = new Map<number, string>(); // backend id -> AXNodeId
  rootId = "";
  focus: number | null = null;
  constructor(private cdp: Cdp) {}

  private index(n: AX): void {
    this.nodes.set(n.nodeId, n);
    if (n.backendDOMNodeId != null) this.byDom.set(n.backendDOMNodeId, n.nodeId);
  }
  async full(dom?: DomView): Promise<void> {
    const [d, r, f] = await Promise.all([dom ?? DomView.take(this.cdp), this.cdp("Accessibility.getFullAXTree", {}, 30000), this.focused()]);
    this.dom = d;
    this.focus = f;
    this.nodes.clear();
    this.byDom.clear();
    for (const n of r.nodes) this.index(n);
    this.rootId = r.nodes[0].nodeId;
  }

  // The focused element is not part of a DOM snapshot. Outside a shadow root `:focus` names
  // only its host, so follow it inward.
  private async focused(): Promise<number | null> {
    let at: number = (await this.cdp("DOM.getDocument", { depth: 0 })).root.nodeId;
    let found: number | null = null;
    for (;;) {
      const { nodeId } = await this.cdp("DOM.querySelector", { nodeId: at, selector: ":focus" }).catch(() => ({ nodeId: 0 }));
      if (!nodeId) return found;
      const { node } = await this.cdp("DOM.describeNode", { nodeId, depth: 1, pierce: true });
      found = node.backendNodeId;
      const shadow = node.shadowRoots?.find((x: any) => x.shadowRootType !== "user-agent");
      if (!shadow) return found;
      const pushed = await this.cdp("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [shadow.backendNodeId] }).catch(() => null);
      if (!pushed?.nodeIds?.[0]) return found;
      at = pushed.nodeIds[0];
    }
  }

  async update(): Promise<Update> {
    const old = this.dom;
    const [now, focus] = await Promise.all([DomView.take(this.cdp), this.focused()]);
    const looked = performance.now();
    const none = { split: `dom ${now.fetchMs} parse ${now.buildMs}`, dirty: 0, regions: 0, reads: 0 };
    const redo = async (why: string, dirty = 0): Promise<Update> => {
      await this.full(now);
      return { ...none, mode: "full", why, dirty };
    };
    if (now.root !== old.root) return redo("new document");
    if (now.url !== old.url) return redo("address changed"); // every relative link resolves anew

    const dirty = new Set<number>();
    for (const [id, p] of now.print) if (old.print.get(id) !== p) dirty.add(id);
    for (const [id, tag] of old.tag) {
      if (now.tag.has(id)) continue;
      const a = old.attrs.get(id)!;
      if ((tag === "DIALOG" && "open" in a) || PAGE_WIDE.some((k) => k in a)) return redo("an open modal was removed", dirty.size);
    }
    if (dirty.size > now.print.size / 3) return redo("most of the page changed", dirty.size);
    for (const id of dirty) {
      const [a, b] = [now.attrs.get(id) ?? {}, old.attrs.get(id) ?? {}];
      if (PAGE_WIDE.some((k) => a[k] !== b[k])) return redo("modal or popover changed", dirty.size);
      if (now.tag.get(id) === "DIALOG" && ("open" in a) !== ("open" in b)) return redo("dialog opened or closed", dirty.size);
    }

    // Outermost changed nodes; everything under each is re-read.
    const tops = [...dirty].filter((id) => {
      for (const p of now.up(id)) if (dirty.has(p)) return false;
      return true;
    });

    // Nodes whose own data can depend on something that changed elsewhere. `touched` grows to
    // a fixed point: whatever contains or refers to a touched node may take its name from it.
    const also = new Set<number>([now.root]);
    const touched = new Set<number>();
    const shownIn = new Map<string, string>(); // accessibility parent: follows slots and aria-owns
    for (const n of this.nodes.values()) for (const c of n.childIds ?? []) shownIn.set(c, n.nodeId);
    const touch = (start: number): void => {
      const queue = [start];
      while (queue.length) {
        const id = queue.pop()!;
        if (touched.has(id)) continue;
        touched.add(id);
        also.add(id);
        const p = now.parent.get(id) ?? old.parent.get(id);
        if (p != null) queue.push(p);
        for (let ax = shownIn.get(this.byDom.get(id) ?? ""); ax; ax = shownIn.get(ax)) {
          const b = this.nodes.get(ax)?.backendDOMNodeId;
          if (b != null) {
            queue.push(b);
            break;
          }
        }
      }
    };
    for (const id of dirty) touch(id);
    const refs: Array<[from: number, to: number]> = [];
    for (const [id, a] of now.attrs) {
      for (const k of ID_REFS) {
        if (!a[k]) continue;
        for (const ref of a[k].split(/\s+/)) for (const to of [...(now.byHtmlId.get(ref) ?? []), ...(old.byHtmlId.get(ref) ?? [])]) refs.push([id, to]);
      }
    }
    // A control wrapped in a <label> takes its name from the label's text.
    for (const [id, t] of now.tag) if (CONTROLS.has(t)) for (const p of now.up(id)) if (now.tag.get(p) === "LABEL") refs.push([id, p]);
    for (let size = -1; size !== touched.size; ) {
      size = touched.size;
      for (const [from, to] of refs) {
        if (touched.has(to)) touch(from);
        if (dirty.has(from)) also.add(to);
      }
    }
    // State a page can set without leaving any trace in the DOM: focus, a form control's
    // mixed or validity state, and what a custom element says about itself in code.
    for (const f of [focus, this.focus]) if (f != null && now.print.has(f)) also.add(f);
    for (const [id, t] of now.tag) {
      const n = this.nodes.get(this.byDom.get(id) ?? "");
      if (CONTROLS.has(t) && t !== "BUTTON" ? !!n && !n.ignored : t.includes("-") && !!n && !n.ignored && !now.attrs.get(id)!.role && n.role?.value !== "generic") also.add(id);
    }

    const underTop = (id: number): boolean => {
      if (tops.includes(id)) return true;
      for (const p of now.up(id)) if (topSet.has(p)) return true;
      return false;
    };
    const topSet = new Set(tops);
    const single = [...also].filter((id) => now.print.has(id) && !underTop(id));
    if (single.length + tops.length > 400) return redo("too many separate reads", dirty.size);

    // A changed node that has no accessibility node of its own (text, pseudo-element, or
    // one that just stopped being drawn) is covered by its nearest ancestor that does.
    const roots = new Set<number>();
    // One that was hidden from or revealed to assistive technology changes what its parent exposes.
    for (const id of tops) {
      const tag = now.tag.get(id) ?? "";
      const [x, y] = [now.attrs.get(id) ?? {}, old.attrs.get(id) ?? {}];
      const viaParent = tag.startsWith("#") || tag.startsWith("::") || HIDES.some((k) => x[k] !== y[k]);
      roots.add((viaParent ? now.parent.get(id) : undefined) ?? id);
    }
    const planned = performance.now();
    const [subs, ones] = await Promise.all([
      Promise.all([...roots].map((id) => this.cdp("Accessibility.queryAXTree", { backendNodeId: id }, 30000).then((r) => r.nodes as AX[], () => null))),
      Promise.all(single.map((id) => this.cdp("Accessibility.getPartialAXTree", { backendNodeId: id, fetchRelatives: false }, 15000).then((r) => r.nodes as AX[], () => null))),
    ]);
    if (subs.some((s) => !s) || ones.some((s) => !s)) return redo("a changed node could not be read", dirty.size);
    for (const list of [...subs, ...ones]) for (const n of list ?? []) this.index(n);
    this.dom = now;
    this.focus = focus;

    // Any child we were told about but never saw: the tree changed shape outside our regions.
    const seen = new Set<string>();
    const stack: Array<[id: string, from: string]> = [[this.rootId, ""]];
    let missing = 0;
    while (stack.length) {
      const [id, from] = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const n = this.nodes.get(id);
      if (!n) {
        // Text nodes list line boxes, which the extension leaves out of every read.
        if (!TEXTUAL.has(String(this.nodes.get(from)?.role?.value))) missing++;
        continue;
      }
      for (const c of n.childIds ?? []) stack.push([c, id]);
    }
    if (missing) return redo("part of the tree was not read", dirty.size);
    for (const id of [...this.nodes.keys()]) if (!seen.has(id)) this.nodes.delete(id);
    return { mode: "patch", split: `dom ${now.fetchMs} parse ${now.buildMs} plan ${Math.round(planned - looked)} ax ${Math.round(performance.now() - planned)}`, dirty: dirty.size, regions: roots.size, reads: roots.size + single.length, missing };
  }

  lines(): string[] {
    return readable([...this.nodes.values()], this.rootId);
  }
}

const PROPS = new Set(["disabled", "checked", "expanded", "selected", "required", "readonly", "invalid", "pressed", "modal", "focused", "url"]);
/** What a reader of the page gets, in order: role, name, value and state of each exposed node. */
export function readable(nodes: AX[], rootId: string, ids = true): string[] {
  const by = new Map(nodes.map((n) => [n.nodeId, n]));
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number): void => {
    const n = by.get(id);
    if (!n || seen.has(id)) return;
    seen.add(id);
    const role = n.role?.value;
    if (role === "InlineTextBox") return;
    const show = !n.ignored && role !== "none" && role !== "generic";
    if (show) {
      const props = (n.properties ?? []).filter((p) => PROPS.has(p.name)).map((p) => `${p.name}=${String(p.value?.value)}`).sort();
      out.push(`${"  ".repeat(depth)}${role} ${JSON.stringify(n.name?.value ?? "")} ${JSON.stringify(n.value?.value ?? "")} ${props.join(" ")}${ids ? ` #${n.backendDOMNodeId ?? ""}` : ""}`);
    }
    for (const c of n.childIds ?? []) walk(c, depth + (show ? 1 : 0));
  };
  walk(rootId, 0);
  return out;
}
