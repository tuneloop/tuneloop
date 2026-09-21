-- The editing surface for providers and their models.
--
-- **The gateway never reads these.** It reads a compiled snapshot from
-- `org_config_versions`; this is where foreign keys, uniqueness and "rename
-- this provider" belong. The split is what lets a publish be validated once
-- rather than on every request, and what lets one organization's bad edit sit
-- in a draft instead of taking a process down.
create table if not exists org_providers (
    id                      text        primary key,
    org_id                  text        not null references organizations (id) on delete cascade,
    -- The `id` this provider carries in the compiled document. Named
    -- `provider_key` here because `id` is this row's own key: the two are
    -- different identities and a rename changes one of them.
    provider_key            text        not null,
    wire                    text        not null,
    transport               text        not null default 'http',
    -- Optional for the bedrock transport, where the gateway derives it from
    -- the region. The validator refuses the combination that leaves neither.
    base_url                text,
    region                  text,
    -- A `SealedCredential`, exactly as `crates/core/src/config.rs` spells it:
    -- `{kind, ...}` with AES-256-GCM material inside. **Null until C2**, which
    -- is the milestone that seals. A provider with no credential is not a
    -- placeholder, though -- unmarked it is a local model server needing no
    -- authentication, which is a configuration the gateway serves.
    --
    -- jsonb rather than columns for the one thing in this schema that is
    -- deliberately opaque: nothing here reads inside it, and the shape differs
    -- per kind (an AWS triple is three blobs, an API key is one).
    credential              jsonb,
    allow_client_credential boolean     not null default false,
    strip_path_prefix       text,
    -- Marked `optional`, an absent credential means "this account is switched
    -- off" and the provider's models go unavailable. Unmarked, it means "this
    -- upstream needs none". `Provider::wants_credential` is where that reading
    -- lives, and it is the only thing distinguishing the two since R5 deleted
    -- the `*_env` fields.
    optional                boolean     not null default false,
    billing                 text        not null default 'metered',
    price_list              text,
    -- Order in the compiled `providers:` list. It is load-bearing: two
    -- providers may serve one model id through a glob, and the registry ranks
    -- by position.
    position                integer     not null default 0,
    created_at              timestamptz not null default now(),
    -- Two providers in one org may not share a key: the compiled document
    -- would carry a duplicate id, which `Config::resolve` refuses outright.
    -- Caught here so the person typing it finds out, rather than at publish.
    unique (org_id, provider_key)
);

create index if not exists org_providers_org on org_providers (org_id, position);

-- What a provider serves.
--
-- **Capability columns are typed and nullable, not a JSONB blob**, and that is
-- the load-bearing choice in this table. `ModelSpec` is `#[serde(untagged)]`
-- over a `#[serde(flatten)]` capability map, so a misspelled capability field
-- does not fail -- it degrades the whole entry to a bare model name, silently,
-- and the model then advertises no restriction at all. There is a dedicated
-- regression test for it in `crates/core/src/config.rs`. A typed column cannot
-- express that bug: there is nowhere to put a misspelling.
--
-- **Null means permissive**, matching the Rust polarity exactly: a null
-- capability is "no known restriction" and a null `max_input_tokens` is
-- unbounded. The UI has to say so out loud, because the recorded failure mode
-- is an *omitted* capability attracting traffic the model cannot serve -- an
-- omission does worse than fail to protect, it advertises.
create table if not exists org_provider_models (
    id                                text    primary key,
    provider_id                       text    not null references org_providers (id) on delete cascade,
    -- A name or a trailing-`*` glob. `claude-*` is a real and common entry.
    model_id                          text    not null,
    -- What to send upstream instead. Null means "send what the client asked
    -- for", which is every entry that is not a Bedrock inference profile.
    upstream_id                       text,
    -- Advertise with a `[1m]` suffix. Only for a model that genuinely has a
    -- native 1M window upstream -- Claude Code sizes its local accounting from
    -- the id alone, so this is a promise to the client.
    context_1m                        boolean not null default false,

    supports_effort                   boolean,
    supports_adaptive_thinking        boolean,
    supports_native_structured_output boolean,
    supports_mid_conversation_system  boolean,
    -- Which rungs the effort slot accepts, when it accepts any. Null is "no
    -- known restriction"; an empty array would mean "accepts none", which is
    -- a different statement and is why this is nullable rather than defaulted.
    reasoning_effort_levels           text[],
    max_input_tokens                  bigint,

    position                          integer not null default 0,
    -- One entry per pattern per provider. A second entry for the same pattern
    -- can never be reached -- whatever the first matches, it matches first.
    unique (provider_id, model_id)
);

create index if not exists org_provider_models_provider
    on org_provider_models (provider_id, position);

comment on column org_provider_models.supports_effort is
    'Null means no known restriction. An omitted capability attracts traffic '
    'the model cannot serve, so absence is permissive and must be deliberate.';
