-- What a dollar figure on a request actually is.
--
-- 003 asserted that "a subscription turn has no per-token price at all", and
-- suppressed the figure entirely. That is reversed here, for both kinds of
-- subscription:
--
--   * one whose credential we hold (OpenCode Go), whose limits are denominated
--     in dollars and burn against published per-model rates, and
--   * one the caller forwards (a claude.ai plan), where the list rate is what
--     the same turn would have cost on the API.
--
-- Neither figure is an invention: the model and the tokens are known and the
-- rate is published. Suppressing them made routing savings unmeasurable on
-- exactly the traffic we route, since comparing what ran against what `auto`
-- would have picked needs both priced on one scale.
--
-- What is true is that nobody was invoiced, and that is what `notional`
-- records. A spend total that sums it with metered traffic is neither spend
-- nor usage, which is the mistake this column exists to make impossible.
--
-- So the basis rides alongside the figure rather than replacing it, and is
-- null exactly when `cost_usd` is null: a basis on an absent cost would be a
-- claim about a number that is not there. Distinct from `credential_mode`,
-- which says *whose* credential paid, not how that credential is billed.

alter table requests add column if not exists cost_basis text;

-- Every provider configured before this column existed was metered credit, so
-- the priced rows already written are all invoices. Backfilled rather than
-- defaulted: a default would also stamp a basis onto rows that carry no cost.
--
-- Rows recorded before this change with `cost_absent = 'client_credential'`
-- keep their null cost and are deliberately not backfilled -- pricing them
-- needs their token counts, which is a recompute from the captured bodies
-- rather than something this migration can state. Until that runs, subscription
-- history is under-counted relative to traffic recorded after it.
update requests set cost_basis = 'billed' where cost_usd is not null and cost_basis is null;

-- "what was actually spent" and "what was consumed against a plan" are
-- different questions over the same column, and both are asked by time range.
create index if not exists requests_cost_basis on requests (cost_basis, received_at desc)
    where cost_usd is not null;
