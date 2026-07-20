# Changelog

Doppel = the `doppel-mcp` server (npm) + the Doppel browser extension (Chrome Web Store).
Ship the two together; they share a wire protocol and a version number.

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
