-- An organization's GitHub App, for the repo mirror task mining reads git
-- history from (docs/internal/session-analytics.md, E4: the App and a repo mirror).
--
-- Gateway ledger, as `api_keys` is: the control plane writes it, through
-- GitHub's manifest flow in Settings, and `router mine` reads it. Neither
-- reads it on the request path.
--
-- **One private App per organization**, owned by the organization's GitHub
-- account and installable only there, so a row is one GitHub account. Its
-- secrets are sealed with TUNELOOP_CONFIG_KEY under the organization's id,
-- exactly as provider credentials are, and never read back to a browser.
-- Tokens are minted from the private key when needed and never stored.

create table if not exists org_github (
    org_id          text        primary key,
    app_id          bigint      not null,
    app_slug        text        not null,
    -- The JWT issuer GitHub recommends.
    client_id       text        not null,
    -- The GitHub account that owns the App, and so the only one it installs on.
    owner_login     text        not null,
    owner_type      text        not null,
    -- Sealed (`{nonce, ciphertext, key_version}`). The client secret is kept
    -- for E4, and nothing reads it yet. The webhook secret is null: an App is
    -- registered with no webhook, which E4 adds on its settings page.
    private_key     jsonb       not null,
    client_secret   jsonb       not null,
    webhook_secret  jsonb,
    -- Null until the App is installed, and set only once GitHub confirms the
    -- installation is this App's.
    installation_id bigint,
    installed_at    timestamptz,
    -- Who connected it (`users.id`, control-plane ledger; no foreign key
    -- across the boundary).
    created_by      text        not null,
    created_at      timestamptz not null default now()
);

-- The `state` a manifest flow was started with: GitHub hands it back on the
-- redirect, and it must match the organization and person who started it,
-- within the hour GitHub gives the flow.
create table if not exists github_setups (
    state      text        primary key,
    org_id     text        not null,
    user_id    text        not null,
    created_at timestamptz not null default now()
);
