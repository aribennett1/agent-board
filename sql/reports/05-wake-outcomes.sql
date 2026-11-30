-- Wakes: sent vs delivered vs acked vs closed (expired_no_ack = closed with no checkin; the board stores 'nothing').
-- Webhook delivery success is 'delivered', never 'completed'. Params: :since (ISO).
SELECT coalesce(bot, '(unknown)') AS bot,
       sum(kind = 'wake.sent') AS sent,
       sum(kind = 'wake.ack') AS acked,
       sum(kind = 'wake.closed') AS closed,
       sum(kind = 'wake.closed' AND outcome = 'expired_no_ack') AS expired_no_ack,
       sum(kind = 'wake.closed' AND outcome = 'expired_after_ack') AS expired_after_ack,
       (SELECT count(*) FROM events d WHERE d.source = 'webhook' AND d.kind LIKE 'deliver.%' AND d.outcome = 'delivered'
          AND d.occurred_at >= :since AND coalesce(d.bot, '(unknown)') = coalesce(w.bot, '(unknown)')) AS webhook_delivered,
       (SELECT count(*) FROM events d WHERE d.source = 'webhook' AND d.kind LIKE 'deliver.%' AND d.outcome <> 'delivered'
          AND d.occurred_at >= :since AND coalesce(d.bot, '(unknown)') = coalesce(w.bot, '(unknown)')) AS webhook_not_delivered,
       sum(kind = 'rewake' OR trigger = 'rewake') AS rewakes
FROM events w
WHERE w.source IN ('wake') AND w.occurred_at >= :since
GROUP BY 1
ORDER BY sent DESC;
