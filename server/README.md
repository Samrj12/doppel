# doppel-mcp

Fast, stealthy browser-automation MCP server that drives **your real Chrome/Edge
profile** over the Chrome DevTools Protocol, through a companion browser extension.

Unlike MCPs that launch a throwaway Chrome, Doppel runs inside the browser you
already use: real cookies and logins, `navigator.webdriver = false`, and full CDP
depth (accessibility snapshots, trusted native input, multi-tab). Everything runs
locally, nothing leaves your machine.

## Install

**1. Add the MCP server** (Claude Code shown; works in any MCP client):

```
claude mcp add doppel -- npx -y doppel-mcp
```

**2. Install the Doppel browser extension** (Chrome or Edge): from the Web Store
*(link coming)*, or load the unpacked `extension/` folder from the repo via
Developer mode.

**3. Pair them (once):** run any Doppel tool. The server prints an auth token
(also saved to `~/.doppel/token`). Open the extension's options, paste the token,
and Save. It connects automatically.

## Tools

`doppel_navigate` (url/back/forward/reload), `doppel_snapshot` (queryable:
`interactive` / `grep` / `offset` / `limit`), `doppel_click`, `doppel_type`,
`doppel_press_key`, `doppel_hover`, `doppel_wait_for`, `doppel_screenshot`,
`doppel_batch` (array of actions in one call), and multi-tab
(`doppel_list_tabs` / `new_tab` / `select_tab` / `close_tab`). Actions return a
fresh snapshot by default.

## Security

The extension enforces a CDP method allowlist (only the methods the tools need),
and the localhost bridge is token + origin authenticated. `Runtime.evaluate` is
off by default. See `docs/SECURITY.md` in the repo.

## Config

- `DOPPEL_PORT` (default `9333`), `DOPPEL_TOKEN` (override the generated token).
- **Single-instance:** one extension, one bridge, one port. Drive Doppel from one
  MCP session at a time.

## License

MIT
