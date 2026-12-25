import { useEffect, useRef, useState, type SyntheticEvent } from "react";

// A card's id with a copy button, in the card's header row (Eric, Dec 25 2026: "maybe we should display that ID on the board so I
// could just, when I want to talk to a bot, I could paste the ID in ... Have a little copy icon next to it"). The id is the card's
// own id as bots use it (decision.id, a note's id), never a board-side key like "topic:decision:...".
//
// Clicking the id or the icon never opens, folds or selects the card or row under it.

/** The id a bot knows a board key by: "decision:<id>" and "topic:decision:<id>" are the decision's id, "ticket:PROJ-1" the ticket. */
export function cardIdOf(key: string): string {
  return key.replace(/^(?:topic|card):/, "").replace(/^(?:decision|ticket):/, "");
}

/** Copies text: the Clipboard API, else an off-screen selection and execCommand("copy"). Resolves true when it copied.
 * The fallback selects a span, not a textarea: ui/src keeps one shared text field (test/one-text-field.test.ts). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Denied or unavailable: fall through to the selection.
  }
  const sel = window.getSelection?.();
  if (!sel || typeof document.execCommand !== "function") return false;
  const span = document.createElement("span");
  span.textContent = text;
  span.style.position = "fixed";
  span.style.top = "-1000px";
  span.style.whiteSpace = "pre";
  span.style.userSelect = "text";
  document.body.appendChild(span);
  const saved = sel.rangeCount ? sel.getRangeAt(0) : null;
  try {
    const range = document.createRange();
    range.selectNodeContents(span);
    sel.removeAllRanges();
    sel.addRange(range);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    sel.removeAllRanges();
    if (saved) sel.addRange(saved);
    span.remove();
  }
}

const stop = (e: SyntheticEvent) => e.stopPropagation();

export const COPIED_MS = 1500;

export function CardIdCopy({ id, className }: { id: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (e: SyntheticEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!(await copyText(id))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <span
      className={["card-id", copied && "is-copied", className].filter(Boolean).join(" ")}
      data-card-id={id}
      onClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onKeyDown={stop}
    >
      <code className="card-id-text" title={id}>{id}</code>
      <button
        type="button"
        className="card-id-copy"
        aria-label={copied ? `Copied ${id}` : `Copy card ID ${id}`}
        title={copied ? "Copied" : "Copy card ID"}
        onClick={(e) => void copy(e)}
      >
        {copied ? (
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 8.5l3.2 3L13 4.5" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
          </svg>
        )}
      </button>
      <span className="card-id-live" aria-live="polite">{copied ? "Copied" : ""}</span>
    </span>
  );
}
