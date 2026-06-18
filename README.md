# Wraith

Fast, stealthy browser automation for AI agents that drives **your real Chrome/Edge
profile** over the Chrome DevTools Protocol.

It bridges the gap between the two existing options:

|                        | Chrome DevTools MCP | Browser MCP        | **Wraith**                 |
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
Claude Code ──MCP (stdio)──► server (Node/TS) ──WS(localhost)──► extension (MV3)
                                                                      │ chrome.debugger → CDP
                                                                      ▼
                                                          your real Chrome/Edge tab
```

- `server/` — the brain: bridge (reliability layer), automation primitives, MCP server.
- `extension/` — a thin, dumb CDP pipe. No logic lives here on purpose.

## Speed model

- **Perceive** with the accessibility tree (`Accessibility.getFullAXTree`), not
  screenshots. Structured, tiny, instant.
- **Act** with `Input.dispatchMouseEvent` (trusted native events), not JS `.click()`.
- **Stable refs**: a snapshot hands back `[ref]` numbers; clicking is a direct CDP
  call on a known node, not a re-find by vision.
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

You'll see a "Wraith Bridge started debugging this browser" banner whenever it's
attached. That banner is visible to **you only**, never to the website.

### 3. Prove it works (latency + stealth harness)

```powershell
cd server
npm run latency
```

This opens a scratch tab, drives example.com, prints per-call timings, and checks
`navigator.webdriver`. The extension connects automatically once it's loaded.

## Use it as an MCP server (Claude Code)

```powershell
claude mcp add wraith -- npx tsx C:\Users\rudra\OneDrive\Desktop\PProjects\wraith\server\src\mcp.ts
```

Tools exposed: `wraith_status`, `wraith_navigate`, `wraith_snapshot`, `wraith_click`.

## Known limits (by design, for now)

- The `chrome.debugger` banner (cosmetic, user-only).
- Can't attach while DevTools is open on the same tab.
- Can't drive `chrome://` / extension-store pages.
- Slice scope: navigate / snapshot / click only. Typing, network taps, console,
  multi-tab, and stealth hardening come next.
