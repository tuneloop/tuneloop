-- An organization's harness image (docs/internal/sandbox-images.md, AL-284): every
-- harness a run can use, at the versions the mining service pins, built by the
-- organization's sandbox provider from `replay/harness.Dockerfile` and mounted
-- read-only into each sandbox that runs one. One per organization, provider
-- and `bundle` (the harnesses' versions, their Node's, and the Dockerfile's
-- digest). The row is its own claim, as a session snapshot's is: a run that
-- finds another worker building it waits its turn.
--
-- It replaces the harness layer each session's snapshot had (`replay_images`,
-- 043), which nothing writes or reads any more. That table stays, with the
-- references of the layers already made, for whatever removes old images.
create table if not exists harness_images (
    org_id     text        not null,
    provider   text        not null,
    bundle     text        not null,
    status     text        not null check (status in ('running', 'ok', 'failed')),
    -- The provider's own: a local image id (docker), a Modal image id (modal).
    ref        text,
    error      text,
    attempts   integer     not null default 0,
    claimed_at timestamptz,
    created_at timestamptz not null default now(),
    primary key (org_id, provider, bundle)
);
