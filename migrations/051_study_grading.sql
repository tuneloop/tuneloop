-- Grading a study's runs (docs/internal/session-grading.md).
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

-- A study is judged once its runs have all ended, then rated: selecting →
-- running → judging → done (docs/internal/session-grading.md, "The pairwise judge").
alter table studies drop constraint if exists studies_status_check;
alter table studies add constraint studies_status_check
    check (status in ('selecting', 'running', 'judging', 'done', 'failed', 'cancelled'));
-- When its ratings were last written (`replay_ratings`, pool `study:<id>`).
alter table studies add column if not exists rated_at timestamptz;

-- Two configs' runs of one session, judged side by side, as a replay run's
-- comparisons are (`replay_comparisons`), keyed by study runs instead of
-- cells. A side is its run's config.
create table if not exists study_comparisons (
    org_id        text        not null,
    id            text        not null,
    study_id      text        not null,
    session_id    text        not null,
    run_a         text        not null,
    run_b         text        not null,
    -- The configs of run_a and run_b: what a rating keys.
    side_a        text        not null,
    side_b        text        not null,
    judge_model   text        not null,
    -- The judge's prompt for the rubric, hashed: a changed rule starts new comparisons.
    judge_version text        not null,
    rubric        text,
    status        text        not null default 'queued'
                  check (status in ('queued', 'running', 'ok', 'error', 'cancelled')),
    -- A_clearly | A_slightly | tie | B_slightly | B_clearly
    preference    text,
    -- `{criterion: {preference, evidence}}`, and the judge's few sentences on what decided it.
    criteria      jsonb,
    analysis      text,
    error         text,
    -- Summed from `requests` by the header the judge's calls carry.
    cost_usd      numeric,
    turns         integer,
    -- What it keeps in the blob store, by name: `{session, judge}`, and the
    -- notes on any side whose patches did not all apply (`patch_notes`).
    blobs         jsonb       not null default '{}',
    detail        jsonb       not null default '{}',
    attempts      integer     not null default 0,
    claimed_at    timestamptz,
    created_at    timestamptz not null default now(),
    finished_at   timestamptz,
    primary key (org_id, id),
    unique (org_id, run_a, run_b, judge_model, judge_version),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade,
    foreign key (org_id, run_a) references study_runs (org_id, id) on delete cascade,
    foreign key (org_id, run_b) references study_runs (org_id, id) on delete cascade
);
create index if not exists study_comparisons_live on study_comparisons (org_id, study_id)
    where status in ('queued', 'running');
create index if not exists study_comparisons_runs on study_comparisons (org_id, run_a, run_b);
