// The automation primitives, composed from raw CDP. This is where "be fast and
// human-like" actually happens:
//   - perceive via the accessibility tree (structured, tiny) instead of screenshots
//   - act via Input.dispatchMouseEvent (trusted native events), not JS .click()
//   - keep stable node refs so acting is a direct CDP call, not a re-find
//
// Note: we deliberately never call Runtime.enable. The whole snapshot/click path
// uses DOM, Accessibility, Page and Input only - so we don't trip the classic
// Runtime.enable CDP-detection leak. (Runtime.evaluate is used ONLY in
// evalForDiagnostics, for the stealth self-check, never in the hot path.)

import { Bridge, CdpEvent } from "./bridge";

// AX roles that are worth surfacing to the agent as actionable targets.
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

const MAX_SNAPSHOT_LINES = 300;

export class Doppel {
  private snapshotMap = new Map<number, number>(); // ref -> backendDOMNodeId
  private attachedTab: number | null = null;

  constructor(private bridge: Bridge) {
    bridge.on("detached", (m: { tabId?: number }) => {
      if (m.tabId === this.attachedTab) this.attachedTab = null;
    });
  }

  private async ensureAttached(): Promise<number> {
    const { tabId } = await this.bridge.attach();
    this.attachedTab = tabId;
    return tabId;
  }

  /** Resolve once a one-shot CDP event arrives for the attached tab. */
  private waitForEvent(method: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const onEvt = (m: CdpEvent) => {
        if (m.method !== method) return;
        if (this.attachedTab != null && m.tabId !== this.attachedTab) return;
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
    await this.bridge.cdp("Page.enable");
    const loaded = this.waitForEvent("Page.loadEventFired", 30000).catch(() => undefined);
    await this.bridge.cdp("Page.navigate", { url });
    await loaded;
    // Read the resolved URL without touching Runtime.
    const hist = await this.bridge
      .cdp<{ currentIndex: number; entries: Array<{ url: string }> }>("Page.getNavigationHistory")
      .catch(() => null);
    const finalUrl = hist?.entries?.[hist.currentIndex]?.url ?? url;
    return { url: finalUrl };
  }

  async snapshot(): Promise<string> {
    await this.ensureAttached();
    await this.bridge.cdp("DOM.enable").catch(() => undefined);
    await this.bridge.cdp("Accessibility.enable").catch(() => undefined);

    const { nodes } = await this.bridge.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {});
    this.snapshotMap.clear();

    const lines: string[] = [];
    let ref = 0;
    for (const n of nodes) {
      if (n.ignored) continue;
      const role = n.role?.value as string | undefined;
      if (!role || STRUCTURAL.has(role)) continue;
      const name = typeof n.name?.value === "string" ? (n.name!.value as string).trim() : "";
      const isActionable = ACTIONABLE.has(role);
      if (!isActionable && !name) continue;
      if (n.backendDOMNodeId == null) continue;

      ref++;
      this.snapshotMap.set(ref, n.backendDOMNodeId);
      const val = typeof n.value?.value === "string" && n.value.value ? ` value=${JSON.stringify(n.value.value)}` : "";
      const named = name ? ` ${JSON.stringify(name)}` : "";
      lines.push(`[${ref}] ${role}${named}${val}`);
      if (lines.length >= MAX_SNAPSHOT_LINES) {
        lines.push(`... (truncated at ${MAX_SNAPSHOT_LINES} elements)`);
        break;
      }
    }
    return lines.join("\n") || "(no actionable elements found)";
  }

  async click(ref: number): Promise<{ clicked: number; x: number; y: number }> {
    const backendNodeId = this.snapshotMap.get(ref);
    if (backendNodeId == null) {
      throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    }
    await this.ensureAttached();
    await this.bridge.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);

    const box = await this.bridge.cdp<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId });
    const q = box.model.content; // [x1,y1, x2,y2, x3,y3, x4,y4]
    const x = (q[0] + q[2] + q[4] + q[6]) / 4;
    const y = (q[1] + q[3] + q[5] + q[7]) / 4;

    // Trusted native events: move, press, release.
    await this.bridge.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.bridge.cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await this.bridge.cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    return { clicked: ref, x, y };
  }

  /** Diagnostics only (stealth self-check). NOT used by snapshot/click. */
  async evalForDiagnostics(expression: string): Promise<unknown> {
    await this.ensureAttached();
    const r = await this.bridge.cdp<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    return r?.result?.value;
  }
}
