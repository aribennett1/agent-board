import { useEffect, useState, type ReactNode } from "react";
import { useNow } from "./useNow";
import { Markdown } from "./markdown";
import { TIME_ZONE } from "./config";
import { prRef } from "./others";
import { PR_DETAIL_PATH } from "./useLiveBoard";
import { sortReviews } from "./reviewSort";
import { ReviewSortLabels, useReviewSort } from "./ReviewSortControl";
import { ReviewStatusBadge, WaitingOn } from "./PrStatus";
import { MyPrHead, MyPrRow } from "./MyPrRow";
import type { Ticket } from "./data/types";
import { SplitButton } from "./sendTo";
import { GrowingTextarea } from "./GrowingTextarea";
import { messageStatusText } from "./MessageAssistant";
import { useOffline } from "./offline";
import { useOutboxItems } from "./useOutboxItems";
import { latestFor, OUTBOX_LABEL, type OutboxItem } from "./outbox";
import { weekdayTimeET } from "./stamp";
import type { MessageRecord } from "./delivery";
import type { BoardItem } from "./messages";
import { TicketTimeline } from "./TicketTimeline";
import { isBoardBot, type BoardBot } from "./raisedBy";
import { ago, elapsed, groupPlanner, groupMine, groupOthers, groupTickets, isQaDrafted, isReviewRequested, linesChanged, nudgeLabel, nudgeNote, nudgeReadyAt, priorityName, showNudge, ticketPrLine, type FeedLabel, type FeedMeta, type FeedPr, type FeedTicket, type Group } from "./liveLists";

// My tickets, My PRs and Others' PRs: compact rows grouped under plain headings, filled by the server's own timer.
// A row shows the facts on two lines; the chevron opens the description and anything left to address.

const CLOCK = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" });
const stamp = (iso?: string) => (iso && !Number.isNaN(Date.parse(iso)) ? `${CLOCK.format(Date.parse(iso)).replace(/[\u202f\u00a0]/g, " ")} ET` : "never");

function Labels({ labels }: { labels?: FeedLabel[] }) {
  return (
    <>
      {(labels ?? []).map((l) => (
        <span key={l.name} className="lbl" style={l.color ? { borderColor: `#${l.color}` } : undefined}>
          <i style={l.color ? { background: `#${l.color}` } : undefined} aria-hidden="true" />
          {l.name}
        </span>
      ))}
    </>
  );
}

// Source status line under the header: when it last refreshed, or what is wrong and how to fix it.
function Source({ meta, which }: { meta?: FeedMeta; which: "github" | "linear" }) {
  const src = meta?.[which];
  if (!meta || !src) return <p className="live-note">Loading from {which === "github" ? "GitHub" : "Linear"}…</p>;
  if (which === "linear" && !(src as { configured: boolean }).configured)
    return <p className="live-note warn" role="status">Linear is not connected. Add LINEAR_API_KEY to the board's .env and restart it; tickets then load by themselves.</p>;
  return (
    <p className={src.ok ? "live-note" : "live-note warn"} role="status">
      {src.ok ? `Updated ${stamp(meta.fetched_at)} · refreshes every 2 minutes${which === "github" && meta.watch_synced_at ? ` · PR watch checked ${stamp(meta.watch_synced_at)}` : ""}` : `${which === "github" ? "GitHub" : "Linear"} fetch failed: ${src.error ?? "unknown error"}. Showing the last good list.`}
    </p>
  );
}

function Groups<T>({ groups, empty, row, head }: { groups: Group<T>[]; empty: string; row: (t: T) => ReactNode; head?: ReactNode }) {
  if (groups.length === 0) return <p className="panel-empty">{empty}</p>;
  return (
    <>
      {groups.map((g) => (
        <section key={g.key} className="live-group" aria-label={g.title}>
          <h3>
            {g.title} <span className="n">{g.items.length}</span>
          </h3>
          <ul className="live-list">{head}{g.items.map(row)}</ul>
        </section>
      ))}
    </>
  );
}

type PrExtras = { badge?: (p: FeedPr) => ReactNode; extra?: (p: FeedPr) => ReactNode };

// A row from an older feed may carry only title, author, who and link: fill the repo and number from the link.
const withRef = (p: FeedPr): FeedPr => {
  if (p.repo && p.number) return p;
  const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(p.link ?? "");
  return m ? { ...p, repo: m[1], number: Number(m[2]) } : p;
};

// The description and open comments of a row the board sent without them, loaded the first time the row opens.
type PrDetail = Pick<FeedPr, "body" | "unresolved">;
const prDetails = new Map<string, PrDetail>();
function usePrDetail(p: FeedPr, open: boolean): { detail?: PrDetail; failed: boolean } {
  const key = `${p.link}@${p.updated_at ?? ""}`;
  const [, setTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const need = open && !!p.detail_deferred && !!p.link && !prDetails.has(key);
  useEffect(() => {
    if (!need) return;
    let live = true;
    fetch(`${PR_DETAIL_PATH}?link=${encodeURIComponent(p.link)}`, { cache: "no-store", signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: PrDetail) => {
        prDetails.set(key, { body: d.body, unresolved: d.unresolved });
        if (live) setTick((n) => n + 1);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [need, key, p.link]);
  return { detail: prDetails.get(key), failed };
}

// The opened part of a row: failing checks, comments left to address, the description and the branch.
function PrBody({ p, waiting, failed, others, x }: { p: FeedPr; waiting: boolean; failed: boolean; others: boolean; x: PrExtras }) {
  const failing = p.checks?.failing ?? [];
  const unresolved = p.unresolved ?? [];
  return (
          <div className="live-body">
            {failing.length > 0 && <p className="live-fail">Failing checks: {failing.join(", ")}</p>}
            {unresolved.length > 0 && (
              <div className="live-threads">
                <h4>{others ? "Open review comments" : "Comments left for you to address"} ({p.unresolved_count})</h4>
                <ul>
                  {unresolved.map((u, i) => (
                    <li key={i}>
                      <a href={u.url} target="_blank" rel="noopener noreferrer"><b>{u.author}</b> on <code>{u.path || "the PR"}</code></a>
                      <p>{u.body}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <h4>Description</h4>
            {waiting ? (
              <p className="live-empty">{failed ? "Could not load the description." : "Loading…"}</p>
            ) : p.body?.trim() ? (
              <Markdown text={p.body} className="md live-desc" />
            ) : (
              <p className="live-empty">No description.</p>
            )}
            {x.extra?.(p)}
            <p className="live-branch">{p.branch} → {p.base} · {linesChanged(p)}</p>
          </div>
  );
}

// Others' PRs. (Eric's own rows are MinePr / MyPrRow.)
function PrRow({ p: raw, x }: { p: FeedPr; x: PrExtras }) {
  const [open, setOpen] = useState(false);
  const lazy = usePrDetail(raw, open);
  const p = withRef(lazy.detail ? { ...raw, ...lazy.detail } : raw);
  const waiting = !!raw.detail_deferred && !lazy.detail;
  const status = p.pr_status;
  return (
    <li className={`live-row${open ? " open" : ""}`} data-pr={`${p.repo}/${p.number}`}>
      <button type="button" className="chev-btn row-chev" aria-expanded={open} aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen((o) => !o)}>
        <span className="chev" aria-hidden="true" />
      </button>
      <div className="live-main">
        <div className="live-line1">
          <span className="live-ref">{prRef(p.link) ?? `${p.repo} #${p.number}`}</span>
          <a className="live-title" href={p.link} target="_blank" rel="noopener noreferrer">{p.title}</a>
          <span className="live-chips">
            {status && <ReviewStatusBadge status={status} />}
            {x.badge?.(p)}
          </span>
        </div>
        <div className="live-line2 muted">
          <span>{p.author}</span>
          {!isReviewRequested(p) && <span className={isReviewRequested(p) || isQaDrafted(p) ? "strong" : undefined}>{p.who}</span>}
          <Labels labels={p.labels} />
          <span title="Comments">{p.comments ?? 0} comments</span>
          {(p.unresolved_count ?? 0) > 0 && <span className="strong">{p.unresolved_count} unresolved</span>}
          <span className="diff" title={`${p.files ?? 0} files`}>
            <b className="add">+{p.additions ?? 0}</b> <b className="del">{`\u2212${p.deletions ?? 0}`}</b>
          </span>
          <span>{p.files ?? 0} files</span>
          <span>{p.reviews ?? 0} reviews</span>
          <span className="when">{ago(p.updated_at)}</span>
        </div>
        {status && <WaitingOn status={status} />}
        {open && <PrBody p={p} waiting={waiting} failed={lazy.failed} others x={x} />}
      </div>
    </li>
  );
}

// One of Eric's PRs: the column row (src/MyPrRow.tsx) and, when opened, the same description and comments body.
function MinePr({ p: raw }: { p: FeedPr }) {
  const [open, setOpen] = useState(false);
  const lazy = usePrDetail(raw, open);
  const p = withRef(lazy.detail ? { ...raw, ...lazy.detail } : raw);
  return (
    <MyPrRow p={p} open={open} onToggle={() => setOpen((o) => !o)}>
      {open && <PrBody p={p} waiting={!!raw.detail_deferred && !lazy.detail} failed={lazy.failed} others={false} x={{}} />}
    </MyPrRow>
  );
}

// On the PRs tab, `toggle` is the My PRs | Others' PRs switch: the heading becomes "PRs" and the toggle sits under it.
export function MyPrs({ items, meta, toggle }: { items: FeedPr[]; meta?: FeedMeta; toggle?: ReactNode }) {
  return (
    <div className="view live">
      <header className="view-head">
        <h1>{toggle ? "PRs" : "My PRs"}</h1>
        {toggle}
        <p>Your open pull requests, and the comments others left for you to address.</p>
        <Source meta={meta} which="github" />
      </header>
      <Groups groups={groupMine(items)} empty="No open PRs of yours." head={<MyPrHead />} row={(p) => <MinePr key={p.link} p={p} />} />
    </div>
  );
}

export function OthersPrs({ items, meta, x = {}, toggle }: { items: FeedPr[]; meta?: FeedMeta; x?: PrExtras; toggle?: ReactNode }) {
  const [sort, pickSort] = useReviewSort();
  return (
    <div className="view live">
      <header className="view-head">
        <h1>{toggle ? "PRs" : "Others' PRs"}</h1>
        {toggle}
        <p>Other people's open PRs waiting on your review, that QA drafted a review for, or that you are part of.</p>
        <Source meta={meta} which="github" />
        <ReviewSortLabels sort={sort} onPick={pickSort} />
      </header>
      <Groups groups={groupOthers(items).map((g) => ({ ...g, items: sortReviews(g.items, sort, (p) => ({ author: p.author, number: p.number })) }))} empty="No open PRs from others involve you." row={(p) => <PrRow key={p.link} p={p} x={x} />} />
    </div>
  );
}

function TicketRow({ t }: { t: FeedTicket }) {
  return (
    <li className="live-row ticket-row" data-ticket={t.id}>
      <div className="live-main">
        <div className="live-line1">
          <span className="live-ref">{t.id}</span>
          {t.link ? <a className="live-title" href={t.link} target="_blank" rel="noopener noreferrer">{t.title}</a> : <span className="live-title">{t.title}</span>}
          <span className="live-chips">
            {priorityName(t.priority) && <span className={`prio prio-${t.priority}`}>{priorityName(t.priority)}</span>}
            <span className="status-pill"><i style={t.status_color ? { background: t.status_color } : undefined} aria-hidden="true" />{t.status}</span>
          </span>
        </div>
        <div className="live-line2">
          {t.project && <span>{t.project}</span>}
          <Labels labels={t.labels} />
          {t.due && <span>Due {t.due}</span>}
          {(t.prs ?? []).map((u) => {
            const m = /\/([^/]+)\/pull\/(\d+)/.exec(u);
            return <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="pr-link">PR {m ? `${m[1]} #${m[2]}` : ""}</a>;
          })}
          <span className="when">{ago(t.updated_at)}</span>
        </div>
      </div>
    </li>
  );
}

export function MyTickets({ items, meta }: { items: FeedTicket[]; meta?: FeedMeta }) {
  return (
    <div className="view live">
      <header className="view-head">
        <h1>My tickets</h1>
        <p>Your open Linear tickets, grouped by status.</p>
        <Source meta={meta} which="linear" />
      </header>
      <Groups groups={groupTickets(items)} empty="No open tickets assigned to you." row={(t) => <TicketRow key={t.id} t={t} />} />
    </div>
  );
}

const AGO = (iso?: string | null) => (iso ? ago(iso) : "no touch yet");

const NUDGE_PATH = "/__ab/tickets/nudge";

// Wakes a bot about the ticket: the button and the same bot picker the cards use. The picker starts on the bot the row waits on
// (the server's nudge.bot), or Planner; the server refuses a row that waits on Eric, product or Linear only when no bot was picked.
function NudgeButton({ t }: { t: Ticket }) {
  const now = useNow();
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [sentAt, setSentAt] = useState<string | undefined>();
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<BoardBot | null>(null);
  const n = t.nudge;
  const bot: BoardBot = picked ?? (isBoardBot(n?.bot) ? n.bot : "Planner");
  const ready = nudgeReadyAt(t, bot, now, sentAt);
  const note = nudgeNote(t, bot, now, sentAt);
  const justNow = state === "done" && !!sentAt && now.getTime() - Date.parse(sentAt) < 60_000;
  const click = async () => {
    setState("busy");
    setError("");
    try {
      const r = await fetch(NUDGE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket: t.id, bot }), signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Nudge failed (${r.status})`);
      setSentAt(j.nudged_at ?? new Date().toISOString());
      setState("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nudge failed");
      setState("idle");
    }
  };
  return (
    <span className="nudge">
      <SplitButton ghost={!n?.emphasized} bot={bot} onBot={(b) => { setPicked(b); setState("idle"); }} onClick={click} disabled={state === "busy" || !!ready} title={ready ? `You can nudge again at ${stamp(ready)}` : undefined} pickerLabel="Nudge a different bot">
        {state === "busy" ? "Nudging…" : justNow ? "Nudged just now" : nudgeLabel(n, bot)}
      </SplitButton>
      {note && !justNow && <span className={note.warn ? "nudge-note warn" : "nudge-note"}>{note.text}</span>}
      {error && <span className="nudge-note warn" role="alert">{error}</span>}
    </span>
  );
}

/** What the note box says under a ticket: the newest local message's state (times in ET), else the server's last note time. */
export function noteStatusText(rec: MessageRecord | undefined, webhookConfigured: boolean, offline: boolean, outbox: Pick<OutboxItem, "state"> | undefined, notedAt?: string | null): string {
  if (rec && rec.status !== "delivered") return outbox?.state === "closed" ? OUTBOX_LABEL.closed : messageStatusText(rec, webhookConfigured, offline, outbox, "Planner");
  const at = rec ? rec.last_at ?? rec.payload.sent_at : notedAt;
  return at && !Number.isNaN(Date.parse(at)) ? `Sent to Planner · ${weekdayTimeET(at)}` : "";
}

export type PlannerNote = { onSend?: (item: BoardItem, text: string) => void; latest?: Map<string, MessageRecord>; webhookConfigured?: boolean };

// One short note to Planner about a ticket. Goes out as an item.message (the answers path: outbox, wake, ledger).
function TicketNote({ t, note }: { t: Ticket; note?: PlannerNote }) {
  const [text, setText] = useState("");
  const offline = useOffline().offline;
  const outbox = useOutboxItems();
  const item: BoardItem = { item_id: t.id, item_section: "tickets", item_title: `${t.id} ${t.name ?? t.title}`, ...(t.link ? { item_link: t.link } : {}), ...(t.stage ? { item_status: t.stage } : {}) };
  const rec = note?.latest?.get(`tickets|${t.id}`);
  const status = noteStatusText(rec, note?.webhookConfigured ?? true, offline, rec && latestFor(outbox, rec.payload.message_id, ["message"]), t.noted_at);
  const canSend = !!note?.onSend && text.trim() !== "";
  const send = () => {
    if (!canSend) return;
    note!.onSend!(item, text);
    setText("");
  };
  return (
    <form className="ticket-note" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <GrowingTextarea className="composer-input" rows={1} value={text} onChange={setText} onSubmit={send} aria-label={`Note to Planner about ${t.id}`} placeholder="Tell Planner about this ticket" />
      <button type="submit" className="btn" disabled={!canSend}>Send</button>
      {status && <span className={`msg-status ${rec?.status ?? "delivered"}`} aria-live="polite">{status}</span>}
    </form>
  );
}

function PlannerRow({ t, note }: { t: Ticket; note?: PlannerNote }) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const current = t.progress?.steps.find((s) => s.state === "current");
  const prLine = ticketPrLine(t);
  return (
    <li className={open ? "live-row ticket-row open" : "live-row ticket-row"} data-ticket={t.id}>
      <button type="button" className="chev-btn row-chev" aria-expanded={open} aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen((o) => !o)}>
        <span className="chev" aria-hidden="true" />
      </button>
      <div className="live-main">
        <div className="live-line1">
          <a className="live-ref" href={t.link} target="_blank" rel="noopener noreferrer">{t.id}</a>
          <span className="live-title">{t.name ?? t.title}</span>
          <span className="live-chips">
            {t.linear_state && <span className="muted">{t.linear_state}</span>}
            {(t.received || t.blockers?.includes("Not sent to Planner")) && <span className={t.received ? "reason-chip" : "reason-chip warn"}>{t.received ? "Planner has it" : "Not sent to Planner"}</span>}
            <span className="status-pill">{t.stage}</span>
            {t.stage_source && <span className="muted stage-source">{t.stage_source}</span>}
            {(t.blockers ?? []).filter((b) => b !== "Not sent to Planner").map((b) => (
              <span key={b} className={b === "Waiting on you" ? "reason-chip needs-you" : b === "Stalled" ? "reason-chip warn" : "reason-chip"}>{b}</span>
            ))}
          </span>
        </div>
        {prLine && (
          <div className="live-line2 ticket-pr-line">
            <span>{prLine.before}<a href={prLine.link} target="_blank" rel="noopener noreferrer">#{prLine.number}</a>{prLine.after}</span>
          </div>
        )}
        <div className="live-line2">
          {t.stalled_reason && <span className="strong">{t.stalled_reason}</span>}
          {current?.at && <span className="strong">{current.label} · {elapsed(now.getTime() - Date.parse(current.at))}</span>}
          {t.received && <span>last Planner touch {AGO(t.last_bot_touch)}</span>}
          {(t.open_cards ?? []).map((c) => (
            <a key={c.id} href={`#decision/${c.id}`} className="pr-link">{c.title}</a>
          ))}
          {t.product_link && <a href={t.product_link} target="_blank" rel="noopener noreferrer" className="pr-link">Slack thread</a>}
          {showNudge(t) && <NudgeButton t={t} />}
        </div>
        <TicketNote t={t} note={note} />
        {open && <TicketTimeline id={t.id} progress={t.progress} />}
      </div>
    </li>
  );
}

export function PlannerTickets({ items, linear, note }: { items: Ticket[]; linear?: boolean; note?: PlannerNote }) {
  return (
    <div className="view live">
      <header className="view-head">
        <h1>Planner</h1>
        <p>Every open ticket of yours: whether Planner has it, its stage, what blocks it, and whether it stalled.</p>
        {!linear && <p className="live-note warn" role="status">Linear list not found (open-tickets.json); showing only tickets Planner has.</p>}
      </header>
      <Groups groups={groupPlanner(items)} empty="No open tickets." row={(t) => <PlannerRow key={t.id} t={t} note={note} />} />
    </div>
  );
}
