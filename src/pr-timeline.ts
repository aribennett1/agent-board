import { gist } from './gist.ts';
import type { TimelineEvent } from './timeline-event.ts';

export type { TimelineEvent, TimelineKind } from './timeline-event.ts';

// One PR's timeline for the My PRs row (GET /__ab/pr-timeline): the pure mapping from GitHub's pullRequest node to events,
// oldest first, so the newest is last. The fetch and the cache live in src/ui-routes.ts.

type Json = Record<string, any>;

export const TIMELINE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { createdAt author { login } url
    timelineItems(last: 100, itemTypes: [READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, LABELED_EVENT, ISSUE_COMMENT]) { nodes { __typename
      ... on ReadyForReviewEvent { createdAt actor { login } }
      ... on ConvertToDraftEvent { createdAt actor { login } }
      ... on LabeledEvent { createdAt actor { login } label { name } }
      ... on HeadRefForcePushedEvent { createdAt actor { login } afterCommit { abbreviatedOid } }
      ... on PullRequestCommit { commit { abbreviatedOid messageHeadline committedDate url } }
      ... on IssueComment { createdAt author { login } body url }
      ... on PullRequestReview { state submittedAt author { login } body url comments(first: 30) { nodes { author { login } body url createdAt replyTo { id } } } } } }
    commits(last: 1) { nodes { commit { abbreviatedOid checkSuites(first: 20) { nodes { conclusion status updatedAt app { name } } } } } }
  } }
}`;

const STATE: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'review dismissed', PENDING: 'pending review' };
const words = (s: string) => s.toLowerCase().replace(/_/g, ' ');

/** Map a GraphQL pullRequest node to events, oldest first. `me` is Eric's login: his comments in a thread are "our replies". */
export function timelineEvents(pr: Json, me: string): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  const add = (e: TimelineEvent | null) => { if (e?.at) out.push(e); };
  add({ at: pr.createdAt, kind: 'opened', who: pr.author?.login, text: 'Opened', url: pr.url });
  for (const n of pr.timelineItems?.nodes ?? []) {
    switch (n.__typename) {
      case 'ReadyForReviewEvent': add({ at: n.createdAt, kind: 'ready', who: n.actor?.login, text: 'Marked ready for review' }); break;
      case 'ConvertToDraftEvent': add({ at: n.createdAt, kind: 'draft', who: n.actor?.login, text: 'Converted to draft' }); break;
      case 'LabeledEvent': add({ at: n.createdAt, kind: 'label', who: n.actor?.login, text: `Label added: ${n.label?.name ?? '?'}` }); break;
      case 'HeadRefForcePushedEvent': add({ at: n.createdAt, kind: 'force-push', who: n.actor?.login, text: `Force pushed${n.afterCommit?.abbreviatedOid ? ` to ${n.afterCommit.abbreviatedOid}` : ''}` }); break;
      case 'PullRequestCommit': add({ at: n.commit?.committedDate, kind: 'commit', text: `${n.commit?.abbreviatedOid ?? ''} ${gist(n.commit?.messageHeadline)}`.trim(), url: n.commit?.url }); break;
      case 'IssueComment': add({ at: n.createdAt, kind: n.author?.login === me ? 'reply' : 'comment', who: n.author?.login, text: gist(n.body) || 'Comment', url: n.url }); break;
      case 'PullRequestReview': {
        const comments: Json[] = n.comments?.nodes ?? [];
        const body = gist(n.body);
        // A COMMENTED review with no text only carries its inline comments, which are listed below.
        if (n.state !== 'COMMENTED' || body || !comments.length) add({ at: n.submittedAt, kind: 'review', who: n.author?.login, text: `${STATE[n.state] ?? words(String(n.state))}${body ? `: ${body}` : ''}`, url: n.url });
        for (const c of comments) add({ at: c.createdAt, kind: c.author?.login === me && c.replyTo ? 'reply' : 'comment', who: c.author?.login, text: gist(c.body) || 'Comment', url: c.url });
        break;
      }
    }
  }
  for (const s of pr.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []) {
    if (s.status === 'COMPLETED' && s.conclusion) add({ at: s.updatedAt, kind: 'ci', text: `${s.app?.name ?? 'Checks'}: ${words(s.conclusion)}` });
  }
  return out.map((e, i) => ({ e, i })).sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i).map((x) => x.e);
}

/** owner/name/number of a github.com PR URL, or null. */
export function parsePrLink(link: string): { owner: string; name: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(link);
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
}

export const TIMELINE_TTL_MS = 60_000;

/** A fetcher with a ~60s in-memory cache per PR link. `gh` is the feed's gh exec; one GraphQL call per miss. */
export function makeTimelineFetcher(gh: (args: string[]) => Promise<string>, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; events: TimelineEvent[] }>();
  return async (link: string, me: string): Promise<TimelineEvent[]> => {
    const ref = parsePrLink(link);
    if (!ref) throw new Error('not a GitHub PR link');
    const hit = cache.get(link);
    if (hit && now() - hit.at < TIMELINE_TTL_MS) return hit.events;
    const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${TIMELINE_QUERY}`, '-f', `owner=${ref.owner}`, '-f', `name=${ref.name}`, '-F', `number=${ref.number}`]));
    const pr = out.data?.repository?.pullRequest;
    if (!pr) throw new Error('GitHub returned no pull request');
    const events = timelineEvents(pr, me);
    cache.set(link, { at: now(), events });
    return events;
  };
}
