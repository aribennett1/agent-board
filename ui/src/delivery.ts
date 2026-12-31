import { githubDraftOf } from "./cardLifecycle";
import { postText } from "./entities";
import type { Board, Choice, Decision } from "./data/types";
import type { MessagePayload } from "./messages";
import { createOutbox, NOTIFICATIONS_CLEAR_PATH, idbStore, type Outbox, type OutboxItem, type OutboxKind, type OutboxStore, type SendOutcome } from "./outbox";

// App answers live in localStorage under this key until the board file records an answer for the decision.
export const STORAGE_KEY = "action-board:app-answers";
// Vite dev-server route (see vite.config.ts) that forwards the payload server-side when CORS blocks the browser.
export const FALLBACK_PATH = "/__ab/webhook";
// Vite dev-server route that appends one line per POST attempt to app/.delivery-log.jsonl.
export const DELIVERY_LOG_PATH = "/__ab/delivery-log";
// Vite dev-server route that clears a card from board.ts through `ab clear` (CLEAR_ROUTE in vite.config.ts).
// The app calls it only after the decision.not_relevant webhook got a 2xx.
export const CLEAR_PATH = "/__ab/clear";
// One delivery cycle: three tries, waiting this long before each.
export const RETRY_DELAYS_MS = [0, 500, 1500];
// "Message <assistant>" notes live here, separate from answers and never dropped because of board contents.
export const MESSAGES_KEY = "action-board:messages";
// Delivered notes beyond this many are dropped, oldest first; undelivered ones are always kept.
export const MESSAGE_RETENTION = 200;
// The old localStorage queue of review answers and revise notes. Read once to move what is in it into the outbox
// (src/outbox.ts, IndexedDB), then removed.
export const QUEUE_KEY = "action-board:offline-queue";
const TIMEOUT_MS = 15000;

// the owner's side of the conversation is stored in the board. The dev server's webhook fallback records it; a send
// that went straight to the webhook is recorded here through /__ab/ask. Never fails; never under tests.
export const ASK_PATH = "/__ab/ask";
/** @no-example POSTs to the board server's /__ab/ask route; replayAsks shows the order it is called in. */
export function recordAsk(body: string): Promise<void> {
  if (import.meta.env.MODE === "test" || typeof fetch !== "function") return Promise.resolve();
  return fetch(ASK_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body }).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * What a page load re-sends to /__ab/ask, from this browser's delivered messages and answers: only what the live board may be
 * missing. A message whose ask the board shows is not re-sent. An answer is re-sent only while its card is on the board and
 * either has no answer (the board missed storing it: the re-send heals the card, GB-340) or has no stored ask. An answer on a
 * card that left the board (done, cleared, archived) and anything from before ab wipe (board.reset_at) is not re-sent.
 *
 * @example
 * ```ts
 * import { asksToReplay } from '../../src/ui-modules.ts'
 * const msg = (id: string) => ({ status: 'delivered', payload: { event: 'item.message', message_id: id, text: 'hi', sent_at: '2026-12-01T00:00:00Z' } })
 * const ans = (id: string) => ({ status: 'delivered', payload: { event: 'decision.answered', decision_id: id, answer: 'a', answer_label: 'A', answered_at: '2026-12-01T00:00:00Z' } })
 * const board = { decisions: [{ id: 'open' }, { id: 'done', answer: { answer: 'a' } }], asks: [{ id: 'm-stored' }, { id: 'done:answer' }] }
 * const sent = asksToReplay({ 'm-stored': msg('m-stored'), 'm-new': msg('m-new') }, { open: ans('open'), done: ans('done'), gone: ans('gone') }, board)
 * assert.deepEqual(sent.map((b: string) => JSON.parse(b)).map((p: any) => p.message_id ?? p.decision_id), ['m-new', 'open'])
 * assert.deepEqual(asksToReplay({ m: msg('m') }, { open: ans('open') }, { ...board, reset_at: '2026-12-02T00:00:00Z' }), [])
 * ```
 */
export function asksToReplay(messages: AppMessages, answers: AppAnswers, board: Board): string[] {
  const stored = new Set((board.asks ?? []).map((a) => a.id));
  const cards = new Map(board.decisions.map((d) => [d.id, d]));
  const wiped = (at: unknown) => Boolean(board.reset_at) && typeof at === "string" && at <= String(board.reset_at);
  const out: string[] = [];
  for (const r of Object.values(messages)) {
    const p = r?.payload;
    if (r?.status !== "delivered" || !p?.message_id || stored.has(p.message_id) || wiped(p.sent_at)) continue;
    out.push(JSON.stringify(p));
  }
  for (const r of Object.values(answers)) {
    const p = r?.payload;
    if (r?.status !== "delivered" || !p?.decision_id || wiped(p.answered_at)) continue;
    const d = cards.get(p.decision_id);
    if (!d || (d.answer && stored.has(`${d.id}:answer`))) continue;
    out.push(JSON.stringify(p));
  }
  return out;
}

/**
 * Sends each body to /__ab/ask one after another (never in parallel), so a page load cannot flood the board's write lock.
 *
 * @example
 * ```ts
 * import { replayAsks } from '../../src/ui-modules.ts'
 * let inFlight = 0, most = 0
 * const sent: string[] = []
 * const send = async (b: string) => { most = Math.max(most, ++inFlight); await new Promise((r) => setTimeout(r, 2)); sent.push(b); inFlight-- }
 * return replayAsks(['a', 'b', 'c'], send).then(() => { assert.deepEqual(sent, ['a', 'b', 'c']); assert.equal(most, 1) })
 * ```
 */
export async function replayAsks(bodies: string[], send: (body: string) => Promise<void> = recordAsk): Promise<void> {
  for (const b of bodies) await send(b).catch(() => undefined);
}

export type WebhookPayload = {
  event: "decision.answered";
  decision_id: string;
  card_ref: string | null;
  question: string;
} & Choice & {
  answered_by: "app";
  answered_at: string;
  // The bot the answer is sent to (the card's author, or the one picked beside the send button).
  to_bot?: string;
  // Draft cards (Slack and GitHub comments): "send" has the board post this text once; "decline" means do not post; "revise" means do not post,
  // rewrite the draft from his note (text, verbatim) and re-raise the same card. A revise is never a final answer.
  action?: DraftAction;
  text?: string;
};

// "Explain this better" on a card: asks the assistant to reword the decision. Never stored and never answers it.
export type ClarifyPayload = {
  event: "decision.clarify";
  decision_id: string;
  question: string;
  context: string;
  clicked_at: string;
};

// "Not relevant anymore" on a card: tells the assistant the decision no longer matters; the app then clears it
// through /__ab/clear. Never stored and never answers it.
export type NotRelevantPayload = {
  event: "decision.not_relevant";
  decision_id: string;
  question: string;
  cleared_at: string;
};

// A drafted review comment answered on the Reviews table: post it (as drafted, or with edited text), skip it,
// or leave a note (instructions or tweaks). comment_id "pr" is the per-PR notes box. Never stored.
export type ReviewAction = "post" | "skip" | "note";
export type ReviewPayload = {
  event: "review.answer";
  // Not sent in the body: the outbox's id for a click travels in the X-Client-Id header (src/outbox.ts).
  client_id?: string;
  // review:<repo>#<pr>:<comment_id>, or <card_id>:<finding> for an ops review card finding.
  decision_id: string;
  // ops review card id, when this answer is one finding on that card.
  card_id?: string;
  // Finding number on that card (absent for comment_id "all" or a Reviews-tab comment).
  finding?: number;
  repo: string;
  pr: number;
  pr_link?: string;
  comment_id: string;
  action: ReviewAction;
  // Post: the text left in the field (edited: true when it differs from the stored draft). Note: the user's note.
  text?: string;
  edited?: boolean;
  // The drafted comment the action refers to (absent for the per-PR box).
  severity?: string;
  path?: string;
  line?: number | null;
  body?: string;
  answered_at: string;
};

// What the user picked in the app: one option id, several option ids (multiSelect), their own text,
// or Send / Post / Don't send / revise on a draft card. Send: the text is whatever they left in the preview. Revise: the text is
// their note telling the bot what to change; nothing is posted and the card stays open until the bot redrafts.
export type DraftAction = "send" | "decline" | "revise";
export type DraftChoice = { action: "send"; text: string } | { action: "decline" } | { action: "revise"; text: string };
export type AppChoice = string | string[] | { custom: string } | DraftChoice;

export function isDraftChoice(pick: AppChoice): pick is DraftChoice {
  return typeof pick === "object" && !Array.isArray(pick) && "action" in pick;
}

/** A revise note on a draft card: delivered to the bot but never stored as an answer (the card stays open). */
export function isReviseChoice(pick: AppChoice): pick is { action: "revise"; text: string } {
  return isDraftChoice(pick) && pick.action === "revise";
}

// A Post on a review comment carries the text left in its field; it is "edited" when that differs from the stored draft.
// Both review surfaces (the card's findings and the Reviews tab) decide it here.
export const isEditedPost = (stored: string, text?: string): boolean => text !== undefined && postText(text) !== postText(stored);

export const REVISE_LABEL = "Revise the draft (don't send)";

// Every card takes a free-form answer now (the owner, Nov 24); allowCustom is kept in the type only for old files.
const customAllowed = (_d: Decision) => true;

// Turns an app pick into the answer fields, validated against the decision. Throws on anything invalid.
export function toChoice(decision: Decision, pick: AppChoice): Choice {
  if (isDraftChoice(pick)) {
    // Which words: a GitHub comment card says Post / Don't post, a Slack draft says Send / Don't send.
    const github = githubDraftOf(decision) !== null;
    if (pick.action === "decline") return { answer: "decline", answer_label: github ? "Don't post" : "Don't send" };
    if (pick.action === "revise") {
      if (!pick.text.trim()) throw new Error("Revise note is blank");
      return { answer: "revise", answer_label: REVISE_LABEL };
    }
    const text = pick.text.trim();
    if (!text) throw new Error(github ? "Comment is blank" : "Slack message is blank");
    return { answer: "send", answer_label: github ? "Post to GitHub" : "Send to Slack" };
  }
  if (typeof pick === "object" && !Array.isArray(pick)) {
    if (!customAllowed(decision)) throw new Error(`Custom answers are off for ${decision.id}`);
    const text = pick.custom.trim();
    if (!text) throw new Error("Custom answer is blank");
    return { answer: "custom", answer_label: text, custom_text: text };
  }
  const ids = Array.isArray(pick) ? pick : [pick];
  for (const id of ids) {
    if (!decision.options.some((o) => o.id === id)) throw new Error(`Unknown option ${id} for ${decision.id}`);
  }
  if (decision.multiSelect) {
    if (!Array.isArray(pick)) throw new Error(`${decision.id} is multi-select; pass a list of option ids`);
    const picked = decision.options.filter((o) => ids.includes(o.id));
    if (picked.length === 0) throw new Error(`Pick at least one option for ${decision.id}`);
    return { answer: picked.map((o) => o.id), answer_label: picked.map((o) => o.label) };
  }
  if (Array.isArray(pick)) throw new Error(`${decision.id} is single-select; pass one option id`);
  const option = decision.options.find((o) => o.id === pick)!;
  return { answer: option.id, answer_label: option.label };
}

// Short text for the toast and the "already answered" messages.
export function choiceText(choice: Choice): string {
  return Array.isArray(choice.answer_label) ? choice.answer_label.join(", ") : choice.answer_label;
}

export type DeliveryStatus = "pending" | "delivered" | "failed";

// One stored webhook delivery. Answers and messages use the same record shape under different keys.
export type DeliveryRecord<P> = {
  payload: P;
  status: DeliveryStatus;
  attempts: number;
  last_http: number | null;
  last_at: string | null;
};

export type AppAnswerRecord = DeliveryRecord<WebhookPayload>;
export type AppAnswers = Record<string, AppAnswerRecord>;

// Keyed by message_id.
export type MessageRecord = DeliveryRecord<MessagePayload>;
export type AppMessages = Record<string, MessageRecord>;

export type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;

export type DeliveryVia = "direct" | "fallback";

type Outcome = {
  http: number | null;
  via: DeliveryVia | null;
  attempt: number;
  status: "delivered" | "failed" | "retrying";
  at: string;
};

// One POST attempt, as written to the delivery log. Never carries the webhook URL, auth or message text.
export type AnswerReport = {
  event: "decision.answered";
  decision_id: string;
  answer: Choice["answer"];
  answer_label: Choice["answer_label"];
} & Outcome;
export type MessageReport = {
  event: "item.message";
  message_id: string;
  item_id: string;
  item_section: string;
} & Outcome;
export type ClarifyReport = {
  event: "decision.clarify";
  decision_id: string;
} & Outcome;
export type ReviewReport = {
  event: "review.answer";
  decision_id: string;
} & Outcome;
export type NotRelevantReport = {
  event: "decision.not_relevant";
  decision_id: string;
} & Outcome;
export type DeliveryReport = AnswerReport | MessageReport | ClarifyReport | NotRelevantReport | ReviewReport;

// How a clarify (or not relevant) request ended: ok means a 2xx from the receiver within one retry cycle.
// offline: the board itself was unreachable (nothing was sent). queued: the request is in the outbox and goes out on reconnect.
export type ClarifyResult = { ok: boolean; http: number | null; via: DeliveryVia; offline?: boolean; queued?: boolean; /** The server said the card is closed (409). */ closed?: boolean };
export type NotRelevantResult = ClarifyResult;

export type DeliveryReporter = (report: DeliveryReport) => unknown;

// Fire-and-forget POST to the dev-server delivery log; outside the dev server it just fails quietly.
export function logReporter(fetchFn: typeof fetch, url = DELIVERY_LOG_PATH): DeliveryReporter {
  return (report) =>
    fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(report) }).catch(
      () => undefined,
    );
}

export type DeliveryDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  storage: KeyValueStorage;
  /** False while the server has no webhook: answers and messages stay pending. Default true. A function is read on every send. */
  enabled?: boolean | (() => boolean);
  fallbackUrl: string;
  now?: () => Date;
  delaysMs?: number[];
  onChange?: (answers: AppAnswers) => void;
  onMessagesChange?: (messages: AppMessages) => void;
  /** Where the outbox keeps its items. Default: IndexedDB (memory when the browser has none). */
  outboxStore?: OutboxStore;
  uuid?: () => string;
  // Called once after every POST attempt. Defaults to logReporter(fetch).
  report?: DeliveryReporter;
  // Told whether the board answered each POST (false: network error, timeout or a proxy 5xx).
  onReach?: (ok: boolean) => void;
};

export function buildPayload(decision: Decision, pick: AppChoice, now: Date, toBot?: string): WebhookPayload {
  const choice = toChoice(decision, pick);
  return {
    event: "decision.answered",
    decision_id: decision.id,
    card_ref: decision.card_ref ?? null,
    question: decision.question,
    answer: choice.answer,
    answer_label: choice.answer_label,
    answered_by: "app",
    answered_at: now.toISOString(),
    ...("custom_text" in choice ? { custom_text: choice.custom_text } : {}),
    ...(isDraftChoice(pick) ? { action: pick.action, ...(pick.action !== "decline" ? { text: pick.text.trim() } : {}) } : {}),
    ...(toBot ? { to_bot: toBot } : {}),
  } as WebhookPayload;
}

export function buildClarifyPayload(decision: Decision, now: Date): ClarifyPayload {
  return {
    event: "decision.clarify",
    decision_id: decision.id,
    question: decision.question,
    context: decision.context ?? "",
    clicked_at: now.toISOString(),
  };
}

export function buildNotRelevantPayload(decision: Decision, now: Date): NotRelevantPayload {
  return {
    event: "decision.not_relevant",
    decision_id: decision.id,
    question: decision.question,
    cleared_at: now.toISOString(),
  };
}

// A 4xx is a rejection: retrying cannot help, so the record stays failed and is never sent again. 408 and 429 say try later.
const isRejected = (http: number | null) => http !== null && http >= 400 && http < 500 && http !== 408 && http !== 429;

function loadRecords<R>(storage: KeyValueStorage, key: string): Record<string, R> {
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function loadAnswers(storage: KeyValueStorage): AppAnswers {
  return loadRecords<AppAnswerRecord>(storage, STORAGE_KEY);
}

export function saveAnswers(storage: KeyValueStorage, answers: AppAnswers): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(answers));
}

export function loadMessages(storage: KeyValueStorage): AppMessages {
  return loadRecords<MessageRecord>(storage, MESSAGES_KEY);
}

export function saveMessages(storage: KeyValueStorage, messages: AppMessages): void {
  storage.setItem(MESSAGES_KEY, JSON.stringify(messages));
}

// Drops local entries the file has taken over: the file answered the decision, or the decision is gone
// from the file and its webhook already went out.
export function reconcile(answers: AppAnswers, board: Board): AppAnswers {
  const byId = new Map(board.decisions.map((d) => [d.id, d]));
  const kept: AppAnswers = {};
  for (const [id, rec] of Object.entries(answers)) {
    const d = byId.get(id);
    if (d?.answer) continue;
    if (!d && rec.status === "delivered") continue;
    kept[id] = rec;
  }
  return kept;
}

// Keeps at most `max` messages by dropping the oldest delivered ones. Undelivered messages are never dropped.
export function pruneMessages(messages: AppMessages, max = MESSAGE_RETENTION): AppMessages {
  const entries = Object.entries(messages);
  const excess = entries.length - max;
  if (excess <= 0) return messages;
  const sentAt = (r: MessageRecord) => String(r?.payload?.sent_at ?? "");
  const drop = new Set(
    entries
      .filter(([, r]) => r?.status === "delivered")
      .sort(([, a], [, b]) => (sentAt(a) < sentAt(b) ? -1 : sentAt(a) > sentAt(b) ? 1 : 0))
      .slice(0, excess)
      .map(([id]) => id),
  );
  return Object.fromEntries(entries.filter(([id]) => !drop.has(id)));
}

// Header marker text, or null when there is nothing to report.
export function deliveryMarker(answers: Record<string, { status: DeliveryStatus }>, webhookConfigured: boolean, offline = false): string | null {
  const recs = Object.values(answers);
  const queued = recs.filter((r) => r.status === "pending").length;
  if (offline && webhookConfigured && queued) return `${queued} ${queued === 1 ? "answer" : "answers"} queued, will send when back`;
  if (!webhookConfigured) {
    return recs.some((r) => r.status !== "delivered") ? "Webhook not set up (AGENT_BOARD_WEBHOOK_URL)" : null;
  }
  const failed = recs.filter((r) => r.status === "failed").length;
  if (failed === 0) return null;
  return `${failed} ${failed === 1 ? "answer" : "answers"} not delivered`;
}

export function createDelivery(deps: DeliveryDeps) {
  const now = deps.now ?? (() => new Date());
  const delays = deps.delaysMs ?? RETRY_DELAYS_MS;
  const reporter = deps.report ?? logReporter(deps.fetch);
  const enabled = () => (typeof deps.enabled === "function" ? deps.enabled() : deps.enabled) !== false;

  // Observability only: errors are swallowed so reporting can never affect delivery.
  function report(entry: DeliveryReport) {
    try {
      void Promise.resolve(reporter(entry)).catch(() => undefined);
    } catch {
      // ignored
    }
  }

  // One POST, always through the server, which holds the webhook URL and auth and forwards it.
  // Returns the receiver's HTTP status (null if it never answered).
  // offline: the board never answered (error, timeout, or a proxy's non-JSON 5xx). A 4xx is a rejection, kept as http.
  // closed: the board refused the write because its card is closed (409 card_closed; only an older server does).
  async function post(body: string, clientId?: string): Promise<{ http: number | null; via: DeliveryVia; offline: boolean; closed: boolean; reason: string | null }> {
    try {
      const res = await deps.fetch(deps.fallbackUrl, {
        method: "POST",
        // The client id travels in a header, so the body the assistant is sent stays exactly what he wrote.
        headers: { "Content-Type": "application/json", ...(clientId ? { "X-Client-Id": clientId } : {}) },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = await res.json().catch(() => null);
      const offline = data === null && res.status >= 500;
      deps.onReach?.(!offline);
      const http = typeof data?.status === "number" ? data.status : res.status >= 400 && res.status < 500 ? res.status : null;
      return { http, via: "fallback", offline, closed: res.status === 409 && data?.error === "card_closed", reason: typeof data?.message === "string" ? data.message : null };
    } catch {
      deps.onReach?.(false);
      return { http: null, via: "fallback", offline: true, closed: false, reason: null };
    }
  }

  // The answers and messages stored in localStorage are what the cards read (this browser's own record of what he said);
  // the outbox is what sends them. Every outcome is copied onto the record.
  type Rec<P> = DeliveryRecord<P>;
  function recordStore<P>(load: () => Record<string, Rec<P>>, save: (r: Record<string, Rec<P>>) => void, onChange: ((r: Record<string, Rec<P>>) => void) | undefined) {
    const write = (recs: Record<string, Rec<P>>) => {
      save(recs);
      onChange?.(recs);
    };
    return {
      load,
      write,
      update(id: string, fn: (rec: Rec<P>) => Rec<P>) {
        const recs = load();
        if (recs[id]) write({ ...recs, [id]: fn(recs[id]) });
      },
    };
  }
  const answers = recordStore<WebhookPayload>(() => loadAnswers(deps.storage), (r) => saveAnswers(deps.storage, r), deps.onChange);
  const messages = recordStore<MessagePayload>(() => loadMessages(deps.storage), (r) => saveMessages(deps.storage, r), deps.onMessagesChange);

  const describe = (item: OutboxItem): DeliveryReport =>
    item.kind === "message"
      ? ({ event: "item.message", message_id: item.key, item_id: String((item.payload as MessagePayload).item_id), item_section: String((item.payload as MessagePayload).item_section) } as MessageReport)
      : item.kind === "review"
        ? ({ event: "review.answer", decision_id: item.key } as ReviewReport)
        : ({ event: "decision.answered", decision_id: item.key, answer: (item.payload as WebhookPayload).answer, answer_label: (item.payload as WebhookPayload).answer_label } as AnswerReport);

  // A notification dismissal goes to the board's own clear route, never the webhook, so it does not need the webhook enabled.
  // It is not reported to the delivery log. offline (error, timeout, non-JSON 5xx): stays queued. 2xx: sent. 4xx: rejected.
  async function sendDismiss(item: OutboxItem): Promise<SendOutcome> {
    try {
      const res = await deps.fetch(NOTIFICATIONS_CLEAR_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": item.id },
        body: JSON.stringify(item.payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = await res.json().catch(() => null);
      const offline = data === null && res.status >= 500;
      deps.onReach?.(!offline);
      if (offline) return { kind: "offline" };
      if (res.status >= 200 && res.status < 300) return { kind: "sent", http: res.status };
      if (res.status >= 400 && res.status < 500) return { kind: "rejected", http: res.status };
      return { kind: "retry", http: res.status };
    } catch {
      deps.onReach?.(false);
      return { kind: "offline" };
    }
  }

  // One outbox item, sent with the shared retry cycle. offline: nothing reached the board. Anything that is not a 2xx,
  // a rejection or a closed card is tried again on the next flush (answers and notes) or ends as failed (review answers).
  async function sendItem(item: OutboxItem): Promise<SendOutcome> {
    if (item.kind === "dismiss") return sendDismiss(item);
    const isRecord = item.kind === "answer" || item.kind === "message";
    const update = (fn: (rec: Rec<any>) => Rec<any>) => (item.kind === "answer" ? answers : item.kind === "message" ? messages : null)?.update(item.key, fn);
    if (isRecord && !enabled()) return { kind: "retry", http: null }; // no webhook yet: stays queued, nothing is sent
    const body = JSON.stringify(item.payload);
    let http: number | null = null;
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await deps.sleep(delays[i]);
      const r = await post(body, item.id);
      if (r.offline) return { kind: "offline" };
      http = r.http;
      const ok = http !== null && http >= 200 && http < 300;
      const rejected = r.closed || isRejected(http);
      const last = i === delays.length - 1 || rejected;
      const at = now().toISOString();
      let attempt = item.attempts + 1;
      update((rec) => {
        attempt = rec.attempts + 1;
        return { ...rec, attempts: attempt, last_http: http, last_at: at, status: ok ? "delivered" : last ? "failed" : rec.status };
      });
      report({ ...describe(item), http, via: r.via, attempt, status: ok ? "delivered" : last ? "failed" : "retrying", at } as DeliveryReport);
      if (ok) return { kind: "sent", http };
      if (r.closed) return { kind: "closed", http: 409 };
      if (rejected) return { kind: "rejected", http, reason: r.reason };
    }
    return isRecord ? { kind: "retry", http } : { kind: "rejected", http };
  }

  const box: Outbox = createOutbox({ store: deps.outboxStore ?? idbStore(), send: sendItem, now: deps.now, uuid: deps.uuid });

  const queuedItem = (kind: OutboxKind, key: string) => box.items().find((i) => i.kind === kind && i.key === key && i.state === "queued");

  // Puts a stored record in the outbox if it is not there (records from before the outbox, or from another page load).
  // One at a time, so two callers asking for the same record cannot both find it missing.
  let chain: Promise<unknown> = Promise.resolve();
  const ensureQueued = (kind: "answer" | "message", key: string, payload: WebhookPayload | MessagePayload): Promise<void> => {
    const run = chain.then(() => addIfMissing(kind, key, payload));
    chain = run.catch(() => undefined);
    return run;
  };
  async function addIfMissing(kind: "answer" | "message", key: string, payload: WebhookPayload | MessagePayload) {
    await box.load();
    if (kind === "message" ? box.items().some((i) => i.kind === kind && i.key === key) : queuedItem(kind, key)) return;
    const p = payload as unknown as Record<string, string>;
    await box.enqueue({ kind, key, label: kind === "message" ? p.text : p.question, payload: payload as unknown as Record<string, unknown>, clicked_at: p.answered_at ?? p.sent_at });
  }

  // Stores a new app answer as pending, puts it in the outbox, then sends what is queued.
  async function answer(payload: WebhookPayload): Promise<void> {
    // A revise note is not an answer: storing it would close the card here. It goes through the outbox unstored.
    if (payload.action === "revise") return void (await sendQueued(payload, "revise"));
    answers.write({
      ...loadAnswers(deps.storage),
      [payload.decision_id]: { payload, status: "pending", attempts: 0, last_http: null, last_at: null },
    });
    await box.enqueue({ kind: "answer", key: payload.decision_id, label: payload.question, payload: payload as unknown as Record<string, unknown>, clicked_at: payload.answered_at });
    return box.flush();
  }

  // Moves the old localStorage review queue into the outbox, once.
  async function adoptOldQueue() {
    let old: { payload: ReviewPayload | WebhookPayload }[] = [];
    try {
      const q = JSON.parse(deps.storage.getItem(QUEUE_KEY) ?? "[]");
      old = Array.isArray(q) ? q : [];
    } catch {
      old = [];
    }
    if (!old.length) return;
    deps.storage.setItem(QUEUE_KEY, "[]");
    for (const { payload } of old) {
      if (!payload || typeof payload !== "object") continue;
      const kind: OutboxKind = payload.event === "review.answer" ? "review" : "revise";
      await box.enqueue({ kind, key: payload.decision_id, label: describeLabel(payload), payload: payload as unknown as Record<string, unknown>, clicked_at: (payload as ReviewPayload).answered_at });
    }
  }
  const describeLabel = (p: ReviewPayload | WebhookPayload) => (p.event === "review.answer" ? `${p.repo} #${p.pr}` : p.question);

  // Drops answers the file has taken over (and their queued sends), then sends everything still pending or failed.
  async function deliverPending(board: Board): Promise<void> {
    const before = loadAnswers(deps.storage);
    const recs = reconcile(before, board);
    if (Object.keys(recs).length !== Object.keys(before).length) {
      answers.write(recs);
      await box.load();
      for (const id of Object.keys(before)) if (!recs[id]) for (const i of box.items()) if (i.kind === "answer" && i.key === id && i.state === "queued") await box.dismiss(i.id);
    }
    for (const [id, r] of Object.entries(recs)) if (r.status !== "delivered" && !isRejected(r.last_http)) await ensureQueued("answer", id, r.payload);
    await adoptOldQueue();
    await box.flush();
  }

  // Stores a new message as pending (once per message_id), puts it in the outbox, then sends what is queued.
  async function message(payload: MessagePayload): Promise<void> {
    const recs = loadMessages(deps.storage);
    if (!recs[payload.message_id]) {
      messages.write(
        pruneMessages({ ...recs, [payload.message_id]: { payload, status: "pending", attempts: 0, last_http: null, last_at: null } }),
      );
    }
    await ensureQueued("message", payload.message_id, payload);
    return box.flush();
  }

  // Sends every message still pending or failed. Messages are never dropped because of board contents.
  async function deliverPendingMessages(): Promise<void> {
    for (const [id, r] of Object.entries(loadMessages(deps.storage))) if (r && r.status !== "delivered" && r.payload && !isRejected(r.last_http)) await ensureQueued("message", id, r.payload);
    await box.flush();
  }

  async function deliverMessage(id: string): Promise<void> {
    const r = loadMessages(deps.storage)[id];
    if (r && r.status !== "delivered" && r.payload && !isRejected(r.last_http)) await ensureQueued("message", id, r.payload);
    await box.flush();
  }

  async function deliver(id: string): Promise<void> {
    const r = loadAnswers(deps.storage)[id];
    if (r && r.status !== "delivered" && !isRejected(r.last_http)) await ensureQueued("answer", id, r.payload);
    await box.flush();
  }

  // Sends one unstored request with the shared retry cycle and resolves with how it ended.
  // Each attempt is reported with the event and decision id only, never the question or context text.
  async function sendOnce(payload: ClarifyPayload | NotRelevantPayload): Promise<ClarifyResult> {
    const body = JSON.stringify(payload);
    let result: ClarifyResult = { ok: false, http: null, via: "direct" };
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await deps.sleep(delays[i]);
      const { http, via, offline } = await post(body);
      if (offline) return { ok: false, http: null, via, offline: true };
      const ok = http !== null && http >= 200 && http < 300;
      const last = i === delays.length - 1 || isRejected(http);
      result = { ok, http, via };
      report({ event: payload.event, decision_id: payload.decision_id, http, via, attempt: i + 1, status: ok ? "delivered" : last ? "failed" : "retrying", at: now().toISOString() } as DeliveryReport);
      if (ok || last) break;
    }
    return result;
  }

  // Review answers and revise notes: in the outbox the moment he clicks. This resolves once the item has been tried: sent,
  // queued (the board is unreachable; it goes out in order on reconnect), closed (409) or failed.
  async function sendQueued(payload: ReviewPayload | WebhookPayload, kind: "review" | "revise"): Promise<ClarifyResult> {
    const item = await box.enqueue({ kind, key: payload.decision_id, label: describeLabel(payload), payload: payload as unknown as Record<string, unknown>, clicked_at: payload.answered_at });
    await box.flush();
    if (box.get(item.id)?.last_at === null) await box.flush(); // the flush that was running had already finished its pass
    const cur = box.get(item.id) ?? item;
    if (cur.state === "sent") return { ok: true, http: cur.last_http, via: "fallback" };
    if (cur.state === "closed") return { ok: false, http: 409, via: "fallback", closed: true };
    if (cur.state === "failed") return { ok: false, http: cur.last_http, via: "fallback" };
    return { ok: false, http: null, via: "fallback", offline: true, queued: true };
  }

  // Forget a not-delivered item and the local record that hid its card.
  async function dismiss(id: string): Promise<void> {
    const item = box.get(id);
    if (!item) return;
    await box.dismiss(id);
    if (item.kind === "answer") {
      const recs = loadAnswers(deps.storage);
      if (recs[item.key] && recs[item.key].status !== "delivered") {
        const { [item.key]: _gone, ...rest } = recs;
        answers.write(rest);
      }
    }
  }

  // "Explain this better". Nothing is stored.
  const clarify = (payload: ClarifyPayload): Promise<ClarifyResult> => sendOnce(payload);
  // "Not relevant anymore". Nothing is stored; the caller clears the card only when this is ok.
  const notRelevant = (payload: NotRelevantPayload): Promise<NotRelevantResult> => sendOnce(payload);

  // A review comment answer (post, skip or note), through the outbox. The caller marks the comment from the result.
  const review = (payload: ReviewPayload): Promise<ClarifyResult> => sendQueued(payload, "review");

  // A revise note on a draft card. Never stored with the answers: a stored answer would close the card in this browser,
  // and a revise keeps it open until the bot redrafts. The board parks the note on the card (revise_pending).
  const revise = (payload: WebhookPayload): Promise<ClarifyResult> => {
    if (payload.action !== "revise") throw new Error("revise() takes only a revise payload");
    return sendQueued(payload, "revise");
  };

  // Sends what the outbox holds (and first adopts the old localStorage queue).
  const flushQueued = async (): Promise<void> => {
    await adoptOldQueue();
    await box.flush();
  };

  return { answer, clarify, notRelevant, review, revise, deliver, deliverPending, message, deliverMessage, deliverPendingMessages, flushQueued, dismiss, outbox: box };
}
