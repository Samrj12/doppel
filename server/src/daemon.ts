// The Doppel daemon: a long-lived local process that owns the extension
// WebSocket on port 9333 and MULTIPLEXES it across many MCP-server clients, so
// several Claude Code instances can drive the one browser at once. Without it,
// the second instance to start crashed on EADDRINUSE (only one process can bind
// 9333), and killing the first didn't revive it.
//
// It speaks the EXACT same wire protocol to the extension as the old in-process
// bridge did, so the shipped extension needs zero changes. Two roles share the
// single port, told apart by their first auth frame:
//   - the EXTENSION authenticates with {type:"auth"} (by its browser-set origin) and EXECUTES CDP.
//   - each MCP SERVER authenticates with {type:"client-auth"} (disk token) and REQUESTS CDP.
//
// The daemon is a THIN ROUTER. It holds no Doppel/TabSession logic. It tags each
// client request with a global id, forwards it to the extension, and routes the
// response (and tab-scoped events) back to the owning client. Tab ownership is
// learned from the tabId a client touches, so events for a tab go to whoever
// drives it. All the smart per-tab logic stays in each MCP process, untouched.

import { WebSocketServer, WebSocket } from "ws";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getToken, safeEqual } from "./auth";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);
const AUTH_TIMEOUT_MS = 3000;
const EXT_PING_MS = 20000; // keep the extension's MV3 worker alive
const IDLE_EXIT_MS = 10 * 60 * 1000; // exit if no MCP clients for 10 minutes
const DEBUG = !!process.env.DOPPEL_DEBUG;

// The daemon runs detached with stdio ignored, so console output goes nowhere.
// When DOPPEL_DEBUG is set, trace to a file instead so the multi-instance flow
// is diagnosable.
const DIR = join(homedir(), ".doppel");
const LOG_FILE = join(DIR, "daemon.log");
function dlog(msg: string): void {
  if (!DEBUG) return;
  try {
    mkdirSync(DIR, { recursive: true });
    appendFileSync(LOG_FILE, `[daemon pid${process.pid} ${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* ignore */
  }
}

interface ClientState {
  ws: WebSocket;
  owned: Set<number>; // tabIds this client controls
}

const token = getToken();

let extSock: WebSocket | null = null;
let extVersion: string | null = null;
const clients = new Map<number, ClientState>(); // clientId -> state
const tabOwner = new Map<number, number>(); // tabId -> clientId
const pending = new Map<number, { clientId: number; reqId: number; op: string }>(); // globalId -> origin
let nextGlobalId = 1;
let nextClientId = 1;
let extPingTimer: NodeJS.Timeout | null = null;
let idleTimer: NodeJS.Timeout | null = null;

function extConnected(): boolean {
  return !!extSock && extSock.readyState === WebSocket.OPEN;
}
function extSend(obj: unknown): void {
  if (extConnected()) {
    try {
      extSock!.send(JSON.stringify(obj));
    } catch {
      /* ignore */
    }
  }
}
function clientSend(ws: WebSocket, obj: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* ignore */
    }
  }
}
function broadcast(obj: unknown): void {
  for (const c of clients.values()) clientSend(c.ws, obj);
}
function extStateMsg(): { type: "ext-state"; connected: boolean; version: string | null } {
  return { type: "ext-state", connected: extConnected(), version: extVersion };
}

// Exit when no MCP clients remain, so the daemon doesn't linger forever holding
// the port. The next instance respawns it; the extension reconnects to it.
function armIdleExit(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (clients.size === 0) {
    idleTimer = setTimeout(() => {
      // All Doppel sessions have been gone for the idle window, so it's safe to
      // sweep leftover automation tabs before exiting (prevents pile-up across
      // sessions, without the surprise of closing tabs on a mid-task reconnect).
      dlog("no clients for the idle window; sweeping Doppel tabs and exiting");
      // All clients gone for 10 min: every Doppel tab is orphaned debris, so sweep
      // ALL Doppel groups (named task groups included), sparing only a tab the user
      // has manually foregrounded (active) - the one "I'm still reading this" signal.
      extSend({ id: nextGlobalId++, op: "closeDoppelTabs", all: true, skipActive: true });
      setTimeout(() => {
        try {
          wss.close();
        } catch {
          /* ignore */
        }
        process.exit(0);
      }, 600);
    }, IDLE_EXIT_MS);
    if (idleTimer.unref) idleTimer.unref();
  }
}

// --- Extension side ----------------------------------------------------------

function adoptExtension(ws: WebSocket): void {
  // Latest authenticated extension socket wins (handles extension reloads).
  if (extSock && extSock !== ws) {
    try {
      extSock.close();
    } catch {
      /* ignore */
    }
  }
  extSock = ws;
  dlog("extension adopted (live)");
  startExtPing();
  broadcast(extStateMsg());
}

function onExtClose(ws: WebSocket): void {
  if (extSock !== ws) return; // a stale extension socket closed
  extSock = null;
  extVersion = null;
  stopExtPing();
  // Anything in flight can never be answered now; fail it fast to each client.
  for (const p of pending.values()) {
    const c = clients.get(p.clientId);
    if (c) clientSend(c.ws, { id: p.reqId, ok: false, error: "extension disconnected mid-request" });
  }
  pending.clear();
  tabOwner.clear();
  broadcast(extStateMsg());
  dlog("extension socket closed");
}

function handleExtMessage(raw: string): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (msg.type === "event") {
    routeToOwner(msg.tabId, msg);
    return;
  }
  if (msg.type === "detached") {
    const tabId = msg.tabId;
    if (typeof tabId !== "number") return;
    routeToOwner(tabId, msg);
    const owner = tabOwner.get(tabId);
    if (owner != null) {
      tabOwner.delete(tabId);
      clients.get(owner)?.owned.delete(tabId);
    }
    return;
  }
  if (msg.type === "tabOpened") {
    // A Doppel tab opened another tab (target=_blank / window.open): it belongs to
    // the opener's client, which is told so it can adopt it.
    const { tabId, openerTabId } = msg;
    if (typeof tabId !== "number" || typeof openerTabId !== "number") return;
    const owner = tabOwner.get(openerTabId);
    if (owner == null) return;
    tabOwner.set(tabId, owner);
    clients.get(owner)?.owned.add(tabId);
    routeToOwner(openerTabId, msg);
    return;
  }
  if (msg.type === "hello") {
    extVersion = typeof msg.version === "string" ? msg.version : null;
    dlog(`extension hello v${extVersion}`);
    broadcast(extStateMsg());
    return;
  }

  // Otherwise it's a response to one of our forwarded requests (or a ping pong,
  // whose id isn't in `pending` and is harmlessly ignored).
  if (typeof msg.id === "number" && pending.has(msg.id)) {
    const p = pending.get(msg.id)!;
    pending.delete(msg.id);
    // Learn ownership from a tab a client just opened/attached.
    if ((p.op === "newTab" || p.op === "attach") && msg.ok) {
      const tabId = (msg.result as { tabId?: number } | undefined)?.tabId;
      if (typeof tabId === "number") {
        tabOwner.set(tabId, p.clientId);
        clients.get(p.clientId)?.owned.add(tabId);
      }
    }
    const c = clients.get(p.clientId);
    if (c) clientSend(c.ws, { id: p.reqId, ok: msg.ok, result: msg.result, error: msg.error });
  }
}

function routeToOwner(tabId: unknown, msg: unknown): void {
  if (typeof tabId !== "number") return;
  const owner = tabOwner.get(tabId);
  if (owner == null) return; // event for a tab no client owns (e.g. the user's own) - drop
  const c = clients.get(owner);
  if (c) clientSend(c.ws, msg);
}

function startExtPing(): void {
  stopExtPing();
  extPingTimer = setInterval(() => {
    if (extConnected()) extSend({ id: nextGlobalId++, op: "ping" });
  }, EXT_PING_MS);
}
function stopExtPing(): void {
  if (extPingTimer) {
    clearInterval(extPingTimer);
    extPingTimer = null;
  }
}

// --- Client side -------------------------------------------------------------

function registerClient(ws: WebSocket): number {
  const id = nextClientId++;
  clients.set(id, { ws, owned: new Set() });
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  return id;
}

function onClientClose(clientId: number): void {
  const c = clients.get(clientId);
  if (!c) return;
  clients.delete(clientId);
  // Release this client's tabs: detach the debugger (clears the banner) but
  // leave the tabs open. Best-effort; the response id isn't tracked.
  for (const tabId of c.owned) {
    if (tabOwner.get(tabId) === clientId) tabOwner.delete(tabId);
    extSend({ id: nextGlobalId++, op: "detach", tabId });
  }
  // Drop this client's still-pending requests.
  for (const [gid, p] of pending) if (p.clientId === clientId) pending.delete(gid);
  dlog(`client ${clientId} closed (${clients.size} left)`);
  armIdleExit();
}

function handleClientMessage(clientId: number, raw: string): void {
  const c = clients.get(clientId);
  if (!c) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof msg.id !== "number" || typeof msg.op !== "string") return;

  // Ownership is learned from the tabId a client operates on, so this tab's CDP
  // events route back here. A client may claim only a tab it already owns or one
  // that is unowned; a tab owned by another client is left to its owner.
  if (typeof msg.tabId === "number") {
    const owner = tabOwner.get(msg.tabId);
    if (owner != null && owner !== clientId) {
      clientSend(c.ws, { id: msg.id, ok: false, error: "tab is owned by another Doppel client" });
      return;
    }
    tabOwner.set(msg.tabId, clientId);
    c.owned.add(msg.tabId);
  }

  if (!extConnected()) {
    clientSend(c.ws, { id: msg.id, ok: false, error: "extension not connected" });
    return;
  }

  const gid = nextGlobalId++;
  pending.set(gid, { clientId, reqId: msg.id, op: msg.op });
  const { id: _drop, ...rest } = msg; // forward op + fields, swap the id for a global one
  void _drop;
  extSend({ ...rest, id: gid });
}

// --- Single shared listener (extension + clients) ----------------------------

const wss = new WebSocketServer({
  host: "127.0.0.1",
  port: PORT,
  // Reject web-page origins at the handshake (the extension sends a
  // chrome-extension:// origin; MCP clients send none). Defeats malicious sites
  // and DNS-rebinding before a socket opens.
  verifyClient: (info, cb) => {
    // Accept only the extension (chrome-extension://) or a non-browser client
    // (Node `ws` sends no Origin); everything else is rejected at the handshake.
    const origin = (info.origin || "").toLowerCase();
    if (origin === "" || origin.startsWith("chrome-extension://")) {
      cb(true);
      return;
    }
    cb(false, 403, "forbidden origin");
  },
});

// If a peer daemon already owns the port, we lost the spawn race: our whole job
// is already being done, so exit cleanly instead of crashing (the old bug).
wss.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") {
    dlog("another daemon already owns the port; exiting");
    process.exit(0);
  }
  dlog("fatal wss error: " + e.message);
  process.exit(1);
});

wss.on("listening", () => dlog(`listening on 127.0.0.1:${PORT}`));

wss.on("connection", (ws, req) => {
  // The extension proves its identity with the browser-set chrome-extension://
  // origin, which a web page cannot forge; only browser-driving clients (Node, no
  // origin) must present the disk token. verifyClient already rejected any other
  // origin before this point.
  const isExtOrigin = (req.headers.origin || "").toLowerCase().startsWith("chrome-extension://");
  let authed = false;
  let role: "ext" | "client" | null = null;
  let clientId = 0;
  const authTimer = setTimeout(() => {
    if (!authed) {
      try {
        ws.close(1008, "auth timeout");
      } catch {
        /* ignore */
      }
    }
  }, AUTH_TIMEOUT_MS);

  ws.on("message", (data) => {
    if (!authed) {
      let m: Record<string, unknown> | null = null;
      try {
        m = JSON.parse(data.toString());
      } catch {
        /* invalid -> rejected below */
      }
      const goodToken = !!m && typeof m.token === "string" && !!token && safeEqual(m.token as string, token);
      // Extension: authenticated by its browser-set origin; older builds may also
      // send a token, which is still accepted.
      if (m && m.type === "auth" && (isExtOrigin || goodToken)) {
        authed = true;
        role = "ext";
        clearTimeout(authTimer);
        clientSend(ws, { type: "auth_ok" });
        adoptExtension(ws);
      } else if (m && m.type === "client-auth" && goodToken) {
        authed = true;
        role = "client";
        clientId = registerClient(ws);
        clearTimeout(authTimer);
        clientSend(ws, { type: "auth_ok" });
        clientSend(ws, extStateMsg()); // tell the new client the current extension state
        dlog(`client ${clientId} authed (${clients.size} total)`);
      } else {
        clientSend(ws, { type: "auth_err", error: "invalid token" });
        try {
          ws.close(1008, "auth failed");
        } catch {
          /* ignore */
        }
      }
      return;
    }
    if (role === "ext") handleExtMessage(data.toString());
    else if (role === "client") handleClientMessage(clientId, data.toString());
  });

  ws.on("close", () => {
    clearTimeout(authTimer);
    if (role === "ext") onExtClose(ws);
    else if (role === "client") onClientClose(clientId);
  });
  ws.on("error", () => {
    /* close handler will follow */
  });
});

// Stay resilient: a long-lived router shouldn't die on a transient throw.
process.on("uncaughtException", (e) => dlog("uncaughtException: " + (e && e.message)));
process.on("unhandledRejection", (e) => dlog("unhandledRejection: " + String(e)));

dlog(`starting (port ${PORT})`);
armIdleExit();
