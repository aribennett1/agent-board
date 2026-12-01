import type { BotPostInfo } from "./data/types";
import { avatarClass, initial, noticeTime } from "./Notifications";

// "Last post" in the sidebar, above Notifications: one compact row per bot that has posted. The server works it out from
// stored rows only (src/bot-posts.ts), so a bot that says it posted but did not shows nothing here. A card is a link to
// the card; a notice is plain text (it is in Notifications below). Hidden when no bot has posted.

export function BotPosts({ items, now = new Date() }: { items: BotPostInfo[]; now?: Date }) {
  if (items.length === 0) return null;
  return (
    <section className="last-posts" aria-label="Last post">
      <h2 className="last-posts-title">Last post</h2>
      <ul className="last-posts-list">
        {items.map((p) => (
          <li key={p.bot} className="last-post" data-bot={p.bot}>
            <span className={`notice-avatar last-post-avatar ${avatarClass(p.bot)}`} aria-hidden="true">
              {initial(p.bot)}
            </span>
            <div className="last-post-body">
              <p className="last-post-meta">
                <strong className={`notice-bot ${avatarClass(p.bot)}`}>{p.bot}</strong>
                <time dateTime={p.at}>{noticeTime(p.at, now)}</time>
              </p>
              {p.kind === "card" && p.link ? (
                <a className="last-post-title" href={p.link} title={p.title}>
                  {p.title}
                </a>
              ) : (
                <span className="last-post-title" title={p.title}>
                  {p.title}
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
