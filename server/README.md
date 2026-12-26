# doppel-mcp

Fast, stealthy browser-automation MCP server that drives **your real Chrome/Edge
profile** over the Chrome DevTools Protocol, through a companion browser extension.

Unlike MCPs that launch a throwaway Chrome, Doppel runs inside the browser you
already use: real cookies and logins, `navigator.webdriver = false`, and full CDP
depth (accessibility snapshots, trusted native input, multi-tab). Everything runs
locally, nothing leaves your machine.

## What's new

**0.10.5**
- A page that is left while it is being read is read again, so the answer is always the page
  that is there now.
- Text typed into a cross-site iframe arrives when it is the first thing done on the page.
- `doppel_type` reports an error when nothing had focus to take the text.

**0.10.4**

- The first look at a long page is what is on screen, then the headings and controls further
  down. Plain text prints without its role name. Screenshots are at most 1456 pixels wide.
- Fixed on scaled displays (125% and so on): sizes and positions were compared in different
  units when working out what covers a target, and scrolling to the bottom stopped short.

**0.10.3**

- Enter, Tab or an arrow key pressed right after typing waits for the page to react, so Enter
  picks the suggestion instead of sending the form early.
- The first look at a long page is an outline: controls, headings and regions.

**0.10.2**

- A whole-page snapshot cuts long text and folds long option lists. `grep` and `within` print
  them in full.

**0.10.1**

- `<select>` options are chosen from an isolated world, apart from the page's own JavaScript.
  Update the extension with the server.

**0.10.0**

- After an action, the result is what changed on the page (`+` new, `~` changed, `-` gone)
  instead of the whole page. A new page, or one that mostly changed, is still sent whole,
  and `doppel_snapshot` always is.
- A dialog that is fading out after a click or key press is no longer reported as open.

**0.9.3**

- When something covers a target, the error says what it is and lists its controls with
  refs, whether or not the page marked it as a dialog. The agent decides whether to answer
  or close it. An open dialog is reported after about a second instead of five.

**0.9.2**

- A target under a sticky header or a fixed bar is scrolled clear of it and clicked.
- A button that its own text field lies over (a passenger or date picker) is clicked.

**0.9.1**

- The snapshot after an action waits for data the action loads, such as dropdown options
  fetched when the list opens.
- Dropdowns whose real input has no visible area (react-select without search) open. Server
  only; the extension stays at 0.9.0.

**0.9.0** - Reliability release. Update the extension together with the server.

- **Iframes.** Snapshots include every visible frame, cross-site ones too, and their
  elements can be clicked and typed into like any other.
- **More is clickable.** Elements that respond to clicks without an accessible role now get
  a ref. Clicks also work on shadow-DOM components, styled radios and checkboxes, stretched
  row links, and `<select>` options.
- **Refs are stable.** A ref stays with its element until the page navigates and its number
  is never reused, so an old ref can't hit the wrong element.
- **Typing.** Text replaces an active selection, otherwise it is added at the end of the
  field. `replace: true` overwrites.
- **New tabs** opened by a click are followed reliably. `doppel_scroll` can scroll the page
  itself.
- **Navigation** follows forwarding pages to the real one, and explains when another
  extension has replaced a page.
- **Failed navigations** (DNS errors, downloads, empty responses) are reported as failures.
- **Safer clicks.** A link inside a label or a button on a card is no longer hit by a click
  meant for the label or card, and a full-page link over the target is refused.
- **Uploads.** Uploading a new version of the same file works.
- **`doppel_network`** prints headers only on request and never prints cookie or
  authorization values. `urls: true` lists full URLs. Large documents can be saved.
- An invalid `grep` pattern is an error instead of "no matches".
- The extension needs Chrome 125+ and adds the `webNavigation` permission, used to tell
  which tab opened a new one.

**0.8.0** - Not published separately; included in 0.9.0.

- **Scrolled pages.** Elements below the fold are no longer reported as covered.
- **JavaScript dialogs** are reported, and answered with the new `doppel_dialog`.
- **Navigation** is followed through page events, and a snapshot waits for the new page.
- **Keys.** `doppel_press_key` takes modifiers and single characters.
- Styled radios and checkboxes are clicked through their label. An open modal is announced
  at the top of every snapshot. Links print their url when a snapshot is narrowed.

**0.7.2** - Zero-setup pairing. The extension now authenticates to the local bridge by its
browser-enforced `chrome-extension://` identity (which a web page cannot forge), so there is no
token to copy or paste: install the extension and it connects automatically the first time your
agent uses Doppel. The browser-driving side stays gated by a local token the server reads from disk.

**0.7.1** - Snapshots taken right after a click or navigation no longer miss late-hydrating
controls (e.g. the size buttons on a Shopify product page). The post-action snapshot settles
adaptively, waiting only while the page's interactive elements are still appearing and capped so
it never blocks; if something is still not there it says so rather than silently omitting it.

**0.7.0** - Fixes from a real shopping-session field report. New `doppel_scroll` (bring an
element into view, e.g. to trigger lazy-loading). `doppel_snapshot` gains `within` to scope
to one element's subtree or a container role like `dialog`/`form`. `doppel_navigate` (and
back/forward/reload) now report the page title, which catches soft-404s. More keys
(PageUp/PageDown/Home/End/Space). `grep` now also matches the printed `button "S"` form, and
"covered by ..." click errors name the blocking element more reliably.

**0.6.3** - Security hardening ahead of open-sourcing. `doppel_upload` reads only from
common user folders (Downloads, Documents, Desktop, Pictures, temp, or
`$DOPPEL_UPLOAD_DIRS`), and `doppel_network saveToFile` writes into a captures dir
(`~/.doppel/captures` or `$DOPPEL_CAPTURE_DIR`). Plus bridge origin-allowlisting and
per-client tab isolation. No change to normal automation.

**0.6.2** - Housekeeping: internal code-quality pass ahead of open-sourcing (tighter types,
dead-code removal, redundant casts dropped). No behavior or API change.

**0.6.1** - Better tab-group cleanup. The name-to-group map is now persisted so a task
keeps rejoining its one tab group instead of spawning a fresh group each time the
extension's background worker restarts. `doppel_cleanup_tabs` gains `all:true` to close every
Doppel tab group on demand (not just the generic ones), and the automatic idle sweep now
clears named task groups too, sparing any tab you've brought to the foreground.

**0.6.0** - Read-only network + console visibility, so an agent can actually debug a page.
`doppel_network` lists requests as a compact, token-cheap feed (static assets hidden, URLs
shortened, filters for status / method / resource type / failed / XHR), with on-demand detail
including headers and response bodies, and a `sinceLastAction` flag that shows only the traffic
your last click or type fired. `doppel_console` surfaces browser errors and warnings by default
via the stealth-safe `Log` domain, with an opt-in `pageConsole:true` Tier-2 mode for full
page-level `console.*` (enables `Runtime`, which is detectable, and toggles back off). Both are
passive: no `Fetch` interception, nothing paused, no speed cost.

**0.5.0** - New `doppel_upload` tool: upload local file(s) to a page's file input WITHOUT
the native OS file dialog (point it at any upload control and Doppel finds the real
`<input type=file>`). Plus the 0.4.x reliability fixes: clicks land on icon-font /
`::before` pseudo-element buttons, and rapid repeated clicks via `doppel_batch` (e.g. a
quantity stepper) are verified and retried so bursts don't drop.

## Install

**1. Add the MCP server** (Claude Code shown; works in any MCP client):

```
claude mcp add doppel -- npx -y doppel-mcp
```

**2. Install the Doppel browser extension** (Chrome or Edge): from the
[Chrome Web Store](https://chromewebstore.google.com/detail/doppel/igdhjegjecnkipnpdccnhegbogodkjgl), or load the unpacked `extension/` folder from the repo via
Developer mode.

**3. That's it.** The first time your agent calls a Doppel tool, the extension
connects automatically. No token, no pairing step.

## Tools

`doppel_navigate` (url/back/forward/reload), `doppel_snapshot` (queryable:
`interactive` / `grep` / `offset` / `limit`), `doppel_click`, `doppel_type`,
`doppel_upload`, `doppel_press_key`, `doppel_dialog`, `doppel_scroll`, `doppel_hover`, `doppel_wait_for`, `doppel_screenshot`,
`doppel_batch` (array of actions in one call), `doppel_network` (request feed + detail +
`sinceLastAction`), `doppel_console` (errors/warnings, opt-in page console), and multi-tab
(`doppel_list_tabs` / `new_tab` / `select_tab` / `close_tab`). Actions return
what changed on the page by default.

## Security

The extension enforces a CDP method allowlist (only the methods the tools need,
all read-only or trusted-input; no `Fetch` interception). The localhost bridge
authenticates the extension by its browser-enforced `chrome-extension://` origin
(a web page cannot forge it), and gates browser-driving clients with a local token
read from disk. Network/console capture is passive monitoring only.
`Runtime.evaluate` is off by default. See `docs/SECURITY.md` in the repo.

## Config

- `DOPPEL_PORT` (default `9333`), `DOPPEL_TOKEN` (override the generated token).
- Several MCP sessions can share the browser; each drives only its own tabs.

## License

MIT
