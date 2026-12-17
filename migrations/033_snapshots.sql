-- Task snapshots (docs/internal/session-analytics.md, E5): how an organization runs its
-- sandboxes, each session's snapshot, and each task's.
--
-- Gateway ledger, as `org_github` is: the control plane writes `org_sandbox`
-- from the Benchmarks tab, and the mining service (`mining/`, Python) writes
-- the snapshots and reads all three. A snapshot is a row, claimed with a lease
-- as a dataset is: there is no queue.

create table if not exists org_sandbox (
    org_id             text        primary key,
    -- One the deployment offers (`kubernetes`, `docker`), or `modal`, which
    -- needs only the organization's own token.
    provider           text        not null
                       check (provider in ('kubernetes', 'docker', 'modal')),
    -- Modal's token: its id as Modal shows it, its secret sealed
    -- (`{nonce, ciphertext, key_version}`, AAD the organization id).
    modal_token_id     text,
    modal_token_secret jsonb,
    -- An image of the organization's own to start sessions from; none means
    -- the deployment's.
    base_image         text,
    -- Sandboxes running at once, for this organization.
    max_sandboxes      integer     not null default 4
                       check (max_sandboxes between 1 and 100),
    -- The mining service's last check that the provider answers: when, and
    -- what failed (none when it worked).
    checked_at         timestamptz,
    check_error        text,
    -- `users.id`, control-plane ledger.
    updated_by         text        not null,
    updated_at         timestamptz not null default now(),
    check (provider <> 'modal' or (modal_token_id is not null and modal_token_secret is not null))
);

-- A session's snapshot: its repos at the session's start commit, with their
-- history as of then and their dependencies installed. Every task of the
-- session starts from it.
create table if not exists tr_session_snapshots (
    org_id     text        not null,
    -- What it is made from, hashed: the provider (and Modal token), the base
    -- image, each checkout's path, repo and commit, and the recipe's
    -- version. Two sessions that start the same way share one.
    key        text        not null,
    session_id text        not null,
    provider   text        not null,
    status     text        not null check (status in ('running', 'ok', 'failed')),
    -- The provider's own: an image reference, or a Modal image id.
    ref        text,
    -- `[{path, repo, commit}]`: where each checkout is, and at which commit.
    checkouts  jsonb       not null default '[]',
    reasons    jsonb       not null default '[]',
    seconds    real,
    -- Worker state: the lease and tries so far.
    claimed_at timestamptz,
    attempts   integer     not null default 0,
    created_at timestamptz not null default now(),
    primary key (org_id, key)
);

-- A task's snapshot: its session replayed up to the task's first call, and
-- what the task's own calls changed after.
create table if not exists tr_snapshots (
    org_id           text        not null,
    -- What it is made from, hashed: the candidate's span and type, the
    -- provider (and Modal token) it is made with, and the planner's version.
    -- A provider's snapshot is no use to another, so a switch makes new ones.
    key              text        not null,
    session_id       text        not null,
    agent_id         text        not null,
    first_request_id text        not null,
    last_request_id  text        not null,
    -- The claimed candidate's: which gates its verdict runs.
    task_type        text        not null,
    session_key      text,
    provider         text        not null,
    status           text        not null
                     check (status in ('running', 'ok', 'dropped', 'failed')),
    ref              text,
    -- Why it was dropped or failed: the gates' reasons.
    reasons          jsonb       not null default '[]',
    -- The starting state against each checkout's start commit:
    -- `{checkouts: {path: {files: {rel: blob}, deleted, base}}, outside: {path: blob}, cwd}`.
    -- Blobs are the gateway's blob store's (sha256, zstd).
    state            jsonb,
    -- A code task's reference: `{patch_blob, files, evidence, diffstat}`.
    reference        jsonb,
    -- What the replay did: steps by kind and status, divergences, timings.
    summary          jsonb,
    version          integer     not null,
    seconds          real,
    claimed_at       timestamptz,
    attempts         integer     not null default 0,
    created_at       timestamptz not null default now(),
    primary key (org_id, key)
);

-- A candidate's snapshot, by the candidate's own columns.
create index if not exists tr_snapshots_candidate
    on tr_snapshots (org_id, session_id, agent_id, first_request_id);
