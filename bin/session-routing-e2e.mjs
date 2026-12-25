#!/usr/bin/env node
// Controlled end-to-end test of task-scoped session routing (docs/session-routing.md, "Controlled end-to-end test"). Re-runnable, isolated:
//
//   node bin/session-routing-e2e.mjs [--json] [--data-dir <empty dir>] [--baseline <telemetry.db>] [--since ISO]
//
// - Its own data dir (a new temp dir, or an EMPTY --data-dir outside /workspace/agent-board-data): board.db, telemetry.db, .env, paused/.
//   It refuses the live data dir, a non-empty dir, and any path that resolves to the live board or telemetry DB.
// - Every AB_WEBHOOK_* / AGENT_BOARD_WEBHOOK_* variable is removed from this process before anything loads; the only hook is a fake
//   Planner webhook on 127.0.0.1 (a local HTTP server started here), written to the temp .env. Every POST goes through a fetch that throws for
//   any other host or port, and NODE_ENV=test makes the board's own wake fetch a no-op for non-loopback URLs as a second guard.
// - One harmless card "TEST session-routing (safe to ignore)" raised by Planner, AB_SESSION_ROUTING=fresh set only in this process.
// - The real board code paths: the board's answer forward (POST /__ab/webhook on createApp) for decision.answered, deliverToBot for
//   ask.rewake / bot.rewake, `bin/ab.mjs handoff` as a child process with a fake CURSOR_CONVERSATION_ID, routeCallback for the late callback.
//
// Prints one row per check (pass/fail, route, packet bytes and estimated tokens, webhook body bytes). Exit 0 only when every check passes;
// exit 2 when it refuses to run.
//
// --baseline <telemetry.db>: opened read-only, never written. Prints Planner's latest main-conversation context (newest step, its agent UUID)
// and min / median / max of the first-step prompt tokens of the fresh runs that followed Planner deliveries (src/session-capability.ts), so
// packet + fresh run can be compared with the main chat.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const LIVE_DIR = "/workspace/agent-board-data";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const asJson = args.includes("--json");

const refuse = (why) => { console.error("session-routing-e2e: refused: " + why); process.exit(2); };
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const insideLive = (p) => { const r = real(p), l = real(LIVE_DIR); return r === l || r.startsWith(l + sep) || resolve(p) === LIVE_DIR || resolve(p).startsWith(LIVE_DIR + sep); };

// ---- the isolated data dir -------------------------------------------------------------------------------------------------------------
let dataDir, ownDir = false;
const given = flag("--data-dir");
if (args.includes("--data-dir") && !given) refuse("--data-dir needs a path");
if (given) {
  if (insideLive(given)) refuse(`${given} is the live data dir (${LIVE_DIR}) or inside it`);
  if (existsSync(given) && readdirSync(given).length) refuse(`${given} is not empty; give an empty dir or leave --data-dir out for a temp dir`);
  mkdirSync(given, { recursive: true });
  dataDir = real(given);
} else { dataDir = mkdtempSync(join(tmpdir(), "ab-session-e2e-")); ownDir = true; }
const BOARD_DB = join(dataDir, "board.db"), TEL_DB = join(dataDir, "telemetry.db"), ENV_FILE = join(dataDir, ".env");
for (const p of [BOARD_DB, TEL_DB]) if (insideLive(p)) refuse(p + " resolves into the live data dir");

// No real webhook URL or key can be read: drop them from this process (routing reads process.env under the .env file's values).
for (const k of Object.keys(process.env)) if (/^(AB_WEBHOOK_|AGENT_BOARD_WEBHOOK)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  NODE_ENV: "test", AGENT_BOARD_DB: BOARD_DB, TELEMETRY_DB: TEL_DB, AB_TEST_DATA_DIR: dataDir, AB_URL: "http://127.0.0.1:1", AB_PAUSED_DIR: join(dataDir, "paused"),
  AB_GITHUB_WRITES_FILE: join(dataDir, "github-writes.env"), AB_GH_NONCE_DIR: join(dataDir, "gh-post-nonce"), AB_WORK_JOBS_DIR: join(dataDir, "work-jobs"),
  AB_FLOW_HEARTBEAT_FILE: join(dataDir, "flow-heartbeat.json"), CLAUDE_RUNS_DIR: "/nonexistent/claude-runs", ROWS_BACKEND_DIR: "/nonexistent/rows-backend",
  PHP_CHECK_DB: "/nonexistent/php-check.db", AB_SESSION_ROUTING: "fresh", AB_SESSION_ROUTING_BOTS: "Planner", AB_SESSION_RUN_TTL_MIN: "60",
});
for (const k of ["AB_SESSION_SHADOW", "AB_TELEMETRY_DISABLE", "CURSOR_CONVERSATION_ID", "CURSOR_REQUEST_ID"]) delete process.env[k];

// ---- the fake Planner webhook on 127.0.0.1 -----------------------------------------------------------------------------------------------
const received = [];
const server = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => { received.push({ path: req.url, auth: req.headers.authorization ?? null, body: b }); res.writeHead(200, { "Content-Type": "application/json" }); res.end("{\"ok\":true}"); });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;
const HOOK = `http://127.0.0.1:${PORT}/planner`;
writeFileSync(ENV_FILE, `AB_WEBHOOK_URL_PLANNER=${HOOK}\nAB_WEBHOOK_SECRET_PLANNER=Bearer fake-planner-key-not-real\n`);
const localFetch = async (url, init) => {
  const u = new URL(url);
  if (u.hostname !== "127.0.0.1" || u.port !== String(PORT)) throw new Error("session-routing-e2e: refused a POST to a non-local URL");
  return fetch(url, init);
};

// The board modules load only now, after the env above.
const { open } = await import("../src/db.ts");
const { createApp } = await import("../src/server.ts");
const { deliverToBot } = await import("../src/deliver.ts");
const { slimPayload } = await import("../src/context.ts");
const { itemOfEvent, wakeOf, withWake } = await import("../src/wake-kind.ts");
const { activeSession, routeCallback, sessionHistory } = await import("../src/session-registry.ts");
const { SESSION_POLICY_VERSION } = await import("../src/session-route.ts");
const { closeTelemetry, openTelemetryDb } = await import("../src/telemetry.ts");

const CARD_ID = "planner-test-session-routing-e2e";
const WORK_ITEM = "decision:" + CARD_ID;
const TITLE = "TEST session-routing (safe to ignore)";
const ANSWER = "TEST answer, verbatim: keep the API ticket first; do nothing real (safe to ignore).";
const NOTE = "TEST handoff note: e2e run finished, nothing real was done (safe to ignore).";
const FAKE_CONV = "e2e-fake-conversation-0001";
const SESSION_KEYS = ["context_packet", "session", "session_instruction", "session_route"];
const iso = () => new Date().toISOString();

const db = open(BOARD_DB);
const card = { id: CARD_ID, raised_by: "Planner", title: TITLE, question: TITLE + ": an automated session-routing test; no action needed.", context: "Created by bin/session-routing-e2e.mjs in a temp data dir.",
  what_happens_after: "Nothing: this card exists only in a temp board.", group: TITLE, options: [{ id: "ok", label: "OK (test)" }], created_at: iso() };
db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)").run("board", JSON.stringify({ decisions: [card], glance: { waiting: [], tickets: [] }, asks: [] }), iso());

const clock = { now: () => new Date() };
const app = createApp(db, clock, { ui: { webhook: null, envFile: ENV_FILE, timeZone: "UTC", runAb: async () => ({ code: 0 }), fetchImpl: localFetch } });
const answerForward = async (p) => {
  const n = received.length;
  const r = await app.request("/__ab/webhook", { method: "POST", body: JSON.stringify(p), headers: { "Content-Type": "application/json", Host: "board.test" } });
  if (r.status >= 400) throw new Error("answer forward HTTP " + r.status);
  return received.slice(n);
};
const deliver = async (p) => {
  const n = received.length;
  const r = await deliverToBot(db, p, { envFile: ENV_FILE, fetchImpl: localFetch });
  if (r !== "delivered") throw new Error("deliverToBot: " + r);
  return received.slice(n);
};
const answered = () => ({ event: "decision.answered", decision_id: CARD_ID, answer: "custom", answer_label: "custom", custom_text: ANSWER, answered_at: iso(), to_bot: "Planner" });
const reminder = (event, n) => ({ event, to_bot: "Planner", item_key: WORK_ITEM, item: TITLE, link: null, reminder: n, of: 2,
  ...(event === "ask.rewake" ? { asks: [{ id: CARD_ID + ":answer", at: iso(), text: ANSWER }] } : {}),
  instruction: `TEST reminder ${n} of 2 (safe to ignore).`, read_more: "ab context --bot Planner" });

// ---- the checks ---------------------------------------------------------------------------------------------------------------------------
const rows = [];
const stat = (body) => {
  const b = body ? JSON.parse(body) : {};
  const pk = typeof b.context_packet === "string" ? b.context_packet : null;
  const bytes = pk == null ? null : Buffer.byteLength(pk);
  return { route: b.session_route ?? "legacy", packet_bytes: bytes, est_tokens: bytes == null ? null : Math.ceil(bytes / 4), body_bytes: body ? Buffer.byteLength(body) : null, generation: b.session?.generation ?? null };
};
async function check(name, fn) {
  let ok = false, detail = "", s = { route: "-", packet_bytes: null, est_tokens: null, body_bytes: null };
  try { const r = await fn(); ok = r.ok; detail = r.detail ?? ""; if (r.body !== undefined) s = stat(r.body); } catch (e) { detail = "threw: " + String(e?.message ?? e).split("\n")[0]; }
  rows.push({ check: name, pass: ok, ...s, detail });
}
const omit = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
let firstRun = null, freshAnswerBody = null, answerPayload = null;

await check("1 answered card -> fresh, answer verbatim in packet", async () => {
  answerPayload = answered();
  const [u] = await answerForward(answerPayload);
  const b = JSON.parse(u.body);
  freshAnswerBody = b;
  const s = activeSession(db, "Planner", WORK_ITEM);
  firstRun = s?.active_jobs.find((j) => j.startsWith("run:")) ?? null;
  const ok = u.path === "/planner" && b.session_route === "fresh" && b.session?.generation === 1 && b.context_packet.includes("custom_text: " + ANSWER) && b.custom_text === ANSWER && !!firstRun;
  return { ok, body: u.body, detail: `scope ${b.session?.scope}; run ${firstRun}` };
});

await check("2 second event while run open -> legacy", async () => {
  const p = reminder("ask.rewake", 1);
  const [u] = await deliver(p);
  const ok = u.body === JSON.stringify(slimPayload(p, "Planner"));
  return { ok, body: u.body, detail: ok ? "byte-identical to the legacy slim payload (active claim)" : "body differs from legacy" };
});

await check("3 ab handoff with fake CURSOR_CONVERSATION_ID ends the run", async () => {
  const r = spawnSync(process.execPath, [join(ROOT, "bin", "ab.mjs"), "handoff", CARD_ID, "--bot", "Planner", "--note", NOTE],
    { env: { ...process.env, AB_NO_SERVER: "1", CURSOR_CONVERSATION_ID: FAKE_CONV, CURSOR_REQUEST_ID: "e2e-fake-turn-0001" }, encoding: "utf8", timeout: 60_000 });
  const s = activeSession(db, "Planner", WORK_ITEM);
  const ok = r.status === 0 && s?.runtime_session_id === FAKE_CONV;
  return { ok, detail: ok ? `exit 0; session ${s.scope} runtime id ${FAKE_CONV}` : `exit ${r.status}; ${String(r.stderr).split("\n")[0]}` };
});

// The run's conversation, as the usage collector would record it: one step at 91k prompt tokens (over the 75k soft threshold) a minute ago.
{
  const t = openTelemetryDb(TEL_DB);
  const at = new Date(Date.now() - 60_000).toISOString();
  t.prepare("INSERT INTO provider_usage_events (dedup_key, match_key, occurred_at, conversation_id, input_tokens, cache_read_tokens, cache_write_tokens, raw_json, raw_sha, first_seen_at, last_seen_at) VALUES ('e2e-1', 'e2e-1', ?, ?, 1000, 90000, 0, '{}', 'e2e', ?, ?)").run(at, FAKE_CONV, at, at);
  t.close();
}

await check("4 next reminder -> fresh with handoff note (rotated g1->g2 at 91k)", async () => {
  const [u] = await deliver(reminder("bot.rewake", 2));
  const b = JSON.parse(u.body);
  const runDone = db.prepare("SELECT done_at FROM task_session_jobs WHERE job_id = ?").get(firstRun)?.done_at;
  const hist = sessionHistory(db, "Planner", WORK_ITEM).filter((x) => x.status !== "shadow").map((x) => `g${x.generation}:${x.status}`).join(",");
  const ok = b.session_route === "fresh" && b.context_packet.includes(NOTE) && !!runDone && b.session?.generation === 2 && /CHECKPOINT from Planner\|/.test(b.context_packet);
  return { ok, body: u.body, detail: `first run closed ${runDone ? "yes" : "no"}; sessions ${hist}` };
});

await check("5 late callback (first run's job) routes by work item", async () => {
  const r = routeCallback(db, { role: "Planner", jobId: firstRun });
  const retired = sessionHistory(db, "Planner", WORK_ITEM).find((x) => x.generation === 1);
  const ok = r.via === "job" && r.work_item === WORK_ITEM && r.session?.status === "active" && r.session.generation === 2 && r.session.id !== retired?.id && retired?.status === "retired";
  return { ok, detail: `via ${r.via} -> ${r.session?.scope ?? "main session"} (retired g1 id ${retired?.id} not used)` };
});

await check("6 flag off -> byte-identical legacy payload", async () => {
  const bad = [];
  let last;
  for (const shadow of [undefined, "off"]) {
    delete process.env.AB_SESSION_ROUTING;
    if (shadow) process.env.AB_SESSION_SHADOW = shadow; else delete process.env.AB_SESSION_SHADOW;
    for (const ev of ["ask.rewake", "bot.rewake"]) {
      const p = reminder(ev, 1);
      const [u] = await deliver(p);
      if (u.body !== JSON.stringify(slimPayload(p, "Planner"))) bad.push(`deliver ${ev} shadow=${shadow ?? "on"}`);
      last = u.body;
    }
    const [u] = await answerForward(answerPayload);
    const item = itemOfEvent(answerPayload);
    const legacy = JSON.stringify(slimPayload(withWake(answerPayload, wakeOf(answerPayload), item ? [item] : [], "Planner"), "Planner"));
    if (u.body !== legacy) bad.push(`forward decision.answered shadow=${shadow ?? "on"}`);
    if (JSON.stringify(omit(freshAnswerBody, SESSION_KEYS)) !== legacy) bad.push("fresh answer body minus session fields != legacy");
  }
  process.env.AB_SESSION_ROUTING = "fresh";
  delete process.env.AB_SESSION_SHADOW;
  return { ok: bad.length === 0, body: last, detail: bad.length ? "differs: " + bad.join("; ") : "deliver x2 events and answer forward, shadow on and off: identical bytes" };
});

await check("7 telemetry: ids present, no text or secrets", async () => {
  closeTelemetry();
  const t = new DatabaseSync(TEL_DB, { readOnly: true });
  const ev = t.prepare("SELECT kind, outcome, session_id, invocation_id, correlation_id, meta, metrics FROM events WHERE kind IN ('session.route', 'session.run_linked') ORDER BY occurred_at, rowid").all();
  t.close();
  const routes = ev.filter((e) => e.kind === "session.route").map((e) => ({ ...e, m: JSON.parse(e.meta), x: JSON.parse(e.metrics) }));
  const fresh = routes.filter((e) => e.outcome === "fresh");
  const linked = ev.find((e) => e.kind === "session.run_linked");
  const blob = ev.map((e) => e.meta + e.metrics).join("\n");
  const ok = routes.length >= 5 && routes.every((e) => e.m.policy_version === SESSION_POLICY_VERSION && e.m.event_id && e.m.wake_delivery_kind && e.correlation_id === WORK_ITEM)
    && fresh.length === 2 && fresh.every((e) => e.m.run_job?.startsWith("run:" + e.m.event_id) && e.m.session_id && e.x.packet_bytes > 0 && e.x.packet_est_tokens > 0 && Array.isArray(e.m.skill_versions))
    && fresh[1]?.m.rotation_reason === "over_soft" && fresh[1]?.x.context_age_ms != null && linked?.session_id === FAKE_CONV && linked?.invocation_id === "e2e-fake-turn-0001"
    && !/TEST answer, verbatim|TEST handoff note|fake-planner-key|CONTEXT PACKET/.test(blob);
  const by = routes.reduce((a, e) => ((a[`${e.m.mode}/${e.outcome}`] = (a[`${e.m.mode}/${e.outcome}`] ?? 0) + 1), a), {});
  return { ok, detail: `session.route ${JSON.stringify(by)}; run_linked ${linked ? "yes" : "no"}` };
});

server.close();
db.close();

// ---- optional read-only baseline ----------------------------------------------------------------------------------------------------------
async function baseline(path) {
  if (!existsSync(path)) return { error: "not found: " + path };
  let tdb;
  try { tdb = new DatabaseSync(path, { readOnly: true }); } catch (e) { return { error: "not readable: " + String(e?.message ?? e).split("\n")[0] }; }
  try {
    const { botMainContext } = await import("../src/session-context.ts");
    const { freshRunReport } = await import("../src/session-capability.ts");
    const { defaultAgentNames } = await import("../src/usage-collector.ts");
    const names = defaultAgentNames();
    const now = new Date();
    const main = botMainContext(tdb, "Planner", names, { now });
    const since = flag("--since") ?? new Date(now.getTime() - 14 * 86_400_000).toISOString();
    const deliveries = tdb.prepare("SELECT occurred_at AS at, bot, json_extract(meta, '$.event') AS event FROM events WHERE source = 'webhook' AND outcome = 'delivered' AND occurred_at >= ? ORDER BY occurred_at").all(since)
      .map((r) => ({ at: r.at, bot: r.bot, event: r.event, source: "telemetry" }));
    const steps = tdb.prepare("SELECT conversation_id, occurred_at, input_tokens, cache_read_tokens, cache_write_tokens FROM provider_usage_events WHERE conversation_id IS NOT NULL AND occurred_at >= ?").all(since);
    const r = freshRunReport(deliveries, steps, { windowMs: 20_000, minTokens: 24_000, maxTokens: 31_000, maxSteps: 8, mainIds: new Set(names.keys()) });
    const m = r.matches.filter((x) => x.bot.toLowerCase() === "planner");
    const dist = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? { n: s.length, min: s[0], median: s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2), max: s[s.length - 1] } : { n: 0, min: null, median: null, max: null }; };
    return { since, planner_main: { agent_uuid: main.conversation_id, tokens: main.tokens, measured_at: main.measured_at, age_min: main.age_ms == null ? null : Math.round(main.age_ms / 60_000), state: main.state },
      planner_deliveries: r.by_bot.Planner?.deliveries ?? 0, fresh_first_step_tokens: dist(m.map((x) => x.first_step_tokens)), fresh_steps: dist(m.map((x) => x.steps)) };
  } finally { tdb.close(); }
}
const basePath = flag("--baseline");
const base = basePath ? await baseline(basePath) : null;

if (ownDir) rmSync(dataDir, { recursive: true, force: true });
const passed = rows.filter((r) => r.pass).length;
if (asJson) console.log(JSON.stringify({ passed, total: rows.length, data_dir: ownDir ? "temp (removed)" : dataDir, rows, baseline: base }, null, 2));
else {
  const cell = (v) => (v == null ? "-" : String(v));
  const head = ["check", "result", "route", "packet bytes", "est tokens", "body bytes"];
  const body = rows.map((r) => [r.check, r.pass ? "PASS" : "FAIL", r.route, cell(r.packet_bytes), cell(r.est_tokens), cell(r.body_bytes)]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (c) => "| " + c.map((x, i) => (i >= 3 ? x.padStart(w[i]) : x.padEnd(w[i]))).join(" | ") + " |";
  console.log(`session routing e2e (temp data dir, fake Planner webhook 127.0.0.1:${PORT}, policy ${SESSION_POLICY_VERSION})`);
  console.log(line(head));
  console.log("|" + w.map((n, i) => (i >= 3 ? "-".repeat(n + 1) + ":" : "-".repeat(n + 2))).join("|") + "|");
  for (const b of body) console.log(line(b));
  for (const r of rows) if (r.detail) console.log(`  ${r.check.split(" ")[0]}: ${r.detail}`);
  console.log(`${passed}/${rows.length} passed`);
  if (base) {
    if (base.error) console.log("baseline: " + base.error);
    else {
      const p = base.planner_main, f = base.fresh_first_step_tokens, s = base.fresh_steps;
      console.log(`baseline (read-only, since ${base.since}):`);
      console.log(`  Planner main chat: ${cell(p.tokens)} tokens at its newest step ${cell(p.measured_at)} (${cell(p.age_min)} min ago, ${p.state}), agent ${cell(p.agent_uuid)}`);
      console.log(`  fresh runs after Planner deliveries: ${f.n} of ${base.planner_deliveries}; first-step prompt tokens min ${cell(f.min)} / median ${cell(f.median)} / max ${cell(f.max)}; steps min ${cell(s.min)} / median ${cell(s.median)} / max ${cell(s.max)}`);
    }
  }
}
process.exitCode = passed === rows.length ? 0 : 1;
