// The board posts an approved GitHub comment itself. When Eric taps Post on a github_post card (a PR comment or a reply in a review
// thread, with its text in an editable field), the server posts HIS text (what was left in the field) to GitHub as him through gh,
// and no bot is woken. Modelled on src/slack-send.ts; it shares its target/post shape so src/ui-routes.ts treats both alike.
// - Where it goes: answers_comment.url ending #discussion_r<id> is a reply in that review thread (POST pulls/{pr}/comments/{id}/replies);
//   anything else is a PR comment (POST issues/{pr}/comments). The repo and PR come from answers_comment, else the card's PR link or group.
// - Safe to repeat: a card with posted via board is never posted again; one post per card at a time (in-process lock); before every POST the
//   thread's comments are listed and an identical one by the same user is adopted instead of posting twice.
// - State lives on the card, written through `ab` (posted / send-error): posted {url, id, by, via: board, text, at} on success,
//   send_error {message, at, maybe_posted?} on failure (the card stays open and answerable).

import type { DatabaseSync } from 'node:sqlite';
import { githubDraftOf } from './card-lifecycle.ts';
import { classify, type GhRunner, OWNER, realGh, sameBody } from './review-auto-post.ts';
import { cardPr, hydrateRows } from './review-rows.ts';
import { errText } from './gh.ts';

type Json = Record<string, any>;

const MAX_TEXT = 65_000; // GitHub's comment limit is 65536 characters

export type PostOutcome =
  | { ok: true; id: string; url: string; text: string; adopted: boolean; duplicate: boolean; card_id: string }
  | { ok: false; error: string }
  | { ok: null; skipped: 'inflight' };

export type GithubSendDeps = {
  db: DatabaseSync;
  /** Runs `ab` (the same runner the UI routes use); posted and send-error write the card. */
  runAb: (args: string[], stdin?: string) => Promise<{ code: number | null }>;
  gh?: GhRunner;
};

class Fail extends Error {
  maybePosted: boolean;
  constructor(message: string, maybePosted = false) {
    super(message);
    this.maybePosted = maybePosted;
  }
}

const flatten = (text: string): Json[] => {
  const v = JSON.parse(text || '[]');
  return (Array.isArray(v) ? v.flat() : []).filter((x) => x && typeof x === 'object');
};

/** Where the card's comment goes: repo (without owner), PR number, and the review comment it replies to (if it is a thread reply). */
export function destinationOf(card: Json): { repo: string; pr: number; replyTo: string | null } | null {
  const a = card.answers_comment ?? {};
  const where = cardPr(card);
  const repo = String(a.repo ?? '').replace(/^[^/]+\//, '') || where?.repo;
  const pr = Number.isInteger(Number(a.pr)) && Number(a.pr) > 0 ? Number(a.pr) : where?.pr;
  if (!repo || !pr) return null;
  const reply = /#discussion_r(\d+)/.exec(String(a.url ?? ''))?.[1] ?? null;
  return { repo, pr, replyTo: reply };
}

export function makeGithubSend(deps: GithubSendDeps) {
  const gh = deps.gh ?? realGh;
  const inflight = new Set<string>();
  let me: string | null = null;

  const cardOf = (id: string): Json | undefined => {
    const row = deps.db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    try { return row ? (hydrateRows(JSON.parse(row.json)).decisions ?? []).find((d: Json) => d?.id === id) : undefined; } catch { return undefined; }
  };
  const writeCard = (args: string[]) => deps.runAb(args).then((r) => r.code === 0, () => false);

  async function whoami(): Promise<string> {
    if (!me) me = (await gh(['api', 'user', '--jq', '.login'])).trim();
    if (!me) throw new Fail('gh did not report a login');
    return me;
  }

  /** Posts the answer's text for a Post on a github_post card. Never throws. */
  async function post(cardId: string, text: string): Promise<PostOutcome> {
    if (inflight.has(cardId)) return { ok: null, skipped: 'inflight' };
    inflight.add(cardId);
    try {
      const card = cardOf(cardId);
      if (!card || githubDraftOf(card) === null) return { ok: false, error: 'This comment is no longer on the board' };
      const p = card.posted;
      if (p?.via === 'board' && p.url) return { ok: true, id: String(p.id ?? ''), url: p.url, text: p.text ?? '', adopted: false, duplicate: true, card_id: cardId };
      try {
        const dest = destinationOf(card);
        if (!dest) throw new Fail('The card does not say which PR this goes on');
        const body = text.trim();
        if (!body) throw new Fail('The comment is blank');
        if (body.length > MAX_TEXT) throw new Fail(`The comment is ${body.length} characters; GitHub takes at most ${MAX_TEXT}`);
        const base = `repos/${OWNER}/${dest.repo}`;
        const login = await whoami();
        const list = dest.replyTo ? `${base}/pulls/${dest.pr}/comments?per_page=100` : `${base}/issues/${dest.pr}/comments?per_page=100`;
        const existing = flatten(await gh(['api', '--paginate', '--slurp', list]))
          .find((x) => x.user?.login === login && sameBody(x.body, body) && (!dest.replyTo || String(x.in_reply_to_id) === dest.replyTo));
        let id: string, url: string, adopted = false;
        if (existing) {
          id = String(existing.id); url = String(existing.html_url); adopted = true;
        } else {
          const to = dest.replyTo ? `${base}/pulls/${dest.pr}/comments/${dest.replyTo}/replies` : `${base}/issues/${dest.pr}/comments`;
          const res = JSON.parse(await gh(['api', '--method', 'POST', to, '--input', '-'], JSON.stringify({ body })));
          if (!res?.id || !res?.html_url) throw new Fail('GitHub accepted the comment but returned no id or url', true);
          id = String(res.id); url = String(res.html_url);
        }
        const bot = typeof card.raised_by === 'string' ? card.raised_by : null;
        const saved = await writeCard(['posted', cardId, '--url', url, '--id', id, ...(bot ? ['--bot', bot] : []), '--board', '--text', body]);
        // Not recorded: the next Post finds the comment on GitHub and records it then.
        if (!saved) throw new Fail('Posted to GitHub, but the board could not record it. Tap Post again to finish', true);
        return { ok: true, id, url, text: body, adopted, duplicate: false, card_id: cardId };
      } catch (e) {
        const f = e instanceof Fail ? e : new Fail(`GitHub refused it: ${classify(e).detail}`, classify(e).reason === 'network');
        const msg = f.maybePosted ? `${f.message}. It may have been posted; tap Post again and the board will check GitHub first.` : f.message;
        await writeCard(['send-error', cardId, '--message', msg, ...(f.maybePosted ? ['--maybe-posted'] : [])]);
        return { ok: false, error: msg };
      }
    } catch (e) {
      return { ok: false, error: errText(e) };
    } finally {
      inflight.delete(cardId);
    }
  }

  return {
    /** Whether a payload is a Post on a GitHub card the board handles, and the card's id and the text to post (his submitted text, else the draft). */
    target(p: Json): { cardId: string; text: string } | null {
      if (p?.event !== 'decision.answered' || p.action !== 'send' || typeof p.decision_id !== 'string') return null;
      const card = cardOf(p.decision_id);
      const draft = card ? githubDraftOf(card) : null;
      if (!card || draft === null) return null;
      return { cardId: card.id, text: String(p.text ?? p.custom_text ?? '').trim() || draft };
    },
    post,
    /** Don't post on such a card is only saved: nobody is woken. */
    declinesQuietly(p: Json): boolean {
      return p?.event === 'decision.answered' && p.action === 'decline' && typeof p.decision_id === 'string' && githubDraftOf(cardOf(p.decision_id) ?? {}) !== null;
    },
  };
}

export type GithubSend = ReturnType<typeof makeGithubSend>;
