-- Repos imported from a developer's machine, as git bundles (docs/internal/local-session-import.md, piece 6).
--
-- Gateway ledger, as `org_github` is: the control plane writes a row for each
-- repo an import sends (`POST /api/import/repos/bundle`), and the mining worker
-- takes each into the organization's mirror (`mirror.Mirrors.intake`), where
-- the GitHub App's repos are too. Neither reads it on the request path.
--
-- **The bundle is in the blob store, and kept.** A mirror records which
-- bundles it has taken, so one lost since (a new volume) is made again from
-- its rows, oldest first: each bundle builds on the ones before it.
create table if not exists repo_bundles (
    org_id         text        not null,
    id             text        not null,
    -- Whose: the import token's holder, and the token (`api_keys`, kind 'import').
    user_id        text        not null,
    key_id         text        not null,
    -- The machine it came from (the client's machine id). Its refs go under
    -- `refs/imported/<machine>/` in the mirror, so two developers' branches of
    -- one name never overwrite each other's.
    machine_id     text        not null,
    -- The mirror's name (`mirror.repo_of_remote`): `owner/name` on GitHub,
    -- `host/path` elsewhere, `local/<machine>/<folder>` with no remote.
    repo           text        not null,
    -- `origin`'s URL as the client read it; null: the repo has none.
    remote         text,
    default_branch text,
    -- {ref: commit}, as the developer's repo had them: `refs/heads/*`,
    -- `refs/remotes/origin/*`, and `refs/tuneloop/kept/*` for the commits its
    -- reflogs named that no ref reaches (amended, rebased, reset).
    refs           jsonb       not null,
    -- The shallow list of the clone it came from: a shallow clone's bundle
    -- can't be taken without it.
    shallow        text[]      not null default '{}',
    -- The bundle in the blob store, by the sha256 of its bytes; null when
    -- nothing was new, and `refs` alone move.
    blob           text,
    bytes          bigint      not null default 0,
    -- What else the client said: its version, the checkout's folder, what it
    -- left out and why.
    meta           jsonb       not null default '{}',
    received_at    timestamptz not null default now(),

    -- When a mirror first took it. From then the server holds its refs'
    -- commits, which a later import leaves out of its bundle.
    taken_at       timestamptz,
    -- Failed tries, and the last one's reason. One given up on stays out of
    -- every later import's prerequisites, since none of its refs were taken.
    attempts       integer     not null default 0,
    error          text,

    primary key (org_id, id)
);

create index if not exists repo_bundles_repo on repo_bundles (org_id, repo, received_at, id);
