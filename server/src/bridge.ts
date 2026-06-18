// The bridge: a localhost WebSocket server that the Doppel extension connects to.
// It exposes a CDP-over-extension session to the rest of the server, with
// request/response correlation, per-call timeouts, and event fan-out.
//
// This is the reliability layer. Every request has a timeout that *rejects*
// instead of hanging the agent, which is the single biggest thing Browser MCP
// gets wrong.

import { WebSocketServer, WebSocket } from "ws";
import { EventEmitter } from "node:events";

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

  constructor(port = 9333) {
    super();
    this.port = port;
    this.wss = new WebSocketServer({ host: "127.0.0.1", port });
    this.wss.on("connection", (ws) => this.onConnection(ws));
  }

  get connected(): boolean {
    return !!this.sock && this.sock.readyState === WebSocket.OPEN;
  }

  private onConnection(ws: WebSocket) {
    // Latest connection wins (handles extension reloads cleanly).
    if (this.sock) {
      try {
        this.sock.close();
      } catch {
        /* ignore */
      }
    }
    this.sock = ws;
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("close", () => {
      if (this.sock === ws) {
        this.sock = null;
        this.emit("disconnected");
      }
    });
    ws.on("error", () => {
      /* close handler will fire */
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

  private request<T = unknown>(op: string, fields: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    if (!this.connected) return Promise.reject(new Error("extension not connected"));
    const id = this.nextId++;
    const payload = JSON.stringify({ id, op, ...fields });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`bridge request '${op}' timed out after ${timeoutMs}ms`));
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
  newTab(url: string): Promise<{ tabId: number }> {
    return this.request("newTab", { url });
  }
  attach(tabId?: number): Promise<{ tabId: number }> {
    return this.request("attach", { tabId });
  }
  detach(tabId: number): Promise<{ tabId: number }> {
    return this.request("detach", { tabId });
  }
  cdp<T = unknown>(method: string, params: Record<string, unknown> = {}, tabId?: number, timeoutMs = 15000): Promise<T> {
    return this.request<T>("cdp", { method, params, tabId }, timeoutMs);
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wss.close();
  }
}
