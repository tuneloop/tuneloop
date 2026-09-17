-- The classification queue, asked one organization at a time.
--
-- `007` indexed the queue on `received_at` alone, which was the whole of the
-- predicate then: one worker, one account, drain oldest first. The worker is
-- now one per organization -- each with its own published classifier model and
-- its own credential -- so every claim carries `org_id`, and an index without
-- it makes each org's poll walk every other org's pending rows before finding
-- its own. Cheap at tens of rows a day and quadratic in the number of tenants.
--
-- `(org_id, received_at)` keeps the oldest-first drain *within* an organization,
-- which is the ordering the queue actually needs: starving one tenant's backlog
-- behind another's new arrivals is the failure the ascending sort exists to
-- prevent, and it is per-tenant now.
--
-- Replaced rather than added beside the old one. `requests` is written by the
-- capture writer on every request, and a second partial index on the same
-- predicate costs that write path something for a query nobody makes any more.
drop index if exists requests_classifier_queue;

create index if not exists requests_classifier_queue_org
    on requests (org_id, received_at)
    where classifier_status is null and turn_kind in ('user', 'subagent');
