-- Settings → Analysis: two switches on one model and one Analysis key
-- (docs/metrics.md §6). A row is kept while either is on.
--
-- `enrich_from` null: session enrichment is off (it was the only switch, so
-- every row before this has it on). `defects_from`: when defect origin
-- tracking was turned on, null while it is off. The defect sweep asks the
-- model on its traces while it is set, and traces again, once, a bug traced
-- without it.
alter table org_analysis alter column enrich_from drop not null;
alter table org_analysis add column if not exists defects_from timestamptz;
