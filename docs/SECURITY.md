# Doppel security model

Doppel drives your **real, logged-in browser** through `chrome.debugger`. That is
powerful (read any cookie, act as you on any site), so the boundaries around it are
treated as load-bearing. This document describes the model, not a checklist.

## Trust boundaries

Doppel is a **local** tool. Two boundaries matter:

1. **The localhost bridge** (WebSocket on `127.0.0.1:9333`) between the MCP server and
   the extension. It accepts only our own extension and our own MCP process.
2. **The tool surface.** The agent driving Doppel can be steered by untrusted page
   content, so tool arguments are treated as untrusted and confined to what the task
   needs.

## Controls

**Bridge**
- **Loopback only.** The WS server binds `127.0.0.1`, never `0.0.0.0`.
- **Origin allowlist (handshake).** Connections are accepted only from a
  `chrome-extension://` origin (the extension) or a client with no Origin (the Node MCP
  process). Browser pages carry an `http(s)://` Origin and are rejected before a socket
  opens.
- **Token handshake.** A 256-bit token (`DOPPEL_TOKEN` env, else persisted at
  `~/.doppel/token`, else generated) must be the first frame within 3s or the socket is
  dropped. Constant-time compare (`crypto.timingSafeEqual`). The token is shown on
  stderr only when first generated; afterwards only its file path is printed.
- **Per-client tab isolation.** When several MCP clients share one browser, a client can
  operate only on tabs it opened or attached; a tab owned by another client is not
  reachable from it.

**Extension (closest to `chrome.debugger`, the last line)**
- **CDP method allowlist.** The extension executes only a curated set of CDP methods
  (the reads and trusted input the tools need); everything else is rejected at `sendCdp`.
- **`Runtime.evaluate` off by default.** Arbitrary page JS is not in the allowlist; it
  runs only when the user opts into "diagnostics" in the extension options.
- **Navigation scheme allowlist.** Tabs are navigated only to `http`/`https`/`about:blank`;
  the extension enforces this independently of the server.
- **Explicit tab targeting.** CDP calls require an explicit tab id.

**Tool surface**
- **Navigation.** URLs are validated to `http`/`https`/`about:blank` on input, and the
  final URL after any redirect is re-checked; a navigation that lands off-web is
  abandoned.
- **Uploads.** `doppel_upload` reads only from ordinary user folders (Downloads,
  Documents, Desktop, Pictures, temp, plus `$DOPPEL_UPLOAD_DIRS`); paths are
  realpath-resolved.
- **Saved captures.** `doppel_network saveToFile` writes only inside a captures directory
  (`~/.doppel/captures` or `$DOPPEL_CAPTURE_DIR`); the argument is a filename.

## Residual notes (local trust)

- Files kept **inside the allowed upload folders** are readable via `doppel_upload`; keep
  secrets elsewhere, or narrow `$DOPPEL_UPLOAD_DIRS`.
- A local process able to bind `9333` before Doppel could see a client's token handshake.
  This is inherent to a localhost TCP port and requires local code execution.
- `~/.doppel/token` is created mode `0600`; on Windows that relies on the per-user profile
  ACL rather than POSIX permissions.

## Operational notes

- Treat the token like a password; it lives in `~/.doppel/token`.
- Rotate by deleting `~/.doppel/token` (a new one is generated next start) and re-pasting
  it into the extension options.

## Tracked hardening

- Pin the exact extension ID (manifest `key`) instead of accepting any `chrome-extension://`
  origin.
- Capability gating and an optional audit log for CDP commands.
- Connection / payload caps on the bridge.
