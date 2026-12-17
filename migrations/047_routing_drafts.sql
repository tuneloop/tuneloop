-- Routing drafts (docs/internal/draft-routing-configs.md): a routing block a study runs
-- sessions under, served beside an organization's published configuration on
-- one key. It has no providers, classifier or signals of its own; the
-- gateway builds it against the organization's active ones on every reconcile
-- that changes either.
--
-- Written by the control plane, which validates the block through the gateway
-- first; read by the gateway (`Store::live_routing_drafts`) and by the mining
-- service. Rows are never updated: a change is a new draft, as a change to a
-- published configuration is a new version.
create table if not exists routing_drafts (
    org_id     text        not null references organizations (id) on delete cascade,
    -- 8 random characters from [a-z0-9]. Random rather than a content hash: a
    -- hash would let two studies share a draft, and retiring it would then
    -- have to count its users.
    id         text        not null,
    -- The `api_keys` row it is served on: the organization's Mining key when
    -- it was made. Bound to the key rather than to the role, so a rotated
    -- Mining key takes its drafts with it, and the gateway never reads
    -- `org_sandbox`.
    key_id     text        not null references api_keys (id),
    -- The compiled routing block, as the validator returned it: rank prices
    -- included (docs/internal/tierless-routing.md), `use_subscription_models_first`
    -- off, and `model_id` the id it is served as, `<model_id>-<id>`.
    routing    jsonb       not null,
    -- What it is, for the UI: "planning: opus, implement: deepseek".
    label      text,
    -- The control plane user who made it. No foreign key, for the reason
    -- `org_config_versions.published_by` has none: `users` is in the control
    -- plane's ledger.
    created_by text,
    created_at timestamptz not null default now(),
    -- Not served from the next reconcile on. The row stays, so the request
    -- rows that name the draft can still be read against it.
    retired_at timestamptz,
    primary key (org_id, id)
);
