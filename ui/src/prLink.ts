// "app/209" from a GitHub pull request URL (the item's focus id); undefined for any other link.
// Dependency-free so the server (src/routing.ts) can share it with the UI.
export function prPath(link: string | undefined): string | undefined {
  const m = link?.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}
