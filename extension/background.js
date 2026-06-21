// Doppel Bridge - MV3 service worker.
// A thin pipe: connects to the local Doppel bridge over WebSocket and proxies
// Chrome DevTools Protocol commands into the user's real browser via chrome.debugger.
// All the automation *logic* lives in the server (TS); this stays dumb on purpose.
//
// Security: the socket authenticates with a shared token (set in the options page)
// before the bridge will accept any commands.

const WS_URL = "ws://127.0.0.1:9333";
const DEBUGGER_VERSION = "1.3";

let ws = null;
let token = null;
let authed = false;
let reconnectDelay = 500;
const attached = new Set(); // tabIds we currently hold a debugger session on

// SECURITY GATE: the extension executes ONLY this curated allowlist of CDP
// methods (exactly what Doppel's tools need). Everything else is rejected, so a
// compromised/buggy server (or anything that ever defeats the token) cannot run
// dangerous CDP - browser-level settings, silent downloads, cookie/storage wipes.
const ALLOWED_CDP = new Set([
  "Page.enable",
  "Page.navigate",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Page.captureScreenshot",
  "DOM.enable",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getNodeForLocation",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
]);

// Runtime.evaluate runs arbitrary JS in the page - the single most dangerous
// method. OFF by default; only allowed when the user opts into diagnostics in
// the extension options (used for the stealth self-check, never in production).
let allowEval = false;

async function loadDiagnosticsFlag() {
  const { doppelAllowEval } = await chrome.storage.local.get("doppelAllowEval");
  allowEval = !!doppelAllowEval;
}

function isCdpAllowed(method) {
  if (ALLOWED_CDP.has(method)) return true;
  if (allowEval && method === "Runtime.evaluate") return true;
  return false;
}

function log(...args) {
  console.log("[doppel]", ...args);
}

async function loadToken() {
  const { doppelToken } = await chrome.storage.local.get("doppelToken");
  token = doppelToken || null;
  return token;
}

async function connect() {
  if (!token) await loadToken();
  if (!token) {
    log("no auth token set - open the extension's options and paste the token printed by the Doppel server");
    return;
  }

  // Never stack connections. A second socket opened while one is already
  // connecting/open was the cause of the reconnect storm (duplicate sockets +
  // the server closing the previous one => endless churn).
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    return;
  }

  authed = false;
  let sock;
  try {
    sock = new WebSocket(WS_URL);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  ws = sock;

  sock.onopen = () => {
    reconnectDelay = 500;
    // Auth must be the very first frame.
    sock.send(JSON.stringify({ type: "auth", token }));
  };
  sock.onclose = () => {
    if (ws !== sock) return; // a stale socket closed; ignore it
    authed = false;
    ws = null;
    scheduleReconnect();
  };
  sock.onerror = () => {
    // onclose will follow and handle reconnect for the current socket
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return; // ignore traffic from a stale socket
    if (!authed) {
      handleAuthMessage(ev.data);
      return;
    }
    handleMessage(ev.data);
  };
}

function handleAuthMessage(data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg.type === "auth_ok") {
    authed = true;
    log("authenticated, bridge connected");
    send({ type: "hello", version: chrome.runtime.getManifest().version });
  } else if (msg.type === "auth_err") {
    log("auth failed:", msg.error || "invalid token");
    token = null; // stop reconnect storms until a new token is saved
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
}

function scheduleReconnect() {
  setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 5000);
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN && authed) {
    ws.send(JSON.stringify(obj));
  }
}

async function handleMessage(data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  const { id, op } = msg;
  // requests carry a numeric id; fire-and-forget control messages may not
  if (typeof id !== "number") return;

  try {
    let result;
    switch (op) {
      case "ping":
        result = "pong";
        break;
      case "listTabs":
        result = await listTabs();
        break;
      case "newTab":
        result = await newTab(msg.url, msg.group);
        break;
      case "setGroup":
        result = await setGroup(msg.tabId, msg.name);
        break;
      case "attach":
        result = await attach(msg.tabId);
        break;
      case "detach":
        result = await detach(msg.tabId);
        break;
      case "cdp":
        result = await sendCdp(msg.tabId, msg.method, msg.params);
        break;
      default:
        throw new Error("unknown op: " + op);
    }
    send({ id, ok: true, result });
  } catch (e) {
    send({ id, ok: false, error: String((e && e.message) || e) });
  }
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    active: t.active,
    windowId: t.windowId,
  }));
}

const doppelGroups = new Map(); // purpose name -> groupId

// Put a tab into a purpose-named Doppel group (creating/re-creating as needed).
// Groups are keyed by name, so the same purpose clusters and different tasks get
// separate purple groups. Best-effort: if grouping fails, automation still works.
async function ensureTabInGroup(tabId, name) {
  const groupName = (name && String(name).trim()) || "Doppel";
  try {
    let groupId = doppelGroups.get(groupName);
    if (groupId != null) {
      try {
        await chrome.tabGroups.get(groupId);
      } catch {
        doppelGroups.delete(groupName); // group was closed - recreate below
        groupId = null;
      }
    }
    if (groupId == null) {
      groupId = await chrome.tabs.group({ tabIds: tabId });
      await chrome.tabGroups.update(groupId, { title: groupName, color: "purple" });
      doppelGroups.set(groupName, groupId);
    } else {
      await chrome.tabs.group({ groupId, tabIds: tabId });
    }
    return groupId;
  } catch {
    // grouping unavailable - continue ungrouped
    return null;
  }
}

async function newTab(url, group) {
  // active:false so automation never steals the user's focus. CDP input still
  // reaches the tab's renderer; the user can click the group to watch.
  const tab = await chrome.tabs.create({ url: url || "about:blank", active: false });
  const groupId = await ensureTabInGroup(tab.id, group);
  return { tabId: tab.id, groupId };
}

// Move a tab into a purpose-named group (relabels its group by task purpose).
async function setGroup(tabId, name) {
  const id = await resolveTabId(tabId);
  const groupId = await ensureTabInGroup(id, name);
  return { tabId: id, groupId };
}

async function resolveTabId(tabId) {
  if (tabId != null) return tabId;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("no active tab in the focused window");
  return tab.id;
}

async function attach(tabId) {
  const id = await resolveTabId(tabId);
  try {
    await chrome.debugger.attach({ tabId: id }, DEBUGGER_VERSION);
    attached.add(id);
  } catch (e) {
    const m = String((e && e.message) || e).toLowerCase();
    if (m.includes("already attached")) {
      attached.add(id); // someone (us) already holds it - fine
    } else {
      throw e;
    }
  }
  return { tabId: id };
}

async function detach(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore: already detached / tab gone
  }
  attached.delete(tabId);
  return { tabId };
}

async function sendCdp(tabId, method, params) {
  if (!isCdpAllowed(method)) {
    throw new Error(`CDP method blocked by Doppel security policy: ${method}`);
  }
  const id = await resolveTabId(tabId);
  if (!attached.has(id)) await attach(id);
  // chrome.debugger.sendCommand resolves directly to the CDP result object
  return await chrome.debugger.sendCommand({ tabId: id }, method, params || {});
}

// Forward all CDP events up to the server, tagged with their tab.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  send({ type: "event", tabId: source.tabId, method, params });
});

// If Chrome tears down a session (tab closed, DevTools opened, crash), tell the server.
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null) attached.delete(source.tabId);
  send({ type: "detached", tabId: source.tabId, reason });
});

// Re-connect with the new token whenever it changes in options.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.doppelAllowEval) allowEval = !!changes.doppelAllowEval.newValue;
  if (!changes.doppelToken) return;
  token = changes.doppelToken.newValue || null;
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  connect();
});

// Keepalive: MV3 evicts idle workers after ~30s. The server also pings us every
// 20s (incoming messages reset the idle timer); this alarm revives us if we ever
// do get evicted, and re-opens the socket.
chrome.alarms.create("doppel-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "doppel-keepalive") return;
  if (!ws || ws.readyState !== WebSocket.OPEN) connect();
});

loadDiagnosticsFlag();
connect();
