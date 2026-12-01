// No imports: the server (src/board-nudge.ts) and the UI both write a step's time the same way.

/** "1h 12m", "35m", "just now": how long a step has run. */
export function elapsed(ms: number | null | undefined): string {
  const m = Math.floor(Math.max(0, ms ?? 0) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60) ? ` ${Math.floor((m % 1440) / 60)}h` : ""}`;
}
