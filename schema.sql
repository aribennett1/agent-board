-- Idempotent: open() runs this on every start.

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  ticket TEXT,
  pr INTEGER,
  state TEXT NOT NULL CHECK (state IN ('planning','plan_review','building','qa_review','waiting_human','merged','done')),
  -- bumps on each new push (engineer) or new plan version (planner)
  cycle INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS tasks_pr ON tasks(pr);
CREATE INDEX IF NOT EXISTS tasks_ticket ON tasks(ticket);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  author TEXT NOT NULL CHECK (author IN ('planner','engineer','qa','ops','chief','human','script')),
  kind TEXT NOT NULL CHECK (kind IN ('started','answer','question','work','review_pass','review_changes','pass_through','info')),
  body TEXT NOT NULL,
  supersedes_id INTEGER REFERENCES notes(id),
  -- task cycle when written; hop limits count review rounds per cycle
  cycle INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS notes_task ON notes(task_id, author, kind);
CREATE INDEX IF NOT EXISTS notes_supersedes ON notes(supersedes_id);

CREATE TRIGGER IF NOT EXISTS notes_no_update BEFORE UPDATE ON notes
BEGIN SELECT RAISE(ABORT, 'notes are append-only'); END;

CREATE TRIGGER IF NOT EXISTS notes_no_delete BEFORE DELETE ON notes
BEGIN SELECT RAISE(ABORT, 'notes are append-only'); END;

-- An edit is a new row; only the same author on the same task may supersede.
CREATE TRIGGER IF NOT EXISTS notes_supersede_author BEFORE INSERT ON notes
WHEN NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM notes WHERE id = NEW.supersedes_id AND author = NEW.author AND task_id = NEW.task_id
)
BEGIN SELECT RAISE(ABORT, 'wrong author'); END;

CREATE VIEW IF NOT EXISTS notes_latest AS
SELECT * FROM notes n WHERE NOT EXISTS (SELECT 1 FROM notes s WHERE s.supersedes_id = n.id);

CREATE TABLE IF NOT EXISTS state_changes (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  by TEXT NOT NULL CHECK (by IN ('planner','engineer','qa','ops','chief','human','script')),
  cycle INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS state_changes_task ON state_changes(task_id, id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  source TEXT NOT NULL CHECK (source IN ('human','bot','github','linear','script')),
  type TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS events_pending ON events(task_id) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS wakes (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  bot TEXT NOT NULL,
  reason TEXT NOT NULL,
  event_ids TEXT NOT NULL DEFAULT '[]',
  cycle INTEGER NOT NULL,
  rewake_of INTEGER REFERENCES wakes(id),
  sent_at TEXT NOT NULL,
  send_ok INTEGER,
  checkin_at TEXT,
  done_at TEXT,
  outcome TEXT CHECK (outcome IN ('real_work','pass_through','nothing')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS wakes_open ON wakes(task_id, bot) WHERE done_at IS NULL;

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL CHECK (kind IN ('hop_limit','no_checkin','stuck','wake_failed','drift','question')),
  body TEXT NOT NULL,
  -- the wake a liveness card is about; lets checks skip wakes already carded
  wake_id INTEGER REFERENCES wakes(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS cards_task ON cards(task_id, kind);

CREATE TABLE IF NOT EXISTS drift_checks (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  db_state TEXT NOT NULL,
  linear TEXT NOT NULL,
  github TEXT NOT NULL,
  mismatch INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Action board UI store. The board document (decisions, asks, glance, details, reviews, briefs) and the project tab
-- are JSON documents written by bin/ab.mjs; tasks and cards above are merged in as decisions when served.
CREATE TABLE IF NOT EXISTS ui_doc (
  key TEXT PRIMARY KEY CHECK (key IN ('board','project')),
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- "Not relevant anymore" and ab clear keep the card here so ab restore can bring it back. Append-only.
CREATE TABLE IF NOT EXISTS ui_tombstones (
  id INTEGER PRIMARY KEY,
  card_id TEXT NOT NULL,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS ui_log (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL
);
-- One row per webhook POST attempt the browser reports, without the URL, auth value or message text.
CREATE TABLE IF NOT EXISTS ui_delivery_log (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Webhook message ids already delivered, so a retried "Message the assistant" is never sent twice.
CREATE TABLE IF NOT EXISTS ui_delivered (
  message_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Writes from the browser's outbox, by the client id made at click time. The same id again gets the first reply back and is
-- applied once. final: this write answered or closed its card, so a different client's write for it counts as an answer on a closed card.
-- closed: the card was already closed, so the write went to its owner as a note and never touched the card.
-- finding: the per-finding review answer's finding number (NULL for any other write); a finding's claim does not close its sibling findings.
-- code/reply stay NULL until the write has an outcome; a retry of an unfinished write forwards again without redoing the local part.
CREATE TABLE IF NOT EXISTS client_writes (
  client_id TEXT PRIMARY KEY,
  decision_id TEXT,
  event TEXT NOT NULL,
  final INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,
  finding INTEGER,
  code INTEGER,
  reply TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS client_writes_decision ON client_writes(decision_id);
-- Board-side state for decisions derived from tasks and cards (task:<id>:<note>, card:<id>).
CREATE TABLE IF NOT EXISTS ui_derived_state (
  decision_id TEXT PRIMARY KEY,
  priority TEXT CHECK (priority IN ('high','medium','low')),
  cleared_at TEXT,
  answered_at TEXT
);
-- Receipts for the human's messages (the checks next to them). Delivered: the wake webhook answered 2xx for that ask id.
-- Read: the assistant ran ab answer, ab reply or ab read on the item; every ask on it sent at or before read_at counts as read.
CREATE TABLE IF NOT EXISTS ui_ask_delivered (
  ask_id TEXT PRIMARY KEY,
  delivered_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ui_item_read (
  item_key TEXT PRIMARY KEY,
  read_at TEXT NOT NULL
);

-- Status notes from the bots (ab notify) and statements (ab say, which also sets title: a complete short line or NULL, and link: the ref). Clearing one never wakes a bot.
CREATE TABLE IF NOT EXISTS ui_notifications (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  text TEXT NOT NULL,
  next_update TEXT,
  link TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cleared_at TEXT,
  title TEXT
);

-- General notes on the Notes tab (ab note): a bot posts one by id, Eric can edit its body or dismiss it. Not a card: never your turn, never in
-- a badge, never the favicon. body is what Eric reads (the bot's text until he edits it); bot_body is always the bot's latest, so a re-post never
-- overwrites his edit (edited_at is set while body is his). Dismissing sets cleared_at and appends a ui_tombstones line {id: "note:<id>", ...}.
CREATE TABLE IF NOT EXISTS ui_page_notes (
  id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  bot_body TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  edited_at TEXT,
  cleared_at TEXT
);

-- Eric's flag (important or not) and collapse state for each sub-card of a note on the Notes tab (one per top-level bullet; the
-- item key rule is splitNoteBody in ui/src/noteItems.ts). Only rows that differ from the default (expanded, not flagged) are kept.
-- Never deleted on re-post, edit or dismiss, so an item whose key still matches keeps its state. Not a card: never your turn.
CREATE TABLE IF NOT EXISTS ui_page_note_items (
  note_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  flagged INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (note_id, item_key)
);

-- Tickets and PRs for My tickets, My PRs and Others' PRs: fetched by the board server itself (src/feed.ts), never written by a bot.
CREATE TABLE IF NOT EXISTS ui_feed (
  key TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Daily prune (ab prune): old closed cards and their asks and details, old log rows and cleared notifications are
-- moved here, never deleted. GET /__ab/archive reads them back.
CREATE TABLE IF NOT EXISTS archive_cards (
  card_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  details_json TEXT,
  answered_at TEXT,
  archived_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_asks (
  ask_id TEXT PRIMARY KEY,
  item_key TEXT NOT NULL,
  at TEXT NOT NULL,
  json TEXT NOT NULL,
  archived_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS archive_asks_item ON archive_asks(item_key, at);
CREATE TABLE IF NOT EXISTS archive_ui_log (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  archived_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_ui_delivery_log (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_ui_notifications (
  id INTEGER PRIMARY KEY,
  bot TEXT NOT NULL,
  text TEXT NOT NULL,
  next_update TEXT,
  link TEXT,
  created_at TEXT NOT NULL,
  cleared_at TEXT,
  archived_at TEXT NOT NULL,
  title TEXT
);

-- LEGACY, no longer written: src/attention.ts was retired; pr-watch's pr_watch_seen is the one queue of PR problems. Kept so old rows stay.
CREATE TABLE IF NOT EXISTS pr_attention (
  pr TEXT PRIMARY KEY,
  sig TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  notification_id INTEGER,
  woken_at TEXT
);

-- LEGACY, no longer written (see pr_attention). One row per (PR, state) Engineer was woken about (or adopted at deploy).
-- state_key hashes head SHA + review state + failing check names + open human thread ids. outcome: delivered | adopted.
CREATE TABLE IF NOT EXISTS pr_attention_wakes (
  pr TEXT NOT NULL,
  state_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reasons TEXT,
  woken_at TEXT NOT NULL,
  PRIMARY KEY (pr, state_key)
);

-- Answers Eric gave that waited on a bot (src/rewake.ts): one row per ask once its outcome is known. state is handled
-- (a bot wrote on the item in time), closed (item closed first), woken (re-woken once; woken-answered after the bot
-- wrote), retry (the webhook refused; tried again next pass) or failed (gave up after MAX_SEND_ATTEMPTS).
CREATE TABLE IF NOT EXISTS ask_rewakes (
  ask_id TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  item_key TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  woken_at TEXT,
  notification_id INTEGER,
  updated_at TEXT NOT NULL
);
-- since: when the re-wake backstop first ran; only answers after it count.
CREATE TABLE IF NOT EXISTS ask_rewake_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- What each bot wake was about, until the bot writes on the board (src/bot-wake.ts records it, src/rewake.ts re-wakes from it).
-- key: kind:bot:item (one row per target; a newer wake restarts it). woken_at: the last wake, ok or not. retries: re-wakes sent so far (0 to 3).
-- state: waiting, acted (the bot wrote), closed (the item closed first) or gave-up (3 retries, no action). notification_id: the notice Eric has now.
CREATE TABLE IF NOT EXISTS wake_targets (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ask','pr')),
  bot TEXT NOT NULL,
  item_key TEXT NOT NULL,
  pr TEXT,
  label TEXT NOT NULL,
  link TEXT,
  ask_ids TEXT NOT NULL DEFAULT '[]',
  woken_at TEXT NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'waiting',
  notification_id INTEGER,
  updated_at TEXT NOT NULL,
  -- 'act' (must act: re-woken after 10 minutes, then a Grok Bot card) or 'fyi' (30 minutes). Rows from before this column are fyi.
  wake_kind TEXT NOT NULL DEFAULT 'fyi',
  -- What the item is, as the bot read it (WakeItem kind and ref in src/wake-kind.ts); the re-wake repeats it.
  item_kind TEXT,
  item_ref TEXT,
  -- A PR comment or review item: its GitHub id, and the PR head SHA when the bot was woken (a new commit is proof).
  comment_id TEXT,
  branch_sha_at_wake TEXT,
  -- The last re-wake (src/rewake.ts): a real change on the item after it lets the board re-wake once more.
  rewoken_at TEXT,
  -- Why the board stopped waking (an escalated target), e.g. 'no change after re-wake'.
  cause TEXT
);

-- What the PR watcher (src/pr-watch.ts) has seen on Eric's open PRs: one row per review comment, review, issue comment or failed check.
-- sent_at is NULL while the event waits for the next Engineer wake; the first run stamps the backlog as already sent.
CREATE TABLE IF NOT EXISTS pr_watch_seen (
  pr TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review_comment','review','issue_comment','failed_check','conflict','base_behind','missing_approvals','resolved_unfixed','stuck_draft')),
  ext_id TEXT NOT NULL,
  author TEXT NOT NULL,
  url TEXT,
  snippet TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL,
  sent_at TEXT,
  -- 'seeded': marked sent on the first pass without a wake; 'sent': a wake carried it; 'cancelled': the PR was closed or merged before dispatch; NULL: not sent yet.
  delivery TEXT,
  -- JSON: path, line, outdated, check, sha, run (what the wake shows besides the link).
  detail TEXT,
  PRIMARY KEY (pr, kind, ext_id)
);
CREATE INDEX IF NOT EXISTS pr_watch_pending ON pr_watch_seen(pr) WHERE sent_at IS NULL;
-- The comment a review-reply card answers, read from GitHub once for display (src/original-comment.ts). error/next_try_at: a failed read and when to retry.
CREATE TABLE IF NOT EXISTS pr_comment_originals (
  url TEXT PRIMARY KEY,
  author TEXT,
  body TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  updated_at TEXT NOT NULL
);
-- PRs the watcher has read once (their backlog is seeded), and seeded: set once every PR of the first pass was read.
CREATE TABLE IF NOT EXISTS pr_watch_prs (
  pr TEXT PRIMARY KEY,
  seeded_at TEXT NOT NULL
);
-- One row per changes-requested review the board handled on Eric's own PRs (src/rereview.ts): it re-requests each review id at most once.
CREATE TABLE IF NOT EXISTS pr_rerequests (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  reviewer TEXT NOT NULL,
  review_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, reviewer, review_id)
);
CREATE TABLE IF NOT EXISTS pr_watch_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per wake attempt of the script watchers (QA push watcher, Engineer PR watcher): ok = 0 when the webhook refused it. refs are short ids, never URLs.
CREATE TABLE IF NOT EXISTS bot_wake_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,
  bot TEXT NOT NULL,
  at TEXT NOT NULL,
  ok INTEGER NOT NULL,
  refs TEXT NOT NULL,
  -- 'act' or 'fyi' (src/wake-kind.ts); NULL on rows from before the column.
  kind TEXT
);

-- Head SHAs of teammate PRs already handed to QA (src/review-push-watch.ts): last_sha is the last SHA recorded, skipped = 1 when it was a base-merge-only push that did not wake QA.
CREATE TABLE IF NOT EXISTS review_push_seen (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  last_sha TEXT NOT NULL,
  skipped INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);

-- A newer head src/review-push-watch.ts did not wake QA for yet because QA still has a review of the PR in flight (a burst of pushes is one wake).
-- review_push_seen keeps the head QA was last handed, so the wake that follows covers last_sha..the latest head. hidden: drafted comment ids
-- (JSON array) hidden since last_sha, named in that wake. since: the first deferral; after the hold cap QA is woken anyway.
CREATE TABLE IF NOT EXISTS review_push_held (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  since TEXT NOT NULL,
  hidden TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);

-- Eric's open PRs QA was told about (src/pr-opened-watch.ts): state 'open' while GitHub lists the PR open, 'closed' once it is gone (a reopen is then a new open).
-- how: opened | reopened | catch_up (the one-time first-run wake for a draft with no QA proof) | seeded (open at first run, not woken).
CREATE TABLE IF NOT EXISTS pr_opened_seen (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  how TEXT NOT NULL,
  head_sha TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);

-- Eric's draft PRs QA was woken for to check "may it be ready now" (src/pr-ready-watch.ts): one row per (PR, head sha, reason), so a wake is never repeated.
-- reason: checks_green (every check at the head passed) | base_merged (its base or stack-parent PR merged). detail: the base branch for base_merged.
CREATE TABLE IF NOT EXISTS pr_ready_seen (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('checks_green', 'base_merged')),
  detail TEXT,
  woken_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr, head_sha, reason)
);
-- The base branch each open draft had when the ready watch last looked: GitHub retargets a stacked PR to dev when its parent merges, and the old base is how that shows.
CREATE TABLE IF NOT EXISTS pr_draft_base (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  base TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);
-- PRs the ready watch saw merged (Eric's own and taken-over ones, plus stack parents of his drafts), with the head branch they merged from.
CREATE TABLE IF NOT EXISTS pr_merged_seen (
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  branch TEXT NOT NULL,
  merged_at TEXT,
  PRIMARY KEY (repo, pr)
);

-- Product Slack threads the reply checker has read (src/slack-replies.ts): last_ts is the newest reply already handed to the posting bot.
CREATE TABLE IF NOT EXISTS slack_reply_seen (
  card_id TEXT PRIMARY KEY,
  last_ts TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- slack-replies: a Slack token missing a history scope (gap = '<token hash>|<scope>'), kept across restarts so a known gap is not re-reported
CREATE TABLE IF NOT EXISTS slack_scope_gaps (
  gap TEXT PRIMARY KEY,
  at_ms INTEGER NOT NULL
);

-- One append-only ledger of everything that happens to a ticket, written by code at each call site (src/ticket-events.ts), never by a bot.
-- ticket: ROWS-n upper case. bot: Planner, QA, Engineer, Grok Bot, Eric, script or NULL. detail: small JSON (card id, text clip, link, pr, http).
-- source_key makes a write idempotent (the one-time backfill and any replay never double-write).
CREATE TABLE IF NOT EXISTS ticket_events (
  id INTEGER PRIMARY KEY,
  ticket TEXT NOT NULL,
  bot TEXT,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  source_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS ticket_events_ticket ON ticket_events(ticket, at);
CREATE TABLE IF NOT EXISTS ticket_events_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Engineer's latest one-line note on each of Eric's PRs (ab pr-status, src/pr-note.ts): which kinds it waits on (a JSON list such as ["qa","ci"]) and why. One row per PR (lower case owner/repo#n), the newest write wins.
CREATE TABLE IF NOT EXISTS pr_notes (
  pr TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  waiting_on TEXT NOT NULL,
  note TEXT NOT NULL,
  card TEXT,
  set_at TEXT NOT NULL,
  -- The PR head when the note was written (the feed's head_sha); a later head means a push came after the note.
  head_sha TEXT
);
-- Durable outbox for bot wakes (src/bot-wake.ts): the row is written BEFORE the webhook is called, so a crash can never lose or silently repeat a wake.
-- idem_key: hash of task, bot, kind, refs and target keys; one open row (completed_at NULL) per key. refs / targets / payload: JSON.
-- payload is the wake body so a failed row can be retried; it is cleared once the row is completed or expired, never logged, and lives only in the board DB.
-- state: sending (a crash here resends), failed (webhook did not accept; retried with backoff), acked (webhook accepted; never resent), completed (log, targets and the caller's follow-up are written), expired (too old, already resolved, or retries exhausted; never resent).
CREATE TABLE IF NOT EXISTS wake_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key TEXT NOT NULL,
  task TEXT NOT NULL,
  bot TEXT NOT NULL,
  kind TEXT,
  refs TEXT NOT NULL,
  targets TEXT,
  payload TEXT,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acked_at TEXT,
  completed_at TEXT,
  state_keys TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS wake_outbox_open ON wake_outbox(idem_key) WHERE completed_at IS NULL;

-- Wake dedup ledger (src/bot-wake.ts wakeStateKey; Eric, Dec 10 2026: wake only on a real change). One row per
-- bot + subject (PR / ticket / item) + head SHA + trigger + state version. 'claimed' while a worker is sending, 'delivered' once the webhook
-- accepted it. A wake whose every item is already delivered is suppressed in code (no model call); suppressed counts those.
CREATE TABLE IF NOT EXISTS wake_state_keys (
  state_key TEXT PRIMARY KEY,
  bot TEXT NOT NULL,
  subject TEXT NOT NULL,
  sha TEXT,
  trigger TEXT NOT NULL,
  state_version TEXT NOT NULL,
  state TEXT NOT NULL,
  first_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  suppressed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS wake_state_keys_subject ON wake_state_keys(bot, subject);

-- Three channels (Eric, Dec 10 2026, "Execution Automation, Human Attention, and Resource Optimization" sec. 4): cards ask him to decide,
-- notifications only answer an informational question he asked (notification_origins links each to that ask), and everything else is
-- the activity log. src/notices.ts postNotice is the one writer of ui_notifications and routes anything without an eligible ask here.
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  bot TEXT,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  item_key TEXT,
  pr TEXT,
  ticket TEXT,
  text TEXT,
  template TEXT NOT NULL,
  data TEXT,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_log_at ON activity_log(at);
CREATE INDEX IF NOT EXISTS activity_log_item ON activity_log(item_key, at);

-- Which of Eric's asks (board ask id) each notification answers. One notification per ask.
CREATE TABLE IF NOT EXISTS notification_origins (
  notification_id INTEGER PRIMARY KEY,
  ask_id TEXT NOT NULL UNIQUE,
  item_key TEXT,
  category TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Structured completion evidence (src/completion.ts): replaces "prove it with ab say". A claimed row is not resolution;
-- verified = 1 once objective GitHub state (a passing check, a thread reply, a resolved thread) proved it.
CREATE TABLE IF NOT EXISTS completion_records (
  id INTEGER PRIMARY KEY,
  item_key TEXT NOT NULL,
  bot TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('done','fixed','replied','waiting','not_needed','escalated','failed')),
  sha TEXT,
  evidence TEXT,
  source TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  verified_by TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS completion_records_item ON completion_records(item_key, created_at);

-- Persistent authorization (sec. 5, src/authorization.ts): Eric's plan approval or decision authorizes implement, test, commit and push
-- within its scope. A new commit sha never invalidates it; only revocation or completion ends it.
CREATE TABLE IF NOT EXISTS authorizations (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('decision','plan','eric_words')),
  source_id TEXT NOT NULL,
  quote TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  scope TEXT NOT NULL,
  repo TEXT,
  pr INTEGER,
  ticket TEXT,
  work_item TEXT,
  branch TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','revoked','completed')),
  revoked_at TEXT,
  revoked_reason TEXT,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS authorizations_source ON authorizations(source_kind, source_id);
CREATE INDEX IF NOT EXISTS authorizations_pr ON authorizations(repo, pr);
CREATE TABLE IF NOT EXISTS authorization_uses (
  id INTEGER PRIMARY KEY,
  auth_id TEXT NOT NULL,
  action TEXT NOT NULL,
  sha TEXT,
  repo TEXT,
  pr INTEGER,
  branch TEXT,
  outcome TEXT NOT NULL,
  at TEXT NOT NULL
);

-- Approval of outgoing messages (sec. 7, src/message-approval.ts): Eric approves exact content; the board posting paths post only a text
-- whose sha256 he approved for that card. Retries of the same hash never re-ask; a changed text needs a new approval.
CREATE TABLE IF NOT EXISTS message_approvals (
  id INTEGER PRIMARY KEY,
  card_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  text TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  ask_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('approved','delivered','failed','superseded')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_attempt_at TEXT,
  delivered_url TEXT,
  delivered_at TEXT,
  UNIQUE (card_id, content_sha256)
);

-- Reads that get the unchanged response (sec. 13; src/context-reads.ts). invocation_id is the memo key: bot:<name> for ab context,
-- session:<id> for help / rules / schema. bot and session_id record who made the call.
CREATE TABLE IF NOT EXISTS context_reads (
  invocation_id TEXT NOT NULL,
  args_sha256 TEXT NOT NULL,
  rev TEXT NOT NULL,
  at TEXT NOT NULL,
  bot TEXT,
  session_id TEXT,
  PRIMARY KEY (invocation_id, args_sha256)
);

-- Handoff notes (ab handoff <item> --bot <name>, src/item-brief.ts): what a fresh per-item session did and what is left, shown by the next
-- ab brief for the item. item: "<repo>#<n>" for a PR, "decision:<id>" for a card. head_sha: the PR head when the note was written.
CREATE TABLE IF NOT EXISTS handoff_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item TEXT NOT NULL,
  bot TEXT NOT NULL,
  note TEXT NOT NULL,
  head_sha TEXT,
  at TEXT NOT NULL,
  seen TEXT                -- JSON: what the brief held when the note was written (src/item-brief.ts seenOf), so the next brief shows only what changed
);
CREATE INDEX IF NOT EXISTS handoff_notes_item ON handoff_notes (item, at);
