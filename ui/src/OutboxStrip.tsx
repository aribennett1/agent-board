import { outboxLabel, outboxNote, unsettled, type OutboxItem } from "./outbox";

// What the owner sent that the board has not taken yet, or refused. An answered card leaves the queue the moment he
// clicks, so this is where it stays visible: Queued while the server is unreachable, Not delivered if it was refused.
// Once Sent an item leaves this strip and behaves as before.

const KIND_TEXT: Record<OutboxItem["kind"], string> = { answer: "Answer", message: "Note", review: "Review", revise: "Revise note", dismiss: "Dismiss notification" };

export function OutboxChip({ item }: { item: Pick<OutboxItem, "state" | "attempts"> }) {
  return (
    <span className={`outbox-chip ${item.state}`} role="status">
      {outboxLabel(item)}
    </span>
  );
}

export function OutboxStrip({ items, onDismiss }: { items: readonly OutboxItem[]; onDismiss: (id: string) => void }) {
  const open = unsettled(items);
  if (open.length === 0) return null;
  return (
    <section className="outbox-strip" aria-label="Not sent yet">
      <ul>
        {open.map((i) => (
          <li key={i.id} data-state={i.state}>
            <span className="outbox-kind">{KIND_TEXT[i.kind]}</span>
            <span className="outbox-label">{i.label.length > 70 ? `${i.label.slice(0, 70)}…` : i.label}</span>
            <OutboxChip item={i} />
            {outboxNote(i) && <span className="outbox-note">{outboxNote(i)}</span>}
            {i.state !== "queued" && (
              <button type="button" className="btn small" onClick={() => onDismiss(i.id)}>
                Dismiss
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
