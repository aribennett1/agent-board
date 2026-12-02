#!/usr/bin/env node
// Seed a throwaway board DB with clearly fake example data for README screenshots.
// Never points at the live database. Usage:
//   AGENT_BOARD_DB=/tmp/ab-readme-screenshots/board.db node scripts/seed-readme-screenshots.mjs
// Also writes planner-routed.txt, open-tickets.json and a few synthetic plan.md files next to the DB.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.ts';

const LIVE = '/workspace/agent-board-data/board.db';
const root = fileURLToPath(new URL('..', import.meta.url));
const dbPath = resolve(process.env.AGENT_BOARD_DB || '');
if (!dbPath) {
  console.error('Set AGENT_BOARD_DB to a throwaway path under /tmp');
  process.exit(2);
}
if (dbPath === LIVE || dbPath.startsWith('/workspace/agent-board-data/')) {
  console.error('Refusing to seed the live board database');
  process.exit(2);
}

const dir = dirname(dbPath);
mkdirSync(dir, { recursive: true });
open(dbPath).close();

const env = {
  ...process.env,
  AGENT_BOARD_DB: dbPath,
  AB_NO_SERVER: '1',
  AB_FILE: '',
};
delete env.AGENT_BOARD_WEBHOOK_URL;
delete env.AGENT_BOARD_WEBHOOK_AUTH;
for (const b of ['PLANNER', 'QA', 'ENGINEER', 'EGGBOT']) {
  delete env[`AB_WEBHOOK_URL_${b}`];
  delete env[`AB_WEBHOOK_SECRET_${b}`];
}

const ab = (...args) => abWith(env, ...args);

const abWith = (runEnv, ...args) => {
  const out = execFileSync(process.execPath, [resolve(root, 'bin/ab.mjs'), ...args], {
    env: runEnv,
    encoding: 'utf8',
    cwd: root,
  });
  return out;
};

const now = Date.now();
const ago = (ms) => new Date(now - ms).toISOString();
const hours = (h) => h * 3_600_000;
const days = (d) => d * 24 * 3_600_000;

const cards = [
  {
    bot: 'Planner',
    at: ago(hours(8)),
    card: {
      id: 'planner-checkout-images',
      title: 'Checkout image compression',
      context: 'The checkout page is slow because it loads every product image at full size before the page can be used.',
      question: 'Should we compress the checkout images?',
      what_happens_after: 'The planner writes a short compression plan.',
      options: [{ id: 'yes', label: 'Compress them now' }, { id: 'hold', label: 'Hold for later' }],
      priority: 'high',
      group: 'ROWS-1001',
      card_ref: 'https://linear.app/rows/issue/ROWS-1001/checkout-image-compression',
    },
  },
  {
    bot: 'QA',
    at: ago(hours(6)),
    card: {
      id: 'qa-search-filters',
      title: 'Search filters plan review',
      context: 'The planner drafted a plan to add faceted search filters on the catalog page, including the proposed tests.',
      question: 'Approve the search filters plan?',
      what_happens_after: 'Engineer starts building the approved filters.',
      options: [{ id: 'approve', label: 'Approve' }, { id: 'changes', label: 'Request changes' }],
      priority: 'medium',
      group: 'ROWS-1002',
      card_ref: 'https://linear.app/rows/issue/ROWS-1002/search-filters-plan',
    },
  },
  {
    bot: 'Engineer',
    at: ago(hours(5)),
    card: {
      id: 'engineer-retry-queue',
      title: 'Retry queue for failed jobs',
      context: 'Background jobs that hit a timeout are dropped. A short retry queue would rerun them a few times before giving up.',
      question: 'Add a retry queue for failed jobs?',
      what_happens_after: 'The engineer opens a pull request for the queue.',
      options: [{ id: 'add', label: 'Add the queue' }, { id: 'later', label: 'Not now' }],
      priority: 'high',
      group: 'example#101',
      card_ref: 'https://github.com/ROWSHR/example/pull/101',
    },
  },
  {
    bot: 'dr eggbot',
    at: ago(hours(4)),
    card: {
      id: 'eggbot-setup-hooks',
      title: 'Hook setup on new clones',
      context: 'New clones skip the install step, so pre-push hooks are missing until someone runs setup by hand.',
      question: 'Install the hooks automatically on new clones?',
      what_happens_after: 'The setup script starts installing the hooks.',
      options: [{ id: 'auto', label: 'Install automatically' }, { id: 'manual', label: 'Keep the manual step' }],
      priority: 'low',
      group: 'ROWS-1003',
      card_ref: 'https://linear.app/rows/issue/ROWS-1003/hook-setup-on-new-clones',
    },
  },
  {
    bot: 'Planner',
    at: ago(hours(2.5)),
    card: {
      id: 'planner-export-format',
      title: 'Weekly export file format',
      context: 'The weekly export is a wide CSV that is hard to open. A compact spreadsheet would be easier to share with the team.',
      question: 'Switch the weekly export to a compact spreadsheet?',
      what_happens_after: 'The planner updates the export format in the plan.',
      options: [{ id: 'switch', label: 'Switch the format' }, { id: 'keep', label: 'Keep the CSV' }],
      priority: 'medium',
      group: 'ROWS-1004',
      card_ref: 'https://linear.app/rows/issue/ROWS-1004/weekly-export-file-format',
    },
  },
];

for (const { bot, at, card } of cards) {
  card.created_at = at;
  const out = ab('raise', '--bot', bot, JSON.stringify(card));
  process.stdout.write(out);
}

const replies = [
  { bot: 'Planner', item: 'decision:planner-checkout-images', progress: 'Drafting the compression options.', at: ago(hours(7.5)) },
  { bot: 'QA', item: 'decision:qa-search-filters', progress: 'Reviewing the proposed filter tests.', at: ago(hours(5.5)) },
  { bot: 'Engineer', item: 'decision:engineer-retry-queue', progress: 'Retry queue branch is up; tests still running.', at: ago(hours(4.5)), status: 'working' },
  { bot: 'Planner', item: 'decision:planner-export-format', progress: 'Export format options are on the card.', at: ago(hours(2)) },
];
for (const r of replies) {
  // reply does not take --bot as a flag (it would be parsed as the item). The bot comes from AGENT_BOT.
  const create = ['reply', r.item, '--progress', r.progress];
  if (r.status) create.push('--status', r.status);
  process.stdout.write(abWith({ ...env, AGENT_BOT: r.bot }, ...create));
}

const notices = [
  { bot: 'Planner', text: 'Starting the checkout images plan.', next_update: '9:15 PM ET', created_at: ago(hours(7.8)) },
  { bot: 'QA', text: 'Search filters plan is ready for review.', next_update: null, created_at: ago(hours(5.8)) },
  { bot: 'Engineer', text: 'Retry queue branch is up. Checks are still running.', next_update: '9:45 PM ET', created_at: ago(hours(4.7)) },
  { bot: 'dr eggbot', text: 'Looking at hook install on new clones.', next_update: '10:00 PM ET', created_at: ago(hours(3.8)) },
  { bot: 'Planner', text: 'Weekly export format options are on the board.', next_update: null, created_at: ago(hours(2.2)) },
];

const pr = (opts) => ({
  repo: opts.repo,
  repo_full: `ROWSHR/${opts.repo}`,
  number: opts.number,
  title: opts.title,
  link: `https://github.com/ROWSHR/${opts.repo}/pull/${opts.number}`,
  author: opts.author,
  who: opts.who,
  state: opts.state,
  ci: opts.ci,
  checks: opts.checks,
  reviews: opts.reviews ?? 1,
  review_decision: opts.review_decision ?? null,
  labels: opts.labels ?? [],
  comments: opts.comments,
  additions: opts.additions,
  deletions: opts.deletions,
  files: opts.files,
  unresolved_count: opts.unresolved_count ?? 0,
  unresolved: opts.unresolved ?? [],
  approved_by: opts.approved_by ?? [],
  change_requests: opts.change_requests ?? [],
  changes_requested_by: opts.changes_requested_by ?? [],
  threads: opts.threads ?? [],
  other_requested: opts.other_requested ?? [],
  pr_status: opts.pr_status,
  ticket: opts.ticket,
  branch: opts.branch,
  base: opts.base ?? 'main',
  mergeable: opts.mergeable ?? 'MERGEABLE',
  body: opts.body,
  created_at: opts.created_at,
  updated_at: opts.updated_at,
});

const feed = {
  tickets: [],
  mine: [
    pr({
      repo: 'example', number: 101, title: 'Add a retry queue for failed jobs', author: 'example-dev',
      who: 'You opened', state: 'changes requested', ci: 'failing',
      checks: { passed: 3, failed: 1, pending: 0, failing: ['tests'] },
      review_decision: 'CHANGES_REQUESTED',
      labels: [{ name: 'enhancement', color: '0e8a16' }, { name: 'backend', color: '1d4ed8' }],
      comments: 6, additions: 142, deletions: 28, files: 5,
      unresolved_count: 2,
      approved_by: [],
      changes_requested_by: ['octocat'],
      change_requests: [
        { by: 'octocat', gist: 'Retry budget should be configurable.', url: 'https://github.com/ROWSHR/example/pull/101#discussion-1', at: ago(hours(6)) },
      ],
      threads: [
        { id: 't1', author: 'octocat', path: 'src/queue.ts', url: 'https://github.com/ROWSHR/example/pull/101#discussion-1', at: ago(hours(6)), gist: 'Retry budget should be configurable.', resolved: false, reply: null },
        { id: 't2', author: 'hubot', path: 'src/queue.ts', url: 'https://github.com/ROWSHR/example/pull/101#discussion-2', at: ago(hours(5)), gist: 'Log the attempt number on each retry.', resolved: false, reply: null },
      ],
      unresolved: [
        { author: 'octocat', path: 'src/queue.ts', body: 'Retry budget should be configurable.', url: 'https://github.com/ROWSHR/example/pull/101#discussion-1' },
        { author: 'hubot', path: 'src/queue.ts', body: 'Log the attempt number on each retry.', url: 'https://github.com/ROWSHR/example/pull/101#discussion-2' },
      ],
      branch: 'retry-queue', body: 'Retry timed-out background jobs a few times before giving up.',
      created_at: ago(days(3)), updated_at: ago(hours(4.5)),
    }),
    pr({
      repo: 'example', number: 108, title: 'Document the export format', author: 'example-dev',
      who: 'You opened', state: 'draft', ci: 'pending',
      checks: { passed: 0, failed: 0, pending: 2, failing: [] },
      labels: [{ name: 'docs', color: '5319e7' }],
      comments: 1, additions: 36, deletions: 4, files: 2,
      branch: 'export-docs', body: 'Describe the weekly export columns.',
      created_at: ago(days(2)), updated_at: ago(hours(8)),
    }),
    pr({
      repo: 'demo', number: 44, title: 'Tighten catalog search tests', author: 'example-dev',
      who: 'You opened', state: 'ready', ci: 'passing',
      checks: { passed: 5, failed: 0, pending: 0, failing: [] },
      labels: [{ name: 'tests', color: 'fbca04' }],
      comments: 3, additions: 88, deletions: 12, files: 4,
      approved_by: ['octocat', 'hubot'],
      other_requested: ['ghost'],
      branch: 'search-tests', body: 'Cover the new catalog filters.',
      created_at: ago(days(4)), updated_at: ago(hours(3)),
    }),
  ],
  others: [
    pr({
      repo: 'demo', number: 55, title: 'Fix timezone on the schedule page', author: 'hubot',
      who: 'Your review requested', state: 'ready', ci: 'passing',
      checks: { passed: 4, failed: 0, pending: 0, failing: [] },
      labels: [{ name: 'bug', color: 'd73a4a' }],
      comments: 2, additions: 24, deletions: 9, files: 2,
      approved_by: [],
      pr_status: { did: 'not_started', rereq_at: null, waiting: ['You'] },
      branch: 'schedule-tz', body: 'Show local times on the schedule page.',
      created_at: ago(days(2)), updated_at: ago(hours(2)),
    }),
    pr({
      repo: 'sample', number: 12, title: 'Cache the catalog list', author: 'ghost',
      who: "You're involved", state: 'ready', ci: 'passing',
      checks: { passed: 6, failed: 0, pending: 0, failing: [] },
      labels: [{ name: 'performance', color: 'c5def5' }],
      comments: 5, additions: 67, deletions: 11, files: 3,
      approved_by: ['octocat'],
      pr_status: { did: 'commented', rereq_at: null, waiting: ['Author'] },
      threads: [
        { id: 't3', author: 'ghost', path: 'src/cache.ts', url: 'https://github.com/ROWSHR/sample/pull/12#discussion-1', at: ago(hours(10)), gist: 'Expire the cache after a short interval.', resolved: true, reply: { gist: 'Will add a TTL.', at: ago(hours(9)), url: 'https://github.com/ROWSHR/sample/pull/12#discussion-1-r' } },
      ],
      branch: 'catalog-cache', body: 'Cache the catalog list for a short interval.',
      created_at: ago(days(5)), updated_at: ago(hours(10)),
    }),
    pr({
      repo: 'demo', number: 61, title: 'Add a compact weekly export (ROWS-1004)', author: 'hubot',
      who: 'Your review requested', state: 'ready', ci: 'pending',
      checks: { passed: 2, failed: 0, pending: 1, failing: [] },
      labels: [{ name: 'enhancement', color: '0e8a16' }],
      comments: 1, additions: 54, deletions: 6, files: 3,
      approved_by: [],
      pr_status: { did: 'qa_reviewing', rereq_at: null, waiting: ['QA'] },
      branch: 'weekly-export', body: 'Switch the weekly export to a compact spreadsheet.',
      created_at: ago(days(1)), updated_at: ago(hours(1)),
    }),
  ],
  github: { ok: true, login: 'example-dev', error: null, last_ok: ago(hours(0.1)) },
  linear: { ok: true, configured: true, enabled: true, error: null, last_ok: ago(hours(0.1)) },
};

const tickets = [
  { id: 'ROWS-1001', title: 'Checkout image compression', state: 'In Progress', state_type: 'started', url: 'https://linear.app/rows/issue/ROWS-1001/checkout-image-compression' },
  { id: 'ROWS-1002', title: 'Search filters plan', state: 'In Review', state_type: 'started', url: 'https://linear.app/rows/issue/ROWS-1002/search-filters-plan' },
  { id: 'ROWS-1003', title: 'Hook setup on new clones', state: 'In Progress', state_type: 'started', url: 'https://linear.app/rows/issue/ROWS-1003/hook-setup-on-new-clones' },
  { id: 'ROWS-1004', title: 'Weekly export file format', state: 'In Progress', state_type: 'started', url: 'https://linear.app/rows/issue/ROWS-1004/weekly-export-file-format' },
  { id: 'ROWS-1005', title: 'Catalog cache warmup', state: 'In Progress', state_type: 'started', url: 'https://linear.app/rows/issue/ROWS-1005/catalog-cache-warmup' },
  { id: 'ROWS-1006', title: 'Account switcher labels', state: 'Todo', state_type: 'unstarted', url: 'https://linear.app/rows/issue/ROWS-1006/account-switcher-labels' },
];

writeFileSync(join(dir, 'planner-routed.txt'), tickets.map((t) => t.id).join('\n') + '\n');
writeFileSync(join(dir, 'open-tickets.json'), JSON.stringify({ fetched_at: ago(hours(0.2)), tickets }, null, 2));
mkdirSync(join(dir, 'plans', 'ROWS-1005'), { recursive: true });
writeFileSync(join(dir, 'plans', 'ROWS-1005', 'plan.md'), '# Catalog cache warmup\n\nStatus: handed to Engineer\n');
mkdirSync(join(dir, 'plans', 'ROWS-1001'), { recursive: true });
writeFileSync(join(dir, 'plans', 'ROWS-1001', 'plan.md'), '# Checkout image compression\n\nStatus: waiting on a decision about compression.\n');

const db = new DatabaseSync(dbPath);
const insN = db.prepare('INSERT INTO ui_notifications (bot, text, next_update, link, created_at) VALUES (?, ?, ?, ?, ?)');
for (const n of notices) insN.run(n.bot, n.text, n.next_update, null, n.created_at);
db.prepare('INSERT INTO ui_feed (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
  .run('feed', JSON.stringify(feed), ago(hours(0.1)));
db.close();
console.log(JSON.stringify({ ok: true, db: dbPath, cards: cards.length, notifications: notices.length, tickets: tickets.length }));
