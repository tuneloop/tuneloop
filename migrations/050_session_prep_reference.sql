-- A study session's reference (docs/internal/studies.md, "The session's reference"):
-- what the prod session's calls changed, rebuilt by replaying its whole main
-- thread from the session snapshot, as a task's snapshot does
-- (`tr_snapshots.reference`). What a run is graded against.
--
-- `{patches, empty, flags, summary}`. A patch per checkout the calls
-- changed (a developer often makes a worktree per change): `{checkout,
-- branch, from (start | made), base, files, patch_blob, evidence,
-- files_without_evidence}`. None, and `empty` says why, when they changed
-- nothing. `flags` are the gates that drop a task, recorded and never acted
-- on: `[{kind, why, ...}]`.
-- Null on a prep from before this, and on one that failed.
alter table session_prep add column if not exists reference jsonb;

comment on column session_prep.reference is
    'The session''s reference (a patch per checkout it changed), its gates as flags, and the replay''s summary; '
    'null before 050 and on a failed prep. Added by 050.';
