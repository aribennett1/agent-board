import { Children, cloneElement, isValidElement, useMemo, useRef, useState, useEffect, type ReactElement, type ReactNode } from "react";
import { track } from "./attention";
import type { BoardNotification } from "./data/types";
import { TIME_ZONE } from "./config";
import { Markdown, RichText } from "./markdown";
import { ErrorBoundary } from "./ErrorBoundary";
import { bodyAfterTitle, isCompleteTitle } from "../../src/first-sentence";
import { Badge } from "./Badge";
import { isBoardBot, botPillClass } from "./raisedBy";
import { dismissedIds, getSharedOutbox, NOTIFICATIONS_CLEAR_PATH } from "./outbox";
import { useOutboxItems } from "./useOutboxItems";
import { CollapseChevron } from "./collapse";
import type { Decision } from "./data/types";
import type { OutboxItem } from "./outbox";
import { latestFor } from "./outbox";
import { isSlackDraft } from "./SlackDraft";
import { needsYou } from "./visibility";
import { isHomeQuestion } from "./cardLifecycle";
import type { StaleContext } from "./triage";
import { raisedByOf } from "./raisedBy";
import { jumpToCard } from "./jumpToCard";
import { cardIsAboutPr, prRefOf, prUrlOf } from "./prLink";
import { reviewPr } from "./reviewFindings";

// The notifications feed in the bottom of the sidebar: status notes the bots posted with `ab notify`, as chat bubbles,
// oldest at the top and newest at the bottom, so a new note lands below what he is reading and nothing shifts. The list
// starts at the top and never moves the scroll on its own.
// An X on a bubble, or Dismiss all, clears it through /__ab/notifications/clear. With the shared outbox the dismissal is
// queued and the note hides at once, so it also works offline and stays hidden after a reload until the board shows it cleared.
// Without an outbox (standalone) it posts directly.
// A notice is one title line (clipped with an ellipsis) plus a one-line preview of the body; notices open by default (full text shown); the chevron, or a click on the text, collapses them to this clipped form.
// That call never hits the wake webhook; the bots are not notified. Cleared notes leave the feed.

export const CLEAR_PATH = NOTIFICATIONS_CLEAR_PATH;

const TIME = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, month: "short", day: "numeric" });
const TODAY = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, year: "numeric", month: "numeric", day: "numeric" });
const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");

/** Oldest created_at first; lower id first on a tie. Does not mutate the input. */
export { bodyAfterTitle };

export function oldestFirst<T extends { id: number; created_at: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const tb = Date.parse(b.created_at);
    const ta = Date.parse(a.created_at);
    const nb = Number.isNaN(tb) ? 0 : tb;
    const na = Number.isNaN(ta) ? 0 : ta;
    return na - nb || a.id - b.id;
  });
}

export function noticeTime(iso: string, now: Date = new Date()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const time = plain(TIME.format(t));
  const when = TODAY.format(t) === TODAY.format(now) ? time : `${plain(DAY.format(t))}, ${time}`;
  return `${when} ET`;
}

async function postClear(body: { id: number } | { all: true } | { ids: number[] }): Promise<boolean> {
  try {
    const res = await fetch(CLEAR_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.ok;
  } catch {
    return false;
  }
}

export const initial = (bot: string) => (bot.trim()[0] ?? "?").toUpperCase();
export const avatarClass = (bot: string) => (isBoardBot(bot) ? botPillClass(bot).replace("bot-pill ", "") : "bot-pill-grok");


// Card ids named in a notice become links that jump to that card and expand it, the same jumpToCard the pinned Slack draft
// notices use. Only ids of cards the board has loaded count, so ordinary words are never linked.
const ID_CHAR = /[\w-]/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function cardIdsIn(text: string, ids: ReadonlySet<string>): string[] {
  return [...ids].filter((id) => id && text.includes(id));
}

function splitCardIds(text: string, ids: readonly string[], key: string): ReactNode {
  if (!ids.length) return text;
  const re = new RegExp(ids.map(escapeRe).join("|") || "(?!)", "g");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    const before = text[at - 1];
    const after = text[at + m[0].length];
    if ((before && ID_CHAR.test(before)) || (after && ID_CHAR.test(after))) continue;
    if (at > last) out.push(text.slice(last, at));
    out.push(<CardLink key={`${key}-${at}`} id={m[0]} />);
    last = at + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// Walk the rendered markdown and link card ids in its plain text only; text inside an existing link or button is left alone.
function linkCardIds(node: ReactNode, ids: readonly string[], key = "c"): ReactNode {
  if (!ids.length) return node;
  if (typeof node === "string") return splitCardIds(node, ids, key);
  if (Array.isArray(node)) return node.map((n, i) => linkCardIds(n, ids, `${key}-${i}`));
  if (isValidElement(node)) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    if (el.type === "a" || el.type === "button" || el.type === "code" || el.type === "pre" || el.props.children === undefined) return el;
    return cloneElement(el, undefined, Children.map(el.props.children, (c, i) => linkCardIds(c, ids, `${key}-${i}`)));
  }
  return node;
}

function CardLink({ id, label }: { id: string; label?: string }) {
  return (
    <button
      type="button"
      className="card-link notice-card-link"
      title={"Jump to card " + id}
      onClick={(e) => {
        e.stopPropagation();
        void jumpToCard(id);
      }}
    >
      {label ?? id}
    </button>
  );
}

/** The newest open card about the PR a notice link names (pr:/mypr:/prc:/chk:<repo>/<n>), or undefined. */
export function openCardForPr(link: string, openCards: readonly Decision[]): Decision | undefined {
  const p = /^https?:/.test(link) ? null : prRefOf(link);
  if (!p) return undefined;
  return openCards.filter((d) => cardIsAboutPr(String(d.id), reviewPr(d), p)).sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))[0];
}

// The "About card" line under a notice. A card id jumps to the card. A PR ref (Dec 24 2026, Eric: "No link" on QA's pr:rows-backend/2718)
// jumps to that PR's open card, labelled #<n>, and links the GitHub PR when no card on Home is about it.
function NoticeLink({ link, cardIds, openCards }: { link: string; cardIds: ReadonlySet<string>; openCards: readonly Decision[] }) {
  const pr = /^https?:\/\//.test(link) ? null : prRefOf(link);
  const prCard = pr ? openCardForPr(link, openCards) : undefined;
  return (
    <p className="notice-link">
      {/^https?:\/\//.test(link) ? (
        <a href={link} target="_blank" rel="noopener noreferrer">
          {link}
        </a>
      ) : cardIds.has(link) ? (
        <span>
          About card <CardLink id={link} />
        </span>
      ) : pr && prCard ? (
        <span>
          About PR <CardLink id={String(prCard.id)} label={`#${pr.number}`} />
        </span>
      ) : pr ? (
        <span>
          About PR{" "}
          <a className="card-link" href={prUrlOf(pr)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            #{pr.number}
          </a>
        </span>
      ) : (
        <span>About card {link}</span>
      )}
    </p>
  );
}

// The title and body of one notice: open by default; collapsed (via the chevron or a click), each is clipped to a line. Missing or empty text renders nothing (the helpers are null-safe).
function NoticeText({ n, cardIds }: { n: BoardNotification; cardIds: ReadonlySet<string> }) {
  const [open, setOpen] = useState(true);
  const title = isCompleteTitle(n.title) ? n.title : "";
  const body = bodyAfterTitle(n.text, n.title);
  const ids = useMemo(() => cardIdsIn(`${title} ${body} ${n.link ?? ""}`, cardIds).sort((a, b) => b.length - a.length), [title, body, n.link, cardIds]);
  if (!title && !body) return null;
  const toggle = (e: { target: EventTarget }) => {
    if (!(e.target as HTMLElement).closest?.("a,button")) setOpen((o) => !o);
  };
  return (
    <div className={`notice-content${open ? " open" : ""}`} onClick={toggle}>
      <CollapseChevron collapsed={!open} onToggle={() => setOpen((o) => !o)} label="notification" />
      {title && (
        <p className="notice-title">
          {linkCardIds(RichText({ text: title, k: `nt-${n.id}`, className: "md md-frag" }), ids)}
        </p>
      )}
      {body && linkCardIds(Markdown({ text: body, className: "md notice-text" }), ids)}
    </div>
  );
}

/** One open Slack draft card, as its pinned notice shows it. */
export type SlackNotice = { id: string; bot: string; channel: string; preview: string };

const previewOf = (text: string) => text.replace(/\s+/g, " ").trim();

export function slackNoticeOf(d: Decision): SlackNotice {
  const text = d.slack?.text ?? "";
  return {
    id: d.id,
    bot: raisedByOf(d) ?? "Bot",
    channel: d.slack?.channel ?? "Slack",
    preview: previewOf(text) || previewOf(d.title ?? d.question ?? ""),
  };
}

/** The outbox item's own time: when he clicked, else its last send attempt. */
function outboxAt(item: OutboxItem): number {
  const clicked = Date.parse(item.clicked_at);
  return Number.isNaN(clicked) ? Date.parse(item.last_at ?? "") : clicked;
}

/**
 * Was the card re-raised after this outbox item? `reraised_at` moves only on a re-raise (`updated_at` also moves on an
 * answer or a note), so it decides when present; older cards without it fall back to `updated_at`. Unknown times: no.
 */
function raisedAfter(d: Decision, item: OutboxItem): boolean {
  const stamp = d as Decision & { reraised_at?: string };
  const raised = Date.parse(stamp.reraised_at ?? stamp.updated_at ?? "");
  const acted = outboxAt(item);
  return Number.isFinite(raised) && Number.isFinite(acted) && raised > acted;
}

/**
 * The Slack draft cards still waiting for Send to Slack / Don't send, as pinned notices: the same open cards Home lists
 * (needsYou + isHomeQuestion), minus any whose Send, Don't send or revise note is queued in the shared outbox, or sent and not followed by a re-raise of the card
 * (answered here, or in another tab, before the board catches up; a re-raise of the same id after his action shows it again). A failed outbox item leaves the card open, so its notice stays.
 */
export function openSlackNotices(
  decisions: readonly Decision[],
  localRecords: Record<string, unknown>,
  outbox: readonly OutboxItem[],
  ctx: StaleContext = {},
): SlackNotice[] {
  return needsYou([...decisions], localRecords, ctx)
    .filter((d) => isHomeQuestion(d) && isSlackDraft(d))
    .filter((d) => {
      const last = latestFor(outbox, d.id, ["answer", "revise"]);
      if (!last || (last.state !== "queued" && last.state !== "sent")) return true;
      // Still on its way to the board: hide it now.
      if (last.state === "queued") return false;
      // Sent: hide it only while the card is the copy he acted on. A re-raise after his Send / Don't send / revise note
      // (the bot updated the same card id, e.g. after his change note) brings the pinned notice back, like Home does.
      return raisedAfter(d, last);
    })
    .sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0))
    .map(slackNoticeOf);
}

function SlackNoticeRow({ s }: { s: SlackNotice }) {
  const jump = () => void jumpToCard(s.id);
  return (
    <li data-slack-notice-id={s.id} className="notice notice-slack">
      <ErrorBoundary name={"slack-notice:" + s.id}>
        <span className={"notice-avatar " + avatarClass(s.bot)} aria-hidden="true">
          {initial(s.bot)}
        </span>
        <div
          className="notice-bubble slack-notice-bubble"
          role="link"
          tabIndex={0}
          aria-label={"Slack draft for " + s.channel + ": jump to card"}
          onClick={jump}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              jump();
            }
          }}
        >
          <p className="notice-meta">
            <strong className={"notice-bot " + avatarClass(s.bot)}>{s.bot}</strong>
            <span className="slack-notice-kicker">Slack draft</span>
            <span className="slack-notice-channel">{s.channel}</span>
          </p>
          {s.preview && <p className="slack-notice-preview">{s.preview}</p>}
          <button
            type="button"
            className="slack-notice-jump"
            onClick={(e) => {
              e.stopPropagation();
              jump();
            }}
          >
            Jump to card →
          </button>
        </div>
      </ErrorBoundary>
    </li>
  );
}

export function Notifications({
  items,
  decisions = [],
  localRecords = {},
  staleCtx,
  now = new Date(),
}: {
  items: BoardNotification[];
  decisions?: readonly Decision[];
  localRecords?: Record<string, unknown>;
  staleCtx?: StaleContext;
  now?: Date;
}) {
  const [hidden, setHidden] = useState<Set<number>>(() => new Set());
  const pending = useRef(new Set<number>());
  const outbox = useOutboxItems();
  const queuedDismissals = dismissedIds(outbox);
  const slackDrafts = openSlackNotices(decisions, localRecords, outbox, staleCtx);
  const cardIds = useMemo(() => new Set(decisions.map((d) => String(d.id))), [decisions]);
  const openCards = useMemo(() => needsYou([...decisions], localRecords, staleCtx ?? {}), [decisions, localRecords, staleCtx]);

  // Oldest first, so a new note is added at the bottom.
  const visible = oldestFirst(items.filter((n) => !n.cleared_at && !hidden.has(n.id) && !queuedDismissals.has(n.id)));
  const count = visible.length + slackDrafts.length;
  const shownKey = visible.map((n) => n.id).join(",");
  useEffect(() => { if (shownKey) track({ kind: "notice.displayed", ids: shownKey.split(",").map(Number) }); }, [shownKey]);

  const hide = (ids: number[]) =>
    setHidden((s) => {
      const next = new Set(s);
      for (const id of ids) next.add(id);
      return next;
    });

  // Queue one dismissal item with these ids and hide them now; false when there is no shared outbox.
  const queue = (ids: number[]): boolean => {
    const box = getSharedOutbox();
    if (!box) return false;
    hide(ids);
    void box
      .enqueue({ kind: "dismiss", key: `notifications:${ids.join(",")}`, label: "Dismiss notification", payload: { ids } })
      .then(() => box.flush())
      .catch(() => undefined);
    return true;
  };

  const clearOne = (id: number) => {
    if (pending.current.has(id) || hidden.has(id)) return;
    if (queue([id])) return;
    pending.current.add(id);
    void postClear({ id }).then((ok) => {
      pending.current.delete(id);
      if (ok) hide([id]);
    });
  };

  const dismissAll = () => {
    const ids = visible.map((n) => n.id);
    if (ids.length === 0) return;
    if (queue(ids)) return;
    for (const id of ids) pending.current.add(id);
    void postClear({ all: true }).then((ok) => {
      for (const id of ids) pending.current.delete(id);
      if (ok) hide(ids);
    });
  };

  return (
    <section className="feed" aria-label="Notifications">
      <header className="feed-head">
        <span className="feed-title">
          <h2>Notifications</h2>
          <Badge count={count} className="feed-count" label={`${count} notifications`} />
        </span>
        {visible.length > 0 && (
          <button type="button" className="feed-dismiss" onClick={dismissAll}>
            Dismiss all
          </button>
        )}
      </header>
      {count === 0 ? (
        <p className="feed-empty">No notifications yet.</p>
      ) : (
        <ol className="feed-list">
          {/* Open Slack drafts, derived live from the board: pinned on top, gone as soon as the card is sent or declined. */}
          {slackDrafts.map((s) => (
            <SlackNoticeRow key={"slack:" + s.id} s={s} />
          ))}
          {visible.map((n) => (
            <li key={n.id} data-notice-id={n.id} className="notice">
              <ErrorBoundary name={`notice:${n.id}`}>
              <span className={`notice-avatar ${avatarClass(n.bot)}`} aria-hidden="true">
                {initial(n.bot)}
              </span>
              <div className="notice-bubble">
                <button type="button" className="notice-clear" aria-label="Clear notification" onClick={() => clearOne(n.id)}>
                  ×
                </button>
                <p className="notice-meta">
                  <strong className={`notice-bot ${avatarClass(n.bot)}`}>{n.bot}</strong>
                  <time dateTime={n.created_at}>{noticeTime(n.created_at, now)}</time>
                </p>
                <NoticeText n={n} cardIds={cardIds} />
                {n.next_update && <p className="notice-next">Next update by {n.next_update}</p>}
                {n.link && <NoticeLink link={n.link} cardIds={cardIds} openCards={openCards} />}
              </div>
              </ErrorBoundary>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
