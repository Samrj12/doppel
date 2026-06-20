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

// Build a keyDown/keyUp payload for a single printable character. The `text`
// field is what makes Chromium actually insert the char and fire the trusted
// `input` event; key/code/keyCode add fidelity for handlers that read them.
function keyEventForChar(ch: string): Record<string, unknown> {
  const code = /^[a-z]$/i.test(ch) ? "Key" + ch.toUpperCase() : /^[0-9]$/.test(ch) ? "Digit" + ch : undefined;
  const vk = ch.toUpperCase().charCodeAt(0);
  return { key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class Doppel {
  private snapshotMap = new Map<number, number>(); // ref -> backendDOMNodeId
  private currentTab: number | null = null; // the tab in Doppel's group we drive

  constructor(private bridge: Bridge) {
    bridge.on("detached", (m: { tabId?: number }) => {
      if (m.tabId === this.currentTab) this.currentTab = null;
    });
  }

  // Every CDP call in this session targets our pinned group tab, never whatever
  // tab the user happens to have focused. This is what stops Doppel from
  // hijacking your other tabs mid-run.
  private cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    return this.bridge.cdp<T>(method, params, this.currentTab ?? undefined, timeoutMs);
  }

  /** Open a fresh tab inside Doppel's tab group and make it this session's target. */
  async openTab(url = "about:blank"): Promise<number> {
    const { tabId } = await this.bridge.newTab(url);
    this.currentTab = tabId;
    await this.bridge.attach(tabId);
    return tabId;
  }

  private async ensureAttached(): Promise<number> {
    // No session tab yet -> create one in the Doppel group. We never adopt the
    // user's active tab implicitly.
    if (this.currentTab == null) return this.openTab("about:blank");
    const { tabId } = await this.bridge.attach(this.currentTab);
    this.currentTab = tabId;
    return tabId;
  }

  /** Resolve once a one-shot CDP event arrives for the attached tab. */
  private waitForEvent(method: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const onEvt = (m: CdpEvent) => {
        if (m.method !== method) return;
        if (this.currentTab != null && m.tabId !== this.currentTab) return;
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
    // Read the resolved URL without touching Runtime.
    const hist = await this.bridge
      .cdp<{ currentIndex: number; entries: Array<{ url: string }> }>("Page.getNavigationHistory")
      .catch(() => null);
    const finalUrl = hist?.entries?.[hist.currentIndex]?.url ?? url;
    return { url: finalUrl };
  }

  async snapshot(): Promise<string> {
    await this.ensureAttached();
    await this.cdp("DOM.enable").catch(() => undefined);
    await this.cdp("Accessibility.enable").catch(() => undefined);

    const { nodes } = await this.cdp<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {});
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

  // Trusted native click at the center of a node's box. Shared by click() and
  // type() (typing focuses the field with a real click). Fail-fast 5s timeouts
  // so a stalled CDP call surfaces in seconds, not 15.
  private async clickBackendNode(backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId }, 5000).catch(() => undefined);

    const box = await this.cdp<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId }, 5000);
    const q = box.model.content; // [x1,y1, x2,y2, x3,y3, x4,y4]
    const x = (q[0] + q[2] + q[4] + q[6]) / 4;
    const y = (q[1] + q[3] + q[5] + q[7]) / 4;

    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 5000);
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, 5000);
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 1, clickCount: 1 }, 5000);
    return { x, y };
  }

  async click(ref: number): Promise<{ clicked: number; x: number; y: number }> {
    const backendNodeId = this.snapshotMap.get(ref);
    if (backendNodeId == null) {
      throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    }
    await this.ensureAttached();
    const { x, y } = await this.clickBackendNode(backendNodeId);
    return { clicked: ref, x, y };
  }

  async type(ref: number, text: string): Promise<{ typed: number }> {
    const backendNodeId = this.snapshotMap.get(ref);
    if (backendNodeId == null) {
      throw new Error(`unknown ref ${ref}; take a doppel_snapshot first`);
    }
    await this.ensureAttached();
    // Focus the field with a real trusted click (more reliable than DOM.focus,
    // which can hang for AX-sourced nodes, and more human).
    await this.clickBackendNode(backendNodeId);
    // One trusted insertion: fires a trusted `input` event (so React/controlled
    // inputs update), and can't hang or half-fill mid-string the way per-key
    // dispatch can. A humanized per-key "stealth typing" mode is a follow-up.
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

  /** Diagnostics only (stealth self-check). NOT used by snapshot/click. */
  async evalForDiagnostics(expression: string): Promise<unknown> {
    await this.ensureAttached();
    const r = await this.cdp<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
    });
    return r?.result?.value;
  }
}
