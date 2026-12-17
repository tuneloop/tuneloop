-- What a running prep is doing, for its study's page (docs/internal/studies.md, "A
-- prep's progress"; AL-274): the step it is on (the session snapshot,
-- classifying its calls, `draft.draft`, the reference replay or the decision
-- list) and when that step began. The worker writes it as each step starts and
-- every 30 seconds after, whether or not it changed, so a `progress_at` gone
-- stale says the worker has stopped. Read only while the prep is `running`:
-- what a finished one last wrote stays, unread. As a run's is (059).
alter table session_prep add column if not exists progress jsonb;
alter table session_prep add column if not exists progress_at timestamptz;
