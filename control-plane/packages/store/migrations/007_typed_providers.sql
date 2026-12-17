-- Providers are authored by type: `docs/internal/provider-types-and-catalog.md`.
--
-- A provider row is now a type, an instance name, a credential, a region for
-- Bedrock and which of the type's catalog models to enable. Everything else a
-- provider used to spell out -- wire, transport, base URL, billing, price list,
-- and every model's upstream id and capability flags -- is the type's, read
-- from `crates/core/data/providers.json` by the gateway's compiler at publish.
-- The columns that held them are dropped rather than left to drift: a column
-- nothing writes is one somebody later reads.
--
-- **Untyped rows are deleted.** Every organization that had them was a
-- development one, and recognising a type from a row is a job for the catalog
-- (`crates/core/src/convert.rs`), which SQL cannot reach. Re-import the
-- configuration and the import tool converts it. Nothing else goes: the
-- published snapshots in `org_config_versions` keep serving until the next
-- publish, and the routing rows, keys and captured requests are untouched.
-- Tier options that still name a bare id are refused at publish, naming the
-- tier, until they name a `provider/model` id.
alter table org_providers add column if not exists provider_type text;

delete from org_providers where provider_type is null;

alter table org_providers alter column provider_type set not null;

alter table org_providers
    drop column if exists wire,
    drop column if exists transport,
    drop column if exists base_url,
    drop column if exists allow_client_credential,
    drop column if exists strip_path_prefix,
    drop column if exists optional,
    drop column if exists billing,
    drop column if exists price_list;

-- A model row is a catalog id enabled on a provider, and nothing else: the
-- catalog declares its capabilities once, for every provider serving it.
alter table org_provider_models
    drop column if exists upstream_id,
    drop column if exists context_1m,
    drop column if exists supports_effort,
    drop column if exists supports_adaptive_thinking,
    drop column if exists supports_native_structured_output,
    drop column if exists supports_mid_conversation_system,
    drop column if exists reasoning_effort_levels,
    drop column if exists max_input_tokens;

-- Hand-written bare aliases: `aliases:` in the document. The compiler derives
-- an alias for every enabled catalog id on its own; a row here replaces the
-- generated one of the same id wholesale, or adds a bare name no catalog uses.
-- Authored by importing YAML, same shape as `tiers:`.
create table if not exists org_aliases (
    id         text    primary key,
    org_id     text    not null references organizations (id) on delete cascade,
    -- The bare name. The validator refuses one containing `/`, which would
    -- shadow a namespaced id.
    alias_id   text    not null,
    context_1m boolean not null default false,
    position   integer not null default 0,
    unique (org_id, alias_id)
);

create index if not exists org_aliases_org on org_aliases (org_id, position);

create table if not exists org_alias_options (
    id       text    primary key,
    alias_id text    not null references org_aliases (id) on delete cascade,
    -- A namespaced id, `provider/model`. Tried in position order.
    model    text    not null,
    position integer not null default 0,
    unique (alias_id, model)
);

-- `routing.bare_alias_fallback`: which further providers a generated alias may
-- fall to after its owner. Its own row rather than a column on `org_routing`,
-- because an organization that has not turned auto-routing on still has bare
-- names, and `org_routing` exists only for one that has.
create table if not exists org_alias_settings (
    org_id              text primary key references organizations (id) on delete cascade,
    bare_alias_fallback text not null default 'none'
        check (bare_alias_fallback in ('none', 'same_billing', 'any'))
);
