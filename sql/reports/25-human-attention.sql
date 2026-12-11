-- Human attention (spec t1254u sec. 15 A, 16): what reached Eric and what did not, per day (ET is not applied; days are UTC dates).
-- notifications delivered vs suppressed (by reason and category), dismissals (bulk vs individual, ages), cards shown and opened,
-- notifications shown, and active interaction time (visible page with input in the last 60 s; idle time is never counted).
-- Source: board_mutation events notice.*, card.displayed/opened, notice.displayed, attention.active. Params: :since (ISO).
SELECT substr(occurred_at, 1, 10) AS day,
       kind,
       coalesce(outcome, '') AS outcome,
       coalesce(json_extract(meta, '$.category'), json_extract(meta, '$.reason'), '') AS category_or_reason,
       count(*) AS events,
       sum(coalesce(json_extract(metrics, '$.count'), 1)) AS items,
       round(sum(coalesce(json_extract(metrics, '$.active_ms'), 0)) / 60000.0, 1) AS active_minutes,
       round(avg(json_extract(metrics, '$.card_age_ms')) / 60000.0, 1) AS avg_card_age_minutes,
       round(avg(json_extract(metrics, '$.max_age_ms')) / 60000.0, 1) AS avg_dismiss_max_age_minutes
FROM events
WHERE source = 'board_mutation' AND occurred_at >= :since
  AND kind IN ('notice.suppressed', 'notice.delivered', 'notice.dismissed', 'card.displayed', 'card.opened', 'notice.displayed', 'attention.active')
GROUP BY 1, 2, 3, 4 ORDER BY day DESC, kind, events DESC;
