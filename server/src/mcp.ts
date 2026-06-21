// Doppel MCP server. Exposes the automation primitives as MCP tools over stdio,
// so Claude Code / Cursor / etc. can drive your real browser. Starts the bridge
// and waits for the extension to connect on demand.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Bridge } from "./bridge";
import { Doppel } from "./tools";
import { getToken, tokenPath } from "./auth";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);

// D4: after an action, give the agent the fresh page state in the SAME tool call
// (default on), so it doesn't need a separate snapshot round-trip. A short settle
// lets the post-action DOM update before we read it.
const SETTLE_MS = 200;
type ToolText = { content: Array<{ type: "text"; text: string }> };

function textResult(text: string): ToolText {
  return { content: [{ type: "text", text }] };
}

async function withSnapshot(doppel: Doppel, text: string, includeSnapshot: boolean): Promise<ToolText> {
  if (!includeSnapshot) return textResult(text);
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  let snap: string;
  try {
    snap = await doppel.snapshot();
  } catch (e) {
    snap = `(snapshot unavailable: ${(e as Error).message})`;
  }
  return textResult(`${text}\n\n--- page snapshot ---\n${snap}`);
}

// Security: only allow navigating to web/about URLs. Blocks file://, chrome://,
// devtools://, etc. that could read local files or hit privileged surfaces.
function assertSafeUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`invalid URL: ${JSON.stringify(url)}`);
  }
  if (!["http:", "https:", "about:"].includes(u.protocol)) {
    throw new Error(`blocked URL scheme '${u.protocol}' - only http, https, about are allowed`);
  }
}

async function main() {
  const token = getToken();
  const bridge = new Bridge(PORT, token);
  const doppel = new Doppel(bridge);
  const server = new McpServer({ name: "doppel", version: "0.2.0" });

  // Warn if the connected extension's version drifts from this server's (the two
  // share a wire protocol). Keep EXTENSION_VERSION in lockstep with the manifest.
  const EXTENSION_VERSION = "0.2.0";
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
          ? "Extension connected and ready."
          : `Extension NOT connected. Bridge is listening on ws://127.0.0.1:${PORT}. Load the Doppel extension in Chrome/Edge and paste the auth token.`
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
      let r: { url: string };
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
      return withSnapshot(doppel, `Now at ${r.url}`, includeSnapshot ?? true);
    }
  );

  // --- Perception -----------------------------------------------------------

  server.registerTool(
    "doppel_snapshot",
    {
      description:
        "Capture a structured accessibility snapshot of the current page. Elements are tagged with a [ref] for doppel_click/doppel_type; refs stay stable across grep/offset within a snapshot. Fast: no screenshot. On dense pages (search results, shopping) use interactive:true and/or grep to cut noise, and offset to page through results.",
      inputSchema: {
        interactive: z
          .boolean()
          .optional()
          .describe("Only actionable elements (links/buttons/inputs); skips headings/static text/lists. Best for dense pages."),
        grep: z
          .string()
          .optional()
          .describe("Keep only elements whose role/name/value matches this text or regex (case-insensitive), e.g. 'Dell' or 'button'."),
        offset: z.number().int().optional().describe("Skip the first N matching elements (paginate a long page)."),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Max elements to return. Default 500; 300-1000 is a good range. Prefer interactive/grep over a huge limit."),
      },
    },
    async ({ interactive, grep, offset, limit }) => {
      await ready();
      return textResult(await doppel.snapshot({ interactive, grep, offset, limit }));
    }
  );

  // --- Actuation (auto-return a fresh snapshot by default) ------------------

  server.registerTool(
    "doppel_click",
    {
      description: "Click an element by its [ref] from the latest snapshot. Waits until it's actionable, then uses trusted native input.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] number from a snapshot"),
        includeSnapshot: z.boolean().optional().describe("Return a fresh snapshot after clicking. Default true."),
      },
    },
    async ({ ref, includeSnapshot }) => {
      await ready();
      const r = await doppel.click(ref);
      return withSnapshot(doppel, `Clicked [${r.clicked}] at (${r.x.toFixed(0)}, ${r.y.toFixed(0)})`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_type",
    {
      description:
        "Type text into an element by its [ref]. Waits until actionable, focuses it, and inserts trusted text (works with React/controlled inputs).",
      inputSchema: {
        ref: z.number().int().describe("The [ref] of the input/textarea from a snapshot"),
        text: z.string().describe("The text to type"),
        includeSnapshot: z.boolean().optional().describe("Return a fresh snapshot after typing. Default true."),
      },
    },
    async ({ ref, text, includeSnapshot }) => {
      await ready();
      const r = await doppel.type(ref, text);
      return withSnapshot(doppel, `Typed ${r.typed} chars into [${ref}]`, includeSnapshot ?? true);
    }
  );

  server.registerTool(
    "doppel_press_key",
    {
      description: "Press a special key (Enter, Tab, Backspace, Delete, Escape, Arrow keys) via trusted native input.",
      inputSchema: {
        key: z.string().describe("Key name, e.g. Enter, Tab, ArrowDown"),
        includeSnapshot: z.boolean().optional().describe("Return a fresh snapshot after the keypress. Default true."),
      },
    },
    async ({ key, includeSnapshot }) => {
      await ready();
      const r = await doppel.pressKey(key);
      return withSnapshot(doppel, `Pressed ${r.key}`, includeSnapshot ?? true);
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

  // --- More actuation + perception ------------------------------------------

  server.registerTool(
    "doppel_hover",
    {
      description: "Hover the mouse over an element by its [ref] (reveals menus/tooltips). Waits until it's actionable.",
      inputSchema: {
        ref: z.number().int().describe("The [ref] from a snapshot"),
        includeSnapshot: z.boolean().optional().describe("Return a fresh snapshot after hovering. Default true."),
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
        includeSnapshot: z.boolean().optional().describe("Return a snapshot after waiting. Default true."),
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
      const mimeType = r.format === "jpeg" ? "image/jpeg" : r.format === "webp" ? "image/webp" : "image/png";
      return { content: [{ type: "image" as const, data: r.data, mimeType }] };
    }
  );

  server.registerTool(
    "doppel_batch",
    {
      description:
        "Apply a SEQUENCE of actions (click/type/press_key/hover) in ONE call, in order - much faster than separate calls. Refs come from the latest snapshot. Stops at the first failed op. Returns one snapshot at the end.",
      inputSchema: {
        ops: z
          .array(
            z.object({
              action: z.enum(["click", "type", "press_key", "hover"]),
              ref: z.number().int().optional().describe("Element [ref] (click/type/hover)."),
              text: z.string().optional().describe("Text to type (type)."),
              key: z.string().optional().describe("Key name (press_key)."),
            })
          )
          .min(1)
          .max(50)
          .describe("Ordered list of actions."),
        includeSnapshot: z.boolean().optional().describe("Return a snapshot after the batch. Default true."),
      },
    },
    async ({ ops, includeSnapshot }) => {
      await ready();
      const r = await doppel.batch(ops);
      return withSnapshot(doppel, `Batch done (${r.done} ops): ${r.log.join(", ")}`, includeSnapshot ?? true);
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; log to stderr.
  console.error(`[doppel] auth token: ${token}`);
  console.error(`[doppel] token stored at ${tokenPath()} - paste it into the Doppel extension options.`);
  console.error(`[doppel] MCP server up. Bridge on ws://127.0.0.1:${PORT}. Waiting for extension on demand.`);
}

main().catch((e) => {
  console.error("[doppel] fatal:", e);
  process.exit(1);
});
