-- The organizations the gateway serves.
--
-- Until now tenancy was a string constant: one account, spelled `self-hosted`,
-- threaded through every pin, cache and health key. This is the table that
-- string becomes a row in. A self-hosted deployment is one organization that
-- signed up on its own hardware, not an exemption from having one -- so there
-- is **no seeded row here**, and no migration will ever add one. An
-- organization comes into existence when someone signs up, on a laptop and in
-- the cluster alike, and a gateway with none serves 401 to everything.
--
-- **This table lives in the gateway's migration ledger, not the control
-- plane's, because the gateway reads it.** The split is by reader: whatever
-- the data plane queries is migrated by `router migrate` (an init container on
-- the gateway Deployment), and whatever only the control plane touches --
-- users, sessions, invites, the normalized provider and routing rows -- is
-- migrated by the control plane's own runner against its own ledger table. The
-- control plane depends on this table; it must not create it.
create table if not exists organizations (
    -- Supplied by whoever creates the org, not generated here. The value ends
    -- up in `requests.org_id` and in every pin, cache and health key, so it is
    -- text rather than uuid: those keys are built by string concatenation and
    -- a uuid would only be a uuid on the way in.
    id                    text        primary key,
    name                  text        not null,
    -- The URL-facing name. Unique so two orgs cannot collide in a path; not
    -- the primary key, because a rename must not orphan every pin the org has.
    slug                  text        not null unique,
    -- Which published snapshot this org's gateways should be running.
    --
    -- Nullable, and null is the normal state for a brand-new org: it has been
    -- created but has published nothing. The gateway answers 503 for such an
    -- org rather than treating the absence as a permissive default -- a
    -- never-configured org must be explicitly refusable, not an accidental map
    -- miss. The foreign key that stops this naming a version nobody published
    -- is added in 018, where the table it points at exists.
    active_config_version bigint,
    -- Whether this org still tracks the platform's routing template or has
    -- forked its own copy. Flips to 'forked' on the first edit and never flips
    -- back on its own: an org that has changed a tier ladder has said it wants
    -- that ladder, and silently re-adopting a platform update would re-route
    -- its traffic without anyone asking.
    routing_source        text        not null default 'template'
        check (routing_source in ('template', 'forked')),
    created_at            timestamptz not null default now()
);

comment on table organizations is
    'One row per tenant. No row is ever seeded: self-hosted is an organization '
    'that signed up, not a mode. Migrated by `router migrate` rather than by '
    'the control plane, because the gateway reads it.';
