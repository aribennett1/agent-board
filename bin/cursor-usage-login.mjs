#!/usr/bin/env node
// cursor-usage-login: one-time Cursor browser sign-in (PKCE), approach from grok-bot-usage gbu.mjs (MIT).
// Prints ONLY the sign-in URL and status lines. Never prints tokens or the PKCE verifier (memory only).
// Usually started via bin/cursor-usage-login.sh (tmux session `cursor-login`).
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createPkce, pollForLogin, saveCredentials, credPath } from "../src/cursor-auth.ts";

const URL_FILE = process.env.CURSOR_LOGIN_URL_FILE || "/workspace/agent-board-data/cursor-login-url.txt";
const TIMEOUT_MS = Number(process.env.CURSOR_LOGIN_TIMEOUT_MS) || 30 * 60 * 1000;

function writeUrlFile(url) {
  try {
    mkdirSync(dirname(URL_FILE), { recursive: true });
    const tmp = `${URL_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, url + "\n", { mode: 0o644 });
    renameSync(tmp, URL_FILE);
  } catch (e) {
    console.error(`Could not write URL file (${e?.code ?? "error"}); use the URL printed above.`);
  }
}

const pkce = createPkce();
console.log("Open this URL in a browser to sign in to Cursor:");
console.log(pkce.url);
writeUrlFile(pkce.url);
console.log(`Waiting for sign-in (up to ${Math.round(TIMEOUT_MS / 60000)} minutes)...`);

let lastStatus = Date.now();
try {
  const res = await pollForLogin(pkce, {
    timeoutMs: TIMEOUT_MS,
    onPending: () => {
      if (Date.now() - lastStatus >= 60_000) {
        lastStatus = Date.now();
        console.log("Still waiting for sign-in...");
      }
    },
  });
  const creds = saveCredentials(res);
  console.log(`Signed in. Credential saved (expires ${creds.expiresAt ?? "unknown"}).`);
  if (creds.email) console.log(`Account: ${creds.email}`);
  console.log(`Credential file: ${credPath()}`);
  process.exit(0);
} catch (e) {
  if (e instanceof Error && e.message === "Login timed out") {
    console.error(`Sign-in timed out after ${Math.round(TIMEOUT_MS / 60000)} minutes. Re-run bin/cursor-usage-login.sh for a fresh URL.`);
  } else {
    console.error(`Sign-in failed: ${e instanceof Error ? e.name : "error"}. Re-run bin/cursor-usage-login.sh.`);
  }
  process.exit(1);
}
