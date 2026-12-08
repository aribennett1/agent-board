#!/usr/bin/env node
// One-off, idempotent: moves open cards that are really general notes (the weekly pods prep) to the Notes tab, under the same id.
// Per card id: `ab note` posts it (title = the card's title, body = its context, then one bullet per details entry, with its items nested),
// then `ab clear` takes the card off Home (tombstoned, so `ab restore <id>` brings it back). A card already off the board is skipped, so a re-run
// does nothing. One script notice (ends with the standard "scheduled script" line) tells Eric. Run it only after the Notes tab code is live.
//
//   AGENT_BOARD_DB=/path/to/board.db node scripts/migrate-cards-to-notes.mjs [--dry-run] <card-id> [<card-id> ...]
//
// --dry-run reads the board and prints each note as markdown; it writes nothing.
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { NOTICE_TAIL, postNotice } from "../src/notices.ts";

const AB = fileURLToPath(new URL("../bin/ab.mjs", import.meta.url));

/** A card's text as a note body: the context paragraph, then one bullet per details entry ({label, items} nests its items; a string is one bullet). */
export function cardToMarkdown(card) {
  const bullets = (card.details ?? []).flatMap((d) =>
    typeof d === "string" ? [`- ${d}`] : [`- **${d.label}**`, ...(d.items ?? []).map((i) => `  - ${i}`)],
  );
  return [String(card.context ?? "").trim(), bullets.join("\n")].filter(Boolean).join("\n\n") + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes("--dry-run");
  const ids = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const path = process.env.AGENT_BOARD_DB;
  if (!path || !ids.length) {
    console.error("usage: AGENT_BOARD_DB=<board.db> node scripts/migrate-cards-to-notes.mjs [--dry-run] <card-id> [<card-id> ...]");
    process.exit(2);
  }
  const db = new DatabaseSync(path, { readOnly: dry });
  const board = JSON.parse(db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get()?.json ?? '{"decisions":[]}');
  const ab = (args, input) => spawnSync(process.execPath, [AB, ...args], { env: { ...process.env, AGENT_BOARD_DB: path, AB_NO_SERVER: process.env.AB_NO_SERVER ?? "" }, input, encoding: "utf8" });
  const moved = [];
  for (const id of ids) {
    const card = board.decisions.find((d) => d.id === id);
    if (!card) { console.log(`${id}: not on the board (already moved?); skipped`); continue; }
    const body = cardToMarkdown(card);
    if (dry) { console.log(`--- ${id}: ${card.title}\n${body}`); continue; }
    const note = ab(["note", id, "--title", card.title, "--bot", card.raised_by ?? "Grok Bot"], body);
    if (note.status !== 0) { console.error(`${id}: ab note failed (${note.status}): ${note.stderr}`); process.exit(1); }
    const clear = ab(["clear", id, "--reason", "moved to the Notes tab"]);
    if (clear.status !== 0) { console.error(`${id}: ab clear failed (${clear.status}): ${clear.stderr}`); process.exit(1); }
    console.log(`${id}: now a note, card cleared`);
    moved.push(card.title);
  }
  if (moved.length) postNotice(db, { bot: "Grok Bot", text: `Moved to the new Notes tab (same ids): ${moved.join("; ")}. Edit or dismiss them there; the cards are off Home. ${NOTICE_TAIL}` });
}
