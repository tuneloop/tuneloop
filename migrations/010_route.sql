-- The routing decision the client was actually served on.
--
-- The first migration in this series that is NOT shadow. 006, 007 and 009
-- record what a router would have done; these three record what it did. That
-- difference is the whole of R2: `model: tuneloop-auto` reaches the request
-- path, is replaced with a real model before the registry is asked, and the
-- substitution is written down here.
--
-- All three are null on named traffic, and that is load-bearing rather than
-- incidental -- `model_requested` keeps whatever the client sent, so
-- "route_model is null" means the client named its own model and
-- "route_model is not null" means the router was consulted. Overwriting
-- `model_requested` with the decision would have been the smaller change and
-- would have made that question unanswerable.

-- Which tier. The tier id rather than its rank, because rank is a position in
-- a config file that can be reordered, and a recorded rank would silently
-- change meaning when it was.
alter table requests add column if not exists route_tier text;

-- The gateway model id the decision chose.
--
-- NOT `model_upstream`, which is on the same row and is the provider's own
-- name: 487 of 1,476 rows in the replay corpus differ (`bedrock-claude-sonnet-5`
-- vs `us.anthropic.claude-sonnet-5`). The gateway id is what a pin stores and
-- what a tier list names, so it is the one that can be compared with either.
alter table requests add column if not exists route_model text;

-- Why this model and not another.
--
-- `default_tier` is the only value R2 writes, because R2 has no other reason:
-- every routed request goes to the default tier by construction. §8 of
-- docs/internal/auto-routing.md is the rest of the table -- `classifier_timeout`,
-- `pin_unavailable`, `pin_missed`, `no_rule`, `target_unresolvable` -- and
-- several of those are failures wearing a 200. A routing decision that fails
-- silently is worse than one that fails loudly, because the symptom is a bill
-- rather than an error, and this column is where the difference is recorded.
--
-- It is also what closes the gap migration 009 names in its own caveat: null
-- `pin_hit` cannot distinguish "Redis did not answer" from "this row carried no
-- decision at all", and `route_reason` is the column that can.
alter table requests add column if not exists route_reason text;

-- SCORING NOTE, and it changes an existing query rather than adding one.
--
-- `scripts/shadow-report.py` scores the pin by `pin_model = model_requested`,
-- which was exactly right while every request named its own model. On a routed
-- request `model_requested` is `tuneloop-auto` and the pin holds a real model,
-- so that comparison reads "differs" on every one of them -- a pin that is
-- working perfectly, reported as a disagreement. The comparison is now against
-- `coalesce(route_model, model_requested)`: what actually served, whoever
-- chose it.

-- How much traffic is routed, and where it landed. Partial, because routed
-- requests are a minority of the table during rollout and the whole point of
-- the index is to keep them cheap to find while they are.
create index if not exists requests_route on requests (route_tier, received_at desc)
    where route_tier is not null;
