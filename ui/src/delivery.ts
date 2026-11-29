import type { Board, Choice, Decision } from "./data/types";
import type { MessagePayload } from "./messages";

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
const TIMEOUT_MS = 15000;

// the owner's side of the conversation is stored in the board. The dev server's webhook fallback records it; a send
// that went straight to the webhook is recorded here through /__ab/ask. Fire and forget; never under tests.
export const ASK_PATH = "/__ab/ask";
export function recordAsk(body: string) {
  if (import.meta.env.MODE === "test" || typeof fetch !== "function") return;
  void fetch(ASK_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body }).catch(() => undefined);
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
  // Draft cards (Slack today): "send" posts this exact text once; "decline" means do not post; "revise" means do not post,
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
  // Post: the edited text when the user changed it. Note: the user's note.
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
// or Send / Don't send / revise on a draft card. Send: the text is whatever they left in the preview. Revise: the text is
// their note telling the bot what to change; nothing is posted and the card stays open until the bot redrafts.
export type DraftAction = "send" | "decline" | "revise";
export type SlackChoice = { action: "send"; text: string } | { action: "decline" } | { action: "revise"; text: string };
export type AppChoice = string | string[] | { custom: string } | SlackChoice;

export function isSlackChoice(pick: AppChoice): pick is SlackChoice {
  return typeof pick === "object" && !Array.isArray(pick) && "action" in pick;
}

/** A revise note on a draft card: delivered to the bot but never stored as an answer (the card stays open). */
export function isReviseChoice(pick: AppChoice): pick is { action: "revise"; text: string } {
  return isSlackChoice(pick) && pick.action === "revise";
}

export const REVISE_LABEL = "Revise the draft (don't send)";

// Every card takes a free-form answer now (the owner, Nov 24); allowCustom is kept in the type only for old files.
const customAllowed = (_d: Decision) => true;

// Turns an app pick into the answer fields, validated against the decision. Throws on anything invalid.
export function toChoice(decision: Decision, pick: AppChoice): Choice {
  if (isSlackChoice(pick)) {
    if (pick.action === "decline") return { answer: "decline", answer_label: "Don't send" };
    if (pick.action === "revise") {
      if (!pick.text.trim()) throw new Error("Revise note is blank");
      return { answer: "revise", answer_label: REVISE_LABEL };
    }
    const text = pick.text.trim();
    if (!text) throw new Error("Slack message is blank");
    return { answer: "send", answer_label: "Send to Slack" };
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
export type ClarifyResult = { ok: boolean; http: number | null; via: DeliveryVia };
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
  // Called once after every POST attempt. Defaults to logReporter(fetch).
  report?: DeliveryReporter;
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
    ...(isSlackChoice(pick) ? { action: pick.action, ...(pick.action !== "decline" ? { text: pick.text.trim() } : {}) } : {}),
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
export function deliveryMarker(answers: Record<string, { status: DeliveryStatus }>, webhookConfigured: boolean): string | null {
  const recs = Object.values(answers);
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
  async function post(body: string): Promise<{ http: number | null; via: DeliveryVia }> {
    try {
      const res = await deps.fetch(deps.fallbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const data = await res.json().catch(() => null);
      return { http: typeof data?.status === "number" ? data.status : null, via: "fallback" };
    } catch {
      return { http: null, via: "fallback" };
    }
  }

  // A stored queue of payloads under one localStorage key, delivered with the shared retry cycle.
  // At most one cycle per id runs at a time, and a delivered record is never posted again.
  function queue<P>(
    load: () => Record<string, DeliveryRecord<P>>,
    save: (recs: Record<string, DeliveryRecord<P>>) => void,
    onChange: ((recs: Record<string, DeliveryRecord<P>>) => void) | undefined,
    describe: (id: string, payload: P) => Omit<AnswerReport, keyof Outcome> | Omit<MessageReport, keyof Outcome>,
  ) {
    const inFlight = new Set<string>();

    function write(recs: Record<string, DeliveryRecord<P>>) {
      save(recs);
      onChange?.(recs);
    }

    function update(id: string, fn: (rec: DeliveryRecord<P>) => DeliveryRecord<P>) {
      const recs = load();
      if (!recs[id]) return;
      write({ ...recs, [id]: fn(recs[id]) });
    }

    // Runs one delivery cycle for a stored record. Without a webhook URL it leaves the record pending.
    async function deliver(id: string): Promise<void> {
      if ((typeof deps.enabled === "function" ? deps.enabled() : deps.enabled) === false || inFlight.has(id)) return;
      inFlight.add(id);
      try {
        for (let i = 0; i < delays.length; i++) {
          if (delays[i] > 0) await deps.sleep(delays[i]);
          const rec = load()[id];
          if (!rec || rec.status === "delivered") return;
          const { http, via } = await post(JSON.stringify(rec.payload));
          const ok = http !== null && http >= 200 && http < 300;
          const last = i === delays.length - 1;
          const at = now().toISOString();
          let attempt = rec.attempts + 1;
          update(id, (r) => {
            attempt = r.attempts + 1;
            return {
              ...r,
              attempts: attempt,
              last_http: http,
              last_at: at,
              status: ok ? "delivered" : last ? "failed" : r.status,
            };
          });
          report({ ...describe(id, rec.payload), http, via, attempt, status: ok ? "delivered" : last ? "failed" : "retrying", at } as DeliveryReport);
          if (ok) return;
        }
      } finally {
        inFlight.delete(id);
      }
    }

    return { write, deliver };
  }

  const answers = queue<WebhookPayload>(
    () => loadAnswers(deps.storage),
    (recs) => saveAnswers(deps.storage, recs),
    deps.onChange,
    (id, p) => ({ event: "decision.answered", decision_id: id, answer: p.answer, answer_label: p.answer_label }),
  );

  const messages = queue<MessagePayload>(
    () => loadMessages(deps.storage),
    (recs) => saveMessages(deps.storage, recs),
    deps.onMessagesChange,
    (id, p) => ({ event: "item.message", message_id: id, item_id: p.item_id, item_section: p.item_section }),
  );

  // Stores a new app answer as pending, then delivers it.
  function answer(payload: WebhookPayload): Promise<void> {
    // A revise note is not an answer: storing it would close the card here. Deliver it unstored instead.
    if (payload.action === "revise") return sendOnce(payload).then(() => undefined);
    const recs = loadAnswers(deps.storage);
    answers.write({
      ...recs,
      [payload.decision_id]: { payload, status: "pending", attempts: 0, last_http: null, last_at: null },
    });
    return answers.deliver(payload.decision_id);
  }

  // Drops answers the file has taken over, then retries everything still pending or failed.
  async function deliverPending(board: Board): Promise<void> {
    const before = loadAnswers(deps.storage);
    const recs = reconcile(before, board);
    if (Object.keys(recs).length !== Object.keys(before).length) answers.write(recs);
    const due = Object.entries(recs).filter(([, r]) => r.status !== "delivered");
    await Promise.all(due.map(([id]) => answers.deliver(id)));
  }

  // Stores a new message as pending (once per message_id), then delivers it.
  function message(payload: MessagePayload): Promise<void> {
    const recs = loadMessages(deps.storage);
    if (!recs[payload.message_id]) {
      messages.write(
        pruneMessages({ ...recs, [payload.message_id]: { payload, status: "pending", attempts: 0, last_http: null, last_at: null } }),
      );
    }
    return messages.deliver(payload.message_id);
  }

  // Retries every message still pending or failed. Messages are never dropped because of board contents.
  async function deliverPendingMessages(): Promise<void> {
    const due = Object.entries(loadMessages(deps.storage)).filter(([, r]) => r && r.status !== "delivered" && r.payload);
    await Promise.all(due.map(([id]) => messages.deliver(id)));
  }

  // Sends one unstored request with the shared retry cycle and resolves with how it ended.
  // Each attempt is reported with the event and decision id only, never the question or context text.
  async function sendOnce(payload: ClarifyPayload | NotRelevantPayload | ReviewPayload | WebhookPayload): Promise<ClarifyResult> {
    const body = JSON.stringify(payload);
    let result: ClarifyResult = { ok: false, http: null, via: "direct" };
    for (let i = 0; i < delays.length; i++) {
      if (delays[i] > 0) await deps.sleep(delays[i]);
      const { http, via } = await post(body);
      const ok = http !== null && http >= 200 && http < 300;
      const last = i === delays.length - 1;
      result = { ok, http, via };
      const head = payload.event === "decision.answered" ? { answer: payload.answer, answer_label: payload.answer_label } : {};
      report({ event: payload.event, decision_id: payload.decision_id, ...head, http, via, attempt: i + 1, status: ok ? "delivered" : last ? "failed" : "retrying", at: now().toISOString() } as DeliveryReport);
      if (ok) break;
    }
    return result;
  }

  // "Explain this better". Nothing is stored.
  const clarify = (payload: ClarifyPayload): Promise<ClarifyResult> => sendOnce(payload);
  // "Not relevant anymore". Nothing is stored; the caller clears the card only when this is ok.
  const notRelevant = (payload: NotRelevantPayload): Promise<NotRelevantResult> => sendOnce(payload);

  // A review comment answer (post, skip or note). Nothing is stored; the caller marks the comment once this is ok.
  const review = (payload: ReviewPayload): Promise<ClarifyResult> => sendOnce(payload);

  // A revise note on a draft card. Never stored with the answers: a stored answer would close the card in this browser,
  // and a revise keeps it open until the bot redrafts. The board parks the note on the card (revise_pending).
  const revise = (payload: WebhookPayload): Promise<ClarifyResult> => {
    if (payload.action !== "revise") throw new Error("revise() takes only a revise payload");
    return sendOnce(payload);
  };

  return { answer, clarify, notRelevant, review, revise, deliver: answers.deliver, deliverPending, message, deliverMessage: messages.deliver, deliverPendingMessages };
}
