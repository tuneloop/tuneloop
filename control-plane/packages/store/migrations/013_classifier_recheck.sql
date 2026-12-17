-- How a turn short of data is classified again.
--
-- docs/internal/classifier-not-enough-data.md §3. A deciding turn whose rule-read signal
-- comes back `not-enough-data` is classified again on every `every`th
-- continuation of the turn, at most `max` times, and decided again once its
-- labels resolve. Always: there is nothing to turn on, because only a turn
-- labelled `not-enough-data` is ever re-run.
--
-- These only move the numbers. Null is the gateway's own (every 2nd, at most
-- 3), and each is compiled into `classifier.recheck` only when set, so a row
-- nobody touched follows the gateway's defaults.
alter table org_routing add column if not exists classifier_recheck_every integer
    check (classifier_recheck_every is null or classifier_recheck_every >= 1);
alter table org_routing add column if not exists classifier_recheck_max integer
    check (classifier_recheck_max is null or classifier_recheck_max >= 1);
