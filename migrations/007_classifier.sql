-- What the classifier said, on traffic it did not route.
--
-- The second shadow column set, and the same discipline as 006: record the
-- decision, change nothing about what was served. The difference is that the
-- cache columns were free -- pure computation over data already in hand -- and
-- these are not. Each one costs a real call to a real model, which is why the
-- cost of asking is recorded beside the answer.
--
-- These are filled by a worker (`router classify`), not by the gateway. The
-- capture task is a single sequential consumer of a bounded channel, so an
-- await on a ~1s model call there drains the queue slower than traffic fills
-- it and starts dropping traces -- the one failure this whole pipeline is
-- built to avoid. The worker instead polls this table with
-- `for update skip locked`, which is the ordinary Postgres-as-queue idiom: a
-- restart resumes, a failure retries one row rather than a batch, and a second
-- replica can join without coordination.

-- The label. Values are `classify-turns.ts`'s enum, ported verbatim so that
-- results stay comparable with the enterprise store, which is the only
-- external validation available for a field with no ground truth of its own:
-- coding:plan, coding:implement, coding:debug, coding:review, coding:explore,
-- coding:testing, writing:doc, writing:email, writing:summary, other.
--
-- Constrained by structured output at the model, so an off-enum answer is not
-- a case this column has to represent.
alter table requests add column if not exists task_type text;

-- Why there is no label, when there is none.
--
-- `ok`, or an error kind: `no_body`, `not_extractable`, `upstream`, `parse`.
-- Null means the worker has not reached this row yet, which is what the queue
-- index below selects on. Without this a null `task_type` would collapse three
-- different states into one, and a 20% failure rate would read as a shift in
-- the distribution rather than as a broken classifier.
alter table requests add column if not exists classifier_status text;

-- The upstream's own words when `classifier_status` is an error. Same reason
-- `CostAbsent` carries a reason: a failure that does not say why is a failure
-- that gets rediscovered.
alter table requests add column if not exists classifier_error text;

-- Which model answered, as the gateway model id -- not the upstream id, so a
-- re-pointed config is visible as a change here rather than silently folded in.
alter table requests add column if not exists classifier_model text;

-- What asking cost, priced through the same table as everything else.
--
-- docs/internal/v0-plan.md §3 says the published savings figure should net out
-- escalation cost. The classifier is the same kind of charge and is easier to
-- forget, because it does not appear as a request row anywhere -- the worker
-- calls Bedrock directly, off the inbound path, so these calls are invisible to
-- `router stats`. Recording it here is the only place the net figure can come
-- from.
alter table requests add column if not exists classifier_cost_usd double precision;
alter table requests add column if not exists classifier_input_tokens bigint;
alter table requests add column if not exists classifier_output_tokens bigint;

-- `classifier_ms` already exists from 004, where it was defined as the
-- blocking call on an `auto` request. It is reused here for the duration of
-- the shadow call, which is the same measurement taken off the request path.
-- That makes it a fair estimate of what the blocking cost *would* be and NOT
-- yet the "with smart routing" number the launch post publishes -- the gap
-- between the two published figures is only real once the call is on the
-- request path and a client is waiting for it.

-- The queue. Partial, and narrow on purpose: the worker's poll is the only
-- reader, it always asks the same question, and the predicate excludes the
-- ~89% of traffic that carries no decision, so the index stays small enough to
-- stay in cache.
--
-- `received_at` ascending rather than descending, because a queue drains
-- oldest-first: the alternative starves a backlog behind new arrivals forever.
create index if not exists requests_classifier_queue
    on requests (received_at)
    where classifier_status is null and turn_kind in ('user', 'subagent');

-- The distribution query, which is the thing this column set exists to answer.
create index if not exists requests_task_type
    on requests (task_type, received_at desc)
    where task_type is not null;
