# Doppel

Fast browser automation for AI agents that drives **your real Chrome or Edge profile**
over the Chrome DevTools Protocol (CDP).

|                          | Chrome DevTools MCP | Browser MCP | **Doppel** |
| ------------------------ | ------------------- | ----------- | ---------- |
| Full CDP (net/console)   | yes                 | no          | **yes**    |
| Your real profile        | separate by default | yes         | **yes**    |

A Chrome extension uses the `chrome.debugger` API to speak CDP **from inside your
already-running browser**: your logins, your cookies, no launch flags, no
`--remote-debugging-port` (which Chrome blocks on the default profile).

## Install

1. Add the MCP server (Claude Code shown; any MCP client works):

   ```
   claude mcp add doppel -- npx -y doppel-mcp
   ```

2. Install the extension: [Chrome Web Store](https://chromewebstore.google.com/detail/doppel/igdhjegjecnkipnpdccnhegbogodkjgl),
   or load the `extension/` folder unpacked (`chrome://extensions`, Developer mode,
   **Load unpacked**). Chrome or Edge 125+.

There is no pairing step. The extension connects the first time your agent uses a tool.

## Architecture

```
MCP client ──stdio──► mcp.ts ──► bridge.ts ──ws──► daemon.ts ──ws──► extension ──chrome.debugger──► your tabs
 (one per agent session)                      (one, port 9333)     (thin CDP pipe)
```

- **`server/src/`** holds all the logic.
  - `mcp.ts` registers the tools. `tools.ts` manages tabs. `session.ts` drives one tab.
  - `dom.ts` finds clickable elements the accessibility tree does not know about.
  - `capture.ts` buffers network and console activity.
  - `bridge.ts` / `daemon.ts` let several agent sessions share the one browser.
- **`extension/`** relays an allowlist of CDP methods and manages tabs and tab groups.
- **`docs/SECURITY.md`** describes the trust boundaries and controls.

## How it works

**Reading a page.** A snapshot is the browser's accessibility tree, printed as indented
text, with a `[ref]` on everything that can be acted on. Frames, including cross-site
ones, are part of the same tree. Elements that respond to clicks but have no accessible
role are found through `DOMSnapshot` and shown as `clickable`. A ref belongs to its
element until the page navigates, and its number is never reused.

**Acting.** Before a click, Doppel checks that the element is visible, has stopped moving,
is enabled, and that the pixel it will click belongs to it: the element, its contents, its
`<label>`, or the content it is stretched over. Then it sends trusted native input. If
something covers the element, the error says what it is and lists its controls, so the
agent can answer or close it.

**Waiting.** Navigation, page data, new tabs and dialogs are followed through browser
events. After an action the agent gets what changed on the page, once it is ready, instead of the
whole page again.

**Staying out of the way.** Tabs open in the background, in a purple tab group named for
the task, and never take focus. `Runtime.enable` is never called unless you ask for the
page's own console output.

## Tools

| Tool | |
| --- | --- |
| `doppel_navigate` | Go to a URL, back, forward, reload |
| `doppel_snapshot` | Read the page. Narrow it with `interactive`, `grep`, `within`, `offset`/`limit` |
| `doppel_click` `doppel_hover` | Act on a ref. Also picks `<select>` options and follows new tabs |
| `doppel_type` | Type into a field; `replace` overwrites |
| `doppel_press_key` | A key or chord, e.g. `Enter`, `Shift+Tab`, `Control+a` |
| `doppel_batch` | Several actions in one call |
| `doppel_scroll` | Scroll the page or bring a ref into view, for lazy-loaded content |
| `doppel_upload` | Set files on a file input without the OS dialog |
| `doppel_dialog` | Answer an alert, confirm or prompt |
| `doppel_wait_for` | Wait for text, or a fixed time |
| `doppel_screenshot` | See the pixels |
| `doppel_network` `doppel_console` | Requests, response bodies, errors and logs |
| `doppel_new_tab` `doppel_list_tabs` `doppel_select_tab` `doppel_close_tab` `doppel_cleanup_tabs` `doppel_set_group` | Tabs and tab groups |
| `doppel_status` | Is the extension connected? |

## Limits

- Chrome shows a "started debugging this browser" bar while Doppel is attached.
- `chrome://` pages, the extension store and other extensions' pages can't be driven. If an
  ad blocker replaces a page with its own, Doppel says so and the tab stays usable.
- Content drawn on a `<canvas>` has no elements to read; use a screenshot.
- `doppel_network` covers the page and its same-site frames, not cross-site iframes.

## Develop

```
cd server
npm install
npm run typecheck
npm test                 # regression suite, 30s to 2min depending on free memory
npm test -- iframe       # only the cases whose name contains "iframe"
npm run build
```

`npm test` starts its own throwaway Chrome with the extension loaded, on its own ports. It
does not touch your browser. Each case is a small page that reproduces a bug found on a
real site. `HEADFUL=1` shows the window; `RIG_SCALE=1.25`
runs at 125% display scaling, which has its own bugs; `CHROME_PATH` picks another browser.

`npm run smoke`, `verify` and `latency` run against your **real** browser instead.
`DOPPEL_DEBUG=1` traces every CDP call.

To run your MCP client from source:

```
claude mcp add doppel -- npx tsx <path-to-repo>/server/src/mcp.ts
```

## License

MIT
