-- Custom providers: a gateway of the customer's own, a LiteLLM proxy or an
-- OpenRouter account (docs/internal/custom-providers.md).
--
-- A catalog type fixes its address, wires and models, so 007 dropped the
-- columns that held them. A custom provider is the one type whose author
-- writes them, so they come back, and stay null on every catalog provider:
-- the compiler refuses a catalog provider carrying any of them.

-- The gateway's root, which each request's path is appended to.
alter table org_providers add column if not exists base_url text;
-- The header the key goes in, as the key alone. Null is `Authorization: Bearer`.
alter table org_providers add column if not exists auth_header text;
-- Fixed headers sent on every request. Not secret: a key belongs in
-- `credential`, sealed, and the compiler refuses a credential's header here.
alter table org_providers add column if not exists headers jsonb;
-- The wires its models are served on, the first being each model's own.
alter table org_providers add column if not exists wires text[];
-- Which form filled it in: `litellm`, `openrouter` or `other`. The control
-- plane's alone, to reopen the right form; nothing compiles it.
alter table org_providers add column if not exists preset text;

-- In place of the provider's wires, for one model.
alter table org_provider_models add column if not exists wires text[];
-- Advertised with a `[1m]` suffix, so Claude Code sizes its context for it.
alter table org_provider_models add column if not exists context_1m boolean not null default false;
-- Top-level fields set on every generation to this model: how a pin is written.
alter table org_provider_models add column if not exists body jsonb;
-- Per-million-token USD rates, as the compiler takes them.
alter table org_provider_models add column if not exists rates jsonb;
