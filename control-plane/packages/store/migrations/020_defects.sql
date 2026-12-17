-- AI defect rate (docs/internal/metrics.md §6): enterprise's `defects` (019, 022, 023),
-- one row per closed Jira Bug, carrying the chain the metric reads: the fix
-- PR that closed it and the origin, the PR (or bare commit) that last wrote
-- the lines the fix removed, found by blaming the fix. With an organization
-- on every row, timestamps as `timestamptz` and JSON as `jsonb`.
--
-- A table rather than a view over the ledger, as there: the chain is built
-- by a job that reads GitHub's blame, which doesn't belong in a read path.
-- Each ticket's row is written whole, so a re-trace converges.
--
-- Ticket facts are kept here rather than joined from `artifacts`: the sweep
-- finds bugs no session ever named, and those have no artifact row.
create table if not exists defects (
    org_id             text        not null references organizations (id) on delete cascade,
    -- Uppercase Jira key, e.g. 'AL-166'.
    ticket_key         text        not null,
    ticket_title       text,
    ticket_priority    text,
    -- Jira's own clock: `created` and `resolutiondate`.
    ticket_created_at  timestamptz,
    ticket_closed_at   timestamptz,

    -- How far the chain got. linked: a fix PR and an origin; untraced: a fix
    -- PR, but no origin cleared the gate; unlinked: no fix PR at all. The last
    -- two are shown, and never counted in the rate.
    status             text        not null check (status in ('linked', 'untraced', 'unlinked')),

    -- The merged PR that closed the ticket; null when unlinked.
    fix_repo_owner     text,
    fix_repo_name      text,
    fix_number         integer,
    fix_title          text,
    fix_url            text,
    fix_merged_at      timestamptz,
    -- The session that wrote most of its lines, and its person (no foreign
    -- keys: sessions are rebuilt in place, and users live in this ledger but
    -- a row should outlive a deleted one).
    fix_session_id     text,
    fix_user_id        text,

    -- The origin; null unless linked.
    origin_repo_owner  text,
    origin_repo_name   text,
    origin_number      integer,
    origin_title       text,
    origin_url         text,
    origin_merged_at   timestamptz,
    origin_session_id  text,
    origin_user_id     text,
    -- traced: the blame cleared the concentration gate; inferred: an LLM
    -- picked it (not written here yet: docs/internal/metrics.md §6).
    origin_source      text        check (origin_source in ('traced', 'inferred')),
    -- Which arm decided it: gate | agent | none | no-blame.
    origin_resolver    text        check (origin_resolver in ('gate', 'agent', 'none', 'no-blame')),
    -- pr, or a bare commit no PR carried (an initial commit, a direct push).
    origin_kind        text        check (origin_kind in ('pr', 'commit')),
    origin_commit_sha  text,
    origin_commit_date timestamptz,
    -- The commit message's first line.
    origin_commit_msg  text,
    -- The origin session's source, kept as the row was computed.
    origin_harness     text,
    -- A session wrote most of the origin's blamed lines.
    ai_introduced      boolean     not null default false,

    -- The fix's removed lines that blamed to the origin, and the evidence
    -- (`OriginCandidate[]`): the origin's introduced lines and the fix's diff.
    traced_lines       integer     not null default 0,
    origin_candidates  jsonb       not null default '[]',

    -- In days. latent: origin merged -> ticket created (the lookback W reads
    -- it). time_to_fix: ticket created -> fix merged.
    latent_days        integer,
    time_to_fix_days   integer,

    -- The LLM's verdict and insight, as enterprise's; null until that layer.
    llm_verdict        jsonb,
    llm_insight        jsonb,

    created_at         timestamptz not null default now(),
    updated_at         timestamptz not null default now(),
    primary key (org_id, ticket_key)
);
create index if not exists defects_origin_merged on defects (org_id, origin_merged_at);

-- Closed bugs waiting to be traced. The sweep finds them; the tracer takes a
-- few each pass, so one sweep's backlog doesn't hold a pass for hours, and a
-- failed trace is retried.
create table if not exists defect_queue (
    org_id      text        not null references organizations (id) on delete cascade,
    ticket_key  text        not null,
    queued_at   timestamptz not null default now(),
    attempts    integer     not null default 0,
    -- When it was last tried, and what went wrong.
    tried_at    timestamptz,
    error       text,
    primary key (org_id, ticket_key)
);

-- Each organization's sweep for closed bugs, claimed as a row as the Jira
-- poll is: one is due when its last pass started an interval ago.
create table if not exists org_defect_sweeps (
    org_id     text        primary key references organizations (id) on delete cascade,
    claimed_at timestamptz,
    -- When the last pass that succeeded started; the next sweep reads what
    -- changed since, with a margin. Null: none yet, so the first reads 90 days.
    swept_at   timestamptz,
    error      text
);
