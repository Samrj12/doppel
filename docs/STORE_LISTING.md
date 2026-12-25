# Doppel Bridge - Store Listing Kit

Paste-ready copy for the Chrome Web Store / Edge Add-ons dashboards.

---

## Name
Doppel Bridge

## Summary (one line, <= 132 chars)
A local CDP bridge that lets your AI agent drive your real Chrome profile - fast, stealthy, and fully on your machine.

## Category
Developer Tools

## Single purpose (required)
Doppel Bridge is a local bridge that lets a developer's AI agent automate their
own browser by relaying a restricted, allowlisted set of Chrome DevTools Protocol
commands between a localhost server and the user's tabs.

## Detailed description
Doppel Bridge connects your browser to a companion Doppel server running locally
on your machine, so an AI agent (via the Model Context Protocol) can automate the
browser you already use - with your real profile, cookies, and logins.

Unlike automation that launches a separate, flagged browser, Doppel drives your
existing profile through the chrome.debugger API. It perceives pages via the
accessibility tree (not screenshots) and acts via trusted input events, so it is
fast and behaves like a real browser.

Security first:
- The extension only talks to localhost (127.0.0.1:9333) and authenticates with a
  token you paste from the server.
- It executes only a curated allowlist of CDP methods. Running arbitrary
  JavaScript (Runtime.evaluate) is OFF by default and gated behind an explicit
  diagnostics opt-in.
- No analytics, no remote code, no data sent to the developer or any third party.

Doppel Bridge is the companion to the `doppel-mcp` server (npm). Install the
server, start it, paste the token here, and your agent is connected.

## Privacy policy URL
<HOST docs/PRIVACY.md AND PASTE THE URL HERE - e.g. GitHub Pages or a gist>

---

## Permission justifications (dashboard asks per permission)

- **debugger** - Doppel relays a restricted allowlist of Chrome DevTools Protocol
  commands (accessibility snapshot, trusted mouse/keyboard input, navigation,
  screenshot) to the tabs the user automates. chrome.debugger is the only API
  that exposes CDP, which the tool fundamentally depends on.

- **tabs** - Enumerate, create, and select the tabs that the user's automation
  targets and reports on.

- **webNavigation** - Identify which automated tab opened a new tab (a link that opens in
  a new tab), so the new tab joins the same task and group. No browsing history is stored.
- **tabGroups** - Place automation-created tabs into a labeled, color-coded group
  so they stay visually separate from the user's own tabs.

- **alarms** - A 30-second keepalive that revives the MV3 service worker and
  re-opens the local bridge connection if the browser evicts the worker.

- **storage** - Store the local bridge auth token and the optional diagnostics
  opt-in flag. Local only.

- **offscreen** - A hidden document to read prefers-color-scheme so the toolbar
  icon stays legible in light and dark themes.

- **host_permissions: <all_urls>** - Automation can be directed at any website the
  user chooses; the specific target sites are not known in advance.

---

## Data-usage disclosures (certify truthfully)
- Does the extension collect or use data? It transmits the **website content** of
  tabs the user automates, but only to the local server on 127.0.0.1.
- Not sold or transferred to third parties.
- Not used for advertising, credit, or unrelated purposes.
- The three required certifications (no sale, only for the disclosed purpose,
  not for creditworthiness/lending) all apply: check all three.

## Distribution
Start as **Unlisted** (installable by direct link, lighter discovery scrutiny),
then flip to Public once it clears review. The `debugger` + `<all_urls>` combo
draws extended/manual review, so expect a slower first pass.

## Assets checklist
- [x] Store icon 128x128 - branding/icon128.png
- [ ] At least one screenshot 1280x800 or 640x400
- [ ] Privacy policy hosted + URL pasted above
