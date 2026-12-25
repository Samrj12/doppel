// The page's DOM as Chrome's own DOMSnapshot reports it: structure, geometry, computed
// cursor, and whether a node has a click listener. Read-only and page-invisible. It
// answers two questions the accessibility tree cannot:
//   - which elements are clickable without having an accessibility role
//   - which elements stand in for a control that has no exposed pixel of its own

interface Rare {
  index: number[];
}
interface SnapDoc {
  nodes: {
    parentIndex: number[];
    nodeType: number[];
    nodeName: number[];
    nodeValue: number[];
    backendNodeId: number[];
    attributes: number[][];
    contentDocumentIndex?: { index: number[]; value: number[] };
    isClickable?: Rare;
  };
  layout: { nodeIndex: number[]; styles: number[][]; bounds: number[][] };
}
export interface DomSnapshot {
  documents: SnapDoc[];
  strings: string[];
}

export const SNAPSHOT_STYLES = ["cursor", "visibility", "pointer-events", "position", "content-visibility"]; // order is read below

export interface Clickable {
  id: number; // backendNodeId
  name: string;
  ancestors: number[]; // backendNodeIds, nearest first
}

type Rect = [x: number, y: number, w: number, h: number];
const ELEMENT = 1;
const TEXT = 3;
const NATIVE = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
const CONTROL_ROLES = new Set([
  "button", "link", "checkbox", "radio", "switch", "tab", "option", "textbox", "searchbox", "combobox", "slider", "spinbutton",
  "menuitem", "menuitemcheckbox", "menuitemradio",
]);
const MAX_NAME = 80;
const SLACK = 2; // px

export class DomIndex {
  // Flattened over all documents, in document order (a parent always precedes its children).
  private parent: number[] = [];
  private type: number[] = [];
  private tag: string[] = [];
  private text: string[] = [];
  private attrs: number[][] = [];
  private box: Array<Rect | undefined> = [];
  private cursor: Array<string | undefined> = [];
  private fixed: boolean[] = [];
  private sticky: boolean[] = [];
  private skipsContent: boolean[] = []; // content-visibility: hidden, e.g. hidden=until-found
  private reachable: boolean[] = []; // visible and not pointer-events: none
  private listens = new Set<number>();
  private at = new Map<number, number>(); // backendNodeId -> index
  readonly ids: number[] = [];

  // `scale`: how many snapshot pixels make one CSS pixel. Chrome measures snapshots in screen
  // pixels, so on a scaled display (125% is common on Windows) they are not the same.
  constructor(private snap: DomSnapshot, scale = 1) {
    const S = snap.strings;
    const base: number[] = [];
    let n = 0;
    for (const d of snap.documents) {
      base.push(n);
      n += d.nodes.nodeType.length;
    }
    const host: number[] = []; // document index -> flattened index of its <iframe>
    snap.documents.forEach((d, di) => {
      const o = d.nodes.contentDocumentIndex;
      o?.index.forEach((node, k) => (host[o.value[k]] = base[di] + node));
    });
    snap.documents.forEach((d, di) => {
      const b = base[di];
      const N = d.nodes;
      for (let i = 0; i < N.nodeType.length; i++) {
        this.parent.push(N.parentIndex[i] >= 0 ? b + N.parentIndex[i] : host[di] ?? -1);
        this.type.push(N.nodeType[i]);
        this.tag.push(S[N.nodeName[i]] ?? "");
        this.text.push(N.nodeType[i] === TEXT ? S[N.nodeValue[i]] ?? "" : "");
        this.attrs.push(N.attributes[i] ?? []);
        this.ids.push(N.backendNodeId[i]);
        this.at.set(N.backendNodeId[i], b + i);
      }
      for (const i of N.isClickable?.index ?? []) this.listens.add(b + i);
      d.layout.nodeIndex.forEach((node, k) => {
        this.box[b + node] = d.layout.bounds[k].map((v) => v / scale) as Rect;
        const [cursor, visibility, pointerEvents, position, contentVisibility] = d.layout.styles[k] ?? [];
        this.cursor[b + node] = S[cursor];
        this.skipsContent[b + node] = S[contentVisibility] === "hidden";
        this.fixed[b + node] = S[position] === "fixed";
        this.sticky[b + node] = S[position] === "sticky";
        this.reachable[b + node] = S[visibility] === "visible" && S[pointerEvents] !== "none";
      });
    });
  }

  private attr(i: number, name: string): string {
    const a = this.attrs[i];
    for (let k = 0; k + 1 < a.length; k += 2) if (this.snap.strings[a[k]] === name) return this.snap.strings[a[k + 1]] ?? "";
    return "";
  }

  private has(i: number, name: string): boolean {
    const a = this.attrs[i];
    for (let k = 0; k + 1 < a.length; k += 2) if (this.snap.strings[a[k]] === name) return true;
    return false;
  }

  /** Nodes of the page itself (not its iframes) drawn between two heights of the page. */
  drawnBetween(top: number, bottom: number): Set<number> {
    const out = new Set<number>();
    const n = this.snap.documents[0]?.nodes.nodeType.length ?? 0;
    for (let i = 0; i < n; i++) {
      const b = this.box[i];
      if (b && b[2] >= 1 && b[3] >= 1 && b[1] < bottom && b[1] + b[3] > top) out.add(this.ids[i]);
    }
    return out;
  }

  private hasBox(i: number): boolean {
    const b = this.box[i];
    return !!b && b[2] >= 1 && b[3] >= 1;
  }

  // The element where `cursor: pointer` starts: the author marked this box as clickable.
  private startsPointer(i: number): boolean {
    if (this.cursor[i] !== "pointer") return false;
    let p = this.parent[i];
    while (p >= 0 && this.cursor[p] === undefined) p = this.parent[p]; // unrendered (display: contents)
    return p < 0 || this.cursor[p] !== "pointer";
  }

  private within(i: number, ancestor: number): boolean {
    for (let k = i; k >= 0; k = this.parent[k]) if (k === ancestor) return true;
    return false;
  }

  // Elements a user can click that have no accessible role: those with a click listener,
  // or where the pointer cursor starts (pages that delegate their listeners to a root).
  // A wrapper around other controls counts only when it is both, since a listener alone
  // on a wrapper is usually that delegation, and only if it shows something beyond them:
  // otherwise it just duplicates the control inside. `controls` already have a ref; `covered`
  // are nodes whose click belongs to one of them (their labels).
  clickables(controls: Set<number>, covered: Set<number>): Clickable[] {
    const n = this.ids.length;
    // Is, or is inside, a control; or is inside content that is not painted, or that the
    // page hides from assistive technology (typically everything behind an open popup).
    const owned: boolean[] = new Array(n).fill(false);
    const muted: boolean[] = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      const p = this.parent[i];
      if (p >= 0) muted[i] = muted[p] || !!this.skipsContent[p] || (this.type[p] === ELEMENT && (this.attr(p, "aria-hidden") === "true" || this.has(p, "inert")));
      // A native control the page itself hides duplicates one that is exposed (an image
      // link next to its title link).
      if (NATIVE.has(this.tag[i]) && this.attr(i, "aria-hidden") === "true") muted[i] = true;
      owned[i] = muted[i] || (p >= 0 && owned[p]) || controls.has(this.ids[i]) || covered.has(this.ids[i]);
    }
    const holds: boolean[] = new Array(n).fill(false); // contains a control or a chosen clickable
    const loose: boolean[] = new Array(n).fill(false); // contains text that is in none of those
    const out: Clickable[] = [];
    for (let i = n - 1; i >= 0; i--) {
      let self = controls.has(this.ids[i]);
      if (!owned[i] && this.type[i] === ELEMENT && this.hasBox(i) && this.reachable[i] && this.tag[i] !== "HTML" && this.tag[i] !== "BODY" && this.tag[i] !== "IFRAME") {
        const listens = this.listens.has(i);
        const pointer = this.startsPointer(i);
        if (holds[i] ? listens && pointer && loose[i] : listens || pointer) {
          self = true;
          out.push({ id: this.ids[i], name: "", ancestors: this.ancestors(i) });
        }
      }
      const p = this.parent[i];
      if (p < 0) continue;
      if (self || holds[i]) holds[p] = true;
      if (!self && (loose[i] || (this.type[i] === TEXT && !!this.box[i] && this.text[i].trim() !== ""))) loose[p] = true;
    }
    this.nameAll(out);
    return out.reverse();
  }

  private ancestors(i: number): number[] {
    const a: number[] = [];
    for (let p = this.parent[i]; p >= 0; p = this.parent[p]) a.push(this.ids[p]);
    return a;
  }

  // Name each by its rendered text, else by a label found on it or inside it, else by
  // its class (all an unlabelled icon has).
  private nameAll(items: Clickable[]): void {
    const byIndex = new Map(items.map((c) => [this.at.get(c.id)!, { c, text: "", label: "" }]));
    if (!byIndex.size) return;
    for (let i = 0; i < this.ids.length; i++) {
      const text = this.type[i] === TEXT && this.box[i] ? this.text[i].trim() : "";
      const label = this.type[i] === ELEMENT ? this.attr(i, "aria-label") || this.attr(i, "title") || this.attr(i, "alt") : "";
      if (!text && !label) continue;
      for (let k = i; k >= 0; k = this.parent[k]) {
        const e = byIndex.get(k);
        if (!e) continue;
        if (text && e.text.length < MAX_NAME) e.text += (e.text ? " " : "") + text;
        if (label && !e.label) e.label = label;
      }
    }
    for (const [i, e] of byIndex) {
      const hint = this.attr(i, "id") || this.attr(i, "class").trim().split(" ")[0];
      e.c.name = (e.text || e.label || (hint ? `(${this.tag[i].toLowerCase()}.${hint})` : "")).replace(/\s+/g, " ").slice(0, MAX_NAME);
    }
  }

  // A control in its own right, going by the page as it is now.
  private isControl(i: number, known: Set<number>): boolean {
    return known.has(this.ids[i]) || NATIVE.has(this.tag[i]) || CONTROL_ROLES.has(this.attr(i, "role"));
  }

  private contains(outer: number, inner: number): boolean {
    const [o, n] = [this.box[outer], this.box[inner]];
    return !!o && !!n && n[0] >= o[0] - SLACK && n[1] >= o[1] - SLACK && n[0] + n[2] <= o[0] + o[2] + SLACK && n[1] + n[3] <= o[1] + o[3] + SLACK;
  }

  // The layer `cover` belongs to: the largest element around it that does not also hold
  // `target`. For a popup that is the popup as a whole, however deep the pixel hit is.
  layerOf(cover: number, target: number): { id: number; text: string } | null {
    const t = this.at.get(target);
    let top = this.at.get(cover);
    if (t == null || top == null || this.within(t, top)) return null;
    for (let p = this.parent[top]; p >= 0 && !this.within(t, p); p = this.parent[p]) top = p;
    const entry: Clickable = { id: this.ids[top], name: "", ancestors: [] };
    this.nameAll([entry]);
    return { id: entry.id, text: entry.name };
  }

  // Is `cover` part of something pinned to the screen (a sticky header, a cookie bar) that
  // `target` is not in? Scrolling moves the target out from under it, unless it fills the
  // screen.
  isPinnedOver(cover: number, target: number, view: { w: number; h: number }): boolean {
    const t = this.at.get(target);
    for (let k = this.at.get(cover) ?? -1; k >= 0; k = this.parent[k]) {
      if (!this.fixed[k] && !this.sticky[k]) continue;
      const b = this.box[k];
      return t != null && !this.within(t, k) && !!b && !(b[2] >= view.w - SLACK && b[3] >= view.h - SLACK);
    }
    return false;
  }

  // Is the clickable element `cover` part of the same widget as `target`, laid over it to
  // take its clicks (a transparent <input type=submit> on a styled button, a link over a
  // whole card)? Such a cover stays within the box of the element that holds them both. A
  // popup or full-page link does not: it is fixed, or fills the viewport.
  isProxy(cover: number, target: number, view: { w: number; h: number }): boolean {
    const c = this.at.get(cover);
    const t = this.at.get(target);
    if (c == null || t == null || !this.contains(c, t)) return false;
    const [, , w, h] = this.box[c]!;
    if (w >= view.w - SLACK && h >= view.h - SLACK) return false;
    if (this.within(c, t)) return true; // it fills the target from inside (a button in a link)
    let holder = c;
    while (holder >= 0 && !this.within(t, holder)) {
      if (this.fixed[holder]) return false;
      holder = this.parent[holder];
    }
    return holder >= 0 && this.tag[holder] !== "BODY" && this.tag[holder] !== "HTML" && (holder === c || this.contains(holder, c));
  }

  // The nodes that perform `id`'s click when `id` itself has no exposed pixel, plus the
  // element whose box to aim at.
  //
  // A control stretched over its whole container (an empty role=link laid across a
  // result row) stands for that container, so the container's own clickable-looking
  // content is what a user clicks. A control with no box at all stands for the nearest
  // clickable container around it. Other controls inside are never part of it.
  standIns(id: number, controls: Set<number>): { aim: number; nodes: Set<number> } | null {
    const t = this.at.get(id);
    if (t == null || !this.box[t]) return null; // not rendered at all: nothing stands for it
    let item = -1;
    const stretched = this.hasBox(t);
    if (stretched) {
      const [x, y, w, h] = this.box[t]!;
      for (let p = this.parent[t]; p >= 0; p = this.parent[p]) {
        const b = this.box[p];
        if (!b) continue;
        if (b[0] < x - SLACK || b[1] < y - SLACK || b[0] + b[2] > x + w + SLACK || b[1] + b[3] > y + h + SLACK) break;
        item = p;
      }
    } else {
      for (let p = this.parent[t]; p >= 0; p = this.parent[p]) {
        if (this.hasBox(p) && this.startsPointer(p)) {
          item = p;
          break;
        }
      }
    }
    if (item < 0 || this.tag[item] === "BODY" || this.tag[item] === "HTML") return null;
    const nodes = new Set<number>();
    for (let i = item; i < this.ids.length; i++) {
      if (!this.within(i, item) || this.cursor[i] !== "pointer") continue;
      if (stretched && !this.contains(t, i)) continue; // spills out of the control's own area
      let foreign = false;
      for (let k = i; k !== item && !foreign; k = this.parent[k]) foreign = k !== t && this.isControl(k, controls);
      if (!foreign) nodes.add(this.ids[i]);
    }
    return nodes.size ? { aim: this.ids[item], nodes } : null;
  }
}
