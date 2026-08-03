// Doppel - MV3 service worker.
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
  // Read-only: layout-viewport scroll offset + size, to map document-space element
  // quads to on-screen coords so clicks land on scrolled (below-the-fold) elements.
  "Page.getLayoutMetrics",
  "DOM.enable",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getNodeForLocation",
  // Read-only: identify the node occluding a click target (tag/role/attrs) so the
  // hit-test can accept a clickable wrapper vs report a real blocker by name.
  "DOM.describeNode",
  // Write (upload): set local file(s) on an <input type=file> directly, so uploads work
  // without the native OS file dialog. Scoped to file inputs; the caller supplies the path.
  "DOM.setFileInputFiles",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  // Emulate focus on background (active:false) tabs so synthetic input actually
  // lands; without it, Chrome occlusion-throttles the tab and clicks/types no-op.
  "Emulation.setFocusEmulationEnabled",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  // Read-only debugging capture. Network is passive observation of all traffic
  // (no interception); Log is browser-level errors/warnings. Runtime is the opt-in
  // Tier-2 full page console - off by default, enabled only when the agent asks.
  "Network.enable",
  "Network.disable",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Log.enable",
  "Log.disable",
  "Runtime.enable",
  "Runtime.disable",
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

// The extension only navigates to http/https/about:blank; other schemes are refused.
function isSafeNavUrl(url) {
  if (typeof url !== "string") return false;
  const u = url.trim().toLowerCase();
  return u === "about:blank" || u.startsWith("https://") || u.startsWith("http://");
}

function log(...args) {
  console.log("[doppel]", ...args);
}

// --- Toolbar action: status badge + theme-aware icon -------------------------
// All best-effort: the bridge works with or without a visible toolbar button, so
// every call here is guarded and swallows its own errors.

// The toolbar icon itself reflects BOTH connection state and theme - no badge:
//   disconnected -> a neutral gray glyph (legible on light or dark toolbars)
//   connected    -> the brand glyph for the toolbar theme (dark on light, light on dark)
// The hover title spells the state out in words.
let isDarkTheme = false;
let isConnected = false;

function refreshActionIcon() {
  if (!chrome.action) return;
  const set = !isConnected ? "glyph-gray" : isDarkTheme ? "glyph-light" : "glyph-dark";
  chrome.action
    .setIcon({ path: { 16: `${set}16.png`, 48: `${set}48.png`, 128: `${set}128.png` } })
    .catch(() => {});
  chrome.action
    .setTitle({ title: isConnected ? "Doppel - connected" : "Doppel - disconnected" })
    .catch(() => {});
}

function setConnected(connected) {
  isConnected = connected;
  refreshActionIcon();
}

// Called by the offscreen theme watcher on load and whenever the theme flips.
function applyThemeIcon(isDark) {
  isDarkTheme = isDark;
  refreshActionIcon();
}

// The offscreen document is our only window.matchMedia in MV3; it reports the
// theme (and changes) back via runtime messaging. If anything here fails, the
// manifest's default dark glyph remains and nothing breaks.
async function ensureThemeWatcher() {
  try {
    const url = chrome.runtime.getURL("offscreen.html");
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["MATCH_MEDIA"],
      justification: "Detect the browser light/dark theme to keep the toolbar icon legible.",
    });
  } catch {
    // offscreen unsupported or a create is already in flight - keep default icon
  }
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
    setConnected(false);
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
    setConnected(true);
    log("authenticated, bridge connected");
    send({ type: "hello", version: chrome.runtime.getManifest().version });
  } else if (msg.type === "auth_err") {
    setConnected(false);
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
      case "closeTab":
        result = await closeTab(msg.tabId);
        break;
      case "closeDoppelTabs":
        result = await closeDoppelTabs({ all: msg.all, skipActive: msg.skipActive });
        break;
      case "cdp":
        if (typeof msg.tabId !== "number") throw new Error("cdp requires an explicit tabId");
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

// Purpose name -> groupId, persisted in chrome.storage.session rather than a
// plain module Map so it survives MV3 worker eviction. Otherwise the map resets
// every time Chrome evicts the idle worker (~30s), and the same task name spawns
// a fresh purple group instead of rejoining its existing one. session storage is
// in-memory and cleared on browser restart, which is exactly right: group IDs
// don't survive a browser restart anyway. Uses the already-granted `storage`
// permission; only the trusted service worker reads it.
const GROUPS_KEY = "doppelGroups";

async function loadGroups() {
  try {
    const got = await chrome.storage.session.get(GROUPS_KEY);
    return new Map(Object.entries(got[GROUPS_KEY] || {}));
  } catch {
    return new Map(); // storage unavailable - degrade to per-call grouping
  }
}

async function saveGroups(map) {
  try {
    await chrome.storage.session.set({ [GROUPS_KEY]: Object.fromEntries(map) });
  } catch {
    // ignore - grouping still works this call via the returned id
  }
}

// Put a tab into a purpose-named Doppel group (creating/re-creating as needed).
// Groups are keyed by name, so the same purpose clusters and different tasks get
// separate purple groups. Best-effort: if grouping fails, automation still works.
async function ensureTabInGroup(tabId, name) {
  const groupName = (name && String(name).trim()) || "Doppel";
  try {
    const groups = await loadGroups();
    let groupId = groups.get(groupName);
    if (groupId != null) {
      try {
        await chrome.tabGroups.get(groupId);
      } catch {
        groups.delete(groupName); // group was closed - recreate below
        groupId = null;
      }
    }
    if (groupId == null) {
      groupId = await chrome.tabs.group({ tabIds: tabId });
      await chrome.tabGroups.update(groupId, { title: groupName, color: "purple" });
      groups.set(groupName, groupId);
    } else {
      await chrome.tabs.group({ groupId, tabIds: tabId });
    }
    await saveGroups(groups);
    return groupId;
  } catch {
    // grouping unavailable - continue ungrouped
    return null;
  }
}

async function newTab(url, group) {
  if (url && !isSafeNavUrl(url)) throw new Error("blocked url scheme");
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

// Actually CLOSE the tab (detach the debugger first so no orphaned session).
// Doppel tabs used to only detach and pile up; this removes them.
async function closeTab(tabId) {
  await detach(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // ignore: tab already gone
  }
  return { tabId, closed: true };
}

// Bulk cleanup of Doppel automation tabs. Doppel tags every group it creates
// PURPLE, and that color is the durable "this is a Doppel group" marker: it
// survives worker eviction, server restarts, AND extension reloads (the tracked
// name map does not - session storage is wiped on reload). So cleanup keys off
// the color, not the map. Two knobs:
//   all=false (default): close only the generic "Doppel" / "Doppel Test" groups -
//     the unnamed throwaway debris; leaves purpose-named task groups alone.
//   all=true: close EVERY Doppel (purple) group, purpose-named ones included.
//     Used by doppel_cleanup_tabs{all:true} and the idle-exit sweep.
//   skipActive=true: spare any tab the user has foregrounded (active in its
//     window) - the one "I'm reading this" signal, since Doppel opens tabs
//     active:false. Used by the automatic idle sweep.
// Non-purple groups (the user's own) are NEVER touched.
async function closeDoppelTabs(opts) {
  const all = !!(opts && opts.all);
  const skipActive = !!(opts && opts.skipActive);
  let closed = 0;
  try {
    const purple = await chrome.tabGroups.query({ color: "purple" });
    for (const g of purple) {
      if (!all && g.title !== "Doppel" && g.title !== "Doppel Test") continue;
      let tabs;
      try {
        tabs = await chrome.tabs.query({ groupId: g.id });
      } catch {
        continue;
      }
      const ids = tabs
        .filter((t) => !(skipActive && t.active))
        .map((t) => t.id)
        .filter((id) => id != null);
      if (ids.length) {
        try {
          await chrome.tabs.remove(ids);
          closed += ids.length;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // tabGroups unavailable - nothing to clean
  }
  return { closed };
}

async function sendCdp(tabId, method, params) {
  if (!isCdpAllowed(method)) {
    throw new Error(`CDP method blocked by Doppel security policy: ${method}`);
  }
  if (method === "Page.navigate" && !isSafeNavUrl(params && params.url)) {
    throw new Error("blocked url scheme");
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

// Popup <-> worker control channel, plus theme reports from the offscreen doc.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (_sender.id !== chrome.runtime.id) return; // only this extension's own pages
  if (!msg || !msg.type) return;
  if (msg.type === "doppel-theme") {
    applyThemeIcon(!!msg.isDark);
    return;
  }
  if (msg.type === "doppel-status-request") {
    sendResponse({ connected: authed, hasToken: !!token, port: 9333 });
    return;
  }
  if (msg.type === "doppel-reconnect") {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
    reconnectDelay = 500;
    connect();
    sendResponse({ ok: true });
    return;
  }
});

setConnected(false);
ensureThemeWatcher();
loadDiagnosticsFlag();
connect();
