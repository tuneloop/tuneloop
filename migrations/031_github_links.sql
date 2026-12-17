-- A setup link: how an organization's admin who cannot register a GitHub App
-- asks someone who can (docs/internal/session-analytics.md, E4). The person it is sent
-- to opens it with no account in this control plane and registers the App
-- for the organization, through the same manifest flow Settings runs.
--
-- Gateway ledger beside `org_github`, which it fills. The token is in the URL
-- handed back once and is kept only as its sha256, as an invite's is
-- (control-plane migrations/003_invites.sql). An organization has at most one
-- link out: making another replaces it. A link is spent when an App is
-- registered through it, lapses after a week, and is refused once an App is
-- connected.

create table if not exists github_links (
    token_hash text        primary key,
    org_id     text        not null,
    -- Who made it (`users.id`), and so whose name the link shows and whose the
    -- App is recorded as connected by.
    created_by text        not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    used_at    timestamptz
);

-- One link per organization, by construction: making another overwrites the
-- row, so two made at once cannot both stay valid.
create unique index if not exists github_links_org on github_links (org_id);

-- A manifest flow started from a link, rather than by someone signed in.
alter table github_setups add column if not exists link_hash text;
