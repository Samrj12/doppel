// Bundle the MCP server entrypoint into a single runnable file for `npx`.
// Local modules (bridge/session/tools/auth) are bundled inline; the 3 runtime
// deps (@modelcontextprotocol/sdk, ws, zod) stay external and are installed by
// npm. The shebang makes the bin directly executable.

import { build } from "esbuild";

await build({
  entryPoints: ["src/mcp.ts"],
  outfile: "dist/mcp.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  packages: "external",
  minify: true,
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
});

console.log("built dist/mcp.js");
