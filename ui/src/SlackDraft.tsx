import { useRef, useState } from "react";
import type { Decision } from "./data/types";
import type { AppChoice } from "./delivery";
import { GrowingTextarea } from "./GrowingTextarea";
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
  const draft = slack?.text ?? "";
  const [text, setText] = useState(draft);
  const [note, setNote] = useState("");
  const [seenDraft, setSeenDraft] = useState(draft);
  const noteField = useRef<HTMLTextAreaElement>(null);
  if (draft !== seenDraft) {
    // The bot re-raised with a new draft: show it.
    setSeenDraft(draft);
    setText(draft);
  }
  if (!slack) return null;
  const channel = slack.channel;
  const sent = decision.slack_posted?.via === "board" ? decision.slack_posted : undefined;
  // His note clears the card like any answer (src/card-lifecycle.ts); the bot's re-raise brings it back fresh.
  const sendNote = () => {
    if (!note.trim()) return;
    onAnswer({ action: "revise", text: note });
    setNote("");
  };
  return (
    <div className="slack-draft">
      <div className="slack-preview">
        <div className="slack-preview-head">
          <span className="slack-kicker">Slack</span>
          <span className="slack-channel">{channel}</span>
          {slack.permalink && (
            <Link className="slack-thread-link" href={slack.permalink}>
              Open thread
            </Link>
          )}
        </div>
        <label className="slack-text-label" htmlFor={`slack-text-${decision.id}`}>
          Message
        </label>
        <GrowingTextarea
          id={`slack-text-${decision.id}`}
          className="slack-text"
          value={text}
          rows={6}
          onChange={setText}
          aria-label="Slack message"
        />
      </div>
      {sent ? (
        <p className="slack-sent">
          Sent to Slack
          {sent.permalink && (
            <>
              {" · "}
              <Link href={sent.permalink}>Open message</Link>
            </>
          )}
        </p>
      ) : (
        <>
          {decision.slack_error && (
            <p className="slack-error" role="alert">
              {decision.slack_error.message}
            </p>
          )}
          <div className="slack-actions">
            <button type="button" className="btn" disabled={!text.trim()} onClick={() => onAnswer({ action: "send", text })}>
              Send to Slack
            </button>
            <button type="button" className="btn ghost" onClick={() => onAnswer({ action: "decline" })}>
              Don't send
            </button>
          </div>
        </>
      )}
      {/* Tell the bot what to change: delivered as a revise request, never posted to Slack. */}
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
        <button type="submit" className="btn" disabled={!note.trim()}>
          {`Send to ${bot}`}
        </button>
      </form>
    </div>
  );
}
