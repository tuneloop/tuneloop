-- Studies (docs/studies.md): a routing rule with candidate models, expanded
-- into routing drafts, run over whole sessions the rule touches.
--
-- Gateway ledger, as datasets and replay runs are: the control plane creates
-- a study, its configs and its drafts in one transaction, and the mining
-- service picks its sessions, preps them and runs them, claiming each piece
-- with a lease. There is no queue: the rows are the work.

-- A study: the rule as authored, its baseline, how many sessions it wants and
-- from when, and the settings its runs take.
create table if not exists studies (
    org_id          text        not null,
    id              text        not null,
    label           text        not null,
    -- {rules: [{match: {signal: [value]}, candidates: [model]}], default: [model] | null}
    rule            jsonb       not null,
    -- The published routing when the study was made, frozen as a draft. Every
    -- config is compared with it when sessions are picked.
    base_draft_id   text        not null,
    -- Null: the base is the baseline. Otherwise the one model the baseline runs.
    baseline_model  text,
    sessions_wanted integer     not null check (sessions_wanted > 0),
    -- On sessions.started_at, as tr_mineable_sessions takes them.
    since           timestamptz,
    until           timestamptz,
    -- {parallel, grader, simulator, environment}: a replay run's, without effort.
    settings        jsonb       not null,
    -- selecting → running → done; failed; cancelled. `running` once its
    -- sessions are picked, though runs start as each is kept.
    status          text        not null default 'selecting'
                    check (status in ('selecting', 'running', 'done', 'failed', 'cancelled')),
    -- Why it holds fewer sessions than it wanted: its range ran out.
    short_reason    text,
    error           text,
    -- What labelling the picked sessions spent: `router labels`' spent_usd, summed.
    select_cost_usd numeric     not null default 0,
    -- The picking's lease.
    attempts        integer     not null default 0,
    claimed_at      timestamptz,
    -- `users.id`, control-plane ledger; no foreign key across the boundary.
    created_by      text        not null,
    created_at      timestamptz not null default now(),
    finished_at     timestamptz,
    primary key (org_id, id),
    foreign key (org_id, base_draft_id) references routing_drafts (org_id, id)
);
create index if not exists studies_live on studies (org_id, created_at desc);

-- What a study runs: the baseline and each combination of its candidates.
create table if not exists study_configs (
    org_id   text not null,
    study_id text not null,
    id       text not null,
    role     text not null check (role in ('baseline', 'candidate')),
    -- Exactly one: a draft, or the one-model baseline's model.
    draft_id text,
    model    text,
    -- {rules: [model per entry, in order], default: model | null}. Null for the baseline.
    choice   jsonb,
    label    text not null,
    position integer not null,
    primary key (org_id, study_id, id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade,
    foreign key (org_id, draft_id) references routing_drafts (org_id, id),
    check ((draft_id is null) <> (model is null))
);

-- Every session a study picked, kept or not, so that none is picked twice;
-- and, for a kept one, its prep: the session snapshot and the halves its
-- runs read, made by the mining worker.
create table if not exists study_sessions (
    org_id         text        not null,
    study_id       text        not null,
    session_id     text        not null,
    -- Null until labelled.
    kept           boolean,
    -- Why it wasn't kept: the rule changes none of its turns, or its start
    -- would not resolve.
    dropped        text,
    turns          integer,
    touched        integer,
    picked_at      timestamptz not null default now(),
    labelled_at    timestamptz,
    -- A kept session's prep: queued → running → ok | failed.
    prep           text        check (prep in ('queued', 'running', 'ok', 'failed')),
    prep_error     text,
    prep_attempts  integer     not null default 0,
    prep_claimed_at timestamptz,
    -- The session_prep row its runs read, once made.
    prep_version   integer,
    primary key (org_id, study_id, session_id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade
);
create index if not exists study_sessions_prep on study_sessions (org_id, study_id) where prep in ('queued', 'running');

-- A session's prep (`draft.draft` over its main thread, against its session
-- snapshot): the two halves a run reads, as a frozen task's are
-- (`replay/task.py`). Made once, for every study that runs the session.
create table if not exists session_prep (
    org_id       text        not null,
    session_id   text        not null,
    version      integer     not null,
    -- tr_session_snapshots.key: the start it was drafted against.
    snapshot_key text        not null,
    sandbox      jsonb       not null,
    host         jsonb       not null,
    created_at   timestamptz not null default now(),
    primary key (org_id, session_id, version)
);

-- One session run under one config, and what came of it: a cell's columns,
-- without a task. Its calls carry `x-tuneloop-replay-cell: <id>/<part>`, as a
-- cell's do, so its costs are sums of `requests`.
create table if not exists study_runs (
    org_id          text        not null,
    id              text        not null,
    study_id        text        not null,
    session_id      text        not null,
    config_id       text        not null,
    -- The session's own (`sessions.source`).
    harness         text        not null check (harness in ('claude-code', 'codex', 'opencode', 'pi')),
    status          text        not null default 'queued'
                    check (status in ('queued', 'running', 'ok', 'error', 'cancelled')),
    stopped_reason  text,
    seconds         real,
    agent_cost_usd  numeric,
    replay_cost_usd numeric,
    detail          jsonb       not null default '{}',
    blobs           jsonb       not null default '{}',
    error           text,
    attempts        integer     not null default 0,
    claimed_at      timestamptz,
    created_at      timestamptz not null default now(),
    started_at      timestamptz,
    finished_at     timestamptz,
    primary key (org_id, id),
    unique (org_id, study_id, session_id, config_id),
    foreign key (org_id, study_id) references studies (org_id, id) on delete cascade,
    foreign key (org_id, study_id, config_id) references study_configs (org_id, study_id, id),
    foreign key (org_id, study_id, session_id) references study_sessions (org_id, study_id, session_id)
);
create index if not exists study_runs_live on study_runs (org_id, study_id) where status in ('queued', 'running');
