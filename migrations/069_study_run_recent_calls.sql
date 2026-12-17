-- A running study run's latest model calls, for its live call list
-- (docs/internal/studies.md, "A run's progress"; AL-297): when each came and ended,
-- the session's message it was on, and what its reply asked for. Written
-- with `progress`, every 30 seconds, but in a column of its own, so the
-- study's page, which reads every run's progress, never reads the list.
-- Cleared once the run ends, when its transcript takes the list's place.
alter table study_runs add column if not exists recent_calls jsonb;
