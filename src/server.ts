import { writeDailySummary } from './telemetry-daily.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { compress } from 'hono/compress';
import { serve } from '@hono/node-server';
import { open } from './db.ts';
import { loadServerConfig, loadPlannerGlanceConfig, ConfigError } from './config.ts';
import { makeNotify, type Notify } from './webhook.ts';
import { shadowBegin, shadowFinish } from './disposition-log.ts';
import { dispositionStatus, processDispositions, runWatchdog } from './disposition-queue.ts';
import { OWNERS, addNote, expireStaleOpenWakes, getTask, ingest, printSender, runWake, type Clock } from './board.ts';
import { boardVersion } from './version.ts';
import { recordDeploy } from './deploy-record.ts';
import { startFeedTimer } from './feed.ts';
import { makeRewakeSend, startRewakeTimer } from './rewake.ts';
import { completeAckedWakes, flushHeldWakes, retryFailedWakes } from './bot-wake.ts';
import { makePrWatchSend, startPrWatchTimer } from './pr-watch.ts';
import { makeReviewPushSend, startReviewPushTimer } from './review-push-watch.ts';
import { makePrOpenedSend, startPrOpenedTimer } from './pr-opened-watch.ts';
import { makePrReadySend, startPrReadyTimer } from './pr-ready-watch.ts';
import { loadSlackToken, makeSlackReplySend, startSlackReplyTimer } from './slack-replies.ts';
import { makeRunAb, mountUi, uiBuild, type UiOptions } from './ui-routes.ts';
import { hideChangedDrafts, retireClosedDrafts } from './review-stale-drafts.ts';
import { assertUiBuildFresh } from './ui-build-stamp.ts';
import { join } from 'node:path';
import { httpTelemetry } from './telemetry-board.ts';
import { telemetryHealthJson } from './telemetry-reports.ts';
import { invalidateGhReads, startPoller } from './gh.ts';
import { rollupIdeas } from './ideas.ts';
import { repliesDir, sweepVideoBuilds } from './video-built.ts';
import { deriveWakeSummaries, startFlowHeartbeat } from './telemetry-flow.ts';
import { reconcilePosts } from './post-reconcile.ts';
import { alertMissingWakeLinks } from './wake-alert.ts';
import { DIGEST_EVERY_MS, runMyPrDigest } from './my-pr-digest.ts';
import { reportFailure, wireFailureHook } from './failure-hook.ts';
import { githubWritesView, setGithubWrites } from './github-writes.ts';
import { heldPostsOf, kickGithubHeld, startGithubHeldLoop, wakePushRelease, type BranchInfo } from './github-held.ts';
import { openPrs } from './dev-merge.ts';
import { prAuthors } from './pr-authors.ts';
import { defaultEnv } from './live-work.ts';
import { flushRefusalWakes } from './refusal-debounce.ts';
import { startAutoMerge } from './auto-merge.ts';

// shortcut: no auth here; run the board behind an auth proxy (e.g. Cloudflare Access) and never expose it directly. Linear signatures are not verified yet; add before exposing.

type Json = Record<string, any>;

function githubSigOk(raw: string, sig: string | undefined, secret: string | null | undefined): boolean {
  if (!secret) return true;
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  const got = Buffer.from(sig ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}

function normalizeGithub(event: string, b: Json): { pr: unknown; type: string; payload: Json } {
  const login = String(b.comment?.user?.login ?? b.review?.user?.login ?? '');
  const comment = /bugbot|\[bot\]/i.test(login) ? 'bugbot_comment' : 'review_comment';
  if (event === 'pull_request_review_comment' || event === 'pull_request_review') return { pr: b.pull_request?.number, type: comment, payload: { login } };
  if (event === 'issue_comment' && b.issue?.pull_request) return { pr: b.issue.number, type: comment, payload: { login } };
  if (event === 'check_run' && b.action === 'completed' && b.check_run?.conclusion === 'failure') {
    return { pr: b.check_run.pull_requests?.[0]?.number, type: 'check_failed', payload: { check: String(b.check_run.name ?? '') } };
  }
  // shortcut: GitHub doesn't say a push is merge-only; the sender sets merge_only. Upgrade: check the head commit's parents via the API.
  if (event === 'pull_request' && b.action === 'synchronize') return { pr: b.pull_request?.number ?? b.number, type: 'synchronize', payload: { merge_only: b.merge_only === true } };
  return { pr: b.pull_request?.number ?? b.number ?? b.check_run?.pull_requests?.[0]?.number, type: `${event}:${b.action ?? ''}`, payload: {} };
}

export type AppOptions = { notify?: Notify; githubWebhookSecret?: string | null; assistantName?: string; ui?: UiOptions };

/**
 * The board's Hono app on db: the HTTP API (board, UI routes, webhooks, wakes) with telemetry and compression middleware. opts.notify
 * delivers wakes (default: disabled), githubWebhookSecret checks GitHub webhook signatures, ui configures the UI routes. Does not listen:
 * the caller serves it.
 *
 * @no-example the routes read and write the board database and send wakes
 */
export function createApp(db: DatabaseSync, clock: Clock, opts: AppOptions = {}) {
  const app = new Hono();
  // Telemetry: one event per non-GET request (observational; src/telemetry-board.ts).
  app.use(httpTelemetry());
  // Gzip (or deflate) JSON and other compressible responses when the browser asks; the board payload is large enough
  // that this is most of the download time if it goes out raw.
  app.use(compress());
  const rawNotify: Notify = opts.notify ?? (async () => 'disabled' as const);
  // Shadow disposition (src/disposition-log.ts): one wake_dispositions row per task answer / message, next to what notify did. Never changes it.
  const notify: Notify = async (p) => {
    let s: ReturnType<typeof shadowBegin> = null;
    try { s = shadowBegin({ db, task: 'notify', bot: 'Grok Bot', at: clock.now().toISOString(), event: p.event, items: [{ key: `task:${p.task_id}`, state: p.sent_at }] }); } catch { /* shadow only */ }
    let r: Awaited<ReturnType<Notify>> | undefined;
    try { r = await rawNotify(p); return r; } finally { try { shadowFinish(s, { outcome: r ?? 'error', items: new Map() }, r === 'sent'); } catch { /* never reaches the caller */ } }
  };
  // An exception in a handler is a board failure: 500 as Hono does by default, and Grok Bot is woken (src/failure-hook.ts). Client errors (HTTPException 4xx) are not.
  app.onError((e, c) => {
    if (e instanceof HTTPException && e.status < 500) return e.getResponse();
    console.error(e);
    void reportFailure(db, { kind: 'request', ref: `${c.req.method} ${c.req.path}`, error: e });
    return e instanceof HTTPException ? e.getResponse() : c.text('Internal Server Error', 500);
  });

  // The board has no login of its own. Reject cross-site browser writes; real access control is the auth proxy in front.
  const sameOrigin = async (c: any, next: () => Promise<void>) => {
    const origin = c.req.header('Origin');
    let host: string | null = null;
    try {
      host = origin ? new URL(origin).host : null;
    } catch {
      return c.json({ error: 'bad origin' }, 403);
    }
    if (c.req.method !== 'GET' && origin && host !== c.req.header('Host')) return c.json({ error: 'cross-origin write refused' }, 403);
    await next();
  };
  app.use('/api/*', sameOrigin);
  app.use('/__ab/*', sameOrigin);

  app.get('/api/config', (c) => c.json({ assistantName: opts.assistantName ?? 'your assistant' }));
  app.get('/api/version', (c) => c.json({ version: boardVersion(db, Boolean(opts.ui?.webhook)), ui: uiBuild(opts.ui?.distDir) }, 200, { 'Cache-Control': 'no-store' }));
  // Telemetry collector + storage health (read-only JSON from telemetry.db; docs/telemetry.md). Not shown in the UI.
  // The GitHub writes switch (src/github-writes.ts): the sidebar chip reads it and Eric's Turn on / Pause button flips it.
  app.get('/api/github-writes', (c) => c.json(githubWritesView(db), 200, { 'Cache-Control': 'no-store' }));
  app.post('/api/github-writes', async (c) => {
    let b: Json | null = null;
    try { b = JSON.parse(await c.req.text()); } catch { /* bad json */ }
    if (typeof b?.on !== 'boolean') return c.json({ error: 'body must be {"on": true|false}' }, 400);
    setGithubWrites(db, b.on, { by: 'Eric (board chip)', at: clock.now().toISOString() });
    if (b.on) kickGithubHeld(); // everything held goes out now (src/github-held.ts)
    return c.json(githubWritesView(db));
  });
  // `disposition`: shadow disposition flags, open / recent durable rows and watchdog findings (src/disposition-queue.ts). Read-only.
  app.get('/api/telemetry/health', (c) => c.json({ ...telemetryHealthJson(), disposition: dispositionStatus(db, clock.now().toISOString()) }, 200, { 'Cache-Control': 'no-store' }));


  function readBody(raw: string): Json | null {
    try {
      const b = JSON.parse(raw);
      return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
    } catch {
      return null;
    }
  }
  const deliveryOf = (header: string | undefined, b: Json) => header ?? (typeof b.id === 'string' || typeof b.id === 'number' ? String(b.id) : null);

  app.post('/webhooks/github', async (c) => {
    const raw = await c.req.text();
    if (!githubSigOk(raw, c.req.header('X-Hub-Signature-256'), opts.githubWebhookSecret ?? process.env.GITHUB_WEBHOOK_SECRET)) return c.json({ error: 'bad signature' }, 401);
    const b = readBody(raw);
    const event = c.req.header('X-GitHub-Event');
    if (!b || !event) return c.json({ error: 'bad request' }, 400);
    const delivery = deliveryOf(c.req.header('X-GitHub-Delivery'), b);
    if (!delivery) return c.json({ error: 'no delivery id' }, 400);
    // Something changed on GitHub: the pollers' next read must not be a cached one, whether or not a task tracks this PR.
    invalidateGhReads();
    const n = normalizeGithub(event, b);
    const task = typeof n.pr === 'number' ? (db.prepare('SELECT id FROM tasks WHERE pr = ?').get(n.pr) as { id: string } | undefined) : undefined;
    if (!task) return c.json({ ignored: 'no task for this PR' }, 202);
    const fresh = ingest(db, { task_id: task.id, source: 'github', type: n.type, dedup_key: `github:${delivery}`, payload: n.payload }, clock);
    return c.json({ ok: true, duplicate: !fresh });
  });

  app.post('/webhooks/linear', async (c) => {
    const b = readBody(await c.req.text());
    if (!b) return c.json({ error: 'bad request' }, 400);
    const delivery = deliveryOf(c.req.header('Linear-Delivery'), b);
    if (!delivery) return c.json({ error: 'no delivery id' }, 400);
    const ticket = b.data?.identifier;
    const task = typeof ticket === 'string' ? (db.prepare('SELECT id FROM tasks WHERE ticket = ?').get(ticket) as { id: string } | undefined) : undefined;
    if (!task) return c.json({ ignored: 'no task for this ticket' }, 202);
    const labels = Array.isArray(b.data.labels) ? b.data.labels.map((l: Json) => String(l?.name)) : undefined;
    const fresh = ingest(db, {
      task_id: task.id, source: 'linear', type: `${b.type}:${b.action}`, dedup_key: `linear:${delivery}`,
      payload: { status: b.data.state?.name ?? null, labels },
    }, clock);
    return c.json({ ok: true, duplicate: !fresh });
  });

  app.get('/api/tasks', (c) => {
    const tasks = db.prepare(`SELECT t.*, (SELECT count(*) FROM cards WHERE task_id = t.id AND resolved_at IS NULL) AS open_cards
      FROM tasks t ORDER BY updated_at DESC`).all() as Json[];
    return c.json(tasks.map((t) => ({ ...t, owner: OWNERS[t.state as keyof typeof OWNERS] ?? 'human' })));
  });

  app.get('/api/tasks/:id', (c) => {
    const id = c.req.param('id');
    const task = getTask(db, id);
    if (!task) return c.json({ error: 'not found' }, 404);
    return c.json({
      task: { ...task, owner: OWNERS[task.state] ?? 'human' },
      notes: db.prepare('SELECT * FROM notes WHERE task_id = ? ORDER BY id').all(id),
      latest: db.prepare('SELECT * FROM notes_latest WHERE task_id = ? ORDER BY id').all(id),
      cards: db.prepare('SELECT * FROM cards WHERE task_id = ? AND resolved_at IS NULL ORDER BY id').all(id),
    });
  });

  app.post('/api/tasks/:id/answer', async (c) => {
    const id = c.req.param('id');
    if (!getTask(db, id)) return c.json({ error: 'not found' }, 404);
    const b = readBody(await c.req.text());
    const body = b?.body;
    if (typeof body !== 'string' || !body.trim() || body.length > 20_000) return c.json({ error: 'body must be a non-empty string' }, 400);
    const note = addNote(db, { task: id, author: 'human', kind: 'answer', body }, clock);
    const webhook = await notify({ event: 'task.answered', task_id: id, text: body, sent_at: clock.now().toISOString() });
    return c.json({ ok: true, note, webhook }, 201);
  });

  // A free-text message to the assistant about a task. Forwarded to the wake webhook only; the board stores nothing.
  app.post('/api/tasks/:id/message', async (c) => {
    const id = c.req.param('id');
    if (!getTask(db, id)) return c.json({ error: 'not found' }, 404);
    const text = readBody(await c.req.text())?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 20_000) return c.json({ error: 'text must be a non-empty string' }, 400);
    const webhook = await notify({ event: 'task.message', task_id: id, text, sent_at: clock.now().toISOString() });
    return c.json({ ok: webhook === 'sent', webhook }, webhook === 'sent' ? 200 : webhook === 'disabled' ? 503 : 502);
  });

  const { autoPost, githubSend, slackSend } = mountUi(app, db, clock, { assistantName: opts.assistantName, ...opts.ui });
  return Object.assign(app, { autoPost, githubSend, slackSend });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cfg;
  try {
    cfg = loadServerConfig();
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`config error: ${e.message}`);
    process.exit(1);
  }
  const db = open(cfg.dbPath);
  const clock = { now: () => new Date() };
  const root = fileURLToPath(new URL('..', import.meta.url));
  const uiCheck = assertUiBuildFresh({ distDir: join(root, 'ui', 'dist'), uiRoot: join(root, 'ui') });
  if (!uiCheck.ok) {
    console.error(uiCheck.reason);
    process.exit(1);
  }
  const assistantName = process.env.AGENT_BOARD_ASSISTANT_NAME?.trim() || undefined;
  const envFile = fileURLToPath(new URL('../.env', import.meta.url));
  wireFailureHook(db, { envFile });
  // Same exit as before (Node's default for both is a crash); the failure is logged and Grok Bot told first, for at most 5 seconds.
  for (const kind of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(kind, (e) => {
      console.error(`${kind}:`, e);
      setTimeout(() => process.exit(1), 5000);
      void reportFailure(db, { kind: 'process', ref: kind, error: e }).finally(() => process.exit(1));
    });
  }
  const app = createApp(db, clock, {
    notify: makeNotify(cfg.webhook), githubWebhookSecret: cfg.githubWebhookSecret, assistantName,
    ui: { envFile, dbPath: cfg.dbPath, planner: loadPlannerGlanceConfig(process.env, cfg.dbPath), webhook: cfg.webhook, timeZone: cfg.timeZone, repliesDir: process.env.AGENT_BOARD_REPLIES_DIR?.trim() || undefined },
  });
  serve({ fetch: app.fetch, port: cfg.port }, (i) => console.log(`agent-board on :${i.port}${cfg.webhook ? ', wake webhook on' : ', wake webhook off'}`));
  recordDeploy();
  // Missing wake config is loud at boot (card, console line, notice), and again on each failed wake (src/deliver.ts).
  const noLink = alertMissingWakeLinks(db, envFile, new Date());
  console.log(noLink.length ? `wake links MISSING for: ${noLink.join(', ')}` : 'wake links ok');
  startFeedTimer(db);
  startPoller('video-built', async () => { await sweepVideoBuilds(db, { dir: repliesDir(cfg.dbPath), now: new Date(), envFile }); }, 5 * 60_000);
  startPoller('idea-rollup', async () => { rollupIdeas(db, new Date()); }, 30 * 60_000);
  // Engineer flow telemetry (instrumentation only): heartbeat gaps and derived wake summaries (src/telemetry-flow.ts). Never throws, wakes nobody.
  startFlowHeartbeat();
  startPoller('flow-derive', async () => { deriveWakeSummaries(new Date()); }, 5 * 60_000);
  // Wakes a webhook accepted just before a crash: finish their log row and wake targets without resending (src/bot-wake.ts).
  completeAckedWakes(db, new Date().toISOString());
  {
    const n = expireStaleOpenWakes(db, clock);
    if (n) console.log(`expired ${n} stale open wake(s) so they cannot absorb a later wake`);
  }
  // Failed outbox rows: retry with backoff, or immediately when that bot's wake keys reappear; expire stale or already-resolved ones (src/bot-wake.ts).
  const outboxMissing = new Set<string>();
  startPoller('wake-outbox-retry', async () => {
    const now = new Date();
    await retryFailedWakes(db, now.toISOString(), { envFile, missing: outboxMissing });
    // Wakes held as part of a burst go out as one per bot once its window ends (src/bot-wake.ts holdWake).
    await flushHeldWakes(db, now.toISOString(), { envFile });
  }, 15_000);
  // Shadow disposition durable processing and watchdog (src/disposition-queue.ts, PRD A4): its own poller, so it never delays a wake. It settles,
  // reconciles and rolls back wake_dispositions rows and records overdue work; it sends no wake and no notice (no family is enforced). Never throws.
  startPoller('disposition-queue', async () => { const now = new Date().toISOString(); processDispositions(db, now); runWatchdog(db, now); }, 60_000);
  // Answers with no bot reply after 30 minutes: one re-wake of that bot, and a notification for Eric (src/rewake.ts).
  startRewakeTimer(db, makeRewakeSend(db, { envFile }));
  // New comments, reviews and failed checks on Eric's open PRs: one batched Engineer wake, polled adaptively (about 1 minute with active work, 3 minutes idle) (src/pr-watch.ts). Reads GitHub only.
  startPrWatchTimer(db, makePrWatchSend(db, { envFile }));
  // New commits on teammate PRs Eric is asked to review: one batched QA wake per tick, once per head SHA (src/review-push-watch.ts). AB_REVIEW_PUSH_WATCH=0 turns it off.
  { const runAb = makeRunAb(cfg.dbPath); startReviewPushTimer(db, makeReviewPushSend(db, { envFile }), { hide: (repo, pr, sha) => hideChangedDrafts({ db, runAb }, repo, pr, sha), retire: (repo, pr, state) => retireClosedDrafts({ runAb }, repo, pr, state) }); }
  // Eric's PRs opened or reopened (and, once at first run, his open PRs QA has no proof for): one QA wake per open (src/pr-opened-watch.ts). AB_PR_OPENED_WATCH=0 turns it off.
  startPrOpenedTimer(db, makePrOpenedSend(db, { envFile }));
  // Eric's drafts that may be ready now (every check green at the head, or the base PR merged): one QA wake per PR, head and reason (src/pr-ready-watch.ts). AB_PR_READY_WATCH=0 turns it off.
  startPrReadyTimer(db, makePrReadySend(db, { envFile }));
  // Eric's mergeable PRs based on dev are squash-merged by the board, then the PR stacked on each gets dev (src/auto-merge.ts). AB_AUTO_MERGE=0 turns it off.
  startAutoMerge(db, makeRewakeSend(db, { envFile }) as unknown as (p: Record<string, any>) => Promise<boolean>, startPoller);
  // Replies to product Slack threads a bot posted in: wakes that bot. Reads with SLACK_USER_TOKEN, else AB_SLACK_BOT_TOKEN; off with neither, and Eric's own messages never wake a bot (src/slack-replies.ts).
  startSlackReplyTimer(db, { token: loadSlackToken(), send: makeSlackReplySend(db, { envFile }) });
  // Post answers the board could not finish (restart mid-post, a board write that failed): adopt or post, QA only on failure (src/review-auto-post.ts).
  startPoller('review-auto-post', async () => { reconcilePosts(db); await app.autoPost.sweep(); await app.githubSend.sweep(); await app.slackSend?.retryFailed(); }, 60_000);
  // The held queue behind the GitHub writes switch (src/github-held.ts): while off it keeps the held pushes current; once Eric turns writes on,
  // held board writes are replayed (each on its own, with backoff), held Posts go out through the post sweeps right away, and Engineer gets one
  // wake per branch with unpushed commits, 3 branches at a time, to push with hooks/bin/push (which merges the base in within the same push).
  {
    let branchCache: { at: number; v: BranchInfo[] } | null = null;
    const listBranches = async (): Promise<BranchInfo[]> => {
      if (branchCache && Date.now() - branchCache.at < 60_000) return branchCache.v;
      const prs = await openPrs('ROWSHR/rows-backend', prAuthors('rows-backend'));
      const v = prs.filter((p) => p.number).map((p) => ({ branch: p.headRefName, pr: 'rows-backend#' + p.number, base: p.baseRefName, notReady: p.notReady }));
      branchCache = { at: Date.now(), v };
      return v;
    };
    const pushSend = makeRewakeSend(db, { envFile }) as unknown as (p: Record<string, any>) => Promise<boolean>;
    startGithubHeldLoop(db, {
      listBranches,
      unpushed: (branch) => { const env = defaultEnv(); const wt = env.worktrees().get(branch); return wt ? env.unpushed(wt, branch) : null; },
      wakePush: (b, n, release) => wakePushRelease(db, pushSend, b, n, release),
      heldPosts: () => {
        const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
        try { return row ? heldPostsOf(JSON.parse(row.json)) : []; } catch { return []; }
      },
      afterOn: async () => { await app.autoPost.sweep(); await app.githubSend.sweep(); },
    });
  }
  // The same minute: log (only) answers that Post never reached GitHub for: review.post_unconfirmed / review.answer_swallowed (src/post-reconcile.ts).
  // One 9 AM ET weekday notice of the PRs waiting on Eric. Off unless AB_MY_PR_DIGEST=1; wakes no bot (src/my-pr-digest.ts).
  // Compact daily telemetry summary from the existing SQL reports (src/telemetry-daily.ts); read-only on telemetry.db, rewrites today's file.
  startPoller('telemetry-daily', async () => { writeDailySummary(); }, 60 * 60_000);
  startPoller('my-pr-digest', async () => void runMyPrDigest(db, new Date(), { planner: loadPlannerGlanceConfig(process.env, cfg.dbPath) }), DIGEST_EVERY_MS);
  // the save script: settle batches every 10s (shadow mode sender: logs only)
  setInterval(() => runWake(db, { ...clock, send: printSender }), 10_000);
  // Parked refusal wakes (bin/ab.mjs) go out once their 2-minute window passed without the same card succeeding (src/refusal-debounce.ts).
  const refusalTick = () => { void flushRefusalWakes(db).catch((e) => console.error('refusal-debounce pass failed: ' + String(e))); };
  setInterval(refusalTick, 10_000).unref?.();
  refusalTick();
}
