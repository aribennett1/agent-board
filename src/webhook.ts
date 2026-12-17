import type { WebhookConfig } from './config.ts';
import { webhookDelivery } from './telemetry-board.ts';
import { wakeFetch } from './test-run.ts';

export type Payload = { event: 'task.answered' | 'task.message'; task_id: string; text: string; sent_at: string };
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
export type Notify = (p: Payload) => Promise<'sent' | 'disabled' | 'failed'>;

/** POST a payload to the configured wake webhook (a task answer or message from Eric: wake 'act', src/wake-kind.ts).  Never throws and never logs the URL or the auth value. */
export function makeNotify(cfg: WebhookConfig | null, fetchImpl: Fetch = wakeFetch(fetch as unknown as Fetch), timeoutMs = 10_000): Notify {
  return async (p) => {
    if (!cfg) return 'disabled';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.auth) headers.Authorization = cfg.auth;
    const startedAt = Date.now();
    try {
      const r = await fetchImpl(cfg.url, { method: 'POST', headers, body: JSON.stringify({ ...p, wake: 'act' }), signal: AbortSignal.timeout(timeoutMs) });
      webhookDelivery({ kind: `notify.${p.event}`, event: p.event, recipient: 'Grok Bot', via: 'default', http: r.status, ok: r.ok, startedAt, meta: { task_id: p.task_id } });
      return r.ok ? 'sent' : 'failed';
    } catch {
      webhookDelivery({ kind: `notify.${p.event}`, event: p.event, recipient: 'Grok Bot', via: 'default', http: null, ok: false, startedAt, meta: { task_id: p.task_id } });
      return 'failed';
    }
  };
}
