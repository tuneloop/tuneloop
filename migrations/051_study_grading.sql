-- Grading a study's runs (docs/session-grading.md).
--
-- A kept session's decision list: what the developer chose in the prod
-- session that its outcome should reflect, extracted once by the mining model
-- from the session's conversation when it is prepped, beside its reference.
-- Every run of the session is graded against it.
-- `[{id, turn, decided, made (unprompted | reply)}]`. Null before 051 and on a
-- failed prep.
alter table session_prep add column if not exists decisions jsonb;

comment on column session_prep.decisions is
    'The developer''s decisions in the prod session, [{id, turn, decided, made}]; null before 051 and on a failed '
    'prep. Added by 051.';

-- A study run's grade (`study/grade.py`), as a replay cell's: an `ok` run
-- with no score is ungraded. The grader's spend is kept apart from the
-- simulated user's and the environment agent's (`replay_cost_usd`).
alter table study_runs add column if not exists score real;
alter table study_runs add column if not exists verdict text;
-- The grade's gates and criteria, `[{name, kind, score, weight, passed, detail, informational}]`.
alter table study_runs add column if not exists checks jsonb not null default '[]';
alter table study_runs add column if not exists grade_cost_usd numeric;
