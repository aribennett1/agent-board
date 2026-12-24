// "app/209" from a GitHub pull request URL (the item's focus id); undefined for any other link.
// Dependency-free so the server (src/routing.ts, src/notices.ts) can share it with the UI.
export function prPath(link: string | undefined): string | undefined {
  const m = link?.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** A PR a notice link names: { repo (bare name), number, url? (a GitHub link as given) }. */
export type PrRef = { repo: string; number: number; url?: string };

// Dec 24 2026 (Eric, "No link"): QA's notification linked pr:rows-backend/2718 and the feed showed "About card pr:rows-backend/2718" as
// plain text. Item keys pr: / mypr: / prc: / chk: <repo>/<n> (repo may be owner/repo) and GitHub PR URLs all name a PR.
export function prRefOf(link: string | null | undefined): PrRef | null {
  const s = (link ?? "").trim();
  if (!s) return null;
  const k = /^(?:pr|mypr|prc|chk):(?:[\w.-]+\/)?([\w.-]+)\/(\d+)$/.exec(s);
  if (k) return { repo: k[1], number: Number(k[2]) };
  const u = /^https?:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(s);
  return u ? { repo: u[1], number: Number(u[2]), url: s } : null;
}

/** The GitHub page of a PR ref: its own URL, else ROWSHR/<repo>/pull/<n>. */
export const prUrlOf = (p: PrRef): string => p.url ?? `https://github.com/ROWSHR/${p.repo}/pull/${p.number}`;

/** The PR number a card id names (qa-pr-2718-ready-1fecc72, engineer-pr-2400-retry-copy), or null. */
export function prNumberOfCardId(id: string): number | null {
  const m = /(?:^|-)pr-(\d+)(?:-|$)/.exec(id);
  return m ? Number(m[1]) : null;
}

/**
 * Is this card about the PR? `cardPr` is what the card's own fields say (link, group); without it the id decides (number only).
 * Repos compare on the bare name, so ROWSHR/rows-backend and rows-backend match.
 */
export function cardIsAboutPr(id: string, cardPr: { repo: string; pr: number } | null, p: Pick<PrRef, "repo" | "number">): boolean {
  if (cardPr) return cardPr.pr === p.number && (cardPr.repo.split("/").pop() ?? "").toLowerCase() === p.repo.toLowerCase();
  return prNumberOfCardId(id) === p.number;
}
