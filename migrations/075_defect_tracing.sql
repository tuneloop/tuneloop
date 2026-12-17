-- Settings → Analysis: a row per switch (`use`), each with its own model and
-- its own key, so each one's spend shows on Usage apart (docs/internal/metrics.md §6).
--
-- `sessions`: the idle pass enriches sessions active since `since` (074's
-- `enrich_from`; every row before this is one). `defects`: the defect sweep asks
-- the model on its traces, and traces again, once, a bug traced before `since`
-- without it. A row is there while its switch is on.
alter table org_analysis add column use text not null default 'sessions';
alter table org_analysis alter column use drop default;
alter table org_analysis add constraint org_analysis_use check (use in ('sessions', 'defects'));
alter table org_analysis drop constraint org_analysis_pkey;
alter table org_analysis add primary key (org_id, use);
alter table org_analysis rename column enrich_from to since;
