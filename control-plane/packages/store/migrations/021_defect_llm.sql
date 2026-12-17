-- The defect trace's model steps (docs/internal/metrics.md §6): the analysis model it
-- asked, null when it traced with blame alone. The sweep traces such a row
-- again, once, after the organization turns on defect origin tracking
-- (Settings → Analysis).
alter table defects add column if not exists llm_model text;
