-- The versions the mining service makes study runs at, as its replay loop
-- wrote them when it started (docs/internal/studies.md, "Adding to a study"; AL-286):
-- `study_prep` (`study/prep.py`) and `study_grade` (`study/grade.py`). The
-- control plane reads them to refuse adding configs to a study whose runs were
-- made at older ones, which new runs could not be fairly compared with. Its
-- image doesn't hold the mining service's code, so it can't read them itself.
create table if not exists mining_versions (
    name       text        primary key,
    version    integer     not null,
    written_at timestamptz not null default now()
);
