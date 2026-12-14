import type { Decision, ReplyQuestion } from "./data/types";
import { githubDraftOf } from "./cardLifecycle";
import { isDraftChoice, type AppChoice } from "./delivery";
import { DraftEditor } from "./DraftEditor";
import { Link } from "./linkify";

// A GitHub comment card (a PR comment or a thread reply): the bot's text sits in an editable field and Post puts exactly that text
// on GitHub, through the board (src/github-post.ts), with nobody woken. Don't post only saves his decision.
export function GithubDraftBlock({ decision, onAnswer }: { decision: Decision; onAnswer: (pick: AppChoice) => void }) {
  const draft = githubDraftOf(decision);
  if (draft === null) return null;
  const posted = decision.posted?.via === "board" ? decision.posted : undefined;
  return (
    <DraftEditor
      id={`github-text-${decision.id}`}
      draft={draft}
      label="Will post"
      ariaLabel="Comment to post on GitHub"
      sendLabel="Post"
      declineLabel="Don't post"
      sendClassName="btn-github"
      onSend={(text) => onAnswer({ action: "send", text })}
      onDecline={() => onAnswer({ action: "decline" })}
      error={decision.send_error?.message}
      status={
        (!posted && decision.post_hold && <>{decision.post_hold.message}</>) ||
        posted && (
          <>
            Posted to GitHub
            {" · "}
            <Link href={posted.url}>view</Link>
          </>
        )
      }
    />
  );
}

/** The options still worth a button on a GitHub comment card: the Post / Edit / Don't post options give way to the field. */
export const isPostOption = (o: { id: string; post_text?: string }) => Boolean(o.post_text) || o.id === "edit" || o.id === "skip";

// A thread question with post_text (a bot's ab reply --question) is a GitHub comment card too: the same editable field, Post and Don't post.
// The question is seen as that card (its id names the field), so GithubDraftBlock and githubDraftOf are reused, never copied.
export const threadQuestionDraft = (q: ReplyQuestion): Decision => ({ ...(q as unknown as Decision), title: q.text, question: q.text } as Decision);
export const threadQuestionHasDraft = (q: ReplyQuestion | undefined): boolean => !!q && githubDraftOf(threadQuestionDraft(q)) !== null;

/**
 * His answer on a thread question, as the board reads it (src/card-lifecycle.ts picksPost / threadPostWords): Post carries the text left
 * in the field after a newline, so an edit reaches the poster; Don't post is the decline.
 */
export const threadPostAnswer = (pick: AppChoice): string =>
  isDraftChoice(pick) ? (pick.action === "decline" ? "Don't post" : `Post\n${pick.text}`) : "";

/** The options still worth a button beside the block: not a post option, and none of the made-up "Post ..." / "Don't post" labels. */
export const isThreadPostOption = (o: { id: string; label: string; post_text?: string }): boolean =>
  isPostOption(o) || /^\s*(post\b|don.?t post\b)/i.test(o.label);
