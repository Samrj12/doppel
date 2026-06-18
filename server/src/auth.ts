// Auth token management for the bridge. The token is the secret that proves a
// WebSocket client is *our* extension and not some other local process. The
// extension god-mode (chrome.debugger) is too powerful to leave unauthenticated.
//
// Resolution order: DOPPEL_TOKEN env var -> persisted ~/.doppel/token -> generate.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = join(homedir(), ".doppel");
const TOKEN_FILE = join(DIR, "token");

export function tokenPath(): string {
  return TOKEN_FILE;
}

export function getToken(): string {
  const env = process.env.DOPPEL_TOKEN?.trim();
  if (env) return env;

  try {
    if (existsSync(TOKEN_FILE)) {
      const t = readFileSync(TOKEN_FILE, "utf8").trim();
      if (t) return t;
    }
  } catch {
    // unreadable - fall through and regenerate
  }

  const token = randomBytes(32).toString("hex");
  mkdirSync(DIR, { recursive: true });
  writeFileSync(TOKEN_FILE, token, { encoding: "utf8", mode: 0o600 });
  return token;
}

/** Constant-time string comparison, so the token check can't be timed. */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
