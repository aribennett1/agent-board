#!/usr/bin/env node
// Session capability check (docs/session-routing.md). Read-only by default: opens telemetry.db and board.db read-only and reports how many
// webhook deliveries were followed within 20 s by a NEW short conversation (first step about 24k-31k prompt tokens, at most 8 steps): the
// evidence that a webhook starts a fresh routine run instead of continuing a long chat. The matching is src/session-capability.ts
// freshRunReport (pure, tested on fixture rows).
//
//   node bin/session-capability-check.mjs [--since ISO] [--json]
//   node --env-file-if-exists=.env bin/session-capability-check.mjs --probe
//
// --probe POSTs one clearly labelled no-op JSON to AB_WEBHOOK_URL_SESSIONTEST (Authorization: AB_WEBHOOK_SECRET_SESSIONTEST) only when that
// URL is set, else says it is skipped. It never falls back to any bot's webhook and never prints the URL or the key.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { DEFAULT_CAPABILITY_OPTS, freshRunReport, mergeDeliveries, probePayload } from "../src/session-capability.ts";
import { defaultAgentNames } from "../src/usage-collector.ts";

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const json = args.includes("--json");

async function probe() {
  const url = process.env.AB_WEBHOOK_URL_SESSIONTEST?.trim();
  if (!url) { console.log("probe: skipped (AB_WEBHOOK_URL_SESSIONTEST is not set; no other webhook is ever used)"); return 0; }
  const auth = process.env.AB_WEBHOOK_SECRET_SESSIONTEST?.trim();
  const at = new Date().toISOString();
  const headers = { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) };
  try {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(probePayload(at)), signal: AbortSignal.timeout(15_000) });
    console.log(`probe: sent at ${at}, HTTP ${r.status}. Re-run without --probe in a few minutes (after the usage collector runs) and look for a fresh run right after ${at}.`);
    return r.ok ? 0 : 1;
  } catch (e) {
    console.log(`probe: failed (${e?.name ?? "error"}); nothing was sent elsewhere`);
    return 1;
  }
}

function readOnly(path) {
  if (!existsSync(path)) return null;
  try { return new DatabaseSync(path, { readOnly: true }); } catch { return null; }
}

function report() {
  const since = flag("--since") ?? new Date(Date.now() - 14 * 86_400_000).toISOString();
  const tdb = readOnly(process.env.TELEMETRY_DB?.trim() || "/workspace/agent-board-data/telemetry.db");
  const bdb = readOnly(process.env.AGENT_BOARD_DB?.trim() || "/workspace/agent-board-data/board.db");
  const outbox = [], tel = [];
  let steps = [];
  const notes = [];
  try {
    if (bdb) outbox.push(...bdb.prepare("SELECT acked_at AS at, bot, kind FROM wake_outbox WHERE acked_at IS NOT NULL AND acked_at >= ? ORDER BY acked_at").all(since)
      .map((r) => ({ at: r.at, bot: r.bot, event: null, source: "wake_outbox" })));
    else notes.push("board.db not readable: wake_outbox skipped");
  } catch (e) { notes.push("wake_outbox unreadable: " + String(e?.message ?? e).split("\n")[0]); }
  try {
    if (tdb) {
      tel.push(...tdb.prepare("SELECT occurred_at AS at, bot, json_extract(meta, '$.event') AS event FROM events WHERE source = 'webhook' AND outcome = 'delivered' AND occurred_at >= ? ORDER BY occurred_at").all(since)
        .map((r) => ({ at: r.at, bot: r.bot, event: r.event, source: "telemetry" })));
      steps = tdb.prepare("SELECT conversation_id, occurred_at, input_tokens, cache_read_tokens, cache_write_tokens FROM provider_usage_events WHERE conversation_id IS NOT NULL AND occurred_at >= ?").all(since);
    } else notes.push("telemetry.db not readable: no steps, no telemetry deliveries");
  } catch (e) { notes.push("telemetry unreadable: " + String(e?.message ?? e).split("\n")[0]); }
  const mainIds = new Set(defaultAgentNames().keys());
  const r = freshRunReport(mergeDeliveries(outbox, tel), steps, { ...DEFAULT_CAPABILITY_OPTS, mainIds });
  const out = { since, ...r, sources: { wake_outbox: outbox.length, telemetry: tel.length, steps: steps.length, main_agent_ids_excluded: mainIds.size }, notes };
  if (json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`session capability check since ${since}`);
    console.log(`  deliveries: ${r.deliveries} (wake_outbox ${outbox.length}, telemetry ${tel.length}, merged)`);
    console.log(`  followed within ${r.opts.window_ms / 1000}s by a new short conversation (first step ${r.opts.min_tokens}-${r.opts.max_tokens} tokens, <= ${r.opts.max_steps} steps): ${r.followed_by_fresh_run}${r.ratio == null ? "" : ` (${(r.ratio * 100).toFixed(1)}%)`}`);
    for (const [bot, b] of Object.entries(r.by_bot).sort()) console.log(`    ${bot}: ${b.followed} of ${b.deliveries}`);
    console.log(`  short conversations: ${r.short_conversations} (${r.short_conversations_unmatched} not after any delivery)`);
    for (const n of notes) console.log("  note: " + n);
  }
  tdb?.close(); bdb?.close();
  return 0;
}

process.exitCode = args.includes("--probe") ? await probe() : report();
