-- Skip long sessions when a study picks sessions at random (docs/internal/studies.md,
-- "Picking sessions"): sessions with more than `max_messages` user messages on
-- the main thread are dropped (`too_long`) and replaced by another random pick
-- while the range has any left. Null turns the limit off (and is what studies
-- made before 078, or given chosen sessions alone, hold). Sessions chosen by
-- hand always run, whatever their length.
alter table studies add column if not exists max_messages integer;
alter table studies drop constraint if exists studies_max_messages_check;
alter table studies add constraint studies_max_messages_check
    check (max_messages is null or max_messages >= 1);
