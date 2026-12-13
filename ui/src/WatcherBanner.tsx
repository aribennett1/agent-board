import { clockET } from "./liveWork";

// Red banner across the top of the content when the PR watcher has not synced for over ten minutes (src/watcher-down.ts): nothing it sees reaches Engineer.
export type WatcherDown = { since: string; unsent: number | null };

export function watcherBannerText(w: WatcherDown, now: number = Date.now()): string {
  const n = w.unsent ?? 0;
  return `PR watcher down since ${clockET(w.since, now)}${n > 0 ? `, ${n} event${n === 1 ? "" : "s"} unsent` : ""}`;
}

export function WatcherBanner({ down, now = Date.now() }: { down?: WatcherDown | null; now?: number }) {
  if (!down) return null;
  return (
    <div className="watcher-banner" role="alert" data-watcher-down>
      <strong>{watcherBannerText(down, now)}</strong>
      <span>Nothing it sees on your PRs is reaching Engineer until it syncs again.</span>
    </div>
  );
}
