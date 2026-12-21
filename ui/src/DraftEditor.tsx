import { useState, type ReactNode } from "react";
import { GrowingTextarea } from "./GrowingTextarea";
import { PopOutBox } from "./popout";

// The board's one editable draft: the bot's text in a growing field (with the mic), one primary send button that always sends
// what is in the field, and a decline button. Slack drafts, GitHub comment cards and review comments all render through it.
// A field still holding the bot's text (or already sent) does not hold a live refresh (userBusy); one he edited does.
// Enter is a newline; Cmd/Ctrl+Enter sends. When the bot's draft changes (a re-raise) the field resets to the new draft.

export function DraftEditor({
  id,
  draft,
  label,
  ariaLabel,
  sendLabel,
  declineLabel,
  onSend,
  onDecline,
  busy = false,
  status,
  error,
  rows = 6,
  sendClassName,
  actionsExtra,
  head,
}: {
  id: string;
  draft: string;
  // The small heading over the field, and the field's accessible name.
  label: string;
  ariaLabel: string;
  sendLabel: string;
  declineLabel: string;
  onSend: (text: string) => void;
  onDecline: () => void;
  // An answer is in flight: both buttons and the field are locked.
  busy?: boolean;
  // Shown instead of the buttons once the text is out (e.g. "Posted to GitHub · view").
  status?: ReactNode;
  // A failure line above the buttons.
  error?: ReactNode;
  rows?: number;
  sendClassName?: string;
  actionsExtra?: ReactNode;
  // Shown above the field, inside its box (the Slack channel line).
  head?: ReactNode;
}) {
  const [text, setText] = useState(draft);
  const [seenDraft, setSeenDraft] = useState(draft);
  if (draft !== seenDraft) {
    // The bot re-raised with a new draft: show it.
    setSeenDraft(draft);
    setText(draft);
  }
  const canSend = !busy && Boolean(text.trim());
  const send = () => {
    if (canSend) onSend(text);
  };
  return (
    <PopOutBox>
    <div className="draft-editor">
      <div className="draft-box">
        {head}
        <label className="draft-text-label" htmlFor={id}>
          {label}
        </label>
        <GrowingTextarea
          id={id}
          className="draft-text"
          value={text}
          rows={rows}
          onChange={setText}
          onSubmit={status ? undefined : send}
          readOnly={busy}
          aria-label={ariaLabel}
          {...(status || text === draft ? { "data-draft-pristine": "" } : {})}
        />
      </div>
      {status ? (
        <p className="draft-status">{status}</p>
      ) : (
        <>
          {error && (
            <p className="draft-error" role="alert">
              {error}
            </p>
          )}
          <div className="draft-actions">
            <button type="button" className={["btn", sendClassName].filter(Boolean).join(" ")} disabled={!canSend} onClick={send}>
              {sendLabel}
            </button>
            <button type="button" className="btn ghost" disabled={busy} onClick={onDecline}>
              {declineLabel}
            </button>
            {actionsExtra}
          </div>
        </>
      )}
    </div>
    </PopOutBox>
  );
}
