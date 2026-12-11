// Telemetry (t1254u §16): one deploy.start event per server start, naming the code (git sha of this checkout) and the
// switches that change automation behavior (names and values of AB_* toggles only; never a secret, a URL or a token).
// Report 41-poller-reliability lines poller gaps up against these starts.
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emit } from './telemetry.ts';

/** AB_* switches that are plain on/off or numbers; anything else (URLs, secrets) is never read here. */
const SWITCHES = /^AB_(LEGACY_REWAKE|[A-Z_]+_WATCH|HUMAN_GATES|CI_PATTERNS|DEPLOY_SHA|[A-Z_]+_EVERY_MS|[A-Z_]+_MAX_[A-Z_]+)$/;

export function deployFacts(env: NodeJS.ProcessEnv = process.env, cwd = dirname(fileURLToPath(import.meta.url))): { sha: string | null; switches: Record<string, string> } {
  let sha: string | null = null;
  try { sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 5000 }).trim() || null; } catch { /* not a checkout */ }
  const switches: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (SWITCHES.test(k) && v !== undefined && !/(SECRET|TOKEN|AUTH|URL)/.test(k)) switches[k] = String(v).slice(0, 120);
  return { sha, switches };
}

export function recordDeploy(): void {
  const f = deployFacts();
  emit({ source: 'deploy', kind: 'deploy.start', occurred_at: new Date().toISOString(), outcome: 'ok', meta: { sha: f.sha, node: process.version, switches: f.switches } });
}
