import { useEffect, useState } from "react";
import type { PageNote } from "./data/types";
import { activeNotes } from "./pageNote";
import { CardShell } from "./CardShell";
import { DraftEditor } from "./DraftEditor";
import { ErrorBoundary } from "./ErrorBoundary";
import { Markdown, RichText } from "./markdown";
import { noticeTime } from "./Notifications";
import { botPillClass, isBoardBot } from "./raisedBy";

// The Notes tab (nav, under Planner): general notes the bots post with `ab note` (src/page-notes.ts), one card each with its
// markdown body. A note is not a card to answer: it is never "your turn", never on the favicon, and nobody is woken. The nav shows
// a plain count of live notes (activeNotes, the same list this tab shows).
// Eric can edit a note's body (Save), dismiss it, and restore a dismissed one. His edit stays when the bot posts the note again:
// the bot's newer version is offered under it ("Use <bot>'s version") instead of replacing his text.

export const NOTES_PATH = "/__ab/notes";

type Action = "edit" | "reset" | "dismiss" | "restore";

async function send(action: Action, body: Record<string, string>): Promise<boolean> {
  try {
    const res = await fetch(`${NOTES_PATH}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.ok;
  } catch {
    return false;
  }
}

const pill = (bot: string) => (isBoardBot(bot) ? <span className={botPillClass(bot)}>{bot}</span> : <span className="bot-pill bot-pill-grok">{bot}</span>);

function Note({ note, now, onChange }: { note: PageNote; now: Date; onChange: (id: string, patch: Partial<PageNote>) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismissed = note.cleared_at !== null;
  const newer = note.edited_at !== null && note.bot_body !== note.body;

  // One request, then the screen follows at once (the board's next refresh sends the same state).
  const run = async (action: Action, body: Record<string, string>, patch: Partial<PageNote>, fail: string) => {
    setBusy(true);
    setError(null);
    const ok = await send(action, { id: note.id, ...body });
    setBusy(false);
    if (!ok) return setError(fail);
    onChange(note.id, patch);
    setEditing(false);
  };
  const at = new Date().toISOString();

  // Edit and Dismiss sit in the header row, so a long note never needs a scroll to reach them.
  const actions = editing ? null : (
    <span className="note-actions">
      {dismissed ? (
        <button type="button" className="btn small" disabled={busy} onClick={() => void run("restore", {}, { cleared_at: null }, "Could not restore the note.")}>
          Restore
        </button>
      ) : (
        <>
          <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(true)}>
            Edit
          </button>
          <button type="button" className="btn small ghost" disabled={busy} onClick={() => void run("dismiss", {}, { cleared_at: at }, "Could not dismiss the note.")}>
            Dismiss
          </button>
        </>
      )}
    </span>
  );

  return (
    <CardShell
      id={`note:${note.id}`}
      cardId={note.id}
      label={`note ${note.title}`}
      className={`card note-card${dismissed ? " dismissed" : ""}`}
      data-note-id={note.id}
      title={
        <span className="note-heading">
          {pill(note.bot)} <RichText text={note.title} k={`nn-${note.id}`} className="md md-frag" />
        </span>
      }
      titleText={note.title}
      header={
        <>
          <time className="note-time" dateTime={note.posted_at}>{noticeTime(note.posted_at, now)}</time>
          {note.edited_at && <span className="review-flag">Edited by you</span>}
          {dismissed && <span className="review-flag">Dismissed</span>}
          {actions}
        </>
      }
    >
      {editing ? (
        <DraftEditor
          id={`note-edit-${note.id}`}
          draft={note.body}
          label="Note text (markdown)"
          ariaLabel={`Edit note ${note.title}`}
          sendLabel="Save"
          declineLabel="Cancel"
          rows={14}
          busy={busy}
          error={error}
          onSend={(text) => void run("edit", { body: text }, { body: text, edited_at: text.trim() === note.bot_body ? null : at }, "Could not save. Your text is still here; try again.")}
          onDecline={() => {
            setEditing(false);
            setError(null);
          }}
        />
      ) : (
        <>
          <Markdown text={note.body} className="md note-body" />
          {newer && (
            <details className="note-newer">
              <summary>
                {note.bot} posted a newer version{note.posted_at ? ` (${noticeTime(note.posted_at, now)})` : ""}. Your edit is kept.
              </summary>
              <Markdown text={note.bot_body} className="md note-body" />
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void run("reset", {}, { body: note.bot_body, edited_at: null }, `Could not switch to ${note.bot}'s version.`)}>
                Use {note.bot}'s version
              </button>
            </details>
          )}
          {error && (
            <p className="draft-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </CardShell>
  );
}

export function NotesTab({ notes, now = new Date() }: { notes: PageNote[]; now?: Date }) {
  // What he just did here, shown before the board's next refresh; dropped when the board's notes arrive.
  const [local, setLocal] = useState<Record<string, Partial<PageNote>>>({});
  useEffect(() => setLocal({}), [notes]);
  const change = (id: string, patch: Partial<PageNote>) => setLocal((l) => ({ ...l, [id]: { ...l[id], ...patch } }));
  const all = notes.map((n) => ({ ...n, ...local[n.id] }));
  const live = activeNotes(all);
  const gone = all.filter((n) => n.cleared_at !== null);
  const card = (n: PageNote) => (
    <ErrorBoundary key={n.id} name={`note:${n.id}`}>
      <Note note={n} now={now} onChange={change} />
    </ErrorBoundary>
  );
  return (
    <div className="view notes-tab">
      <header className="view-head">
        <h1>Notes</h1>
        <p>General notes from the bots, like the pods prep. Nothing here needs an answer. You can edit a note or dismiss it.</p>
      </header>
      {live.length === 0 ? <p className="panel-empty">No notes.</p> : live.map(card)}
      {gone.length > 0 && (
        <details className="note-dismissed">
          <summary>Dismissed ({gone.length})</summary>
          {gone.map(card)}
        </details>
      )}
    </div>
  );
}
