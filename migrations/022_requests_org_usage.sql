-- The index every per-org question is answered through.
--
-- 020 added `requests.org_id` and deliberately stopped there: nothing read it
-- yet, and an index on a column nobody queries is write cost for no read. C3
-- is what reads it. Every usage query in the control plane is
-- `where org_id = $1 and received_at >= $2 and received_at < $3`, and without
-- this each one scans the whole fact table — a table that carries the full
-- `CaptureRecord` as jsonb on every row, so a scan is expensive in a way the
-- row count alone does not suggest.
--
-- **`received_at desc` inside the index**, matching `requests_received_at`, so
-- the recent-first listings that a usage screen opens with read the range in
-- order rather than sorting it afterwards.
--
-- **Partial on `org_id is not null`**, which is not merely a size saving. 020
-- states what null means: a row captured before the gateway knew about
-- organizations at all, including a spool frame that drained across the
-- upgrade. No backfill is possible and no per-org query ever wants those rows,
-- so leaving them out of the index makes the exclusion structural rather than
-- something every query has to remember. They remain in the table, and the
-- only honest way to see them is a query that asks for them by name.
create index if not exists requests_org
    on requests (org_id, received_at desc)
    where org_id is not null;

comment on column requests.org_id is
    'Which organization''s traffic this row is. Null means captured before the '
    'gateway knew about organizations; no backfill is possible, so per-org '
    'aggregates exclude those rows rather than assigning them.';
