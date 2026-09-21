-- Which organization's traffic this row is.
--
-- The gateway is becoming multi-tenant, and this is the column every per-org
-- question is eventually answered from: usage, spend, and the per-org views the
-- control plane serves. It lands here, ahead of the `organizations` table
-- itself, because it depends on nothing that table provides -- the value is a
-- string the request path already had in hand to build its pin, cache and
-- health keys from, and writing it early means the column is populated for a
-- while before anything needs to read it.
--
-- **No foreign key.** Deliberately, and not just because `organizations` does
-- not exist yet. `requests` is an append-only fact table written by a detached
-- writer that must never fail a capture, and a reference to a row an operator
-- may later delete is a way for the writer to start rejecting traffic history
-- for a reason that has nothing to do with the traffic. Deleting an org must
-- not delete the evidence of what it spent.
--
-- **Null is not a tenant.** Null means the row was captured before the gateway
-- knew about organizations at all -- including a frame that sat in the spool
-- across the upgrade and drained afterwards. No backfill is possible: nothing
-- recorded who those requests belonged to, and there was exactly one account,
-- so inventing one would be asserting a fact the capture never held. Any
-- per-org aggregate has to decide what to do with them explicitly rather than
-- have them silently join one org's total.
alter table requests add column if not exists org_id text;

comment on column requests.org_id is
    'The organization this request authenticated as -- the same tenant its pin, '
    'cache and health keys were built from. Null means captured before the '
    'gateway was multi-tenant (020, 2026-09-17); no backfill is possible. No FK: '
    'deleting an org must not delete its traffic history.';

-- Per-org time-ordered reads, which is the shape every usage view has: one
-- org's rows, newest first, over a window. Partial on the non-null org so the
-- index covers the rows a tenant can actually ask about and does not carry the
-- pre-multi-tenant history, which no per-org query will ever match.
create index if not exists requests_org_received_at
    on requests (org_id, received_at desc)
    where org_id is not null;
