import { readFileSync } from 'node:fs';
import { open } from '../src/db.ts';
import { loadDbPath, resolveAuthor } from '../src/config.ts';
import { addNote, addTask, checkin, printSender, runDrift, runTick, runWake, setState, type DriftRow } from '../src/board.ts';
import { weeklyReport } from '../src/report.ts';
import { devMerge, devMergeExit, openPrs, repoSlug, stackOrder } from '../src/dev-merge.ts';
import { prAuthors } from '../src/pr-authors.ts';

const USAGE = `usage: board <command>
  checkin <task> --bot <id>
  note <task> --bot <id> --kind <kind> [--supersedes <noteId>] <body>
  state <task> --bot <id> [--new-cycle] <newState>
  task add <id> --title <t> [--ticket PROJ-n] [--pr n] [--state s]
  wake
  tick [--drift <json file>]
  drift <json file>
  report [--since ISO]
  dev-merge --repo <path> --only <branch> [--probe] [--base <branch>] [--gh-author <login,...>] [--worktree-root <dir>] [--push-cmd <cmd>]
  dev-merge --repo <path> --dry-run [--only <branch>] [--gh-author <login,...>]
            conflict probe for ONE open PR: merges origin/<its base> into it and pushes nothing (--probe is implied);
            exit 10 conflict, 11 clean (merge undone, nothing pushed), 0 already up to date, 1 anything else;
            without --only it refuses: no bulk merge into several PRs (Eric, Dec 29 2026 5:11 PM ET);
            authors default to Eric plus the PRs he took over (src/pr-authors.json);
            --dry-run prints the stack order and merge source only (read-only, --only optional)
env: AGENT_BOARD_DB (default ./agent-board.db), AGENT_BOT (default for --bot),
     AGENT_BOARD_BASE (default main), AGENT_BOARD_GH_AUTHOR (comma-separated; default src/pr-authors.json)`;

const BOOL = new Set(['new-cycle', 'dry-run', 'probe']);
const pos: string[] = [];
const flags: Record<string, string> = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) pos.push(a);
  else if (BOOL.has(a.slice(2))) flags[a.slice(2)] = 'true';
  else if (i + 1 < argv.length) flags[a.slice(2)] = argv[++i];
  else fail(`missing value for ${a}`);
}

function fail(msg: string): never {
  console.error(`${msg}\n\n${USAGE}`);
  process.exit(2);
}
const need = (v: string | undefined, what: string) => v || fail(`missing ${what}`);
function bot(): string {
  try {
    return resolveAuthor(flags.bot);
  } catch (e) {
    return fail((e as Error).message);
  }
}
const readDrift = (file: string) => {
  // shortcut: rows come from a file; fetching Linear/GitHub state is out of scope until the trial wires the APIs
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(rows)) fail('drift file must be a JSON array');
  return rows as DriftRow[];
};

const db = open((() => { try { return loadDbPath(); } catch (e) { return fail((e as Error).message); } })());
const clock = { now: () => new Date() };
const run = { ...clock, send: printSender };
const [cmd, ...rest] = pos;

try {
  switch (cmd) {
    case 'checkin': {
      const w = checkin(db, need(rest[0], 'task'), bot(), clock);
      console.log(w ? `checked in to wake #${w}` : 'checked in (no open wake)');
      break;
    }
    case 'note': {
      const supersedes = flags.supersedes ? Number(flags.supersedes) : undefined;
      if (supersedes !== undefined && !Number.isInteger(supersedes)) fail('--supersedes must be a note id');
      const id = addNote(db, { task: need(rest[0], 'task'), author: bot(), kind: need(flags.kind, '--kind'), body: need(rest.slice(1).join(' '), 'body'), supersedes }, clock);
      console.log(`note #${id}`);
      break;
    }
    case 'state':
      setState(db, { task: need(rest[0], 'task'), by: bot(), to: need(rest[1], 'state'), newCycle: flags['new-cycle'] === 'true' }, clock);
      console.log(`${rest[0]} → ${rest[1]}`);
      break;
    case 'task': {
      if (rest[0] !== 'add') fail('only `task add` exists');
      const pr = flags.pr ? Number(flags.pr) : undefined;
      if (pr !== undefined && !Number.isInteger(pr)) fail('--pr must be a number');
      addTask(db, { id: need(rest[1], 'id'), title: need(flags.title, '--title'), ticket: flags.ticket, pr, state: flags.state }, clock);
      console.log(`task ${rest[1]} added`);
      break;
    }
    case 'wake':
      console.log(`${runWake(db, run).length} wake(s)`);
      break;
    case 'tick':
      console.log(JSON.stringify(runTick(db, run, flags.drift ? readDrift(flags.drift) : undefined)));
      break;
    case 'drift':
      console.log(`${runDrift(db, readDrift(need(rest[0], 'json file')), clock)} mismatch(es)`);
      break;
    case 'report': {
      const since = flags.since ?? new Date(Date.now() - 7 * 864e5).toISOString();
      if (Number.isNaN(Date.parse(since))) fail('--since must be an ISO date');
      console.log(weeklyReport(db, { since: new Date(since).toISOString(), now: clock.now() }));
      break;
    }
    case 'dev-merge': {
      const repo = need(flags.repo, '--repo');
      // --only: one branch's conflict probe (dev-merge-loop.sh --merge-one, the work ledger's conflict step). Every real run is
      // per-PR and never pushes a clean merge (Eric, Dec 29 2026 5:11 PM ET): dev goes into a branch only for a real conflict or
      // within a push made for another reason. No mode merges dev into several PRs at once; only --dry-run may list them all.
      const only = flags.only;
      if (flags.probe && !only) fail('--probe needs --only <branch>');
      if (!only && !flags['dry-run']) fail('dev-merge refuses to run without --only <branch>: there is no bulk merge into several PRs; nothing merged or pushed');
      // Whose open PRs: --gh-author / AGENT_BOARD_GH_AUTHOR (comma-separated), else Eric plus the
      // PRs he took over (pr-authors.json, the same list the PR watch uses). Read-only.
      const listed = (flags['gh-author'] ?? process.env.AGENT_BOARD_GH_AUTHOR)?.split(',').map((a) => a.trim()).filter(Boolean);
      const slug = repoSlug(repo);
      const authors = listed?.length ? listed : prAuthors(slug.split('/')[1]);
      // Each PR merges its own base (dev for a root PR, the parent branch for a stacked one).
      const all = await openPrs(slug, authors);
      // No Engineer wake: the ledger reads the exit code (10 = conflict) and dispatches Engineer with --resolve itself.
      if (only && !all.some((p) => p.headRefName === only)) fail(`--only ${only}: no open PR by ${authors.join(', ')} has that branch`);
      // A PR labeled Not Ready For Tests gets no merge and no push (Eric, Dec 16 2026 11:18 AM ET): it is left out and a skip line says so.
      const held = (only ? all.filter((p) => p.headRefName === only) : all).filter((p) => p.notReady);
      for (const p of held) console.log(`${p.headRefName}: skipped, hands-off (not based on dev), nothing merged or pushed`);
      if (only && held.length) { process.exitCode = devMergeExit('skipped'); break; }
      const prs = (only ? all.filter((p) => p.headRefName === only) : all).filter((p) => !p.notReady);
      const branches = prs.map((p) => p.headRefName);
      const bases = Object.fromEntries(prs.map((p) => [p.headRefName, p.baseRefName]));
      if (flags['dry-run']) {
        // Read-only: no fetch, merge, or push. Stack order, root to leaf.
        console.log('order\tbranch\tbase\tmerges');
        stackOrder(branches, (b) => bases[b]).forEach((r, i) => console.log(`${i + 1}\t${'  '.repeat(r.depth)}${r.branch}\t${r.base}\torigin/${r.base}${r.parent ? ` (after ${r.parent}; skipped if it is not updated)` : ''}`));
        break;
      }
      const { results, wake } = devMerge(db, {
        ...run, branches, bases, repo, base: flags.base ?? process.env.AGENT_BOARD_BASE, worktreeRoot: flags['worktree-root'],
        pushCmd: flags['push-cmd'], wake: false, probe: true,
      });
      for (const r of results) {
        if (r.status === 'clean') { console.log(`${r.branch}: clean (no conflict), nothing merged or pushed${r.worktree ? ` (worktree left at ${r.worktree})` : ''}`); continue; }
        const detail = r.sha ?? r.files?.join(', ') ?? r.check ?? r.output?.split('\n').at(-1) ?? '';
        console.log(`${r.branch}: ${r.status} ${detail}${r.worktree ? ` (worktree left at ${r.worktree})` : ''}`);
      }
      console.log(`${new Date().toISOString()} ${results.length} branch(es), ${wake ? `engineer wake #${wake.id}` : 'no wake'}`);
      process.exitCode = devMergeExit(results[0]?.status);
      break;
    }
    default:
      fail(cmd ? `unknown command ${cmd}` : 'no command');
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
