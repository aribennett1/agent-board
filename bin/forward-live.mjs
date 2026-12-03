// Bots run `cd /workspace/agent-board && node --env-file=.env bin/ab.mjs ...`, but production runs from /workspace/agent-board-live.
// That tree fell 22 commits behind and refused an Engineer slack-draft with a ticket_link rule already fixed on main
// (Dec 3 2026 10:47 AM ET). So ab started from that tree runs the live bin instead; worktrees and the live tree run their own code.
// Imported first by bin/ab.mjs so it runs before any other module. AB_NO_FORWARD=1 opts out.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const here = real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const from = real(process.env.AB_FORWARD_FROM ?? "/workspace/agent-board");
const live = real(process.env.AB_LIVE_DIR ?? "/workspace/agent-board-live");
const liveBin = live && path.join(live, "bin", "ab.mjs");

if (!process.env.AB_NO_FORWARD && here && here === from && live && live !== here && fs.existsSync(liveBin)) {
  const r = spawnSync(process.execPath, [liveBin, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, AB_NO_FORWARD: "1" } });
  process.exit(r.status ?? 1);
}
