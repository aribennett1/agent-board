import { useCallback, useEffect, useState } from "react";

// The GitHub writes switch (Eric, Dec 16 2026 1:19 PM ET): one chip in the sidebar, a toggle since 3:36 PM ET ("Can you update the UI to be a toggle?").
// "GitHub writes" with a switch and its state beside it: "paused · N held" or "on". Turning on asks first (everything held goes out); pausing does not.
// The server owns the file (src/github-writes.ts, GET/POST /api/github-writes); eric-skills' push, git-guard and gh-guard enforce it.
export type GithubWrites = { on: boolean; allow: string[]; held: number };

export function githubWritesState(w: GithubWrites): string {
  return w.on ? "on" : "paused · " + w.held + " held";
}

export function githubWritesLabel(w: GithubWrites): string {
  return "GitHub writes " + githubWritesState(w);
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
    if (next && !window.confirm("Turn GitHub writes back on? Everything held goes out now.")) return;
    setBusy(true);
    try {
      const r = await fetch("/api/github-writes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: next }) });
      if (r.ok) setW(await r.json());
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={"gh-writes-chip " + (w.on ? "ghw-on" : "ghw-off")} data-github-writes={w.on ? "on" : "off"}>
      <span className="ghw-label" id="ghw-label">GitHub writes</span>
      <button type="button" role="switch" aria-checked={w.on} aria-labelledby="ghw-label" aria-describedby="ghw-state" className="ghw-switch" disabled={busy} onClick={() => void flip()}>
        <span className="ghw-knob" aria-hidden="true" />
      </button>
      <span className="ghw-state" id="ghw-state" role="status">{githubWritesState(w)}</span>
    </div>
  );
}
