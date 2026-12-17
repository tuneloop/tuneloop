-- Verify, fix and freeze (docs/internal/session-analytics.md, E7): each drafted task is
-- judged, by mechanical checks and then by the organization's mining model in
-- a sandbox started from the task's snapshot; what the judge asks to change is
-- fixed; and a task that passed is frozen into an immutable row that replays,
-- the user simulator, the environment agent and the grader read, and nothing
-- else. A dataset is done once it holds the tasks it asked for.
--
-- Gateway ledger, as 033 and 034 are: the mining service (`mining/`, Python)
-- writes all of it, and the control plane reads datasets' tasks. Each job is
-- its own row, claimed with a lease: there is no queue. Large content (the
-- verifier's conversation, a frozen task's history and recorded calls) is in
-- the gateway's blob store, by sha256.

-- A spec version a fix wrote (`mining/src/tuneloop_mining/fix.py`).
alter table tr_task_drafts drop constraint if exists tr_task_drafts_stage_check;
alter table tr_task_drafts add constraint tr_task_drafts_stage_check
    check (stage in ('draft', 'curated', 'fixed'));

-- `done`: it holds `size` frozen tasks, or every task its sessions gave has
-- come to an end short of that. Claims take only `ready` datasets, so a done
-- one's remaining tasks are left alone.
alter table datasets drop constraint if exists datasets_status_check;
alter table datasets add constraint datasets_status_check
    check (status in ('queued', 'running', 'ready', 'done', 'failed'));
alter table datasets add column if not exists done_at timestamptz;

-- A span the verifier asked for (a trim, split or merge of a main-thread
-- task), as a task of its own. Kept apart from `tr_candidates`, which the
-- segmenter writes again whenever it cuts a session: it removes what it no
-- longer cuts and writes over a candidate with the same first request, which
-- a trim has. A span carries the task it was made from's type, labels and
-- question, so the datasets that held that task hold it.
create table if not exists tr_fix_spans (
    org_id            text        not null,
    -- The span and type, hashed as every task is: session, agent, first and
    -- last request, task type.
    task_key          text        not null,
    session_id        text        not null,
    agent_id          text        not null,
    first_request_id  text        not null,
    last_request_id   text        not null,
    turns             integer     not null,
    task_type         text        not null,
    labels            jsonb       not null,
    fingerprint       text        not null,
    segmenter_version integer     not null,
    -- The task whose verdict it came from (`task_key`), and that verdict's
    -- spec version; the task its line of fixes started from.
    derived_from      text        not null,
    fix_version       integer     not null,
    fix_root          text        not null,
    -- The tasks it replaces: the one it came from, and those a merge covers.
    -- None of them is snapshotted, drafted, judged or frozen again.
    supersedes        text[]      not null,
    -- A text reference carried over: a trim that keeps the task's start keeps
    -- what the developer accepted, with the verifier's edits, rather than
    -- curating it again.
    reference         jsonb,
    created_at        timestamptz not null default now(),
    primary key (org_id, fingerprint, segmenter_version, task_key)
);

-- Every task there is to mine: the segmenter's candidates and the fix spans,
-- less those a span replaced. Every claim reads this; `router mine`'s
-- oversampling still counts `tr_candidates` alone.
create or replace view tr_mining_candidates as
with every_task as (
    select org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type, labels,
           fingerprint, segmenter_version,
           left(encode(sha256(convert_to(concat_ws('|', session_id, agent_id, first_request_id, last_request_id,
                                                   task_type), 'UTF8')), 'hex'), 24) as task_key,
           'labels'::text as origin, null::text as derived_from, null::text as fix_root
    from tr_candidates
    union all
    select org_id, session_id, agent_id, first_request_id, last_request_id, turns, task_type, labels,
           fingerprint, segmenter_version, task_key, 'fix', derived_from, fix_root
    from tr_fix_spans
)
select t.* from every_task t
where not exists (select 1 from tr_fix_spans f
                  where f.org_id = t.org_id and f.fingerprint = t.fingerprint
                    and f.segmenter_version = t.segmenter_version and t.task_key = any(f.supersedes));

-- One judgement of a spec version (`verify.py`, `verify_agent.py`): the
-- mechanical checks, then the verifier's findings, against the sandbox its
-- snapshot starts. The row is its own claim. Only a version judged `pass` is
-- frozen, and only by its `spec_hash`.
create table if not exists tr_verifications (
    org_id         text        not null,
    task_key       text        not null,
    -- The spec version judged (`tr_task_drafts.version`), and its content.
    version        integer     not null,
    spec_hash      text        not null,
    -- The checks' and the verifier's version: a new one judges unfrozen tasks again.
    verify_version integer     not null,
    -- The snapshot it was judged on: what the sandbox started from.
    snapshot_key   text        not null,
    snapshot_ref   text,
    -- The dataset whose claim it was: its model calls carry it in `x-tuneloop-dataset`.
    dataset_id     text        not null,
    status         text        not null check (status in ('running', 'ok', 'failed')),
    -- pending: the mechanical checks passed and the verifier has not answered.
    -- fix: what it asks for is the fixer's (`tr_llm_fixes`).
    verdict        text        check (verdict in ('pending', 'pass', 'fix', 'drop')),
    -- `[{name, ok, severity, detail, data}]`.
    checks         jsonb       not null default '[]',
    -- The verifier's answer: a verdict, evidence and fixes per criterion, and
    -- its own reading of the task's type and complexity, which is recorded and
    -- never applied (the router's labels are the task's slice).
    findings       jsonb       not null default '{}',
    model          text,
    -- `{blob, turns, tool_calls}`: the verifier's conversation.
    session        jsonb,
    reasons        jsonb       not null default '[]',
    input_tokens   bigint      not null default 0,
    output_tokens  bigint      not null default 0,
    seconds        real,
    claimed_at     timestamptz,
    attempts       integer     not null default 0,
    created_at     timestamptz not null default now(),
    primary key (org_id, task_key, version, verify_version)
);

-- One fix (`fix.py`): the verdict it acted on, and what it did. A line of
-- fixes from one task (`fix_root`) gets at most two rounds.
create table if not exists tr_llm_fixes (
    org_id        text        not null,
    task_key      text        not null,
    -- The spec version whose verdict it acted on.
    version       integer     not null,
    spec_hash     text        not null,
    fix_root      text        not null,
    round         integer     not null,
    dataset_id    text        not null,
    status        text        not null check (status in ('running', 'ok', 'failed')),
    -- The verifier's fixes, as it asked for them.
    actions       jsonb       not null default '[]',
    -- `{derived, edits, skipped, notes}`.
    result        jsonb       not null default '{}',
    model         text,
    reasons       jsonb       not null default '[]',
    input_tokens  bigint      not null default 0,
    output_tokens bigint      not null default 0,
    seconds       real,
    claimed_at    timestamptz,
    attempts      integer     not null default 0,
    created_at    timestamptz not null default now(),
    primary key (org_id, task_key, version)
);
create index if not exists tr_llm_fixes_root on tr_llm_fixes (org_id, fix_root);

-- Text a fix changed (the first message, a later user message, a text
-- reference), applied again when the task is drafted again, while what was
-- edited still hashes to `original_sha`; when it does not, the edit is stale
-- and left out. `replay` holds one entry per message it changed.
create table if not exists tr_task_edits (
    org_id       text        not null,
    task_key     text        not null,
    field        text        not null check (field in ('input', 'replay', 'reference')),
    original_sha text        not null,
    value        jsonb       not null,
    -- The fix it came from: `tr_llm_fixes (task_key, version)`, the task's own
    -- or, for a span, the one it was made from.
    fix_key      text        not null,
    fix_version  integer     not null,
    created_at   timestamptz not null default now(),
    primary key (org_id, task_key, field)
);

-- A frozen task (`freeze.py`). `sandbox` is what the replaying agent gets:
-- the snapshot to start from, its first message, the history before it, the
-- folder it starts in. `host` never reaches it: the replay script and the
-- session through the task for the user simulator, the recorded calls with
-- their outputs for the environment agent, the reference for the grader, the
-- verification. The id hashes the task, its spec and its snapshot, so a task
-- fixed or drafted again freezes as a new row beside the old one.
create table if not exists tr_tasks (
    org_id        text        not null,
    id            text        not null,
    task_key      text        not null,
    draft_version integer     not null,
    spec_hash     text        not null,
    session_id    text        not null,
    task_type     text        not null,
    labels        jsonb       not null,
    repo          text        not null,
    spec_version  integer     not null,
    sandbox       jsonb       not null,
    host          jsonb       not null,
    frozen_by     text        not null,
    frozen_at     timestamptz not null default now(),
    primary key (org_id, id)
);
create index if not exists tr_tasks_task on tr_tasks (org_id, task_key, spec_hash);

create or replace function tr_tasks_immutable() returns trigger as $$
begin
    raise exception 'tr_tasks rows are frozen; freeze a new id instead';
end $$ language plpgsql;
drop trigger if exists tr_tasks_immutable on tr_tasks;
create trigger tr_tasks_immutable before update on tr_tasks
    for each row execute function tr_tasks_immutable();

-- A frozen task's short title (`titles.py`), for lists and headings: beside
-- the immutable row, so it can be written again.
create table if not exists tr_task_titles (
    org_id        text        not null,
    task_id       text        not null,
    title         text        not null,
    produced_by   text        not null,
    model         text,
    input_tokens  bigint      not null default 0,
    output_tokens bigint      not null default 0,
    created_at    timestamptz not null default now(),
    primary key (org_id, task_id)
);

-- The frozen tasks a dataset holds, at most its `size`, in the order they
-- were frozen. A task can be in several: two datasets that picked one session
-- share its tasks.
create table if not exists dataset_tasks (
    org_id     text        not null,
    dataset_id text        not null,
    task_id    text        not null,
    added_at   timestamptz not null default now(),
    primary key (org_id, dataset_id, task_id),
    foreign key (org_id, dataset_id) references datasets (org_id, id) on delete cascade
);
