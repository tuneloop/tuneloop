-- What the mining service starts a new study's settings from, as its replay
-- loop wrote it when it started (docs/internal/studies.md, "Grading"): `study_rubrics`,
-- the grading and judging a study keeps a copy of (`study/grade.py`
-- `defaults`, `study/judge.py` `defaults`). The control plane seeds New
-- study's Grading with it; like `mining_versions`, it can't read the mining
-- service's code itself.
create table if not exists mining_defaults (
    name       text        primary key,
    value      jsonb       not null,
    written_at timestamptz not null default now()
);
