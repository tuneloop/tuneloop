-- A task's test commands, one per project its reference changes (AL-193):
-- [{workdir, command, why}], the ones the mining verifier picked and ran,
-- frozen into the task (`tr_tasks.sandbox.tests`), or for a task frozen before
-- it did, one guessed from the files at its checkout's root. Prep version 3
-- writes this and leaves `test_cmd` empty; an older replay worker, still
-- running while it is busy, writes its own version's `test_cmd` as before.
alter table replay_task_prep add column if not exists tests jsonb;
