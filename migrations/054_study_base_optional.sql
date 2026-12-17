-- A study's configs stand alone, its entries plus Everything else, so the base
-- routing is only ever what a current-routing baseline runs (docs/internal/studies.md,
-- "Drafts"). A study with a one-model baseline has none, and writes no draft
-- for it: picking compares its candidates with the one model.
alter table studies alter column base_draft_id drop not null;
alter table studies drop constraint if exists studies_base_or_model;
alter table studies add constraint studies_base_or_model
    check (base_draft_id is not null or baseline_model is not null);
