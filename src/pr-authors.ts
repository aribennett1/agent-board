// Whose open PRs count as Eric's: his own (owner) plus the ones he took over (taken_over).
// The list lives in pr-authors.json so the eric-skills scripts (dev-merge-loop.sh and the
// push --scheduled-dev-merge gate) read the very same file from the live checkout.
import { readFileSync } from 'node:fs';

type PrAuthors = { owner: string; taken_over: { repo: string; authors: string[] } };

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const PR_AUTHORS_FILE = new URL('./pr-authors.json', import.meta.url);

function load(): PrAuthors {
  const j = JSON.parse(readFileSync(PR_AUTHORS_FILE, 'utf8')) as PrAuthors;
  const logins = [j.owner, ...(j.taken_over?.authors ?? [])];
  if (!logins.every((l) => typeof l === 'string' && LOGIN.test(l)) || typeof j.taken_over?.repo !== 'string') {
    throw new Error(`pr-authors.json: bad login or repo`);
  }
  return j;
}

const cfg = load();
/** Eric's GitHub login (the bots post as him). */
export const AUTHOR = cfg.owner;
/** Authors whose open PRs Eric took over: watched and dev-merged like his own, in TAKEN_OVER_REPO only. */
export const TAKEN_OVER_AUTHORS: readonly string[] = cfg.taken_over.authors;
export const TAKEN_OVER_REPO = cfg.taken_over.repo;

/**
 * Every author whose open PRs in `repo` are Eric's: him first, then, only when `repo` is TAKEN_OVER_REPO, the taken-over ones.
 * Any other repo gives [AUTHOR].
 *
 * @example
 * ```ts
 * import { AUTHOR, TAKEN_OVER_AUTHORS, TAKEN_OVER_REPO, prAuthors } from './pr-authors.ts'
 * assert.deepEqual(prAuthors(TAKEN_OVER_REPO), [AUTHOR, ...TAKEN_OVER_AUTHORS])
 * assert.deepEqual(prAuthors('some-org/other-repo'), [AUTHOR])
 * ```
 */
export const prAuthors = (repo: string): string[] => (repo === TAKEN_OVER_REPO ? [AUTHOR, ...TAKEN_OVER_AUTHORS] : [AUTHOR]);
