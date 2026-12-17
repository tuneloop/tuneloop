-- When a study comparison was first claimed (docs/internal/studies.md, "A study's
-- steps"; AL-296), so its page can time the pairwise judging step as 067 times
-- the others. `claimed_at` can't stand in: it is renewed while the judge runs
-- and cleared when it finishes. Kept across claims, as a study run's is.
alter table study_comparisons add column if not exists started_at timestamptz;
