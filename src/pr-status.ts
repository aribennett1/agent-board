// The Others' PRs status model: what we did (Eric plus QA) and what the PR is waiting on. Pure: no I/O, no clock.
// The board server runs it on each refresh (src/feed.ts) and stores the result on the row; the UI only renders it
// (ui/src/prStatus.ts). Design: card grok-pr-status-model.

type Login = string | null | undefined;

export type DidKind =
  | 'not_started' | 'qa_reviewing' | 'qa_draft' | 'commented' | 'changes' | 'approved'
  | 'approved_new_commits' | 'approved_base_merged' | 'approval_dismissed';
export type DidTone = 'gray' | 'purple' | 'blue' | 'red' | 'green' | 'yellow';

export const DID: Record<DidKind, { label: string; tone: DidTone }> = {
  not_started: { label: 'Requested, not started', tone: 'gray' },
  qa_reviewing: { label: 'QA reviewing', tone: 'purple' },
  qa_draft: { label: 'QA draft waiting for you', tone: 'purple' },
  commented: { label: 'Commented', tone: 'blue' },
  changes: { label: 'Requested changes', tone: 'red' },
  approved: { label: 'Approved', tone: 'green' },
  approved_new_commits: { label: 'Approved, then new commits', tone: 'yellow' },
  approved_base_merged: { label: 'Approved, then base merged in', tone: 'yellow' },
  approval_dismissed: { label: 'Approval dismissed by author', tone: 'red' },
};

/** What the row stores and the UI draws. waiting[0] is the main item, the rest are small print. */
export type PrStatus = { did: DidKind; rereq_at: string | null; waiting: string[] };

export type PrFacts = {
  me: string;
  author: string;
  /** QA reviews this repo (rows-backend). */
  qaCovers: boolean;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  /** GitHub's mergeable ("CONFLICTING"), mergeStateStatus ("CLEAN"), reviewDecision. */
  mergeable: string | null;
  mergeState: string | null;
  reviewDecision: string | null;
  ci: string;
  /** Other people's pending requested reviewers, and other people who currently request changes. */
  otherRequested: string[];
  changesRequestedBy: string[];
  head: string;
  reviews: { state: string; submittedAt: string; author: Login; commitOid: Login }[];
  /** Issue comments. */
  comments: { author: Login; createdAt: string }[];
  threads: { isResolved: boolean; comments: { author: Login; createdAt: string }[] }[];
  commits: { oid: string; committedDate: string; parents: number; headline: string }[];
  /** ReviewRequestedEvent for a user. */
  requests: { createdAt: string; reviewer: Login }[];
  qa: {
    /** A stored QA draft still has a pending finding. */
    draftPending: boolean;
    /** review_push_seen has this head and it was not skipped as base-merge-only: QA was woken for it. */
    handed: boolean;
    /** qa_reviews: one row per recorded review, newest recorded_at per sha. */
    records: { sha: string; at: string }[];
    /** Verdict text of stored drafts, which names the head the draft covers. */
    draftVerdicts: string[];
  };
};

const latest = <T>(xs: T[]): T | undefined => xs[xs.length - 1];
const maxIso = (xs: (string | undefined)[]): string => xs.filter((x): x is string => !!x).sort().pop() ?? '';
const isMerge = (c: PrFacts['commits'][number]) => c.parents > 1;
/** A stored short or full SHA names one of these heads (QA records and draft verdicts carry short SHAs). */
export const shaCovers = (sha: string, ...heads: string[]): boolean => !!sha && heads.some((h) => h.startsWith(sha));

export function classifyPr(f: PrFacts): PrStatus {
  const mine = f.reviews.filter((r) => r.author === f.me);
  const myComments = f.comments.filter((c) => c.author === f.me).map((c) => c.createdAt);
  const myReplies = f.threads.flatMap((t) => t.comments.filter((c) => c.author === f.me).map((c) => c.createdAt));
  const lastReview = latest(mine);
  const decisive = [...mine].reverse().find((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state));
  const approval = [...mine].reverse().find((r) => r.state === 'APPROVED');
  const ourLastAt = maxIso([lastReview?.submittedAt, ...myComments, ...myReplies]);
  const everTouched = mine.length > 0 || myComments.length > 0 || myReplies.length > 0;

  const rereq = ourLastAt ? latest(f.requests.filter((r) => r.reviewer === f.me && r.createdAt > ourLastAt)) : undefined;
  const authorPushAfter = !!ourLastAt && f.commits.some((c) => c.committedDate > ourLastAt && !isMerge(c));
  const authorReplyAfter = !!ourLastAt && (
    f.threads.some((t) => { const l = latest(t.comments); return !!l && l.author === f.author && l.createdAt > ourLastAt; })
    || f.comments.some((c) => c.author === f.author && c.createdAt > ourLastAt)
  );
  const openWaitingAuthor = f.threads.filter((t) => !t.isResolved && t.comments[0]?.author === f.me && latest(t.comments)?.author === f.me).length;

  // QA's last look at the head we are on (a head that only merged the base counts as the last real commit).
  const realHead = [...f.commits].reverse().find((c) => !isMerge(c))?.oid ?? f.head;
  const covers = (sha: string) => shaCovers(sha, f.head, realHead);
  const record = f.qa.records.find((q) => covers(q.sha));
  const draftCovers = f.qa.draftVerdicts.some((v) => v.includes(f.head.slice(0, 9)) || v.includes(realHead.slice(0, 9)));
  const qaLook: string | null = record ? record.at : draftCovers ? 'draft' : null;
  const pending = f.qa.draftPending;

  // Approval followed by commits: the approval is on an older commit.
  let sinceApproval: PrFacts['commits'] = [];
  if (approval?.commitOid && approval.commitOid !== f.head) {
    const i = f.commits.findIndex((c) => c.oid === approval.commitOid);
    sinceApproval = i >= 0 ? f.commits.slice(i + 1) : f.commits.filter((c) => c.committedDate > approval.submittedAt);
  }
  const onlyBase = sinceApproval.length > 0 && sinceApproval.every((c) => isMerge(c) || /^Merge (branch|remote)/.test(c.headline));

  // WHAT WE DID
  let did: DidKind;
  if (pending) did = 'qa_draft';
  else if (!everTouched) did = f.qa.handed && !qaLook ? 'qa_reviewing' : 'not_started';
  else if (decisive?.state === 'DISMISSED') did = 'approval_dismissed';
  else if (approval && decisive?.state === 'APPROVED') did = approval.commitOid === f.head ? 'approved' : onlyBase ? 'approved_base_merged' : 'approved_new_commits';
  else if (decisive?.state === 'CHANGES_REQUESTED') did = 'changes';
  else did = 'commented';

  // WAITING ON, every item that applies, in priority order
  const w: string[] = [];
  if (f.state !== 'OPEN') w.push(f.state === 'MERGED' ? 'Merged' : 'Closed');
  if (pending) w.push('You (QA draft)');
  // QA is owed a look when the author pushed, replied or re-requested after our last look and QA has not checked that yet.
  const newSinceUs = authorPushAfter || authorReplyAfter || !!rereq || did === 'approved_new_commits' || !everTouched;
  const qaChecked = qaLook !== null && (qaLook === 'draft' ? !authorReplyAfter || !!rereq : qaLook > maxIso([ourLastAt, rereq?.createdAt]));
  const qaStale = f.qaCovers && !pending && did !== 'approved' && newSinceUs && !qaChecked;
  if (qaStale) w.push(f.qa.handed ? 'QA (reviewing)' : authorReplyAfter && !authorPushAfter ? 'QA (author replied, QA not woken)' : 'QA (not woken)');
  if (!f.qaCovers && !pending && (rereq || !everTouched || authorPushAfter)) w.push("You (QA doesn't cover this repo)");
  if (f.qaCovers && !pending && !qaStale && (rereq || !everTouched) && did !== 'approved') w.push('You (QA checked, nothing new; approve or not)');
  if (did === 'approved_base_merged') w.push('Re-review (base merged in after our approval)');
  if ((did === 'commented' || did === 'changes') && !authorPushAfter && !authorReplyAfter && !rereq) {
    w.push('Author to reply or push' + (openWaitingAuthor ? ` (${openWaitingAuthor} open threads)` : ''));
  }
  if (f.mergeable === 'CONFLICTING') w.push('Merge conflicts');
  if (f.ci === 'failing') w.push('Checks failing');
  if (f.ci === 'pending') w.push('Checks running');
  if (f.isDraft) w.push('Draft');
  const others = f.changesRequestedBy.filter((x) => x !== f.me);
  if (others.length) w.push('Changes requested by ' + others.join(', '));
  if ((did.startsWith('approved') || did === 'approval_dismissed') && f.reviewDecision !== 'APPROVED') w.push(`Other reviewers (${f.otherRequested.join(', ') || 'approval count'})`);
  if (did === 'approved' && f.reviewDecision === 'APPROVED' && f.mergeState === 'CLEAN') w.push('Ready to merge, waiting on author');
  if (!w.length) w.push('Nothing');

  return { did, rereq_at: rereq?.createdAt ?? null, waiting: w };
}
