import { useEffect, useState, type ReactNode } from "react";
import { CollapseChevron } from "./collapse";
import { prRef } from "./others";
import { weekdayTimeET } from "./stamp";
import { ago, type FeedLabel, type FeedPr, type FeedThread } from "./liveLists";
import { waitRank, type Blocker } from "../../src/my-pr-status";
import type { TimelineEvent } from "../../src/timeline-event";

// One of Eric's PRs as aligned columns: State, Labels, Approved by, Changes requested, Comments, Waiting on; under them what blocks the
// merge and a lazy Timeline. The server works everything out (src/feed.ts, src/my-pr-status.ts); this only draws it. A row from an
// older cached feed lacks the review fields and shows "—" for them.

export const PR_TIMELINE_PATH = "/__ab/pr-timeline";
const SHOWN = 3;
const GIST = 80;
const REPLY_GIST = 60;
const DASH = "—";

const ext = (href: string) => (href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" });
const Link = ({ href, children }: { href?: string; children: React.ReactNode }) => (href ? <a href={href} {...ext(href)}>{children}</a> : <>{children}</>);

const clip = (t: string, n: number) => { const x = t.replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x; };

/** "You", "Engineer", "Reviewers: a, b", "CI", "Product", "QA", "#n to merge". */
export function waitPhrase(b: Blocker, reviewers: string[] = []): string {
  switch (b.who) {
    case "eric": return "You";
    case "engineer": return "Engineer";
    case "reviewers": return reviewers.length ? `Reviewers: ${reviewers.join(", ")}` : "Reviewers";
    case "ci": return "CI";
    case "product": return "Product";
    case "qa": return "QA";
    case "base": {
      const n = /#(\d+)/.exec(b.label)?.[1] ?? /\/pull\/(\d+)/.exec(b.link ?? "")?.[1];
      return n ? `#${n} to merge` : "Base PR to merge";
    }
  }
}

/** Not answered: nobody of ours replied and it is still open. Answered: we replied, or it is resolved. */
export function splitThreads(threads: FeedThread[]): { open: FeedThread[]; answered: FeedThread[] } {
  return { open: threads.filter((t) => !t.reply && !t.resolved), answered: threads.filter((t) => t.reply || t.resolved) };
}

function Labels({ labels }: { labels?: FeedLabel[] }) {
  if (!labels?.length) return <span className="muted">{DASH}</span>;
  return (
    <>
      {labels.map((l) => (
        <span key={l.name} className="lbl" style={l.color ? { borderColor: `#${l.color}` } : undefined}>
          <i style={l.color ? { background: `#${l.color}` } : undefined} aria-hidden="true" />
          {l.name}
        </span>
      ))}
    </>
  );
}

function ThreadList({ title, items, answered }: { title: string; items: FeedThread[]; answered?: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, SHOWN);
  return (
    <div className={`mypr-threads ${answered ? "answered" : "unanswered"}`} data-list={answered ? "answered" : "not-answered"}>
      <h5>{title} <span className="n">{items.length}</span></h5>
      {items.length === 0 ? <span className="muted">{DASH}</span> : (
        <ul>
          {shown.map((t) => (
            <li key={t.id || t.url}>
              <Link href={t.url}><b>{t.author}</b></Link> <span className="gist">{clip(t.gist || "(no text)", GIST)}</span>
              {answered && (t.reply
                ? <span className="reply"> ↳ <b>We</b>: <span className="gist">{clip(t.reply.gist || "replied", REPLY_GIST)}</span>{t.reply.url && <> <Link href={t.reply.url}><small>reply</small></Link></>}</span>
                : <span className="reply muted"> ↳ Resolved</span>)}
            </li>
          ))}
        </ul>
      )}
      {items.length > SHOWN && <button type="button" className="mypr-more" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `+${items.length - SHOWN} more`}</button>}
    </div>
  );
}

type Loaded = { events?: TimelineEvent[]; error?: string };
const timelines = new Map<string, TimelineEvent[]>();

function Timeline({ p }: { p: FeedPr }) {
  const [collapsed, setCollapsed] = useState(true);
  const key = `${p.link}@${p.updated_at ?? ""}`;
  const [got, setGot] = useState<Loaded>({});
  const events = timelines.get(key) ?? got.events;
  useEffect(() => {
    if (collapsed || events || !p.link) return;
    let live = true;
    fetch(`${PR_TIMELINE_PATH}?link=${encodeURIComponent(p.link)}`, { cache: "no-store", signal: AbortSignal.timeout(20000) })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || String(r.status));
        return j.events as TimelineEvent[];
      })
      .then((ev) => { timelines.set(key, ev); if (live) setGot({ events: ev }); })
      .catch((e) => live && setGot({ error: e instanceof Error ? e.message : "failed" }));
    return () => { live = false; };
  }, [collapsed, events, key, p.link]);
  return (
    <div className="mypr-timeline">
      <span className="mypr-sub"><CollapseChevron collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} label="timeline" /> Timeline</span>
      {!collapsed && (events ? (
        <ol>
          {events.map((e, i) => (
            <li key={i} className={`tl-${e.kind}`}>
              <time dateTime={e.at}>{weekdayTimeET(e.at)}</time>{" "}
              {e.who && <b>{e.who} </b>}<Link href={e.url}>{e.text}</Link>
            </li>
          ))}
        </ol>
      ) : <p className="muted">{got.error ? `Could not load the timeline (${got.error}).` : "Loading…"}</p>)}
    </div>
  );
}

export function MyPrHead() {
  return (
    <li className="mypr-head" aria-hidden="true">
      <span>PR</span><span>State</span><span>Labels</span><span>Approved by</span><span>Changes requested</span><span>Comments</span><span>Waiting on</span>
    </li>
  );
}

export function MyPrRow({ p, open, onToggle, children }: { p: FeedPr; open: boolean; onToggle: () => void; children?: ReactNode }) {
  const s = p.my_status;
  const live = (s?.blockers ?? []).filter((b) => !b.contradicted);
  const first = live[0];
  const draft = p.state === "draft";
  const approved = p.approved_by ?? [];
  const changes = p.change_requests ?? [];
  const { open: unanswered, answered } = splitThreads(p.threads ?? []);
  const rank = s ? waitRank(s) : 2;
  return (
    <li className={`live-row mypr${open ? " open" : ""}${s ? ` wait-row-${["eric", "other", "calm"][rank]}` : ""}`} data-pr={`${p.repo}/${p.number}`}>
      <button type="button" className="chev-btn row-chev" aria-expanded={open} aria-label={open ? "Collapse" : "Expand"} onClick={onToggle}>
        <span className="chev" aria-hidden="true" />
      </button>
      <div className="live-main">
        <div className="mypr-grid">
          <div className="mypr-title">
            <span className="live-ref">{prRef(p.link) ?? `${p.repo} #${p.number}`}</span>
            {p.ticket && <span className="ticket-ref"><a href={p.ticket.link} target="_blank" rel="noopener noreferrer">{p.ticket.id}</a>{p.ticket.stage && p.ticket.stage !== "PR open" && <span className="muted"> {p.ticket.stage}</span>}</span>}
            <a className="mypr-name" href={p.link} target="_blank" rel="noopener noreferrer">{p.title}</a>
          </div>
          <div className="mypr-state" data-col="state"><span className={`state-chip ${draft ? "state-draft" : "state-ready"}`}>{draft ? "Draft" : "Ready for review"}</span></div>
          <div className="mypr-labels" data-col="labels"><Labels labels={p.labels} /></div>
          <div data-col="approved">{approved.length ? approved.join(", ") : <span className="muted">{DASH}</span>}</div>
          <div data-col="changes">
            {changes.length === 0 ? <span className="muted">{DASH}</span> : (
              <ul className="mypr-changes">
                {changes.map((c) => <li key={c.by}><b><Link href={c.url}>{c.by}</Link></b>{c.gist ? <>: <span className="gist">{clip(c.gist, GIST)}</span></> : null}</li>)}
              </ul>
            )}
          </div>
          <div data-col="comments">
            {p.threads ? (
              <>
                <ThreadList title="Not answered" items={unanswered} />
                <ThreadList title="Answered" items={answered} answered />
              </>
            ) : <span className="muted">{DASH}</span>}
          </div>
          <div className="mypr-wait" data-col="waiting">{first ? <b><Link href={first.link}>{waitPhrase(first, p.other_requested)}</Link></b> : <span className="muted">{DASH}</span>}</div>
        </div>
        {(live.length > 0 || s?.unattended || s?.stalled) && (
          <div className="mypr-block">
            <span className="mypr-sub">Blocking merge</span>
            {live.length > 0 && <ol>{live.map((b, i) => <li key={i} className={`who-${b.who}`}><Link href={b.link}>{b.label}</Link></li>)}</ol>}
            {s?.unattended && <span className="wait-stalled">Nothing will move this. {s.unattended.reason}</span>}
            {s?.stalled && <span className="wait-stalled">Stalled: nothing for {ago(s.stalled.since).replace(" ago", "")}</span>}
          </div>
        )}
        <Timeline p={p} />
        {children}
      </div>
    </li>
  );
}
