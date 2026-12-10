// The exact item a card is about, when it links one inside its PR or ticket. card_ref must stay the bare PR or ticket link (src/raise-core.ts
// groupLinkError), so the script's stuck cards (src/rewake.ts) name the review, comment or run as an "Open the item" link in their context.
// Two of them on one PR are different questions: the #2103 stuck card for review 6284459727 showed the Dec 3 answer about review 6161859054
// as "You already decided" (Eric, Dec 10 2026). No imports: the server loads this file directly.

/** The context line that names the item. */
export const openItemLine = (url: string): string => `[Open the item](${url})`;

/** The item a card links: its "Open the item" link, else its card_ref. */
export const itemLinkOf = (d: { context?: string | null; card_ref?: string | null }): string | null =>
  /\[Open the item\]\((\S+?)\)/.exec(d.context ?? "")?.[1] ?? d.card_ref ?? null;
