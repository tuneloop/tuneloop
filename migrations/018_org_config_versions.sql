-- Published configuration, one immutable row per version per organization.
--
-- `compiled` is the existing `Config` struct as JSON -- the same field names
-- and the same `Provider` / `ModelSpec` / `Routing` / `Classifier` shapes the
-- YAML loader already parses, with the credential sealed instead of naming an
-- environment variable. That is the whole reason the gateway reads a snapshot
-- rather than the normalized rows the control plane edits: `resolve`,
-- `Registry::build`, `check_models` and `routing.check` are reused unchanged,
-- and validation happens once at publish instead of on every request.
--
-- Rows are never updated. A change is a new version, which is what makes
-- rollback one `update organizations set active_config_version = ...` and what
-- lets a replay say which configuration a request was actually served under.
create table if not exists org_config_versions (
    org_id       text        not null references organizations (id) on delete cascade,
    -- Per-org and monotonic, assigned by the control plane at publish. Not a
    -- global sequence: version 7 means the seventh thing this org published,
    -- which is the number a person reading the UI can hold.
    version      bigint      not null,
    compiled     jsonb       not null,
    -- The control plane user who published it. **No foreign key**, because
    -- `users` lives in the control plane's migration ledger and this table
    -- lives in the gateway's; a reference across that boundary would make the
    -- gateway's migrations fail on a database the control plane has not
    -- touched yet. Nullable for the same reason a publish might not have one.
    published_by text,
    published_at timestamptz not null default now(),
    -- Optional human label for the version, shown beside it in the UI.
    label        text,
    primary key (org_id, version)
);

-- The pointer cannot name a version that was never published.
--
-- This is the reason 017 and 018 are separate files that must land together:
-- the reference is circular. `organizations` is created first without the
-- constraint, `org_config_versions` references it, and only then can the
-- composite key point back.
--
-- The composite is deliberate. `(id, active_config_version)` referencing
-- `(org_id, version)` makes it impossible for one org's pointer to name
-- another org's snapshot -- a plain FK on the version number alone would
-- happily let org A serve org B's providers and credentials.
--
-- Default `match simple` semantics mean the constraint is not checked at all
-- when `active_config_version` is null, which is exactly right: a
-- brand-new org has published nothing and has no version to name.
--
-- Wrapped rather than written bare because `alter table ... add constraint`
-- has no `if not exists` form, and every statement in this directory is
-- idempotent on its own -- the migration ledger is about not repeating work,
-- not about correctness.
do $$
begin
    if not exists (
        select 1 from pg_constraint
        -- Matched on the table as well as the name, because `conname` is
        -- unique only per table: a second schema in the same database
        -- holding its own copy would otherwise look like this one.
        where conname = 'organizations_active_config_version_fkey'
          and conrelid = to_regclass('organizations')
    ) then
        alter table organizations
            add constraint organizations_active_config_version_fkey
            foreign key (id, active_config_version)
            references org_config_versions (org_id, version);
    end if;
end $$;

comment on column org_config_versions.compiled is
    'The `Config` struct as JSON, with sealed credentials in place of the '
    '*_env fields. Immutable: a change is a new version.';
