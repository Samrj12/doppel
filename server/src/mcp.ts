// Doppel MCP server. Exposes the automation primitives as MCP tools over stdio,
// so Claude Code / Cursor / etc. can drive your real browser. Starts the bridge
// and waits for the extension to connect on demand.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Bridge } from "./bridge";
import { Doppel } from "./tools";

const PORT = Number(process.env.DOPPEL_PORT ?? 9333);

async function main() {
  const bridge = new Bridge(PORT);
  const doppel = new Doppel(bridge);
  const server = new McpServer({ name: "doppel", version: "0.1.0" });

  server.registerTool(
    "doppel_status",
    {
      description:
        "Check whether the Doppel browser extension is connected. Call this first if other tools error out.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: bridge.connected
            ? "Extension connected and ready."
            : `Extension NOT connected. Bridge is listening on ws://127.0.0.1:${PORT}. Load the Doppel extension in Chrome/Edge.`,
        },
      ],
    })
  );

  server.registerTool(
    "doppel_navigate",
    {
      description: "Navigate the active browser tab to a URL and wait for it to load. Returns the final URL.",
      inputSchema: { url: z.string().describe("Absolute URL, e.g. https://example.com") },
    },
    async ({ url }) => {
      await bridge.waitForExtension(30000);
      const r = await doppel.navigate(url);
      return { content: [{ type: "text" as const, text: `Navigated to ${r.url}` }] };
    }
  );

  server.registerTool(
    "doppel_snapshot",
    {
      description:
        "Capture a structured accessibility snapshot of the current page. Returns a list of actionable elements, each tagged with a [ref] number to use with doppel_click. Fast: no screenshot.",
      inputSchema: {},
    },
    async () => {
      await bridge.waitForExtension(30000);
      const text = await doppel.snapshot();
      return { content: [{ type: "text" as const, text }] };
    }
  );

  server.registerTool(
    "doppel_click",
    {
      description: "Click an element by its [ref] number from the most recent doppel_snapshot. Uses trusted native input.",
      inputSchema: { ref: z.number().int().describe("The [ref] number shown by doppel_snapshot") },
    },
    async ({ ref }) => {
      await bridge.waitForExtension(30000);
      const r = await doppel.click(ref);
      return { content: [{ type: "text" as const, text: `Clicked [${r.clicked}] at (${r.x.toFixed(0)}, ${r.y.toFixed(0)})` }] };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is reserved for the MCP protocol; log to stderr.
  console.error(`[doppel] MCP server up. Bridge on ws://127.0.0.1:${PORT}. Waiting for extension on demand.`);
}

main().catch((e) => {
  console.error("[doppel] fatal:", e);
  process.exit(1);
});
