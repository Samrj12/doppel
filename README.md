# Doppel

Fast, stealthy browser automation for AI agents that drives **your real Chrome/Edge
profile** over the Chrome DevTools Protocol.

It bridges the gap between the two existing options:

|                        | Chrome DevTools MCP | Browser MCP        | **Doppel**                 |
| ---------------------- | ------------------- | ------------------ | -------------------------- |
| Full CDP (net/console) | yes                 | no                 | **yes**                    |
| Your real profile      | no (throwaway)      | yes                | **yes**                    |
| Stealth                | poor (webdriver=on) | good               | **good (you *are* you)**   |
| Speed                  | fast                | slow (screenshots) | **fast (native + AX tree)**|

The trick: a Chrome extension uses the `chrome.debugger` API to speak full CDP
**from inside your already-running browser**. No `--remote-debugging-port` (Chrome
136 blocks that on the default profile), no automation launch flags, so
`navigator.webdriver` stays `false` and you look like the human you are.

## Architecture

```
Claude Code ──MCP (stdio)──► server (Node/TS) ──WS(localhost, token-auth)──► extension (MV3)
                                                                                  │ chrome.debugger → CDP
                                                                                  ▼
                                                                  your real Chrome/Edge tab
```

- `server/` — the brain: bridge (reliability + auth), automation primitives, MCP server.
- `extension/` — a thin, dumb CDP pipe. No logic lives here on purpose.
- `docs/SECURITY.md` — threat model and the auth design.

## Speed model

- **Perceive** with the accessibility tree (`Accessibility.getFullAXTree`), not
  screenshots. Structured, tiny, instant.
- **Act** with trusted native events: `Input.dispatchMouseEvent` for clicks,
  `Input.dispatchKeyEvent` (with the `text` field) for typing — which drives React /
  controlled inputs correctly, no `.value` hacks.
- **Stable refs**: a snapshot hands back `[ref]` numbers; acting is a direct CDP call.
- We never call `Runtime.enable`, so the classic CDP-detection leak never fires.

## Setup

### 1. Install server deps

```powershell
cd server
npm install
```

### 2. Load the extension (Chrome **or** Edge)

1. Go to `chrome://extensions` (or `edge://extensions`).
2. Toggle **Developer mode** on.
3. **Load unpacked** → select the `extension/` folder.

### 3. Pair the extension (one time, required)

The bridge is token-authenticated. Start any server entrypoint (e.g. `npm run latency`);
it prints an **auth token** (also stored at `~/.doppel/token`). Then open the
extension's options (`chrome://extensions` → Doppel Bridge → **Details** → **Extension
options**), paste the token, and **Save**. The extension reconnects automatically.

### 4. Prove it works

```powershell
cd server
npm run latency   # per-call timings + navigator.webdriver stealth check
npm run verify    # types into a TodoMVC SPA and confirms onChange fired
```

## Use it as an MCP server (Claude Code)

```powershell
claude mcp add doppel -- npx tsx C:\Users\rudra\OneDrive\Desktop\PProjects\doppel\server\src\mcp.ts
```

Tools: `doppel_status`, `doppel_navigate`, `doppel_snapshot`, `doppel_click`,
`doppel_type`, `doppel_press_key`.

## Known limits (by design, for now)

- The `chrome.debugger` banner (cosmetic, user-only).
- Can't attach while DevTools is open on the same tab.
- Can't drive `chrome://` / extension-store pages.
- Slice scope: navigate / snapshot / click / type / press-key. Network + console taps,
  multi-tab, and further stealth hardening come next.
