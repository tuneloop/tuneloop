-- Whether, and how, a turn short of data is classified again.
--
-- docs/classifier-not-enough-data.md §3. A deciding turn whose rule-read signal
-- comes back `not-enough-data` is classified again on every `every`th
-- continuation of the turn, at most `max` times, and the turn is decided again
-- once its labels resolve. Compiled as `classifier.recheck: {every, max}`.
--
-- Null is off, which is what every row written before these columns means:
-- the gateway reads an absent `recheck` as no re-runs. Both or neither; the
-- form sets them together.
alter table org_routing add column if not exists classifier_recheck_every integer
    check (classifier_recheck_every is null or classifier_recheck_every >= 1);
alter table org_routing add column if not exists classifier_recheck_max integer
    check (classifier_recheck_max is null or classifier_recheck_max >= 1);
