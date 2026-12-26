# Changelog

Doppel = the `doppel-mcp` server (npm) + the Doppel browser extension (Chrome Web Store).
Ship the two together; they share a wire protocol and a version number.

## 0.10.5
- A page that is left while it is being read is read again, so the answer is always the page
  that is there now.
- Text typed into a cross-site iframe arrives when it is the first thing done on the page.
- `doppel_type` reports an error when nothing had focus to take the text.

## 0.10.4
- The first look at a long page is what is on screen, then the headings and controls further
  down. Plain text prints without its role name. Screenshots are at most 1456 pixels wide.
- Fixed on scaled displays (125% and so on): sizes and positions were compared in different
  units when working out what covers a target, and scrolling to the bottom stopped short.

## 0.10.3
- Enter, Tab or an arrow key pressed right after typing waits for the page to react, so Enter
  picks the suggestion instead of sending the form early.
- The first look at a long page is an outline: controls, headings and regions.

## 0.10.2
- A whole-page snapshot cuts long text and folds long option lists. `grep` and `within` print
  them in full.

## 0.10.1
- `<select>` options are chosen from an isolated world, apart from the page's own JavaScript.
  Update the extension with the server.

## 0.10.0
- After an action, the result is what changed on the page (`+` new, `~` changed, `-` gone)
  instead of the whole page. A new page, or one that mostly changed, is still sent whole,
  and `doppel_snapshot` always is.
- A dialog that is fading out after a click or key press is no longer reported as open.

## 0.9.3
- When something covers a target, the error says what it is and lists its controls with
  refs, whether or not the page marked it as a dialog. The agent decides whether to answer
  or close it. An open dialog is reported after about a second instead of five.

## 0.9.2
- A target under a sticky header or a fixed bar is scrolled clear of it and clicked.
- A button that its own text field lies over (a passenger or date picker) is clicked.

## 0.9.1
- The snapshot after an action waits for data the action loads, such as dropdown options
  fetched when the list opens.
- Dropdowns whose real input has no visible area (react-select without search) open. Server
  only; the extension stays at 0.9.0.

## 0.9.0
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

## 0.8.0
- **Scrolled pages.** Elements below the fold are no longer reported as covered.
- **JavaScript dialogs** are reported, and answered with the new `doppel_dialog`.
- **Navigation** is followed through page events, and a snapshot waits for the new page.
- **Keys.** `doppel_press_key` takes modifiers and single characters.
- Styled radios and checkboxes are clicked through their label. An open modal is announced
  at the top of every snapshot. Links print their url when a snapshot is narrowed.

For 0.6.0 to 0.7.2 see "What's new" in `server/README.md`.

## 0.5.0
- New: `doppel_upload` - upload local file(s) to a page's file input WITHOUT the native
  OS file dialog (CDP `DOM.setFileInputFiles`; resolves the real `<input type=file>` from
  whatever upload control you point at). Multi-file supported.
- Extension: allowlist `DOM.setFileInputFiles` (the one method the upload needs). First
  extension change since 0.4.0.
- Bundles the 0.4.1-0.4.3 server fixes (pseudo-element clicks; rapid-batch click
  verify-and-retry; enabled-wait) into a matched extension + server release.

## 0.4.3
- Clicks now land on buttons whose glyph is a CSS pseudo-element (`::before`/`::after`,
  e.g. an icon-font "+"), which previously failed as "covered".
- `doppel_batch`: rapid repeated clicks on the same control (a quantity stepper, etc.)
  are confirmed and auto-retried if the page silently debounced one, so a burst no
  longer drops ticks. No fixed delay - a landed click adds ~0 overhead.
- Actionability gate now also waits for the target to be enabled before clicking.
- Server-only (no extension change). 0.4.1 / 0.4.2 were registry-metadata-only bumps.

## 0.4.0
- Clicks now land reliably on elements whose center is covered by an overlay or a
  larger child (e.g. a search-result title's text span), and on scrolled /
  below-the-fold elements.
- Extension: allowlist two read-only CDP reads (`DOM.describeNode`,
  `Page.getLayoutMetrics`). No new browser permissions.
- Faster failure path: memoized subtree walk, cached viewport, capped backoff.

## 0.3.0
- Multi-instance daemon (share one browser across MCP clients), hierarchical
  snapshot with state flags, background-tab focus-emulation click fix, overlay
  hit-test fix, tab cleanup.

## 0.2.0
- Initial public release: navigate / snapshot / click / type / press-key over CDP.
