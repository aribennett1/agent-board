// Pure type, no imports, so the server (src/page-notes.ts) and the page share it.
// A note on the Notes tab (src/page-notes.ts). body is what Eric reads: the bot's text until he edits it. bot_body is the bot's latest.
export type PageNote = {
  id: string;
  bot: string;
  title: string;
  body: string;
  bot_body: string;
  posted_at: string;
  created_at: string;
  edited_at: string | null;
  cleared_at: string | null;
};
