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
4. **Least privilege + lockfile.** Extension requests only the permissions it uses;
   `package-lock.json` is committed; deps are minimal.

## Not yet done (tracked hardening)

- **Pin the extension ID.** Add a manifest `key` and allowlist the exact
  `chrome-extension://<id>` origin, instead of accepting any extension origin.
- **CDP method allowlist.** Restrict which CDP domains/methods a client can invoke,
  so even an authenticated-but-compromised client can't run dangerous calls
  (downloads, persistent browser-level changes).
- **Idle auto-detach + audit log.** Detach `chrome.debugger` when idle and log every
  command for review.
- **Rate limiting / payload caps** on the bridge.

## Operational notes

- The token is printed to **stderr** on server start (stdout is the MCP channel).
  Treat it like a password; it lives in `~/.doppel/token` (mode 0600).
- Rotate by deleting `~/.doppel/token` (a new one is generated next start) and
  re-pasting it into the extension options.
