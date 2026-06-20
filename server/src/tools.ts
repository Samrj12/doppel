// Doppel = the SessionManager: the spine everything hangs off. It owns the
// Bridge, a Map<tabId, TabSession>, and which tab is "active". Top-level tool
// calls (navigate/snapshot/click/type/...) delegate to the active session, so a
// single agent can also juggle multiple tabs, each with isolated state.

import { Bridge } from "./bridge";
import { TabSession } from "./session";

export class Doppel {
  private sessions = new Map<number, TabSession>();
  private activeTabId: number | null = null;

  constructor(private bridge: Bridge) {
    // When Chrome tears down a tab's debugger session (tab closed, DevTools
    // opened, crash), mark that session detached so its next op re-attaches (or
    // surfaces a clear error if the tab is truly gone).
    bridge.on("detached", (m: { tabId?: number }) => {
      if (m.tabId == null) return;
      const s = this.sessions.get(m.tabId);
      if (s) s.markDetached();
    });
  }

  /** Open a fresh tab inside Doppel's tab group and make it the active session. */
  async openTab(url = "about:blank"): Promise<number> {
    const { tabId } = await this.bridge.newTab(url);
    const session = new TabSession(this.bridge, tabId);
    await session.attach();
    this.sessions.set(tabId, session);
    this.activeTabId = tabId;
    return tabId;
  }

  /** The active session, creating a tab if none exists yet (navigate-first flows). */
  private async active(): Promise<TabSession> {
    if (this.activeTabId != null) {
      const s = this.sessions.get(this.activeTabId);
      if (s) return s;
    }
    await this.openTab("about:blank");
    return this.sessions.get(this.activeTabId!)!;
  }

  // --- Multi-tab management (plumbing; MCP tools wired in the next chunk) -----

  /** tabIds of all sessions Doppel currently controls. */
  listSessions(): number[] {
    return [...this.sessions.keys()];
  }

  /** Rich list of the tabs Doppel controls (url/title/active), for the agent. */
  async listTabs(): Promise<Array<{ tabId: number; url?: string; title?: string; active: boolean }>> {
    const all = await this.bridge.listTabs();
    return all
      .filter((t) => this.sessions.has(t.id))
      .map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.id === this.activeTabId }));
  }

  /** Switch the active tab to another session Doppel already controls. */
  selectTab(tabId: number): void {
    if (!this.sessions.has(tabId)) {
      throw new Error(`tab ${tabId} is not a Doppel session; open it via openTab`);
    }
    this.activeTabId = tabId;
  }

  /** Close a tab Doppel controls and drop its session. */
  async closeTab(tabId: number): Promise<void> {
    await this.bridge.detach(tabId).catch(() => undefined);
    this.sessions.delete(tabId);
    if (this.activeTabId === tabId) this.activeTabId = null;
  }

  // --- Delegations to the active tab ----------------------------------------

  async navigate(url: string): Promise<{ url: string }> {
    return (await this.active()).navigate(url);
  }
  async goBack(): Promise<{ url: string }> {
    return (await this.active()).goBack();
  }
  async goForward(): Promise<{ url: string }> {
    return (await this.active()).goForward();
  }
  async reload(ignoreCache?: boolean): Promise<{ url: string }> {
    return (await this.active()).reload(ignoreCache);
  }
  async snapshot(): Promise<string> {
    return (await this.active()).snapshot();
  }
  async click(ref: number): Promise<{ clicked: number; x: number; y: number }> {
    return (await this.active()).click(ref);
  }
  async type(ref: number, text: string): Promise<{ typed: number }> {
    return (await this.active()).type(ref, text);
  }
  async pressKey(name: string): Promise<{ key: string }> {
    return (await this.active()).pressKey(name);
  }
  async evalForDiagnostics(expression: string): Promise<unknown> {
    return (await this.active()).evalForDiagnostics(expression);
  }
}
