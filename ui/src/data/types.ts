import type { BoardBot } from "../raisedBy";
import type { PageNote } from "../pageNote";
import type { NoteItemsState } from "../noteItems";
import type { HandedItem, LiveRunInfo, LiveWork } from "../liveWork";
import type { PhpCheckChip, PhpCheckQueue } from "../phpCheck";
import type { BoxqQueue } from "../boxq";
import type { WatcherDown } from "../WatcherBanner";
export type { PageNote };
export type Option = {
  id: string;
  label: string;
  severity?: string;
  path?: string;
  line?: number;
  url?: string;
  summary?: string;
  post_text?: string;
  // The text already on GitHub, when this option would edit that comment.
  current_text?: string;
};

export type Priority = "high" | "medium" | "low";

export type Tier = "blocking" | "quick" | "decision" | "fyi";

// The GitHub comment a post/reply/approve/thumbs-up card answers, shown verbatim on the card.
export type AnswersComment = {
  // Blank when the bot left it out; the board then fills original_comment for the page.
  author?: string;
  pr: number;
  repo?: string;
  path?: string;
  line?: number | null;
  severity?: string;
  url: string;
  body?: string;
};

// The comment a reply answers, filled by the board for the page (src/original-comment.ts), never posted. state: the full text, a clipped
// stored excerpt (note says why), still loading from GitHub, or not loadable (note says why; the board retries).
export type OriginalComment = { url: string; author?: string; body?: string; state: "full" | "snippet" | "loading" | "unavailable"; note?: string };

export type PostCommentDraft = {
  // Finding number on a per-comment ops review card (#1, #2, ...).
  n?: number;
  id?: string;
  label: string;
  severity?: string;
  path: string;
  line?: number;
  url?: string;
  summary?: string;
  // The story for Eric (what the PR adds, the gap, diagrams). Shown on the board, never posted.
  context?: string;
  // The review comment this draft replies to, as the board read it (from in_reply_to). Absent on a new comment.
  original?: OriginalComment;
  // The only text posted on GitHub: the ask and its suggestion or code.
  body: string;
  // Set by ab review-status once the comment has been posted, or if it could not be posted.
  status?: "pending" | "posted" | "skipped";
  posted_url?: string;
  note?: string;
  // When the owner's free-text answer was a question, the reply to show in "Answer to your question".
  answer_to_question?: string;
  // Asks at or before this time are not used to close the finding; he still needs to Post the revised text.
  revision_at?: string;
  // Set by the board when he sent a free-text note: the finding waits for the bot's rewrite and is off his turn.
  pending_bot?: { at: string; note: string };
  // Eric's Post / Don't post on either view (the card or the Reviews tab), stored on the one shared row.
  answered?: ReviewAnswered;
  // The board's own GitHub post for the current answer (src/review-auto-post.ts). failed + for === answered.at means it did not post.
  auto_post?: { state: "posting" | "posted" | "failed" | "holding"; at: string; attempt?: number; for?: string; reason?: string; sha?: string; next_at?: string };
  // The Reviews-tab row this finding is (src/review-rows.ts): both views render that one row.
  review?: string;
  // The PR head the comment was last drafted against.
  head?: string;
  // The code under the comment changed on a newer PR head: hidden from Eric until QA re-raises or addresses it (hiddenFromEric).
  code_changed?: { head: string; at: string };
};
export type ReviewAnswered = { at: string; action: "post" | "skip" };

export type AlreadyDecided = {
  answer: string;
  source?: string;
  at?: string;
};

export type GlanceOutcome = { id: string; happens: string };
export type GlanceTicket = { id: string; summary: string; link?: string };
export type GlancePr = {
  repo?: string;
  number: number;
  link: string;
  author?: string;
  base?: string;
  sits_on?: string;
  sat_on_by?: string;
  state?: string;
  sha?: string;
};
// Fixed "At a glance" header on every card. Ticket summary is one plain line, never the raw ticket.
export type Glance = {
  ticket: GlanceTicket;
  pr?: GlancePr;
  done?: string[];
  asking: string;
  outcomes: GlanceOutcome[];
};

export type Recommendation = { id: string; reason: string; who?: string };

// Ticket brief: a concise, human explanation and a simple diagram. The raw ticket is a link, never inlined.
export type TicketBrief = {
  group: string;
  title: string;
  ticket?: GlanceTicket;
  summary: string;
  svg?: string;
  pr_stand?: string;
  decisions?: string[];
  gaps?: string[];
  plan_link?: string;
  ticket_link?: string;
};


// One entry of a decision's details. A bare string is a bullet (consecutive strings share one list).
// An object is a labeled section; ordered: true numbers its items.
export type DetailSection = { label: string; items: string[]; ordered?: boolean };
export type Detail = string | DetailSection;

// What was chosen. Single: one option. Multi (multiSelect decisions): option ids and labels in option order.
// Custom (free text): answer is "custom" and the text is in both answer_label and custom_text.
export type SingleChoice = { answer: string; answer_label: string };
export type MultiChoice = { answer: string[]; answer_label: string[] };
export type CustomChoice = { answer: "custom"; answer_label: string; custom_text: string };
export type Choice = SingleChoice | MultiChoice | CustomChoice;

export type Answer = Choice & {
  answered_by: "chat" | "app";
  answered_at: string;
};

// A Slack message waiting for Eric to send or decline. The board posts it when he taps Send; a bot never does.
export type SlackDraft = {
  channel_id: string;
  channel: string;
  text: string;
  thread_ts?: string;
  permalink?: string;
};

export type Decision = {
  id: string;
  // slack_draft: a Slack message preview with Send to Slack / Don't send. Missing means an ordinary decision.
  // statement: a bot's update that needs no answer (ab say): `text` and `ref`, no question or options; never his turn.
  // undo_pass: "let the undo check pass these hunks once and push <sha>" (ab build undo-pass); `undo_pass` lists the hunks.
  kind?: "slack_draft" | "statement" | "undo_pass";
  text?: string;
  ref?: string;
  slack?: SlackDraft;
  undo_pass?: { pr: number; hunks: { path: string; lines: string; sample_lines: string[] }[] };
  // Where the board posted his Send (via "board"), or where a bot says it posted the message some other way.
  slack_posted?: { channel: string; ts: string; permalink?: string; via?: "board"; text?: string };
  // The board's last Send failed: the message is shown on the card, which stays open for another tap.
  slack_error?: { message: string; at: string; maybe_posted?: boolean };
  // A GitHub comment card the board posted itself (via "board"): where it is on GitHub. send_error: the last Post failed; the card stays open.
  posted?: { url: string; id?: string; at?: string; by?: string; via?: "board"; text?: string };
  send_error?: { message: string; at: string; maybe_posted?: boolean };
  // A reply that claims a fix, held until its commit is on the PR branch (src/fix-claim.ts); the board posts the stored text by itself then.
  post_hold?: { reason: "needs_sha" | "not_on_branch" | "retry" | "returned"; message: string; text: string; at: string; sha?: string; attempt?: number; next_at?: string };
  // His note parked with the bot (a revise note on a draft card): the card is cleared from his turn and the board until
  // the bot re-raises it with a changed ask, which brings it back fresh (src/card-lifecycle.ts). Never an answer or a Send.
  pending_bot?: { at: string; note: string };
  // The older name of pending_bot on draft cards; read the same way.
  revise_pending?: { at: string; note: string };
  // Short bold topic shown at the top of the card. ab raise requires it; answered and older cards lack it.
  title?: string;
  card_ref: string | null;
  // 1 to 3 plain sentences shown first: what the item is and what happened. ab raise requires it; older cards lack it.
  context?: string;
  question: string;
  // Optional structure under the question: bullets and labeled lists.
  details?: Detail[];
  what_happens_after: string;
  options: Option[];
  // true: options toggle and a Submit button confirms. Missing or false: one click answers.
  multiSelect?: boolean;
  // Free-text answer field. Missing means true; only false hides it.
  allowCustom?: boolean;
  // Who raised this card (ab raise --bot). Missing on older cards; the UI may infer it from the id prefix.
  raised_by?: string;
  // Occasional alias on older payloads; treated like raised_by when that is missing.
  agent?: string;
  // Dr. Assistant assistant finding or proposed bot change (ab assistant). Missing means a Home decision (ab raise).
  section?: "assistant";
  // Required on section "assistant": which bot it is for, and a short rule/theme. seen and proposed_fix
  // are required unless `fixes` lists each row (id, what was seen, proposed change) as a table.
  rule?: string;
  seen?: string;
  proposed_fix?: string;
  bot?: string;
  fixes?: { id: string; seen: string; proposed: string }[];
  // Optional small SVG diagram on the card (ab raise / ab assistant). Stored and rendered sanitized.
  svg?: string;
  // Optional video on the card (ab raise --video). A /replies/<name>.mp4 URL, never the file bytes.
  video?: string;
  // How much it matters; sorts the Needs you queue. Missing means medium. Set by ab raise or ab priority.
  priority?: Priority;
  // Pinned cards sort above every other card, whatever their priority. Set by ab raise.
  pinned?: boolean;
  created_at: string;
  // Last raise or answer (ISO UTC), set by ab; equals created_at until the card changes. Older cards lack it.
  updated_at?: string;

  // Triage. Required on a new ab raise. Missing on older cards counts as "decision".
  tier?: Tier;
  // Short estimate, e.g. "10 seconds" or "1 minute". Required on a new ab raise.
  estimate?: string;
  // How much work answering this unblocks. Higher sorts first within a tier. Missing means 0.
  unblocks?: number;
  // Stamped SHA this card is about (push OKs). Stale when it no longer matches board.stamps / board.heads.
  sha?: string;
  // Set by `ab carry-cards` (an open engineer-prc review card) or the merge-only carry (src/merge-only-cards.ts, any open card passed only by
  // merge-only commits): the stamped SHA the card was carried to after the stamp moved. Not stale while it matches the stamp.
  carried_sha?: string;
  carried_from?: string;
  carried_at?: string;
  // Ticket or PR grouping key, e.g. "pr:app/206" or "ticket:PROJ-5267".
  group?: string;
  glance?: Glance;
  // Optional one-line light joke, shown muted.
  joke?: string;
  // Shown as a recommendation with its reason; never preselected.
  recommendation?: Recommendation;
  // Optional review draft, hidden behind a toggle. Not shown as a quote wall in the context.
  draft?: string;
  // Set by ab supersede. A superseded card is not an open ask.
  superseded_by?: string;
  stale_reason?: string;
  // Review-finding severity. Low findings collapse under "Small stuff" in a ticket group.
  severity?: "high" | "medium" | "low";
  // Required when the card asks to post, reply, approve, or 👍 on GitHub.
  answers_comment?: AnswersComment;
  // The comment the card replies to, filled by the board for the page.
  original_comment?: OriginalComment;
  // Exact text to post on GitHub, or null when only reacting with 👍 (no text posted).
  post_text?: string | null;
  // The text already on GitHub, when this card would edit or replace that comment. Shown as a diff against post_text.
  current_text?: string;
  post_comments?: PostCommentDraft[];
  // Shown as "You already decided X" when a card repeats an earlier answer.
  already_decided?: AlreadyDecided;
  answer?: Answer;
  // Set by the server on the live board (never stored): a review card whose findings are all settled in the stored
  // board. Answered, whether or not the payload carries the asks or row state that settled them.
  settled?: boolean;
  // Set by the server on an answered card the live board sends as a stub (src/board-view.ts): options, details, diagram and the
  // rest of the context come from /__ab/decision when the card's line opens (useFullDecision).
  detail_deferred?: boolean;
};

export type WaitingItem = { title: string; who: string; link?: string };
// A Planner ticket row is made by the server (src/planner-glance.ts): status is its stage, product_link the recorded product Slack thread.
export type Ticket = {
  id: string; title: string; status: string; link?: string; product_link?: string;
  // Planner view fields (src/planner-glance.ts), absent on other rows.
  /** The ticket's newest open PR (src/ticket-pr-link.ts). */
  pr?: { number: number; link: string; repo?: string; state?: string; ci?: string };
  name?: string; stage?: string; stage_source?: string; received?: boolean; blockers?: string[]; open_cards?: { id: string; title: string }[];
  last_bot_touch?: string | null; stalled?: boolean; stalled_reason?: string | null; linear_state?: string;
  // The Nudge button (src/board-nudge.ts): whom a click wakes, and the last nudge to that bot. nudge is null when nothing waits on a bot.
  nudge?: { bot: string; kind: "nudge" | "start"; emphasized: boolean } | null; nudged_at?: string | null; nudge_ready_at?: string | null; nudge_unanswered?: boolean; noted_at?: string | null;
  // Every bot Eric nudged on this ticket and when (the ledger, src/ticket-events.ts), and its progress strip (src/ticket-progress.ts).
  nudged?: Record<string, string>; progress?: TicketProgress;
};
// Someone else's open PR that involves the user. who says what it waits on ("Your review requested", "Waiting on the author"); link is the PR URL.
export type OtherPR = { title: string; author: string; who: string; link: string };

// One of the user's own open PRs (My PRs). Set by ab mypr.
export type MyPRState = "draft" | "ready" | "approved" | "changes requested";
export type MyPRCI = "passing" | "failing" | "pending" | "none";
export type MyPR = { repo: string; number: number; title: string; link: string; state: MyPRState; ci?: MyPRCI; reviews?: number };

// A drafted review on someone else's PR: the verdict, optional notes, and one inline comment per finding.
// status: pending until the user posts or skips it (ab review-status, or the app after a delivered answer).
export type ReviewSeverity = "high" | "medium" | "low";
export type ReviewCommentStatus = "pending" | "posted" | "skipped";
export type ReviewComment = {
  id: string;
  severity: ReviewSeverity;
  title?: string;
  path: string;
  line: number | null;
  // The story for Eric (what the PR adds, the gap, diagrams). Shown on the board, never posted.
  context?: string;
  // The review comment this row replies to, as the board read it (its card finding's in_reply_to). Absent on a new comment.
  original?: OriginalComment;
  // The only text posted on GitHub: the ask and its suggestion or code.
  body: string;
  status: ReviewCommentStatus;
  // The posted comment on GitHub, once it is posted.
  url?: string;
  // Why the status is what it is, e.g. "Deleted on GitHub at 3:35 PM ET".
  note?: string;
  // Set by the board when he sent a free-text note: waits for the bot's rewrite and is off his turn.
  pending_bot?: { at: string; note: string };
  // Eric's Post / Don't post from either view; the bot then posts it and sets status.
  answered?: ReviewAnswered;
  // The board's own GitHub post for the current answer (src/review-auto-post.ts). failed + for === answered.at means it did not post.
  auto_post?: { state: "posting" | "posted" | "failed" | "holding"; at: string; attempt?: number; for?: string; reason?: string; sha?: string; next_at?: string };
  // The PR head the comment was last drafted against.
  head?: string;
  // The code under the comment changed on a newer PR head: hidden from Eric until QA re-raises or addresses it (hiddenFromEric).
  code_changed?: { head: string; at: string };
};
export type ReviewDraft = {
  repo: string;
  pr: number;
  verdict: string;
  notes?: string;
  // true once every comment the user wants is posted (the row shows Done).
  done?: boolean;
  comments: ReviewComment[];
};

// What an item's chevron (and its focus page) shows beyond the row: a summary, Assistant's full plan, discussion,
// and quick actions. Keyed by item key: ticket:PROJ-2512, pr:app/209, mypr:app/209,
// waiting:<slug of title>, decision:<decision id>. Set by ab detail and ab plan.
// answered (ab already-answered): the owner's own earlier words and where they came from; superseded_by: what replaced it.
// Either one means the question is never asked again.
// asked_at: when ab detail last re-asked it under this id with changed words; only his words after it count.
export type PlanQuestion = { id: string; question: string; body?: string; recommendation?: string; context?: string; answered?: { text: string; source: string; at?: string }; superseded_by?: string; asked_at?: string };
export type DiscussionEntry = { author: string; at?: string; body: string; link?: string };
// A Assistant reply on an item (ab reply), optionally with an image under app/public and a one-click question.
// superseded_by (ab supersede / ab reply --supersedes): a newer question replaced this one; it is never shown as open.
// context (t111u): the short plain-words paragraph shown right above the options.
export type ReplyQuestion = {
  id: string;
  text: string;
  context?: string;
  suggestion?: string;
  options: { id: string; label: string }[];
  superseded_by?: string;
  answers_comment?: AnswersComment;
  original_comment?: OriginalComment;
  post_text?: string | null;
  current_text?: string;
  post_comments?: PostCommentDraft[];
  already_decided?: AlreadyDecided;
};
// status (ab reply --status): what happens next. working | done | passed:assistant | passed:ops | waiting:<who>.
// A reply with no question is never something the owner must act on; a status never closes unanswered questions.
// bot: which bot wrote it (ab reply stores it on every new reply; older replies may lack it).
export type ThreadEntry = { at: string; from: "bot"; bot?: string; text: string; image?: string; image_alt?: string; video?: string; question?: ReplyQuestion; status?: string; progress?: string };

// What the owner'sent from the board (ab ask, recorded by the /__ab/webhook forwarder): a note, an answer, a click, his
// own words, or a review action. reply_to is the thread question it answers; ref the review comment it acts on.
export type Ask = {
  id: string;
  at: string;
  item_key: string;
  label: string;
  link?: string;
  kind: "note" | "answer" | "custom" | "click" | "review" | "revise";
  text: string;
  // The check state the server derives: sent (saved), delivered (the wake webhook took it), read (the assistant ran ab on the item).
  status?: "sent" | "delivered" | "read";
  reply_to?: string;
  ref?: string;
  // The bot this was sent to.
  to_bot?: string;
};

export type ItemDetail = {
  // Assistant's replies on this item, oldest first.
  thread?: ThreadEntry[];
  // The full ticket as Markdown (title, description, acceptance criteria, key comments, links, parent and
  // related), shown first; then the plain-words summary; then questions and the plan. ab ticket fills both.
  ticket?: string;
  ticket_file?: string;
  plain?: string;
  // Filled by ab mypr / ab gh-refresh from gh: what failed in CI (Markdown), and for a PR with changes requested,
  // who asked and their open comments (review_facts) and the scope (review_scope). review_sig changes when new
  // review activity lands; the assistant writes review_plain and review_questions with review_brief_sig = review_sig.
  ci_report?: string;
  review_facts?: string;
  review_scope?: string;
  review_sig?: string;
  review_plain?: string;
  review_questions?: string;
  review_brief_sig?: string;
  // A fact from gh: "ready" means checks on the latest commit passed and no review threads or
  // change requests are open; "approved" means GitHub's reviewDecision is APPROVED. itemStatus
  // decides whether "ready" is Needs you (a review request still waiting on a draft is not).
  approval?: "ready" | "approved";
  summary?: string;
  plan?: string;
  plan_file?: string;
  discussion?: DiscussionEntry[];
  // Quick action labels; each sends the label to the assistant as a message on the item.
  actions?: string[];
  // Open questions from the plan's section 6, each with the recommended answer (ab plan fills these).
  questions?: PlanQuestion[];
  updated_at?: string;
};

export type BoardNotification = {
  id: number;
  bot: string;
  text: string;
  next_update?: string | null;
  link?: string | null;
  // ab say: the first sentence of the text, shown as the title line; the link is then the statement's ref (an https link or a card id).
  title?: string | null;
  created_at: string;
  cleared_at?: string | null;
};

export type BotStatus = {
  bot: string;
  state: "working" | "idle";
  current: { title: string; link: string | null; kind: "card" | "pr"; since: string } | null;
  last_wake: string | null;
  last_write: { kind: "card" | "notice" | "reply"; id: string; title: string; at: string; link: string | null } | null;
  /** Live Claude runs for this bot (src/live-work.ts); present only while one is running. A bot with runs is working. */
  live?: LiveRunInfo[];
  // PRs handed to the bot that no live run is on yet (src/live-work.ts handedItems): the "Handed to Engineer" pill.
  handed?: HandedItem[];
};

export type TaskState = "you" | "working" | "ci" | "reviewer" | "stuck" | "done";
export type TaskRow = {
  id: string; state: TaskState; bot: BoardBot; ref: string | null; title: string; link: string | null; draft?: boolean;
  progress: string | null; next: { who: string; label: string } | null; at: string | null;
  nudged_at?: string | null;
  /** What the bot is doing on this PR right now (src/live-work.ts). */
  live_work?: LiveWork;
  /** A php-check job running or queued for this row (src/php-check-queue.ts). */
  php_check?: PhpCheckChip;
  /** The PR-watcher-down row only: events waiting for the next Engineer wake. */
  unsent?: number | null;
};

export type Board = {
  updated_at: string;
  decisions: Decision[];
  // parked is a retired key: always empty, kept optional so older files still load. Parked things are decisions now.
  // others is optional so older files still load; missing means [].
  // mine (My PRs) is optional so older files still load; missing means [].
  // the owner's side of the conversation, oldest first.
  asks?: Ask[];
  // Whether the server has a wake webhook right now; re-read on every live refresh (the page-load value can be stale).
  webhook_configured?: boolean;
  // Uncleared status notes from the bots (ab notify). Never mixed into Conversation and never part of the red-dot count.
  notifications?: BoardNotification[];
  // General notes on the Notes tab (ab note). Not cards: never your turn, never in a badge or the favicon. Dismissed ones carry cleared_at (the latest few, for Restore).
  page_notes?: PageNote[];
  // Eric's flag / collapse state for each note's sub-cards (one per top-level bullet), note id -> item key. Only non-default items. Optional so older payloads still load.
  note_items?: NoteItemsState;
  // One in-flight line per board bot (src/bot-status.ts). Optional so older payloads still load.
  bot_status?: BotStatus[];
  // The pinned bot task table on Home (src/task-table.ts), derived on read. Optional so older payloads still load.
  task_table?: TaskRow[];
  // Set while the PR watcher has not synced for over ten minutes (src/board-view.ts watcherDownOf); drives the red banner.
  watcher_down?: WatcherDown;
  // The php-check jobs running or queued right now (src/php-check-queue.ts); absent when there are none. Drives the strip under the In flight pills.
  php_check_queue?: PhpCheckQueue;
  /** The boxq queue (src/boxq-queue.ts): running and queued heavy host-side jobs; absent when idle. */
  boxq_queue?: BoxqQueue;
  // Fetch status of the server's own GitHub / Linear pulls behind My tickets, My PRs and Others' PRs.
  feed?: { fetched_at?: string; github?: { ok: boolean; login?: string | null; error?: string | null }; linear?: { ok: boolean; configured: boolean; error?: string | null } } | null;
  // ab wipe: when the board was emptied. Local history from before it is not shown or re-sent.
  reset_at?: string;
  // Short summaries of ticket keys, shown next to the first mention of a key in any board text (ab ticket-summaries).
  ticket_summaries?: Record<string, string>;
  glance: { waiting: WaitingItem[]; tickets: Ticket[]; planner?: Ticket[]; planner_linear?: boolean; others?: OtherPR[]; mine?: MyPR[]; parked?: never[] };
  // Drafted reviews for PRs in others, matched by repo and number. Optional; missing means none.
  reviews?: ReviewDraft[];
  // Extra detail per item, by item key (see ItemDetail). Optional; missing means none.
  details?: Record<string, ItemDetail>;

  // Latest Assistant-stamped SHA, and last known GitHub head, per group key. Used to mark push cards stale.
  stamps?: Record<string, string>;
  heads?: Record<string, string>;
  // Concise ticket briefs (never a raw ticket dump), keyed by group.
  briefs?: Record<string, TicketBrief>;
};


// Project tab (data in ./project.ts). Counts leave out duplicate and canceled tickets;
// left includes in_progress, so done + left = total. title is the tab's label and heading.
export type ProjectCounts = { done: number; in_progress: number; left: number; total: number };
export type ProjectMilestone = ProjectCounts & { key: string; id: string; title: string; url: string };
export type Project = {
  title: string;
  updated_at: string;
  parent: { id: string; url: string };
  milestones: ProjectMilestone[];
};

// A ticket's progress strip (src/ticket-progress.ts) and one event of its ledger (src/ticket-events.ts, GET /__ab/tickets/:id/events).
export type ProgressStep = { key: string; label: string; state: "done" | "current" | "pending" | "unknown"; at: string | null; elapsed_ms?: number | null; marks: { label: string; at: string }[] };
export type TicketProgress = { steps: ProgressStep[]; current: string | null };
export type TicketEvent = { id: number; ticket: string; bot: string | null; kind: string; at: string; detail: Record<string, any> };
