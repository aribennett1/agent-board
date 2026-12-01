import type { OtherPR } from "./data/types";

// Items waiting on the user's review come first; each group keeps the file's order.
export function sortOthers(items: OtherPR[]): OtherPR[] {
  return [...items.filter(isReviewRequest), ...items.filter((o) => !isReviewRequest(o))];
}

// A PR that waits on the user's review.
export const isReviewRequest = (o: OtherPR) => /review requested/i.test(o.who);

// "app #209" from a GitHub pull request URL; undefined for any other link.
export function prRef(link: string | undefined): string | undefined {
  const m = link?.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]} #${m[2]}` : undefined;
}

// "app/209" from a GitHub pull request URL (the item's focus id); undefined for any other link.
export function prPath(link: string | undefined): string | undefined {
  const m = link?.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** "rows-backend/2019" from a GitHub URL, repo#2019 group, or pr:rows-backend/2019. */
export function prIdentity(s?: string | null): string | null {
  if (!s) return null;
  const url = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/i.exec(s);
  if (url) return `${url[1]}/${url[2]}`.toLowerCase();
  const hash = /^([A-Za-z0-9._-]+)#(\d+)$/.exec(s.trim());
  if (hash) return `${hash[1]}/${hash[2]}`.toLowerCase();
  const slash = /^(?:pr:)?([A-Za-z0-9._-]+)[/:#](\d+)$/i.exec(s.trim());
  if (slash) return `${slash[1]}/${slash[2]}`.toLowerCase();
  return null;
}
