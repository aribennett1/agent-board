import { isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import { setCardLocator } from "./jumpToCard";
import { CardShell } from "./CardShell";
import { CardIdCopy, cardIdOf } from "./CardIdCopy";
import { CollapseChevron } from "./collapse";
import { isPerFindingReview } from "./reviewFindings";
import type { Decision, ItemDetail, Priority, ReplyQuestion, TicketBrief as Brief } from "./data/types";
import { TicketBrief } from "./TicketBrief";
import { botRepliedAfter, githubDraftOf } from "./cardLifecycle";
import { isCommentEdit } from "./commentDiff";
import { GithubDraftBlock, isPostOption, isThreadPostOption, threadPostAnswer, threadQuestionDraft, threadQuestionHasDraft } from "./GithubDraft";
import { isDraftChoice, type AppChoice } from "./delivery";
import type { AnsweredQuestion, Topic, TopicQuestion } from "./topics";
import { cardBody, sentKey, summaryLine } from "./topics";
import { NoteBox, whenLabel as when } from "./ItemExpand";
import { CardSvg, CardVideo, AssistantFacts, AssistantTable, DecisionCard, NotRelevantControl, type ClarifyState, type NotRelevantState } from "./DecisionCard";
import { ErrorBoundary } from "./ErrorBoundary";
import { optionColorClass } from "./optionColor";
import { AlreadyDecidedBanner, PostApprovalBlock } from "./PostApprovalBlock";
import { FindingDraft, FindingStatusLine, type OnAnswerFinding } from "./ReviewFindingsBlock";
import { isFindingSettled } from "./reviewFindings";
import { inline, Markdown } from "./markdown";
import { Checks } from "./Checks";
import { botPillClass, type BoardBot } from "./raisedBy";
import { DEFAULT_BOT, RecipientPicker } from "./sendTo";
import type { HistoryMsg } from "./topics";
import { authorOf, sortReviews, type ReviewKey } from "./reviewSort";
import { SortLabel, useReviewSort } from "./ReviewSortControl";
import { loadMoreDone, useDoneInfo, useFullDecision } from "./useLiveBoard";

// The landing view (t102u): one card per topic (ticket, PR or plan). Each card says what it is, what's happening and
// who has the ball, then "Your turn" with only the open questions (context inline, options, own words + mic), answered
// ones as one line, and the whole back-and-forth folded under "Show the thread", oldest first. Cards that need the owner come
// first; in-progress cards are folded; done cards hide behind a toggle. Every question renders once.

// A topic's title, as inline markdown: QA titles its rows "[#2694](https://github.com/...) salaried pay range check looks ready" and the row
// showed the raw markdown (Eric, Dec 24 2026). A link in the title opens the PR; a click anywhere else opens the item. A link can not sit inside
// a <button>, so a title with a link is a span with the button role.
export function TopicTitle({ label, onOpen }: { label: string; onOpen: () => void }) {
  const parts = inline(label, "tt");
  if (!parts.some((p) => isValidElement(p) && p.type === "a")) return <button type="button" className="topic-title" onClick={onOpen} title="Open this item">{parts}</button>;
  const inLink = (e: { target: EventTarget }) => Boolean((e.target as HTMLElement).closest?.("a"));
  return (
    <span
      role="button"
      tabIndex={0}
      className="topic-title"
      title="Open this item"
      onClick={(e) => {
        if (inLink(e)) e.stopPropagation();
        else onOpen();
      }}
      onKeyDown={(e) => {
        if (inLink(e) || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        onOpen();
      }}
    >
      {parts}
    </span>
  );
}

// Collapse markdown and whitespace so we can tell when the topic-explain block or
// the topic-summary line is already on screen in an open question or decision.
export function normCopy(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_#>[\]()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function openQuestionBody(q: { text?: string; context?: string; decision?: Decision }): string {
  if (q.decision) {
    const d = q.decision;
    return [d.title, d.context, d.question].filter((x) => x?.trim()).join("\n\n");
  }
  return [q.context, q.text].filter((x) => x?.trim()).join("\n\n");
}

export function botTextCoveredByOpen(botText: string, open: { text?: string; context?: string; decision?: Decision }[]): boolean {
  const bot = normCopy(botText);
  if (!bot) return false;
  return open.some((q) => {
    const body = normCopy(openQuestionBody(q));
    return body === bot || body.includes(bot);
  });
}

export function summaryCoveredByBody(summary: string, bodies: string[]): boolean {
  const s = normCopy(summary);
  if (!s) return false;
  return bodies.some((b) =>
    b
      .split(/\n+/)
      .map(normCopy)
      .some((block) => block === s || block.startsWith(s)),
  );
}

export type Answerers = {
  onAnswerThread: (itemKey: string, q: ReplyQuestion, text: string, toBot?: string) => Promise<boolean>;
  onAnswerPlan: (itemKey: string, label: string, text: string, toBot?: string) => Promise<boolean>;
  onAnswerDecision: (d: Decision, pick: AppChoice, toBot?: string) => void;
  onAnswerFinding?: OnAnswerFinding;
  /** A plain note on a topic's item, for a topic with no open question left (answered, or still counted as his turn). */
  onMessage?: (itemKey: string, text: string, toBot?: string) => Promise<boolean>;
};

/** Home keeps DecisionCard actions (priority, explain, not relevant) on decision questions. */
export type DecisionChrome = {
  onClarify?: (d: Decision) => void;
  clarify?: Record<string, ClarifyState>;
  now?: Date;
  onPriority?: (d: Decision, level: Priority) => void;
  priorityError?: Record<string, boolean>;
  onNotRelevant?: (d: Decision) => void;
  notRelevant?: Record<string, NotRelevantState>;
  /** The board card behind a topic key (`decision:<id>`). */
  cardOf?: (itemKey: string) => Decision | undefined;
  staleCtx?: import("./triage").StaleContext;
  priorDecision?: (d: Decision) => Decision["already_decided"];
  findingAnswered?: (d: Decision) => import("./reviewFindings").FindingAnswerMap;
  extras?: (d: Decision) => { onFocus?: () => void; extra?: ReactNode; expanded?: boolean; onToggle?: () => void };
};

/** Optimistic hide of a just-sent question, until the shared your-turn rule hands it back.
 *  A later plain bot reply on the topic thread (no --status) means his controls must show again,
 *  even when the finding's revision_at did not change. */
export function sentHolds(
  q: Pick<TopicQuestion, "uid" | "rev">,
  sent: Record<string, string>,
  sentAt: Record<string, string>,
  threads: unknown[] | undefined,
): boolean {
  const k = sentKey(q);
  if (!(k in sent)) return false;
  const at = sentAt[k];
  if (at && (threads ?? []).some((th) => botRepliedAfter(th, at))) return false;
  return true;
}

function Context({ text }: { text: string }) {
  const [more, setMore] = useState(false);
  const long = text.length > 750;
  return (
    <div className={`tq-context${long && !more ? " clamped" : ""}`}>
      <Markdown text={text} className="md" />
      {long && (
        <button type="button" className="link-btn" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          {more ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  );
}

export { RecipientPicker } from "./sendTo";

function OpenQuestionBox({ q, a, onDone }: { q: TopicQuestion; a: Answerers; onDone: (text: string, to?: string) => void }) {
  const [recipient, setRecipient] = useState<BoardBot | undefined>();
  const to: BoardBot = recipient ?? q.raisedBy ?? DEFAULT_BOT;
  // Only name a recipient in the payload when the card has a known author or one was picked.
  const toBot = recipient ?? q.raisedBy;
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [pickError, setPickError] = useState(false);
  const sending = useRef(false);
  // A GitHub comment card posts from its own editable field; the Post / Edit / Don't post options give way to it.
  const githubDraft = q.kind === "decision" && q.decision !== undefined && githubDraftOf(q.decision) !== null && !isCommentEdit(q.decision);
  // A thread question with post_text gets the same block (Thread.tsx draws it the same way).
  const threadDraft = q.kind === "thread" && threadQuestionHasDraft(q.thread);
  const options = githubDraft ? q.options.filter((o) => !isPostOption(o)) : threadDraft ? q.options.filter((o) => !isThreadPostOption(o)) : q.options;
  const send = async (text: string) => {
    if (sending.current) return false;
    sending.current = true;
    let ok = false;
    setPickError(false);
    try {
      if (q.kind === "thread" && q.thread) ok = await a.onAnswerThread(q.itemKey, q.thread, text, toBot);
      else if (q.kind === "plan" && q.label) ok = await a.onAnswerPlan(q.itemKey, q.label, text, toBot);
      if (ok) onDone(text, to);
    } finally {
      if (!ok) sending.current = false;
    }
    return ok;
  };
  const pick = async (id: string, label: string) => {
    if (sending.current) return;
    setBusy(true);
    if (q.kind === "decision" && q.decision) {
      sending.current = true;
      a.onAnswerDecision(q.decision, id, toBot);
      onDone(label, to);
    } else {
      const ok = await send(label);
      if (!ok) setPickError(true);
    }
    setBusy(false);
  };
  const title = q.label && !q.text.startsWith(q.label) ? `${q.label}: ${q.text}` : q.text;
  if (q.kind === "finding" && q.finding && q.decision) {
    const d = q.decision;
    const f = q.finding;
    return (
      <li className="tq" data-question-uid={q.uid} data-finding={f.n}>
        <FindingDraft
          cardId={d.id}
          finding={f}
          answered={q.prior_answer}
          settled={isFindingSettled(f, q.prior_answer)}
          onAnswer={async (action, text) => {
            if (!a.onAnswerFinding) return false;
            const ok = await a.onAnswerFinding(d, f.n, action, text);
            // Don't post and his note clear the finding right away (shared card lifecycle; the bot's rewrite brings a noted
            // one back fresh). Post stays until it is on GitHub.
            if (ok && (action === "skip" || action === "note")) onDone(action === "note" ? (text ?? "") : "Don't post");
            return ok;
          }}
        />
      </li>
    );
  }
  return (
    <li className="tq" data-question-uid={q.uid}>
      <p className="tq-text">{q.raisedBy && <span className={botPillClass(q.raisedBy)}>{q.raisedBy}</span>}{q.raisedBy ? " " : ""}{title}</p>
      {q.context && q.context.trim() && q.context.trim() !== q.text.trim() && <Context text={q.context} />}
      <CardSvg src={q.svg ?? q.decision?.svg} />
      <CardVideo src={q.video ?? q.decision?.video} />
      <AssistantFacts bot={q.bot} rule={q.rule} seen={q.seen} proposed_fix={q.proposed_fix} />
      <AssistantTable fixes={q.fixes} />
      {q.image && <img className="thread-image" src={q.image} alt={q.image_alt ?? "Diagram"} />}
      {q.suggestion && (
        <p className="tq-hint">
          <span className="tq-hint-label">Assistant suggests:</span> {q.suggestion}
        </p>
      )}
      {q.decision?.recommendation && (
        <p className="tq-hint" data-rec-id={q.decision.recommendation.id}>
          <span className="tq-hint-label">{q.decision.recommendation.who ?? "Assistant"} recommends:</span>{" "}
          {q.decision.recommendation.reason}
        </p>
      )}
      <AlreadyDecidedBanner decided={q.already_decided} />
      {githubDraft && q.decision ? (
        <>
          <PostApprovalBlock answersComment={q.answers_comment} original={q.original_comment} lede={q.decision.glance?.asking} />
          <GithubDraftBlock
            decision={q.decision}
            onAnswer={(choice) => {
              if (sending.current || !q.decision) return;
              sending.current = true;
              a.onAnswerDecision(q.decision, choice, toBot);
              onDone(isDraftChoice(choice) && choice.action === "send" ? choice.text : "Don't post", to);
            }}
          />
        </>
      ) : threadDraft && q.thread ? (
        <>
          <PostApprovalBlock answersComment={q.answers_comment} original={q.original_comment} />
          <GithubDraftBlock
            decision={threadQuestionDraft(q.thread)}
            onAnswer={(choice) => {
              const words = threadPostAnswer(choice);
              void send(words).then((ok) => {
                if (ok) onDone(isDraftChoice(choice) && choice.action === "decline" ? "Don't post" : "Post", to);
              });
            }}
          />
        </>
      ) : (
        <PostApprovalBlock answersComment={q.answers_comment} original={q.original_comment} postText={q.post_text} currentText={q.current_text} postComments={q.post_comments} options={q.options} lede={q.decision?.glance?.asking} />
      )}
      {q.decision?.sha && (
        <p className="card-chips">
          <span className="sha-chip" title={q.decision.sha}>
            Commit <code>{q.decision.sha}</code>
          </span>
        </p>
      )}
      {options.length > 0 && !q.decision?.multiSelect && (
        <div className="tq-options" role="group" aria-label={title}>
          {options.map((o) => (
            <button key={o.id} type="button" className={["btn", "ghost", optionColorClass(o.id)].filter(Boolean).join(" ")} disabled={busy} onClick={() => void pick(o.id, o.label)}>
              {o.label}
            </button>
          ))}
        </div>
      )}
      {options.length > 0 && q.decision?.multiSelect && (
        <div className="tq-options" role="group" aria-label={title}>
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              className={["btn", "toggle", optionColorClass(o.id)].filter(Boolean).join(" ")}
              aria-pressed={picked.includes(o.id)}
              disabled={busy}
              onClick={() => setPicked((p) => (p.includes(o.id) ? p.filter((x) => x !== o.id) : [...p, o.id]))}
            >
              {o.label}
            </button>
          ))}
          <button
            type="button"
            className="btn"
            disabled={busy || picked.length === 0}
            onClick={() => {
              if (sending.current || !q.decision || picked.length === 0) return;
              sending.current = true;
              setBusy(true);
              const labels = options.filter((o) => picked.includes(o.id)).map((o) => o.label).join(", ");
              a.onAnswerDecision(q.decision, picked, toBot);
              onDone(labels, to);
              setBusy(false);
            }}
          >
            Send to {to}
          </button>
        </div>
      )}
      {pickError && <p className="review-flag bad" role="alert">Could not send, try again</p>}
      <NoteBox
        draftKey={sentKey(q)}
        label={q.options.length ? "Or answer in your own words" : "Your answer"}
        button={`Send to ${to}`}
        sendingLabel={`Sending to ${to}...`}
        sentLabel={`Sent to ${to}`}
        extra={<RecipientPicker value={to} onChange={setRecipient} />}
        onSend={async (t) => {
          if (q.kind === "decision" && q.decision) {
            a.onAnswerDecision(q.decision, { custom: t }, toBot);
            onDone(t, to);
            return true;
          }
          return send(t);
        }}
      />
    </li>
  );
}

function DontPostAny({
  open,
  a,
  onDone,
}: {
  open: TopicQuestion[];
  a: Answerers;
  onDone: (uid: string, text: string) => void;
}) {
  const findings = open.filter((q) => q.kind === "finding" && q.decision);
  const d = findings[0]?.decision;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!d || !a.onAnswerFinding || findings.length === 0) return null;
  return (
    <div className="dont-post-any">
      <button
        type="button"
        className="btn ghost"
        disabled={busy}
        onClick={() => {
          void (async () => {
            setBusy(true);
            setError(false);
            const ok = await a.onAnswerFinding!(d, "all", "skip");
            if (ok) for (const q of findings.filter((q) => q.decision?.id === d.id)) onDone(sentKey(q), "Don't post any");
            else setError(true);
            setBusy(false);
          })();
        }}
      >
        {busy ? "Sending to assistant..." : "Don't post any"}
      </button>
      <span className="hint">Sends one answer covering every comment still open on this card.</span>
      {error && (
        <p className="review-flag bad" role="alert">
          Could not send, try again
        </p>
      )}
    </div>
  );
}

// One message in a topic's thread. The assistant's replies and the human's notes are chat bubbles (Markdown); an answered
// decision card is one line, title and answer, that opens to its question. The human's own messages carry the checks.
export function ThreadCard({ card, checks }: { card: NonNullable<HistoryMsg["card"]>; checks: ReactNode }) {
  const [open, setOpen] = useState(false);
  const full = useFullDecision(card.deferred, open);
  const body = card.deferred ? cardBody(full.decision) : card.body;
  return (
    <li className="msg msg-you msg-card" data-thread-card>
      <button type="button" className="msg-card-line" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {card.raisedBy && <span className={botPillClass(card.raisedBy)}>{card.raisedBy}</span>}
        <span className="msg-card-title">{card.title}</span>
        <span className="msg-card-answer">{card.answer}</span>
        {card.to && <span className="msg-to">→ {card.to}</span>}
        {checks}
      </button>
      {open && body && <Markdown text={body} className="md msg-text" />}
      {open && (full.loading || full.failed) && <p className="live-empty">{full.failed ? "Could not load the rest of this card." : "Loading…"}</p>}
    </li>
  );
}

function ThreadMessage({ m }: { m: HistoryMsg }) {
  const mine = m.who === "You";
  const checks = mine && m.status ? <Checks status={m.status} /> : null;
  if (m.card) return <ThreadCard card={m.card} checks={checks} />;
  return (
    <li className={`msg msg-${mine ? "you" : "bot"}`}>
      <p className="msg-who">
        {m.who}
        {m.to ? <span className="msg-to"> → {m.to}</span> : null} <span className="msg-at">{when(m.at)}</span>
        {checks}
      </p>
      <Markdown text={m.text} className="md msg-text" />
    </li>
  );
}

// The read-only view of the same record in its own tab (same board payload, filtered there).
const TAB_OF: Record<string, [string, string]> = { ticket: ["home", "Home"], waiting: ["home", "Home"], mypr: ["mine", "My PRs"], pr: ["home", "Home"], decision: ["home", "Home"] };
const tabOf = (key: string) => TAB_OF[key.split(":")[0]] ?? TAB_OF.decision;

const BALL_CLASS = (ball: string) => (ball === "You" ? "you" : ball === "Done" ? "done" : ball === "Assistant" ? "bot" : "others");


function HomeDecision({ d, a, chrome, onDone, index }: { d: Decision; a: Answerers; chrome: DecisionChrome; onDone: (text: string, to?: string) => void; index: number }) {
  const said = (pick: AppChoice) => {
    if (typeof pick === "string") return d.options.find((o) => o.id === pick)?.label ?? pick;
    if (Array.isArray(pick)) return pick.map((id) => d.options.find((o) => o.id === id)?.label ?? id).join(", ");
    if (isDraftChoice(pick)) return pick.action === "decline" ? (githubDraftOf(d) !== null ? "Don't post" : "Don't send") : pick.text;
    return pick.custom;
  };
  const extras = chrome.extras?.(d) ?? {};
  return (
    <ErrorBoundary name={`card:${d.id}`}>
    <DecisionCard
      decision={d}
      index={index}
      enableSendTo
      onAnswer={(card, pick, toBot) => {
        a.onAnswerDecision(card, pick, toBot);
        // Any answer or note, a revise note included, clears the card right away (src/card-lifecycle.ts). "Just sent" is
        // kept per card revision, so a re-raise of the same id comes back fresh.
        onDone(said(pick), toBot);
      }}
      onClarify={chrome.onClarify}
      clarify={chrome.clarify?.[d.id]}
      now={chrome.now}
      onPriority={chrome.onPriority}
      priorityError={Boolean(chrome.priorityError?.[d.id])}
      onNotRelevant={chrome.onNotRelevant}
      notRelevant={chrome.notRelevant?.[d.id]}
      staleCtx={chrome.staleCtx}
      priorDecision={chrome.priorDecision?.(d)}
      onAnswerFinding={a.onAnswerFinding}
      findingAnswered={chrome.findingAnswered?.(d)}
      {...extras}
    />
    </ErrorBoundary>
  );
}

function TopicCard({ t, a, onOpen, sent, sentTo, markSent, holds, brief, detail, chrome, qa }: { qa?: { dev: string; pr: string }; t: Topic; a: Answerers; onOpen: (key: string) => void; sent: Record<string, string>; sentTo: Record<string, string>; markSent: (uid: string, text: string, to?: string) => void; holds: (q: TopicQuestion) => boolean; brief?: Brief; detail?: ItemDetail; chrome?: DecisionChrome }) {
  const [history, setHistory] = useState(t.group !== "done");
  const [expanded, setExpanded] = useState(false);
  const open = t.open.filter((q) => !holds(q));
  const justSent: AnsweredQuestion[] = t.open.filter((q) => holds(q)).map((q) => ({
    uid: q.uid,
    label: q.label,
    text: q.text,
    answer: sent[sentKey(q)],
    ...(sentTo[sentKey(q)] ? { to: sentTo[sentKey(q)] } : {}),
    ...(q.finding?.status ? { status: q.finding.status } : {}),
    ...(q.finding?.posted_url ? { posted_url: q.finding.posted_url } : {}),
    ...(q.finding?.note ? { note: q.finding.note } : {}),
  }));
  const answered = [...t.answered, ...justSent];
  const ids = open.map((q) => q.label).filter(Boolean);
  // A review card is answered finding by finding, so Home draws no card footer for it: its dismiss control sits under the findings.
  const dismissable = chrome?.onNotRelevant ? t.keys.map((k) => chrome.cardOf?.(k)).filter((d): d is Decision => !!d && isPerFindingReview(d)) : [];
  const latestBot = [...t.history].reverse().find((m) => m.who !== "You" && m.text?.trim());
  const showBot = Boolean(latestBot) && !botTextCoveredByOpen(latestBot!.text, open);
  const shownBodies = [
    brief?.summary,
    detail?.plain,
    showBot ? latestBot?.text : undefined,
    ...open.flatMap((q) => [q.decision?.context, q.context, openQuestionBody(q)]),
  ].filter((s): s is string => Boolean(s?.trim()));
  const showSummary = Boolean(t.summary) && !summaryCoveredByBody(t.summary!, shownBodies);
  const ballText = open.length ? "Your turn" : t.ball === "Done" ? "Done" : t.ball === "You" ? "Assistant" : t.ball;
  const topicKey = t.keys.find((k) => k === t.key) ?? t.keys[0];
  const openTopic = () => onOpen(topicKey);
  // The id he pastes to a bot: the decision's own id, not the board's "decision:" item key.
  const cardId = cardIdOf(t.key);
  const bodyJsx = (
    <>
      {showSummary && <p className="topic-summary">{t.summary}</p>}
      {brief ? (
        <TicketBrief brief={brief} defaultOpen={true} />
      ) : detail?.plain ? (
        <div className="topic-plain">
          <Markdown text={detail.plain} className="md" />
        </div>
      ) : null}
      {detail?.ticket && (
        <details className="item-ticket topic-full-ticket">
          <summary>Full ticket</summary>
          <Markdown text={detail.ticket} className="md ticket-md" />
        </details>
      )}
      {showBot && latestBot && (
        <div className="topic-explain" data-bot-explain>
          <p className="msg-who">{latestBot.who}{latestBot.at ? <span className="msg-at"> {when(latestBot.at)}</span> : null}</p>
          <Markdown text={latestBot.text} className="md msg-text" />
        </div>
      )}
      {open.length === 0 && <p className="topic-status">{t.ball === "You" ? "Assistant has your answers." : t.statusLine}</p>}
      {/* Nothing left to press on the card (answered, or held as just sent): he can still write to its bot (Dec 9 2026,
          "It's showing me a card that I can't do anything with"). */}
      {open.length === 0 && a.onMessage && (
        <NoteBox draftKey={`${t.key}#reply`} label={`Reply to ${t.raisedBy ?? "the assistant"}`} button="Send" onSend={(text) => a.onMessage!(topicKey, text, t.raisedBy)} />
      )}
      {open.length > 0 && (
        <section className="your-turn" aria-label={`Your turn on ${t.label}`}>
          <h4>
            Your turn: {open.length} open{ids.length ? `: ${ids.join(", ")}` : ""}
          </h4>
          <ol className="tq-list">
            {open.map((q) =>
              chrome && q.kind === "decision" && q.decision ? (
                <li key={q.uid} className="tq tq-decision" data-question-uid={q.uid}>
                  <HomeDecision d={q.decision} a={a} chrome={chrome} onDone={(text, to) => markSent(sentKey(q), text, to)} index={Math.max(1, t.open.indexOf(q) + 1)} />
                </li>
              ) : (
                <OpenQuestionBox key={q.uid} q={q} a={a} onDone={(text, to) => markSent(sentKey(q), text, to)} />
              ),
            )}
          </ol>
          <DontPostAny open={open} a={a} onDone={(uid, text) => markSent(uid, text)} />
        </section>
      )}
      {answered.length > 0 && (
        <ul className="answered" aria-label="Answered">
          {answered.map((q) => (
            <li key={q.uid} data-answered-uid={q.uid}>
              ✓ {q.label ? `${q.label}: ` : ""}
              <span className="answered-q">{q.label ? q.text.replace(new RegExp(`^${q.label}\\s*[:.]\\s*`), "") : q.text}</span> <span className="answered-a">you said {q.answer.startsWith('"') ? q.answer : `"${q.answer}"`}</span>{q.to && <span className="msg-to"> → sent to {q.to}</span>}
              <FindingStatusLine status={q.status} postedUrl={q.posted_url} note={q.note} inline />
            </li>
          ))}
        </ul>
      )}
      {dismissable.map((d) => (
        <NotRelevantControl key={d.id} decision={d} onNotRelevant={chrome!.onNotRelevant} notRelevant={chrome!.notRelevant?.[d.id]} />
      ))}
      {t.history.length > 0 && (
        <>
          <button type="button" className="link-btn" aria-expanded={history} onClick={() => setHistory((h) => !h)}>
            {history ? "Hide the thread" : `Show the thread (${t.history.length})`}
          </button>
          {history && (
            <ol className="history">
              {t.history.map((m, i) => (
                <ThreadMessage key={i} m={m} />
              ))}
            </ol>
          )}
        </>
      )}
    </>
  );
  if (qa)
    return (
      <div className="qa-item" data-topic={t.key}>
        <div className="qa-row qa-grid">
          <div className="qa-title-cell">
            <CollapseChevron collapsed={!expanded} onToggle={() => setExpanded((x) => !x)} label={t.label} />
            <TopicTitle label={t.label} onOpen={openTopic} />
            <CardIdCopy id={cardId} />
          </div>
          <span className="qa-cell">{qa.dev}</span>
          <span className="qa-cell">{qa.pr}</span>
          <span className="qa-cell">{open.length ? `${open.length} · ${ballText}` : ballText}</span>
        </div>
        {expanded && <CardShell id={`topic:${t.key}`} cardId={cardId} label={t.label} bare>{bodyJsx}</CardShell>}
      </div>
    );
  return (
    <CardShell
      id={`topic:${t.key}`}
      cardId={cardId}
      className={`topic topic-${t.group}`}
      data-topic={t.key}
      headerClassName="topic-head"
      label={t.label}
      title={
        <div className="topic-head-left">
          {t.raisedBy && <span className={botPillClass(t.raisedBy)}>{t.raisedBy}</span>}
          <TopicTitle label={t.label} onOpen={openTopic} />
        </div>
      }
      titleText={t.label}
      header={
        <>
          {tabOf(t.key)[0] !== "home" && (
            <a className="topic-tab-link" href={`#${tabOf(t.key)[0]}`}>
              {tabOf(t.key)[1]}
            </a>
          )}
          <span className={`ball ball-${BALL_CLASS(open.length ? "You" : t.ball === "You" ? "Assistant" : t.ball)}`}>
            {ballText}
          </span>
        </>
      }
    >
      {bodyJsx}
    </CardShell>
  );
}

// One collapsible section per asking bot, plus Unknown for cards with no author data. Collapse state is remembered locally.
const COLLAPSE_KEY = "agent-board:convo-collapsed";
export const UNKNOWN = "Unknown";
export const SECTION_ORDER: string[] = ["Planner", "QA", "Engineer", "dr eggbot", "Grok Bot", UNKNOWN];

function loadCollapsed(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(COLLAPSE_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// Answering a card takes it off the page, so bring up the next card from the same bot, just below the pinned In flight band.
// No next card in that section: stay put (Eric, Dec 3 2026: "If an agent has no more cards, just don't move").
export function scrollToNextCard(topicKey: string) {
  const cards = (section: Element) => [...section.querySelectorAll("[data-topic]")].filter((el) => !el.closest(".topic-group"));
  const cur = [...document.querySelectorAll("[data-topic]")].find((el) => el.getAttribute("data-topic") === topicKey);
  const section = cur?.closest("[data-bot-section]");
  if (!cur || !section) return;
  const list = cards(section);
  const next = list[list.indexOf(cur) + 1];
  if (!next) return;
  // Wait for React to drop the answered card, so the gap it leaves is already closed when we measure.
  requestAnimationFrame(() => {
    if (!next.isConnected) return;
    const band = document.querySelector(".inflight")?.getBoundingClientRect().bottom ?? 0;
    window.scrollBy?.({ top: next.getBoundingClientRect().top - Math.max(0, band) - 8, behavior: "instant" as ScrollBehavior });
  });
}

function BotSection({ name, open, collapsed, onToggle, topics, card, reviewKey }: { name: string; open: number; collapsed: boolean; onToggle: () => void; topics: Topic[]; card: (t: Topic, row?: boolean) => ReactNode; reviewKey?: (t: Topic) => ReviewKey | undefined }) {
  const [sort, pickSort] = useReviewSort();
  const [showProgress, setShowProgress] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const info = useDoneInfo();
  const mine = topics.filter((t) => t.group === "you");
  const prCards = reviewKey ? mine.filter((t) => reviewKey(t)) : [];
  const progress = topics.filter((t) => t.group === "progress");
  const done = topics.filter((t) => t.group === "done");
  // The board leaves most done topics out until he opens Show done; count those the server kept back too.
  const kept = info.summary?.by_bot?.[name] ?? 0;
  const doneCount = done.filter((t) => !info.loaded.has(t.key)).length + kept;
  const page = info.page(name);
  const more = kept > 0 && page.has_more;
  const toggleDone = () => {
    if (!showDone && more && !page.started) void loadMoreDone(name);
    setShowDone((x) => !x);
  };
  const qa = Boolean(reviewKey);
  const toggleBtn = (
    <button type="button" className="bot-section-head" aria-expanded={!collapsed} onClick={onToggle}>
      <span className="chev" aria-hidden="true" />
      <span className="bot-section-name">{name}</span>
      {!qa && <span className={open ? "bot-section-count open" : "bot-section-count"}>{open} open</span>}
    </button>
  );
  const rows = mine.length === 0 ? <p className="panel-empty">Nothing needs you here.</p> : (
    <>
      {mine.filter((t) => !prCards.includes(t)).map((t) => card(t, qa))}
      {sortReviews(prCards, sort, (t) => reviewKey!(t)!).map((t) => card(t, qa))}
    </>
  );
  const groups = (
    <>
      {progress.length > 0 && (
        <div className="topic-group" data-group="progress">
          <button type="button" className="group-toggle" aria-expanded={showProgress} onClick={() => setShowProgress((x) => !x)}>
            In progress ({progress.length})
          </button>
          {showProgress && progress.map((t) => card(t))}
        </div>
      )}
      {doneCount > 0 && (
        <div className="topic-group" data-group="done">
          <button type="button" className="group-toggle" aria-expanded={showDone} onClick={toggleDone}>
            {showDone ? "Hide done" : `Show done (${doneCount})`}
          </button>
          {showDone && done.map((t) => card(t))}
          {showDone && more && (
            <button type="button" className="link-btn done-more" disabled={page.loading} onClick={() => void loadMoreDone(name)}>
              {page.loading ? "Loading…" : page.started ? "Show older done" : "Load done"}
            </button>
          )}
        </div>
      )}
    </>
  );
  // QA is one panel: a header row and the review rows share the columns of .qa-grid.
  return (
    <section className="bot-section" aria-label={name} data-bot-section={name}>
      {qa ? (
        <div className="qa-panel">
          <div className="qa-head qa-grid">
            {toggleBtn}
            <SortLabel k="dev" sort={sort} onPick={pickSort} />
            <SortLabel k="pr" sort={sort} onPick={pickSort} />
            <span className={open ? "bot-section-count open" : "bot-section-count"}>{open} open</span>
          </div>
          {!collapsed && rows}
        </div>
      ) : (
        toggleBtn
      )}
      {!collapsed && (
        <div className="bot-section-body">
          {!qa && rows}
          {groups}
        </div>
      )}
    </section>
  );
}

export function Conversation({ topics, onOpen, briefs, details, chrome, reviewKey, ...a }: { reviewKey?: (t: Topic) => ReviewKey | undefined; topics: Topic[]; onOpen: (itemKey: string) => void; briefs?: Record<string, Brief>; details?: Record<string, ItemDetail>; chrome?: DecisionChrome } & Answerers) {
  const [sent, setSent] = useState<Record<string, string>>({});
  const [sentAt, setSentAt] = useState<Record<string, string>>({});
  const [sentTo, setSentTo] = useState<Record<string, string>>({});
  const [collapsed, setCollapsed] = useState<string[]>(loadCollapsed);
  const markSent = (topicKey: string) => (uid: string, text: string, to?: string) => {
    setSent((s) => ({ ...s, [uid]: text }));
    setSentAt((s) => ({ ...s, [uid]: new Date().toISOString() }));
    if (to) setSentTo((s) => ({ ...s, [uid]: to }));
    scrollToNextCard(topicKey);
  };
  const threadsOf = (t: Topic) => t.keys.map((k) => details?.[k]?.thread).filter(Boolean);
  const holds = (t: Topic) => (q: TopicQuestion) => sentHolds(q, sent, sentAt, threadsOf(t));
  const toggle = (name: string) =>
    setCollapsed((c) => {
      const next = c.includes(name) ? c.filter((x) => x !== name) : [...c, name];
      try {
        window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable: the section still toggles
      }
      return next;
    });
  const live = topics.map((t) => ({ ...t, open: t.open.filter((q) => !holds(t)(q)) }));
  // The list and the badge agree: a topic whose open questions are all just sent from here (badge "Assistant") leaves
  // his turn list for In progress, as the count already does (Dec 9 2026: a card said "Assistant" yet was still listed).
  const listed = topics.map((t, i) => (t.group === "you" && live[i].open.length === 0 ? { ...t, group: "progress" as const } : t));
  const card = (t: Topic, row?: boolean) => {
    const k = row ? reviewKey?.(t) : undefined;
    const qa = row ? { dev: k ? authorOf(k) : "–", pr: k?.number !== undefined ? `#${k.number}` : "–" } : undefined;
    return <TopicCard key={t.key} qa={qa} t={t} a={a} onOpen={onOpen} sent={sent} sentTo={sentTo} markSent={markSent(t.key)} holds={holds(t)} brief={briefs?.[t.key]} detail={details?.[t.key] ?? t.keys.map((k) => details?.[k]).find(Boolean)} chrome={chrome} />;
  };
  const nameOf = (t: Topic) => t.raisedBy ?? UNKNOWN;
  const doneInfo = useDoneInfo();
  // Tell jumpToCard which section, group and topic hold each card, so a jump opens only that path.
  const listedRef = useRef(listed);
  listedRef.current = listed;
  useEffect(
    () =>
      setCardLocator((id) => {
        const key = `decision:${id}`;
        const t = listedRef.current.find((x) => x.keys.includes(key) || x.open.some((q) => q.decision?.id === id));
        return t ? { section: t.raisedBy ?? UNKNOWN, topic: t.key, group: t.group } : undefined;
      }),
    [],
  );
  const names = SECTION_ORDER.filter((n) => topics.some((t) => nameOf(t) === n) || (doneInfo.summary?.by_bot?.[n] ?? 0) > 0);
  return (
    <div className="view convo">
      <p className="convo-summary" role="status">
        {summaryLine(live)}
      </p>
      {names.length === 0 && <p className="panel-empty">Nothing needs you here.</p>}
      {names.map((n) => (
        <BotSection
          key={n}
          name={n}
          open={live.filter((t) => nameOf(t) === n).reduce((c, t) => c + t.open.length, 0)}
          collapsed={collapsed.includes(n)}
          onToggle={() => toggle(n)}
          topics={listed.filter((t) => nameOf(t) === n)}
          card={card}
          reviewKey={n === "QA" ? reviewKey : undefined}
        />
      ))}
    </div>
  );
}
