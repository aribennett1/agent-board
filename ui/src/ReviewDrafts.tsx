import { DraftEditor } from "./DraftEditor";
import { decodeEntities, postText } from "./entities";
import type { ReviewComment, ReviewDraft } from "./data/types";
import type { ReviewAction } from "./delivery";
import { clockTime, NoteBox } from "./ItemExpand";
import { Markdown } from "./markdown";
import { CardShell } from "./CardShell";
import { findingOnEricsTurn, hiddenFromEric, postFailed } from "./cardLifecycle";
import { postFailText } from "./reviewFindings";

// Per-comment state in the app: an answer in flight, the last answer that went through, or a failed send.
export type ReviewLocal = {
  status: "sending" | "queued" | "closed" | "posted" | "skipped" | "noted" | "failed";
  action?: ReviewAction;
  // When the answer went through (ISO).
  at?: string;
};

// The chat bubble marks a note to the assistant (the GitHub post button is the shared DraftEditor).
export const ChatIcon = () => (
  <svg className="btn-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
    <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-3.2 2.6A.5.5 0 0 1 3 13.2V11h0.5A1.5 1.5 0 0 1 2 9.5z" />
  </svg>
);
const BOT_TIP = "A private note to Assistant. Nothing is posted on GitHub.";

// The status line under a comment after an action, e.g. "Posted to GitHub · view" or "Skipped · deleted on GitHub".
function statusLabel(status: "posted" | "skipped", comment: ReviewComment, local?: ReviewLocal) {
  const at = local?.at ? ` · ${clockTime(new Date(local.at))}` : "";
  if (status === "posted") {
    if (comment.url)
      return (
        <>
          Posted to GitHub ·{" "}
          <a href={comment.url} target="_blank" rel="noopener noreferrer">
            view
          </a>
        </>
      );
    const sent = local?.at ? at : comment.answered ? ` · ${clockTime(new Date(comment.answered.at))}` : "";
    return comment.status === "posted" ? "Posted to GitHub" : `Sent to assistant to post on GitHub${sent}`;
  }
  if (comment.status !== "skipped" && comment.answered) return `Marked Don't post · ${clockTime(new Date(comment.answered.at))}`;
  return `Skipped${comment.note ? ` · ${comment.note}` : at}`;
}
export type ReviewLocals = Record<string, ReviewLocal>;

export const reviewKey = (
  d: Pick<ReviewDraft, "repo" | "pr">,
  commentId: string,
) => `${d.repo}#${d.pr}:${commentId}`;

// posted / skipped from the board win; otherwise a delivered post or skip from this browser.
export function commentStatus(
  d: ReviewDraft,
  c: ReviewComment,
  locals: ReviewLocals,
): "pending" | "posted" | "skipped" {
  if (c.status === "posted" || c.status === "skipped") return c.status;
  // The board could not post his answer: pending again (Retry), unless he just tapped Post and the board has not caught up.
  if (postFailed(c)) {
    const l = locals[reviewKey(d, c.id)];
    return l?.status === "posted" && l.at && c.auto_post && l.at > c.auto_post.at ? "posted" : "pending";
  }
  // Answered on the review card or here: the same row, so it is closed on both.
  if (c.answered) return c.answered.action === "post" ? "posted" : "skipped";
  const l = locals[reviewKey(d, c.id)];
  return l?.status === "posted" || l?.status === "skipped"
    ? l.status
    : "pending";
}

export type OnReview = (
  d: ReviewDraft,
  c: ReviewComment | null,
  action: ReviewAction,
  text?: string,
) => Promise<boolean>;

// "2 to answer", "With QA" or Done. pending counts only comments on his turn (findingOnEricsTurn); one he sent a note
// on waits on QA and is counted in waiting instead.
export function draftSummary(
  d: ReviewDraft,
  locals: ReviewLocals,
): { label: string; done: boolean; pending: number; waiting: number } {
  const shown = d.comments.filter((c) => !hiddenFromEric(c)); // a comment hidden until QA rechecks it is not Eric's
  const open = shown.filter(
    (c) => commentStatus(d, c, locals) === "pending",
  );
  const waiting = open.filter((c) => !findingOnEricsTurn(c)).length;
  const pending = open.length - waiting;
  if (d.done || (shown.length > 0 && open.length === 0))
    return { label: "Done", done: true, pending: 0, waiting: 0 };
  if (shown.length === 0) return { label: "Nothing new", done: false, pending: 0, waiting: 0 };
  if (pending === 0) return { label: "With QA", done: false, pending, waiting };
  return { label: `${pending} to answer`, done: false, pending, waiting };
}

function CommentCard({
  draft,
  comment,
  locals,
  onReview,
}: {
  draft: ReviewDraft;
  comment: ReviewComment;
  locals: ReviewLocals;
  onReview: OnReview;
}) {
  const body = postText(comment.body);
  const local = locals[reviewKey(draft, comment.id)];
  const status = commentStatus(draft, comment, locals);
  const sending = local?.status === "sending";
  // His note is with the assistant: no Post, Skip or note box until the draft is rewritten.
  const waiting = status === "pending" && !findingOnEricsTurn(comment);
  const failed = status === "pending" && postFailed(comment);
  const where = comment.line ? `${comment.path}:${comment.line}` : comment.path;
  return (
    <CardShell
      id={`review:${reviewKey(draft, comment.id)}`}
      collapseKey={`review:${reviewKey(draft, comment.id)}`}
      className={`review-comment ${status}`}
      data-comment-id={comment.id}
      label={`comment on ${where}`}
      // Posted and skipped comments start collapsed, open ones expanded; his own toggle wins.
      defaultCollapsed={status !== "pending"}
      header={
        <>
          <span className={`sev sev-${comment.severity}`}>{comment.severity}</span>
          <code className="review-where">{where}</code>
          {comment.title && <span className="review-comment-title">{decodeEntities(comment.title)}</span>}
          {status !== "pending" && <span className={`review-flag ${status}`}>{statusLabel(status, comment, local)}</span>}
          {failed && <span className="review-flag bad">{postFailText(comment)}</span>}
          {waiting && <span className="review-flag">Sent to assistant · waiting for the rewrite</span>}
        </>
      }
    >
      {comment.context?.trim() ? (
        <div className="comment-context-block">
          <span className="comment-context-label">For you, not posted</span>
          <Markdown text={comment.context} className="md review-context" />
        </div>
      ) : status === "pending" ? (
        <p className="comment-context-missing" role="status">No context from the bot</p>
      ) : null}
      {status === "pending" && !waiting ? (
        <DraftEditor
          id={`review-text-${reviewKey(draft, comment.id)}`}
          draft={body}
          label="Will post"
          ariaLabel="Comment to post"
          sendLabel={sending && local?.action === "post" ? "Posting..." : failed ? "Retry post" : "Post to GitHub"}
          declineLabel="Skip"
          sendClassName="btn-github"
          busy={sending}
          error={local?.status === "failed" ? "Could not send, try again" : local?.status === "closed" ? "Not delivered: card closed" : undefined}
          rows={5}
          actionsExtra={local?.status === "queued" ? <span className="review-flag">Queued</span> : undefined}
          onSend={(text) => void onReview(draft, comment, "post", text)}
          onDecline={() => void onReview(draft, comment, "skip")}
        />
      ) : (
        <div className="will-post-block">
          <span className="will-post-label">Will post</span>
          <Markdown text={body} className="md review-body" />
        </div>
      )}
      {status !== "skipped" && !waiting && (
      <NoteBox
        label="Private note to Assistant, not posted (e.g. soften this, also mention X)"
        button="Send to assistant"
        buttonClass="btn ghost small btn-bot"
        icon={<ChatIcon />}
        title={BOT_TIP}
        sentLabel="Sent to assistant"
        onSend={(t) => onReview(draft, comment, "note", t)}
      />
      )}
    </CardShell>
  );
}

// The expanded drafts under one PR row: verdict, notes, each comment, and one notes box for the whole PR.
export function ReviewDrafts({
  draft,
  locals,
  onReview,
}: {
  draft: ReviewDraft;
  locals: ReviewLocals;
  onReview: OnReview;
}) {
  return (
    <div className="review-drafts">
      <div className="review-verdict">
        <Markdown text={draft.verdict} className="md" />
        {draft.notes && (
          <Markdown text={draft.notes} className="md review-notes" />
        )}
      </div>
      {draft.comments.every(hiddenFromEric) && (
        <p className="panel-empty">No new comments drafted for this PR.</p>
      )}
      {draft.comments.filter((c) => !hiddenFromEric(c)).map((c) => (
        <CommentCard
          key={c.id}
          draft={draft}
          comment={c}
          locals={locals}
          onReview={onReview}
        />
      ))}
      <div className="review-pr-note">
        <h4>Notes for the whole PR</h4>
        <NoteBox
          label="Private note to Assistant about this review, not posted"
          button="Send to assistant"
          buttonClass="btn ghost small btn-bot"
          icon={<ChatIcon />}
          title={BOT_TIP}
          sentLabel="Sent to assistant"
          onSend={(t) => onReview(draft, null, "note", t)}
        />
      </div>
    </div>
  );
}
