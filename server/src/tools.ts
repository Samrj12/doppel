// Doppel = the SessionManager: the spine everything hangs off. It owns the
// Bridge, a Map<tabId, TabSession>, and which tab is "active". Top-level tool
// calls (navigate/snapshot/click/type/...) delegate to the active session, so a
// single agent can also juggle multiple tabs, each with isolated state.

import { Bridge } from "./bridge";
import { TabSession } from "./session";
import { NetFilter, ConsoleFilter } from "./capture";

interface NewTab {
  newTab?: { tabId: number; url?: string };
  untrackedTab?: string;
}

export interface BatchOp {
  action: "click" | "type" | "press_key" | "hover";
  ref?: number;
  text?: string;
  key?: string;
  replace?: boolean;
}

// Tab groups are named by TASK PURPOSE (e.g. "27in Monitor", "Job Apply"),
// supplied by the agent. This convention cleans the label: strip junk, collapse
// spaces, capitalize all-lowercase words (leaving "27in", "iPhone" alone), cap
// length, fall back to "Doppel".
const MAX_GROUP_NAME = 16;
function formatGroupName(raw?: string): string {
  if (!raw) return "Doppel";
  let s = raw
    .replace(/[^\p{L}\p{N}\s\-&+/]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "Doppel";
  s = s
    .split(" ")
    .map((w) => (/^\p{Ll}+$/u.test(w) ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
  if (s.length > MAX_GROUP_NAME) {
    s = s.slice(0, MAX_GROUP_NAME).replace(/\s+\S*$/, "").trim() || s.slice(0, MAX_GROUP_NAME).trim();
  }
  return s || "Doppel";
}

export class Doppel {
  private sessions = new Map<number, TabSession>();
  private activeTabId: number | null = null;
  // Tabs a Doppel page opened itself (target=_blank links, window.open), by opener.
  private opened: Array<{ tabId: number; openerTabId: number; url?: string }> = [];
  private onOpened = new Set<() => void>();

  constructor(private bridge: Bridge) {
    // When Chrome tears down a tab's debugger session (tab closed, DevTools
    // opened, crash), mark that session detached so its next op re-attaches (or
    // surfaces a clear error if the tab is truly gone).
    bridge.on("detached", (m: { tabId?: number; reason?: string; url?: string }) => {
      if (m.tabId == null) return;
      const s = this.sessions.get(m.tabId);
      if (!s) return;
      s.markDetached(m.url);
      // The tab itself is gone: forget it, so the next op says so instead of
      // trying to re-attach to a dead id. (With a url, the tab is still open.)
      if (m.reason === "target_closed" && m.url === undefined) {
        this.sessions.delete(m.tabId);
        if (this.activeTabId === m.tabId) this.activeTabId = null;
      }
    });
    // The extension restarted or its connection dropped: every debugger session went with
    // it. Each tab re-attaches, fully set up, on its next use.
    bridge.on("disconnected", () => {
      for (const s of this.sessions.values()) s.markDetached();
    });
    // A page in a Doppel tab opened a new tab: it belongs to the same task, so Doppel
    // adopts it (the extension already grouped it with its opener).
    bridge.on("tabOpened", (m: { tabId?: number; openerTabId?: number; url?: string }) => {
      if (m.tabId == null || m.openerTabId == null || !this.sessions.has(m.openerTabId)) return;
      if (!this.sessions.has(m.tabId)) this.sessions.set(m.tabId, new TabSession(this.bridge, m.tabId));
      this.opened.push({ tabId: m.tabId, openerTabId: m.openerTabId, url: m.url });
      for (const w of [...this.onOpened]) w();
    });
  }

  // The tab `openerTabId` opened after `since` (an index into `opened`), waiting for
  // the extension's report of it (event-driven, capped).
  private awaitOpened(openerTabId: number, since: number, capMs: number): Promise<{ tabId: number; url?: string } | null> {
    const find = () => this.opened.slice(since).find((o) => o.openerTabId === openerTabId) ?? null;
    const hit = find();
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => {
      const check = () => {
        const h = find();
        if (h) done(h);
      };
      const done = (v: { tabId: number; url?: string } | null) => {
        clearTimeout(timer);
        this.onOpened.delete(check);
        resolve(v);
      };
      const timer = setTimeout(() => done(null), capMs);
      this.onOpened.add(check);
    });
  }

  /** Open a fresh tab in a purpose-named tab group and make it the active session. */
  async openTab(url = "about:blank", group?: string): Promise<number> {
    const { tabId } = await this.bridge.newTab(url, formatGroupName(group));
    const session = new TabSession(this.bridge, tabId);
    await session.attach();
    this.sessions.set(tabId, session);
    this.activeTabId = tabId;
    return tabId;
  }

  /** Name the active tab's group by task purpose (e.g. "27in Monitor"). */
  async setGroup(name: string): Promise<{ group: string }> {
    const session = this.current();
    const formatted = formatGroupName(name);
    await this.bridge.setGroup(session.tabId, formatted);
    return { group: formatted };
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

  /** The active session for a page action (click/type/...): never silently a blank new tab. */
  private current(): TabSession {
    const s = this.activeTabId != null ? this.sessions.get(this.activeTabId) : undefined;
    if (!s) throw new Error("no active Doppel tab (it was closed); use doppel_list_tabs / doppel_select_tab, or doppel_navigate to open one");
    return s;
  }

  // --- Multi-tab management (plumbing; MCP tools wired in the next chunk) -----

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

  /** Close a tab Doppel controls (actually removes it) and drop its session. */
  async closeTab(tabId: number): Promise<void> {
    // Prefer a real close; fall back to detach on older extensions that lack the op.
    await this.bridge.closeTab(tabId).catch(() => this.bridge.detach(tabId).catch(() => undefined));
    this.sessions.delete(tabId);
    if (this.activeTabId === tabId) this.activeTabId = null;
  }

  /**
   * Bulk-close orphaned Doppel debris tabs. Default: only the generic
   * "Doppel"/"Doppel Test" groups. `all:true` also closes purpose-named Doppel
   * task groups. Non-Doppel groups are never touched.
   */
  async cleanupTabs(opts: { all?: boolean } = {}): Promise<{ closed: number }> {
    const r = await this.bridge.closeDoppelTabs(opts).catch(() => ({ closed: 0 }));
    return r;
  }

  // --- Delegations to the active tab ----------------------------------------

  async navigate(url: string): Promise<{ url: string; title?: string }> {
    return (await this.active()).navigate(url);
  }
  async goBack(): Promise<{ url: string; title?: string }> {
    return this.current().goBack();
  }
  async goForward(): Promise<{ url: string; title?: string }> {
    return this.current().goForward();
  }
  async reload(ignoreCache?: boolean): Promise<{ url: string; title?: string }> {
    return this.current().reload(ignoreCache);
  }
  async snapshot(opts?: { interactive?: boolean; grep?: string; offset?: number; limit?: number; within?: number | string; settle?: boolean; urls?: boolean }): Promise<string> {
    return this.current().snapshot(opts);
  }
  /** The page after an action: what changed since the agent's last look, or all of it. */
  async look(): Promise<{ text: string; changesOnly: boolean }> {
    let changesOnly = false;
    const text = await this.current().snapshot({ settle: true, changes: true, onBrief: () => (changesOnly = true) });
    return { text, changesOnly };
  }
  async scroll(ref: number): Promise<{ scrolled: number }> {
    return this.current().scroll(ref);
  }
  async scrollPage(to: "up" | "down" | "top" | "bottom", pages?: number): Promise<{ y: number; height: number; viewport: number }> {
    return this.current().scrollPage(to, pages);
  }
  async handleDialog(accept: boolean, promptText?: string): Promise<{ type: string; message: string }> {
    return this.current().handleDialog(accept, promptText);
  }
  // An action that asked for a new tab (target=_blank, window.open) switches the active
  // tab to it, the way the user would follow the link.
  private async follow<T extends { popup?: string }>(s: TabSession, act: () => Promise<T>): Promise<Omit<T, "popup"> & NewTab> {
    const since = this.opened.length;
    const { popup, ...rest } = await act();
    if (popup === undefined) return rest;
    const tab = await this.awaitOpened(s.tabId, since, 5000);
    if (!tab) return { ...rest, untrackedTab: popup }; // opened, but not reported to Doppel
    this.activeTabId = tab.tabId;
    return { ...rest, newTab: { tabId: tab.tabId, url: tab.url || popup } };
  }
  async click(ref: number) {
    const s = this.current();
    return this.follow(s, () => s.click(ref));
  }
  async type(ref: number, text: string, replace?: boolean): Promise<{ typed: number }> {
    return this.current().type(ref, text, replace);
  }
  async pressKey(name: string) {
    const s = this.current();
    return this.follow(s, () => s.pressKey(name));
  }
  async hover(ref: number): Promise<{ hovered: number; x: number; y: number }> {
    return this.current().hover(ref);
  }
  async upload(ref: number, paths: string[]): Promise<{ files: string[] }> {
    return this.current().uploadFiles(ref, paths);
  }
  async networkList(f: NetFilter): Promise<string> {
    return this.current().networkList(f);
  }
  async networkDetail(reqid: number, opts: { body?: "none" | "response" | "request" | "both"; headers?: boolean; maxBytes?: number }): Promise<string> {
    return this.current().networkDetail(reqid, opts);
  }
  async networkBody(reqid: number): Promise<{ text: string; base64: boolean } | undefined> {
    return this.current().bodyOf(reqid);
  }
  async consoleList(f: ConsoleFilter & { pageConsole?: boolean }): Promise<string> {
    return this.current().consoleList(f);
  }
  async waitForText(text: string, timeoutMs?: number): Promise<boolean> {
    return this.current().waitForText(text, timeoutMs);
  }
  async screenshot(opts?: {
    fullPage?: boolean;
    format?: "png" | "jpeg" | "webp";
    quality?: number;
  }): Promise<{ data: string; format: "png" | "jpeg" | "webp" }> {
    return this.current().screenshot(opts);
  }

  // Apply a sequence of actions in one call (fewer agent round-trips). All ops
  // run against the same active tab, in order; stops at the first failure with a
  // clear "which op" error.
  async batch(ops: BatchOp[]): Promise<{ done: number; log: string[] }> {
    const session = this.current();
    const log: string[] = [];
    const showsState = new Map<number, boolean>(); // did the run's first click change the control's signature?
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      // A CLICK that's part of a same-target run (the prev or next op clicks the same ref,
      // e.g. 10x "+") is CONFIRMED: some controls silently debounce a too-fast repeat, so
      // we verify each click registered and re-click if it was swallowed. Standalone clicks
      // and other actions take the plain path with no added cost.
      const prev = ops[i - 1];
      const next = ops[i + 1];
      const confirmClick =
        op.action === "click" && op.ref != null &&
        ((next?.action === "click" && next.ref === op.ref) ||
          (prev?.action === "click" && prev.ref === op.ref));
      const before = confirmClick ? await session.signatureOf(op.ref!) : "";
      try {
        switch (op.action) {
          case "click":
            if (op.ref == null) throw new Error("click requires 'ref'");
            if (confirmClick) {
              const first = !showsState.has(op.ref);
              const changed = await session.clickConfirmed(op.ref, before, first || !showsState.get(op.ref) ? 1 : 5);
              if (first) showsState.set(op.ref, changed);
            }
            else await session.click(op.ref);
            log.push(`click [${op.ref}]`);
            break;
          case "hover":
            if (op.ref == null) throw new Error("hover requires 'ref'");
            await session.hover(op.ref);
            log.push(`hover [${op.ref}]`);
            break;
          case "type":
            if (op.ref == null || op.text == null) throw new Error("type requires 'ref' and 'text'");
            await session.type(op.ref, op.text, op.replace);
            log.push(`type [${op.ref}]`);
            break;
          case "press_key":
            if (!op.key) throw new Error("press_key requires 'key'");
            await session.pressKey(op.key);
            log.push(`press ${op.key}`);
            break;
          default:
            throw new Error(`unknown action '${(op as { action: string }).action}'`);
        }
      } catch (e) {
        throw new Error(
          `batch stopped at op ${i + 1}/${ops.length} (${op.action}): ${(e as Error).message}. Completed ${i}.`
        );
      }
    }
    return { done: ops.length, log };
  }
  async evalForDiagnostics(expression: string): Promise<unknown> {
    return this.current().evalForDiagnostics(expression);
  }
}
