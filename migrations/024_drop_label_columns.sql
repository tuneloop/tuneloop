-- The irreversible half of docs/internal/signals.md §9, deliberately a migration of its
-- own and a deploy of its own.
--
-- Run only after 023 has been live and the distribution over `signals` has
-- been checked against the one over the columns on real data -- the query is
-- in the PR that adds this file. A dropped column with no backfill is the one
-- mistake in the signals plan that history cannot recover from.
--
-- Backfilled once more first: pods on the build before 023 kept writing the
-- typed columns through the rolling deploy that ran it, and the worker may
-- have too, so rows written in that window have labels only in the columns.

update requests
   set signals = jsonb_strip_nulls(jsonb_build_object(
           'task_type', task_type,
           'complexity', predicted_complexity))
 where signals is null
   and (task_type is not null or predicted_complexity is not null);

update classifications
   set signals = jsonb_strip_nulls(jsonb_build_object(
           'task_type', task_type,
           'complexity', predicted_complexity))
 where signals is null
   and (task_type is not null or predicted_complexity is not null);

-- Their partial indexes (007's `requests_task_type`, 013's
-- `requests_predicted_complexity`) go with them.
alter table requests drop column if exists task_type;
alter table requests drop column if exists predicted_complexity;
alter table classifications drop column if exists task_type;
alter table classifications drop column if exists predicted_complexity;
