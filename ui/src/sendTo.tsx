import type { ReactNode } from "react";
import type { BoardBot } from "./raisedBy";

// The bots a card can be sent to. Grok Bot is only offered when it is the card's default (no known author).
export const PICKABLE: BoardBot[] = ["Planner", "QA", "Engineer", "dr eggbot"];
export const DEFAULT_BOT: BoardBot = "Grok Bot";

// Split send button: the send button beside it reads "Send to <bot>" for the default; this picker sends to another bot.
export function RecipientPicker({ value, onChange, label = "Send to a different bot" }: { value: BoardBot; onChange: (b: BoardBot) => void; label?: string }) {
  const options = PICKABLE.includes(value) ? PICKABLE : [...PICKABLE, value];
  return (
    <select className="recipient-picker" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as BoardBot)}>
      {options.map((b) => (
        <option key={b} value={b}>
          {b}
        </option>
      ))}
    </select>
  );
}

// The button and its picker side by side (a nudge, a send): one control, the picker choosing whom the button acts on.
export function SplitButton({ children, bot, onBot, onClick, disabled, title, ghost, pickerLabel }: { children: ReactNode; bot: BoardBot; onBot: (b: BoardBot) => void; onClick: () => void; disabled?: boolean; title?: string; ghost?: boolean; pickerLabel?: string }) {
  return (
    <span className="split-button">
      <button type="button" className={ghost ? "btn ghost" : "btn"} disabled={disabled} title={title} onClick={onClick}>
        {children}
      </button>
      <RecipientPicker value={bot} onChange={onBot} label={pickerLabel} />
    </span>
  );
}
