// The bridge: a localhost WebSocket server that the Doppel extension connects to.
// It exposes a CDP-over-extension session to the rest of the server, with
// request/response correlation, per-call timeouts, and event fan-out.
//
// This is the reliability layer. Every request has a timeout that *rejects*
// instead of hanging the agent, which is the single biggest thing Browser MCP
// gets wrong.

import { WebSocketServer, WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { safeEqual } from "./auth";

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
  private wss: WebSocketServer;
  private sock: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private pingTimer: NodeJS.Timeout | null = null;
  private token: string;
  private readonly authTimeoutMs = 3000;
  private readonly startedAt = performance.now();
  private readonly debug = !!process.env.DOPPEL_DEBUG;

  // Timestamped diagnostic log to stderr (gated on DOPPEL_DEBUG). The relative
  // timestamp lets us correlate socket lifecycle events with CDP-call timings
  // even if stdout/stderr interleave.
  private dlog(msg: string): void {
    if (this.debug) console.error(`[doppel +${(performance.now() - this.startedAt).toFixed(0)}ms] ${msg}`);
  }

  constructor(port = 9333, token = "") {
    super();
    this.port = port;
    this.token = token;
    this.wss = new WebSocketServer({
      host: "127.0.0.1",
      port,
      // Reject web-page origins at the handshake. Browser pages always send an
      // http(s) Origin; our extension sends a chrome-extension:// origin. This
      // defeats malicious sites and DNS-rebinding before a socket even opens.
      verifyClient: (info, cb) => {
        const origin = (info.origin || "").toLowerCase();
        if (origin.startsWith("http://") || origin.startsWith("https://")) {
          cb(false, 403, "forbidden origin");
          return;
        }
        cb(true);
      },
    });
    this.wss.on("connection", (ws) => this.onConnection(ws));
  }

  get connected(): boolean {
    return !!this.sock && this.sock.readyState === WebSocket.OPEN;
  }

  private onConnection(ws: WebSocket) {
    // A fresh socket is untrusted until it proves the token. We do NOT touch the
    // currently-adopted socket until this one authenticates, so an unauthenticated
    // connection can't knock the real extension offline.
    this.dlog("ws: socket opened (pre-auth)");
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) {
        try {
          ws.close(1008, "auth timeout");
        } catch {
          /* ignore */
        }
      }
    }, this.authTimeoutMs);

    ws.on("message", (data) => {
      if (!authed) {
        let m: Record<string, unknown> | null = null;
        try {
          m = JSON.parse(data.toString());
        } catch {
          /* invalid -> reject below */
        }
        if (m && m.type === "auth" && typeof m.token === "string" && this.token && safeEqual(m.token, this.token)) {
          authed = true;
          clearTimeout(authTimer);
          this.dlog("ws: authenticated");
          try {
            ws.send(JSON.stringify({ type: "auth_ok" }));
          } catch {
            /* ignore */
          }
          this.adoptSocket(ws);
        } else {
          try {
            ws.send(JSON.stringify({ type: "auth_err", error: "invalid token" }));
          } catch {
            /* ignore */
          }
          try {
            ws.close(1008, "auth failed");
          } catch {
            /* ignore */
          }
        }
        return;
      }
      this.onMessage(data.toString());
    });
    ws.on("error", () => {
      /* close handler will fire once adopted */
    });
  }

  // Promote an authenticated socket to the live bridge connection.
  private adoptSocket(ws: WebSocket) {
    // Latest authenticated connection wins (handles extension reloads cleanly).
    if (this.sock && this.sock !== ws) {
      try {
        this.sock.close();
      } catch {
        /* ignore */
      }
    }
    this.sock = ws;
    this.dlog("ws: socket adopted (live)");
    ws.on("close", () => {
      this.dlog("ws: socket CLOSED");
      if (this.sock === ws) {
        this.sock = null;
        // Anything in flight on this socket can never be answered now; fail it
        // fast instead of letting each call hang to its timeout.
        this.failAllPending("bridge socket disconnected mid-request");
        this.emit("disconnected");
      }
    });
    this.startPing();
    this.emit("connected");
  }

  // Outbound ping every 20s. The incoming message on the extension side resets
  // its MV3 idle timer, keeping the service worker alive during a session.
  private startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.connected) {
        try {
          this.sock!.send(JSON.stringify({ id: this.nextId++, op: "ping" }));
        } catch {
          /* ignore */
        }
      }
    }, 20000);
  }

  private failAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private onMessage(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === "event") {
      this.emit("cdpEvent", msg as unknown as CdpEvent);
      return;
    }
    if (msg.type === "hello") {
      this.emit("hello", msg);
      return;
    }
    if (msg.type === "detached") {
      this.emit("detached", msg);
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

  waitForExtension(timeoutMs = 60000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onConnected = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.off("connected", onConnected);
        reject(new Error(`extension did not connect within ${timeoutMs}ms`));
      }, timeoutMs);
      this.once("connected", onConnected);
    });
  }

  private request<T = unknown>(op: string, fields: Record<string, unknown> = {}, timeoutMs = 15000, label = op): Promise<T> {
    if (!this.connected) return Promise.reject(new Error("extension not connected"));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, op, ...fields });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`bridge request '${label}' timed out after ${timeoutMs}ms (socket ${this.connected ? "STILL connected" : "DISCONNECTED"})`));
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
  attach(tabId?: number): Promise<{ tabId: number }> {
    return this.request("attach", { tabId });
  }
  detach(tabId: number): Promise<{ tabId: number }> {
    return this.request("detach", { tabId });
  }
  cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, tabId?: number, timeoutMs = 15000): Promise<T> {
    const t0 = performance.now();
    this.dlog(`cdp -> ${method}${tabId != null ? ` (tab ${tabId})` : ""}`);
    return this.request<T>("cdp", { method, params, tabId }, timeoutMs, `cdp ${method}`).then(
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

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wss.close();
  }
}
