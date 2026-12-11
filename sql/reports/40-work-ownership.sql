-- PR blocker ownership (src/work-ledger.ts, source 'work'): per item kind and owner, items seen, resolved by GitHub evidence,
-- still open, open with no owner (unassigned / failed_to_start / finished_unhandled as its last state: the invariant's
-- violations), escalated, and detection-to-first-dispatch and detection-to-resolution minutes (median-free: avg and max).
-- Params: :since (ISO).
WITH ev AS (
  SELECT id, correlation_id AS item, occurred_at, kind, json_extract(meta, '$.item_kind') AS item_kind, json_extract(meta, '$.owner') AS owner, json_extract(meta, '$.to') AS state
  FROM events WHERE source = 'work' AND kind LIKE 'work.%' AND occurred_at >= :since
), items AS (
  SELECT item, max(item_kind) AS item_kind,
         (SELECT e2.owner FROM ev e2 WHERE e2.item = ev.item ORDER BY e2.occurred_at DESC, e2.id DESC LIMIT 1) AS owner,
         (SELECT e2.state FROM ev e2 WHERE e2.item = ev.item ORDER BY e2.occurred_at DESC, e2.id DESC LIMIT 1) AS last_state,
         min(CASE WHEN kind = 'work.detected' THEN occurred_at END) AS detected_at,
         min(CASE WHEN state = 'assigned' THEN occurred_at END) AS assigned_at,
         max(CASE WHEN state = 'resolved' THEN occurred_at END) AS resolved_at,
         max(state = 'escalated') AS escalated
  FROM ev GROUP BY item
)
SELECT item_kind, owner,
       count(*) AS items,
       sum(last_state = 'resolved') AS resolved_by_github,
       sum(last_state <> 'resolved') AS open,
       sum(last_state IN ('unassigned', 'failed_to_start', 'finished_unhandled')) AS open_unowned,
       sum(escalated) AS escalated,
       round(avg((julianday(assigned_at) - julianday(detected_at)) * 1440), 1) AS avg_min_to_dispatch,
       round(max((julianday(assigned_at) - julianday(detected_at)) * 1440), 1) AS max_min_to_dispatch,
       round(avg((julianday(resolved_at) - julianday(detected_at)) * 1440), 1) AS avg_min_to_resolve
FROM items GROUP BY 1, 2 ORDER BY open_unowned DESC, items DESC;
