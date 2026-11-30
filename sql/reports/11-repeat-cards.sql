-- Repeat cards: cards tagged as a repeat of an earlier answered card (raise "repeat_of" or ab already-answered --card
-- --repeat-of), counted once per card, total and per bot (the card's raiser). Capture only. Params: :since (ISO).
SELECT coalesce(json_extract(meta, '$.card_bot'), bot, '(none)') AS bot,
       count(DISTINCT json_extract(meta, '$.card_id')) AS repeat_cards
FROM events
WHERE source = 'board_mutation' AND json_extract(meta, '$.repeat_of') IS NOT NULL AND occurred_at >= :since
GROUP BY 1
UNION ALL
SELECT '(all)', count(DISTINCT json_extract(meta, '$.card_id'))
FROM events
WHERE source = 'board_mutation' AND json_extract(meta, '$.repeat_of') IS NOT NULL AND occurred_at >= :since
ORDER BY 1;
