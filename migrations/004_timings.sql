-- Latency, split into the part that is ours and the part that is not.
--
-- `ttft_ms` and `duration_ms` are what the client experienced, and on a coding
-- agent both are dominated by the upstream: a p50 first token of 1.5s on Opus
-- says nothing about the proxy in front of it. So neither could answer the one
-- question a gateway is always asked, and which this product publishes an
-- answer to.
--
-- `dispatch_ms` is everything before the upstream saw the request -- auth, the
-- registry lookup, header hygiene, and on Bedrock the body rewrite and SigV4.
-- `upstream_ttft_ms` is the wait after that. Their sum is `ttft_ms`, so the
-- gateway's own contribution is a subtraction rather than a guess, and it can
-- be stated per transport as §5 requires: a verbatim relay and a Bedrock frame
-- decode are not the same proxy and must not be averaged into one number.
--
-- `classifier_ms` is null on a named model and holds the blocking classifier
-- call on `model: auto`. It is the difference between the two figures the
-- launch post quotes -- with smart routing and without -- which is why it is
-- measured rather than estimated.
--
-- Columns rather than record-only fields, against the rule in 001 that a field
-- graduates once something queries it: these exist *to* be aggregated, and a
-- percentile over jsonb across every row is the query that rule was written to
-- avoid.

alter table requests add column if not exists dispatch_ms      bigint;
alter table requests add column if not exists upstream_ttft_ms bigint;
alter table requests add column if not exists classifier_ms    bigint;

-- Percentiles over a time range, which is the only way these are ever read.
-- Partial: a row that never dispatched has nothing to say about latency, and
-- excluding it keeps the index the size of the traffic that answers.
create index if not exists requests_latency on requests (received_at desc)
    where dispatch_ms is not null;

-- ---------------------------------------------------------------------------
-- Repair: 001 and the writer disagreed on two column names.
--
-- The `wire`/`transport` rename edited 001_init.sql but not `store.rs`, so a
-- database created from migrations had `transport` / `model_transport` while
-- every insert named `upstream` / `model_upstream`. Databases that predate the
-- edit have the old names and work; a fresh one rejected every write with
-- `column "upstream" of relation "requests" does not exist`. Nothing caught it
-- because the dogfooding database was never recreated.
--
-- Settled towards `upstream`, which is what the live data and the writer
-- already use, so this is a no-op wherever traffic has actually been recorded
-- and a repair on a database built from the migration files.
do $$
begin
    if exists (select 1 from information_schema.columns
               where table_name = 'requests' and column_name = 'transport') then
        alter table requests rename column transport to upstream;
    end if;
    if exists (select 1 from information_schema.columns
               where table_name = 'requests' and column_name = 'model_transport') then
        alter table requests rename column model_transport to model_upstream;
    end if;
end $$;
