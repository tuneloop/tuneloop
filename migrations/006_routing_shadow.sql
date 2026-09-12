-- What the router would have decided, had it been deciding.
--
-- Shadow mode: every column here is computed from traffic that was served on
-- the model the client asked for, and nothing reads them on the request path.
-- That is deliberate and it is the order the plan sets out -- a real
-- distribution of turn kinds and of cache warmth has to exist before a routing
-- rule is written against one, and the cost-savings figure the product
-- publishes is a counterfactual, which is exactly what these columns are.
--
-- They are computed in the writer rather than on the request path, so they
-- cost a live request nothing. The one thing that buys is also the one caveat:
-- the writer sees exchanges in *completion* order, so a long turn is scored
-- after shorter ones that started later. Within a conversation that cannot
-- happen -- an agent's next call waits for the previous answer -- and across
-- conversations the prefixes differ anyway.

-- `user`, `harness`, `subagent`, `continuation`, `indeterminate`. Null on a
-- request no router would decide: an unmatched route, a count_tokens call, a
-- body that is not a conversation.
alter table requests add column if not exists turn_kind text;

-- Which of the harness's own prompts it was, when turn_kind is `harness`:
-- security_monitor, next_prompt_suggestion, conversation_title,
-- slash_command_echo, quota_probe, harness_thread.
--
-- A column rather than a jsonb field because it is the drift alarm. Several of
-- these are matched on strings the client owns, so a client release that
-- rewords one shows up here as a class emptying out and `user` swelling --
-- which is only visible if it is cheap to group by.
alter table requests add column if not exists harness_prompt_kind text;

-- What the prefix shadow table said before the response arrived: warm, cold,
-- or unmarked. Scoring needs no second column: cache_read_tokens on this same
-- row is what actually happened, so accuracy is a query rather than a replay.
alter table requests add column if not exists cache_warmth text;

-- The prefix size the table predicted, in tokens -- the volume the
-- stay-or-move arithmetic prices a rebuild at. Its error against
-- cache_read_tokens + cache_creation_tokens on the same row is the number to
-- watch: a replay put it at a 1.7% median within a conversation, with a p90 of
-- 39%, and the tail is what would misprice a switch.
alter table requests add column if not exists cache_prefix_tokens bigint;

-- The two questions these exist to answer, both asked by time range: what is
-- the mix of turn kinds, and how often was the cache warm when a decision was
-- taken. Partial, because on captured traffic roughly half of all requests are
-- continuations that carry no decision and would only bloat the index.
create index if not exists requests_turn_kind on requests (turn_kind, received_at desc)
    where turn_kind is not null;
create index if not exists requests_cache_warmth on requests (cache_warmth, received_at desc)
    where cache_warmth is not null;
