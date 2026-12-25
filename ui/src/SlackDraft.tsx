import { useRef, useState } from "react";
import type { Decision } from "./data/types";
import type { AppChoice } from "./delivery";
import { DraftEditor } from "./DraftEditor";
import { GrowingTextarea } from "./GrowingTextarea";
import { PopOutBox } from "./popout";
import { Link } from "./linkify";

export function isSlackDraft(d: Pick<Decision, "kind" | "slack">): boolean {
  return d.kind === "slack_draft" || Boolean(d.slack);
}

export function SlackDraftBlock({
  decision,
  onAnswer,
  bot,
}: {
  decision: Decision;
  onAnswer: (pick: AppChoice) => void;
  // The bot the card's answers go to (the card's author unless another was picked); named in the note box.
  bot: string;
}) {
  const slack = decision.slack;
  const [note, setNote] = useState("");
  const noteField = useRef<HTMLTextAreaElement>(null);
  if (!slack) return null;
  const sent = decision.slack_posted?.via === "board" ? decision.slack_posted : undefined;
  // His note clears the card like any answer (src/card-lifecycle.ts); the bot's re-raise brings it back fresh.
  const sendNote = () => {
    if (!note.trim()) return;
    onAnswer({ action: "revise", text: note });
    setNote("");
  };
  return (
    <div className="slack-draft">
      <DraftEditor
        id={`slack-text-${decision.id}`}
        draft={slack.text}
        label="Message"
        ariaLabel="Slack message"
        sendLabel="Send to Slack"
        declineLabel="Don't send"
        onSend={(text) => onAnswer({ action: "send", text })}
        onDecline={() => onAnswer({ action: "decline" })}
        error={decision.slack_error?.message}
        head={
          <div className="slack-preview-head">
            <span className="slack-kicker">Slack</span>
            <span className="slack-channel">{slack.channel}</span>
            {slack.permalink && (
              <Link className="slack-thread-link" href={slack.permalink}>
                Open thread
              </Link>
            )}
          </div>
        }
        status={
          sent && (
            <>
              Sent to Slack
              {sent.permalink && (
                <>
                  {" · "}
                  <Link href={sent.permalink}>Open message</Link>
                </>
              )}
            </>
          )
        }
      />
      {/* Tell the bot what to change: delivered as a revise request, never posted to Slack. */}
      <PopOutBox>
      <form
        className="custom slack-revise"
        onSubmit={(e) => {
          e.preventDefault();
          sendNote();
        }}
      >
        <GrowingTextarea
          ref={noteField}
          wrapClassName="inline"
          className="custom-input"
          value={note}
          onChange={setNote}
          onSubmit={() => noteField.current?.form?.requestSubmit()}
          aria-label={`Tell ${bot} what to change`}
          placeholder={`Tell ${bot} what to change`}
        />
        <div className="popout-actions">
          <button type="submit" className="btn" disabled={!note.trim()}>
            {`Send to ${bot}`}
          </button>
        </div>
      </form>
      </PopOutBox>
    </div>
  );
}
