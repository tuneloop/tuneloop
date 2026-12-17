-- The routing pin, recorded without being applied.
--
-- The third shadow column set, and the same discipline as 006 and 007: write
-- down what a router would have had in hand, change nothing about what was
-- served. What these add is the *lineage* half of the decision. 006 recorded
-- what kind of turn a request was and whether its cache was warm; neither says
-- which conversation the answer belongs to, and a routing decision that cannot
-- name the conversation it governs cannot be checked against what actually
-- served the next call.
--
-- These are filled by the capture task, like 006's and unlike 007's: reading
-- and writing a pin is one Redis round trip against a key measured in bytes,
-- not a model call, so it does not risk draining the queue slower than traffic
-- fills it.

-- Whether this lineage already had a decision when the request arrived.
--
-- Three states and not two, which is why it is nullable rather than `not null
-- default false`. True found a pin, false is a real miss -- nothing decided
-- yet, or the last decision expired past the prefix it protected -- and null
-- means the pin table did not answer.
--
-- §8 gives both of the latter the same *action* (`default_tier`) and different
-- reasons (`pin_missed`, `pin_unavailable`); the "treat as warm and hold" row
-- is the cache probe, not this. So they are kept apart for diagnosis rather
-- than for behaviour: a Redis blip and a cold start produce the same routing
-- and completely different conclusions about whether the router is working, and
-- `pin_missed` frequency is the number this exists to make a query rather than
-- a guess.
--
-- CAVEAT, and it limits what this column can answer: null is ALSO written for
-- every row that carries no decision at all -- an unmatched route, a
-- count_tokens call, an unparseable body -- because `RoutingShadow::decide`
-- returns early for those. So null means "no answer recorded", not specifically
-- "Redis failed", and "how often was the pin table unavailable" is NOT
-- queryable from this column alone. A separate state or a `route_reason` value
-- is needed before that question can be asked; see §8.
alter table requests add column if not exists pin_hit boolean;

-- The gateway model id the pin named, when there was one.
--
-- Scored against `model_requested` -- NOT `model_upstream`. Both are on the row
-- and they are different namespaces: the pin stores the gateway id (§3, so a
-- config edit that repoints a provider takes effect), while `model_upstream` is
-- the provider's own name for it. In this corpus 487 of 1,476 rows differ
-- (`bedrock-claude-sonnet-5` vs `us.anthropic.claude-sonnet-5`), so comparing
-- against the wrong one reports 0% agreement for every Bedrock lineage.
--
-- That comparison on the *following* rows of a lineage is R1's exit criterion:
-- the pin at turn N must name the model that actually served turn N+1's
-- continuations. Named traffic has a ground truth -- what really served -- so it
-- validates the lineage key before anything depends on it.
--
-- On a row that itself pins, this holds the *preceding* decision: the read
-- happens before the write, deliberately, so that a request never scores
-- against the pin it is about to leave behind.
alter table requests add column if not exists pin_model text;

-- The harness's own id for the turn, promoted out of the `record` jsonb.
--
-- It has been written on every Codex row since 006 and has been queryable only
-- through jsonb, because `store.rs` pushed four shadow fields and not this one.
-- That makes "how many API calls did this decision govern" -- the horizon, the
-- number the entire expected-value arithmetic multiplies by -- a jsonb scan.
-- Backfilled below rather than left null for historical rows, since the value
-- is already there.
alter table requests add column if not exists turn_id text;

update requests
   set turn_id = record->>'turn_id'
 where turn_id is null
   and record->>'turn_id' is not null;

-- `agent_id` CHANGES MEANING at this migration, and no backfill can fix it.
--
-- It was the raw `x-claude-code-agent-id` header: correct for Claude Code and
-- **null on every Codex row**, so a key built on it would collapse a Codex
-- parent and all its subagents into one pin -- in a session where
-- docs/internal/v0-plan.md records 29 of 32 requests as subagent traffic. From here it
-- is the derived lineage id: Claude Code's header as before, and on Codex the
-- `thread_id` out of `x-codex-turn-metadata`, null when that equals the session
-- (the main thread) so the "null means the developer's own thread" convention
-- holds on both wires.
--
-- Deliberately not `thread_id`'s cousin `agent_name`, which the design
-- document originally called for: the corpus shows it is a path naming a
-- subagent *kind* (`/root/audit_codex_support`), so two concurrent subagents of
-- one kind would derive one id and stomp each other's pins.
--
-- Rows written before this migration have the old meaning. A query spanning it
-- is comparing two different fields, and this comment is the only place that
-- says so.

-- The two questions these exist to answer: how often was a decision already in
-- hand, and -- grouping a lineage's calls -- how many did each decision govern.
-- Partial, because a pin is only read on traffic that carries a decision.
create index if not exists requests_pin_hit on requests (pin_hit, received_at desc)
    where pin_hit is not null;
create index if not exists requests_lineage on requests (session_id, agent_id, received_at)
    where session_id is not null;
