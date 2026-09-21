-- The people who edit an organization's configuration.
--
-- **This migration depends on a table it does not create.** `organizations`
-- belongs to the gateway's ledger, because the gateway reads it; the rule is
-- ownership by reader, and it is what stops a reference from this ledger into
-- one the gateway has not run from failing its migrations. So `router migrate`
-- runs first, always -- in the cluster as an init container, in a test through
-- `applyGatewaySchema`. The foreign key below is the only thing enforcing
-- that, and a database where it has not run fails here with
-- `relation "organizations" does not exist`, which is why the runner checks
-- for the table first and says so in a sentence instead.
create table if not exists users (
    id            text        primary key,
    -- A user belongs to exactly one organization and there is no cross-org
    -- visibility at any role, so this is `not null` and every scoped query
    -- carries `where org_id = $1`. `on delete cascade`: deleting an
    -- organization must not leave accounts that can log in and see nothing.
    org_id        text        not null references organizations (id) on delete cascade,
    -- **Unique across the deployment, not per organization.** Login presents
    -- an email and a password and nothing else, so two rows sharing an
    -- address would make "which account is this" unanswerable without also
    -- asking for an organization at the login form. The cost is real and
    -- stated rather than hidden: one person cannot hold accounts in two
    -- organizations on one address. `TBD.md` carries it.
    email         text        not null unique,
    -- Null until the account is claimed. A `pending` row has been invited and
    -- has no password yet; `verifyPassword` returns false for a null hash
    -- rather than throwing, so such a row fails login cleanly.
    password_hash text,
    name          text,
    -- 'owner'  -- billing, delete the org, transfer ownership
    -- 'admin'  -- providers, routing, keys, invites, members
    -- 'member' -- read config, read own usage; no secrets, no key minting
    role          text        not null default 'member'
        check (role in ('owner', 'admin', 'member')),
    -- 'pending' is invited-but-not-accepted. It is also the suspension state:
    -- `findValidAuthSession` joins on `status = 'active'`, so moving a row off
    -- active cuts every live cookie that user holds at once, without hunting
    -- down session rows.
    status        text        not null default 'pending'
        check (status in ('pending', 'active')),
    created_at    timestamptz not null default now(),
    activated_at  timestamptz
);

-- Every member list, invite check and policy read is scoped to one org.
create index if not exists users_org on users (org_id);

comment on table users is
    'Control-plane accounts, one organization each. Migrated by the control '
    'plane''s own runner against `control_plane_migrations`; `organizations`, '
    'which this references, is migrated by `router migrate`.';
comment on column users.email is
    'Unique deployment-wide, not per org: login presents an email alone.';
