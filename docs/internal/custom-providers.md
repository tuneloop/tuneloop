# Custom providers: replays through your own gateway

Status (2026-12-11): built. Designed 2026-11-20. The Rust core and gateway
are PR #238 and the control plane is PR #241, stacked on it; both reached
main on 2026-11-21. See [Implementation notes](#implementation-notes). A
custom provider is added from Gateway → Providers; the form's layout is in
[gateway-ux.md](gateway-ux.md).

Many teams already run an LLM gateway — a LiteLLM proxy, an OpenRouter
account — that reaches far more models than they hold provider keys for. Today
they can't replay a session on any of those models, because every provider we
serve is a catalog type that names its vendor's own address and key. A
**custom provider** is a provider whose address, key and model names are the
user's: our gateway sends traffic to their gateway, and everything that hangs
off our gateway (capture, routing, studies, spend) keeps working.

Switchyard (NVIDIA NeMo) was looked at and is out of scope: it is a routing
library embedded in other gateways, and its own server is demo-only.

## Decisions (the user's, 2026-11-20)

- **One free-form `custom` type**, not a type per gateway product mapped onto
  the catalog. The form offers presets for LiteLLM and OpenRouter.
- **No capability checks.** A custom model declares nothing, so no remedy
  rewrites its requests: traffic goes as is, and what fails, fails. That
  includes effort: a study's effort reaches the model unrounded.
- **Pinning and fallbacks are the study's to set up.** A user comparing models
  configures entries that pin a provider; one happy with the gateway's own
  load balancing and fallbacks doesn't.
- **Cost comes from the response** where the gateway reports it.
- **Translate as little as possible.** Each model lists the wires its gateway
  serves it on; the caller's wire picks the endpoint when listed.
- **Which model actually answered is not tracked**, for now.

## What a custom provider is

Authored, as the control plane would write it (the credential sealed, as
every provider's is):

```yaml
providers:
  - id: litellm
    type: custom
    base_url: http://host.docker.internal:4000
    credential: {kind: api_key, key: <sealed>}
    headers:
      x-litellm-include-cost-in-streaming-usage: "true"
    wires: [anthropic_messages, openai_responses]
    models:
      - id: opus
        upstream_id: claude-opus-4-7          # the LiteLLM alias
        rates: {input: 5, output: 25, cache_read: 0.5}
      - id: opus-bedrock
        upstream_id: bedrock/us.anthropic.claude-opus-4-7   # one deployment
        body: {disable_fallbacks: true}

  - id: openrouter
    type: custom
    base_url: https://openrouter.ai/api
    credential: {kind: api_key, key: <sealed>}
    wires: [anthropic_messages, openai_responses]
    models:
      - id: anthropic/claude-opus-5.5
        context_1m: true
      - id: opus-anthropic
        upstream_id: anthropic/claude-opus-5.5
        body: {provider: {order: [anthropic], allow_fallbacks: false}}
        wires: [anthropic_messages]
```

Per provider:

- **`base_url`**: the gateway's root; the wire's path (`/v1/messages`,
  `/v1/responses`, `/v1/chat/completions`) is appended as for any provider.
- **`credential`**: a key, sealed like every other. Because the provider holds
  its own key, its models are served to the Mining key, so studies can use them
  (unlike `anthropic-subscription`, which only passes the caller's login on).
  Optional: without one the gateway is asked unauthenticated, as a local
  LiteLLM with no master key expects. Such a provider's models are not
  offered to studies, though: `miningModels` (`packages/store/src/sandbox.ts`)
  lists only providers that hold a credential.
- **`auth_header`**: the header the key goes in, as the key alone. Absent, it
  is `Authorization: Bearer`, on every wire. Both LiteLLM and OpenRouter take
  Bearer on every endpoint. LiteLLM has a trap here: an `Authorization` value
  without `Bearer ` parses to an empty key and outranks `x-api-key`, so the
  default must stay Bearer-only.
- **`headers`**: fixed headers sent on every request, over any the client sent
  by that name, for whatever sits in front of a company gateway and for gateway
  switches like LiteLLM's streaming cost. A credential's header (`authorization`,
  `x-api-key`, `api-key`, the `auth_header`) and the request's own framing
  (`host`, `content-length`, …) are refused: a key belongs in `credential`,
  sealed.
- **`wires`**: the wires the gateway serves its models on, the first being
  each model's own. Required.

Per model:

- **`id`**: ours; served as `<provider>/<id>`. A second slash is fine:
  registry keys are the exact `provider/model` string (`registry.rs:325`) and
  compile takes the provider from the first segment.
- **`upstream_id`**: what the gateway calls it; defaults to `id`.
- **`wires`**: in place of the provider's, for one model.
- **`context_1m`**: advertise it with a `[1m]` suffix, so Claude Code sizes
  its context for a 1M window. Only a promise to the client; nothing checks it.
- **`body`**: top-level fields set on every generation to this model, over
  the client's, on the body as sent (translated or not). This is how pinning is
  written (below). It may not set `model` or `stream`.
- **`rates`**: per-million-token USD rates, optional (see Cost): `input`,
  `output`, `cache_read`, `cache_write_5m` and `cache_write_1h`. `input` and
  `output` are required. A cache rate left out is charged as input, and a
  one-hour write as a five-minute one (`parse_rates`, `compile.rs`).

It compiles to an ordinary `Provider` with `provider_type: custom`, its
`base_url`, and each model's wire and `other_wires`, the same fields the
multi-wire hosts use. A custom model carries no capability declarations, and
no bare alias is generated for it: it is reached as `<provider>/<id>` only.

## Presets

The form's first question is which gateway. A preset fills defaults; every
field stays editable.

**The user says which gateway it is; we don't infer it.** The form asks for
the preset before anything else, so nothing is pre-selected. A suggestion by
address was planned: OpenRouter by its host (`openrouter.ai`) and LiteLLM by
the `x-litellm-version` header its responses carry
(`proxy/common_request_processing.py:2966`). Only the first exists, as
`presetForAddress` (`packages/config/src/custom-providers.ts`), and nothing
calls it.

**A preset lives in the control plane only.** It fills plain fields
(address, auth, fixed headers, wires per model) and chooses which model list to
call and how to read it. The control plane keeps the preset's name so it can
show it and reopen the form. The published snapshot carries the fields alone,
so the gateway never branches on which gateway it is talking to. Anything a
gateway needs that these fields can't express is a reason for a new plain
field, not for a branch on the preset.

| | LiteLLM | OpenRouter | Other |
|---|---|---|---|
| Address | asked | `https://openrouter.ai/api` | asked |
| Auth | Bearer | Bearer | Bearer, editable |
| Model list | `/model/info`, then `/v1/models` | `/api/v1/models/user`, then `/api/v1/models` | `/v1/models` |
| Wires per model | Messages + Responses | Messages + Responses | asked |
| Extra headers | streaming cost switch | — | — |

## Wires

LiteLLM and OpenRouter serve every model on both Messages and Responses, so
their presets list both for each model. A Claude Code turn then always goes to
`/v1/messages` and a Codex turn to `/v1/responses`, and our gateway translates
nothing. Where the gateway has to translate (GPT on LiteLLM's `/v1/messages`,
say), that is the gateway's translation, and the user's choice of gateway.

Under "Other" the user lists the wires per model. A caller whose wire is not
listed gets the model's first listed wire, translated by us, as for any
provider (`resolve_inner`).

## Listing models

The user picks models from the gateway's list rather than naming them:

1. **Address and key.** The control plane asks the gateway to read the
   model list (`/internal/custom/fetch`), so the list call is held to the
   network rule a request is. The key is the one the form just received, or
   for a saved provider the one it holds, opened by the control plane for
   that one call and sent no further than the gateway.
2. **Tick the models to use**, in a searchable list that can select every
   model shown at once. Nothing starts ticked: OpenRouter lists hundreds,
   every enabled model is written into the snapshot by name (there are no
   globs), and each one shows in the routing and study pickers. A LiteLLM key
   usually reaches a handful, so selecting them all is one click there. A
   ticked model needs nothing more: its `id` and `upstream_id` are the listed
   id, its wires the preset's, no `body`, and its price the listing's.
3. **Edit a model, optionally**: add a pinned variant (a second entry with a
   `body`), set wires under "Other", or type a price the listing lacked.

Typed names are for when listing fails, and for a name the list doesn't show,
such as a LiteLLM deployment named by its backend string. A typed name gets the
same defaults, except that under "Other" its wires must be given. Fetching the
list again shows models added since; the snapshot holds only what was enabled
at publish.

- **LiteLLM**: `/model/info` works with an ordinary virtual key and lists only
  that key's models. It gives the alias (`model_name`), the backend behind it
  (`litellm_params.model`, e.g. `bedrock/us.anthropic.claude-opus-4-7`) and
  per-token prices. Both names are offered, since the backend string is how a
  deployment is pinned. `/v1/models` is the fallback: ids only.
- **OpenRouter**: `/api/v1/models/user` with the key (filtered by the account's
  provider and privacy settings), else `/api/v1/models`, which needs none. Each
  entry carries `pricing`.
- **When listing fails** (no such endpoint, a key not allowed to list, an
  unexpected shape) the form says so and the user types model names.

## Pinning

Neither gateway carries a pin in the model id alone.

- **OpenRouter** pins with a `provider` object in the request body:
  `{order: [anthropic], allow_fallbacks: false}`, plus `only`, `ignore` and
  `sort`; an `order` entry may name an endpoint variant (`deepinfra/turbo`).
  Claude Code never sends one, so it goes in the model's `body`. Two other ways
  need nothing from us: provider settings on the OpenRouter account, which
  apply to every request it makes, and a preset as the model id
  (`@preset/slug`), documented for chat completions only.
- **LiteLLM** pins by name. An alias is load-balanced over the deployments
  behind it; naming a deployment's backend string instead goes to that
  deployment alone (`proxy/route_llm_request.py:1124`, `specific_deployment`).
  Whether a virtual key restricted to certain models may name a backend string
  is not checked. Admin-configured fallbacks go off with
  `body: {disable_fallbacks: true}`.

A pinned and an unpinned variant are two entries, and a study picks between
them as between any candidates.

## Cost

Per request, the first of these that applies:

1. **`usage.cost` in the response**, in dollars. OpenRouter puts it on every
   response, streamed ones included. LiteLLM adds it to a stream only when the
   request carries `x-litellm-include-cost-in-streaming-usage: true`, which its
   preset sends, in Messages' `message_delta` usage and a chat chunk's
   (`proxy/common_request_processing.py:5973`).
2. **`x-litellm-response-cost`**, the header LiteLLM sends on non-streamed
   responses. Read whenever present, whatever the preset: no other upstream
   sends it, and both gateways use the same `usage.cost` field, so reading
   cost needs no preset either.
3. **The model's `rates` × the reported tokens.** Rates come from the listing
   (both gateways list per-token rates) or are typed in.
4. Otherwise absent (`CostAbsent::UnknownModel`). Never the price table's: a
   custom provider names a price list (`custom`) that has no entries, so a
   model named like a catalog one is not priced as it.

A figure from 1 or 2 is what the gateway says this key was charged. LiteLLM
computes it from its own price table or the admin's custom prices; it is not an
invoice, and LiteLLM sends nothing at all for a model whose price it doesn't
know. Both kinds are recorded as `billed` (a spend total sums every billed row,
and this is spend), with the source in `price_table_version`: `reported` for 1
and 2, `snapshot` for 3.

What needs a price before a request exists:

- **Routing ranks by `rates`.** Every model in a routing list needs a rank
  price at publish, and a signal-routed study's configs and a current-routing
  baseline are routing drafts. So a custom model without `rates` publishes,
  but can't be in a routing list or in a signal-routed study; the refusal
  names `rates`. A study of models alone runs each model as itself, not as a
  draft (#205), so there it needs no `rates`. The listings carry prices, so
  the form normally fills them.
- Not a study's cost estimate, which weighs the chosen sessions' own costs
  (studies.md, "The cost estimate"), not the candidates' prices.
- **Spend caps** read `requests.cost_usd`, so a request with no cost is
  invisible to them. Both presets' gateways report one, so this is a model on
  "Other" with no `rates`.

## Network reach

A custom `base_url` is any address the user writes, which on the hosted
gateway lets a tenant point it at our own network. So, by default:

- `https://` only.
- Loopback, private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local
  (169.254/16, which holds the cloud metadata address, and fe80::/10), CGNAT
  (100.64/10), unspecified, multicast, broadcast and reserved addresses are
  refused, as is an IPv6 address carrying one (`::ffff:10.0.0.1`, NAT64's
  `64:ff9b::/96`). A name is checked on what it resolves to, at connect time,
  by the resolver of a connection pool custom providers alone use, so it can't
  be pointed inward later. An address written as an IP never reaches a
  resolver, so it is checked before the request is sent, and the scheme with
  it; either refusal is a 403 naming the setting below.
- A custom address is not prewarmed at boot.
- The control plane's model-list call is the same exposure and gets the same
  rule, and so does a custom provider named as the classifier: the gateway's
  live classifier and the CLI's (`router labels`, `router classify`) send its
  calls on a pool held to the rule. The rule itself is one module,
  `tuneloop_core::reach`, which each client's resolver reads.
- A classifier call is sent as the provider's requests are: its key in its
  `auth_header`, its fixed `headers`, its model's `body` fields, and no key
  at all when it has none.

Most company gateways sit behind a VPN the hosted gateway can't reach anyway.
The local stack can, so `docker-compose.yml` sets
`ROUTER_CUSTOM_PROVIDERS_PRIVATE=allow` on the gateway, which lifts both rules:
`http://` and private addresses allowed, e.g.
`http://host.docker.internal:4000` for a LiteLLM on the developer's machine.
Compose sets it on `mining` and `replay` too, where `router labels` runs.
It belongs to the deployment, not to an organization, and any other value
stops the gateway at boot.

## What our gateway still does

- Capture, sessions, routing and studies, unchanged: a custom model is a
  model like any other once compiled.
- Health marks: a 429, 503, 529 or 502 still marks the model down
  (`health.rs:209`), so a LiteLLM key's own rate limit moves a routing list to
  its next option.
- **Errors inside an HTTP 200 are not handled.** OpenRouter sends some
  failures as mid-stream error events or as a non-streamed error body under
  200, as z.ai's Responses endpoint does today. The harness sees the error;
  our request row says 200, so failure counts and health marks miss it. This
  is a fix for every such host, not this design.

## What this reverses

- **"No `custom` type"** ([provider-types-and-catalog.md](provider-types-and-catalog.md),
  §1). The catalog types are unchanged; `custom` is their one exception, with
  no catalog models of its own.
- **"A typed provider only ever reaches the vendor its type names"** (the host
  allowlist, `EndpointSpec`, `catalog.rs:215`). Still true of catalog types; a custom provider
  is guarded by the network rules above instead.
- **Every model has a price at publish.** A custom model may publish without
  `rates`; one in a routing list still needs them, to be ranked.

## Pieces

- **Core** (built): the `custom` branch in `compile.rs`; new `Provider` fields
  `auth_header` and `headers`, and per-model `body` and `rates`. `Provider`
  denies unknown fields, so a snapshot with a custom provider won't load on a
  gateway from before this change.
- **Gateway** (built): the auth header and fixed headers; the body merge; cost
  from the response; the address rules.
- **Control plane** (built, #241): migration 017 (the custom columns on
  `org_providers` and `org_provider_models`, kept null on catalog providers),
  the preset's name, the gateway's `/internal/custom/fetch` for model lists,
  the custom form with presets, the pick list and the typed-name fallback.
  Importing a custom provider in YAML (`POST /api/config/import`) is refused:
  the import's provider `type` must be a catalog type.
- **Measured once per preset, by hand** (2026-11-20): Claude Code and Codex
  sessions through OpenRouter and through a local LiteLLM, both wires, cost
  read back from each. All untranslated, prompt cache read on each second
  turn, cost the gateway's own.

## Implementation notes

- **`custom` is a `ProviderType` with no catalog entry.** It is not in
  `ProviderType::ALL` and `ProviderType::parse` never returns it; `compile`
  recognises the spelling first and builds the provider from what was written
  (`expand_custom`). Snapshots name it as `provider_type: custom`, which is how
  the gateway tells a custom provider apart (`Resolved::is_custom`).
- **What a custom provider adds** travels on `Resolved::custom`
  (`CustomTraits`): the auth header, fixed headers, body fields and rates.
  Empty for every catalog type, so nothing on their path changes.
- **Not covered end to end.** The in-process tests compile a custom provider
  through the real compiler and send Claude Code and Codex turns through the
  gateway to a stub, and no check script runs one. A real LiteLLM and
  OpenRouter were tried once, by hand (Pieces, above).
