// Per-tab capture of network activity + console/log output, fed by the CDP event
// stream (Network.*, Log.entryAdded, Runtime.consoleAPICalled/exceptionThrown).
// Pure buffering + token-efficient formatting - the TabSession owns the CDP calls
// (enabling domains, fetching response bodies) and forwards events here.
//
// Shape: bounded ring buffers keyed by CDP requestId, each request given a small
// stable `reqid` the agent drills into. Compact one-line list, full detail + body
// on demand. Console dedups consecutive repeats and merges uncaught JS errors in.

const MAX_NET = 600; // ring buffer of recent requests
const MAX_BODY_BYTES = 50_000_000; // cached response bodies, per tab
const MAX_CONSOLE = 500; // ring buffer of console/log entries

// --- CDP event payload shapes (only the fields we consume) -------------------
// Params arrive untyped over the wire; we cast at the ingest boundary and read
// through these interfaces. Optional marks fields CDP may genuinely omit.

interface CdpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
}
interface CdpResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string;
  remoteIPAddress?: string;
  protocol?: string;
  fromDiskCache?: boolean;
  encodedDataLength?: number;
}
interface RequestWillBeSent {
  requestId: string;
  request: CdpRequest;
  timestamp: number;
  type?: string; // ResourceType
  redirectResponse?: { url: string; status: number };
}
interface ResponseReceived {
  requestId: string;
  type?: string;
  response: CdpResponse;
}
interface LoadingFinished {
  requestId: string;
  timestamp: number;
  encodedDataLength?: number;
}
interface LoadingFailed {
  requestId: string;
  timestamp: number;
  type?: string;
  errorText: string;
  blockedReason?: string;
}
interface ServedFromCache {
  requestId: string;
}

interface RemoteObject {
  type: string;
  value?: unknown;
  description?: string;
  preview?: { description?: string };
}
interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}
interface StackTrace {
  callFrames: CallFrame[];
}
interface ConsoleAPICalled {
  type: string;
  args: RemoteObject[];
  stackTrace?: StackTrace;
}
interface ExceptionDetails {
  text: string;
  exception?: RemoteObject;
  lineNumber?: number;
  columnNumber?: number;
  url?: string;
  stackTrace?: StackTrace;
}
interface ExceptionThrown {
  exceptionDetails: ExceptionDetails;
}
interface LogEntry {
  source: string;
  level: string;
  text: string;
  url?: string;
  lineNumber?: number;
  stackTrace?: StackTrace;
}
interface EntryAdded {
  entry: LogEntry;
}

// --- captured records --------------------------------------------------------

export interface NetReq {
  reqid: number;
  requestId: string;
  url: string;
  method: string;
  type: string; // ResourceType (Document, XHR, Fetch, Script, ...)
  startMs: number; // CDP monotonic timestamp * 1000
  redirects: Array<{ url: string; status: number }>;
  actionSeq: number;
  reqHeaders?: Record<string, string>;
  postData?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  respHeaders?: Record<string, string>;
  size?: number; // encodedDataLength (on-wire bytes)
  endMs?: number;
  remoteIP?: string;
  protocol?: string;
  fromCache?: boolean;
  failed?: boolean;
  errorText?: string;
  blockedReason?: string;
  body?: { text: string; base64: boolean };
  bodyTried?: boolean; // did we already attempt to fetch the body
}

type Level = "error" | "warn" | "info" | "log" | "debug";
export interface ConsoleMsg {
  msgid: number;
  level: Level;
  source: string; // console | network | javascript | security | deprecation | ...
  text: string;
  count: number; // consecutive-duplicate count
  actionSeq: number;
  url?: string;
  line?: number;
  col?: number;
  stack?: string[];
}

const LEVEL_RANK: Record<string, number> = { error: 4, warn: 3, warning: 3, info: 2, log: 1, verbose: 0, debug: 0 };
function rank(level: string): number {
  return LEVEL_RANK[level] ?? 1;
}
function normLevel(level: string): Level {
  const l = (level || "").toLowerCase();
  if (l === "error") return "error";
  if (l === "warn" || l === "warning") return "warn";
  if (l === "info") return "info";
  if (l === "debug" || l === "verbose") return "debug";
  return "log";
}

const TYPE_SHORT: Record<string, string> = {
  Document: "doc", Stylesheet: "css", Image: "img", Media: "media", Font: "font",
  Script: "script", XHR: "xhr", Fetch: "fetch", WebSocket: "ws", EventSource: "sse",
  Manifest: "manifest", Ping: "ping", Preflight: "preflight", Other: "other",
};
function shortType(t: string): string {
  return TYPE_SHORT[t] ?? t.toLowerCase();
}
const STATIC_TYPES = new Set(["Image", "Stylesheet", "Font", "Script", "Media"]);
const isXhrish = (t: string): boolean => t === "XHR" || t === "Fetch";

function fmtSize(b: number | undefined): string {
  if (b == null) return "-";
  if (b >= 1e6) return (b / 1e6).toFixed(1) + "MB";
  if (b >= 1e3) return (b / 1e3).toFixed(1) + "kB";
  return b + "B";
}
function shortUrl(url: string, pageOrigin: string): string {
  let s: string;
  try {
    const u = new URL(url);
    s = u.origin === pageOrigin ? u.pathname + u.search : u.host + u.pathname + u.search;
  } catch {
    s = url;
  }
  if (s.length > 52) s = s.slice(0, 32) + "…" + s.slice(-16);
  return s || "/";
}
function shortFile(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.split("/").pop() || u.host;
  } catch {
    return url.split("/").pop() || url;
  }
}
function statusMatches(status: number, filter: string): boolean {
  const f = filter.trim();
  if (/^\d{3}$/.test(f)) return status === +f;
  const xx = f.match(/^(\d)xx$/i);
  if (xx) return Math.floor(status / 100) === +xx[1];
  const ge = f.match(/^>=?\s*(\d+)$/);
  if (ge) return status >= +ge[1];
  const le = f.match(/^<=?\s*(\d+)$/);
  if (le) return status <= +le[1];
  return String(status) === f;
}
// Compile a user-supplied filter. Matching is always case-insensitive, so a leading
// (?i) is accepted and redundant. An invalid pattern is an error, never "no matches".
export function filterRegex(pattern: string): RegExp {
  const src = pattern.startsWith("(?i)") ? pattern.slice(4) : pattern;
  try {
    return new RegExp(src, "i");
  } catch (e) {
    throw new Error(`invalid grep pattern: ${(e as Error).message}`);
  }
}
function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + `\n... <truncated ${s.length - max} more bytes>` : s;
}
// The headers HTTP defines to carry credentials. Their values are never printed.
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);
function fmtHeaders(h: Record<string, string>): string {
  return Object.keys(h)
    .map((k) => `${k}: ${CREDENTIAL_HEADERS.has(k.toLowerCase()) ? `<hidden, ${h[k].length} chars>` : h[k]}`)
    .join("; ");
}
function renderArg(ro: RemoteObject): string {
  if (ro.value !== undefined) return typeof ro.value === "string" ? ro.value : JSON.stringify(ro.value);
  return ro.description ?? ro.preview?.description ?? ro.type;
}
function framesOf(st?: StackTrace): string[] | undefined {
  if (!st) return undefined;
  return st.callFrames.map((f) => `${f.functionName || "(anonymous)"} (${shortFile(f.url)}:${f.lineNumber}:${f.columnNumber})`);
}

export interface NetFilter {
  grep?: string;
  status?: string;
  method?: string;
  resourceType?: string;
  failedOnly?: boolean;
  xhrOnly?: boolean;
  includeStatic?: boolean;
  sinceLastAction?: boolean;
  urls?: boolean;
  limit?: number;
  offset?: number;
}
export interface ConsoleFilter {
  level?: string;
  grep?: string;
  includeStack?: boolean;
  limit?: number;
  offset?: number;
}

export class TabCapture {
  private nets = new Map<string, NetReq>(); // requestId -> record
  private order: string[] = []; // requestIds in arrival order (ring)
  private byReqid = new Map<number, string>();
  private reqidSeq = 0;
  private consoles: ConsoleMsg[] = [];
  private msgidSeq = 0;
  private actionSeq = 0;
  private inflight = new Map<string, number>(); // XHR/Fetch requestId -> actionSeq it started under, while loading
  pageOrigin = "";

  /** XHR/Fetch requests still loading that the CURRENT action started (its own data loads). */
  inflightForAction(): number {
    let n = 0;
    for (const seq of this.inflight.values()) if (seq === this.actionSeq) n++;
    return n;
  }
  /** A new main-frame document replaces the old one; its requests no longer gate settling. */
  resetInflight(): void {
    this.inflight.clear();
  }

  /** Called before each user action so requests can be attributed to it (correlation). */
  bumpAction(): void {
    this.actionSeq++;
  }

  // --- ingest ---------------------------------------------------------------

  // Feed a Network.* event. Returns the requestId that just finished (so the caller
  // can eager-fetch its body) plus whether it's an XHR/Fetch worth caching.
  ingestNetwork(method: string, raw: unknown): { finished?: string; xhr?: boolean } {
    const m = method.slice("Network.".length);
    if (m === "requestWillBeSent") {
      const p = raw as RequestWillBeSent;
      const existing = this.nets.get(p.requestId);
      // A redirect reuses the SAME requestId and carries the redirectResponse that
      // caused it; record the hop rather than treating it as a new request.
      if (p.redirectResponse && existing) {
        existing.redirects.push({ url: existing.url, status: p.redirectResponse.status });
        existing.url = p.request.url;
        existing.method = p.request.method;
        return {};
      }
      const type = p.type ?? "Other";
      const req: NetReq = {
        reqid: ++this.reqidSeq,
        requestId: p.requestId,
        url: p.request.url,
        method: p.request.method,
        type,
        reqHeaders: p.request.headers,
        postData: p.request.postData,
        startMs: p.timestamp * 1000,
        redirects: [],
        actionSeq: this.actionSeq,
      };
      if (type === "Document" && req.url) {
        try {
          this.pageOrigin = new URL(req.url).origin;
        } catch {
          /* keep the previous origin */
        }
      }
      this.add(req);
      if (isXhrish(type)) this.inflight.set(p.requestId, this.actionSeq);
      return {};
    }
    if (m === "responseReceived") {
      const p = raw as ResponseReceived;
      const rec = this.nets.get(p.requestId);
      if (!rec) return {};
      const r = p.response;
      rec.type = p.type ?? rec.type;
      rec.status = r.status;
      rec.statusText = r.statusText;
      rec.mimeType = r.mimeType;
      rec.respHeaders = r.headers;
      rec.remoteIP = r.remoteIPAddress;
      rec.protocol = r.protocol;
      rec.fromCache = r.fromDiskCache || rec.fromCache;
      return {};
    }
    if (m === "loadingFinished") {
      const p = raw as LoadingFinished;
      const rec = this.nets.get(p.requestId);
      if (!rec) return {};
      this.inflight.delete(p.requestId);
      rec.endMs = p.timestamp * 1000;
      rec.size = p.encodedDataLength ?? rec.size;
      return { finished: rec.requestId, xhr: isXhrish(rec.type) };
    }
    if (m === "loadingFailed") {
      const p = raw as LoadingFailed;
      this.inflight.delete(p.requestId);
      const rec = this.nets.get(p.requestId);
      if (!rec) return {};
      rec.endMs = p.timestamp * 1000;
      rec.failed = true;
      rec.errorText = p.errorText;
      rec.blockedReason = p.blockedReason;
      return {};
    }
    if (m === "requestServedFromCache") {
      const rec = this.nets.get((raw as ServedFromCache).requestId);
      if (rec) rec.fromCache = true;
    }
    return {};
  }

  ingestLog(raw: unknown): void {
    const e = (raw as EntryAdded).entry;
    this.pushConsole({
      level: normLevel(e.level),
      source: e.source || "other",
      text: e.text || "",
      url: e.url,
      line: e.lineNumber,
      stack: framesOf(e.stackTrace),
    });
  }
  ingestRuntimeConsole(raw: unknown): void {
    const p = raw as ConsoleAPICalled;
    const top = p.stackTrace?.callFrames[0];
    this.pushConsole({
      level: normLevel(p.type),
      source: "console",
      text: (p.args || []).map(renderArg).join(" "),
      url: top?.url,
      line: top?.lineNumber,
      col: top?.columnNumber,
      stack: framesOf(p.stackTrace),
    });
  }
  ingestRuntimeException(raw: unknown): void {
    const d = (raw as ExceptionThrown).exceptionDetails;
    this.pushConsole({
      level: "error",
      source: "javascript",
      text: d.exception?.description ?? d.text ?? "Uncaught exception",
      url: d.url,
      line: d.lineNumber,
      col: d.columnNumber,
      stack: framesOf(d.stackTrace),
    });
  }

  // Body plumbing (the TabSession fetches via CDP and hands the result back).
  eligibleEagerBody(requestId: string, cap: number): boolean {
    const rec = this.nets.get(requestId);
    return !!rec && !rec.bodyTried && !rec.failed && (rec.size == null || rec.size <= cap);
  }
  setBody(requestId: string, body: { text: string; base64: boolean } | null): void {
    const rec = this.nets.get(requestId);
    if (rec) {
      rec.bodyTried = true;
      if (body) this.keepBody(rec, body);
    }
  }
  // Bodies are kept so they survive navigation, up to a total; the oldest go first.
  private bodyBytes = 0;
  private keepBody(rec: NetReq, body: { text: string; base64: boolean }): void {
    rec.body = body;
    this.bodyBytes += body.text.length;
    for (const id of this.order) {
      if (this.bodyBytes <= MAX_BODY_BYTES) break;
      const r = this.nets.get(id);
      if (r?.body && r !== rec) this.dropBody(r);
    }
  }
  private dropBody(r: NetReq): void {
    this.bodyBytes -= r.body?.text.length ?? 0;
    r.body = undefined;
  }
  reqByReqid(reqid: number): NetReq | undefined {
    const id = this.byReqid.get(reqid);
    return id ? this.nets.get(id) : undefined;
  }

  private add(req: NetReq): void {
    this.nets.set(req.requestId, req);
    this.byReqid.set(req.reqid, req.requestId);
    this.order.push(req.requestId);
    while (this.order.length > MAX_NET) {
      const gone = this.order.shift()!;
      const r = this.nets.get(gone);
      if (r) {
        this.dropBody(r);
        this.byReqid.delete(r.reqid);
        this.nets.delete(gone);
      }
    }
  }

  private pushConsole(p: Omit<ConsoleMsg, "msgid" | "count" | "actionSeq">): void {
    const last = this.consoles[this.consoles.length - 1];
    if (last && last.level === p.level && last.text === p.text && last.url === p.url && last.line === p.line) {
      last.count++;
      return;
    }
    this.consoles.push({ ...p, msgid: ++this.msgidSeq, count: 1, actionSeq: this.actionSeq });
    while (this.consoles.length > MAX_CONSOLE) this.consoles.shift();
  }

  // --- format ---------------------------------------------------------------

  networkList(f: NetFilter): string {
    const re = f.grep ? filterRegex(f.grep) : null;
    const rows = this.order
      .map((id) => this.nets.get(id))
      .filter((r): r is NetReq => !!r)
      .filter((r) => {
        if (f.sinceLastAction && r.actionSeq !== this.actionSeq) return false;
        const isFail = r.failed || (r.status != null && r.status >= 400);
        if (f.failedOnly && !isFail) return false;
        if (f.xhrOnly && !isXhrish(r.type)) return false;
        // Hide successful static assets unless asked - the single biggest token saver.
        if (!f.includeStatic && !f.xhrOnly && STATIC_TYPES.has(r.type) && r.status != null && r.status < 400) return false;
        if (f.method && r.method.toUpperCase() !== f.method.toUpperCase()) return false;
        if (f.resourceType) {
          const rt = f.resourceType.toLowerCase();
          if (shortType(r.type) !== rt && r.type.toLowerCase() !== rt) return false;
        }
        if (f.status && (r.status == null || !statusMatches(r.status, f.status))) return false;
        return !re || re.test(r.url);
      });
    const total = rows.length;
    if (!total) return "(no matching requests)";
    const offset = Math.max(0, Math.floor(f.offset ?? 0));
    const limit = Math.max(1, Math.floor(f.limit ?? 50));
    const page = rows.slice(offset, offset + limit);
    if (!page.length) return `(offset ${offset} is past the ${total} requests)`;
    const shownEnd = offset + page.length;
    const header =
      offset > 0 || shownEnd < total
        ? `showing ${offset + 1}-${shownEnd} of ${total} requests${shownEnd < total ? `, more: offset=${offset + limit}` : ""}\n`
        : "";
    const line = (r: NetReq): string => {
      if (f.urls) return `[${r.reqid}] ${r.url}`;
      const st = r.failed ? "ERR" : r.status ?? "…";
      const dur = r.endMs != null ? Math.max(0, Math.round(r.endMs - r.startMs)) + "ms" : "…";
      const tag = r.failed || (r.status != null && r.status >= 400) ? "  FAILED" : "";
      return `[${r.reqid}] ${r.method} ${shortUrl(r.url, this.pageOrigin)} ${st} ${shortType(r.type)} ${fmtSize(r.size)} ${dur}${tag}`;
    };
    return header + page.map(line).join("\n");
  }

  networkDetail(reqid: number, opts: { includeReqBody?: boolean; includeRespBody?: boolean; headers?: boolean; maxBytes?: number } = {}): string {
    const r = this.reqByReqid(reqid);
    if (!r) return `no request [${reqid}] in the buffer (run doppel_network to list; it may have aged out)`;
    const max = opts.maxBytes ?? 10000;
    const out: string[] = [`[${r.reqid}] ${r.method} ${r.url}`];
    const statusLine = r.failed
      ? `FAILED ${r.errorText ?? ""}${r.blockedReason ? ` (${r.blockedReason})` : ""}`
      : `${r.status ?? "?"} ${r.statusText ?? ""}`;
    out.push(
      `status: ${statusLine}  ${shortType(r.type)}  ${fmtSize(r.size)}  ${r.endMs != null ? Math.round(r.endMs - r.startMs) + "ms" : "pending"}${r.fromCache ? "  (cache)" : ""}`
    );
    if (r.remoteIP) out.push(`remote: ${r.remoteIP}${r.protocol ? ` ${r.protocol}` : ""}`);
    if (r.redirects.length) out.push(`redirects: ${r.redirects.map((x) => `${x.status} ${x.url}`).join(" -> ")}`);
    if (opts.headers && r.reqHeaders) out.push(`req headers: ${fmtHeaders(r.reqHeaders)}`);
    if (opts.includeReqBody && r.postData) out.push(`req body: ${clip(r.postData, max)}`);
    if (opts.headers && r.respHeaders) out.push(`resp headers: ${fmtHeaders(r.respHeaders)}`);
    if (!opts.includeRespBody) return out.join("\n");
    if (r.body) out.push(`resp body${r.body.base64 ? " (base64)" : ""}: ${clip(r.body.text, max)}`);
    else if (r.bodyTried) out.push("resp body: (unavailable - evicted after navigation, or empty)");
    return out.join("\n");
  }

  consoleList(f: ConsoleFilter): string {
    const threshold = LEVEL_RANK[normLevel(f.level || "warn")] ?? 3;
    const re = f.grep ? filterRegex(f.grep) : null;
    const rows = this.consoles.filter((c) => {
      if (rank(c.level) < threshold) return false;
      return !re || re.test(c.text);
    });
    const total = rows.length;
    if (!total) return "(no console messages at this level)";
    const offset = Math.max(0, Math.floor(f.offset ?? 0));
    const limit = Math.max(1, Math.floor(f.limit ?? 50));
    const page = rows.slice(offset, offset + limit);
    if (!page.length) return `(offset ${offset} is past the ${total} messages)`;
    const shownEnd = offset + page.length;
    const header =
      offset > 0 || shownEnd < total
        ? `showing ${offset + 1}-${shownEnd} of ${total}${shownEnd < total ? `, more: offset=${offset + limit}` : ""}\n`
        : "";
    const line = (c: ConsoleMsg): string => {
      const loc = c.url ? ` (${shortFile(c.url)}${c.line != null ? `:${c.line}` : ""})` : "";
      const src = c.source && c.source !== "console" && c.source !== "javascript" ? ` <${c.source}>` : "";
      const rep = c.count > 1 ? ` [x${c.count}]` : "";
      const stack = f.includeStack && c.stack?.length ? "\n    " + c.stack.slice(0, 50).join("\n    ") : "";
      return `[${c.level}]${src} ${c.text}${loc}${rep}${stack}`;
    };
    return header + page.map(line).join("\n");
  }
}
