-- Every gateway key belongs to an organization.
--
-- **This migration deletes rows.** It is the one breaking step in the
-- multi-tenant work, and it is breaking because there is nothing to backfill
-- to: no organization is seeded, so an existing key has no org to be given.
-- Inventing one would assert a fact the key was never minted with.
--
-- What is lost is bounded and worth stating plainly. Only hashes were ever
-- stored, so no credential is destroyed -- the keys themselves were already
-- unrecoverable from this table. What goes is the name/prefix mapping for
-- historical keys, which costs `router keys list` its record of who held what.
-- Traffic history is untouched: `requests.key_prefix` is a plain column with
-- no reference here, so what each key did survives the key row.
--
-- **This requires a coordinated cutover.** Every Claude Code and OpenCode
-- config pointed at a gateway whose database this runs against stops
-- authenticating at once, and each has to be re-pointed at a key minted after
-- an organization exists. `ROUTER_API_KEYS` still works and is the bridge
-- across that window; it is deleted in R5, once there is a control plane to
-- mint from.

-- Nullable first, so the column exists before anything has to satisfy it.
alter table api_keys add column if not exists org_id text;

-- The rows that cannot be given an org. A re-run finds nothing, because the
-- next statement makes null unrepresentable.
delete from api_keys where org_id is null;

alter table api_keys alter column org_id set not null;

-- A key may not name an organization that does not exist. Without this a
-- typo'd `--org` mints a working-looking key that the gateway resolves to no
-- config and answers 503 for -- a failure discovered by a developer mid
-- session rather than by the person who made it.
--
-- `on delete cascade`: deleting an organization must not leave keys behind
-- that authenticate as a tenant with no configuration. This is the opposite
-- choice to `requests.org_id`, which has no foreign key at all, and for the
-- opposite reason -- deleting an org must not delete the evidence of what it
-- spent, but it must stop the org's credentials working.
do $$
begin
    if not exists (
        select 1 from pg_constraint
        -- Matched on the table as well as the name, because `conname` is
        -- unique only per table: a second schema in the same database
        -- holding its own copy would otherwise look like this one.
        where conname = 'api_keys_org_id_fkey'
          and conrelid = to_regclass('api_keys')
    ) then
        alter table api_keys
            add constraint api_keys_org_id_fkey
            foreign key (org_id) references organizations (id) on delete cascade;
    end if;
end $$;

create index if not exists api_keys_org on api_keys (org_id);

-- When this key stops working, independent of revocation.
--
-- Null means no expiry, which is every key the CLI mints: `router keys create`
-- has no flag for it and the control plane is what will set one. It lands here
-- rather than in its own migration because it is a column on this table and
-- this is the migration that touches this table.
--
-- Expiry is checked **in process, at request time**, not by the query that
-- loads the set -- see `Store::active_keys`. A key whose expiry passed between
-- two refreshes must stop working immediately rather than 30 seconds later.
alter table api_keys add column if not exists expires_at timestamptz;

comment on column api_keys.org_id is
    'The organization this key authenticates as. Not backfillable: keys that '
    'predated organizations were deleted by 019 rather than assigned one.';
comment on column api_keys.expires_at is
    'Null means no expiry. Enforced in process at request time so expiry is '
    'exact, not at the 30s granularity of the key refresh.';
