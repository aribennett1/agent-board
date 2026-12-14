import { useEffect, useState, type ReactNode } from "react";
import { CollapseChevron } from "./collapse";
import { prRef } from "./others";
import { weekdayTimeET } from "./stamp";
import { ago, type FeedLabel, type FeedPr, type FeedThread } from "./liveLists";
import { reviewerFaces, reviewerTitle, type ReviewerFace as ReviewerFaceData } from "./reviewerRings";
import { HelpKey } from "./HelpKey";
import { agoWords, waitRank } from "../../src/my-pr-status";
import { waitPhrase } from "./waitPhrase";
import { COLUMNS, MAIN_COL, type ColId } from "./columns";
import type { ColumnWidths } from "./useColumnWidths";
import { gateReqs, reqFor, staleNote, type ReqKey } from "./gateItems";
import { GateCell, GateIcon, TierPill } from "./GateCells";
import { LiveWorkChip } from "./LiveWorkChip";
import { PhpCheckChip } from "./PhpCheckChip";
import type { TimelineEvent } from "../../src/timeline-event";

export { waitPhrase };

// A PR as one dense GitHub-style line (a grid shared with the GhPrHead row above the list); the chevron opens a comments table,
// for My PRs what blocks the merge and a lazy Timeline, then `children` (the description, failing checks, QA drafts).
// The server works everything out (src/feed.ts, src/my-pr-status.ts); this only draws it.

export const PR_TIMELINE_PATH = "/__ab/pr-timeline";
const SHOWN = 6;
const GIST = 80;
const FACES = 3;
const DASH = "—";

const ext = (href: string) => (href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" });
const Link = ({ href, children }: { href?: string; children: ReactNode }) => (href ? <a href={href} {...ext(href)}>{children}</a> : <>{children}</>);

const clip = (t: string, n: number) => { const x = t.replace(/\s+/g, " ").trim(); return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x; };

/** Not answered: nobody of ours replied and it is still open. Answered: we replied, or it is resolved. */
export function splitThreads(threads: FeedThread[]): { open: FeedThread[]; answered: FeedThread[] } {
  return { open: threads.filter((t) => !t.reply && !t.resolved), answered: threads.filter((t) => t.reply || t.resolved) };
}

/** The GitHub labels as chips, each with its own colour. */
export function Labels({ labels }: { labels?: FeedLabel[] }) {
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

const avatar = (login: string) => `https://github.com/${login}.png?size=40`;
function Face({ login, title, cls }: { login: string; title: string; cls?: string }) {
  return <img className={`ghpr-av${cls ? ` ${cls}` : ""}`} src={avatar(login)} alt={login} title={title} loading="lazy" width={20} height={20} />;
}

const CHECK = "M9.54 3.2a.75.75 0 0 1 .06 1.06L5.6 8.7a.75.75 0 0 1-1.08.02L2.4 6.66a.75.75 0 0 1 1.06-1.06l1.52 1.52 3.5-3.86a.75.75 0 0 1 1.06-.06Z";
const XMARK = "M3.2 2.7a.75.75 0 0 0-1.06 1.06L4.94 6.5 2.14 9.3A.75.75 0 1 0 3.2 10.36L6 7.56l2.8 2.8A.75.75 0 0 0 9.86 9.3L7.06 6.5l2.8-2.74A.75.75 0 0 0 8.8 2.7L6 5.44 3.2 2.7Z";

function ReviewerBadge({ review }: { review: "approved" | "changes" }) {
  const ok = review === "approved";
  return (
    <i className={`rev-badge ${ok ? "check" : "x"}`} aria-hidden="true">
      <svg viewBox="0 0 12 12" width="8" height="8"><path fill="#fff" d={ok ? CHECK : XMARK} /></svg>
    </i>
  );
}

function ReviewerMark({ ring, review, login, title }: { ring?: "need" | "wait" | null; review?: "approved" | "changes" | null; login?: string; title?: string }) {
  return (
    <span className={`rev-face${ring ? ` ring-${ring}` : ""}`} data-ring={ring ?? undefined} data-review={review ?? undefined} title={title}>
      {login
        ? <img className="rev-av" src={avatar(login)} alt={login} loading="lazy" width={24} height={24} />
        : <span className="rev-av rev-av-blank" />}
      {review && <ReviewerBadge review={review} />}
    </span>
  );
}

function ReviewerFace({ face }: { face: ReviewerFaceData }) {
  return <ReviewerMark ring={face.ring} review={face.review} login={face.login} title={reviewerTitle(face)} />;
}

const RING_KEY = [
  { ring: "need" as const, review: null, text: "Comments you haven't answered (pulses)" },
  { ring: "wait" as const, review: null, text: "Waiting on them" },
  { ring: null, review: "approved" as const, text: "They approved" },
  { ring: null, review: "changes" as const, text: "They requested changes" },
];

const OPEN_ICON = "M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 6.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm0 8a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.25.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z";
const DRAFT_ICON = "M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 5.5a.75.75 0 0 1 .75.75v3.378a2.251 2.251 0 1 1-1.5 0V7.25a.75.75 0 0 1 .75-.75Zm-2.03-5.273a.75.75 0 0 1 1.06 0l.97.97.97-.97a.748.748 0 0 1 1.265.332.75.75 0 0 1-.205.729l-.97.97.97.97a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-.97-.97-.97.97a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l.97-.97-.97-.97a.75.75 0 0 1 0-1.06ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z";
const BUBBLE = "M1 2.75C1 1.784 1.784 1 2.75 1h10.5C14.216 1 15 1.784 15 2.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z";
const Icon = ({ d, cls, title }: { d: string; cls: string; title?: string }) => (
  <svg className={cls} viewBox="0 0 16 16" width="16" height="16" aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>{title && <title>{title}</title>}<path fill="currentColor" d={d} /></svg>
);

function Ci({ p }: { p: FeedPr }) {
  const c = p.checks;
  if (c) {
    const total = c.passed + c.failed + c.pending;
    if (total === 0) return null;
    if (c.failed > 0) return <span className="ghpr-ci bad" title={`${c.failed} failing`}>✕ {c.passed}/{total}</span>;
    if (c.pending > 0) {
      const q = c.queued && c.queued_since ? ` · queued ${agoWords(Date.now() - Date.parse(c.queued_since))}` : "";
      return <span className="ghpr-ci wait" title={`${c.pending} pending${q ? `, ${c.queued} queued since ${c.queued_since}` : ""}`}>● {c.passed}/{total}{q}</span>;
    }
    return <span className="ghpr-ci ok">✓ {c.passed}/{total}</span>;
  }
  if (p.ci === "failing") return <span className="ghpr-ci bad">✕ CI</span>;
  if (p.ci === "pending") return <span className="ghpr-ci wait">● CI</span>;
  return p.ci === "passing" ? <span className="ghpr-ci ok">✓ CI</span> : null;
}

/** The comments table: change requests first, then threads we have not answered, then the answered ones. */
function CommentsTable({ p }: { p: FeedPr }) {
  const [all, setAll] = useState(false);
  const { open, answered } = splitThreads(p.threads ?? []);
  const rows = [
    ...(p.change_requests ?? []).map((c) => ({ key: `c:${c.by}`, who: c.by, gist: c.gist, url: c.url, status: "changes" as const, reply: undefined as string | undefined })),
    ...[...open, ...answered].map((t) => ({ key: t.id || t.url, who: t.author, gist: t.gist, url: t.url, status: t.reply ? ("yes" as const) : t.resolved ? ("resolved" as const) : ("no" as const), reply: t.reply?.url })),
  ];
  if (rows.length === 0) return <p className="muted ghpr-none">No review threads</p>;
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <>
      <table className="ghpr-ctbl">
        <thead><tr><th>Who</th><th>Comment</th><th>Our reply?</th><th>Reply</th></tr></thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.key}>
              <td className="who"><Face login={r.who} title={r.who} />{r.who}</td>
              <td className="gist"><Link href={r.url}>{clip(r.gist || (p.detail_deferred ? "Loading…" : "(no text)"), GIST)}</Link></td>
              <td className={`st st-${r.status}`}>{{ yes: "Yes", no: "No", resolved: "Resolved", changes: "Changes requested" }[r.status]}</td>
              <td>{r.reply ? <Link href={r.reply}>reply</Link> : DASH}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > SHOWN && <button type="button" className="mypr-more" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `+${rows.length - SHOWN} more`}</button>}
    </>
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
      <span className="mypr-sub"><CollapseChevron collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} label="timeline" /></span>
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


const GATE_COLS: (ColId & ReqKey)[] = ["approvals", "required", "changes", "qa", "bugbot", "security", "other", "ci", "conflict"];

/** The key for the PR table's columns (the same circled-? help popover the reviewer rings used). */
function ColumnsKey() {
  return (
    <HelpKey label="What do the My PRs columns mean?">
      <p style={{ margin: "0 0 6px" }}><b>Review gate</b> is the GitHub comment on each PR: its tier says how many people must approve. Tier 1 = 1, Tier 2 = 2, Tier 3 = 3 (one of them named). The board reads it every 2 minutes.</p>
      <ul>
        <li><GateIcon s="ok" /> Met</li>
        <li><GateIcon s="missing" /> Missing: someone has to act</li>
        <li><GateIcon s="wait" /> In progress (checks running)</li>
        <li><span className="gm-cell stale"><GateIcon s="ok" /></span> Faded, tier says "old": the gate has not re-run since the last push</li>
        <li>· Nothing to show (a draft, or the gate has not reported yet)</li>
        <li>Cally, Bugbot and Security are the review bots. CI and Merge come from GitHub, not the gate. Other is any line the gate adds that the board does not know.</li>
      </ul>
      <p style={{ margin: "8px 0 4px" }}><b>Faces under the title</b></p>
      <ul>
        {RING_KEY.map((k) => (
          <li key={k.text}><ReviewerMark ring={k.ring} review={k.review} /> {k.text}</li>
        ))}
      </ul>
      <p style={{ margin: "8px 0 0" }}>Drag the edge between two column titles to resize; double-click it to reset. Your widths are remembered.</p>
    </HelpKey>
  );
}

/** The header row: one title per column with a drag handle on its right edge (widths shared by every group's header and rows). */
export function GhPrHead({ cw }: { cw: ColumnWidths }) {
  return (
    <li className="ghpr-head">
      <span /><span />
      {[MAIN_COL, ...COLUMNS].map((c) => (
        <span key={c.id} className={`ghpr-hc${c.id === "updated" ? " r" : ""}`} title={c.title}>
          {c.label}
          {c.id === "pr" && <ColumnsKey />}
          <span
            className="col-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize the ${c.label} column`}
            aria-valuenow={cw.widths[c.id]}
            aria-valuemin={c.min}
            tabIndex={0}
            {...cw.resizeProps(c.id)}
          />
        </span>
      ))}
    </li>
  );
}

/** One My PRs row. */
export function GhPrRow({ p, open, onToggle, children }: { p: FeedPr; open: boolean; onToggle: () => void; children?: ReactNode }) {
  const s = p.my_status;
  const live = (s?.blockers ?? []).filter((b) => !b.contradicted);
  const first = live[0];
  const draft = p.state === "draft";
  const faces = reviewerFaces(p);
  const unanswered = splitThreads(p.threads ?? []).open.length;
  const rank = s ? waitRank(s) : 2;
  const ticket = p.ticket;
  const reqs = gateReqs(p);
  const stale = staleNote(p);
  return (
    <li className={`live-row ghpr mypr${open ? " open" : ""}${s ? ` wait-row-${["eric", "other", "calm"][rank]}` : ""}`} data-pr={`${p.repo}/${p.number}`}>
      <div className="ghpr-grid">
        <button type="button" className="chev-btn row-chev" aria-expanded={open} aria-label={open ? "Collapse" : "Expand"} onClick={onToggle}>
          <span className="chev" aria-hidden="true" />
        </button>
        <Icon d={draft ? DRAFT_ICON : OPEN_ICON} cls={`ghpr-state ${draft ? "draft" : "open"}`} title={draft ? "Draft" : "Open"} />
        <div className="ghpr-main">
          <div className="ghpr-l1">
            <a className="ghpr-title" href={p.link} target="_blank" rel="noopener noreferrer">{p.title}</a>
            <Labels labels={p.labels} />
            {ticket && <span className="ticket-ref"><a href={ticket.link} target="_blank" rel="noopener noreferrer">{ticket.id}</a>{ticket.stage && ticket.stage !== "PR open" && <span className="muted"> {ticket.stage}</span>}</span>}
          </div>
          <div className="ghpr-l2">
            <span>{prRef(p.link) ?? `${p.repo} #${p.number}`}</span>
            <LiveWorkChip w={p.live_work} />
            <PhpCheckChip c={p.php_check} />
            {s && <span className={`ghpr-stage ${draft ? "draft" : "ready"}`}>{draft ? "Draft" : "Ready for review"}</span>}
            {s?.qa && <span className={`ghpr-qa qa-${s.qa.state}`} title={s.qa.label}>{s.qa.label}</span>}
            <span>{p.author} opened {ago(p.created_at ?? p.updated_at)}</span>
            <Ci p={p} />
            {faces.length > 0 && (
              <span className="rev-stack" data-col="approved">
                {faces.slice(0, FACES).map((f) => <ReviewerFace key={f.login} face={f} />)}
                {faces.length > FACES && <span className="ghpr-av ghpr-more">+{faces.length - FACES}</span>}
              </span>
            )}
          </div>
        </div>
        <div className="ghpr-cmts" data-col="comments" title={`${p.comments ?? 0} comments`}>
          <Icon d={BUBBLE} cls="ghpr-cmt" />{p.comments ?? 0}
          {unanswered > 0 && <b className="ghpr-open" title="Threads we have not answered">{unanswered} open</b>}
        </div>
        <div className="gm-tiercell" data-col="tier"><TierPill p={p} /></div>
        {GATE_COLS.map((id) => <div key={id} className="gm-gcell" data-col={id}><GateCell r={reqFor(reqs, id)} stale={stale} /></div>)}
        <div className="ghpr-wait" data-col="waiting">
          {first
            ? <b className={`ghpr-pill w-${first.who} mypr-wait`} title={first.label}><Link href={first.link}>{waitPhrase(first, p.other_requested)}</Link></b>
            : <span className="muted">{DASH}</span>}
        </div>
        <div className="ghpr-upd muted" data-col="updated">{ago(p.updated_at)}</div>
      </div>
      {open && (
        <div className="ghpr-expand">
          <CommentsTable p={p} />
          <table className="ghpr-kv">
            <tbody>
              {(live.length > 0 || s?.unattended || s?.stalled) && (
                <tr>
                  <th>Blocking merge</th>
                  <td className="mypr-block">
                    {live.length > 0 && <ol>{live.map((b, i) => <li key={i} className={`who-${b.who}`}><Link href={b.link}>{b.label}</Link></li>)}</ol>}
                    {s?.unattended && <span className="wait-stalled">Nothing will move this. {s.unattended.reason}</span>}
                    {s?.stalled && <span className="wait-stalled">Stalled: nothing for {ago(s.stalled.since).replace(" ago", "")}</span>}
                  </td>
                </tr>
              )}
              {reqs.length > 0 && (
                <tr>
                  <th>Review gate</th>
                  <td className="gm-block">
                    <ol className="gm-list">{reqs.map((r, i) => <li key={i} className={r.state === "ok" ? "gm-met" : "gm-open"}><GateIcon s={r.state} /> {r.text}</li>)}</ol>
                    {stale && <span className="wait-stalled">{stale}</span>}
                  </td>
                </tr>
              )}
              <tr><th>Timeline</th><td><Timeline p={p} /></td></tr>
            </tbody>
          </table>
          {children}
        </div>
      )}
    </li>
  );
}
