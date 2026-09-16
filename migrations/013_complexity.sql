-- R6: how big the turn is, beside what kind of turn it is.
--
-- The classifier has always answered one question -- `task_type` -- and the
-- routing rules have matched on that alone. `predicted_complexity` is the
-- second half of the same call: `trivial`, `routine`, `substantial` or
-- `open-ended`, the enum the offline processor in tuneloop-enterprise
-- (`classify-turns.ts`) has emitted since version 6. One model call now returns
-- both fields, so this column is written on exactly the rows `task_type` is
-- written on, by both producers, and is null on exactly the rows where that is
-- null.
--
-- **The name.** `predicted_complexity`, not `complexity`, and deliberately so
-- even though `requests` already has `predicted_model` meaning something
-- unrelated -- that one is a *routing* term, what the rules named before the
-- expected-value comparison. The overlap is the price of wire-name fidelity
-- with the offline processor. `task_type` has no ground truth to check against,
-- so agreement between our two producers is the only external check there is,
-- and a field that has to be renamed at the boundary is a field that quietly
-- stops being comparable. Read it as "what the classifier predicted", which is
-- what it says.
--
-- Nothing routes on it on the day this lands. `router.config.yaml` gains no
-- complexity rule until the distribution below has been read; the mechanism
-- ships first so that the first rule can be written from evidence.
--
-- No backfill, and none is possible: the offline queue claims on
-- `classifier_status is null`, so every turn already labelled is never
-- revisited. This column is null for all history and populated from here.
alter table requests add column if not exists predicted_complexity text;

comment on column requests.predicted_complexity is
    'Classifier''s size judgement: trivial | routine | substantial | open-ended. '
    'Unrelated to predicted_model, which is a routing term.';

-- The evidence table gets it too, under 008's rule: the row above is the latest
-- answer, this is every answer. A re-run after a prompt change is only
-- interpretable if the previous call's full answer survives it, and half an
-- answer is not the answer.
alter table classifications add column if not exists predicted_complexity text;

-- The distribution query, which is the thing this column exists to answer and
-- the thing the first complexity rule has to be written from. Mirrors
-- `requests_task_type` (007), and carries `task_type` because the interesting
-- table is the two crossed -- a `coding:implement` that is `trivial` and one
-- that is `open-ended` are the two turns this whole change exists to tell
-- apart.
create index if not exists requests_predicted_complexity
    on requests (predicted_complexity, task_type, received_at desc)
    where predicted_complexity is not null;
