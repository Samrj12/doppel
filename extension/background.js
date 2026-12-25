// Doppel - MV3 service worker.
// A thin pipe: connects to the local Doppel bridge over WebSocket and proxies
// Chrome DevTools Protocol commands into the user's real browser via chrome.debugger.
// All the automation *logic* lives in the server (TS); this stays dumb on purpose.
//
// Security: the bridge identifies this extension by its browser-set
// chrome-extension:// origin (a web page cannot forge it), so there is no token
// or pairing step. The bridge separately gates browser-driving clients with a
// local token it reads from disk.

const WS_URL = "ws://127.0.0.1:9333";
const DEBUGGER_VERSION = "1.3";

let ws = null;
let authed = false;
let reconnectDelay = 500;
const attached = new Set(); // tabIds we currently hold a debugger session on

// SECURITY GATE: the extension executes ONLY this curated allowlist of CDP
// methods (exactly what Doppel's tools need). Everything else is rejected, so a
// compromised/buggy server (or anything that ever reaches this socket) cannot run
// dangerous CDP - browser-level settings, silent downloads, cookie/storage wipes.
const ALLOWED_CDP = new Set([
  "Page.enable",
  "Page.navigate",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Page.captureScreenshot",
  // Read-only: the main frame's id, to tell main-frame navigations from iframe ones.
  "Page.getFrameTree",
  // Accept/dismiss an alert/confirm/prompt/beforeunload the page opened (it freezes
  // the page until handled). Only acts on a dialog that is already showing.
  "Page.handleJavaScriptDialog",
  // Read-only: layout-viewport scroll offset + size, to map document-space element
  // quads to on-screen coords so clicks land on scrolled (below-the-fold) elements.
  "Page.getLayoutMetrics",
  "DOM.enable",
  "DOM.getDocument", // read-only: the document node, to scroll the page
  // Read-only: find the focused element, inside components too.
  "DOM.querySelector",
  "DOM.pushNodesByBackendIdsToFrontend",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  // Read-only: the <iframe> element that hosts a frame, to place its content on the page.
  "DOM.getFrameOwner",
  // Focus one element (native controls that are operated by keyboard).
  "DOM.focus",
  // Read-only: DOM structure with each node's click-listener flag and cursor, to find
  // clickable elements that carry no accessibility role.
  "DOMSnapshot.captureSnapshot",
  "DOM.getNodeForLocation",
  // Read-only: identify the node occluding a click target (tag/role/attrs) so the
  // hit-test can accept a clickable wrapper vs report a real blocker by name.
  "DOM.describeNode",
  // Write (upload): set local file(s) on an <input type=file> directly, so uploads work
  // without the native OS file dialog. Scoped to file inputs; the caller supplies the path.
  "DOM.setFileInputFiles",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  // Read-only: the accessibility ancestors of one node, to name the dialog that
  // covers a click target.
  "Accessibility.getPartialAXTree",
  // Read-only: the accessibility nodes under one element.
  "Accessibility.queryAXTree",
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
  // Read-only counters (DOM nodes, listeners), to tell when a page has stopped building.
  "Performance.enable",
  "Performance.getMetrics",
  "Log.disable",
  "Runtime.enable",
  "Runtime.disable",
]);

// Cross-site iframes live in their own renderer and need a child session of the tab's
// debugger session. The parameters are fixed here: iframes only, never paused.
const AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe", exclude: false }],
};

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

async function connect() {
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
    sock.send(JSON.stringify({ type: "auth" }));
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
    log("auth rejected by bridge:", msg.error || "unknown");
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
        result = await attach(msg.tabId, !!msg.recover);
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
        result = await sendCdp(msg.tabId, msg.method, msg.params, msg.sessionId, !!msg.untrimmed);
        break;
      case "selectOption":
        if (typeof msg.tabId !== "number") throw new Error("selectOption requires an explicit tabId");
        result = await selectOption(msg.tabId, msg.backendNodeId, msg.sessionId);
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
    openerTabId: t.openerTabId,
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
  keepLoaded(tab.id);
  const groupId = await ensureTabInGroup(tab.id, group);
  return { tabId: tab.id, groupId };
}

// Automation tabs sit in the background by design, which is exactly what Memory
// Saver discards; a discarded tab loses its page and its debugger session mid-task.
function keepLoaded(tabId) {
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
}

// The tab the user has in front in each window (and the one before it), so a tab a
// Doppel page opens in the foreground can hand the foreground straight back.
const frontTab = new Map();
const prevFrontTab = new Map();
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const cur = frontTab.get(windowId);
  if (cur === tabId) return;
  if (cur != null) prevFrontTab.set(windowId, cur);
  frontTab.set(windowId, tabId);
});
chrome.tabs.query({ active: true }).then((tabs) => {
  for (const t of tabs) if (!frontTab.has(t.windowId)) frontTab.set(t.windowId, t.id);
}).catch(() => {});

// A page in a Doppel tab opened a new tab (target=_blank link, window.open): it is
// part of the same task, so it joins the opener's group, stays loaded, and the
// bridge is told so the owning client can adopt it. Doppel clicks _blank links so
// Chrome opens them in the background; a tab opened by page script can still take
// the foreground, so the user's tab is put back in front.
// webNavigation names the tab whose page did the opening. (tabs.Tab.openerTabId does
// not: for a page in a background tab it is the tab the user has in front.)
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  const opener = d.sourceTabId;
  if (!attached.has(opener)) return;
  let tab;
  try {
    tab = await chrome.tabs.get(d.tabId);
  } catch {
    return; // closed again already
  }
  if (tab.active) {
    const w = tab.windowId;
    const back = frontTab.get(w) === tab.id ? prevFrontTab.get(w) : frontTab.get(w);
    if (back != null && back !== tab.id) chrome.tabs.update(back, { active: true }).catch(() => {});
  }
  keepLoaded(tab.id);
  try {
    const o = await chrome.tabs.get(opener);
    if (o.groupId != null && o.groupId >= 0) await chrome.tabs.group({ groupId: o.groupId, tabIds: tab.id });
  } catch {
    // grouping is cosmetic; adoption still proceeds
  }
  send({ type: "tabOpened", tabId: tab.id, openerTabId: opener, url: d.url || "" });
});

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

// recover: the caller is about to navigate away, so a tab showing a page Chrome won't
// let us debug (another extension's page, chrome://) is first moved to about:blank.
async function attach(tabId, recover) {
  const id = await resolveTabId(tabId);
  try {
    await attachOnce(id);
  } catch (e) {
    const tab = await chrome.tabs.get(id); // throws if the tab is gone
    if (isDebuggableUrl(tab.url)) throw e;
    if (!recover) throw new Error(`Chrome does not allow control of the page this tab is showing (${tab.url}). ${BLOCKED_HINT}`);
    await leavePage(id);
    await attachOnce(id);
  }
  return { tabId: id };
}

const BLOCKED_HINT = "Usually another extension, such as an ad blocker, replaced the page with its own; navigate to a different URL";

function isDebuggableUrl(url) {
  return !url || isSafeNavUrl(url);
}

// Move a tab to about:blank with the tabs API and wait for that navigation to commit.
function leavePage(tabId) {
  return new Promise((resolve, reject) => {
    const done = (d) => {
      if (d.tabId !== tabId || d.frameId !== 0) return;
      chrome.webNavigation.onCommitted.removeListener(done);
      resolve();
    };
    const fail = (e) => {
      chrome.webNavigation.onCommitted.removeListener(done);
      reject(e);
    };
    chrome.webNavigation.onCommitted.addListener(done);
    chrome.tabs.update(tabId, { url: "about:blank" }).catch(fail);
    setTimeout(() => fail(new Error("the tab would not leave its current page")), 5000);
  });
}

// One in-flight attach per tab, shared by every command waiting on it, so commands
// queued behind an attach still reach Chrome in the order they were sent.
const attaching = new Map();
function attachOnce(tabId) {
  if (attached.has(tabId)) return Promise.resolve();
  let p = attaching.get(tabId);
  if (!p) {
    p = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION);
      } catch (e) {
        // Already attached (by this extension before a worker restart) is fine;
        // Chrome's own target record says whether a debugger holds the tab.
        const t = (await chrome.debugger.getTargets()).find((x) => x.tabId === tabId);
        if (!t || !t.attached) throw e;
      }
      attached.add(tabId);
    })().finally(() => attaching.delete(tabId));
    attaching.set(tabId, p);
  }
  return p;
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

// Two replies run to megabytes on a big page, nearly all of it fields the server never
// reads. They are cut down here, before being serialized across to the server.
const AX_PROPS = new Set([
  "disabled", "checked", "expanded", "selected", "required", "readonly", "invalid", "pressed", "modal", "focused", "url",
]);
const pick = (v) => (v && v.value !== undefined ? { value: v.value } : undefined);
function trimAxTree({ nodes }) {
  const out = [];
  for (const n of nodes) {
    if (n.role && n.role.value === "InlineTextBox") continue; // repeats its StaticText parent
    const name = pick(n.name);
    // Where the name came from matters only when it was a <label>.
    const sources = name && n.name.sources && n.name.sources.filter((s) => s.nativeSourceValue && s.nativeSourceValue.relatedNodes);
    if (sources && sources.length) name.sources = sources;
    const properties = n.properties && n.properties.filter((p) => AX_PROPS.has(p.name));
    out.push({
      nodeId: n.nodeId,
      ignored: n.ignored || undefined,
      ignoredReasons: n.ignored && n.ignoredReasons ? n.ignoredReasons.map((r) => ({ name: r.name })) : undefined,
      role: pick(n.role),
      name,
      value: pick(n.value),
      properties: properties && properties.length ? properties : undefined,
      childIds: n.childIds && n.childIds.length ? n.childIds : undefined,
      backendDOMNodeId: n.backendDOMNodeId,
    });
  }
  return { nodes: out };
}
function trimDomSnapshot({ documents, strings }) {
  // Keep only the strings the kept fields point at.
  const kept = [];
  const at = new Map();
  const str = (i) => {
    if (i < 0 || i === undefined) return -1;
    let k = at.get(i);
    if (k === undefined) at.set(i, (k = kept.push(strings[i]) - 1));
    return k;
  };
  const ATTRS = new Set(["id", "class", "role", "aria-label", "aria-hidden", "title", "alt", "inert"]);
  const TEXT = 3;
  const docs = documents.map(({ nodes: n, layout: l }) => ({
    nodes: {
      parentIndex: n.parentIndex,
      nodeType: n.nodeType,
      nodeName: n.nodeName.map(str),
      nodeValue: n.nodeValue.map((v, i) => (n.nodeType[i] === TEXT ? str(v) : -1)),
      backendNodeId: n.backendNodeId,
      attributes: n.attributes.map((a) => {
        const o = [];
        for (let k = 0; k + 1 < a.length; k += 2) if (ATTRS.has(strings[a[k]])) o.push(str(a[k]), str(a[k + 1]));
        return o;
      }),
      contentDocumentIndex: n.contentDocumentIndex,
      isClickable: n.isClickable,
    },
    layout: { nodeIndex: l.nodeIndex, styles: l.styles.map((s) => s.map(str)), bounds: l.bounds },
  }));
  return { documents: docs, strings: kept };
}
const TRIM = { "Accessibility.getFullAXTree": trimAxTree, "Accessibility.queryAXTree": trimAxTree, "DOMSnapshot.captureSnapshot": trimDomSnapshot };

// Called synchronously from the message handler, so commands reach Chrome in the
// order the server sent them (the server pipelines independent commands and relies
// on CDP's in-order execution).
function sendCdp(tabId, method, params, sessionId, untrimmed) {
  if (method === "Target.setAutoAttach") {
    const run = () => command(tabId, method, AUTO_ATTACH, sessionId);
    return attached.has(tabId) ? run() : notAttached(tabId);
  }
  if (!isCdpAllowed(method)) {
    return Promise.reject(new Error(`CDP method blocked by Doppel security policy: ${method}`));
  }
  if (method === "Page.navigate" && !isSafeNavUrl(params && params.url)) {
    return Promise.reject(new Error("blocked url scheme"));
  }
  if (method === "Page.reload") params = { ignoreCache: !!(params && params.ignoreCache) };
  const trim = untrimmed ? undefined : TRIM[method];
  const run = () => {
    const reply = command(tabId, method, params || {}, sessionId);
    return trim ? reply.then(trim) : reply;
  };
  return attached.has(tabId) ? run() : notAttached(tabId);
}

// The server attaches a tab (and sets the session up) before using it. If the session is
// gone without it having heard, tell it, so that it attaches again.
async function notAttached(tabId) {
  const tab = await chrome.tabs.get(tabId); // throws if the tab is gone
  send({ type: "detached", tabId, reason: "lost", url: tab.pendingUrl || tab.url || "" });
  throw new Error("Doppel was detached from this tab; try again");
}

// Choose an <option> of a <select>. The browser's own dropdown is a separate OS window
// that background tabs cannot open, so the choice is applied in the page by this one
// fixed function: select it, then fire the input and change events a user's pick fires.
// The caller supplies only which option; it cannot supply code.
const SELECT_OPTION_FN = `function () {
  const select = this.closest("select");
  if (!select) return "not a select option";
  if (select.disabled || this.disabled || this.closest("optgroup:disabled")) return "disabled";
  if (this.selected && !select.multiple) return "";
  this.selected = select.multiple ? !this.selected : true;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return "";
}`;
// The function runs in a world of its own: same DOM, but none of the page's JavaScript,
// so the page's changes to built-in functions do not apply to it.
const WORLD = "doppel";
async function resolveIsolated(tabId, backendNodeId, sessionId) {
  const { frameTree } = await command(tabId, "Page.getFrameTree", {}, sessionId);
  const frames = [];
  const walk = (t) => {
    frames.push(t.frame.id);
    (t.childFrames || []).forEach(walk);
  };
  walk(frameTree);
  // A node resolves only in a world of its own frame. Asking again for a world of the same
  // name returns the existing one.
  for (const frameId of frames) {
    const world = await command(tabId, "Page.createIsolatedWorld", { frameId, worldName: WORLD }, sessionId).catch(() => null);
    if (!world) continue; // the frame went away
    const r = await command(tabId, "DOM.resolveNode", { backendNodeId, executionContextId: world.executionContextId }, sessionId).catch(() => null);
    if (r && r.object && r.object.objectId) return r.object;
  }
  throw new Error("this option is no longer on the page");
}
async function selectOption(tabId, backendNodeId, sessionId) {
  if (!attached.has(tabId)) return notAttached(tabId);
  const object = await resolveIsolated(tabId, backendNodeId, sessionId);
  const r = await command(
    tabId,
    "Runtime.callFunctionOn",
    { objectId: object.objectId, functionDeclaration: SELECT_OPTION_FN, returnByValue: true },
    sessionId
  );
  await command(tabId, "Runtime.releaseObject", { objectId: object.objectId }, sessionId).catch(() => {});
  if (r.exceptionDetails) throw new Error("the page threw while the option was being selected");
  if (r.result.value) throw new Error(`cannot select this option (${r.result.value})`);
  return {};
}

async function command(tabId, method, params, sessionId) {
  const target = sessionId ? { tabId, sessionId } : { tabId };
  try {
    // chrome.debugger.sendCommand resolves directly to the CDP result object
    return await chrome.debugger.sendCommand(target, method, params);
  } catch (e) {
    // Chrome can drop the session without our onDetach listener seeing it (the worker was
    // asleep). Chrome's own record says whether that happened.
    const t = (await chrome.debugger.getTargets()).find((x) => x.tabId === tabId);
    if (!t || t.attached) throw e;
    attached.delete(tabId);
    return notAttached(tabId);
  }
}

// Forward all CDP events up to the server, tagged with their tab.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  send({ type: "event", tabId: source.tabId, sessionId: source.sessionId, method, params });
});

// If Chrome tears down a session (tab closed, DevTools opened, crash), tell the server.
// Chrome reports "target_closed" both when the tab closed and when it moved to a page
// that may not be debugged, so say which: `url` is set when the tab is still open.
chrome.debugger.onDetach.addListener(async (source, reason) => {
  if (source.tabId == null) return;
  attached.delete(source.tabId);
  const tab = await chrome.tabs.get(source.tabId).catch(() => null);
  send({ type: "detached", tabId: source.tabId, reason, url: tab ? tab.pendingUrl || tab.url || "" : undefined });
});

// The diagnostics flag can change in options; apply it live.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.doppelAllowEval) allowEval = !!changes.doppelAllowEval.newValue;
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
    sendResponse({ connected: authed, port: 9333 });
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
