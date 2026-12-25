// Doppel MCP server. Exposes the automation primitives as MCP tools over stdio,
// so Claude Code / Cursor / etc. can drive your real browser. Starts the bridge
// and waits for the extension to connect on demand.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Bridge } from "./bridge";
import { Doppel } from "./tools";
import { getTokenInfo, tokenPath } from "./auth";
import { statSync, writeFileSync, realpathSync, mkdirSync } from "node:fs";
import { resolve as resolvePath, join, sep, basename, delimiter } from "node:path";
import { homedir, tmpdir } from "node:os";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);

// D4: after an action, give the agent the fresh page state in the SAME tool call
// (default on), so it doesn't need a separate snapshot round-trip. The snapshot settles
// adaptively (waits only while the tree is still hydrating), so there is no fixed delay.
const CHANGES = "Report what changed on the page (default true). Usually a few lines, and it waits for the page to settle, so keep it on instead of following up with a wait, snapshot or screenshot.";
type ToolText = { content: Array<{ type: "text"; text: string }> };

function textResult(text: string): ToolText {
  return { content: [{ type: "text", text }] };
}

function newTabNote(r: { newTab?: { tabId: number; url?: string }; untrackedTab?: string }): string {
  if (r.newTab) return `; it opened a new tab ${r.newTab.tabId}${r.newTab.url ? ` (${r.newTab.url})` : ""}, now the active tab (doppel_select_tab to go back)`;
  if (r.untrackedTab !== undefined) return `; it opened a new tab${r.untrackedTab ? ` (${r.untrackedTab})` : ""} that Doppel could not take over; doppel_navigate there to follow it`;
  return "";
}

async function withSnapshot(doppel: Doppel, text: string, includeSnapshot: boolean): Promise<ToolText> {
  if (!includeSnapshot) return textResult(text);
  try {
    const { text: page, changesOnly } = await doppel.look();
    const head = changesOnly ? "changes since your last look (+ new, ~ changed, - gone; doppel_snapshot for the whole page)" : "page snapshot";
    return textResult(`${text}\n\n--- ${head} ---\n${page}`);
  } catch (e) {
    return textResult(`${text}\n\n--- page snapshot ---\n(snapshot unavailable: ${(e as Error).message})`);
  }
}

// Navigation is restricted to http/https and about:blank; other schemes (file,
// chrome, data, blob, javascript, devtools, about:* internals) are rejected.
function assertSafeUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`invalid URL: ${JSON.stringify(url)}`);
  }
  const ok = u.protocol === "http:" || u.protocol === "https:" || url.trim().toLowerCase() === "about:blank";
  if (!ok) {
    throw new Error(`blocked URL scheme '${u.protocol}' - only http, https, about:blank are allowed`);
  }
}

// Uploads are confined to a set of ordinary user folders (extra roots via
// $DOPPEL_UPLOAD_DIRS). Paths are realpath-resolved so a symlink can't sidestep the
// check; files outside these roots are refused.
function uploadRoots(): string[] {
  const home = homedir();
  const names = ["Downloads", "Documents", "Desktop", "Pictures"];
  const roots = names.map((d) => join(home, d));
  roots.push(tmpdir());
  // On Windows, OneDrive commonly redirects Desktop/Documents/Pictures under itself.
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer;
  if (oneDrive) for (const d of names) roots.push(join(oneDrive, d));
  const extra = process.env.DOPPEL_UPLOAD_DIRS;
  if (extra) for (const p of extra.split(delimiter)) if (p.trim()) roots.push(resolvePath(p.trim()));
  return roots;
}

function assertUploadable(inputPath: string): string {
  let real: string;
  try {
    real = realpathSync(resolvePath(inputPath));
  } catch {
    throw new Error(`no such file: ${inputPath}`);
  }
  const roots = uploadRoots().map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return resolvePath(r);
    }
  });
  if (!roots.some((r) => real === r || real.startsWith(r + sep))) {
    throw new Error(
      `upload blocked: ${inputPath} is outside the allowed upload folders (Downloads, Documents, Desktop, Pictures, temp, or $DOPPEL_UPLOAD_DIRS)`
    );
  }
  return real;
}

// saveToFile writes go into a single captures dir. The argument is treated as a
// filename (any path components are stripped), so writes always land inside it.
function resolveCapturePath(name: string): string {
  const dir = process.env.DOPPEL_CAPTURE_DIR ? resolvePath(process.env.DOPPEL_CAPTURE_DIR) : join(homedir(), ".doppel", "captures");
  mkdirSync(dir, { recursive: true });
  const file = basename(name);
  if (!file || file === "." || file === "..") throw new Error(`invalid saveToFile name: ${JSON.stringify(name)}`);
  return join(dir, file);
}

async function main() {
  const { token, generated } = getTokenInfo();
  const bridge = new Bridge(PORT, token);
  const doppel = new Doppel(bridge);
  const server = new McpServer({ name: "doppel", version: "0.10.4" });

  // Warn if the connected extension's version drifts from this server's (the two
  // share a wire protocol). Keep EXTENSION_VERSION in lockstep with the manifest.
  const EXTENSION_VERSION = "0.10.1";
  bridge.on("hello", (m: { version?: string }) => {
    const v = typeof m.version === "string" ? m.version : "unknown";
    console.error(
      v === EXTENSION_VERSION
        ? `[doppel] extension v${v} connected.`
        : `[doppel] WARNING: extension v${v} != server v${EXTENSION_VERSION}; update both to matching versions.`
    );
  });

  const ready = () => bridge.waitForExtension(30000);

  server.registerTool(
    "doppel_status",
    {
      description: "Check whether the Doppel browser extension is connected. Call this first if other tools error out.",
      inputSchema: {},
    },
    async () =>
      textResult(
        bridge.connected
          ? bridge.extensionVersion === EXTENSION_VERSION
            ? "Extension connected and ready."
            : `Extension connected, but it is v${bridge.extensionVersion ?? "unknown"} and this server expects v${EXTENSION_VERSION}. Basic actions work; iframes, select options and following new tabs need the matching extension. Ask the user to update it at chrome://extensions.`
          : `Extension NOT connected. Bridge is listening on ws://127.0.0.1:${PORT}. Install the Doppel extension in Chrome/Edge and it pairs automatically. If it is already installed, open its toolbar popup and click Reconnect.`
      )
  );

  // --- Navigation -----------------------------------------------------------

  server.registerTool(
    "doppel_navigate",
    {
      description:
        "Navigate the active tab: go to a URL, or go back/forward/reload. Waits for load. Returns the final URL plus a fresh page snapshot (by default).",
      inputSchema: {
        type: z.enum(["url", "back", "forward", "reload"]).optional().describe("Navigation type. Default 'url'."),
        url: z.string().optional().describe("Absolute URL (required when type is 'url')."),
        includeSnapshot: z.boolean().optional().describe("Return a fresh snapshot after navigating. Default true."),
      },
    },
    async ({ type, url, includeSnapshot }) => {
      await ready();
      const t = type ?? "url";
      let r: { url: string; title?: string };
      if (t === "url") {
        if (!url) throw new Error("url is required when type is 'url'");
        assertSafeUrl(url);
        r = await doppel.navigate(url);
      } else if (t === "back") {
        r = await doppel.goBack();
      } else if (t === "forward") {
        r = await doppel.goForward();
      } else {
        r = await doppel.reload();
      }
      return withSnapshot(doppel, `Now at ${r.url}${r.title ? ` (title: ${r.title})` : ""}`, includeSnapshot ?? true);
    }
  );

  // --- Perception -----------------------------------------------------------

  server.registerTool(
    "doppel_snapshot",
    {
      description:
        "Capture a structured accessibility snapshot of the current page: one line per element, plain text in quotes. Elements are tagged with a [ref] for doppel_click/doppel_type; a [ref] stays with its element until the page navigates and is never reused. Includes iframes, and elements that are clickable without an accessible role (shown as `clickable`). Waits for an in-flight navigation and the page's data loads first. An open modal is always announced at the top with its controls. Fast: no screenshot. A whole-page snapshot cuts long text and long option lists; grep or within prints them in full. After an action you already get what changed, so take a new snapshot only when you need the rest of the page. On dense pages (search results, shopping) use interactive:true and/or grep to cut noise, and offset to page through results.",
      inputSchema: {
        interactive: z
          .boolean()
          .optional()
          .describe("Only actionable elements (links/buttons/inputs); skips headings/static text/lists. Best for dense pages."),
        grep: z
          .string()
          .optional()
          .describe("Keep only elements whose printed line matches this text or regex (case-insensitive), e.g. 'Dell', 'button', or 'button \"S\"'."),
        offset: z.number().int().optional().describe("Skip the first N matching elements (paginate a long page)."),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Max elements to return. Default 500; 300-1000 is a good range. Prefer interactive/grep over a huge limit."),
        within: z
          .union([z.number().int(), z.string()])
          .optional()
          .describe("Serialize only part of the page: a [ref] to scope to that element's subtree, a container role like dialog, form or navigation, or a region's name (e.g. Customers mention). Ignores the rest."),
        urls: z
          .boolean()
          .optional()
          .describe("Print each link's full url=. When grep or within is set links already print url= with long query strings cut to ?… (url=[N] means same as ref N); pass true for complete URLs."),
      },
    },
    async ({ interactive, grep, offset, limit, within, urls }) => {
      await ready();
      return textResult(await doppel.snapshot({ interactive, grep, offset, limit, within, urls }));
    }
  );

  server.registerTool(
    "doppel_scroll",
    {
      description:
        "Scroll the page (`to`) or bring an element into view (`ref`), e.g. to trigger lazy-loading or infinite scroll. The snapshot already covers on- and off-screen elements and clicks scroll by themselves, so use this only for content that loads on scroll. In a scrolling panel, pass the ref of its last item.",
      inputSchema: {
        ref: z.number().int().optional().describe("The [ref] of the element to scroll into view."),
        to: z.enum(["down", "up", "bottom", "top"]).optional().describe("Scroll the page itself instead of to an element."),
        pages: z.number().positive().max(100).optional().describe("With down/up: how many screenfuls. Default 1."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ref, to, pages, includeSnapshot }) => {
      await ready();
      if ((ref == null) === (to == null)) throw new Error("pass either 'ref' or 'to'");
      let msg: string;
      if (ref != null) {
        msg = `Scrolled [${(await doppel.scroll(ref)).scrolled}] into view`;
      } else {
        const r = await doppel.scrollPage(to!, pages);
        msg =
          r.height <= r.viewport
            ? "The page itself does not scroll (it fits its window). If a panel inside it scrolls, pass the ref of an item in that panel"
            : `Page scrolled to ${Math.round(r.y)} of ${Math.round(r.height - r.viewport)}px`;
      }
      return withSnapshot(doppel, msg, includeSnapshot ?? true);
    }
  );

  // --- Actuation (auto-return a fresh snapshot by default) ------------------

  server.registerTool(
    "doppel_click",
    {
      description:
        "Click an element by its [ref] from the latest snapshot. Waits until it's actionable, then uses trusted native input. If you already know several actions from this snapshot, prefer doppel_batch to run them in one call.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] number from a snapshot"),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ref, includeSnapshot }) => {
      await ready();
      const r = await doppel.click(ref);
      const how = r.how === "keyboard" ? " with the keyboard (it has no visible area)" : r.how === "option" ? " (selected the option)" : ` at (${r.x}, ${r.y})`;
      let msg = `Clicked [${r.clicked}]${how}`;
      const tab = newTabNote(r);
      if (tab) msg += tab;
      else if (r.navigated) msg += "; the page navigated";
      if (r.dialog) return textResult(`${msg}; it opened a JavaScript ${r.dialog.type} dialog${r.dialog.message ? ` ${JSON.stringify(r.dialog.message.slice(0, 200))}` : ""}. The page is paused until you answer it with doppel_dialog.`);
      return withSnapshot(doppel, msg, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_type",
    {
      description:
        "Type text into a field by its [ref] with trusted input (works with React/controlled inputs). Adds to the end of what the field holds; pass replace:true to overwrite it. If the field already has focus, text goes in at the caret or over the selection.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] of the input/textarea from a snapshot"),
        text: z.string().describe("The text to type"),
        replace: z.boolean().optional().describe("Replace the field's current content instead of adding to it. Default false."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ref, text, replace, includeSnapshot }) => {
      await ready();
      const r = await doppel.type(ref, text, replace);
      return withSnapshot(doppel, `Typed ${r.typed} chars into [${ref}]`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_upload",
    {
      description:
        "Upload local file(s) to a file input WITHOUT opening the native OS file dialog. Point `ref` at the upload control from a snapshot - the file input itself, or the button/label that opens it (Doppel finds the underlying <input type=file>). `path` is an absolute path on this machine; pass an array for a multi-file input. Fires the real change event, so the page reacts exactly as if a human picked the file.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] of the upload control (the file input, or the button/label that opens it)."),
        path: z
          .union([z.string(), z.array(z.string()).min(1)])
          .describe("Absolute path to a local file (must be under Downloads/Documents/Desktop/Pictures/temp or $DOPPEL_UPLOAD_DIRS), or an array for a multi-file input."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ref, path, includeSnapshot }) => {
      await ready();
      const paths = (Array.isArray(path) ? path : [path]).map(assertUploadable);
      for (const p of paths) {
        if (!statSync(p).isFile()) throw new Error(`not a file: ${p}`);
      }
      const r = await doppel.upload(ref, paths);
      const names = r.files.map((p) => p.split(/[\\/]/).pop()).join(", ");
      return withSnapshot(doppel, `Uploaded ${r.files.length} file(s) to [${ref}]: ${names}`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_press_key",
    {
      description:
        "Press a key or chord via trusted native input into the focused element: a special key (Enter, Tab, Backspace, Delete, Escape, ArrowUp/Down/Left/Right, PageUp/PageDown, Home, End, Space), a single character (a, O, 7, /), or either with modifiers (Shift+Tab, Control+a, Alt+ArrowDown).",
      inputSchema: {
        key: z.string().describe("Key or chord, e.g. Enter, Shift+Tab, Control+a, O"),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ key, includeSnapshot }) => {
      await ready();
      const r = await doppel.pressKey(key);
      if (r.dialog) return textResult(`Pressed ${r.key}; it opened a JavaScript ${r.dialog.type} dialog${r.dialog.message ? ` ${JSON.stringify(r.dialog.message.slice(0, 200))}` : ""}. The page is paused until you answer it with doppel_dialog.`);
      return withSnapshot(doppel, `Pressed ${r.key}${newTabNote(r) || (r.navigated ? "; the page navigated" : "")}`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_dialog",
    {
      description:
        "Accept or dismiss the JavaScript dialog (alert, confirm, prompt, or leave-page) the active tab is showing. While one is open the page is frozen and other tools report it.",
      inputSchema: {
        accept: z.boolean().describe("true = OK / Leave, false = Cancel / Stay."),
        promptText: z.string().optional().describe("Text to enter before accepting a prompt dialog."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ accept, promptText, includeSnapshot }) => {
      await ready();
      const d = await doppel.handleDialog(accept, promptText);
      return withSnapshot(doppel, `${accept ? "Accepted" : "Dismissed"} ${d.type} dialog${d.message ? ` ${JSON.stringify(d.message.slice(0, 200))}` : ""}`, includeSnapshot ?? true);
    }
  );

  // --- Multi-tab ------------------------------------------------------------

  server.registerTool(
    "doppel_list_tabs",
    {
      description: "List the tabs Doppel controls (its tab group), with URLs and which is active.",
      inputSchema: {},
    },
    async () => {
      await ready();
      const tabs = await doppel.listTabs();
      if (!tabs.length) return textResult("No Doppel tabs open. Use doppel_new_tab or doppel_navigate.");
      const text = tabs
        .map((t) => `${t.active ? "*" : " "} [tab ${t.tabId}] ${(t.title ?? "").trim()} ${t.url ?? ""}`.trimEnd())
        .join("\n");
      return textResult(text);
    }
  );

  server.registerTool(
    "doppel_new_tab",
    {
      description:
        "Open a new tab (background, no focus stealing) and make it active. Optionally load a URL. Pass `group` to name the tab group by the task's purpose (e.g. '27in Monitor'); tabs sharing a group cluster together.",
      inputSchema: {
        url: z.string().optional().describe("URL to load. Default about:blank."),
        group: z
          .string()
          .optional()
          .describe("Short purpose label for the tab group, e.g. '27in Monitor', 'Job Apply'. Defaults to 'Doppel'."),
        includeSnapshot: z.boolean().optional().describe("Return a snapshot after opening. Default true."),
      },
    },
    async ({ url, group, includeSnapshot }) => {
      await ready();
      const tabId = await doppel.openTab("about:blank", group);
      let dest = "about:blank";
      if (url) {
        assertSafeUrl(url);
        dest = (await doppel.navigate(url)).url;
      }
      return withSnapshot(doppel, `Opened tab ${tabId}${group ? ` in group "${group}"` : ""} at ${dest}`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_set_group",
    {
      description:
        "Name the current tab's group by the task's PURPOSE (e.g. '27in Monitor', 'Job Apply'), not the site. Call this at the start of a task so the group chip reads as what you're doing instead of 'Doppel'.",
      inputSchema: {
        name: z.string().describe("Short purpose label, e.g. '27in Monitor'."),
      },
    },
    async ({ name }) => {
      await ready();
      const r = await doppel.setGroup(name);
      return textResult(`Group named "${r.group}".`);
    }
  );

  server.registerTool(
    "doppel_select_tab",
    {
      description: "Switch the active tab to another tab Doppel controls (tabId from doppel_list_tabs).",
      inputSchema: {
        tabId: z.number().int().describe("The tab id from doppel_list_tabs"),
        includeSnapshot: z.boolean().optional().describe("Return a snapshot of the newly active tab. Default true."),
      },
    },
    async ({ tabId, includeSnapshot }) => {
      await ready();
      doppel.selectTab(tabId);
      return withSnapshot(doppel, `Active tab is now ${tabId}`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_close_tab",
    {
      description: "Close a tab Doppel controls and drop its session.",
      inputSchema: { tabId: z.number().int().describe("The tab id from doppel_list_tabs") },
    },
    async ({ tabId }) => {
      await ready();
      await doppel.closeTab(tabId);
      return textResult(`Closed tab ${tabId}`);
    }
  );

  server.registerTool(
    "doppel_cleanup_tabs",
    {
      description:
        "Close leftover Doppel automation tabs. By default only the generic 'Doppel' / 'Doppel Test' groups (debris from past sessions), leaving purpose-named task groups alone. Pass all:true to also close every purpose-named Doppel task group. Non-Doppel tabs and groups are never touched.",
      inputSchema: {
        all: z
          .boolean()
          .optional()
          .describe("Also close purpose-named Doppel task groups, not just the generic ones."),
      },
    },
    async ({ all }) => {
      await ready();
      const r = await doppel.cleanupTabs({ all: !!all });
      return textResult(`Closed ${r.closed} Doppel tab(s) (${all ? "all groups" : "generic groups"}).`);
    }
  );

  // --- More actuation + perception ------------------------------------------

  server.registerTool(
    "doppel_hover",
    {
      description: "Hover the mouse over an element by its [ref] (reveals menus/tooltips). Waits until it's actionable.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] from a snapshot"),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ref, includeSnapshot }) => {
      await ready();
      const r = await doppel.hover(ref);
      return withSnapshot(doppel, `Hovered [${r.hovered}] at (${r.x.toFixed(0)}, ${r.y.toFixed(0)})`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_wait_for",
    {
      description: "Wait until specific text appears on the page, or for a fixed time. Use after an action that loads content.",
      inputSchema: {
        text: z.string().optional().describe("Text to wait for (case-insensitive substring)."),
        timeMs: z.number().int().optional().describe("Or wait a fixed number of milliseconds (max 60000)."),
        timeoutMs: z.number().int().optional().describe("Max wait when using 'text' (default 10000)."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ text, timeMs, timeoutMs, includeSnapshot }) => {
      await ready();
      if (text) {
        const found = await doppel.waitForText(text, timeoutMs ?? 10000);
        return withSnapshot(
          doppel,
          found ? `Text "${text}" appeared.` : `Timed out waiting for "${text}".`,
          includeSnapshot ?? true
        );
      }
      if (timeMs != null) {
        await new Promise((r) => setTimeout(r, Math.min(Math.max(timeMs, 0), 60000)));
        return withSnapshot(doppel, `Waited ${timeMs}ms.`, includeSnapshot ?? true);
      }
      throw new Error("provide either 'text' or 'timeMs'");
    }
  );

  server.registerTool(
    "doppel_screenshot",
    {
      description:
        "Screenshot the current page (PNG by default). Returns the image. Prefer doppel_snapshot (text) when possible; use this only when you need to SEE pixels.",
      inputSchema: {
        fullPage: z.boolean().optional().describe("Capture the full scrollable page, not just the viewport."),
        format: z.enum(["png", "jpeg", "webp"]).optional().describe("Image format. Default png."),
        quality: z.number().int().min(0).max(100).optional().describe("Quality 0-100 (jpeg/webp only)."),
      },
    },
    async ({ fullPage, format, quality }) => {
      await ready();
      const r = await doppel.screenshot({ fullPage, format, quality });
      const mimeType = `image/${r.format}`;
      return { content: [{ type: "image" as const, data: r.data, mimeType }] };
    }
  );

  server.registerTool(
    "doppel_batch",
    {
      description:
        "Apply a SEQUENCE of actions (click/type/press_key/hover) in ONE call, in order. PREFER THIS over separate click/type calls whenever you can already see the targets in the current snapshot - e.g. filling a form, ticking several checkboxes, or 'pick an option then click Continue'. Each separate tool call costs a full model round-trip; a batch is one. Refs come from the latest snapshot, so all targets must exist on the SAME page (a batch can't span a navigation). Stops at the first failed op and reports which one. Returns what changed on the page at the end.",
      inputSchema: {
        ops: z
          .array(
            z.object({
              action: z.enum(["click", "type", "press_key", "hover"]),
              ref: z.number().int().optional().describe("Element [ref] (click/type/hover)."),
              text: z.string().optional().describe("Text to type (type)."),
              replace: z.boolean().optional().describe("Overwrite the field's content (type)."),
              key: z.string().optional().describe("Key name (press_key)."),
            })
          )
          .min(1)
          .max(50)
          .describe("Ordered list of actions."),
        includeSnapshot: z.boolean().optional().describe(CHANGES),
      },
    },
    async ({ ops, includeSnapshot }) => {
      await ready();
      const r = await doppel.batch(ops);
      return withSnapshot(doppel, `Batch done (${r.done} ops): ${r.log.join(", ")}`, includeSnapshot ?? true);
    }
  );

  // --- Debugging: network + console (read-only capture) ---------------------

  server.registerTool(
    "doppel_network",
    {
      description:
        "See the page's network activity, captured read-only from the moment the tab attaches. Without `reqid`, returns a compact one-line-per-request list; pass `reqid` for one request's status, timing and response body (`headers:true` adds headers). Successful static assets (images/fonts/scripts/css) are hidden unless `includeStatic`. Filter with `grep` (URL), `status`, `method`, `resourceType`, `failedOnly`, `xhrOnly` (just API calls), or `sinceLastAction` (only what the last click/type/navigate triggered).",
      inputSchema: {
        reqid: z.number().int().optional().describe("Drill into one request by its [id] from the list (full detail + body)."),
        grep: z.string().optional().describe("Keep requests whose URL matches this substring or regex (case-insensitive)."),
        status: z.string().optional().describe('Status filter: "404", "5xx", ">=400".'),
        method: z.string().optional().describe("HTTP method, e.g. GET, POST."),
        resourceType: z.string().optional().describe("doc | css | img | script | font | xhr | fetch | ws | media | other."),
        failedOnly: z.boolean().optional().describe("Only failed requests (transport error or status >= 400)."),
        xhrOnly: z.boolean().optional().describe("Only XHR/fetch requests (the API-call case)."),
        includeStatic: z.boolean().optional().describe("Include successful images/fonts/scripts/css (hidden by default)."),
        sinceLastAction: z.boolean().optional().describe("Only requests triggered since the last click/type/navigate."),
        body: z.enum(["none", "response", "request", "both"]).optional().describe("With reqid: which body to include. Default 'response'."),
        maxBytes: z.number().int().optional().describe("With reqid: truncate inlined bodies to N bytes (default 10000)."),
        saveToFile: z.string().optional().describe("With reqid: write the FULL response body to a file (filename only) in the Doppel captures dir (~/.doppel/captures or $DOPPEL_CAPTURE_DIR), instead of inlining it."),
        headers: z.boolean().optional().describe("With reqid: include request and response headers (cookie and authorization values are always hidden). Default false."),
        urls: z.boolean().optional().describe("In the list: print only each request's id and full, unshortened URL."),
        limit: z.number().int().optional().describe("Max requests in the list. Default 50."),
        offset: z.number().int().optional().describe("Skip the first N matching requests (paginate)."),
      },
    },
    async ({ reqid, grep, status, method, resourceType, failedOnly, xhrOnly, includeStatic, sinceLastAction, body, maxBytes, saveToFile, headers, urls, limit, offset }) => {
      await ready();
      if (reqid != null) {
        if (!saveToFile) return textResult(await doppel.networkDetail(reqid, { body, headers, maxBytes }));
        const full = await doppel.networkBody(reqid);
        const text = await doppel.networkDetail(reqid, { body: "none", headers });
        if (!full) return textResult(`${text}\n(no response body available to save)`);
        const p = resolveCapturePath(saveToFile);
        const buf = full.base64 ? Buffer.from(full.text, "base64") : Buffer.from(full.text, "utf8");
        writeFileSync(p, buf);
        return textResult(`${text}\n(full response body written to ${p}, ${buf.length} bytes)`);
      }
      return textResult(
        await doppel.networkList({ grep, status, method, resourceType, failedOnly, xhrOnly, includeStatic, sinceLastAction, urls, limit, offset })
      );
    }
  );

  server.registerTool(
    "doppel_console",
    {
      description:
        "See the page's console output + JS errors, captured read-only. By default shows browser-level problems (errors, warnings, failed network/CSP/deprecation), which is fully stealthy. Page console.log/info is NOT captured unless you set `pageConsole:true`, which enables the CDP Runtime domain (detectable by a hostile page while on, so off by default; captures from that point forward). Uncaught JS exceptions are merged in as errors; consecutive duplicates collapse with [xN].",
      inputSchema: {
        level: z.enum(["error", "warn", "info", "log", "debug"]).optional().describe("Minimum severity to show. Default 'warn' (warnings + errors + failures)."),
        grep: z.string().optional().describe("Keep messages whose text matches this substring or regex."),
        pageConsole: z.boolean().optional().describe("Capture page console.log/info too (enables Runtime; detectable while on). Set false to turn it back off."),
        includeStack: z.boolean().optional().describe("Include stack traces (capped ~50 frames)."),
        limit: z.number().int().optional().describe("Max messages. Default 50."),
        offset: z.number().int().optional().describe("Skip the first N matching messages (paginate)."),
      },
    },
    async ({ level, grep, pageConsole, includeStack, limit, offset }) => {
      await ready();
      return textResult(await doppel.consoleList({ level, grep, pageConsole, includeStack, limit, offset }));
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; log to stderr. The token is used
  // internally (the extension pairs by origin, no paste); note it only on first run.
  if (generated) {
    console.error(`[doppel] first run: created a local auth token at ${tokenPath()} (used internally; no setup needed).`);
  }
  console.error(`[doppel] MCP server up. Bridge on ws://127.0.0.1:${PORT}. Waiting for extension on demand.`);
}

main().catch((e) => {
  console.error("[doppel] fatal:", e);
  process.exit(1);
});
