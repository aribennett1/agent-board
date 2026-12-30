# Cost audit tooling

Deterministic, read-only analysis of bot inference spend (Cursor provider records) and Claude Code runs, from the Dec 29 2026 cost
audit (eric-skills branch `telemetry-cost-audit-dec29`, `analysis/cost-audit-2026-12-29/REPORT.md`). A new cost review is a few
commands here, not another AI investigation. Results: `docs/cost-opt-2026-12-29.md`.

Every script opens the stores with `mode=ro` (`costlib.connect`). Paths come from the environment, so the same scripts run on the live
data, a snapshot, or a test fixture:

| Variable | Default | |
|---|---|---|
| `TELEMETRY_DB` | `/workspace/agent-board-data/telemetry.db` | telemetry store |
| `AGENT_BOARD_DB` | `/workspace/agent-board-data/board.db` | board store (`q.py --board`) |
| `AB_AGENTS_DIR` | `/home/box/agent-data/agents` | runtime profiles; when unreadable, main sessions come from `turn_attribution` (`costlib.bot_names`) |
| `COST_AUDIT_SCRATCH` | `scripts/cost-audit/.scratch` (git-ignored) | snapshot copies |

## Before / after, one command

```sh
python3 scripts/cost-audit/cost_metrics.py compare scripts/cost-audit/baselines/2026-12-29.json --since 2027-01-05T05:00:00Z --until 2027-01-06T05:00:00Z
```

This measures the after window now and prints a table: `metric`, `baseline`, `after`, `change_%`, and `after_at_baseline_workload`. The last
column scales cost-like metrics to the baseline's completed work items, so fewer tasks never show up as savings. Other forms:

- `cost_metrics.py measure --since ISO --until ISO [--label L] [--json OUT] [--snap]` (one window, JSON)
- `cost_metrics.py compare A.json B.json` (two saved windows)

Measure a window after the 3-hour ingestion lag (usage rows arrive with the hourly detail pass; turn tables are recomputed hourly over
3 days). The baselines are recomputed with the current attribution rules (v3) on a snapshot, so a later live window is classified the
same way. To compare windows older than 3 days, first run `node scripts/cost-audit/snapshot_recompute.mjs <since> [until]` and add `--snap`.

What `measure` reports: provider spend (on-demand / included, steps, tokens by class, spend by class at fitted prices); main-session
context (mean, p90, max, steps over 300K, compaction drops, context alerts); turn spend by role, outcome and spend class (parent
orchestration = main turns that spawned subagents); subagent parentage (confirmed / correlated / none); duplicates; CLI discovery
(calls, per conversation, after the first in a conversation, issuing-step and carried-context spend, by shape); Claude Code (its own
estimate, never added to bot spend) and the bot spend of launching turns; work (commits, pushes, QA reviews and findings, videos, plans,
completed items, cost and steps per completed item and per output); spend no turn carries; Phase 2 pilot events.

Baselines (`baselines/`): `2026-12-29.json` (Dec 29 ET 00:00 to 17:51) and `2026-12-27_29.json` (three days, steadier).

## The audit scripts

Ported unchanged in logic; defaults are the audit's windows. `--snap` reads the snapshot made by `snapshot_recompute.mjs`.

| Script | Purpose |
|---|---|
| `costlib.py` | shared paths, read-only connect, prices, step/call loading, issuing step, carried context, the turn-cost join (`window_split`) |
| `cost_metrics.py` | the measurement and comparison above |
| `snapshot_recompute.mjs` | backup of telemetry.db to scratch, then this checkout's `computeTurnCosts` / `computeTurnAttribution` / `reconcileBilling` on the copy (`--reuse` keeps the copy) |
| `q.py` | ad-hoc aggregate SQL (`--board`, `--snap`) |
| `reconcile_windows.py` | billing counter vs records per snapshot window |
| `window_split.py` | where one window's spend lands in the turn model |
| `fit_prices.py` | per-token prices from records (needs numpy) |
| `session_context.py` | per-conversation context; main-session floor per hour |
| `turn_timeline.py` | one turn's steps and `ab` calls (metadata only) |
| `step_ops.py` | issuing-step, recovery and carry cost of discovery, rejected, identical and repeated calls |
| `check_loops.py` | card pre-flight (`--check`) attempts |
| `failed_launches.py` | refused Claude launches |
| `tree_breakdown.py` | roles, triggers, human roots vs inherited |
| `parent_routing.py` | parent orchestration and its counterfactual |
| `duplicates.py` | duplicate turns, the turn each repeats, both roots' triggers and session kinds (where a claim would act) |
| `claude_orchestration.py` | Grok cost of turns that launched Claude Code, by bot and root trigger, against Claude's own estimate (Phase 2 selection) |
| `claude_runs.py` | Claude launches by launcher, `--then` follow-up and task kind (from the run records), joined to the launching turn's Grok cost |
| `daily_trends.py` | per-day before/after metrics |
| `discovery_trend.py` | CLI lookups per main / subagent conversation per day, `--full` share, decoded `help` / `schema` topics, and the command run next after a lookup (Dec 29 finding: per-conversation rise since Dec 26, not a mix shift) |
| `proposals.py` | the audit's savings arithmetic (P1 to P4) |
| `my_cost.py` | a Claude Code session's estimated cost from its messages (`--cwd`; needs numpy) |
| `agents.py` | agent id to name (reads the runtime profiles) |

Tests: `test/cost-audit-scripts.test.ts` (measurement and comparison on a synthetic store, and the doctests).
