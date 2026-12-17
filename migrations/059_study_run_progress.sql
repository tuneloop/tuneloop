-- What a running study run is doing, for its pages (docs/internal/studies.md, "A
-- run's progress"; AL-268): its phase, its agent run and the session's user
-- message it is on, the model calls relayed in it, and the environment's
-- answers. The worker writes it as each phase starts and every 30 seconds
-- after, whether or not it changed, so a `progress_at` gone stale says the
-- worker has stopped, long before its lease lapses. Read only while the run
-- is `running`: what a finished one last wrote stays, unread.
alter table study_runs add column if not exists progress jsonb;
alter table study_runs add column if not exists progress_at timestamptz;
