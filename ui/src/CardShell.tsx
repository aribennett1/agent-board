import type { HTMLAttributes, ReactNode } from "react";
import { CollapseChevron, useCollapsed } from "./collapse";

// The one card shell every board card renders through: an <article> with a header row (the chevron first, then the
// card's own header: bot pill, title, group/label, chips) and a body that is only rendered while expanded.
// Collapsed state is kept per card in localStorage (collapse.tsx), so it survives a refresh.
type Props = Omit<HTMLAttributes<HTMLElement>, "id" | "title" | "children"> & {
  /** Names the card; the collapse state is stored under `card:<id>`. */
  id: string;
  /** Overrides the stored key (review comments keep their existing `review:...` entries). */
  collapseKey?: string;
  /** The header row after the chevron. Stays visible when collapsed. */
  header: ReactNode;
  /** Extra class for the header row, e.g. a card kind's existing head styles. */
  headerClassName?: string;
  /** What the chevron's aria-label names: "Collapse <label>" / "Expand <label>". */
  label: string;
  defaultCollapsed?: boolean;
  /** Called with the current state, so a card can adjust attributes (e.g. aria-labelledby) to what is rendered. */
  articleProps?: (collapsed: boolean) => HTMLAttributes<HTMLElement>;
  children?: ReactNode;
};

export function CardShell({ id, collapseKey, header, headerClassName, label, defaultCollapsed = false, articleProps, className, children, ...rest }: Props) {
  const [collapsed, toggle] = useCollapsed(collapseKey ?? `card:${id}`, defaultCollapsed);
  return (
    <article
      {...rest}
      {...articleProps?.(collapsed)}
      className={[className, "card-shell", collapsed && "is-collapsed"].filter(Boolean).join(" ")}
    >
      <header className={["card-shell-head", headerClassName].filter(Boolean).join(" ")}>
        <CollapseChevron collapsed={collapsed} onToggle={toggle} label={label} />
        {header}
      </header>
      {collapsed ? null : children}
    </article>
  );
}
