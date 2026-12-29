import { useEffect, useMemo, useState } from "react";
import type { PageNote } from "./data/types";
import { activeNotes } from "./pageNote";
import { itemState, noteItemId, replaceNoteItem, splitNoteBody, type NoteItem, type NoteItemState, type NoteItemsState, type NotePart } from "./noteItems";
import { CardIdCopy } from "./CardIdCopy";
import { CardShell } from "./CardShell";
import { CollapseChevron } from "./collapse";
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
// A body with a top-level list reads as sub-cards, one per bullet (noteItems.ts): each collapses and can be flagged important.
// That state is saved on the server (POST /__ab/notes/item, ui_page_note_items) and comes back as the board's note_items.
// Each sub-card shows its own copyable id ("<note id> <item key>") and its own Edit, which edits just that bullet's markdown and
// saves the whole body through the same note edit (Eric, Dec 29 2026). Such a note has no whole-note Edit; a note without a
// top-level list keeps it.

export const NOTES_PATH = "/__ab/notes";

type Action = "edit" | "reset" | "dismiss" | "restore" | "item";
type ItemPatch = Partial<NoteItemState>;

async function send(action: Action, body: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(`${NOTES_PATH}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.ok;
  } catch {
    return false;
  }
}

const pill = (bot: string) => (isBoardBot(bot) ? <span className={botPillClass(bot)}>{bot}</span> : <span className="bot-pill bot-pill-grok">{bot}</span>);

const plain = (md: string) => md.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "").trim();

// What a sub-card's editor needs from its note: which bullet is open, and how to save or close it.
type ItemEdit = { open: string | null; busy: boolean; error: string | null; canEdit: boolean; onOpen: (key: string) => void; onSave: (item: NoteItem, text: string) => void; onClose: () => void };

// One bullet of a note as a sub-card: the header row (chevron, title, id, Edit, flag) folds the body; the id, Edit and flag never do.
// Edit swaps the body for an editor on just this bullet's markdown.
function NoteItemCard({ noteId, item, state, onSet, edit }: { noteId: string; item: NoteItem; state: NoteItemState; onSet: (keys: string[], patch: ItemPatch) => void; edit: ItemEdit }) {
  const { flagged, collapsed } = state;
  const toggle = () => onSet([item.key], { collapsed: !collapsed });
  const editing = edit.open === item.key;
  return (
    <section className={`note-item${flagged ? " flagged" : ""}${collapsed ? " collapsed" : ""}`} data-item-key={item.key}>
      <div
        className="note-item-head"
        onClick={(e) => {
          // The chevron, Edit and the flag handle their own clicks (the id stops its own); a link in the title opens the link.
          if (!(e.target as Element).closest("button, a")) toggle();
        }}
      >
        <CollapseChevron collapsed={collapsed} onToggle={toggle} label={plain(item.header)} />
        <span className="note-item-title">
          <RichText text={item.header} k={`ni-${noteId}-${item.key}`} className="md md-frag" />
        </span>
        <CardIdCopy id={noteItemId(noteId, item.key)} />
        {edit.canEdit && !editing && (
          <button type="button" className="btn small" disabled={edit.busy} aria-label={`Edit ${plain(item.header)}`} onClick={() => edit.onOpen(item.key)}>
            Edit
          </button>
        )}
        <button
          type="button"
          className={`note-flag${flagged ? " on" : ""}`}
          aria-pressed={flagged}
          aria-label={flagged ? "Unmark important" : "Mark important"}
          title={flagged ? "Important (click to unmark)" : "Mark important"}
          onClick={(e) => {
            e.stopPropagation();
            onSet([item.key], { flagged: !flagged });
          }}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill={flagged ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
            <path d="M3.5 14.5V2M3.5 2.5h8.5l-2 3 2 3H3.5" />
          </svg>
        </button>
      </div>
      {editing ? (
        <div className="note-item-edit">
          <DraftEditor
            id={`note-item-edit-${noteId}-${item.key}`}
            draft={item.source}
            label="Bullet text (markdown)"
            ariaLabel={`Edit bullet ${plain(item.header)}`}
            sendLabel="Save"
            declineLabel="Cancel"
            rows={Math.min(14, Math.max(4, item.source.split("\n").length + 1))}
            busy={edit.busy}
            error={edit.error}
            onSend={(text) => edit.onSave(item, text)}
            onDecline={edit.onClose}
          />
        </div>
      ) : (
        !collapsed && item.body && <Markdown text={item.body} className="md note-body note-item-body" />
      )}
    </section>
  );
}

// A note's body: as today when it has no top-level list; otherwise text runs as markdown and each bullet as a sub-card,
// with quiet Expand all / Collapse all at the top.
function NoteBody({ note, parts, items, onSet, edit }: { note: PageNote; parts: NotePart[]; items: NoteItemsState | undefined; onSet: (keys: string[], patch: ItemPatch) => void; edit: ItemEdit }) {
  const keys = parts.flatMap((p) => (p.kind === "item" ? [p.item.key] : []));
  if (keys.length === 0) return <Markdown text={note.body} className="md note-body" />;
  const states = keys.map((k) => itemState(items, note.id, k));
  return (
    <div className="note-items">
      <div className="note-items-tools">
        <button type="button" className="btn small ghost" disabled={!states.some((s) => s.collapsed)} onClick={() => onSet(keys, { collapsed: false })}>
          Expand all
        </button>
        <button type="button" className="btn small ghost" disabled={states.every((s) => s.collapsed)} onClick={() => onSet(keys, { collapsed: true })}>
          Collapse all
        </button>
      </div>
      {parts.map((p, i) =>
        p.kind === "text" ? (
          <Markdown key={`t${i}`} text={p.text} className="md note-body" />
        ) : (
          <NoteItemCard key={p.item.key} noteId={note.id} item={p.item} state={itemState(items, note.id, p.item.key)} onSet={onSet} edit={edit} />
        ),
      )}
    </div>
  );
}

function Note({
  note,
  now,
  items,
  onChange,
  onItems,
}: {
  note: PageNote;
  now: Date;
  items: NoteItemsState | undefined;
  onChange: (id: string, patch: Partial<PageNote>) => void;
  onItems: (id: string, keys: string[], patch: ItemPatch) => void;
}) {
  const [editing, setEditing] = useState(false);
  // The bullet whose editor is open (its item key), if any.
  const [editingItem, setEditingItem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismissed = note.cleared_at !== null;
  const newer = note.edited_at !== null && note.bot_body !== note.body;
  const parts = useMemo(() => splitNoteBody(note.body), [note.body]);
  // A note with bullets is edited one bullet at a time; the whole-note Edit is only for a note without any.
  const hasItems = parts.some((p) => p.kind === "item");

  // One request, then the screen follows at once (the board's next refresh sends the same state). True when it saved.
  const run = async (action: Action, body: Record<string, string>, patch: Partial<PageNote>, fail: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    const ok = await send(action, { id: note.id, ...body });
    setBusy(false);
    if (!ok) {
      setError(fail);
      return false;
    }
    onChange(note.id, patch);
    setEditing(false);
    setEditingItem(null);
    return true;
  };
  const at = new Date().toISOString();
  const saveBody = (text: string) => run("edit", { body: text }, { body: text, edited_at: text.trim() === note.bot_body ? null : at }, "Could not save. Your text is still here; try again.");

  // One bullet's Save: the note body as shown with only that bullet's text swapped, through the same note edit. A blank bullet is
  // refused here (Cancel keeps it); a first line that lost its "- " gets the bullet's marker back (replaceNoteItem). When the edit
  // moved the bullet to a new key (its Links-line ticket changed), its flag and collapse state follow it.
  const saveItem = async (item: NoteItem, text: string) => {
    const next = replaceNoteItem(note.body, item.key, text);
    if (!next) return setError("A bullet can't be blank. Cancel keeps it as it was.");
    if (next.body === note.body) {
      setEditingItem(null);
      setError(null);
      return;
    }
    const was = itemState(items, note.id, item.key);
    if (!(await saveBody(next.body)) || next.key === item.key || (!was.flagged && !was.collapsed)) return;
    onItems(note.id, [next.key], was);
    if (!(await send("item", { id: note.id, key: next.key, ...was }))) setError("Saved, but could not keep that bullet's flag or collapse.");
  };
  const itemEdit: ItemEdit = {
    open: editingItem,
    busy,
    error,
    canEdit: !dismissed && !editing,
    onOpen: (key) => {
      setEditingItem(key);
      setError(null);
    },
    onSave: (item, text) => void saveItem(item, text),
    onClose: () => {
      setEditingItem(null);
      setError(null);
    },
  };

  // A sub-card's flag or collapse: on screen at once, then saved; put back if the save fails. Never a turn, never wakes anyone.
  const setItems = async (keys: string[], patch: ItemPatch) => {
    const before = keys.map((k) => [k, itemState(items, note.id, k)] as const);
    onItems(note.id, keys, patch);
    setError(null);
    if (await send("item", { id: note.id, ...(keys.length === 1 ? { key: keys[0] } : { keys }), ...patch })) return;
    for (const [k, s] of before) onItems(note.id, [k], s);
    setError("Could not save that change. Try again.");
  };

  // Edit and Dismiss sit in the header row, so a long note never needs a scroll to reach them. A note with bullets has no
  // whole-note Edit: each bullet has its own.
  const actions = editing ? null : (
    <span className="note-actions">
      {dismissed ? (
        <button type="button" className="btn small" disabled={busy} onClick={() => void run("restore", {}, { cleared_at: null }, "Could not restore the note.")}>
          Restore
        </button>
      ) : (
        <>
          {!hasItems && (
            <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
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
          onSend={(text) => void saveBody(text)}
          onDecline={() => {
            setEditing(false);
            setError(null);
          }}
        />
      ) : (
        <>
          <NoteBody note={note} parts={parts} items={items} onSet={(keys, patch) => void setItems(keys, patch)} edit={itemEdit} />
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
          {error && !editingItem && (
            <p className="draft-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </CardShell>
  );
}

/**
 * The Notes tab: every live note as a card (newest first) and the dismissed ones under "Dismissed (n)". A note whose body has
 * a top-level list shows one collapsible, flaggable sub-card per bullet; `items` is the board's note_items (note id -> item
 * key -> {flagged, collapsed}), shown with his sub-card clicks laid over it until note_items agree with them. `now` dates the posts.
 * Returns the tab's view element.
 *
 * @no-example a React component with extensionless UI imports that do not load under plain node --test; covered by ui/test/notes-tab.test.tsx
 */
export function NotesTab({ notes, items, now = new Date() }: { notes: PageNote[]; items?: NoteItemsState; now?: Date }) {
  // What he just did to a note here, shown before the board's next refresh; dropped when the board's notes arrive.
  const [local, setLocal] = useState<Record<string, Partial<PageNote>>>({});
  useEffect(() => setLocal({}), [notes]);
  const change = (id: string, patch: Partial<PageNote>) => setLocal((l) => ({ ...l, [id]: { ...l[id], ...patch } }));
  // A sub-card click stays until the board's note_items agree with it, not just until any refresh: the poller can swap in a
  // board it loaded before the click was saved (it waits out scrolling first), which would pop a collapsed sub-card back open.
  const [localItems, setLocalItems] = useState<NoteItemsState>({});
  useEffect(
    () =>
      setLocalItems((l) => {
        const out: NoteItemsState = {};
        for (const [id, m] of Object.entries(l)) {
          const left = Object.entries(m).filter(([k, s]) => {
            const saved = itemState(items, id, k);
            return saved.flagged !== s.flagged || saved.collapsed !== s.collapsed;
          });
          if (left.length) out[id] = Object.fromEntries(left);
        }
        return out;
      }),
    [items],
  );
  const changeItems = (id: string, keys: string[], patch: ItemPatch) =>
    setLocalItems((l) => {
      const note = { ...l[id] };
      for (const k of keys) note[k] = { ...itemState(items, id, k), ...l[id]?.[k], ...patch };
      return { ...l, [id]: note };
    });
  const shownItems = useMemo(() => {
    const out: NoteItemsState = { ...items };
    for (const [id, m] of Object.entries(localItems)) out[id] = { ...out[id], ...m };
    return out;
  }, [items, localItems]);
  const all = notes.map((n) => ({ ...n, ...local[n.id] }));
  const live = activeNotes(all);
  const gone = all.filter((n) => n.cleared_at !== null);
  const card = (n: PageNote) => (
    <ErrorBoundary key={n.id} name={`note:${n.id}`}>
      <Note note={n} now={now} items={shownItems} onChange={change} onItems={changeItems} />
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
