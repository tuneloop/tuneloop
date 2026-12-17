-- Task drafts (docs/internal/session-analytics.md, E7): what a replay of a task needs
-- beyond its snapshot, as versioned task specs, and the model calls that fill
-- them in.
--
-- Gateway ledger, as 033 is: the control plane writes the mining model and its
-- key into `org_sandbox` from the Benchmarks tab, and the mining service
-- (`mining/`, Python) writes the rest. A draft is claimed with a lease as a
-- snapshot is: there is no queue.

-- The model every mining step asks, and the key it is asked on. The model is a
-- gateway id (`provider/model`) the organization's published configuration
-- serves; the mining service calls it **through the gateway**, on a key the
-- control plane mints for the admin who saved the setup, named "Mining", so
-- its spend shows on Usage beside everyone else's. The raw key is sealed under
-- the organization (`{nonce, ciphertext, key_version}`), as Modal's token is;
-- `mining_key_id` is its `api_keys` row, to revoke it and to tell its requests
-- apart.
alter table org_sandbox add column if not exists mining_model  text;
alter table org_sandbox add column if not exists mining_key_id text;
alter table org_sandbox add column if not exists mining_key    jsonb;

-- The files the task's own calls changed in its checkout, as they stood when
-- the task ended: `{rel: blob}`, for every task type, so a text task's
-- reference can be written from the files it delivered. Text files only, each
-- at most 256 KiB.
alter table tr_snapshots add column if not exists ended jsonb;

-- One draft run of a task: its claim, and what it came to. The specs it wrote
-- are in `tr_task_drafts`.
create table if not exists tr_draft_jobs (
    org_id           text        not null,
    -- The task, hashed from its span and type (another classifier question
    -- can type the same span otherwise, and that is another task): the same
    -- for every snapshot and draft version of it.
    task_key         text        not null,
    -- The drafting code's version: a new one drafts every task again.
    draft_version    integer     not null,
    session_id       text        not null,
    agent_id         text        not null,
    first_request_id text        not null,
    last_request_id  text        not null,
    -- The snapshot it was drafted on (`tr_snapshots.key`).
    snapshot_key     text        not null,
    -- The dataset whose claim it was: its model calls carry it in
    -- `x-tuneloop-dataset`, which is how a dataset's spend is summed from
    -- `requests`.
    dataset_id       text        not null,
    status           text        not null
                     check (status in ('running', 'ok', 'dropped', 'failed')),
    reasons          jsonb       not null default '[]',
    -- Tokens its model calls used, as the responses reported them, over
    -- every try: input counts every input token, cached or not. What they
    -- cost is the gateway's, on `requests`.
    input_tokens     bigint      not null default 0,
    output_tokens    bigint      not null default 0,
    seconds          real,
    claimed_at       timestamptz,
    attempts         integer     not null default 0,
    created_at       timestamptz not null default now(),
    primary key (org_id, task_key, draft_version)
);

-- A task's specs (`mining/src/tuneloop_mining/spec.py`), one row per version.
-- Each stage reads the task's latest and writes the next: `draft` (rules),
-- `curated` (a text reference, by the model). Verify judges a version by its
-- `spec_hash`, and only a version that passed is frozen, so a version is
-- never changed once written. A run that changes nothing writes nothing.
create table if not exists tr_task_drafts (
    org_id         text        not null,
    task_key       text        not null,
    version        integer     not null,
    parent_version integer,
    stage          text        not null check (stage in ('draft', 'curated')),
    spec           jsonb       not null,
    -- The spec's content, hashed, provenance aside.
    spec_hash      text        not null,
    -- `draft v<n>`, or `curate v<n>`.
    produced_by    text        not null,
    -- The gateway model id that wrote it, when one did.
    model          text,
    created_at     timestamptz not null default now(),
    primary key (org_id, task_key, version)
);

create or replace view tr_latest_drafts as
    select distinct on (org_id, task_key) *
    from tr_task_drafts
    order by org_id, task_key, version desc;

-- What the model found about a shell call the rules leave out
-- (`mining/src/tuneloop_mining/outside.py`): did it reach something the
-- replay's sandbox will not have? Per call and classifier version, kept per
-- session so every task and dataset of the session shares it.
create table if not exists tr_call_classes (
    org_id     text        not null,
    session_id text        not null,
    tool_id    text        not null,
    version    integer     not null,
    outside    boolean     not null,
    -- A captured call's kind (`local-db-read`, `db`, `http`, `outside-files`,
    -- ...), or `none`.
    kind       text        not null,
    write      boolean     not null default false,
    -- What it reached, in a few words: "~/.tuneloop/tuneloop.sqlite".
    what       text,
    why        text,
    model      text        not null,
    created_at timestamptz not null default now(),
    primary key (org_id, session_id, tool_id, version)
);

-- Whether a call the rules record changed the system it reached, where the
-- rules cannot tell: it decides which of that system's reads a replay may play
-- back.
create table if not exists tr_call_writes (
    org_id     text        not null,
    session_id text        not null,
    tool_id    text        not null,
    version    integer     not null,
    write      boolean     not null,
    why        text,
    model      text        not null,
    created_at timestamptz not null default now(),
    primary key (org_id, session_id, tool_id, version)
);
