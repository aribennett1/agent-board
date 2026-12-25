import type { DatabaseSync } from 'node:sqlite';

// The wake path's entry to session routing (docs/session-routing.md). src/deliver.ts and src/ui-routes.ts import only this file: it has no
// static imports, so the router's own imports (the brief facts, the work ledger) never join their module graph and cannot change load order
// (a static import made work-ledger read NOTICE_TAIL before its module ran). The router loads on the first eligible-looking wake and is cached.

type Json = Record<string, any>;
const EVENTS = new Set(['decision.answered', 'ask.rewake', 'bot.rewake']);
let loaded: Promise<typeof import('./session-route.ts')> | null = null;

/**
 * routeSession behind a lazy import. Returns the payload itself without loading anything when both flags are off or the event is not one
 * routing handles; any load or routing failure also returns the payload itself (legacy). Never rejects.
 * @example
 * ```ts
 * import { routeSessionLazy } from './session-route-lazy.ts'
 * const p = { event: 'item.message', text: 'hi' }
 * return routeSessionLazy(null, p, 'Planner').then((out) => assert.equal(out, p))
 * ```
 */
export async function routeSessionLazy(db: DatabaseSync | null, payload: Json, bot: string | null | undefined, env: Record<string, string | undefined> = process.env): Promise<Json> {
  try {
    if (!db || !payload || !EVENTS.has(String(payload.event))) return payload;
    const fresh = env.AB_SESSION_ROUTING?.trim().toLowerCase() === 'fresh';
    if (!fresh && env.AB_SESSION_SHADOW?.trim().toLowerCase() === 'off') return payload;
    loaded ??= import('./session-route.ts');
    const m = await loaded;
    return m.routeSession(db, payload, bot);
  } catch (e) {
    loaded = null;
    try { console.error(`session-route: not loaded; sent legacy: ${String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)}`); } catch { /* ignore */ }
    return payload;
  }
}
