-- An organization's sandbox recipe (docs/internal/sandbox-images.md, AL-283): how its
-- sandbox image is built (`dockerfile`, from the organization's base image as
-- `BASE`) and how each of its repos installs its dependencies at a session's
-- commit (`installs`, a script per repo, which a session snapshot runs in
-- place of its own rules). Written by the recipe agent or saved by a person,
-- each save a new version; a version is built for one provider and base
-- image, then checked: each repo's script run on that repo at `read_at` in a
-- fresh sandbox of the image (`checks`). The latest `ready` version for an
-- organization's provider and base image is the one its snapshots use. The
-- row is its own claim, as a session snapshot's is.
create table if not exists sandbox_recipes (
    org_id      text        not null,
    version     integer     not null,
    dockerfile  text        not null,
    -- {repo: its install script}, repos by their mirror's name (`owner/name`).
    installs    jsonb       not null default '{}',
    -- {repo: the commit the recipe was written from}, each repo's default
    -- branch then: the build's context for the repo, and where it is checked.
    read_at     jsonb       not null default '{}',
    -- 'agent', or the id of the person who saved it.
    written_by  text        not null,
    -- An agent's version: its try at the repos it was asked for (1, then
    -- each new run after a failed build or check); null for a person's.
    round       integer,
    -- The agent's word per repo ({repo: {status, note}}), for the page.
    notes       jsonb,
    provider    text        not null,
    base_image  text        not null,
    status      text        not null default 'queued'
                check (status in ('queued', 'running', 'ready', 'failed')),
    -- The provider's own reference to the image built.
    image_ref   text,
    -- {repo: {ok, log}}: each repo's check, its log's end.
    checks      jsonb,
    error       text,
    attempts    integer     not null default 0,
    claimed_at  timestamptz,
    created_at  timestamptz not null default now(),
    finished_at timestamptz,
    primary key (org_id, version)
);

create index if not exists sandbox_recipes_queued on sandbox_recipes (created_at) where status in ('queued', 'running');

-- What the recipe agent is asked to do (`recipe_job.py`): write for repos the
-- organization's sessions started in that no version covers yet (`repos`, once
-- an import's batch has settled), fix an agent's version whose build or check
-- failed (`failed`, the version and what failed, until its rounds run out), or
-- write again because a person asked (`asked`). One runs at a time per
-- organization; the row is its own claim, as a version's is.
create table if not exists recipe_requests (
    org_id        text        not null,
    id            bigint      generated always as identity,
    reason        text        not null check (reason in ('repos', 'failed', 'asked')),
    repos         jsonb       not null default '[]',
    round         integer     not null default 1,
    -- The version it fixes (`failed`), and what failed there.
    after_version integer,
    failure       text,
    status        text        not null default 'queued'
                  check (status in ('queued', 'running', 'done', 'failed')),
    -- The version it wrote.
    version       integer,
    error         text,
    attempts      integer     not null default 0,
    claimed_at    timestamptz,
    created_at    timestamptz not null default now(),
    finished_at   timestamptz,
    primary key (org_id, id)
);
