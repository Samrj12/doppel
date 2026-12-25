// The bridge: the MCP server's CLIENT connection to the long-lived Doppel daemon
// (see daemon.ts). Historically this class WAS the WebSocket server the
// extension dialed into; now the daemon owns that socket and multiplexes it, so
// multiple MCP servers (i.e. multiple Claude Code instances) can share one
// browser. Only the transport changed: this keeps the exact public API the rest
// of the server depends on, and it spawns the daemon on demand if none is up.
//
// This is still the reliability layer. Every request has a timeout that *rejects*
// instead of hanging the agent, which is the single biggest thing Browser MCP
// gets wrong.

import { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export interface TabInfo {
  id: number;
  url?: string;
  title?: string;
  active?: boolean;
  windowId?: number;
}

export interface CdpEvent {
  type: "event";
  tabId: number;
  sessionId?: string; // set when the event comes from a cross-site iframe's child session
  method: string;
  params: unknown;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class Bridge extends EventEmitter {
  readonly port: number;
  private token: string;
  private sock: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private authed = false; // authenticated to the daemon
  private extConnected = false; // the daemon reports the extension is live
  private extVersion: string | null = null;
  private closed = false;
  private reconnectDelay = 250;
  private lastSpawn = 0;
  private readonly startedAt = performance.now();
  private readonly debug = !!process.env.DOPPEL_DEBUG;

  constructor(port = 9333, token = "") {
    super();
    // Each TabSession adds a persistent cdpEvent listener for its network/console
    // capture; with several tabs that exceeds the default 10-listener warning cap.
    this.setMaxListeners(0);
    this.port = port;
    this.token = token;
    this.connect();
  }

  private dlog(msg: string): void {
    if (this.debug) console.error(`[doppel +${(performance.now() - this.startedAt).toFixed(0)}ms] ${msg}`);
  }

  // "connected" means the extension is reachable THROUGH the daemon, which is
  // what the rest of the server cares about (same semantics as before).
  get connected(): boolean {
    return !!this.sock && this.sock.readyState === WebSocket.OPEN && this.authed && this.extConnected;
  }

  get extensionVersion(): string | null {
    return this.extVersion;
  }

  // --- Connection lifecycle --------------------------------------------------

  private connect(): void {
    if (this.closed) return;
    if (this.sock && (this.sock.readyState === WebSocket.CONNECTING || this.sock.readyState === WebSocket.OPEN)) return;

    let sock: WebSocket;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${this.port}`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.sock = sock;
    this.authed = false;

    sock.on("open", () => {
      if (this.sock !== sock) return;
      this.dlog("daemon socket open; authenticating as client");
      try {
        sock.send(JSON.stringify({ type: "client-auth", token: this.token }));
      } catch {
        /* ignore */
      }
    });
    sock.on("message", (data) => {
      if (this.sock !== sock) return;
      this.handleMessage(data.toString());
    });
    sock.on("close", () => {
      if (this.sock !== sock) return;
      this.dlog("daemon socket closed");
      this.sock = null;
      const wasConnected = this.connected;
      this.authed = false;
      const wasExt = this.extConnected;
      this.extConnected = false;
      this.failAllPending("daemon connection lost");
      if (wasConnected || wasExt) this.emit("disconnected");
      this.scheduleReconnect();
    });
    sock.on("error", () => {
      /* a 'close' will follow and handle reconnect/spawn */
    });
  }

  // No daemon is listening yet (or it died): make sure one is coming up, then
  // retry. Spawning is idempotent - a loser of the bind race exits cleanly.
  private scheduleReconnect(): void {
    if (this.closed) return;
    this.maybeSpawnDaemon();
    setTimeout(() => this.connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 2000);
  }

  // Spawn the daemon detached so it OUTLIVES this MCP server and keeps serving
  // other instances. Works both bundled (node dist/daemon.js) and in dev
  // (tsx src/daemon.ts) by reusing this process's own runtime + loader flags.
  private maybeSpawnDaemon(): void {
    const now = Date.now();
    if (now - this.lastSpawn < 1500) return; // throttle so reconnect storms don't spawn-spam
    this.lastSpawn = now;
    try {
      const here = fileURLToPath(import.meta.url);
      const isTs = here.endsWith(".ts");
      const daemonScript = join(dirname(here), isTs ? "daemon.ts" : "daemon.js");
      const child = spawn(process.execPath, [...process.execArgv, daemonScript], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
      });
      child.unref();
      this.dlog("spawned daemon: " + daemonScript);
    } catch (e) {
      this.dlog("daemon spawn failed: " + (e as Error).message);
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (!this.authed) {
      if (msg.type === "auth_ok") {
        this.authed = true;
        this.reconnectDelay = 250;
        this.dlog("authenticated to daemon");
      } else if (msg.type === "auth_err") {
        this.dlog("daemon auth failed: " + (msg.error || "invalid token"));
        try {
          this.sock?.close();
        } catch {
          /* ignore */
        }
      }
      return;
    }

    if (msg.type === "ext-state") {
      this.setExtState(!!msg.connected, (msg.version as string | null) ?? null);
      return;
    }
    if (msg.type === "event") {
      this.emit("cdpEvent", msg as unknown as CdpEvent);
      return;
    }
    if (msg.type === "detached") {
      this.emit("detached", msg);
      return;
    }
    if (msg.type === "tabOpened") {
      this.emit("tabOpened", msg);
      return;
    }

    // Otherwise it's a response to one of our requests.
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(String(msg.error || "extension error")));
    }
  }

  private setExtState(connected: boolean, version: string | null): void {
    const wasConn = this.extConnected;
    this.extConnected = connected;
    // Surface a version handshake whenever the daemon first learns it (the old
    // bridge emitted "hello" off the extension's hello frame).
    if (version && version !== this.extVersion) {
      this.extVersion = version;
      this.emit("hello", { version });
    }
    if (connected && !wasConn) this.emit("connected");
    if (!connected && wasConn) {
      this.extVersion = null;
      this.emit("disconnected");
    }
  }

  private failAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  waitForExtension(timeoutMs = 60000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onConnected = () => {
        clearTimeout(timer);
        this.off("connected", onConnected);
        resolve();
      };
      const timer = setTimeout(() => {
        this.off("connected", onConnected);
        reject(new Error(`extension did not connect within ${timeoutMs}ms`));
      }, timeoutMs);
      this.on("connected", onConnected);
    });
  }

  // --- Requests (forwarded to the extension via the daemon) ------------------

  private request<T = unknown>(op: string, fields: Record<string, unknown> = {}, timeoutMs = 15000, label = op): Promise<T> {
    if (!this.sock || this.sock.readyState !== WebSocket.OPEN || !this.authed) {
      return Promise.reject(new Error("not connected to the Doppel daemon"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, op, ...fields });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `bridge request '${label}' timed out after ${timeoutMs}ms (daemon ${this.connected ? "connected" : "DISCONNECTED"})`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.sock!.send(payload);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  listTabs(): Promise<TabInfo[]> {
    return this.request("listTabs");
  }
  newTab(url: string, group?: string): Promise<{ tabId: number; groupId?: number }> {
    return this.request("newTab", { url, group });
  }
  setGroup(tabId: number, name: string): Promise<{ tabId: number; groupId?: number }> {
    return this.request("setGroup", { tabId, name });
  }
  attach(tabId?: number, recover = false): Promise<{ tabId: number }> {
    return this.request("attach", { tabId, recover });
  }
  selectOption(tabId: number, backendNodeId: number, sessionId?: string): Promise<unknown> {
    return this.request("selectOption", { tabId, backendNodeId, sessionId });
  }
  detach(tabId: number): Promise<{ tabId: number }> {
    return this.request("detach", { tabId });
  }
  closeTab(tabId: number): Promise<{ tabId: number; closed?: boolean }> {
    return this.request("closeTab", { tabId });
  }
  closeDoppelTabs(opts: { all?: boolean; skipActive?: boolean } = {}): Promise<{ closed: number }> {
    return this.request("closeDoppelTabs", opts);
  }
  cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, tabId?: number, timeoutMs = 15000, sessionId?: string, untrimmed = false): Promise<T> {
    const t0 = performance.now();
    this.dlog(`cdp -> ${method}${tabId != null ? ` (tab ${tabId})` : ""}`);
    return this.request<T>("cdp", { method, params, tabId, sessionId, ...(untrimmed ? { untrimmed } : {}) }, timeoutMs, `cdp ${method}`).then(
      (r) => {
        this.dlog(`cdp <- ${method} ok ${(performance.now() - t0).toFixed(0)}ms`);
        return r;
      },
      (e) => {
        this.dlog(`cdp xx ${method} FAILED ${(performance.now() - t0).toFixed(0)}ms`);
        throw e;
      }
    );
  }

  // Closing the bridge drops only THIS client. The daemon keeps running for
  // other instances and idle-exits on its own when none remain.
  close() {
    this.closed = true;
    try {
      this.sock?.close();
    } catch {
      /* ignore */
    }
    this.failAllPending("bridge closed");
  }
}
