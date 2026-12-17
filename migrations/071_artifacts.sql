-- PRs, tickets and what they cost (docs/internal/artifacts.md).
--
-- Enterprise's artifact, block and attribution tables
-- (tuneloop-enterprise/packages/store/migrations 001, 014, 015, 016), with an
-- organization on every row and timestamps as `timestamptz`. The cost queries
-- read them as enterprise's do (`artifactList`, `costPerArtifact`).
--
-- **Gateway ledger, although the gateway reads none of them:** the control
-- plane's analysis loop writes the session side (usage rows, blocks, links
-- from tool calls), its polls write the PR and ticket records, and the mining
-- service writes references and content match. `sessions` is here for the same
-- reason, and `router migrate` is what makes a table exist before either
-- writer starts.
--
-- No foreign key to `sessions`: a session is derived from requests and is
-- rebuilt in place, and each writer replaces its own rows for a session.

-- ---------------------------------------------------------------------------
-- The analysis loop (control plane, docs/internal/artifacts.md §3)
-- ---------------------------------------------------------------------------

-- A session's analysis: beside `sessions`, as `session_titles` is, since the
-- rebuild owns that row. Due when the session's document changed since
-- (`content_hash`), or under an older `version`. The row is also the claim.
create table if not exists session_analysis (
    org_id       text        not null,
    session_id   text        not null,
    version      integer     not null,
    -- `sessions.content_hash` of the document analysed.
    content_hash text,
    claimed_at   timestamptz,
    -- `sessions.content_hash` when it was claimed: what a claim gives up on
    -- after its last attempt, so a document written meanwhile stays due.
    claimed_hash text,
    attempts     integer     not null default 0,
    error        text,
    analyzed_at  timestamptz,
    primary key (org_id, session_id)
);

-- One row per model call in the session: enterprise's `usage_facts`. For a
-- captured session these are its `requests`, so they sum to
-- `sessions.cost_usd`; for an imported one, its document's replies at the
-- import's estimated cost (`estimated`).
create table if not exists usage_facts (
    org_id     text             not null,
    session_id text             not null,
    idx        integer          not null,
    -- `requests.id`; null for an imported session's reply.
    request_id text,
    ts         timestamptz,
    -- The lineage the call was on (`requests.agent_id`); null on the main thread.
    agent_id   text,
    cost_usd   double precision,
    estimated  boolean          not null default false,
    primary key (org_id, session_id, idx)
);

-- Enterprise's deterministic block partition of the main thread
-- (core/blocks.ts `deterministicBlocks`).
create table if not exists blocks (
    org_id        text        not null,
    session_id    text        not null,
    idx           integer     not null,
    start_seq     integer     not null,
    end_seq       integer     not null,
    boundary_kind text        not null,
    ts_start      timestamptz,
    ts_end        timestamptz,
    primary key (org_id, session_id, idx)
);

-- Each usage row's block (`blockMembership.usage`): a total partition.
create table if not exists block_usage (
    org_id     text    not null,
    session_id text    not null,
    usage_idx  integer not null,
    block_idx  integer not null,
    primary key (org_id, session_id, usage_idx)
);

-- Each call's block (`blockMembership.tool`), keyed by the call's id rather
-- than its position, since the mining service maps a reference line's call
-- to its block through it.
create table if not exists block_tool (
    org_id     text    not null,
    session_id text    not null,
    call_id    text    not null,
    block_idx  integer not null,
    primary key (org_id, session_id, call_id)
);

-- ---------------------------------------------------------------------------
-- Artifacts and links
-- ---------------------------------------------------------------------------

-- A PR (`pr:owner/repo:N`) or a Jira ticket (`jira:KEY`). Enterprise's
-- polymorphic `artifacts`, less the kinds this port has no producer for.
create table if not exists artifacts (
    org_id             text             not null,
    id                 text             not null,
    kind               text             not null check (kind in ('pr', 'ticket')),
    -- A PR's `owner/name`; null for a ticket.
    repo               text,
    -- A PR's number, a ticket's key.
    ident              text,
    -- A PR's URL, a ticket's browse URL.
    external_id        text,
    source             text,
    title              text,
    -- A PR's author login, a ticket's assignee.
    owner              text,
    complexity         double precision,
    complexity_basis   text,
    -- open | merged | closed (PR); open | in_progress | done | wont_do (ticket).
    status             text,
    created_at         timestamptz,
    -- A PR's merge, a ticket's resolution.
    completed_at       timestamptz,
    parent_artifact_id text,
    -- A ticket's Jira details (`parseJiraIssue`'s `details`, plus
    -- `source_updated_at`).
    details            jsonb,
    producer           text,
    updated_at         timestamptz      not null default now(),
    primary key (org_id, id)
);
create index if not exists artifacts_kind_completed on artifacts (org_id, kind, completed_at);
create index if not exists artifacts_parent on artifacts (org_id, parent_artifact_id);

-- Session -> artifact. Roles: created | reviewed (tool calls), edited
-- (content match), contributed (a ticket key the session's commits name).
-- Sources: explicit | derived | user. Each producer replaces its own rows.
create table if not exists session_artifacts (
    org_id      text             not null,
    session_id  text             not null,
    artifact_id text             not null,
    role        text             not null,
    source      text,
    confidence  double precision,
    producer    text             not null,
    -- An explicit review's verdict, on its `reviewed` link: approved |
    -- changes_requested | commented. Enterprise kept it as an outcome
    -- (`pr_approved`, `pr_changes_requested`); there is no outcomes table here.
    verdict     text,
    primary key (org_id, session_id, artifact_id, role, producer)
);
create index if not exists session_artifacts_artifact on session_artifacts (org_id, artifact_id);

-- Block -> PR, as each producer claims it: `outcomes-git` (the tool-call
-- fill, and explicit reviews) and `pr-attribution` (content match). Several
-- producers may claim one block; `block_artifacts_resolved` picks the one
-- that counts, so neither writer reconciles.
create table if not exists block_artifacts (
    org_id      text             not null,
    session_id  text             not null,
    block_idx   integer          not null,
    artifact_id text             not null,
    role        text             not null,
    source      text,
    confidence  double precision,
    producer    text             not null,
    primary key (org_id, session_id, block_idx, artifact_id, role, producer)
);
create index if not exists block_artifacts_artifact on block_artifacts (org_id, artifact_id);

-- A PR's tickets: keys its title, head branch or commit messages name
-- (docs/internal/artifacts.md §7). Any number per PR; the first version writes one.
create table if not exists pr_ticket (
    org_id    text not null,
    pr_id     text not null,
    ticket_id text not null,
    -- title | branch | commits
    source    text not null,
    primary key (org_id, pr_id, ticket_id)
);
create index if not exists pr_ticket_ticket on pr_ticket (org_id, ticket_id);

-- The block rows every cost query reads.
--
-- PRs: at most one per block, by enterprise's ranks
-- (`block-reconcile.ts` `prBlockRank`): content match 4, an explicit review
-- 3, enterprise's LLM-derived review 2 (no producer here yet), the tool-call
-- fill 1; a tie goes to the lower PR number.
--
-- Tickets: a ticket's block rows are its PRs' (`pr_ticket`), from every
-- session that worked on them.
create or replace view block_artifacts_resolved as
with ranked as (
    select ba.org_id, ba.session_id, ba.block_idx, ba.artifact_id, ba.role, ba.source, ba.confidence,
           ba.producer,
           row_number() over (
               partition by ba.org_id, ba.session_id, ba.block_idx
               order by case
                            when ba.producer = 'pr-attribution' then 4
                            when ba.producer = 'outcomes-git' and ba.role = 'reviewed' then 3
                            when ba.producer = 'enrich-session' and ba.role = 'reviewed' then 2
                            else 1
                        end desc,
                        case when a.ident ~ '^[0-9]+$' then a.ident::bigint end asc nulls last,
                        ba.artifact_id asc
           ) as n
      from block_artifacts ba
      join artifacts a on a.org_id = ba.org_id and a.id = ba.artifact_id and a.kind = 'pr'
)
select org_id, session_id, block_idx, artifact_id, role, source, confidence, producer
  from ranked
 where n = 1
union all
select r.org_id, r.session_id, r.block_idx, pt.ticket_id, 'contributed', 'derived', null, 'pr-ticket'
  from ranked r
  join pr_ticket pt on pt.org_id = r.org_id and pt.pr_id = r.artifact_id
 where r.n = 1;

-- ---------------------------------------------------------------------------
-- GitHub: the PR record (control plane's poll, docs/internal/artifacts.md §4)
-- ---------------------------------------------------------------------------

-- Enterprise's `pull_requests` (014), filled by polling rather than webhooks.
create table if not exists pull_requests (
    org_id           text        not null,
    repo_owner       text        not null,
    repo_name        text        not null,
    number           integer     not null,
    -- `pr:owner/repo:N`, as the links name it.
    artifact_id      text        not null,
    title            text,
    state            text        not null default 'open' check (state in ('open', 'merged', 'closed')),
    draft            boolean     not null default false,
    author_login     text,
    html_url         text,
    head_ref         text,
    base_ref         text,
    head_sha         text,
    merge_commit_sha text,
    additions        integer,
    deletions        integer,
    changed_files    integer,
    opened_at        timestamptz,
    merged_at        timestamptz,
    closed_at        timestamptz,
    -- GitHub's `updated_at` of the last page applied: an older one never
    -- overwrites a newer.
    updated_at       timestamptz,
    -- When `GET /pulls/{n}` and its commits were last read (for a PR that is
    -- an artifact, or one content match is asked about).
    details_at       timestamptz,
    -- When the poll last read the PR's commits, by our clock (`details_at` is
    -- GitHub's). Content match waits for it, since a PR's committers come from
    -- its commits, and matches the PR again when it moves on.
    commits_read_at  timestamptz,
    primary key (org_id, repo_owner, repo_name, number)
);
create unique index if not exists pull_requests_artifact on pull_requests (org_id, artifact_id);
create index if not exists pull_requests_merged on pull_requests (org_id, merged_at);

-- A PR's commits (`GET /pulls/{n}/commits`): their messages name tickets, and
-- their authors are the PR's committers.
create table if not exists pr_commits (
    org_id          text        not null,
    repo_owner      text        not null,
    repo_name       text        not null,
    number          integer     not null,
    sha             text        not null,
    author_email    text,
    author_login    text,
    committer_email text,
    committer_login text,
    message         text,
    authored_at     timestamptz,
    primary key (org_id, repo_owner, repo_name, number, sha)
);

-- A PR a session named that GitHub answered 404 for (a mis-read number, a
-- deleted PR): not asked about again for 30 days, as `jira_missing_keys`
-- does for tickets, so such ids never take the details reads real PRs need.
create table if not exists github_missing_prs (
    org_id     text        not null,
    repo_owner text        not null,
    repo_name  text        not null,
    number     integer     not null,
    checked_at timestamptz not null default now(),
    primary key (org_id, repo_owner, repo_name, number)
);

-- The repos an organization's installation reaches, and how far each has
-- been polled. A PR in a repo not listed here is not shown.
create table if not exists github_repos (
    org_id     text        not null,
    repo_owner text        not null,
    repo_name  text        not null,
    -- The newest `updated_at` applied from this repo's PR list.
    cursor     timestamptz,
    -- When its PR list was last read through, and what went wrong with the
    -- latest read, if anything.
    polled_at  timestamptz,
    error      text,
    primary key (org_id, repo_owner, repo_name)
);

-- The poll's claim on an organization: when its latest pass started, so two
-- control planes don't both poll it (due again an interval later), and what
-- went wrong with the organization as a whole (its token, its repo list).
create table if not exists github_polls (
    org_id     text        primary key,
    claimed_at timestamptz,
    error      text
);

-- ---------------------------------------------------------------------------
-- Jira (control plane, docs/internal/artifacts.md §7)
-- ---------------------------------------------------------------------------

-- Enterprise's 404 cache (013): a key Jira doesn't know, checked again after
-- 30 days.
create table if not exists jira_missing_keys (
    org_id     text        not null,
    key        text        not null,
    checked_at timestamptz not null default now(),
    primary key (org_id, key)
);

-- ---------------------------------------------------------------------------
-- References for every session (mining service, docs/internal/artifacts.md §5)
-- ---------------------------------------------------------------------------

-- A session's reference, made by the reference-only prep. One row per
-- session, remade in place when the session's document changes or under a
-- new `version` (`REFERENCE_VERSION`). The row is also the claim.
create table if not exists session_references (
    org_id       text        not null,
    session_id   text        not null,
    version      integer     not null,
    -- The study prep's version it was made under (`study/prep.py` VERSION):
    -- a study's prep reuses it only at its own, so a prep that changed how a
    -- reference is made never takes an older one. The reference loop goes by
    -- `version` alone, so a prep change doesn't remake every session's.
    prep_version integer,
    -- `sessions.content_hash` of the document it was made from.
    content_hash text,
    status       text        not null check (status in ('running', 'ok', 'failed', 'skipped')),
    -- As `session_prep.reference` keeps it: patches, flags, summary.
    reference    jsonb,
    -- The step log, in the blob store.
    steps_blob   text,
    why          text,
    error        text,
    attempts     integer     not null default 0,
    claimed_at   timestamptz,
    created_at   timestamptz not null default now(),
    finished_at  timestamptz,
    primary key (org_id, session_id)
);

-- Each changed line of a session's reference, with the step that wrote it:
-- enterprise's `session_authored_lines`, filled from the reference.
create table if not exists session_reference_lines (
    org_id     text        not null,
    session_id text        not null,
    repo_owner text        not null,
    repo_name  text        not null,
    path       text        not null,
    side       text        not null check (side in ('added', 'removed')),
    -- sha256 of the normalized line (`meaningful()`), truncated as
    -- enterprise's is.
    line_hash  text        not null,
    -- Which copy of this line in this file and side it is, from 0.
    nth        integer     not null default 0,
    branch     text,
    -- The step that last wrote it, and that step's call; null when no
    -- authoring step did.
    step       integer,
    call_id    text,
    ts         timestamptz,
    primary key (org_id, session_id, repo_owner, repo_name, path, side, line_hash, nth)
);
create index if not exists session_reference_lines_lookup
    on session_reference_lines (org_id, repo_owner, repo_name, path, line_hash, side);

-- ---------------------------------------------------------------------------
-- Content match (mining service, docs/internal/artifacts.md §6)
-- ---------------------------------------------------------------------------

-- Enterprise's ledger (015): every attributable line of a merged PR, and
-- which session wrote it (null: no session claimed it).
create table if not exists pr_attribution_lines (
    org_id     text        not null,
    repo_owner text        not null,
    repo_name  text        not null,
    number     integer     not null,
    path       text        not null,
    line_hash  text        not null,
    side       text        not null check (side in ('added', 'removed')),
    session_id text,
    user_id    text,
    edit_ts    timestamptz,
    block_idx  integer,
    primary key (org_id, repo_owner, repo_name, number, path, line_hash, side)
);
create index if not exists pr_attribution_lines_line on pr_attribution_lines (org_id, repo_owner, repo_name, path, line_hash);
create index if not exists pr_attribution_lines_session on pr_attribution_lines (org_id, session_id);

-- The per-PR rollup: its AI%. Also the claim on a PR's attribution.
create table if not exists pr_attributions (
    org_id        text        not null,
    repo_owner    text        not null,
    repo_name     text        not null,
    number        integer     not null,
    version       integer     not null,
    computed_at   timestamptz,
    added_total   integer     not null default 0,
    added_ai      integer     not null default 0,
    removed_total integer     not null default 0,
    removed_ai    integer     not null default 0,
    -- A fallback reading of the diff was used.
    degraded      boolean     not null default false,
    claimed_at    timestamptz,
    attempts      integer     not null default 0,
    error         text,
    primary key (org_id, repo_owner, repo_name, number)
);
