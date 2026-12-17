-- Labels become one jsonb column keyed by signal name (docs/internal/signals.md §9).
--
-- `task_type` and `predicted_complexity` were two typed columns for two
-- dimensions this binary knew. An organization now defines its own signals,
-- and an index cannot be created for a key whose name is not known at
-- migration time -- so keeping typed columns for the seeded pair would build a
-- permanent asymmetry between the platform's guesses and every signal an
-- organization adds. One shape, uniformly, instead.
--
-- **This migration adds and backfills; it drops nothing.** The drop is 024,
-- and it is the one irreversible step in the plan, so it goes last and behind
-- its own check: the distribution over `signals` must read the same counts as
-- the distribution over the columns, row for row, before the columns go.
--
-- The backfill maps the long name away. `predicted_complexity` becomes
-- `signals->>'complexity'`: auto-routing.md §12 chose the long name so a label
-- here and one from `classify-turns.ts` were comparable without a mapping, and
-- that mapping is now one alias in an ad-hoc query -- a smaller cost than a
-- name no user would choose. This undoes a decision with a written reason, on
-- purpose.

alter table requests add column if not exists signals jsonb;
-- Which question produced `signals`: a hash of the signal set and the prompt
-- (signals.md §4). Written going forward only -- it cannot be reconstructed for
-- rows labelled before it existed, which all asked the seed question.
alter table requests add column if not exists classifier_fingerprint text;

alter table classifications add column if not exists signals jsonb;
alter table classifications add column if not exists fingerprint text;

update requests
   set signals = jsonb_strip_nulls(jsonb_build_object(
           'task_type', task_type,
           'complexity', predicted_complexity))
 where signals is null
   and (task_type is not null or predicted_complexity is not null);

update classifications
   set signals = jsonb_strip_nulls(jsonb_build_object(
           'task_type', task_type,
           'complexity', predicted_complexity))
 where signals is null
   and (task_type is not null or predicted_complexity is not null);

-- The two partial indexes 007 and 013 built, as expression indexes. They keep
-- a fast path only because the seed's names are known here, not because the
-- seeded signals are special. 024 drops the originals with their columns.
create index if not exists requests_signals_task_type
    on requests ((signals->>'task_type'), received_at desc)
    where signals ? 'task_type';

create index if not exists requests_signals_complexity
    on requests ((signals->>'complexity'), (signals->>'task_type'), received_at desc)
    where signals ? 'complexity';

-- What every other signal gets instead of a column: `signals @> '{"repo":
-- "acme/api"}'` is indexed. `group by signals->>'repo'` still scans, which is
-- the honest trade -- arbitrary signals are filterable but not cheaply
-- groupable.
create index if not exists requests_signals
    on requests using gin (signals jsonb_path_ops);
