-- A study reuses a run an earlier study made of the same session the same way
-- (docs/internal/studies.md, "Reusing runs"; AL-245), unless it is forced to run them
-- all again. Two runs are the same when their session, its harness, their
-- configs' identities, their studies' simulator, environment and grader models,
-- and the prep and grade versions they were made under all match. Which run a
-- study reads for a (session, config) is fixed when it keeps the session: one
-- it queues, or the latest such run then, which a later study re-running it
-- never changes.

-- Run every (session, config) again, whatever earlier studies ran.
alter table studies add column if not exists force boolean not null default false;

-- What a config routes by, whichever study made it: `model:<model>` for a
-- one-model baseline, else `routing:<sha256>` of its draft's routing without
-- the id it is served under, its rules in any order (`studies.ts`). Null on a
-- config made before 056, which no study reuses.
alter table study_configs add column if not exists identity text;

-- The versions a run was made under, written when it is claimed: the session's
-- prep (`study/prep.py`) and its grading (`study/grade.py`). Null on a run
-- claimed before 056, which no study reuses.
alter table study_runs add column if not exists prep_version integer;
alter table study_runs add column if not exists grade_version integer;

-- A (session, config) a study reads another's run for: `reused`, naming it.
-- Never claimed, and never a run another study reuses.
alter table study_runs add column if not exists reuses text;
alter table study_runs drop constraint if exists study_runs_reuses_fkey;
alter table study_runs add constraint study_runs_reuses_fkey
    foreign key (org_id, reuses) references study_runs (org_id, id);
alter table study_runs drop constraint if exists study_runs_status_check;
alter table study_runs add constraint study_runs_status_check
    check (status in ('queued', 'running', 'ok', 'error', 'cancelled', 'reused'));
alter table study_runs drop constraint if exists study_runs_reused_names_one;
alter table study_runs add constraint study_runs_reused_names_one
    check ((status = 'reused') = (reuses is not null));
-- What a keep looks for: a session's runs that came out, whatever study made them.
create index if not exists study_runs_made on study_runs (org_id, session_id) where status = 'ok';
