// Board-specific telemetry emitters built on src/telemetry.ts (the one writer). Each is observational: it reads
// values the caller already has, writes one or more events, and never throws or changes the caller's result.
import type { DatabaseSync } from 'node:sqlite';
import { attribute, emit, hashOf, normalizeBot, OWN_LOGINS, prOf, type TelemetryEvent } from './telemetry.ts';
import { currentCycle, ghOperation } from './telemetry-exec.ts';

type Json = Record<string, any>;
const safe = (fn: () => void) => { try { fn(); } catch { /* telemetry never breaks the board */ } };

/**
 * Hono middleware: one event per non-GET request (UI writes are human interventions; /webhooks/* are inbound
 * GitHub/Linear deliveries). Route pattern, method, status, duration and body size only. GET reads are not recorded.
 */
export function httpTelemetry() {
  return async (c: any, next: () => Promise<void>) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next();
    const started = Date.now();
    let threw = false;
    try {
      await next();
    } catch (e) {
      threw = true;
      throw e;
    } finally {
      safe(() => {
        const path: string = c.req.path;
        const route: string = c.req.routePath && c.req.routePath !== '/*' ? c.req.routePath : path;
        const inbound = path.startsWith('/webhooks/');
        const status = threw ? 500 : c.res?.status ?? null;
        emit({
          source: inbound ? 'webhook' : 'http',
          kind: inbound ? `inbound.${path.slice('/webhooks/'.length)}` : `${c.req.method} ${route}`,
          outcome: status === null ? 'unknown' : status < 400 ? 'ok' : `http_${status}`,
          occurred_at: new Date(started).toISOString(), ended_at: new Date().toISOString(), duration_ms: Date.now() - started,
          trigger: inbound ? 'external' : path.startsWith('/__ab/') || path.startsWith('/api/') ? 'human' : null,
          metrics: { http_status: status, request_bytes: Number(c.req.header('Content-Length')) || null },
          meta: { route, actor: inbound ? 'external' : 'human', github_event: inbound ? c.req.header('X-GitHub-Event') ?? null : null },
        });
      });
    }
  };
}

/** A webhook POST to a bot (deliver.ts, the /__ab/webhook forwarder, the wake webhook). Success is 'delivered', never 'completed'. */
export function webhookDelivery(f: {
  kind: string; event: unknown; recipient: unknown; via: unknown; http: number | null; ok: boolean | null; startedAt: number;
  outcome?: string; meta?: Json; refs?: unknown[];
}): void {
  safe(() => {
    const a = attribute({ refs: f.refs ?? [] });
    emit({
      source: 'webhook', kind: f.kind,
      outcome: f.outcome ?? (f.ok ? 'delivered' : f.ok === false ? 'failed' : 'unknown'),
      occurred_at: new Date(f.startedAt).toISOString(), ended_at: new Date().toISOString(), duration_ms: Date.now() - f.startedAt,
      bot: normalizeBot(f.recipient), pr: a.pr, ticket: a.ticket, repo: a.pr ? a.repo : null, work_category: a.pr ? a.work_category : null,
      attribution: a.attribution,
      metrics: { http_status: f.http },
      meta: { event: typeof f.event === 'string' ? f.event : null, recipient: normalizeBot(f.recipient), route_via: typeof f.via === 'string' ? f.via : null, ...(f.meta ?? {}) },
    });
  });
}

/**
 * Wakes in the `wakes` table (tasks, pr-watch). The board stores outcome 'nothing' when a wake is given up or
 * superseded without a check-in; that is not evidence nothing happened, so telemetry records it as
 * outcome 'expired_no_ack' with work_result 'unknown' (board data and UI are unchanged; docs/telemetry.md).
 */
export function wakeEvent(kind: 'wake.sent' | 'wake.ack' | 'wake.closed', w: Json, f: { outcome?: string | null; boardOutcome?: string | null; at?: string; reason?: string } = {}): void {
  safe(() => {
    const id = w?.id ?? null;
    let outcome = f.outcome ?? null;
    let workResult: string | null = null;
    if (kind === 'wake.closed') {
      const noAck = !w?.checkin_at;
      if (f.boardOutcome === 'nothing') { outcome = noAck ? 'expired_no_ack' : 'expired_after_ack'; workResult = 'unknown'; }
      else { outcome = f.boardOutcome ?? outcome; workResult = f.boardOutcome ?? null; }
    }
    emit({
      source: 'wake', kind, outcome,
      event_uid: id != null ? `wake:${w?.task_id ?? ''}:${id}:${kind}` : undefined,
      occurred_at: f.at,
      bot: normalizeBot(w?.bot),
      trigger: w?.rewake_of ? 'rewake' : typeof w?.reason === 'string' ? w.reason.slice(0, 120) : null,
      metrics: { wake_id: id, cycle: w?.cycle ?? null, rewake_of: w?.rewake_of ?? null },
      meta: { task_id: w?.task_id ?? null, reason: f.reason ?? null, board_outcome: f.boardOutcome ?? null, work_result: workResult },
    });
  });
}

/** Close of wakes by a bulk UPDATE: read the rows that will change first (same WHERE), then emit per wake. */
export function wakesAboutToClose(db: DatabaseSync, where: string, params: (string | number | null)[], boardOutcome: string, at: string, reason: string): void {
  safe(() => {
    const rows = db.prepare(`SELECT * FROM wakes WHERE ${where}`).all(...params) as Json[];
    for (const w of rows) if (!w.done_at && !w.outcome) wakeEvent('wake.closed', w, { boardOutcome, at, reason });
  });
}

/** Rewake backstop outcomes (rewake.ts ask_rewakes states). */
export function rewakeEvent(state: string, f: { askId: string; bot: unknown; itemKey: string; link?: unknown; attempts?: number; at: string }): void {
  safe(() => {
    const a = attribute({ refs: [f.itemKey, f.link] });
    emit({
      source: 'wake', kind: 'rewake', outcome: state,
      event_uid: `rewake:${f.askId}:${state}:${f.attempts ?? 0}`,
      occurred_at: f.at, bot: normalizeBot(f.bot), trigger: 'rewake_backstop',
      pr: a.pr, ticket: a.ticket, repo: a.pr ? a.repo : null, attribution: a.attribution,
      metrics: { attempts: f.attempts ?? null },
      meta: { ask_id: f.askId, item_key: f.itemKey },
    });
  });
}

/** Tasks-table mutations (board.ts): state transitions keep from -> to, notes keep kind and author, sizes only. */
export function taskEvent(kind: string, f: { task?: Json | null; taskId: string; by?: string | null; from?: string | null; to?: string | null; noteKind?: string | null; bodyBytes?: number; at?: string; uid?: string }): void {
  safe(() => {
    const t = f.task ?? {};
    const human = f.by === 'human';
    emit({
      source: 'board_mutation', kind, outcome: 'ok', event_uid: f.uid, occurred_at: f.at,
      bot: normalizeBot(f.by), ticket: t.ticket ?? null, pr: t.pr ?? null, attribution: t.ticket || t.pr ? 'exact' : 'unknown',
      trigger: human ? 'human' : null,
      metrics: { cycle: t.cycle ?? null, body_bytes: f.bodyBytes ?? null },
      meta: { task_id: f.taskId, from_state: f.from ?? null, to_state: f.to ?? null, note_kind: f.noteKind ?? null, actor: human ? 'human' : f.by ?? null },
    });
  });
}

/**
 * gh call facts for the subprocess event: normalized operation + fingerprint, target repo/PR (exact: from the args),
 * response sha256 (equality only), and the refresh cycle it ran in. Never the query variables' other values or the body.
 */
export function ghEventMeta(args: string[], stdout: string | null | undefined): Json {
  try {
    const o = ghOperation(args);
    return { op: o.op, op_sha: o.op_sha, target_repo: o.repo, target_pr: o.pr, out_sha256: typeof stdout === 'string' && stdout ? hashOf(stdout).slice(0, 32) : null };
  } catch { return {}; }
}

/** One subprocess run through a shared helper (category, duration, exit, output size, refresh cycle when inside one). */
export function subprocessEvent(f: { category: string; startedAt: number; code: number | null; outBytes?: number | null; uid?: string; parent?: string | null; retries?: number; meta?: Json }): void {
  safe(() => {
    const cycle = currentCycle();
    const pr = typeof f.meta?.target_pr === 'string' && f.meta.target_pr.includes('#') ? f.meta.target_pr : null;
    emit({
      source: 'subprocess', kind: f.category, event_uid: f.uid, parent_event_uid: f.parent ?? null,
      correlation_id: cycle?.id ?? (f.parent ? process.env.AB_TELEMETRY_CORRELATION_ID ?? null : null),
      outcome: f.code === 0 ? 'ok' : f.code === null ? 'error' : `exit_${f.code}`,
      occurred_at: new Date(f.startedAt).toISOString(), ended_at: new Date().toISOString(), duration_ms: Date.now() - f.startedAt,
      pr, repo: pr ? pr.split('#')[0] : null, attribution: pr ? 'exact' : null,
      metrics: { exit_code: f.code, output_bytes: f.outBytes ?? null, retries: f.retries ?? 0 },
      meta: { ...(f.meta ?? {}), ...(cycle ? { cycle: cycle.name, cycle_id: cycle.id } : {}) },
    });
  });
}

const ownPr = (author: unknown) => typeof author === 'string' && OWN_LOGINS.includes(author.toLowerCase());

/** GitHub as the PR watcher saw it: one event per newly stored pr_watch_seen row (review comment, review, failed check). */
export function prWatchFound(f: { pr: string; kind: string; author: string; snippetState?: string | null; at: string; extId: string }): void {
  safe(() => {
    const repo = f.pr.split('#')[0];
    emit({
      source: 'github', kind: `pr_watch.${f.kind}`, outcome: f.snippetState ?? null,
      event_uid: `prwatch:${hashOf(`${f.pr}\0${f.kind}\0${f.extId}`).slice(0, 32)}`,
      occurred_at: f.at, pr: f.pr, repo, work_category: repo === 'rows-backend' ? 'product_dev' : 'unknown', attribution: 'exact',
      meta: { author_kind: f.author === 'ci' ? 'ci' : /\[bot\]|bugbot|cursor/i.test(f.author) ? 'bot' : 'human', review_state: f.snippetState ?? null },
    });
  });
}

const FEED_FIELDS = ['state', 'ci', 'review_decision', 'mergeable'] as const;
const FEED_COUNTS = ['reviews', 'comments', 'unresolved_count', 'additions', 'deletions', 'files'] as const;

/**
 * PR lifecycle as the feed observed it between two refreshes: one event per changed PR (state, CI, review decision,
 * mergeable; review/comment count deltas), and 'left_feed' when an open PR is no longer listed (merged or closed:
 * the feed does not say which). The first refresh only records nothing (no baseline).
 */
export function feedTransitions(prev: Json, next: Json, at: string, durationMs: number, ok: boolean): void {
  safe(() => {
    const cycle = currentCycle();
    emit({ source: 'github', kind: 'feed.refresh', outcome: ok ? 'ok' : 'failed', occurred_at: at, duration_ms: durationMs,
      ...(cycle ? { event_uid: cycle.id, correlation_id: cycle.id } : {}),
      metrics: { mine: next.mine?.length ?? 0, others: next.others?.length ?? 0 } });
    if (!ok || !Array.isArray(prev.mine)) return;
    for (const list of ['mine', 'others'] as const) {
      const before = new Map<string, Json>((prev[list] ?? []).map((p: Json) => [p.link, p]));
      const after = new Map<string, Json>((next[list] ?? []).map((p: Json) => [p.link, p]));
      for (const [link, p] of after) {
        const o = before.get(link);
        const changed: Json = {};
        const deltas: Record<string, number> = {};
        if (!o) changed.appeared = true;
        else {
          for (const k of FEED_FIELDS) if ((o[k] ?? null) !== (p[k] ?? null)) { changed[`${k}_from`] = o[k] ?? null; changed[`${k}_to`] = p[k] ?? null; }
          for (const k of FEED_COUNTS) { const d = Number(p[k] ?? 0) - Number(o[k] ?? 0); if (d) deltas[`${k}_delta`] = d; }
          if (o.updated_at !== p.updated_at && !Object.keys(changed).length && !Object.keys(deltas).length) changed.updated = true;
        }
        if (!Object.keys(changed).length && !Object.keys(deltas).length) continue;
        lifecycle(list, link, p, at, o ? 'changed' : 'appeared', changed, deltas);
      }
      for (const [link, o] of before) if (!after.has(link)) lifecycle(list, link, o, at, 'left_feed', {}, {});
    }
  });
  safe(() => { if (ok) for (const e of prLifecycleEvents(prev, next, at)) emit(e); });
}

/**
 * Discrete PR lifecycle events derived deterministically from two feed snapshots (the data the feed already fetches;
 * no extra GitHub calls). Stable event_uids keyed on the PR and the observed value, so a repeated refresh or a
 * restart dedups instead of double counting. `opened` comes from createdAt (provider_reported) for every listed PR,
 * which also backfills open PRs. Pushes are inferred from changed additions/deletions/files (the feed has no head
 * SHA); merged vs closed is not distinguishable (closed PRs leave the feed).
 */
export function prLifecycleEvents(prev: Json, next: Json, at: string): TelemetryEvent[] {
  const out: TelemetryEvent[] = [];
  for (const list of ['mine', 'others'] as const) {
    const before = new Map<string, Json>((Array.isArray(prev?.[list]) ? prev[list] : []).map((p: Json) => [p.link, p]));
    const hasBaseline = Array.isArray(prev?.[list]);
    const after = new Map<string, Json>((next?.[list] ?? []).map((p: Json) => [p.link, p]));
    for (const [link, p] of after) {
      const pr = prOf(link);
      if (!pr) continue;
      const base: TelemetryEvent = {
        source: 'github', kind: 'pr', occurred_at: at, pr, repo: pr.split('#')[0], attribution: 'exact', value_kind: 'inferred',
        ticket: typeof p.branch === 'string' ? (/ROWS-\d+/i.exec(p.branch)?.[0]?.toUpperCase() ?? null) : null,
        work_category: pr.startsWith('rows-backend#') ? (ownPr(p.author) ? 'product_dev' : 'teammate_review') : pr.startsWith('agent-board#') ? 'board_dev' : 'unknown',
      };
      const ev = (kind: string, key: string, f: Partial<TelemetryEvent> = {}) =>
        out.push({ ...base, ...f, kind: `pr.${kind}`, event_uid: `prlc:${pr}:${kind}:${key}`, meta: { list, own: ownPr(p.author), ...(f.meta ?? {}) } });
      if (p.created_at) ev('opened', String(p.created_at), { occurred_at: p.created_at, value_kind: 'provider_reported', outcome: 'opened' });
      const o = before.get(link);
      if (!hasBaseline) continue;
      if (!o) {
        if (p.who === 'Your review requested') ev('review_requested', String(p.updated_at ?? at), { outcome: 'requested' });
        continue;
      }
      if (p.who === 'Your review requested' && o.who !== 'Your review requested') ev('review_requested', String(p.updated_at ?? at), { outcome: 'requested' });
      const dr = Number(p.reviews ?? 0) - Number(o.reviews ?? 0);
      if (dr > 0) ev('review_submitted', String(p.reviews), { outcome: String(p.review_decision ?? 'unknown').toLowerCase(), metrics: { reviews: Number(p.reviews), delta: dr }, meta: { review_decision: p.review_decision ?? null } });
      const dc = Number(p.comments ?? 0) - Number(o.comments ?? 0);
      if (dc > 0) ev('comments', String(p.comments), { outcome: 'added', metrics: { comments: Number(p.comments), delta: dc, unresolved: Number(p.unresolved_count ?? 0) } });
      if ((o.ci ?? null) !== (p.ci ?? null)) ev('ci', `${p.ci}:${p.updated_at ?? at}`, { outcome: String(p.ci ?? 'none'), meta: { from: o.ci ?? null, to: p.ci ?? null } });
      if ((o.review_decision ?? null) !== (p.review_decision ?? null)) {
        const to = String(p.review_decision ?? 'none').toLowerCase();
        ev(to === 'approved' ? 'approved' : to === 'changes_requested' ? 'changes_requested' : 'review_decision', `${to}:${p.updated_at ?? at}`, { outcome: to, meta: { from: o.review_decision ?? null, to: p.review_decision ?? null } });
      }
      if (['additions', 'deletions', 'files'].some((k) => Number(p[k] ?? 0) !== Number(o[k] ?? 0))) {
        ev('push_inferred', `${p.additions}:${p.deletions}:${p.files}`, { outcome: 'pushed', metrics: { additions: Number(p.additions ?? 0), deletions: Number(p.deletions ?? 0), files: Number(p.files ?? 0) } });
      }
    }
    if (hasBaseline) for (const [link, o] of before) {
      const pr = prOf(link);
      if (pr && !after.has(link)) out.push({ source: 'github', kind: 'pr.closed_or_merged', event_uid: `prlc:${pr}:left:${at}`, occurred_at: at, pr, repo: pr.split('#')[0], attribution: 'exact', value_kind: 'inferred', outcome: 'left_feed', meta: { list, own: ownPr(o.author) } });
    }
  }
  return out;
}

function lifecycle(list: string, link: string, p: Json, at: string, outcome: string, changed: Json, deltas: Record<string, number>) {
  const pr = prOf(link);
  emit({
    source: 'github', kind: 'pr.lifecycle', outcome,
    event_uid: `feed:${hashOf(`${link}\0${at}`).slice(0, 32)}`,
    occurred_at: at, pr, repo: pr?.split('#')[0] ?? null, attribution: 'exact',
    ticket: typeof p.branch === 'string' ? (/ROWS-\d+/i.exec(p.branch)?.[0]?.toUpperCase() ?? null) : null,
    work_category: pr?.startsWith('rows-backend#') ? (ownPr(p.author) ? 'product_dev' : 'teammate_review') : pr?.startsWith('agent-board#') ? 'board_dev' : 'unknown',
    metrics: { ...deltas, reviews: Number(p.reviews ?? 0) || null, comments: Number(p.comments ?? 0) || null, unresolved: Number(p.unresolved_count ?? 0) || null },
    meta: { list, state: p.state ?? null, ci: p.ci ?? null, review_decision: p.review_decision ?? null, own: ownPr(p.author), ...changed },
  });
}

export type { TelemetryEvent };

/**
 * Wake dedup outcomes (src/bot-wake.ts wakeBot): delivered (a webhook call, so a bot turn may follow), suppressed (nothing new: no webhook, no model call)
 * or in_flight (another worker is sending the same wake). One event per wake; the state keys tie it to later turns (turn.wake_link) and outcomes.
 */
export function delegateEvent(kind: 'delegate.started' | 'delegate.finished', f: {
  run_id: string; bot: string; agent: string; parentInvocation: string | null; outcome?: string; exitStatus?: number | null;
  commits?: number; files_changed?: number; cost_cents?: number | null; pr?: string | null; ticket?: string | null; at: string;
}): void {
  safe(() => {
    emit({
      source: 'ab_cli', kind, outcome: f.outcome ?? 'started',
      event_uid: `${kind}:${f.run_id}`,
      occurred_at: f.at, bot: normalizeBot(f.bot), parent_invocation_id: f.parentInvocation, invocation_id: f.run_id,
      pr: f.pr ?? null, ticket: f.ticket ?? null, attribution: 'exact',
      metrics: { exit_status: f.exitStatus ?? null, commits: f.commits ?? null, files_changed: f.files_changed ?? null, cost_cents: f.cost_cents ?? null },
      meta: { agent: f.agent, work_class: kind === 'delegate.started' ? 'delegate' : 'delegate_done' },
    });
  });
}

export function waitEvent(kind: 'wait.finished' | 'wait.repeat_card', f: {
  bot: string; task: string; subject: string; sha: string | null; ok?: boolean; fingerprint?: string; card_id?: string; woke?: boolean; at: string;
}): void {
  safe(() => {
    emit({
      source: 'ab_cli', kind, outcome: kind === 'wait.repeat_card' ? 'repeat_card' : f.ok ? 'ok' : 'fail',
      event_uid: `${kind}:${hashOf([f.task, f.subject, f.sha ?? '', f.fingerprint ?? '', f.at].join('\0')).slice(0, 24)}`,
      occurred_at: f.at, bot: normalizeBot(f.bot), trigger: f.task, pr: /#\d+$/.test(f.subject) ? f.subject : null,
      ticket: /^ROWS-/i.test(f.subject) ? f.subject.toUpperCase() : null, sha: f.sha, attribution: 'exact',
      meta: { subject: f.subject, fingerprint: f.fingerprint ?? null, card_id: f.card_id ?? null, woke: f.woke ?? null },
    });
  });
}

export function wakeKeyEvent(kind: 'wake.delivered' | 'wake.suppressed' | 'wake.in_flight', f: { bot: string; task: string; kind: string; at: string; keys: { key: string; subject: string; sha: string | null; version: string }[] }): void {
  safe(() => {
    const a = attribute({ refs: f.keys.map((k) => k.subject) });
    emit({
      source: 'wake', kind, outcome: kind.slice(5),
      event_uid: `wakekey:${kind}:${hashOf(`${f.bot}|${f.task}|${f.at}|${f.keys.map((k) => k.key).join(',')}`).slice(0, 24)}`,
      occurred_at: f.at, bot: normalizeBot(f.bot), trigger: f.task, pr: a.pr, ticket: a.ticket, repo: a.pr ? a.repo : null,
      sha: f.keys.find((k) => k.sha)?.sha ?? null, attribution: 'exact',
      metrics: { items: f.keys.length },
      meta: { wake_kind: f.kind, work_class: kind === 'wake.delivered' ? 'wake' : 'no_model_call', state_keys: f.keys.map((k) => k.key), state_versions: f.keys.map((k) => k.version) },
    });
  });
}
