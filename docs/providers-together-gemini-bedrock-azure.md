# Together, Gemini, more of Bedrock, and Azure AI Foundry

Extends [provider-types-and-catalog.md](provider-types-and-catalog.md);
everything there still holds. Vertex and OpenRouter as a traffic provider are
deliberately not here (§8).

Most of these types are catalog entries and nothing else. This note covers the
places where "a type fixes everything but the credential and a region" does
not hold, and what the adapters do for hosts other than Anthropic and OpenAI.

## 1. What a person sets up

The same flow for every type: **Providers → New provider → type → name →
credential → models → Publish**, then put the models in tiers or aliases and
mint a key. What differs per type:

| Type | Credential | Also asks for | On the provider's side, first |
|---|---|---|---|
| `together` | API key | — | A key at api.together.ai, with credit |
| `gemini` | API key | — | An AI Studio key on a project **with billing** (the free tier's limits are too low for an agent, and its prompts may be used for training) |
| `bedrock` | Bedrock API key, or AWS access key | Region | Model access enabled per model in that region; Anthropic's first-use form |
| `azure-foundry` | API key | Resource address; a deployment name per model | A Foundry resource, and a deployment of each model to be used |

## 2. Per-model endpoints

A provider had one `base_url`. Two of the new cases are one account answering
different models at different addresses:

- **Bedrock** serves Claude (InvokeModel) and GPT (`/openai/v1/responses`) from
  `bedrock-runtime`, and its open-weight models only from a second host,
  `bedrock-mantle.{region}.api.aws`, at `/v1/chat/completions` with no `/openai`.
- **Azure AI Foundry** serves Claude under `{resource}/anthropic` and
  everything else under `{resource}/openai`.

So a model may carry its own `base_url`. The catalog writes it as a template
over `{region}` and `{endpoint}`; the compiler fills it in at publish, and the
snapshot carries the concrete URL (`ModelSpec::Mapped::base_url`). The
registry answers "what URL is this model at" in one place
(`registry::model_base_url`), which also absorbed the relay's special case for
GPT on `bedrock-runtime`: a snapshot published before this, with no per-model
URL, still resolves to `/openai` exactly as it did.

## 3. A resource of the customer's own

`azure-foundry` is the first type whose host is not the vendor's: every
customer has a resource with a name of their choosing. Two catalog fields
express that, and both are data rather than code:

- **`endpoint: {hosts, example}`** — an instance must give `endpoint:`, an
  `https://` origin with no path on one of `hosts`. The host allowlist is the
  point: a tenant-written field must not be able to point the gateway's sealed
  credential at an address of the tenant's choosing. A resource URL pasted with
  `/openai/v1/chat/completions` on the end is refused with the shape to use
  rather than becoming a base every path is appended to again.
- **`custom_upstream_ids: true`** — a model entry may be `{id, upstream_id}`.
  Azure deployments are named by whoever created them; the catalog still says
  what the model *is* (its wire, capabilities and price), and the instance only
  says what its account calls it. Priced as the catalog model, whatever it is
  called.

The control plane stores both (`org_providers.endpoint`,
`org_provider_models.upstream_id`, migration `009`), offers them on the form
only for a type whose vocabulary entry says so (`endpoint_example`,
`custom_upstream_ids`), and accepts the same two spellings in a pasted document.

## 4. Bedrock in any geography

An inference profile is only invocable from a region in its own geography,
and the catalog spells Claude's profiles for the US
(`us.anthropic.claude-opus-5`). The compiler moves each profile id into the
provider's geography (`bedrock::inference_profile_geography`: `us-gov-`, `us-`, `eu-`,
`ap-` → `us-gov.`, `us.`, `eu.`, `apac.`), and refuses at publish, naming the
model, a region it has no geography for. Pricing is unaffected: a profile id is
priced by unwrapping it to the vendor and model, whatever its prefix.

### What each Bedrock model is reached through

Bedrock has three OpenAI-compatible routes and each model works on some of
them only (probed 2026-10-08). The catalog pins each model to the one that
works, as its `base_url`:

| Route | Models | Notes |
|---|---|---|
| `bedrock-runtime` InvokeModel | Claude | unchanged |
| `bedrock-runtime …/openai/v1` | GPT; **Kimi K3, Grok 4.6, Grok 4.7** | the newest open models exist only here, as `global.` profiles -- invocable from any region and 10% under `us.` |
| `bedrock-mantle …/v1` | Qwen3-Coder 480B/Next, Qwen3 235B, GLM 5 / 4.7, Kimi K2.5 / K2-Thinking, DeepSeek V3.2, MiniMax M2.5, Devstral 2, Mistral Large 3, gpt-oss-120b | in-region only; no cached-read price |
| `bedrock-mantle …/openai/v1` | Grok 4.3 | `/v1/responses` on Mantle hangs for it rather than erroring |

Mantle is a separate IAM service: an access key signs for `bedrock-mantle`
(`bedrock::signing_service`), a bearer key needs no signing. The open models
are priced from their own list, `aws-bedrock`, keyed by catalog id; the
existing `bedrock` list name unwraps `vendor.model` ids and cannot price
`qwen.qwen3-coder-next`.

## 5. Gemini

Reached through Google's OpenAI-compatible endpoint
(`https://generativelanguage.googleapis.com/v1beta/openai`), so on the
chat-completions wire and its existing adapter. Four Gemini behaviours the
adapter handles, each a test in `translate.rs`:

1. **Parallel tool calls carry no `index`.** Each arrives whole, in a chunk of
   its own, so a delta with an id the stream has not seen is a new call
   (`chat_tool_slot`), not more of call 0.
2. **A streamed turn that called tools finishes `stop`.** A turn that produced
   a `tool_use` block ends `tool_use` whatever the host said; `end_turn` would
   leave Claude Code never running the tools.
3. **Thought tokens are billed but reported only in `total_tokens`.**
   `completion_tokens` leaves them out and there is no `reasoning_tokens`, so
   output is the larger of `completion_tokens` and `total - prompt`
   (`openai::chat_output_tokens`), for both the client's display and the
   captured cost.
4. **Every tool-call step of the current turn needs a thought signature.**
   Gemini puts an opaque `extra_content.google.thought_signature` on the first
   call of a step and refuses the next request without it ("Function call is
   missing a thought_signature"). Anthropic's shape has exactly one place a
   client keeps an opaque string and returns it -- a thinking block's
   `signature` -- so the signature travels there, prefixed
   `tuneloop:gemini:`, and is restored onto its call on the way back. A step
   that has no signature (history from another model, or a client that dropped
   the block) gets Google's documented stand-in,
   `skip_thought_signature_validator`, which costs some reasoning quality and
   is the only alternative to a 400. Only the current turn is checked, and only
   a Gemini model is ever sent the field. Claude Code keeps the block and
   resends it, `--resume` included. From Codex there is nowhere to keep one, so
   a Codex turn on Gemini always takes the stand-in.

Gemini accepted everything else Claude Code sends: tool schemas with `$schema`
and `additionalProperties`, a mid-conversation `system`, `json_schema`
output. Its reasoning-effort ladders differ per model (Pro has no `none`,
Flash-Lite has `minimal`, none has `xhigh`), declared as
`reasoning_effort_levels` so routing steps around them.

## 6. Azure AI Foundry

One type, `azure-foundry`. The resource address is
`https://<name>.services.ai.azure.com` (`.openai.azure.com` and
`.cognitiveservices.azure.com` are accepted too); Claude is served from
`{endpoint}/anthropic` on Messages, GPT from `{endpoint}/openai` on Responses,
and DeepSeek, Kimi, Grok, Mistral Large 3, Llama 4 Maverick and gpt-oss from
`{endpoint}/openai` on chat completions. The key authenticates as the gateway
already sends it -- `x-api-key` on Messages, `Authorization: Bearer` on the
OpenAI formats -- so no Azure-specific auth exists.

Foundry refuses the whole request for one of the betas Claude Code sends,
`advisor-tool-2026-03-01`, and accepts the other fourteen. The type's
`refused_betas` takes exactly that one out of `anthropic-beta`. A denylist
rather than an allowlist, so a beta Claude Code adds later still reaches
Azure; the record keeps what the client sent.

The catalog's upstream id is Foundry's default deployment name (the model name:
`gpt-5-mini`, `DeepSeek-V4-Flash`); a customer who named a deployment
otherwise gives that name beside the model. Claude bills through Marketplace at
Anthropic's rates and GPT at OpenAI's, so those entries price from the
`anthropic` and `openai` lists; the rest from `azure-foundry`. Not in the
catalog yet, for want of a published Azure rate: Grok 4.7, Kimi K3, DeepSeek
V4.1 Flash, and the Qwen models Foundry offers (only small ones).

## 7. What every translated host gets

- **A thinking block Anthropic never signed is removed before an Anthropic
  upstream sees it** (`peek::strip_unverifiable_thinking`). A turn served by
  GLM, Kimi or Gemini reaches Claude Code as a thinking block with an empty or
  gateway-written signature, and Anthropic verifies every signature, so a
  conversation moved to Claude by routing, a fallback or the person would 400.
  The check is a byte scan, so an ordinary Claude conversation is never parsed.
- **`/v1/chat/completions` is its own inbound wire**, not a spelling of
  Responses.
- **An assistant turn that is only tool calls sends `content: ""`, not `null`.**
  Both are legal; Together's gpt-oss refuses `null` ("prompt cannot be empty").
- **A translated request takes the provider's path prefix off**, as a relayed
  one does. Gemini's endpoint has no `/v1`, and neither does the ChatGPT backend
  `openai-subscription` points at.
- **An effort rung the model lacks is moved to one it has**, on a named model
  whose wire differs from the client's as well as on routed traffic: that body
  is rewritten by the adapter anyway, so there is no verbatim guarantee to keep.
  It moves *up* to the next rung the model declares, and down only past its top
  -- Claude Code's default `high` becomes `xhigh` on Together's Qwen 3.8 Max
  (low/medium/xhigh), and `max` becomes `high` on Gemini.
- **A tool-call id that only numbers calls within a response is replaced.**
  Grok on Bedrock Mantle starts every response at `call_0`, which would leave a
  conversation with several `tool_use` blocks sharing an id. An id that is only
  `call_<n>` is shown to the client as one minted from the response; any other
  (Kimi's `functions.Read:0`, which its model reads back) is kept.

## 8. Not here, and why

- **OpenRouter as a traffic provider.** Left for later: pass-through only, and
  the cache question (its backends hold separate caches) is unresolved. The
  `openrouter` type exists, serving only Jev to the classifier
  ([classifier-models.md](classifier-models.md)).
- **Vertex.** Needs a transport of its own (OAuth from a service account,
  `:streamRawPredict`).
- **402 as a reason to fall back.** A payment failure is a misconfiguration in
  the same family as a 401, which `health::worth_avoiding` refuses to route
  around silently; the only host here that sends one is OpenRouter.

## 9. Verifying

With `TOGETHER_AI_KEY`, `GEMINI_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK`,
`AZURE_QWEN_KEY` and `AZURE_QWEN_ENDPOINT` in the environment (a provider whose
keys are absent is skipped):

```sh
cargo build
TUNELOOP_TEST_DATABASE_URL=postgres://$USER@127.0.0.1:5432/tuneloop_check \
    python3 scripts/live-smoke.py            # or --provider gemini --model gemini-3.8-flash
```

Per model: one streaming turn from each client wire (Messages, Responses,
chat), a two-turn tool call over Messages, and every captured record checked
for a priced cost. A few cents per full run.
