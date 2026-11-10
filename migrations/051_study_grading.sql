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
