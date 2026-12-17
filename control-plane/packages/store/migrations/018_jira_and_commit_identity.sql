-- Jira, and the identity a person commits under (docs/internal/artifacts.md §6, §7).

-- An organization's Jira Cloud site: one per organization, reached with a
-- service account's email and API token. The token is sealed under the
-- organization's id with TUNELOOP_CONFIG_KEY, as provider credentials are, and
-- never read back to a browser. Only the control plane reads this, so it is in
-- this ledger beside `org_providers`.
create table if not exists org_jira (
    org_id          text        primary key references organizations (id) on delete cascade,
    -- `https://<site>.atlassian.net`, no trailing slash.
    site_url        text        not null,
    email           text        not null,
    -- Sealed (`{nonce, ciphertext, key_version}`).
    api_token       jsonb       not null,
    set_by          text        references users (id) on delete set null,
    set_at          timestamptz not null default now(),
    -- When the poll's latest pass started: its claim, so two control planes
    -- don't both poll one site, and its schedule (due again an interval later).
    claimed_at      timestamptz,
    -- When the last pass that succeeded started (the next pass re-reads what
    -- changed since), and what went wrong with the latest pass, if anything.
    polled_at       timestamptz,
    poll_error      text
);

-- What a person's commits are matched to them by, in place of their sign-in
-- email: an email, or a GitHub username (which also matches GitHub's noreply
-- addresses and the login GitHub resolves for a commit). Null: the sign-in
-- email. A value with an `@` is an email, stored as typed and trimmed;
-- anything else is a username, stored without a leading `@`.
alter table users add column if not exists commit_identity text;
-- When it was last set or cleared: content match matches that person's PRs
-- again then, since commits under an email nobody claimed credited no one.
alter table users add column if not exists commit_identity_at timestamptz;
