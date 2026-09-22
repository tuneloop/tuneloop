# Provider Types and Model Catalog

**Status**: Rust core implemented; control-plane TypeScript not yet started  
**Date**: 2026-09-21

Simplify how providers and models are configured in the gateway by introducing a curated catalog of provider types and their models. A user selecting a provider type gets a pre-configured set of wire, transport, billing, price list, and other vendor-specific settings, plus a curated list of models with correct capabilities and upstream ids. Only the credential and (for Bedrock) region remain user-configured.

## Implementation status

`crates/core` implements `ProviderType`, `data/providers.json`, `Config::expand_catalog`,
`provider/model` namespacing, `aliases:` with deterministic (non-health-aware) resolution,
bare-namespace assignment, and publish-time price and capability validation. The
control-plane (`schema.ts`/`compile.ts`/`validator.ts` and the actual type-picker UI) has
not been touched — it is gated on this landing, since its `Vocabulary` is generated from
these same Rust enums (see `validate.rs::vocabulary`).

A few implementation details depart from this design as first written, kept here rather
than silently reconciled so the doc stays a trustworthy map of the code:

- **`Provider.price_list` was not removed.** A custom provider on a shared wire (e.g.
  `opencode-go` speaking `anthropic_messages` but billed at its own rates) still needs a
  provider-level override, and removing the field would have forced every one of its
  models to repeat a price key. It now doubles as a catalog-typed provider's default list,
  filled from the catalog entry, which a per-model `price:` override can still shadow.
- **A glob's bare-namespace claim does not go through `aliases:`.** The doc states twice
  that an alias option may never be a glob (§4, and the Aliases Section's own validation
  list), which Example 2 then contradicts by writing one. The two stated rules won: a
  winning glob (`claude-*`) is granted direct bare indexing via
  `Provider::bare_reachable`/`BareReachability::Only`, a new mechanism alongside — not
  through — the alias table, which never carries a pattern.
- **A `price:` override's `key` is checked at publish, not read at request time.** Every
  runtime price lookup still keys on the id actually dispatched upstream
  (`classify::price_key`, `capture::InFlight::price_key`), matching how Bedrock's own
  wrapped-id divergence already resolves via a transport-based special case rather than a
  per-model field. Wiring a genuine per-model runtime key override is a follow-up, not
  reachable from any catalog entry shipped here.
- **Health-aware alias fallback is not implemented.** `aliases:` resolves to its first
  option only. Walking to a sibling on 429/529/503/unreachable needs to live in the
  gateway's live request-dispatch path (`crates/gateway/src/app.rs`), which already
  tracks health state that the static `Registry` does not — a deliberately separate,
  reviewable follow-up.

## Problem

Today, adding a provider requires understanding and setting 10+ fields manually:

```yaml
providers:
  - id: anthropic
    wire: anthropic_messages
    transport: http
    base_url: https://api.anthropic.com
    allow_client_credential: true
    billing: subscription
    price_list: anthropic
    models: [claude-opus-5, claude-sonnet-5, ...]  # manually maintained
    # ... and capability flags on each model
```

Adding a second host for the same model (e.g., GLM-5.3 from OpenCode Go and OpenRouter) creates a model-id namespace collision—only one provider can claim the bare name. Capability flags can silently drift between the two entries, producing the failure mode documented in `config.rs`: *"an omitted capability attracts traffic the model cannot serve."*

Model pricing is today a separate `models.json` file keyed on `(price_list, upstream_id)`, with no enforcement that a catalog entry points to an actual price.

Bare model aliases (users typing `claude --model=glm-5.3`) have no way to fall back if the owner provider is down, despite the tier machinery supporting it cleanly.

## Solution

### 1. Provider Types

Define a curated set of provider types in Rust as an enum, with a data file holding per-type model catalogs. Adding a new provider type = one enum variant + one catalog entry.

```rust
pub enum ProviderType {
    AnthropicSubscription,
    AnthropicPlatform,
    OpenaiSubscription,
    OpenaiPlatform,
    OpenCodeGo,
    Bedrock,
}
```

Each type expands to a pre-configured `Provider` with:
- **Fixed**: `wire`, `transport`, `base_url` (or region for Bedrock), `strip_path_prefix`, `allow_client_credential`, `billing`, `price_list`
- **User-provided**: credential (API key / bearer token / AWS triple), optional Bedrock region override, instance name
- **Catalog-driven**: model list with `upstream_id`, `context_1m`, capability flags

The control-plane form becomes: pick a type → name the credential → pick which models to enable → done.

### 2. Model Namespacing: `provider/model`

A gateway model id is now `<provider-key>/<model-name>`:

```
anthropic/claude-opus-5
bedrock/claude-opus-5
openrouter/z-ai/glm-5.3
opencode-go/glm-5.3
```

This resolves the namespace collision: the same physical model (GLM-5.3) can be served from multiple hosts without a conflict.

#### Resolution Order

The registry resolves a requested model id in this order:

1. **Exact match on namespaced id** — `anthropic/claude-opus-5`
2. **Bare alias** — `claude-opus-5` (compiler-assigned owner, with optional fallback chain)
3. **Glob** — `claude-*` (single owner, no fallback)
4. **Error** — model not found

#### Model ID Composition

- **Stable id** (what tiers reference): `<provider-key>/<model-name>` — always present on every provider that serves the model
- **Bare alias** (optional compatibility): `<model-name>` — awarded to one provider per bare namespace, with compiler-assigned fallback options
- **Globs** (routing fallback): `<provider-key>/*` — one per provider, no cross-provider fallback

Example: An org with anthropic-subscription and anthropic-platform both serving Claude models:

```yaml
providers:
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5, claude-sonnet-5, ...]
  - id: anthropic-platform
    type: anthropic-platform
    models: [claude-opus-5, claude-sonnet-5, ...]

aliases:
  - id: claude-opus-5
    context_1m: true
    options:
      - model: anthropic/claude-opus-5          # owner, by position order
      - model: anthropic-platform/claude-opus-5 # fallback option
  - id: gpt-5.2
    options:
      - model: openai-subscription/gpt-5.2
```

### 3. Bare Namespace Assignment

Each provider type declares a **bare-namespace claim** — the set of bare model names it would own if it wins:

| Type | Bare claim |
|---|---|
| `anthropic-subscription` | `claude-*`, `claude-opus-5`, `claude-sonnet-5`, … |
| `anthropic-platform` | same set |
| `openai-subscription` | `gpt-*`, `gpt-4o`, `o3`, `codex-*`, … |
| `openai-platform` | same set |
| `bedrock` | *(none — namespace-only)* |
| `opencode-go` | *(none — namespace-only)* |

The **first provider by position** that claims a namespace owns it wholesale—enumerated names *and* globs together. Other providers with the same type are reachable only via namespaced ids.

This prevents silent billing surprises: if `glm-5.3` is enumerated on opencode-go (flat subscription) but not on openrouter, it won't fall through to openrouter's metered pricing just because someone didn't add it to the list.

**At publish:** the compiler reports the bare-namespace assignment. If multiple providers claim the same bare namespace, report the winner and warn about any collisions. If a provider holds the namespace but has no credential, warn that bare names 403 while namespaced ids silently unavailable.

### 4. Bare Alias Fallback

An `aliases:` section at the top level of the config lists bare model names with optional fallback chains:

```yaml
aliases:
  - id: glm-5.3
    options:
      - model: opencode-go/glm-5.3  # owner
      - model: openrouter/z-ai/glm-5.3
  - id: claude-opus-5
    context_1m: true
    options:
      - model: anthropic/claude-opus-5
      - model: bedrock/claude-opus-5
```

Shape is identical to `tiers[].options[]`: walk the list, apply capability filter and health cooldown, record fallback in the same way.

Fallback predicate: **429, 529, 503, unreachable only**. Not 400, not 401 — those fail the same way on the sibling and fallback would hide a real misconfiguration.

For hand-written YAML and compiler output: each `options` entry names a **namespaced id**. Globs are forbidden here.

**No implicit fallback from the compiler.** A bare alias with one option is how the compiler emits every bare name by default. Hand-written aliases can add options explicitly, or an org can opt into compiler-assisted fallback at publish time via:

```yaml
routing:
  bare_alias_fallback: none | same_billing | any  # default: none
```

- **`none`**: each bare alias has exactly its owner. No fallback.
- **`same_billing`**: compiler adds options from other providers serving the model with the same `billing` mode (e.g., don't fall from subscription to metered).
- **`any`**: compiler adds all other providers, sorted by position.

Hand-written `aliases:` sections are unaffected by this flag; they declare the chain explicitly.

**Wire preference**: if a model is served over different wires, the compiler orders same-wire options first (a preference, not a filter—the tier machinery handles translation).

### 5. Pricing Integration

The price table (`crates/core/data/models.json`) is unchanged: `{price_list → upstream_id → rates}`.

Each catalog model entry declares its price key explicitly:

```json
{
  "id": "claude-opus-5",
  "upstream_id": "claude-opus-5",
  "price": {
    "list": "anthropic",
    "key": "claude-opus-5"
  }
}
```

Defaults to `{list: <type's price list>, key: <upstream_id>}` (most entries omit it and use the default).

**Validation**: at compile time, every catalog entry resolves to a price. Missing prices are a build error, not a silent zero.

The `Provider.price_list` field is removed (it becomes per-model); the field was a workaround for the join being implicit.

### 6. Model Capabilities: Declared Once Per Catalog Entry

Capabilities live on the catalog model, not redundantly on each provider's ModelSpec. The compiler expands them to every provider's compiled model list.

Example catalog entry:

```json
{
  "id": "claude-haiku-4-5",
  "max_input_tokens": 200000,
  "supports_adaptive_thinking": false,
  "supports_effort": false,
  "supports_mid_conversation_system": false,
  "supports_native_structured_output": true
}
```

Two providers serving Haiku both get the same capability flags—no divergence, no risk of one entry silently omitting a restriction.

Per-provider capability overrides (rare, e.g., Bedrock's structural restriction on structured output) are declared on the provider's ModelSpec as today, and override the catalog entry.

## Data Structures

### Catalog File

`crates/core/data/providers.json` (one file for all provider types):

```json
{
  "anthropic-subscription": {
    "wire": "anthropic_messages",
    "transport": "http",
    "base_url": "https://api.anthropic.com",
    "allow_client_credential": true,
    "billing": "subscription",
    "bare_namespace": ["claude-opus-5", "claude-sonnet-5", "claude-*"],
    "models": [
      {
        "id": "claude-opus-5",
        "upstream_id": "claude-opus-5",
        "context_1m": true,
        "price": {"key": "claude-opus-5"}
      },
      {
        "id": "claude-sonnet-5",
        "upstream_id": "claude-sonnet-5",
        "context_1m": true
      },
      {
        "id": "claude-haiku-4-5",
        "upstream_id": "claude-haiku-4-5",
        "max_input_tokens": 200000,
        "supports_adaptive_thinking": false,
        "supports_effort": false,
        "supports_mid_conversation_system": false,
        "supports_native_structured_output": true
      },
      {
        "id": "claude-*",
        "upstream_id": "claude-*"
      }
    ]
  },
  "opencode-go": {
    "wire": "anthropic_messages",
    "transport": "http",
    "base_url": "https://opencode.ai/zen/go",
    "billing": "subscription",
    "price_list": "opencode-go",
    "optional": true,
    "bare_namespace": [],
    "models": [
      {
        "id": "deepseek-v4-pro",
        "upstream_id": "deepseek-v4-pro",
        "price": {"list": "opencode-go", "key": "deepseek-v4-pro"}
      },
      {
        "id": "glm-5.3",
        "upstream_id": "glm-5.3",
        "price": {"list": "opencode-go", "key": "glm-5.3"}
      },
      {
        "id": "*",
        "upstream_id": "*"
      }
    ]
  },
  "bedrock": {
    "wire": "anthropic_messages",
    "transport": "bedrock",
    "bare_namespace": [],
    "models": [
      {
        "id": "bedrock-claude-opus-5",
        "upstream_id": "us.anthropic.claude-opus-5",
        "context_1m": true,
        "price": {"list": "anthropic", "key": "claude-opus-5"}
      }
    ]
  }
}
```

Fields omitted default to the type's documented default.

### Expanded Provider

When a user selects a type and provides a credential, the compiler expands to a full `Provider`:

```rust
Provider {
    id: "anthropic",  // instance name, user-provided
    wire: Wire::AnthropicMessages,
    transport: Transport::Http,
    base_url: Some("https://api.anthropic.com"),
    credential: Some(sealed),
    allow_client_credential: true,
    billing: Billing::Subscription,
    // optional: derived from credential absence + wants_credential()
    models: vec![
        ModelSpec::Mapped {
            id: "claude-opus-5",
            upstream_id: Some("claude-opus-5"),
            context_1m: true,
            capabilities: Capabilities::default(),
        },
        // ... etc for all catalog models
    ],
}
```

### Aliases Section

Top-level config section, peer to `providers:` and `routing:`:

```rust
#[derive(Debug, Clone, Deserialize)]
pub struct Alias {
    pub id: String,  // bare model name
    #[serde(default)]
    pub context_1m: bool,
    pub options: Vec<AliasOption>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AliasOption {
    pub model: String,  // namespaced id: provider-key/model-name
}
```

Validation:

- Every bare alias must have at least one option.
- Every option's model id must resolve to an exact entry (no globs).
- No bare id may appear both in `aliases:` and in a provider's model list.

## Resolution Examples

### Example 1: Single Anthropic subscription, bare and namespaced

User creates anthropic-subscription provider.

Compiler generates:

```yaml
providers:
  - id: anthropic
    # ... expanded fields
    models:
      - id: claude-opus-5
        upstream_id: claude-opus-5
      - id: claude-sonnet-5
        upstream_id: claude-sonnet-5
      - id: claude-haiku-4-5
        upstream_id: claude-haiku-4-5
      - id: claude-*
        upstream_id: claude-*

aliases:
  - id: claude-opus-5
    options: [{model: anthropic/claude-opus-5}]
  - id: claude-sonnet-5
    options: [{model: anthropic/claude-sonnet-5}]
  - id: claude-haiku-4-5
    options: [{model: anthropic/claude-haiku-4-5}]
  - id: claude-*
    options: [{model: anthropic/claude-*}]
```

Resolution:
- `claude --model=claude-opus-5` → alias table → `anthropic/claude-opus-5`
- `claude --model=anthropic/claude-sonnet-5` → exact match → `anthropic/claude-sonnet-5`
- `claude --model=claude-unknown` → alias table (miss) → globs → no match → error

### Example 2: Two anthropic providers (subscription + platform), bare namespace by position

```yaml
providers:
  - id: anthropic
    type: anthropic-subscription
    # position: 0 (implicit)
  - id: anthropic-platform
    type: anthropic-platform
    # position: 1 (implicit)
```

Compiler generates:

```yaml
aliases:
  - id: claude-opus-5
    options:
      - {model: anthropic/claude-opus-5}           # position 0 wins
      - {model: anthropic-platform/claude-opus-5}  # fallback if bare_alias_fallback != none
  - id: claude-*
    options:
      - {model: anthropic/claude-*}                # position 0 owns the glob
```

If user sends `claude --model=claude-opus-5` and anthropic (position 0) returns 429, the fallback chain applies and anthropic-platform is tried next (if `bare_alias_fallback: any` or `same_billing`).

### Example 3: GLM from multiple hosts

```yaml
providers:
  - id: opencode-go
    type: opencode-go
  - id: openrouter
    type: custom  # not in the enum, hand-configured
    # ... models include openrouter/z-ai/glm-5.3, openrouter/glm-5.3, etc.
```

The user chooses which host to route to by naming it:

- `codex -m opencode-go/glm-5.3` → exact match → opencode-go
- `codex -m openrouter/z-ai/glm-5.3` → exact match → openrouter
- `codex -m glm-5.3` → bare alias (if present; default none)

To enable fallback:

```yaml
routing:
  bare_alias_fallback: same_billing  # default: none

aliases:
  - id: glm-5.3
    options:
      - {model: opencode-go/glm-5.3}     # compiler assigns owner by position
      - {model: openrouter/z-ai/glm-5.3} # added by compiler if bare_alias_fallback != none and same billing
```

## Control Plane UI Changes

The provider creation form becomes:

1. **Type picker** — dropdown of `ProviderType::ALL`
2. **Instance name** (optional) — defaults to type id; allows multiple instances of the same type
3. **Credential** — auto-shaped form based on transport (API key for HTTP, bearer/AWS for Bedrock)
4. **Region** (for Bedrock only)
5. **Model picker** — checkboxes of all models in the type's catalog; user enables which ones they have access to
6. **Add** → creates provider, emit compiled config

The model editing form is gone (models are catalog-defined, not user-edited per-model).

The `aliases:` form (if the user is authoring YAML directly) is a new section at config level, same shape as `tiers:`.

## Migration Path

### Hand-Written YAML

Existing YAML falls back to `type: custom` (a new type that has no catalog and requires all fields to be spelled out as today).

```yaml
providers:
  - id: z-ai
    type: custom
    wire: anthropic_messages
    base_url: https://z.ai/...
    models:
      - glm-5.3
```

Parsing the `type:` field with an enum that includes `custom` automatically gates the new machinery.

### Pasted YAML Without Types

The import tool detects (e.g., presence of `wire:` and `base_url:`) which built-in type matches and offers adoption:

> "This looks like `anthropic-subscription` — convert and simplify? (You can keep it custom if you prefer.)"

Default: keep as custom, don't auto-convert. The user can opt in, which rewrites the provider to use the type and removes now-redundant fields.

### Config Versions

After this change, `org_config_versions` gains a new row when published. Old snapshots carry explicit `providers` with all fields; new ones carry `provider_type` + instance name. The gateway continues to read the snapshot (not the type), so there's no runtime version skew — the type is a control-plane input, not a runtime decision.

### Test Coverage

- Registry resolution: exact vs. bare alias vs. glob, with and without fallback
- Capability merging: catalog + per-provider override
- Price resolution: catalog entry → price key → lookup
- Bare-namespace assignment: multiple providers claiming the same namespace, position order, warning report
- Validation: missing prices, non-existent model ids in aliases, bare id appearing in both aliases and providers

## Open Questions / Later Phases

1. **Per-model provider override**: An org might want one model to fall back in a different order, or not fall back at all. This is declarable in hand-written YAML (just omit the fallback from that alias), but the compiler UI doesn't yet support it.
2. **Per-org rate overrides**: Enterprise organizations with negotiated pricing. The data model supports it (pricing is per-model, not per-provider), but no UI or auth model yet.
3. **Long-context pricing tier**: The comment in `pricing.rs` flags the missing dimension (OpenAI 2x input/1.5x output for >context_1m). This is a separate change that should happen around the same time, since we're restructuring pricing anyway.

## Deployment Notes

- **Cache invalidation**: Renaming a provider key (which is part of `CacheScope`) rebuilds prefix caches on first request. Renaming a model id or adding fallback options does not. Document this in the migration guide.
- **Validation at publish**: Every detail — missing prices, non-existent models in globs, bare-namespace collisions, tiers naming non-existent models — must be caught and reported at publish time, before the compiled config reaches the gateway. This is what the existing validator endpoint does; the schema for the report grows new fields.

