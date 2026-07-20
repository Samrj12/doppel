// Bundle the runnable files for `npx`. Two entrypoints:
//   - mcp.js: the MCP server (the bin).
//   - daemon.js: the long-lived bridge daemon, spawned on demand by mcp.js so
//     several instances can share one browser. It must ship in dist/ for the
//     spawn to find it.
// Local modules (bridge/session/tools/auth) are bundled inline; the 3 runtime
// deps (@modelcontextprotocol/sdk, ws, zod) stay external and are installed by
// npm. The shebang makes the files directly executable.

import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  packages: "external",
  minify: true,
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
};

await build({ ...common, entryPoints: ["src/mcp.ts"], outfile: "dist/mcp.js" });
await build({ ...common, entryPoints: ["src/daemon.ts"], outfile: "dist/daemon.js" });

console.log("built dist/mcp.js + dist/daemon.js");
