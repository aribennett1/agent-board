#!/usr/bin/env node
// One-off, idempotent: turns the statement cards (kind "statement", from the old `ab say`) in the board document into sidebar
// notifications (ui_notifications), then removes just those cards from the document. Nothing else is touched: the ui_doc
// 'board' row stays (only its decisions array loses the migrated cards) and no other row is deleted.
//
//   AGENT_BOARD_DB=/path/to/agent-board.db node scripts/migrate-statements-to-notices.mjs [--dry-run]
//
// Kept: bot (raised_by), text, ref (as the notice link), created time, and a title (the first sentence when it fits, else none). A card that was already
// answered or settled is carried over as a dismissed (cleared) notice. A dismissed statement (ab clear) is already off the
// board, so there is nothing to migrate. The notice insert and the document update are one transaction, and a notice that
// already exists (same bot, text and time) is not inserted twice, so a re-run finds nothing left to do.
import { DatabaseSync } from "node:sqlite";
import { open } from "../src/db.ts";
import { noticeTitle } from "../src/first-sentence.ts";
import { isCleared, isStatement } from "../src/card-lifecycle.ts";

const dry = process.argv.includes("--dry-run");
const path = process.env.AGENT_BOARD_DB;
if (!path) {
  console.error("AGENT_BOARD_DB is required (the path of the board SQLite file)");
  process.exit(2);
}

// A dry run opens read-only: no schema change, no write of any kind.
const db = dry ? new DatabaseSync(path, { readOnly: true }) : open(path);
const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get();
const doc = row ? JSON.parse(row.json) : null;
const cards = (doc?.decisions ?? []).filter(isStatement);
const say = (m) => console.log((dry ? "[dry run] " : "") + m);

if (cards.length === 0) {
  say("no statement cards in the board document; nothing to do");
  db.close();
  process.exit(0);
}

const have = (c, at, text) => {
  try {
    return Boolean(db.prepare("SELECT 1 FROM ui_notifications WHERE bot = ? AND created_at = ? AND text = ?").get(c, at, text));
  } catch {
    return false;
  }
};

const plan = cards.map((d) => {
  const text = String(d.text ?? d.title ?? "").trim();
  const bot = String(d.raised_by ?? d.bot ?? "");
  const at = String(d.created_at ?? new Date().toISOString());
  const cleared = isCleared(d) ? String(d.updated_at ?? at) : null;
  return { id: d.id, bot, text, at, ref: d.ref ?? null, cleared, dup: have(bot, at, text) };
});

for (const p of plan) say(`${p.dup ? "already a notice, drop card" : "notice"} <- ${p.id} (${p.bot}, ${p.at}${p.cleared ? ", dismissed" : ""}): ${p.text.slice(0, 70)}`);
if (dry) {
  say(`would migrate ${plan.filter((p) => !p.dup).length} statement card(s) and remove ${plan.length} from the document`);
  db.close();
  process.exit(0);
}

const ids = new Set(plan.map((p) => p.id));
db.exec("BEGIN IMMEDIATE");
try {
  const ins = db.prepare("INSERT INTO ui_notifications (bot, text, link, title, created_at, cleared_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const p of plan) if (!p.dup) ins.run(p.bot, p.text, p.ref, noticeTitle(p.text) || null, p.at, p.cleared);
  // Re-read inside the transaction so a card raised since the read above is never dropped.
  const cur = JSON.parse(db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get().json);
  cur.decisions = (cur.decisions ?? []).filter((d) => !(isStatement(d) && ids.has(d.id)));
  db.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(cur));
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  throw e;
}
say(`migrated ${plan.filter((p) => !p.dup).length} statement card(s) to notifications; removed ${plan.length} from the document`);
db.close();
