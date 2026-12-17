-- Task mining's datasets and the candidate tasks they are mined from
-- (docs/internal/session-analytics.md, E7).
--
-- Gateway ledger, as `sessions` is, because Rust writes them: `router mine`
-- labels a dataset's sessions with the organization's own classifier and
-- segments them (crates/core/src/mine.rs). The control plane creates a dataset
-- and reads all three tables.
--
-- **A dataset is its own job.** There is no queue: a `queued` row is claimed
-- with `for update skip locked` and a lease, as `sessions` is, and a worker
-- whose lease lapsed cannot write. Its status, spend and error are on the row.

create table if not exists datasets (
    org_id            text        not null,
    id                text        not null,
    name              text        not null,
    -- Who asked for it (`users.id`, control-plane ledger; no foreign key
    -- across the boundary, as with `api_keys.user_id`).
    created_by        text        not null,
    -- Tasks asked for. Mining picks sessions until they hold 2.5 times as
    -- many candidates, or none are left.
    size              integer     not null check (size > 0),
    -- Which sessions it may pick: started in [since, until), and run on the
    -- keys of these people when `owners` is not null.
    since             timestamptz,
    until             timestamptz,
    owners            text[],
    status            text        not null default 'queued'
                      check (status in ('queued', 'running', 'ready', 'failed')),
    -- The question its sessions were labelled under, and the segmenter that
    -- cut them; set when mining starts. Its candidates are those both name.
    fingerprint       text,
    segmenter_version integer,
    -- Worker state: the lease, tries so far, and why the last one failed.
    claimed_at        timestamptz,
    attempts          integer     not null default 0,
    error             text,
    -- What labelling its sessions cost, on the organization's classifier.
    spent_usd         double precision not null default 0,
    created_at        timestamptz not null default now(),
    finished_at       timestamptz,
    primary key (org_id, id)
);

-- The claim's scan: what is waiting, oldest first.
create index if not exists datasets_due
    on datasets (created_at)
    where status in ('queued', 'running');

-- The sessions a dataset picked, and when mining was done with each.
create table if not exists dataset_sessions (
    org_id       text        not null,
    dataset_id   text        not null,
    session_id   text        not null,
    picked_at    timestamptz not null default now(),
    -- Labelled and segmented; null while an attempt has it in hand.
    segmented_at timestamptz,
    primary key (org_id, dataset_id, session_id),
    foreign key (org_id, dataset_id) references datasets (org_id, id) on delete cascade
);

-- A session's candidate tasks: a run of a thread's turns with one
-- `task_type`. Kept per session rather than per dataset, so a second dataset
-- that picks the session reuses them under the same question and segmenter.
create table if not exists tr_candidates (
    org_id            text        not null,
    session_id        text        not null,
    -- `main`, or the subagent whose run it is.
    agent_id          text        not null,
    -- The requests that opened its first and last turns: the `requestId` of
    -- user messages on the session document.
    first_request_id  text        not null,
    last_request_id   text        not null,
    turns             integer     not null,
    task_type         text        not null,
    -- Every signal's value for the task: its `task_type`, and for each other
    -- signal the majority of its turns'.
    labels            jsonb       not null,
    -- What the developer asked at its start, to recognise it by.
    first_prompt      text,
    fingerprint       text        not null,
    segmenter_version integer     not null,
    created_at        timestamptz not null default now(),
    primary key (org_id, session_id, fingerprint, segmenter_version, agent_id, first_request_id)
);
