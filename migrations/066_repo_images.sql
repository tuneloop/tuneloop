-- A sandbox image per repo (docs/internal/sandbox-images.md, AL-289), in place of 065's
-- one image per organization. A study's first step: once its sessions are
-- picked, the recipe agent writes for each of their repos that has no recipe
-- yet, each version is built, and the sessions' preps wait for it. A repo's
-- recipe is a Dockerfile for its image, built from the organization's base
-- image as `BASE`, and the script a session snapshot runs at the session's
-- commit in place of its own rules. Versions of 065's shape covered several
-- repos with one Dockerfile and can't be split by repo, so both tables are
-- made again, empty.
drop table if exists sandbox_recipes;
drop table if exists recipe_requests;

-- A repo's recipe, one row per version, written by the recipe agent or saved
-- by a person. A version is built for one provider and base image; the latest
-- `ready` one for the organization's provider and base image is the one its
-- session snapshots of the repo use. The row is its own claim, as a session
-- snapshot's is.
create table if not exists sandbox_recipes (
    org_id      text        not null,
    -- Its mirror's name (`owner/name`).
    repo        text        not null,
    -- Numbered per repo.
    version     integer     not null,
    dockerfile  text        not null,
    -- The script a session snapshot runs from the root of the repo's checkout.
    install     text        not null,
    -- The commit it was written from, the repo's default branch then: the
    -- build's context for the repo.
    read_at     text        not null,
    -- 'agent', or the id of the person who saved it.
    written_by  text        not null,
    -- An agent's version: its try (1, then 2 after a failed build); null for
    -- a person's.
    round       integer,
    -- The agent's word ({status, note}), for the page.
    note        jsonb,
    provider    text        not null,
    base_image  text        not null,
    status      text        not null default 'queued'
                check (status in ('queued', 'running', 'ready', 'failed')),
    -- The provider's own reference to the image built; the base image itself
    -- when the Dockerfile changes nothing in it.
    image_ref   text,
    error       text,
    attempts    integer     not null default 0,
    claimed_at  timestamptz,
    created_at  timestamptz not null default now(),
    finished_at timestamptz,
    primary key (org_id, repo, version)
);

create index if not exists sandbox_recipes_queued on sandbox_recipes (created_at) where status in ('queued', 'running');

-- What the recipe agent is asked to do (`recipe_job.py`): write for a study's
-- repos that have no recipe (`study`), fix an agent's version whose build
-- failed (`failed`: its one repo, the version and what failed, while its
-- rounds last), or write a repo again because a person asked (`asked`). One
-- runs at a time per organization; the row is its own claim.
create table if not exists recipe_requests (
    org_id        text        not null,
    id            bigint      generated always as identity,
    reason        text        not null check (reason in ('study', 'failed', 'asked')),
    repos         jsonb       not null default '[]',
    round         integer     not null default 1,
    -- The version it fixes (`failed`), and what failed there.
    after_version integer,
    failure       text,
    status        text        not null default 'queued'
                  check (status in ('queued', 'running', 'done', 'failed')),
    error         text,
    attempts      integer     not null default 0,
    claimed_at    timestamptz,
    created_at    timestamptz not null default now(),
    finished_at   timestamptz,
    primary key (org_id, id)
);

-- The repo a kept session's snapshot starts in, as its start resolved when it
-- was picked: what its study asks the recipe agent for, and what its prep
-- waits on. Null for a session picked before 066, whose prep waits on nothing.
alter table study_sessions add column if not exists repo text;
