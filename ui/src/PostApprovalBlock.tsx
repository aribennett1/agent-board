import type { AlreadyDecided, AnswersComment, Option, OriginalComment, PostCommentDraft } from "./data/types";
import { Link } from "./linkify";
import { inline, Markdown } from "./markdown";
import { CommentEditDiff } from "./CommentEditDiff";

// Strips HTML comment markers and Cursor Bugbot "Fix in Cursor/Web" button boilerplate if raw gh api body was stored.
export function cleanCommentBody(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<div>[\s\S]*?<\/div>/gi, "")
    .replace(/<sup>[\s\S]*?<\/sup>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The quoted text of the comment a reply answers, or what the board could not load (src/original-comment.ts), so it is never silently missing.
function OriginalText({ body, original }: { body?: string; original?: OriginalComment }) {
  const text = body?.trim() ? body : original?.body;
  const missing = original?.state === "loading" ? "Loading the original comment…" : "Couldn't load the original comment.";
  return (
    <>
      {text?.trim() ? (
        <blockquote className="comment-quote">
          <Markdown text={cleanCommentBody(text)} className="md" />
        </blockquote>
      ) : (
        <p className="original-comment-missing" role="status">{missing}</p>
      )}
      {!body?.trim() && original?.note && original.state !== "full" && <p className="original-comment-note hint">{original.note}</p>}
    </>
  );
}

/**
 * The comment one draft replies to (a per-finding reply's in_reply_to, as the board read it), shown above its draft: author, the text with
 * Bugbot's HTML boilerplate cleaned, a GitHub link, and a plain note when only an excerpt or nothing could be loaded. Renders nothing for a
 * draft that answers no comment (`original` undefined).
 *
 * @no-example React component; rendered in ui/test/original-comment.test.tsx
 */
export function OriginalCommentQuote({ original }: { original?: OriginalComment }) {
  if (!original) return null;
  return (
    <section className="post-approval-comment original-comment" aria-label="Comment you are answering">
      <div className="post-approval-head">
        <span className="post-approval-kicker">Comment you're answering</span>
        <Link className="post-approval-link" href={original.url}>
          View on GitHub
        </Link>
      </div>
      {original.author && (
        <p className="post-approval-meta">
          <strong>{original.author}</strong>
        </p>
      )}
      <OriginalText original={original} />
    </section>
  );
}

export function AlreadyDecidedBanner({ decided }: { decided?: AlreadyDecided }) {
  if (!decided?.answer?.trim()) return null;
  return (
    <p className="already-decided-banner" role="status">
      You already decided {decided.answer}
      {decided.source ? <> ({inline(decided.source, "src")})</> : ""}. Answer again only if something changed.
    </p>
  );
}

/**
 * What a GitHub post card shows before Eric answers: the comment it answers (answers_comment, with author and text from `original`, the board's
 * read, when the bot left them out; a note when it could not be loaded), then the exact text that posts (post_text, each post_comments draft
 * with the comment it replies to, or option post_text), or a diff against `currentText` for an edit. Returns null when there is nothing to show.
 *
 * @no-example React component; rendered in ui/test/original-comment.test.tsx and ui/test/board-fixes.test.tsx
 */
export function PostApprovalBlock({
  answersComment,
  original,
  postText,
  currentText,
  postComments,
  options,
  lede,
}: {
  answersComment?: AnswersComment;
  // The comment the card answers as the board read it (author and text the bot left out, or the prc thread with no answers_comment).
  original?: OriginalComment;
  postText?: string | null;
  currentText?: string;
  postComments?: PostCommentDraft[];
  options?: Option[];
  lede?: string;
}) {
  const fromOptions: PostCommentDraft[] =
    (!postComments || postComments.length === 0) && options
      ? options
          .filter((o) => typeof o.post_text === "string" && o.post_text.trim() !== "")
          .map((o) => ({
            label: o.label,
            severity: o.severity,
            path: o.path ?? "",
            line: o.line,
            url: o.url,
            summary: o.summary,
            body: o.post_text!,
          }))
      : [];
  const drafts = postComments && postComments.length > 0 ? postComments : fromOptions;
  const current = (currentText ?? "").trim() || (options ?? []).map((o) => o.current_text).find((t) => t && t.trim())?.trim() || "";
  const after =
    typeof postText === "string" && postText.trim()
      ? postText
      : drafts.find((c) => c.body?.trim())?.body ?? "";
  const showDiff = Boolean(current && after);
  if (!answersComment && !original && postText === undefined && drafts.length === 0 && !showDiff && !lede) return null;
  const prLabel = answersComment
    ? answersComment.repo
      ? `${answersComment.repo}#${answersComment.pr}`
      : `PR #${answersComment.pr}`
    : "";
  const author = answersComment?.author?.trim() || original?.author;
  const commentUrl = answersComment?.url || original?.url;
  const loc = answersComment?.path
    ? answersComment.line
      ? `${answersComment.path}:${answersComment.line}`
      : answersComment.path
    : null;
  return (
    <div className="post-approval-block">
      {(answersComment || original) && (
        <section className="post-approval-comment" aria-label="Comment you are answering">
          <div className="post-approval-head">
            <span className="post-approval-kicker">{showDiff ? "Posted comment" : "Comment you're answering"}</span>
            {answersComment?.severity && (
              <span className={`severity-chip severity-${answersComment.severity.toLowerCase()}`}>
                {answersComment.severity}
              </span>
            )}
            {commentUrl && (
              <Link className="post-approval-link" href={commentUrl}>
                View on GitHub
              </Link>
            )}
          </div>
          {(author || prLabel || loc) && (
            <p className="post-approval-meta">
              {author && <strong>{author}</strong>}
              {author && prLabel ? " on " : ""}
              {prLabel}
              {loc ? (
                <>
                  {" · "}
                  <code>{loc}</code>
                </>
              ) : null}
            </p>
          )}
          {!showDiff && <OriginalText body={answersComment?.body} original={original} />}
        </section>
      )}
      {lede?.trim() && (
        <p className="edit-lede">{lede.trim()}</p>
      )}
      {showDiff && <CommentEditDiff before={current} after={after} />}
      {!showDiff && postText !== undefined && (
        <section className="post-approval-text" aria-label={postText === null ? "What gets posted" : "Will post"}>
          <div className="post-approval-head">
            <span className="post-approval-kicker">
              {postText === null ? "What gets posted" : "Will post"}
            </span>
          </div>
          {postText === null ? (
            <p className="post-text-none">No text gets posted — only a 👍 reaction.</p>
          ) : (
            <div className="post-text-box">
              <Markdown text={postText} className="md" />
            </div>
          )}
        </section>
      )}
      {!showDiff && drafts.length > 0 && (
        <section className="post-approval-text" aria-label="Comments that will be posted">
          <div className="post-approval-head">
            <span className="post-approval-kicker">Exact comments ({drafts.length})</span>
          </div>
          <ol className="post-comments-list">
            {drafts.map((c, idx) => {
              const draftLoc = c.path ? (c.line ? `${c.path}:${c.line}` : c.path) : null;
              return (
                <li key={idx} className="post-comment-draft">
                  <div className="post-approval-head">
                    <strong>{c.label}</strong>
                    {c.severity && (
                      <span className={`severity-chip severity-${c.severity.toLowerCase()}`}>{c.severity}</span>
                    )}
                    {c.url && (
                      <Link className="post-approval-link" href={c.url}>View on GitHub</Link>
                    )}
                  </div>
                  {draftLoc && <p className="post-approval-meta"><code>{draftLoc}</code></p>}
                  {c.summary && <p className="post-comment-summary">{c.summary}</p>}
                  <OriginalCommentQuote original={c.original} />
                  <div className="will-post-block">
                    <span className="will-post-label">Will post</span>
                    <div className="post-text-box">
                      <Markdown text={c.body} className="md" />
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </div>
  );
}
