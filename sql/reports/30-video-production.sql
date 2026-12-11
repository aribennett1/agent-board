-- Planner video production (ops/planner-video in eric-skills): one `video.production` event per job, written by the script itself.
-- Mechanical production only: Planner's creative work (the slides and narration text) is not in these rows. Per UTC day: jobs and how they ended,
-- how often Planner had to step in (content errors, a card the board refused), retry and cache behaviour, and mean phase durations.
-- planner_provider_day_value is Planner's TOTAL provider usage that day (provider_usage_breakdown, dimension 'bot', unit in planner_provider_unit): provider usage is
-- recorded per bot per day, not per invocation, so it sits beside the day's videos and is NOT the cost of preparing them. Params: :since (ISO).
WITH v AS (
  SELECT date(occurred_at) AS day, outcome,
         json_extract(metrics, '$.success') AS success, json_extract(metrics, '$.planner_intervention') AS intervention,
         json_extract(metrics, '$.video_cached') AS video_cached, json_extract(metrics, '$.attempts') AS attempts,
         json_extract(metrics, '$.slides') AS slides, json_extract(metrics, '$.narration_chars') AS narration_chars,
         json_extract(metrics, '$.render_ms') AS render_ms, json_extract(metrics, '$.tts_ms') AS tts_ms,
         json_extract(metrics, '$.assembly_ms') AS assembly_ms, json_extract(metrics, '$.validate_ms') AS validate_ms,
         json_extract(metrics, '$.publish_ms') AS publish_ms, duration_ms,
         json_extract(metrics, '$.tts_requests') AS tts_requests, json_extract(metrics, '$.tts_retries') AS tts_retries,
         json_extract(metrics, '$.tts_failures') AS tts_failures, json_extract(metrics, '$.tts_cache_hits') AS tts_cache_hits,
         json_extract(metrics, '$.tts_regenerated') AS tts_regenerated, json_extract(metrics, '$.visual_cache_hits') AS visual_cache_hits,
         json_extract(metrics, '$.visual_regenerated') AS visual_regenerated, json_extract(meta, '$.validation') AS validation
  FROM events WHERE source = 'subprocess' AND kind = 'video.production' AND occurred_at >= :since
)
SELECT day,
       count(*) AS jobs,
       sum(success = 1) AS succeeded,
       sum(outcome IN ('content_error', 'publish_refused')) AS planner_interventions,
       sum(outcome IN ('failed_infra', 'validation_failed')) AS infrastructure_failures,
       sum(coalesce(video_cached, 0) = 1) AS unchanged_resubmits,
       sum(validation = 'fail') AS validation_failures,
       round(avg(attempts), 2) AS mean_attempts,
       sum(slides) AS slides, sum(narration_chars) AS narration_chars,
       sum(tts_requests) AS tts_requests, sum(tts_retries) AS tts_retries, sum(tts_failures) AS tts_failures,
       sum(tts_cache_hits) AS tts_cache_hits, sum(tts_regenerated) AS tts_regenerated,
       sum(visual_cache_hits) AS visual_cache_hits, sum(visual_regenerated) AS visual_regenerated,
       round(avg(render_ms)) AS mean_render_ms, round(avg(tts_ms)) AS mean_tts_ms, round(avg(assembly_ms)) AS mean_assembly_ms,
       round(avg(validate_ms)) AS mean_validate_ms, round(avg(publish_ms)) AS mean_publish_ms, round(avg(duration_ms)) AS mean_total_ms,
       (SELECT sum(b.value) FROM provider_usage_breakdown b WHERE b.dimension = 'bot' AND b.bot_name = 'Planner' AND b.day = v.day) AS planner_provider_day_value,
       (SELECT min(b.unit) FROM provider_usage_breakdown b WHERE b.dimension = 'bot' AND b.bot_name = 'Planner' AND b.day = v.day) AS planner_provider_unit
FROM v GROUP BY day ORDER BY day DESC;
