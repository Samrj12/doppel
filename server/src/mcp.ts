// Wraith MCP server. Exposes the automation primitives as MCP tools over stdio,
// so Claude Code / Cursor / etc. can drive your real browser. Starts the bridge
// and waits for the extension to connect on demand.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Bridge } from "./bridge";
import { Wraith } from "./tools";

const PORT = Number(process.env.WRAITH_PORT ?? 9333);

async function main() {
  const bridge = new Bridge(PORT);
  const wraith = new Wraith(bridge);
  const server = new McpServer({ name: "wraith", version: "0.1.0" });

  server.registerTool(
    "wraith_status",
    {
      description:
        "Check whether the Wraith browser extension is connected. Call this first if other tools error out.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: bridge.connected
            ? "Extension connected and ready."
            : `Extension NOT connected. Bridge is listening on ws://127.0.0.1:${PORT}. Load the Wraith extension in Chrome/Edge.`,
        },
      ],
    })
  );

  server.registerTool(
    "wraith_navigate",
    {
      description: "Navigate the active browser tab to a URL and wait for it to load. Returns the final URL.",
      inputSchema: { url: z.string().describe("Absolute URL, e.g. https://example.com") },
    },
    async ({ url }) => {
      await bridge.waitForExtension(30000);
      const r = await wraith.navigate(url);
      return { content: [{ type: "text" as const, text: `Navigated to ${r.url}` }] };
    }
  );

  server.registerTool(
    "wraith_snapshot",
    {
      description:
        "Capture a structured accessibility snapshot of the current page. Returns a list of actionable elements, each tagged with a [ref] number to use with wraith_click. Fast: no screenshot.",
      inputSchema: {},
    },
    async () => {
      await bridge.waitForExtension(30000);
      const text = await wraith.snapshot();
      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.registerTool(
    "wraith_click",
    {
      description: "Click an element by its [ref] number from the most recent wraith_snapshot. Uses trusted native input.",
      inputSchema: { ref: z.number().int().describe("The [ref] number shown by wraith_snapshot") },
    },
    async ({ ref }) => {
      await bridge.waitForExtension(30000);
      const r = await wraith.click(ref);
      return { content: [{ type: "text" as const, text: `Clicked [${r.clicked}] at (${r.x.toFixed(0)}, ${r.y.toFixed(0)})` }] };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; log to stderr.
  console.error(`[wraith] MCP server up. Bridge on ws://127.0.0.1:${PORT}. Waiting for extension on demand.`);
}

main().catch((e) => {
  console.error("[wraith] fatal:", e);
  process.exit(1);
});
