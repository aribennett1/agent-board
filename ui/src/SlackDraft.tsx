import { useRef, useState } from "react";
import type { Decision } from "./data/types";
import type { AppChoice } from "./delivery";
import { GrowingTextarea } from "./GrowingTextarea";
import { Link } from "./linkify";

export function isSlackDraft(d: Pick<Decision, "kind" | "slack">): boolean {
  return d.kind === "slack_draft" || Boolean(d.slack);
}

// A draft card waits on the bot after he leaves a revise note: the board parked it (revise_pending), or this browser just
// sent one for the draft on screen. A re-raised draft (new text) clears both, so it is his turn again.
export function isRevisePending(d: Pick<Decision, "revise_pending" | "answer">): boolean {
  return !d.answer && Boolean(d.revise_pending?.note);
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
  // The draft a note was sent for from this browser; a re-raised draft (different text) is a new turn.
  const [sentFor, setSentFor] = useState<string | null>(null);
  const [seenDraft, setSeenDraft] = useState(draft);
  const noteField = useRef<HTMLTextAreaElement>(null);
  if (draft !== seenDraft) {
    // The bot re-raised with a new draft: show it and drop this browser's waiting state.
    setSeenDraft(draft);
    setText(draft);
    setSentFor(null);
  }
  if (!slack) return null;
  const channel = slack.channel;
  const rows = Math.min(16, Math.max(6, text.split("\n").length + 1));
  const waiting = isRevisePending(decision) || sentFor === draft;
  const sendNote = () => {
    if (!note.trim()) return;
    onAnswer({ action: "revise", text: note });
    setSentFor(draft);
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
        <textarea
          id={`slack-text-${decision.id}`}
          className="slack-text"
          value={text}
          rows={rows}
          onChange={(e) => setText(e.target.value)}
          aria-label="Slack message"
        />
      </div>
      <div className="slack-actions">
        <button type="button" className="btn" disabled={!text.trim()} onClick={() => onAnswer({ action: "send", text })}>
          Send to Slack
        </button>
        <button type="button" className="btn ghost" onClick={() => onAnswer({ action: "decline" })}>
          Don't send
        </button>
      </div>
      {waiting && (
        <p className="slack-revise-waiting" role="status">
          Waiting for {bot} to redraft this message. Nothing was posted to Slack.
        </p>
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
