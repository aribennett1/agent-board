import { createContext, useContext, useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { onPopOutChange, poppedSlot } from "./popout";
import { CollapseChevron, useCollapsed } from "./collapse";
import { CardIdCopy } from "./CardIdCopy";

// The one card shell every board card renders through: an <article> with a header row (the chevron first, then the
// card's title and its other header content: group/label, chips), an optional banner under that row, and a body that
// is only rendered while expanded. Collapsed state is kept per card in localStorage (collapse.tsx), so it survives a
// refresh.
//
// One chevron and one title per visible card: a shell rendered inside another shell (a decision inside a Home topic
// card) is nested. It has no chevron, is never collapsed (the outer chevron folds the whole thing), and does not repeat
// a title the outer card already shows.
type Props = Omit<HTMLAttributes<HTMLElement>, "id" | "title" | "children"> & {
  /** Names the card; the collapse state is stored under `card:<id>`. */
  id: string;
  /** The card's own id as bots use it (decision.id, a note's id), shown in the header with a copy button. A nested shell
   * whose id an enclosing card already shows drops it. A bare shell does not draw it: the caller puts it in its row. */
  cardId?: string;
  /** Overrides the stored key (review comments keep their existing `review:...` entries). */
  collapseKey?: string;
  /** The card's title (with its bot pill), first after the chevron. A nested shell drops it when it repeats the outer title. */
  title?: ReactNode;
  /** Plain text of the title, compared with the outer card's to decide whether a nested shell repeats it. */
  titleText?: string;
  /** Shown instead of `title` only while collapsed, e.g. an untitled card's question cut short. */
  collapsedTitle?: ReactNode;
  /** The rest of the header row after the title (group/label, chips). Stays visible when collapsed, nested or not. */
  header?: ReactNode;
  /** Extra class for the header row, e.g. a card kind's existing head styles. */
  headerClassName?: string;
  /** Rendered right under the header row, collapsed or expanded (e.g. a "Superseded" status line). */
  banner?: ReactNode;
  /** What the chevron's aria-label names: "Collapse <label>" / "Expand <label>". */
  label: string;
  defaultCollapsed?: boolean;
  /** Only the body, as nested content: the caller draws the box and header (a row in a list that expands in place). */
  bare?: boolean;
  /** Called with what is rendered, so a card can point attributes (e.g. aria-labelledby) only at elements on the page. */
  articleProps?: (state: { collapsed: boolean; titleShown: boolean }) => HTMLAttributes<HTMLElement>;
  children?: ReactNode;
};

// The title text of the enclosing shell and the card ids it (and its own enclosing shells) show, or null at the top level.
const OuterCard = createContext<{ titleText: string; cardIds?: string[] } | null>(null);

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** A nested title repeats the outer one when its normalized text is (part of) the outer title, e.g. "Dr. Assistant: X". */
function repeats(inner: string | undefined, outer: string): boolean {
  if (inner === undefined) return true;
  const i = norm(inner);
  return !i || norm(outer).includes(i);
}

export function CardShell({
  id,
  cardId,
  collapseKey,
  title,
  titleText,
  collapsedTitle,
  header,
  headerClassName,
  banner,
  label,
  defaultCollapsed = false,
  bare,
  articleProps,
  className,
  children,
  ...rest
}: Props) {
  const outer = useContext(OuterCard);
  const nested = outer !== null;
  const [stored, toggle] = useCollapsed(collapseKey ?? `card:${id}`, defaultCollapsed);
  // A collapsed card normally drops its body. If one of its reply boxes is popped out, keep the body mounted but
  // hidden, so collapsing the card does not close the floating box or lose what he typed.
  const articleRef = useRef<HTMLElement>(null);
  const [holdsPopOut, setHoldsPopOut] = useState(false);
  useEffect(() => onPopOutChange(() => {
    const slot = poppedSlot();
    setHoldsPopOut(Boolean(slot && articleRef.current?.contains(slot)));
  }), []);
  const folded = nested ? false : stored;
  const collapsed = folded && !holdsPopOut;
  const hiddenBody = !nested && stored && holdsPopOut;
  const shownTitle = folded && collapsedTitle !== undefined ? collapsedTitle : title;
  const titleShown = Boolean(shownTitle) && !(nested && repeats(titleText, outer.titleText));
  // One id per visible card: a nested shell does not repeat an id an enclosing card (or its row) already shows.
  const idShown = cardId && !outer?.cardIds?.includes(cardId) ? cardId : undefined;
  const cardIds = [...(outer?.cardIds ?? []), ...(cardId ? [cardId] : [])];
  const head = titleShown || header || idShown || !nested;
  if (bare) return <OuterCard.Provider value={{ titleText: titleText ?? label, cardIds }}>{children}</OuterCard.Provider>;
  return (
    <article
      ref={articleRef}
      {...rest}
      {...articleProps?.({ collapsed, titleShown })}
      className={[className, "card-shell", folded && "is-collapsed", nested && "is-nested"].filter(Boolean).join(" ")}
    >
      {head && (
        <header className={["card-shell-head", headerClassName].filter(Boolean).join(" ")}>
          {!nested && <CollapseChevron collapsed={folded} onToggle={toggle} label={label} />}
          {titleShown && shownTitle}
          {header}
          {idShown && <CardIdCopy id={idShown} />}
        </header>
      )}
      {banner}
      {!collapsed && (
        <OuterCard.Provider value={{ titleText: [outer?.titleText, titleText ?? label].filter(Boolean).join(" "), cardIds }}>
          {hiddenBody ? <div hidden>{children}</div> : children}
        </OuterCard.Provider>
      )}
    </article>
  );
}
