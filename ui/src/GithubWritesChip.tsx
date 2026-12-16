import { useCallback, useEffect, useState } from "react";

// The GitHub writes switch (Eric, Dec 16 2026 1:19 PM ET): one chip in the sidebar. Off: "GitHub writes paused · N held" with a Turn on button.
// On: a quiet "GitHub writes on" with Pause. The server owns the file (src/github-writes.ts, GET/POST /api/github-writes); eric-skills' push, git-guard
// and gh-guard enforce it.
export type GithubWrites = { on: boolean; allow: string[]; held: number };

export function githubWritesLabel(w: GithubWrites): string {
  return w.on ? "GitHub writes on" : "GitHub writes paused · " + w.held + " held";
}

export function GithubWritesChip({ pollMs = 15000 }: { pollMs?: number }) {
  const [w, setW] = useState<GithubWrites | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/github-writes", { cache: "no-store" });
      if (r.ok) setW(await r.json());
    } catch { /* offline: keep the last state */ }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);
  if (!w) return null;
  const flip = async () => {
    const next = !w.on;
    if (!window.confirm(next ? "Turn GitHub writes back on? Everything held goes out now." : "Pause GitHub writes? Pushes and GitHub posts are held until you turn them back on.")) return;
    setBusy(true);
    try {
      const r = await fetch("/api/github-writes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: next }) });
      if (r.ok) setW(await r.json());
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={"gh-writes-chip " + (w.on ? "ghw-on" : "ghw-off")} data-github-writes={w.on ? "on" : "off"} role="status">
      <span className="ghw-dot" aria-hidden="true" />
      <span className="ghw-label">{githubWritesLabel(w)}</span>
      <button type="button" className="btn small" disabled={busy} onClick={() => void flip()}>{w.on ? "Pause" : "Turn on"}</button>
    </div>
  );
}
