-- Cost, and Anthropic's rate-limit state.
--
-- `cost_usd` is nullable on purpose, and `cost_absent` says why whenever it is
-- null. A subscription turn has no per-token price at all, and an unpriced
-- model must never read as free -- LiteLLM's own table comment warns that a
-- missing entry makes spend "silently read as free", which is the trap this
-- column exists to avoid.
--
-- Quota is stored as jsonb under an Anthropic-specific name rather than a
-- generic one. The rolling 5h/7d utilization shape is Anthropic's own; a
-- subscription on another provider will report something else, and a generic
-- column would either corrupt on the first disagreement or force a migration.

alter table requests add column if not exists cost_usd            double precision;
alter table requests add column if not exists cost_absent         text;
alter table requests add column if not exists price_table_version text;
alter table requests add column if not exists credential_mode     text not null default 'provider';
alter table requests add column if not exists anthropic_limits    jsonb;

-- "what did this cost" over a time range, skipping rows that have no answer
create index if not exists requests_cost on requests (received_at desc)
    where cost_usd is not null;

-- the rows whose cost we cannot state, which should be reviewed rather than ignored
create index if not exists requests_cost_absent on requests (cost_absent, received_at desc)
    where cost_absent is not null;

create index if not exists requests_credential_mode on requests (credential_mode, received_at desc);
