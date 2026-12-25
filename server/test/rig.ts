// Isolated test rig: a throwaway Chrome profile with the real extension loaded, on its
// own bridge port, plus a local fixture server. Never touches the user's browser,
// profile, daemon or tabs.
//
//   CHROME_PATH   browser binary (default: installed Chrome)
//   HEADFUL=1     show the window (default: new headless)
//   RIG_SCALE     display scaling, e.g. 1.25 as on many Windows laptops (default: 1)

import { spawn, ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";

export const PORT = Number(process.env.TEST_BRIDGE_PORT ?? 9444);
process.env.DOPPEL_PORT = String(PORT);
process.env.DOPPEL_TOKEN = "doppel-test-rig";
process.env.DOPPEL_SHADOW_DIR ??= join(tmpdir(), "doppel-no-shadow"); // keep test pages out of the user's own log

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CHROME = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
];

// CDP over the debugging pipe: used only to install the unpacked extensions.
class Pipe {
  private id = 0;
  private buf = "";
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  constructor(private out: Writable, inp: Readable) {
    inp.on("data", (d: Buffer) => {
      this.buf += d.toString();
      let i: number;
      while ((i = this.buf.indexOf("\0")) >= 0) {
        const m = JSON.parse(this.buf.slice(0, i));
        this.buf = this.buf.slice(i + 1);
        const p = this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      }
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.out.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

export interface Rig {
  dir: string; // scratch folder, deleted on close
  evaluate(url: string, js: string): Promise<unknown>; // in the page at this url, through the test pipe
  restartExtension(): Promise<void>;
  close(): Promise<void>;
}

export async function launch(extraExtensions: string[] = []): Promise<Rig> {
  const bin = process.env.CHROME_PATH ?? DEFAULT_CHROME.find((p) => existsSync(p));
  if (!bin) throw new Error("no Chrome found; set CHROME_PATH");
  const dir = mkdtempSync(join(tmpdir(), "doppel-rig-"));
  const ext = join(dir, "ext");
  cpSync(join(HERE, "../../extension"), ext, { recursive: true });
  const bg = join(ext, "background.js");
  writeFileSync(bg, readFileSync(process.env.RIG_BG ?? bg, "utf8").replace("ws://127.0.0.1:9333", `ws://127.0.0.1:${PORT}`));
  const child: ChildProcess = spawn(
    bin,
    [
      ...(process.env.HEADFUL ? [] : ["--headless=new"]),
      `--user-data-dir=${join(dir, "profile")}`,
      "--remote-debugging-pipe",
      "--enable-unsafe-extension-debugging",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--site-per-process",
      "--host-resolver-rules=MAP *.test 127.0.0.1",
      "--window-size=1280,900",
      ...(process.env.RIG_SCALE ? [`--force-device-scale-factor=${process.env.RIG_SCALE}`] : []),
      ...(process.env.HEADFUL ? ["--window-position=-3000,0"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
  );
  const daemon = spawn(process.execPath, [...process.execArgv, join(HERE, "../src/daemon.ts")], { stdio: "ignore", env: process.env });
  const pipe = new Pipe(child.stdio[3] as Writable, child.stdio[4] as Readable);
  const load = (path: string) => pipe.send("Extensions.loadUnpacked", { path });
  for (const p of [ext, ...extraExtensions]) await load(p);
  return {
    dir,
    async evaluate(url, js) {
      const { targetInfos } = await pipe.send("Target.getTargets");
      const { sessionId } = await pipe.send("Target.attachToTarget", { targetId: targetInfos.find((x: { url: string }) => x.url === url).targetId, flatten: true });
      const r = await pipe.send("Runtime.evaluate", { expression: js, returnByValue: true }, sessionId);
      await pipe.send("Target.detachFromTarget", { sessionId });
      return r.result.value;
    },
    restartExtension: () => load(ext), // loading it again replaces the running one
    async close() {
      daemon.kill();
      const gone = new Promise((r) => child.once("exit", r));
      await pipe.send("Browser.close").catch(() => undefined);
      await gone;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* a lingering handle on Windows; the OS temp cleanup gets it */
      }
    },
  };
}

export type Route = string | ((req: IncomingMessage, res: ServerResponse) => void);

export async function serve(routes: Record<string, Route>): Promise<{ port: number; server: Server; log: string[] }> {
  const log: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    log.push(req.url ?? "/");
    const r = routes[path];
    if (r == null) {
      res.writeHead(404).end("not found");
    } else if (typeof r === "function") {
      r(req, res);
    } else {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(r);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as { port: number }).port, server, log };
}
