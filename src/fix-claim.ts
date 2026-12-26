// A reply that says a fix is done must name the commit, and the board holds it until that commit is on the PR branch on GitHub.
// Why: Engineer's "Done" reply to a reviewer on rows-backend#2095 went out before the fix was pushed (Eric, Dec 10 2026 11:51 AM ET).
// One shared rule for every path that posts a bot's reply: the raise check (fixReplyError, run by ab raise / ab reply / ab build),
// the post-time resolve (resolveFix: fills a {commit} placeholder, adds "Fixed in <sha>") and the branch check (onPrBranch).
// Nothing here involves a bot: the words are matched by regex, the branch by one GitHub compare call.
import { answersComment } from './reply-target.ts';

export const FIX_SHA_RE = /^[0-9a-f]{7,40}$/i;
/** Where a build-then-reply card says the commit goes, before the fix exists. */
// {commit}, {sha}, {commit_sha}, {fix sha}, <commit>, <commit link once pushed> (engineer-prc-2374-4875894906, Dec 10 2026).
const PLACEHOLDER = /\{(?:fix[_ ]?)?(?:commit|sha|hash)(?![a-z0-9])[a-z_ ]{0,40}\}|<(?:fix[_ ]?)?(?:commit|sha|hash)(?![a-z0-9])[a-z_ ]{0,40}>/gi;
const CLAIM = /\b(?:done|fixed|addressed|resolved|pushed|committed|implemented)\b/gi;
/** "covered in <sha>", "handled by the latest commit", "landed in the next push": a claim only when it points at a commit, so "covered in the docs" is not one. */
const COVERED_IN = /\b(?:covered|handled|landed|included)\s+(?:in|by)\s+(?:(?:the|this|that|my|a)\s+)?(?:(?:latest|last|new|next|follow-?up)\s+)?(?:commit|push|patch|change|fix|\{commit\}|<commit>|(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b)/gi;
const NOT_A_CLAIM_BEFORE = /(?:\b(?:not|never|no|isn't|wasn't|hasn't|haven't|won't|can't|cannot|nothing|to be|will be|would be|should be|once|when|until|if|before|after|get|gets|well)\b|n't)\W+(?:\w+\W+){0,2}$/i;
const ADJECTIVE_USE = /^\s+(?:width|height|size|length|rate|number|point|price|amount|schedule|period|term|cost|salary|time|set|value|window|interval|delay|offset|order|position|fee|asset|date|days?|hours?|\d)/i;
const SHA_IN_TEXT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;

/** Any other blank a draft left unfilled ({pr}, {link}, {url}, {test}, {branch}, {todo}): never posted, handed back to the bot. The {commit} blanks are PLACEHOLDER's. */
const OTHER_BLANK = /\{(?:pr|link|url|test|branch|todo)\}/i;
export const unfilledBlank = (text: string): string | null => OTHER_BLANK.exec(text)?.[0] ?? new RegExp(PLACEHOLDER.source, 'i').exec(text)?.[0] ?? null;
export const hasPlaceholder = (text: string): boolean => new RegExp(PLACEHOLDER.source, 'i').test(text);
export const shortSha = (sha: string): string => sha.slice(0, 7).toLowerCase();

/** True when the text says the work is done ("Done", "Fixed in", "pushed", "addressed", "covered in <commit>"). "Not fixed yet", "pushed back" and "once pushed" are not claims. */
export function claimsFix(text: string): boolean {
  for (const m of [...text.matchAll(CLAIM), ...text.matchAll(COVERED_IN)]) {
    const after = text.slice(m.index! + m[0].length);
    if (m[0].toLowerCase() === 'pushed' && /^\s+back\b/i.test(after)) continue;
    if (m[0].toLowerCase() === 'fixed' && ADJECTIVE_USE.test(after)) continue; // "a fixed width"
    if (/^[^.!?\n]*\?/.test(after)) continue; // a question: "why is the width fixed?"
    if (NOT_A_CLAIM_BEFORE.test(text.slice(Math.max(0, m.index! - 40), m.index))) continue;
    return true;
  }
  return false;
}

export type FixReply = { needs: boolean; sha: string | null; unresolved: boolean; body: string };

/**
 * What a reply's text and its fix_sha say. `needs`: it claims a fix (or still has a {commit} placeholder). `sha`: the commit it names (fix_sha, else one
 * written in the text). `unresolved`: it needs a commit and has none, so it must never be posted. `body`: the text to post, with the placeholder filled
 * and "Fixed in <sha>" added when the text does not already show the commit. `reply` false counts only a placeholder (a QA draft saying "fixed width" is not a claim).
 */
export function resolveFix(text: string, fixSha?: unknown, reply = true): FixReply {
  const placeholder = hasPlaceholder(text);
  const needs = placeholder || (reply && claimsFix(text));
  const sha = typeof fixSha === 'string' && FIX_SHA_RE.test(fixSha) ? fixSha.toLowerCase() : (SHA_IN_TEXT.exec(text)?.[0].toLowerCase() ?? null);
  if (!needs) return { needs: false, sha, unresolved: false, body: text };
  if (!sha) return { needs: true, sha: null, unresolved: true, body: text };
  const short = shortSha(sha);
  let body = text.replace(new RegExp(PLACEHOLDER.source, 'gi'), short);
  if (!body.toLowerCase().includes(short)) body = `${body.trimEnd()}\n\nFixed in ${short}`;
  return { needs: true, sha, unresolved: false, body };
}

/**
 * The refusal for ab raise / ab reply / ab build: a reply that claims a fix with no commit (field fix_sha), or a malformed fix_sha. Null when fine.
 * A {commit} placeholder is allowed: the board never posts it until a commit is supplied. Reads post_text, each option's post_text (with the
 * card's fix_sha) and each unposted post_comments entry (with its own fix_sha; a new finding, not a reply, only counts a placeholder).
 *
 * @example
 * ```ts
 * import { fixReplyError } from './fix-claim.ts'
 * assert.match(fixReplyError({ post_text: 'Done.' }), /^fix_sha needs a commit/)
 * assert.equal(fixReplyError({ post_text: 'Done.', fix_sha: 'abc1234' }), null)
 * assert.match(fixReplyError({ fix_sha: 'zz' }), /^fix_sha must be a commit sha/)
 * ```
 */
export function fixReplyError(d: any): string | null {
  const one = (text: unknown, sha: unknown, at: string, reply: boolean): string | null => {
    if (sha !== undefined && sha !== null && !(typeof sha === 'string' && FIX_SHA_RE.test(sha))) return `${at}fix_sha must be a commit sha (7 to 40 hex characters)`;
    if (typeof text !== 'string') return null;
    const r = resolveFix(text, sha, reply);
    if (r.needs && !r.sha && !hasPlaceholder(text)) {
      return `${at}fix_sha needs a commit: this reply says the fix is done but names none. Push the fix first, then add fix_sha "<commit sha>" (the board posts it only once that commit is on the PR branch), or write {commit} where the sha goes if the fix is not built yet`;
    }
    return null;
  };
  const top = [d.post_text, ...(Array.isArray(d.options) ? d.options : []).map((o: any) => o?.post_text)];
  for (const t of top) { const e = one(t, d.fix_sha, '', true); if (e) return e; }
  if (d.fix_sha !== undefined && d.fix_sha !== null && !top.some((t) => typeof t === 'string')) return one(null, d.fix_sha, '', true);
  const found = Array.isArray(d.post_comments) ? d.post_comments : [];
  for (let i = 0; i < found.length; i++) {
    const c = found[i];
    if (!c || c.status === 'posted' || c.status === 'skipped') continue;
    const e = one(c.body, c.fix_sha, `post_comments[${i}].`, answersComment(c));
    if (e) return e;
  }
  return null;
}

type Gh = (args: string[], input?: string) => Promise<string>;
export type BranchCheck = { state: 'on_branch' } | { state: 'not_yet'; why: string } | { state: 'retry'; why: string } | { state: 'closed' };

const is404 = (e: unknown) => (e as any)?.status === 404 || /\b404\b|Not Found|No common ancestor/i.test(String((e as any)?.message ?? e));

/** Whether `sha` is on the PR's current head on GitHub (one pull-request read and one compare). A GitHub hiccup is `retry`, never a failure. */
export async function onPrBranch(gh: Gh, owner: string, repo: string, pr: number, sha: string): Promise<BranchCheck> {
  let head: string, open: boolean;
  try {
    const p = JSON.parse(await gh(['api', `repos/${owner}/${repo}/pulls/${pr}`]));
    head = String(p?.head?.sha ?? ''); open = p?.state === 'open';
    if (!head) return { state: 'retry', why: 'GitHub did not report the PR head' };
  } catch (e) { return { state: 'retry', why: String((e as any)?.message ?? e).replace(/\s+/g, ' ').slice(0, 120) }; }
  try {
    const c = JSON.parse(await gh(['api', `repos/${owner}/${repo}/compare/${sha}...${head}`]));
    if (c?.status === 'ahead' || c?.status === 'identical') return { state: 'on_branch' };
    return open ? { state: 'not_yet', why: 'the PR branch does not include it' } : { state: 'closed' };
  } catch (e) {
    if (is404(e)) return open ? { state: 'not_yet', why: 'GitHub does not have it yet' } : { state: 'closed' };
    return { state: 'retry', why: String((e as any)?.message ?? e).replace(/\s+/g, ' ').slice(0, 120) };
  }
}

/** What Eric sees on a held reply. */
export const holdMessage = (reason: 'needs_sha' | 'not_on_branch', sha: string | null): string =>
  reason === 'needs_sha' || !sha
    ? "Waiting on the fix commit, posts by itself once it's on the PR."
    : `Waiting on the fix commit ${shortSha(sha)}, posts by itself once it's on the PR.`;
