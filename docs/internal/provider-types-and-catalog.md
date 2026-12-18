# Provider Types and Model Catalog

Status (2026-12-18): built on 2026-09-22, the Rust core in PR #35 and the
control plane in PR #36 (design revised after review on PR #34). See
[Implementation notes](#implementation-notes). Since then: more types ([More
types](#more-types)); a customer's own gateway as the one type with no
catalog (`custom`, #238 and #241, [custom-providers.md](custom-providers.md));
Gemini's native wire, `gemini_generate_content`, as an `other_wires` entry
on the `gemini` type (#292, §2); and user-added unlisted models with explicit
`rates` on built-in providers ([Added models](#added-models)).

Simplify how providers and models are configured in the gateway by introducing a curated catalog of provider types and their models. A user selecting a provider type gets a pre-configured set of transport, billing, price list, and other vendor-specific settings, plus a curated list of models with correct wires, capabilities and upstream ids. Only the credential and (for Bedrock) region remain user-configured.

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

Adding a second host for the same model (e.g., Claude Opus 5 from an Anthropic subscription and from Bedrock) creates a model-id namespace collision—only one provider can claim the bare name, so the other is renamed by hand (`bedrock-claude-opus-5`, `openai-platform-gpt-5.5`). Capability flags can silently drift between the two entries, producing the failure mode documented in `config.rs`: *"an omitted capability attracts traffic the model cannot serve."*

Wire is set per provider, but some hosts serve different models over different wires. OpenCode Go serves each model over exactly one API shape and 500s on the others (`docs/internal/opencode-go-provider.md`, "One model, one format"), so today one subscription is configured as three providers, one per wire.

Model pricing is today a separate `models.json` file keyed on `(price_list, upstream_id)`, with no enforcement that a catalog entry points to an actual price.

Bare model names (users typing `claude --model=claude-opus-5`, or Claude Code subagents naming `claude-opus-5` on their own) have no way to fall back if the provider serving them is down, despite the routing-list machinery supporting it cleanly.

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

Every provider in authored config must name one of these types. There is no `custom` escape hatch (see [Migration Path](#migration-path)). (Since 2026-11-20, a customer's own gateway is the exception: see [custom-providers.md](custom-providers.md).)

Each type expands to a pre-configured `Provider` with:
- **Fixed**: `transport`, `base_url` (or region for Bedrock), `strip_path_prefix`, `allow_client_credential`, `billing`, `price_list`, and a default `wire`
- **User-provided**: credential (API key / bearer token / AWS triple), optional Bedrock region override, instance name, which catalog models to enable
- **Catalog-driven**: per model, `upstream_id`, `wire` (when it differs from the type's default), `context_1m`, capability flags, price key

The control-plane form becomes: pick a type → name the credential → pick which models to enable → done.

### 2. Wire Is a Property of the Model

`wire` moves onto `ModelSpec`. The provider's `wire` survives as the default for models that don't name one, so every snapshot written before this change still parses and means the same thing.

The user never picks a wire. On hosts like OpenCode Go the model decides it, and the only choice left to a user is the wrong one:

| Type | Default wire | Per-model exceptions |
|---|---|---|
| `anthropic-subscription`, `anthropic-platform` | `anthropic_messages` | — |
| `openai-subscription`, `openai-platform` | `openai_responses` | — |
| `bedrock` | `anthropic_messages` | OpenAI GPT models on `openai_responses` (see below) |
| `opencode-go` | `anthropic_messages` | GLM, Kimi K2.x, MiMo, … on `openai_chat_completions`; `gpt-5.6-luna`, `grok-4.6`, Muse Spark on `openai_responses` |

**Bedrock**: wire and transport are orthogonal. `transport: bedrock` is an envelope (signing, region endpoint, path rewrite) around a body that is otherwise ordinary Anthropic Messages, so Bedrock's wire is `anthropic_messages`. A non-Claude Bedrock model on a different body format is a catalog entry naming its own wire, exactly like OpenCode's exceptions. The OpenAI GPT entries do this (`wire: openai_responses`, priced from the `openai` list): Bedrock serves them only at `/openai/v1/responses`, with `model` and `stream` left in the body and plain SSE back, so they skip InvokeModel and keep only the signing.

At runtime, `Registry::resolve` reads the wire from the resolved model instead of `providers[index].wire`; the relay / translate / refuse decision is otherwise unchanged. `apply_credential` already keys on wire, so a chat-completions model on OpenCode Go gets a bearer token while its Messages siblings get `x-api-key`, from the same credential.

#### One model, several wires

Some hosts serve the *same* model over more than one format, from one base URL and one key. Fireworks and Meta answer every model on `/v1/messages` and on `/v1/responses`, and their own docs point Claude Code straight at the Messages endpoint. A model lists those extra formats as `other_wires`. A type declares them for all its models, and a model the host serves over fewer names its own list, `[]` to opt out:

```json
"meta": {
  "wire": "openai_responses",
  "other_wires": ["anthropic_messages"],
  "bearer_auth": true,
  ...
}
```

**The caller's wire picks the endpoint, never the provider.** A caller whose wire the model is served over is relayed over it untranslated: Claude Code reaches Meta on Messages, Codex reaches it on Responses. Any other caller is translated onto the model's own `wire`, exactly as before. Which provider serves a name, and the order of routing list and alias options, are untouched. The classifier names no wire, so it gets the model's own.

**What a native relay needs from the type.** Two host facts the translated path never exercised:

- **The credential header.** `x-api-key` on Messages is what Anthropic and z.ai take, but Meta's Messages endpoint takes a bearer token alone. `bearer_auth: true` sends the key as `Authorization: Bearer` on every wire.
- **Thinking signatures.** The gateway strips thinking blocks Anthropic did not sign before a Messages relay, unless the model declares `verifies_thinking_signatures: false`. On a host that is not Anthropic, that strip would drop the model's own reasoning every turn, so every non-Claude model served over Messages declares it, as OpenCode Go's do.

**Another address for one of them.** Fireworks and Meta answer every wire at one `base_url`, so their `other_wires` are bare names. Moonshot answers Responses at `api.moonshot.ai/v1/responses` and Messages at `api.moonshot.ai/anthropic/v1/messages` (`/v1/messages` is a 404), one host and one key. An entry of `other_wires` is either a wire name or a wire with the address it is served at:

```json
"moonshot": {
  "wire": "openai_responses",
  "other_wires": [
    {"wire": "anthropic_messages", "base_url": "https://api.moonshot.ai/anthropic"}
  ],
  "base_url": "https://api.moonshot.ai",
  ...
}
```

DeepSeek has the same layout, at `api.deepseek.com/v1/responses` and `api.deepseek.com/anthropic/v1/messages`. So does z.ai, under an `/api` root: `api.z.ai/api/v1/responses` and `api.z.ai/api/anthropic/v1/messages`, so its `base_url` is `https://api.z.ai/api`.

A caller relayed over one of `other_wires` goes to that entry's address, or to the model's if the entry is bare; every other request, a translated one included, goes to the model's `base_url`. The client's path is appended to either as sent, so neither address ends in `/v1`, and `strip_path_prefix` stays unset: it is the provider's, so it would take `/v1` off the Messages path too. An entry carries its own address and nothing else's, and a model that names a list of its own brings that list's addresses with it (`[]` opts out of all). The two forms mix in one list, and every snapshot written before the object form existed is all bare.

**Gemini keeps a `strip_path_prefix` and lists another address too** (#292).
Its own wire is chat completions at
`generativelanguage.googleapis.com/v1beta/openai`, with `strip_path_prefix:
/v1`, so a client's `/v1/chat/completions` lands on
`/v1beta/openai/chat/completions`. Its native `gemini_generate_content` is an
`other_wires` entry at the bare host. The prefix never touches that path,
because a Gemini relay does not append the client's path as sent: Gemini names
the model in the path, so the gateway writes
`/v1beta/models/<upstream_id>:<action>` itself, drops any `key=` query
parameter and sends the key as `x-goog-api-key` (`app.rs`, `headers.rs`).
Antigravity, which sends Gemini's format, is relayed on it untranslated;
every other caller is translated onto chat completions, as before.

The model's own wire is still `wire` and `base_url`, not an entry of this list. Folding it in, so that a model is a list of `{wire, base_url}` and nothing else, is the tidier end state, but it rewrites `wire`, `other_wires` and the per-model `base_url` together in every published snapshot, and is a change of its own.

A model's own `base_url` is where its own wire is answered, so a model with one declares no `other_wires`. Old snapshots carry no `other_wires` and mean what they always did. The request row's `wire` column is now a fact about the request, not the model: one Meta model shows `anthropic_messages` for Claude Code and `openai_responses` for Codex.

### 3. Model Namespacing: `provider/model`

A gateway model id is now `<provider-key>/<model-id>`, where `<provider-key>` is the instance name and `<model-id>` is the catalog id:

```
anthropic/claude-opus-5
bedrock/claude-opus-5
opencode-go/glm-5.3
openai-platform/gpt-5.5
```

This resolves the namespace collision: the same model can be served from multiple hosts without renaming either.

**Catalog ids are canonical model names**, shared across types. Bedrock's Opus entry is `claude-opus-5` with `upstream_id: us.anthropic.claude-opus-5`, not `bedrock-claude-opus-5`. This is what lets the compiler see that two providers serve the same model (§4); the host-specific name lives in `upstream_id`.

#### Resolution Order

The registry resolves a requested model id in this order:

1. **Exact match on namespaced id** — `anthropic/claude-opus-5`
2. **Bare alias** — `claude-opus-5`, via the `aliases:` table
3. **Error** — `UnknownModel`

There are no globs, neither `claude-*` nor `<provider-key>/*`. Every routable name is enumerated, which is also what makes every routable name priceable (§6).

The cost: a model id not in the catalog fails with `UnknownModel` rather than riding a catch-all. Today `gpt-*`, `o*` and `codex-*` are what make legacy ids like `codex -m gpt-5.3-codex` route, so the catalog must list the legacy models it intends to keep serving, and a newly shipped model is reachable the day the catalog lists it. The `[1m]` suffix is still stripped before resolution, so it needs no catalog entry.

### 4. Bare Aliases

Bare names stay supported. A top-level `aliases:` section maps a bare name to an ordered list of namespaced ids:

```yaml
aliases:
  - id: claude-opus-5
    context_1m: true
    options:
      - model: anthropic/claude-opus-5
      - model: bedrock/claude-opus-5
```

Shape is identical to a routing list (`rules[].models`, `default`; once `tiers[].options[]`): walk the list, apply capability filter and health cooldown, record fallback in the same way.

Fallback predicate: **429, 529, 503, unreachable only**. Not 400, not 401 — those fail the same way on the sibling and fallback would hide a real misconfiguration.

#### Compiler-generated aliases

The compiler derives the alias table from the enabled model lists alone—no per-type namespace claims. For every catalog id enabled on at least one provider it emits one alias with that id:

- **Owner**: the first provider, by position in `providers:`, with that model enabled. It is always `options[0]`.
- **Further options**: decided by `routing.bare_alias_fallback`:

```yaml
routing:
  bare_alias_fallback: none | same_billing | any  # default: none
```

- **`none`**: the alias has exactly its owner. No fallback.
- **`same_billing`**: add the other providers with the model enabled whose `billing` matches the owner's (don't fall from subscription to metered), in position order.
- **`any`**: add all other providers with the model enabled, in position order.

Only enabled models count. A model the catalog offers but the user didn't tick never becomes an option, so the enabled list—not the catalog—decides which account can be billed for a bare name.

Options are tried in the order written. The caller's wire plays no part in ordering: each hop relays, translates, or refuses on its own, as `resolve()` does today.

#### Hand-written aliases

A hand-written entry in `aliases:` replaces the compiler's entry for that id wholesale—the chain is taken as written and `bare_alias_fallback` does not touch it. A hand-written alias may also introduce a bare name no catalog uses (e.g., `glm` → `opencode-go/glm-5.3`).

Validation:

- Every alias has at least one option.
- Every option names a namespaced id that resolves exactly.
- An alias id contains no `/`, so it can never shadow a namespaced id.
- Routing lists (`rules[].models`, `default`) name namespaced ids, not aliases: a list is already a fallback chain and should not nest another.

**At publish**, the compiler reports the generated table, e.g.:

```
claude-opus-5 → anthropic/claude-opus-5 (owner, position 0), bedrock/claude-opus-5 (fallback: any)
claude-haiku-4-5 → anthropic/claude-haiku-4-5 (owner, only provider)
```

and warns when an alias's owner has no credential, since that bare name would fail while its namespaced siblings keep working.

### 5. Model Capabilities: Declared Once Per Catalog Entry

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

A declared restriction is acted on by remedies, which rewrite the body for the model that serves it, routed or named. They run on the client's body and again on a translated one, since a translated request only states some fields once translated:

| Declaration | What the gateway does |
|---|---|
| `supports_adaptive_thinking: false` | adaptive thinking becomes a thinking budget (Haiku) |
| `supports_effort: false` | `output_config.effort` becomes a thinking budget, including one translated from a Responses `reasoning.effort` |
| `reasoning_effort_levels` | an undeclared effort rounds up to the cheapest declared rung over it, or down when none is over (Gemini stops at `high`), and `none` is never rounded. On Anthropic's `output_config.effort`, and on `reasoning_effort` / `reasoning.effort` whether relayed natively or translated. On a body in Gemini's own format, its `generationConfig.thinkingConfig.thinkingLevel` (`remedy_gemini`) |
| `supports_mid_conversation_system: false` | a mid-conversation system turn becomes a user turn |
| `supports_hosted_search: false` | a provider-run search tool is taken out of the request: Responses' `web_search`, Gemini's `googleSearch` tool (`remedy_gemini`), and Anthropic's `web_search_<date>` server tool before translation. Every Bedrock model declares it: no wire there searches. Absent, a translated request carries the search across as the target wire's own, and its calls and results come back in the client's shape, so a host on the translated path that cannot search must declare it |
| `supports_web_search_max_uses: false` | the `max_uses` cap comes off Anthropic's search tool and the search stays (Meta: "web_search field `max_uses` is not supported"; Claude Code sends `max_uses: 8`) |

Per-type capability differences (rare, e.g., Bedrock's refusal of hosted search) are declared on that type's catalog entry for the model, and override the shared declaration.

What to measure for each flag when a model is added, including the silent drops no error reveals, is in [adding-a-model.md](adding-a-model.md).

### 6. Pricing Integration

The price table (`crates/core/data/models.json`) is unchanged: `{price_list → upstream_id → rates}`.

Each catalog model entry may declare its price key explicitly:

```json
{
  "id": "claude-opus-5",
  "upstream_id": "us.anthropic.claude-opus-5",
  "price": {
    "list": "anthropic",
    "key": "claude-opus-5"
  }
}
```

Defaults to `{list: <type's price list>, key: <upstream_id>}` (most entries omit it and use the default).

**Validation**: at compile time, every catalog entry resolves to a price. Missing prices are a build error, not a silent zero. With globs gone there is no unpriced routable name left.

The `Provider.price_list` field is removed from authored config (it becomes per-model); the field was a workaround for the join being implicit.

## Data Structures

### Catalog File

`crates/core/data/providers.json` (one file for all provider types). As built, it has two sections: `models` holds the shared per-model declarations of §5, keyed by canonical id, and `types` holds one entry per type, each listing its models with any per-type override. The sketch below shows a type's entry.

```json
{
  "anthropic-subscription": {
    "wire": "anthropic_messages",
    "transport": "http",
    "base_url": "https://api.anthropic.com",
    "allow_client_credential": true,
    "billing": "subscription",
    "price_list": "anthropic",
    "models": [
      {
        "id": "claude-opus-5",
        "upstream_id": "claude-opus-5",
        "context_1m": true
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
    "models": [
      {
        "id": "deepseek-v4-pro",
        "upstream_id": "deepseek-v4-pro"
      },
      {
        "id": "glm-5.3",
        "upstream_id": "glm-5.3",
        "wire": "openai_chat_completions"
      },
      {
        "id": "gpt-5.6-luna",
        "upstream_id": "gpt-5.6-luna",
        "wire": "openai_responses"
      }
    ]
  },
  "bedrock": {
    "wire": "anthropic_messages",
    "transport": "bedrock",
    "billing": "metered",
    "price_list": "anthropic",
    "models": [
      {
        "id": "claude-opus-5",
        "upstream_id": "us.anthropic.claude-opus-5",
        "context_1m": true,
        "price": {"key": "claude-opus-5"}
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
    id: "opencode-go",  // instance name, user-provided
    wire: Wire::AnthropicMessages,  // default for models that name none
    transport: Transport::Http,
    base_url: Some("https://opencode.ai/zen/go"),
    credential: Some(sealed),
    allow_client_credential: false,
    billing: Billing::Subscription,
    // optional: derived from credential absence + wants_credential()
    models: vec![
        ModelSpec::Mapped {
            id: "glm-5.3",
            upstream_id: Some("glm-5.3"),
            wire: Some(Wire::OpenaiChatCompletions),
            context_1m: false,
            capabilities: Capabilities::default(),
        },
        // ... one per enabled catalog model
    ],
}
```

The registry exposes each as `<provider id>/<model id>`.

### Aliases Section

Top-level config section, peer to `providers:` and `routing:`:

```rust
#[derive(Debug, Clone, Deserialize)]
pub struct Alias {
    pub id: String,  // bare model name, no '/'
    #[serde(default)]
    pub context_1m: bool,
    pub options: Vec<AliasOption>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AliasOption {
    pub model: String,  // namespaced id: provider-key/model-id
}
```

## Resolution Examples

### Example 1: Single Anthropic subscription

User creates an anthropic-subscription provider and enables Opus, Sonnet and Haiku.

Compiler generates:

```yaml
providers:
  - id: anthropic
    # ... expanded fields
    models:
      - {id: claude-opus-5, upstream_id: claude-opus-5}
      - {id: claude-sonnet-5, upstream_id: claude-sonnet-5}
      - {id: claude-haiku-4-5, upstream_id: claude-haiku-4-5}

aliases:
  - id: claude-opus-5
    options: [{model: anthropic/claude-opus-5}]
  - id: claude-sonnet-5
    options: [{model: anthropic/claude-sonnet-5}]
  - id: claude-haiku-4-5
    options: [{model: anthropic/claude-haiku-4-5}]
```

Resolution:
- `claude --model=claude-opus-5` → alias → `anthropic/claude-opus-5`
- `claude --model=anthropic/claude-sonnet-5` → exact match → `anthropic/claude-sonnet-5`
- `claude --model=claude-unknown` → no namespaced match, no alias → `UnknownModel`

### Example 2: Claude from a subscription and Bedrock

```yaml
routing:
  bare_alias_fallback: same_billing

providers:
  - id: anthropic      # position 0, billing: subscription
    type: anthropic-subscription
    models: [claude-opus-5, claude-sonnet-5]
  - id: bedrock        # position 1, billing: metered
    type: bedrock
    region: us-east-1
    models: [claude-opus-5]
```

Compiler generates:

```yaml
aliases:
  - id: claude-opus-5
    options:
      - {model: anthropic/claude-opus-5}  # owner: first by position
      # bedrock/claude-opus-5 not added: metered ≠ subscription
  - id: claude-sonnet-5
    options:
      - {model: anthropic/claude-sonnet-5}
```

With `bare_alias_fallback: any`, `claude-opus-5` gains `bedrock/claude-opus-5` as a second option, and a 429 from the subscription falls through to Bedrock. `claude-sonnet-5` is unchanged either way: only one provider has it enabled.

Either way, `bedrock/claude-opus-5` is reachable by name.

### Example 3: Two instances of one type

```yaml
routing:
  bare_alias_fallback: same_billing

providers:
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5]
  - id: anthropic-team
    type: anthropic-subscription
    models: [claude-opus-5]
```

Both bill as subscriptions, so `claude-opus-5` → `[anthropic/claude-opus-5, anthropic-team/claude-opus-5]`. Swapping the two providers' positions swaps the owner; the publish report shows which one won.

## Control Plane UI Changes

What the provider form asks, not how it is laid out (that is
[gateway-ux.md](gateway-ux.md)):

- **Only what the catalog can't know:** the type (from the vocabulary's
  `provider_type`), an optional instance name, the credential in the shape
  its transport wants, the region for Bedrock or the resource endpoint for a
  type that takes one, and which of the type's catalog models to enable.
- **The instance name defaults to the type's id**, and a second instance of a
  type needs its own. Since #291 the `-platform` types default to
  `anthropic-api` and `openai-api` (`defaultProviderKey`, `schema.ts`).
- **No wire field and no per-model capability editing:** both are
  catalog-defined. A type with `custom_upstream_ids` (Azure AI Foundry) also
  takes the account's name for each model.
- **A custom provider is the exception** and has a form of its own
  ([custom-providers.md](custom-providers.md)).

The generated alias table (§4) is shown on the Providers page with the
fallback policy (#184), not on publish. Hand-written `aliases:` entries are
authored in YAML, an ordered list as a routing rule's `models:` is, and reach
an organization through `POST /api/config/import` (the UI's YAML paste went in
#184).

## Migration Path

### Authored Config

Every provider must name a `type:` from the enum; a provider without one, or with an unknown one, is refused at publish. There is no `custom` type. (Since 2026-11-20 there is one, for a customer's own gateway: [custom-providers.md](custom-providers.md).) Every provider we run today (`crates/core/data/example-config.yaml`: anthropic, bedrock, openai, openai-platform, and the three OpenCode Go wire splits) maps onto a type, and the three OpenCode providers collapse into one.

`example-config.yaml` is rewritten in the typed form as part of this change; the untyped original is kept as `legacy-config.yaml`, the import tool's fixture. (No gateway ConfigMap carries providers any more: `deploy/k8s/gateway.yaml` dropped `router-config` in R5, and a live organization's configuration is its published snapshot.)

A host we don't support is a new enum variant and catalog entry, not a hand-configured provider. The exception is a gateway of the customer's own (LiteLLM, OpenRouter), which is a `custom` provider with its address, key and models written by hand ([custom-providers.md](custom-providers.md)).

### Pasted YAML Without Types

The import tool detects (e.g., `transport`, `base_url`, `billing`) which built-in type matches and converts it, removing now-redundant fields and mapping model ids onto catalog ids (`bedrock-claude-opus-5` → `claude-opus-5`). YAML that matches no type is rejected with the closest candidates named, not imported as-is.

### Config Versions

After this change, `org_config_versions` gains a new row when published. Old snapshots carry explicit `providers` with all fields; new ones carry `provider_type` + instance name. The gateway continues to read the compiled snapshot (not the type), so there's no runtime version skew — the type is a control-plane input, not a runtime decision. The one runtime schema change is the optional `wire` on `ModelSpec`, which defaults to the provider's and so leaves old snapshots meaning what they did.

### Test Coverage

- Registry resolution: namespaced vs. bare alias vs. unknown, with and without fallback
- Per-model wire: relay / translate / refuse keys on the model's wire; credential shape follows it
- Capability merging: shared catalog entry + per-type override
- Price resolution: catalog entry → price key → lookup
- Alias generation: owner by position, `none` / `same_billing` / `any`, disabled models excluded, hand-written alias replaces the generated one
- Validation: missing prices, alias options naming non-existent ids, alias ids containing `/`, routing lists naming aliases, providers without a type

## Open Questions / Later Phases

1. **Per-model provider override**: An org might want one model to fall back in a different order, or not fall back at all. This is declarable in hand-written YAML (write that alias out), but the compiler UI doesn't yet support it.
2. **Per-org rate overrides**: Enterprise organizations with negotiated pricing. The data model supports it (pricing is per-model, not per-provider), but no UI or auth model yet.
3. **Long-context pricing tier**: The comment in `pricing.rs` flags the missing dimension (OpenAI 2x input/1.5x output for >context_1m). This is a separate change that should happen around the same time, since we're restructuring pricing anyway.

## Deployment Notes

- **Cache invalidation**: Renaming a provider key (which is part of `CacheScope`) rebuilds prefix caches on first request. Renaming a model id or adding fallback options does not. Document this in the migration guide.
- **Client-sent ids change**: anyone who configured a client with today's renamed ids (`bedrock-claude-opus-5`, `openai-platform-gpt-5.5`, `opencode-go-glm-5.3`) moves to the namespaced form (`bedrock/claude-opus-5`, …). Claude Code's `/model` picker keeps discovered ids containing `claude` or `anthropic` (≥ 2.1.223), so the namespaced Claude ids still show there.
- **Validation at publish**: Every detail — missing prices, alias options naming non-existent models, routing lists naming aliases, untyped providers — must be caught and reported at publish time, before the compiled config reaches the gateway. This is what the existing validator endpoint does; the schema for the report grows new fields, including the generated alias table.

## More types

Together, Gemini, Bedrock's open-weight models and Azure AI Foundry, with what
they add to this design -- a per-model endpoint, a resource address of the
customer's own, per-model upstream names, and Bedrock geographies -- are in
[providers-together-gemini-bedrock-azure.md](providers-together-gemini-bedrock-azure.md).
The decision-model type (`typesafe`) and the `decisions` /
`serves_traffic` capabilities are in [classifier-models.md](classifier-models.md).

## Added models

An organization may also add a model a vendor launched before `providers.json`
lists it, directly on any traffic-serving built-in provider (every catalog type
except `typesafe`, which has no generation endpoint):

- **Shape**: `{id, upstream_id?, wire?, context_1m?, rates}` inside `models:`.
  `rates` (`input` and `output` in USD per million tokens, optional cache rates
  completed by `parse_rates`; the provider form also requires `cache_read` up
  front so cached turns are not charged at full input rates) is required so
  every model on a built-in provider prices accurately for benchmark
  quality-vs-cost curves, usage spend, spend caps, and auto-routing
  `rank_prices`.
- **Shared model facts and host defaults**: an added model starts from any
  shared per-model capability declaration in `providers.json` (`models[id]`,
  excluding `context_1m`, which stays the row's own boolean), then overlays the
  host's defaults on `TypeSpec` (`gemini`'s mid-conversation `system`
  behaviour, `bedrock`'s refusal of hosted search, non-Anthropic Messages hosts
  not verifying Anthropic thinking signatures, `meta`'s search `max_uses`, and
  Azure Responses' hosted search); any remaining model-specific capabilities
  stay fail-open. Single-wire hosts fix `wire` and `other_wires`; multi-wire
  catalog hosts (`bedrock`, `azure-foundry`, `opencode-go`) expose their
  `selectable_wires` in the vocabulary (routing `anthropic_messages` on
  `azure-foundry` to `{endpoint}/anthropic`).
- **Aliases, billing basis, and graduation**: added models whose `id` contains
  no `/` participate in generated bare aliases and `bare_alias_fallback` like
  catalog models, and record cost under the provider's billing basis (`notional`
  on subscriptions, `billed` on metered accounts). Because `compile` branches on
  `rates` presence before looking up `TypeSpec::model`, a later release adding
  the model to `providers.json` never breaks an existing draft; the control
  plane matches added rows against `model_upstreams` (normalizing Bedrock
  geography prefixes and falling back to `id`) so the organization can switch
  the row to the built-in entry in one click, rewriting draft routing, alias,
  and classifier references if the local `id` differed.

## Implementation notes

What was built, and where it departs from or adds to the sections above.

**Scope.** Two changes. The first (PR #35) covers the Rust core (`catalog.rs`, `compile.rs`, `registry.rs`, `config.rs`, `validate.rs`), the gateway (the alias walk, per-model wire and price keys) and `router publish`. The second (PR #36) covers the control plane: the store migration, `compile.ts`, the type-picker form, the publish view's alias table, and the import tool's type detection (`convert.rs`).

**Expansion happens at publish.** `compile::compile` expands typed providers and derives `aliases:`. The validator runs it first and returns the compiled document in its report (`compiled`, `aliases`, `warnings`); that document is what is stored and what the gateway loads. The gateway never reads the catalog, so a catalog edit reaches an organization only when it republishes.

**Untyped is refused at publish by construction, not by the validator.** A document in which no provider names a `type:` still compiles to itself, unchanged, which keeps compiling idempotent and keeps `router publish` taking an untyped file (the check scripts publish those, because a typed provider's `base_url` cannot point at a mock). The control plane cannot produce one: `org_providers.provider_type` is `not null`, and migration 007 deleted the untyped rows it had (development organizations only; routing rows, keys, captures and published versions were kept). A document that *mixes* typed and untyped providers is refused.

**The control plane stores what the validator returns.** `compile.ts` writes the authored document; the report's `compiled` is the expanded snapshot, and that is the version row. A validator that accepts without returning one is a 503, not a document to store.

**Import converts, on the gateway.** `/internal/config/convert` (`convert.rs`) recognises an untyped provider's type by the host, billing and credential forwarding it states (billing only when written: pre-type files left a forwarded subscription at the metered default), maps its model ids onto catalog ids through their upstream ids, expands globs over the catalog, merges same-type providers naming the same credential, and renames routing list entries and the classifier to the namespaced id each legacy name reached. A model the catalog does not list is dropped and reported; a provider no type matches is refused naming the nearest. `legacy-config.yaml` converts and validates.

**The routing template resolves at enable.** Its lists name bare ids, which a list may not. Enabling routing rewrites each to `<first provider with it enabled>/<model>`, the owner rule of §4; one nobody serves stays bare, for the validator to name.

**Hand-written aliases and the fallback policy** are stored in `org_aliases` / `org_alias_options` and `org_alias_settings`. Aliases are authored by importing an `aliases:` section (`POST /api/config/import`; pasting in the UI went in #184); the policy has a control on the Providers screen.

**A snapshot's `aliases:` key selects its semantics.** A snapshot with `aliases:` (even `[]`) loads namespaced: `provider/model` ids, bare names only through aliases, no globs. One without it is a legacy snapshot and keeps its old meaning (bare ids, first writer wins, globs), so no live organization's routing changes before it republishes.

**Catalog shape.** The file has a shared `models` section plus `types`, as described under [Catalog File](#catalog-file). Per-type overrides are field by field, so Bedrock's `supports_hosted_search: false` does not erase a shared `context_1m`. A test holds every key in the file to one something reads, because a flattened capability map cannot deny unknown fields.

**Authored typed provider.** It takes `id` (defaults to the type's name), `type`, `credential`, `region` (Bedrock only, where it is required) and `models`. Any field the type fixes is refused by name. A typed provider published without a credential is compiled with `optional: true`, so its models answer 403 naming the fix rather than going upstream unauthenticated. Types that forward the caller's own credential (`anthropic-subscription`, `openai-subscription`) are the exception, because there no key is the ordinary setup.

**Whose credential is forwarded.** A caller brings one credential, from one vendor, and no wire says which. So forwarding turns on the provider's type alone. Claude Code's credential (its `claude-cli` user-agent, or the `oauth-2025-04-20` beta) goes only to an `anthropic-subscription`, because an Anthropic subscription is usable from Claude Code alone. Any other client's goes only to an `openai-subscription`. The compiler writes the type into each provider as `provider_type` (not `type`, which marks an authored provider), and a provider without one, whether hand-written or from a snapshot published before 2026-10-19, forwards nobody's. Where a caller's credential is not sent and the provider holds no key of its own, routing treats the option as unavailable and a list or alias moves to a sibling; named, it is a 403. `chatgpt-account-id` travels only with a forwarded credential. Compile warns about a list every model of which is such a subscription, since a list with nothing servable falls back to its head rather than to another list.

**`routing.bare_alias_fallback`** is consumed by the compiler and removed from `routing:`. A `routing:` section that held nothing else is dropped.

**The alias walk is the list walk.** `routing::pick_among` serves both. At decision time the gateway skips options the health memo has down (per credential scope), then makes one hop on a refusal `worth_avoiding` accepts (429, 529, 503, unreachable), exactly as a routing list does. A 400 or 401 never falls over, and neither does a namespaced id. The body is reshaped for whichever option serves, owner included: a remedy changes the body and not the model, so it is not part of what naming an alias with fallback consents to. (Until 2026-10-09 the owner kept its bytes, which left prod's `qwen3.8-max` -- both hosts declining a mid-conversation `system` -- refusing every Claude Code turn.)

**Pricing.** `Resolved::price_key()` is the one rule for where a catalog model's price is. An explicit `price` wins, and its missing `list` defaults to the provider's list, not `bedrock`, because an explicit key is a vendor name. Without one, Bedrock prices under `bedrock` (unwrapping the inference-profile id) and everything else under its provider's list. The classifier and the capture row price through it, so there is no second derivation to drift. Since custom providers (#238), the request path's model facts and publish's price check read `Resolved::rates()` instead: a custom model's own `rates` when it has them, otherwise the price table at `price_key()`, which is the same lookup for every catalog model. Publish exempts a custom model with no rates, and its capture row takes its cost from the response first ([custom-providers.md](custom-providers.md), Cost).

**Vocabulary.** `GET /internal/config/vocabulary` now serves `provider_type`: each type with its transport, billing, whether it forwards the caller's credential, and catalog model ids, for the form's type picker, credential hint and model checkboxes.

**Not covered end to end.** A typed provider's `base_url` is fixed by its type, so `scripts/*-check.py` cannot point one at a mock upstream. The alias walk is covered in-process against a stub upstream (`app.rs`, `a_bare_alias_falls_over_…`), using the compiled form.
