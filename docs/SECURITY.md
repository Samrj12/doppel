# Doppel security model

Doppel drives your **real, logged-in browser** through `chrome.debugger`. That is
god-mode: read any cookie, act as you on any site. So the bridge between the MCP
server and the extension is a high-value target and is treated as one.

## Threat model

| Attacker | Vector | Control |
| --- | --- | --- |
| Malicious website | Connect to `ws://127.0.0.1:9333` from a page (incl. DNS-rebinding) | **Origin check** rejects all `http(s)://` origins at the WS handshake |
| Other local process | Open a socket to the bridge and issue CDP | **Token handshake**: must present the shared secret as the first frame |
| Network attacker | Reach the bridge remotely | Bridge binds **127.0.0.1 only** |
| Timing attacker | Probe the token byte-by-byte | Constant-time compare (`crypto.timingSafeEqual`) |

## Controls in place

1. **Origin allowlist (handshake).** `verifyClient` rejects any `http://` or
   `https://` origin. Browser pages always carry such an origin; our extension
   carries `chrome-extension://`. This kills the malicious-site and DNS-rebinding
   vectors before a socket opens.
2. **Token handshake (post-connect).** The server holds a 256-bit token
   (`DOPPEL_TOKEN` env, else persisted at `~/.doppel/token`, else generated). A new
   socket must send `{ "type": "auth", "token": "..." }` as its first message within
   3s or it is dropped. Until then it cannot run any op and cannot displace the
   already-connected extension. The extension stores the token in `chrome.storage`
   (set via its options page).
3. **Loopback binding.** The WS server binds `127.0.0.1`, never `0.0.0.0`.
4. **CDP method allowlist (extension-enforced).** The extension executes ONLY a
   curated allowlist of CDP methods (exactly what the tools need: `Page`/`DOM`/
   `Accessibility`/`Input` reads and trusted input). Everything else is rejected at
   `sendCdp`, so even an authenticated-but-compromised server cannot run dangerous
   CDP (browser-level settings, silent downloads, cookie/storage wipes). Enforced
   closest to the powerful `chrome.debugger` API, the last line of defense.
5. **`Runtime.evaluate` off by default.** Arbitrary page JS is the single most
   dangerous method; it is NOT in the allowlist and only runs when the user opts
   into "diagnostics" in the extension options (used for the stealth self-check).
6. **Least privilege + lockfile.** Extension requests only the permissions it uses;
   `package-lock.json` is committed; deps are minimal.

## Not yet done (tracked hardening)

- **Pin the extension ID.** Add a manifest `key` and allowlist the exact
  `chrome-extension://<id>` origin, instead of accepting any extension origin.
- **Capability gating for Tier-2.** Network inspect (default) vs intercept (opt-in)
  and console (opt-in), surfaced via a `doppel_capabilities` discovery tool.
- **Idle auto-detach + audit log.** Detach `chrome.debugger` when idle and log every
  command for review.
- **Rate limiting / payload caps** on the bridge.

## Operational notes

- The token is printed to **stderr** on server start (stdout is the MCP channel).
  Treat it like a password; it lives in `~/.doppel/token` (mode 0600).
- Rotate by deleting `~/.doppel/token` (a new one is generated next start) and
  re-pasting it into the extension options.
