-- Which re-run a mid-turn re-decision acted on.
--
-- docs/internal/classifier-not-enough-data.md §4. A turn whose rule-read signal came back
-- `not-enough-data` is classified again on its continuations, and when a re-run
-- resolves it, the next continuation decides again through the same
-- arbitration as any decision. That continuation's row carries its route
-- reason and `predicted_model` like any decision's, and this: the attempt
-- (1 to `classifier.recheck.max`) whose labels it decided on, so a replay can
-- score mid-turn moves apart from the turn's opening decision.
--
-- Null on every other row. The re-runs themselves are not marked here: a
-- continuation whose row carries `classifier_status` is one a re-run rode.
--
-- No backfill: nothing decided mid-turn before this column existed.
alter table requests add column if not exists recheck_attempt integer;

comment on column requests.recheck_attempt is
    'On a continuation that decided again mid-turn: which re-run resolved the '
    'labels it decided on (1 to classifier.recheck.max). Null on every other '
    'row. Added 2026-11-02 (040); no backfill.';
