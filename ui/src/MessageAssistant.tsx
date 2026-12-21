import { useOffline } from "./offline";
import { latestFor, OUTBOX_LABEL, type OutboxItem } from "./outbox";
import { useOutboxItems } from "./useOutboxItems";
import { useId, useRef } from "react";
import { GrowingTextarea } from "./GrowingTextarea";
import { PopOutBox } from "./popout";
import { ASSISTANT_NAME } from "./config";
import type { MessageRecord } from "./delivery";
import type { BoardItem } from "./messages";

// An open composer. message_id is set once Send was pressed; the composer then locks until it closes on a 2xx.
export type Draft = { text: string; message_id?: string };

type Props = {
  item: BoardItem;
  draft: Draft | undefined;
  // The newest message sent about this item, if any.
  latest: MessageRecord | undefined;
  webhookConfigured: boolean;
  onOpen: (item: BoardItem) => void;
  onText: (item: BoardItem, text: string) => void;
  onClose: (item: BoardItem) => void;
  onSend: (item: BoardItem, text: string) => void;
  // The bot the note goes to (the row's owner); the global assistant when the row has none.
  bot?: string;
};

function localTime(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

export function messageStatusText(
  rec: MessageRecord,
  webhookConfigured: boolean,
  offline = false,
  outbox?: Pick<OutboxItem, "state">,
  bot: string = ASSISTANT_NAME,
): string {
  if (outbox?.state === "closed") return OUTBOX_LABEL.closed;
  if (rec.status === "delivered")
    return `Sent to ${bot} · ${localTime(rec.last_at ?? rec.payload.sent_at)}`;
  if (rec.status === "failed") return "Not delivered, will retry";
  if (offline && webhookConfigured) return OUTBOX_LABEL.queued;
  return rec.attempts === 0 && webhookConfigured
    ? "Sending..."
    : "Not sent yet, retrying";
}

// "Message <assistant>" button, the latest note's delivery state, and an inline composer. Rendered as siblings so the
// glance row can put the button beside the item and the rest underneath. Never changes the item itself.
export function MessageAssistant({
  item,
  draft,
  latest,
  webhookConfigured,
  onOpen,
  onText,
  onClose,
  onSend,
  bot = ASSISTANT_NAME,
}: Props) {
  const fieldId = useId();
  const offline = useOffline().offline;
  const outboxItems = useOutboxItems();
  const text = draft?.text ?? "";
  const locked = Boolean(draft?.message_id);
  const canSend = !locked && text.trim() !== "";
  const send = () => {
    if (canSend) onSend(item, text);
  };
  const field = useRef<HTMLTextAreaElement>(null);

  return (
    <>
      <button
        type="button"
        className="msg-btn"
        aria-expanded={Boolean(draft)}
        aria-label={`Message ${bot} about ${item.item_title}`}
        onClick={() => {
          onOpen(item);
          document.getElementById(fieldId)?.focus();
        }}
      >
        Message {bot}
      </button>
      {latest && (
        <p className={`msg-status ${latest.status}`} aria-live="polite">
          {messageStatusText(latest, webhookConfigured, offline, latestFor(outboxItems, latest.payload.message_id, ["message"]), bot)}
        </p>
      )}
      {draft && (
        <PopOutBox>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <GrowingTextarea
            ref={field}
            id={fieldId}
            className="composer-input"
            value={text}
            readOnly={locked}
            autoFocus
            rows={3}
            aria-label={`Message to ${bot} about ${item.item_title}`}
            aria-describedby={`${fieldId}-hint`}
            placeholder={`What should ${bot} know or do about this?`}
            onChange={(v) => onText(item, v)}
            onSubmit={() => field.current?.form?.requestSubmit()}
            micDisabled={locked}
          />
          <div className="composer-actions">
            <button type="submit" className="btn" disabled={!canSend}>
              Send to assistant
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => onClose(item)}
            >
              {locked ? "Close" : "Cancel"}
            </button>
            <span className="hint" id={`${fieldId}-hint`}>
              Enter for a new line, Cmd+Enter or Ctrl+Enter to send
            </span>
          </div>
        </form>
        </PopOutBox>
      )}
    </>
  );
}
