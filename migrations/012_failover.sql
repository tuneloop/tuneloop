-- R9: what the attempt that refused cost, on the row of the one that served.
--
-- A failover produces **one** row, naming the model that answered. That is a
-- choice, and these two columns are the price of it: without them the row is
-- indistinguishable from a request that was routed to the sibling in the first
-- place, and tier-fallback.md §8's rule -- a routing decision that fails
-- silently is worse than one that fails loudly -- would be broken by the
-- feature meant to serve it.
--
-- Two rows was the alternative, and §4.4 rejects it: the operator would have to
-- join them to answer "what did this request cost", and every existing query
-- over `requests` would start double-counting routed traffic the moment an
-- upstream had a bad hour.
--
-- Read them beside the two columns that already say what happened:
--
--   route_reason = 'fell_back_in_tier'   something stepped off the target
--   predicted_model                      the option it stepped off
--   failover_status                      what that option answered
--   failover_ms                          what asking it cost
--
-- `predicted_model` carries the *who* for free, because a fallback sets it to
-- the option it stepped over (011's "non-null and different means something
-- held it" now has a second case, and `route_reason` still says which).

-- A share of `dispatch_ms`, never a sibling of it -- the refused round trip
-- happened before the serving request reached the wire, the same way the
-- classifier's wait does, so `dispatch_ms + upstream_ttft_ms = ttft_ms` still
-- holds. Charging it to `upstream_ttft_ms` instead would keep the identity and
-- report the model that answered as slow, which is the reading that sends
-- someone hunting a latency regression in the wrong provider.
alter table requests add column if not exists failover_ms bigint;

-- What the refused attempt answered: 429, 529, 503, or 502 for an upstream we
-- never reached. `health::worth_avoiding` is the closed set, and it is the same
-- predicate that decided to retry -- so a status outside it appearing here
-- would mean the two had drifted.
--
-- Worth its own column rather than being inferred from `failover_ms` being
-- non-null: a rate limit and an outage call for different actions, and telling
-- them apart is most of what an operator wants from this row.
alter table requests add column if not exists failover_status int;

-- Partial, on the thing being studied. Failovers should be rare -- the health
-- memo means the *first* request pays and the rest route around at decision
-- time -- so an index the size of the traffic would be almost entirely the
-- rows this question is not about.
create index if not exists requests_failover
    on requests (received_at desc)
    where failover_ms is not null;
