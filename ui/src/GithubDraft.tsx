import type { Decision } from "./data/types";
import { githubDraftOf } from "./cardLifecycle";
import type { AppChoice } from "./delivery";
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
