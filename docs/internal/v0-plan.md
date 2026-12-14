# Tuneloop Router — V0 Plan

> **Design record, not kept current** (2026-12-14). This was `PLAN.md` at the
> repo root, and its status section stops at 2026-09-13. M0–M2 were built, and
> M3's routing decision went on in [auto-routing.md](auto-routing.md) and
> [tier-fallback.md](tier-fallback.md). Most of what §1 leaves out of scope has
> since been built: routing rules and `model: auto`, multi-tenancy and a web
> control plane ([control-plane.md](control-plane.md)). The configuration file
> in §4 is gone: the gateway reads a published snapshot from Postgres, and
> providers list their models through the catalog rather than by glob
> ([provider-types-and-catalog.md](provider-types-and-catalog.md)). §2's reasons
> for Rust, for Bedrock only as an upstream and for forwarding bytes as they
> came still hold. The code is authoritative.

Sources: the product brief and launch post, `tuneloop-enterprise` (pricing table, conventions), and [litellm-notes.md](litellm-notes.md) — a deep read of LiteLLM as prior art. Read that last one alongside this one; most decisions below cite it.

## 1. What V0 is

A **protocol-preserving passthrough gateway** in Rust that a coding agent can be pointed at today. Its job is to be boring and correct on the hot path, and to capture every request/response pair in full, durably, so we can see what agent traffic actually looks like.

It is the substrate for the brief: once traces flow through the gateway, comparison evals have a source of truth, and smart routing has a place to live.

**In scope**
- Configure providers and their models. Mint and revoke gateway API keys.
- Proxy `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `GET /v1/models`, plus a catch-all that forwards and logs anything else.
- Capture the full request, the full response (raw SSE bytes for streams), headers, timings, usage and cost — durably, with no silent loss.
- A CLI to look at it: `router tail`, `router show <id>`, `router stats`.

**Not in scope** — cross-protocol translation, classifiers, routing rules, `model: auto`, retries/failover, budgets, rate limits, multi-tenancy, a web dashboard, redaction. Each has a named seam in §10.

**Proof point:** a full day of Claude Code driven through the gateway, the §9 compatibility rows green, and `router show <id>` printing the complete request and response for any turn.

## 1a. Status — 2026-09-13

M0, M1's streaming path and M2 are **done and dogfooded**. 439 unit tests pass,
six end-to-end check scripts are green, and real sessions have run through the
gateway on every path it serves: Claude Code direct, Claude Code on a claude.ai
subscription, Claude Code via Bedrock, Codex direct, Codex onto a Claude model,
and Claude Code onto a gpt model.

**M3's three building blocks are built and deployed, in shadow.** Turn
detection and cache warmth run in the writer on every request the cluster
serves; the `task_type` classifier runs as a worker over a Postgres queue.
Together they fill six columns and an evidence table that nothing reads — no
tier config, no EV arithmetic, no routing. That is the order §9 sets out: a
routing rule written before the distribution exists is written against an
imagined workload, and the savings figure the launch post publishes is a
counterfactual, which is what the columns hold.

**Two days of cluster traffic has already paid for the order.** Shadow mode
found three things that a router wired to act on its first day would have acted
on wrongly, and each was invisible until the block downstream of it ran:

- **13 false warms**, the one error class the cache table exists to have none
  of, against zero in every replay. Root cause is not the table but its
  placement: the writer scores exchanges in *completion* order while both
  clocks are arrival times, so a short subagent call received later but
  finishing first writes an entry that the longer parent then probes and finds
  live — an entry from its own future. §9's placement note said this "cannot
  happen within one conversation" and that the error would be pessimistic;
  concurrent subagents make it happen, in the expensive direction.
- **A harness class nobody had named.** 36 of the first 108 classified turns
  were Claude Code's activity caption ("Describe your most recent action in 3-5
  words…"). It does not land in `other` where junk is obvious — it asks the
  model to name the file it just touched, so it reads as exploration, and it
  was 76% of `coding:explore`, the largest bucket in the distribution.
- **A detector that could not see what it was testing.** `slash_command_echo`
  read zero over two days while the echoes were plainly present. Claude Code
  batches consecutive user-side content into one message as separate text
  blocks, and `trailing_ask` joined them without stripping reminders, so the
  text always began with a `<system-reminder>` and an opening match could never
  fire. The same join fed the classifier a mash of history and machinery, with
  the real ask at the end where truncation cuts from.

The first was read as client drift before the data was examined, and was not.
The lesson is the one §9 already states about matched strings and now extends
to matchers themselves: record what matched, and check that something ever
does.

**A fourth, found 2026-09-14 by reading the classifier's own inputs.** The
"0 failures" above counts only the turns the classifier could read. Alongside
them sat **148 `not_extractable` rows — every `/v1/responses` turn the cluster
served**, 34% of the queue. `extract` took a bare `&Value` and reached for
`messages`; turn detection, which is wire-aware, had enqueued them correctly.
Two halves built to different contracts, and the failure landed in a status
whose name reads like a turn with no content rather than a format nobody had
written. It is not a headline number that would have caught this — it is
looking at what was actually sent to the model, which is also what showed the
prompt had been carrying a fraction of the context `buildTurnPrompt` specifies.

Turn detection and cache warmth were corrected by replaying them over captured
traffic rather than by reasoning about them, and the replay is kept
(`scripts/routing-replay.py`). `scripts/shadow-report.py` is its counterpart
for what the deployed blocks actually recorded, which is where replay and
cluster diverge — new models, concurrent subagents, other people's sessions:

- The plan's security-monitor signal (`max_tokens: 64` and a 125KB system
  prompt) missed four captured calls that arrive with `max_tokens: 8192`,
  reading each as a developer ask.
- Reading declared-versus-implicit caching off the *request* rather than the
  format wrote entries for prefixes Anthropic was holding nothing for — the
  only false "warm" answers the table has produced in any replay.
- The OpenAI path does not need its own mechanism after all: running-prefix
  digests beat the previous-turn `prompt_cache_key` rule on both false warms
  (1 against 2) and coverage (180/180 against 169/180).

Measured over 782 scored requests and 108 classified turns on the cluster:

| | |
|---|---|
| warm/cold accuracy | 96.3%, **13 false warms** — all one Bedrock model, all the completion-order inversion above |
| prefix-size error | median 1.2%, p90 10.4%, max 131.6% |
| horizon, API calls per decision | median 3, mean 6.2, p90 16, max 46 — about half the corpus's median 6 |
| classifier | 108 turns, **0 failures**, $0.145, p50 908ms, p90 981ms |

The classifier latency is the useful number: it lands inside the 700–1200ms §4
budgets for Haiku, which is the first measurement of a figure the launch post
publishes. It is measured *off* the request path, so it is a fair estimate of
what blocking would cost and not yet the cost itself.

The horizon being half the corpus figure matters for §3: a rebuild amortises
over it, so fewer switches are EV-positive than the 33% replay suggested. That
replay should be re-run against cluster numbers before the savings figure is
quoted anywhere.

| Area | State |
|---|---|
| Config, registry, wildcards, model rename | done |
| `wire` / `transport` split; one `Wire` type for client and provider | done |
| Gateway keys — mint / list / revoke, SHA-256 at rest, in-memory hot path | done |
| `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/healthz`, catch-all | done |
| `/v1/responses`, `/v1/chat/completions` | done — `scripts/codex-check.py` |
| Byte-relay streaming, tee, status-before-stream, abort handling | done |
| Header hygiene, hop-by-hop and blocklist | done |
| Spool → blob store → Postgres, checkpoint after durable write | done |
| Pricing, `cost_usd`, `CostAbsent` reasons | done |
| Anthropic quota capture (`anthropic_limits` jsonb, both credential shapes) | done |
| Bedrock: SigV4, URL construction, body transform, event-stream → SSE | done, against real AWS |
| **Responses → Anthropic Messages** | done — `scripts/codex-anthropic-check.py`, and a real Codex session |
| **Anthropic Messages → Responses** | done — `scripts/claude-openai-check.py`, and a real Claude Code session |
| `router tail` / `show` / `stats` / `keys` / `migrate` / `drain` | done |
| Bedrock `count_tokens`; non-streaming Bedrock end-to-end | **pending** |
| `anthropic-beta` capability mapping | **blocked** — renames cannot be verified (§9) |
| Server-side built-in tools (web search, MCP resources) across a conversion | **parked** — no equivalent exists on the other side |
| Config in Postgres, edited through a UI, picked up live (§4) | **not started** — replaces file hot-reload, which is deliberately not built |
| Drained-spool reclamation (`router prune`) | done |
| Fresh-database migrations | **fixed in 004** — `001_init.sql` named `transport`/`model_transport` while the writer inserted `upstream`/`model_upstream`, so a database built from the migration files rejected every write. Invisible because the dogfooding database predated the rename and was never recreated |
| `capture:` dial (§7) | **parked** — no non-arbitrary criteria for what to drop |
| Body retention: 6 months, then sweep or tier to S3 | **pending** |
| `client_ip`, `error_message` on the record (§7) | **pending** — everything else in §7 is captured |
| `dispatch_ms`, `upstream_ttft_ms`, `classifier_ms` (§9 M3) | done — `scripts/latency-check.py`, `router latency`. Gateway overhead measures **<1ms** on a verbatim relay |
| `CredentialProvider` trait (§4) | **pending** — the `Credential` enum serves the static-env case |
| Per-provider price list (`Wire::price_list` is a stand-in) | **pending** — wrong for third-party hosts, right for everything configured |
| `serde_yaml` is archived (§11) | **unaddressed** — still on 0.9, and downgraded: config is moving to the database (§4) |
| M3 — turn detection (`core::turn`) | **built, corrected three times** — one rule on both wires. Two bugs found only by classifying its output: `activity_summary` was an unnamed harness class (36 of 108 turns), and `slash_command_echo` could never match because `trailing_ask` joined a message's text blocks without stripping reminders. Filtering is now per *block*, with `SYNTHETIC_USER_RE` ported alongside `stripReminders`. The third: `ConversationTitle` was detected only on the Anthropic wire, where it is declared in `output_config`; on the Responses wire it arrives as ordinary user text and was **23 of 60** captured turns. Both harnesses are now matched, and on every item rather than the trailing one — opencode puts the instruction second and the transcript being named *after* it, so a tail-only test read the transcript as the ask. `<environment_context>` joined `is_synthetic` for the same reason: unfiltered it becomes turn 0 of every Codex conversation |
| M3 — cache warmth (`core::cache`) | **built; the table is right and its placement is not** — 99.2%/zero false warm in replay, 96.3% with **13 false warms** on the cluster. Every one is the writer's completion-order inversion, not the table. Fixed by the move to the request path, not before |
| M3 — `scripts/routing-replay.py` | **built** — replays both over Postgres + blobs; it is what corrected the monitor signal, the anchoring rule and the OpenAI path |
| M3 — deployed to the cluster | **done, 2026-09-11; classifier 2026-09-13** — the worker is its own Deployment reusing the gateway's service account for the IRSA role that reaches the blob bucket, and `deploy.sh` restarts both. The ConfigMap is a hand-maintained copy of `router.config.yaml`, so a test pins the classifier model across the two.  `deploy/deploy.sh` builds, pushes and rolls out, and checks the three things that fail silently: an expired ECR token, a build that did not push, and a migration that did not run |
| M3 — shadow mode in the gateway | **built** — both blocks run in the *writer*, filling `turn_kind`, `harness_prompt_kind`, `cache_warmth`, `cache_prefix_tokens` (migration 006). The request path is untouched, so §5's no-parse rule still holds. `scripts/shadow-check.py`, mutation-tested |
| M3 — `task_type` classifier | **built and deployed, 2026-09-13; prompt and extractor rewritten 2026-09-14** — Haiku 4.5 on Bedrock. The first port kept the enum and the wording and dropped most of `buildTurnPrompt`: no `[Assistant]`, no `[Tools used]`, no `[Cumulative tools]`, and a six-turn cap where the processor replays from turn 0. So the model was shown a column of the developer's own messages with no idea what the agent did between them — and rule 2, which classifies "yes, do that" as the work it continues, had nothing to read the continuation *against*. Now ported in full, at a measured 2.2x input tokens (median 2,024/call, $1.25 per 283 calls against $0.62), and resynced to processor **version 11**: the system prompt is a policy rather than a field list — a core rule, an ordered decision procedure, task boundaries — and its two new rules are aimed squarely at what this corpus shows. *"A question inside an implementation is coding:implement, not coding:explore"* and *"the USER'S GOAL, not the agent's activity"* target `coding:explore`, our largest coding bucket and 76% harness caption; *"machinery with no work in flight … is 'other'"* names the 30% of classified asks that are agent-to-agent reports and continuation summaries. Prompt is emitted as per-turn chunks with one cache breakpoint on the last, so consecutive turns in a session re-read rather than re-send — 99.9% of a 23-turn prompt is cacheable prefix, and the breakpoint's position puts the system prompt and tool definitions inside it. `additionalProperties: false` makes the enum binding rather than advice; the processor's `sanitizeClassification` is deliberately **not** ported, because coercing an off-enum label to `other` blends a model failure into a legitimate answer — `ClassifyError::OffEnum` records it as `parse` instead |
| M3 — classifier wire coverage | **fixed 2026-09-14** — `extract` took a bare `&Value` and reached for `messages`, so every `/v1/responses` turn returned `None`. Turn detection meanwhile read both wires correctly and enqueued them, so 148 turns — opencode 143, Codex 5, 34% of the queue — recorded `not_extractable`, a status that reads like a turn with no content rather than a format nobody had written. It now mirrors `turn::read`'s signature exactly (`wire`, `header`, `body`) so the two cannot drift again, and covers all three wires. Replayed over the 60 captured bodies: 23 filtered as harness, 37 extracted, 0 failures |
| M3 — `Session repo` | **from headers, never the body** — Codex states it in `x-codex-turn-metadata.workspaces` with the commit and dirty flag; anything else sends `x-tuneloop-repo`, which Claude Code can do through `ANTHROPIC_CUSTOM_HEADERS`. Claude Code sends **no** header carrying a path — all 24 are session/agent ids, `anthropic-*`, `x-stainless-*` and transport — and its `Primary working directory:` env string was rejected as a source: it is in 59 of 250 captured bodies, in three different places, and is harness prose that can be reworded in any release |
| M3 — classifier placement | **a worker over a Postgres queue** (`router classify`, `crates/cli/src/classify.rs`), not the gateway. The capture task is a single sequential consumer of a bounded channel, so a ~1s call there drops traces; the writer has one consumer and one checkpoint, so it blocks every row behind it. `for update skip locked` gives per-row retry and a restart that resumes |
| M3 — classification evidence (migration 008) | **built** — prompt, raw response, label and cost per *attempt*, appended not overwritten. `task_type` has no ground truth, so a disagreement between two of our own runs is one of the few real signals available |
| M3 — `predicted_complexity`, `steering` | **not taken** — §3's algorithm needs only `task_type`, and the prompt was benchmarked on that field alone. A schema change and a re-benchmark, not a code change |
| M3 — tier config and EV decision | **designed against captured traffic, not built** — EV replayed at 33% saved, on a corpus whose horizon is twice the cluster's. Re-run before quoting |
| Multi-tenant `tenant` derivation (§9 M3) | **seam only** — `CacheScope::SELF_HOSTED` is a constant today; a hosted deployment passes the credential-owning account |
| Shadow table across replicas | **not needed yet** — the table is in-memory per process, and `gateway.yaml` is `replicas: 1`. At two or more, a session landing on a pod that did not serve its previous turn reads cold: a systematic undercount, in the safe direction. Decide before scaling, not before |
| Shadow table on the request path | **open, and now the top of the list** — it lives in the writer, where a `&mut` needs no lock and where completion-order scoring produces the 13 false warms above. A request-path probe reads in arrival order and observes at `message_start`, so the inversion becomes unrepresentable rather than fixed. Costs a lock and a `model: auto` gate on the parse (§5 rule 1) |
| M3 — session correlation with the enterprise store, eval export | not started |
| OpenCode Go as a provider; `optional:` providers; notional pricing for subscription turns | **provider entry, per-provider pricing and the cost-basis column done**, not yet dogfooded; `count_tokens` and per-developer credentials deferred — [docs/internal/opencode-go-provider.md](opencode-go-provider.md) |

A non-streaming request from an Anthropic client to a converted model — Claude
Code's fallback when a stream fails — is answered by asking the upstream to
stream anyway and folding that stream into one message (`core/src/fold.rs`). A
non-streaming Codex request is still refused: Codex always streams, and there is
no fold into a Responses body. Chat completions converts to neither format —
Codex dropped it in v0.153.4 and nothing we serve needs one.

Two §7 fields were dropped on purpose rather than left pending: `sse_blob`
collapsed into `response_blob`, because for a stream the response bytes *are*
the raw SSE, and a second blob would store the same content twice. `req_headers`
and `resp_headers` are columns on the record rather than blob refs, for the same
reason LiteLLM's indexes are too thin — they are queried, not just read back.

## 2. Decisions

**Rust, tokio + axum + hyper-util + rustls.** The data plane is byte-pumping with a stable interface — the artifact that ages best in Rust. `bytes::Bytes` makes the capture tee a refcount bump instead of a memcpy, there is no GC to put jitter in the tail, and memory per concurrent stream is exact. LiteLLM reached the same conclusion from the other direction: their `litellm-rust/` workspace is axum + reqwest + rustls, and their README puts Python on config, routing policy, logging and spend while Rust takes the call.

axum rather than plain hyper or Pingora because our one unusual requirement — choosing the upstream from a field *inside the request body* — is just the order you write your code in when you own the flow, and because the control plane will grow endpoints in the same router.

**Protocol and upstream are two axes, not one.** `Protocol` is the wire shape a *client* speaks to us — anthropic or openai. `Upstream` is how we reach a *provider* — anthropic, openai, or bedrock. They were the same enum while every upstream spoke the protocol its clients did. Bedrock separates them: Anthropic in, SigV4-signed InvokeModel out.

The default is still passthrough — an `anthropic` or `openai` upstream relays bytes untouched, and z.ai (GLM), Moonshot (Kimi) and several OSS hosts expose Anthropic-compatible endpoints, so plenty of non-Anthropic models are reachable without translating anything. `Upstream::relays_verbatim()` is the property the forwarder branches on.

**Bedrock is an upstream, never an inbound format.** Claude Code has a native Bedrock mode (`CLAUDE_CODE_USE_BEDROCK=1`) in which it builds Bedrock URLs, shapes the body, signs with SigV4 from the local credential chain, and decodes the binary event stream itself — no translation happens anywhere. We could insert ourselves into that conversation and merely re-sign, and it would be about a third of the work. We are not going to, for one structural reason: **a client already in Bedrock mode has chosen its provider before we see the request, so `model: auto` can never route it.** Supporting a Bedrock inbound format would buy a shape we would have to abandon.

Note also that a transparent Bedrock relay is impossible even in principle: SigV4 signs the Host header, so changing the host invalidates the client's signature. That is exactly why `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` exists. Any gateway in front of Bedrock has to sign; there is no cheap version.

**Forward request bodies as raw bytes where the upstream allows it.** We peek for `model` and `stream`; for a verbatim upstream the bytes that go out are the bytes that came in. Bedrock cannot: SigV4 signs a hash of the payload, so the body must be final before signing. Those requests set `body_rewritten` and re-serialize explicitly.

**Keep the Bedrock body transform minimal, and grow it only against real failures.** Three changes are structurally required by the Bedrock contract: drop `model` and `stream` (both move into the URL) and inject `anthropic_version: "bedrock-2023-05-31"`. LiteLLM's equivalent does considerably more — rewriting tool `input_schema` types, hoisting `custom.defer_loading` before dropping `custom`, stripping unsupported `output_config` keys — but each of those is a workaround for a particular model-and-feature combination, accumulated over time, and much of it predates the models we care about. We add each one when a real request fails, not on the strength of someone else's history.

**Three axes, not one.** `wire` is a message format — `anthropic_messages`,
`openai_responses`, `openai_chat_completions` — and the *same type* describes
what a client speaks and what a provider serves, so the translation rule reads
as "convert when they differ". `transport` is how a provider is reached, `http`
by default and `bedrock` for the one envelope that rewrites bytes. Naming
formats by API rather than by vendor is what makes z.ai serving
`anthropic_messages` expressible without calling it Anthropic, and what keeps
room for a second OpenAI format that is genuinely a different shape.

The split earns itself immediately in one place: the credential *header* is a
wire concern (`x-api-key` versus `Authorization: Bearer`), while SigV4 is a
transport concern. Fused, those two were the same switch.

**The client's parameters are used as given, and the provider's error is the
answer.** When a client names a model and an effort level, both are sent as
written and a rejection comes back unedited. A capability mismatch -- `effort`
on a model that has none, an unsupported level -- is a fact about the request
that was made, so it surfaces immediately rather than being quietly reconciled
into a third value nobody chose.

Both reference gateways do reconcile. LiteLLM carries per-model booleans
(`supports_adaptive_thinking`, `supports_xhigh_reasoning_effort`); the Go router
clamps an unsupported level to the nearest supported one and promotes a
`disabled` request to a model's lowest always-on level. That is coherent for
*them*: their gateways choose the model, so refusing would punish a client for a
choice it did not make. Ours does not choose yet, so the same code would be
wrong here. Worth noting that the Go router records each adjustment in
`NormalizationNotes` -- and that nothing reads the field, so the correction is
silent in practice.

The reason to care is §11's: a silently reconciled capability corrupts a
comparison. An eval that reads two models at efforts the client never set is
measuring something nobody asked about, and the row does not say so.

This changes when `model: auto` lands (§9 M3). There the client states a
*desired* effort and the gateway picks the model, which makes reconciling the
gateway honouring its own contract rather than overriding the client. The
mechanism to copy then is the Go router's -- a canonical intent checked against
declared capabilities -- with the adjustment recorded somewhere that is actually
read.

*One exception exists today and is not a policy violation.* Translating between
wire formats forces a vocabulary decision: OpenAI has no `max`, Anthropic has no
`minimal`, so `Effort::openai_label` and `anthropic_label` clamp at the edges.
That is a property of the target protocol having no word for what the client
said, not a judgement about what the model should do -- and it cannot arise on a
passthrough, where the bytes are never examined.

**Postgres for metadata, a `BlobStore` for bodies.** ~1KB queryable row per request; bodies zstd'd behind `trait BlobStore { put(Bytes) -> Ref; get(Ref) -> Bytes }`, local filesystem now, S3 later. Multi-MB `bytea` means WAL amplification and TOAST churn; the seam costs nothing to build now.

## 3. Repo shape

Three crates, two binaries — following LiteLLM's own rule that a crate needs a separate artifact, a proc-macro, or a shared foundation to justify itself, and that a new provider or route is a module, not a crate.

```
Cargo.toml                  workspace
crates/
  core/                     config, registry, capture, pricing, storage
    src/config.rs           YAML load, env interpolation, hot reload
    src/registry.rs         model -> provider resolution, wildcards
    src/record.rs           CaptureRecord (§7)
    src/spool.rs            durable append-only local spool
    src/writer.rs           spool -> blobstore + Postgres
    src/blob.rs             BlobStore trait + LocalFs
    src/pricing.rs          price table -> cost_usd
    src/constants.rs        every tunable, DEFAULT_* consts
  gateway/                  [bin] the data plane
    src/app.rs              route table, AppState
    src/auth.rs             key verification as an extractor
    src/peek.rs             depth-aware top-level key scan
    src/forward.rs          upstream call, header hygiene, tee, abort
    src/routes/{messages,openai,models,passthrough,health}.rs
  cli/                      [bin] router — keys, tail, show, stats
migrations/001_init.sql
deploy/docker-compose.yml   postgres
```

Env reads happen at the config layer only, never in `core`'s logic — every function takes resolved values or an `env_lookup` closure. LiteLLM's Rust standards enforce this and their whole test suite benefits; retrofitting it later is exactly what their CLAUDE.md complains about.

Pricing is **ported file-compatible** from `tuneloop-enterprise/packages/core/src/pricing/`. Two products must not disagree about what a token costs.

## 4. Configuration

```yaml
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
    models: ["claude-*"]

  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    api_key_env: OPENAI_API_KEY
    models: ["gpt-*", "o*"]

  - id: zai
    wire: anthropic_messages            # Anthropic-compatible endpoint
    base_url: https://api.z.ai/api/anthropic
    api_key_env: ZAI_API_KEY
    models:
      - id: glm-5.2
        upstream_id: glm-5.2

  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1              # base_url derived from it
    access_key_env: AWS_ACCESS_KEY_ID
    secret_key_env: AWS_SECRET_ACCESS_KEY
    session_token_env: AWS_SESSION_TOKEN     # optional
    models:
      - id: "claude-opus-*"
        upstream_id: "us.anthropic.claude-opus-4-5-v1:0"
```

Required fields are `providers[].id`, `.upstream`, a way to reach it (`base_url`, or `region` for bedrock) and a model list. Everything else defaults — LiteLLM's entire config validity rests on two strings, and that minimalism is worth copying. Secrets are only ever `*_env` references.

Credential shape follows the upstream and is validated as such: a bearer `api_key_env` on a bedrock provider, or AWS keys on an anthropic one, is a config error at load rather than a 403 at runtime. The model rename is what carries a friendly `claude-opus-5` onto a Bedrock inference-profile id.

**AWS credentials are static keys behind a `CredentialProvider` trait.** Access key, secret and optional session token from named env vars, with `aws-sigv4` as the only dependency. The full chain — shared profile, SSO, IMDS, ECS task role, STS assume-role with caching — becomes an added impl rather than a refactor. That is a bet we may lose: the enterprises who care about Bedrock are the ones running on EKS where IMDS is the only sane path, and LiteLLM's equivalent is 930 lines across six `aws-*` crates. The trait is what makes being wrong cheap.

Wildcards compile glob to regex with capture-group substitution into the upstream name — LiteLLM's `re.escape(pattern).replace(r"\*", "(.*)")` is about thirty lines and covers our whole need. Resolution order: exact model id, wildcard, protocol default provider, then `404` with a body listing configured models.

**The file is the bootstrap, not the destination.** Configuration belongs in
Postgres, edited through a UI, with the router picking up changes as they
happen — that is how a platform team actually operates a gateway, and it is the
same shape the key set already has: an in-memory copy refreshed on a timer, so
the hot path never touches the database. The YAML file stays for local
development and first boot.

So file hot-reload is deliberately *not* built. Watching a file the product does
not intend anyone to edit would be work thrown away, and would set an
expectation the UI then has to contradict.

**Gateway keys.** `tl_sk_` + 32 random bytes base62, stored as `sha256` hex — high-entropy tokens don't need argon2, and argon2 per proxied request is a non-starter. Accepted from `x-api-key` or `Authorization: Bearer`, verified against an in-memory map refreshed on a timer so the hot path never touches Postgres. The raw key is printed exactly once. Auth is an axum **extractor**, not middleware, so a route cannot forget it.

**Subscription providers are a different animal.** A provider that is a monthly
plan rather than metered credit changes what `cost_usd` means, forces a
per-provider price matrix in place of one vendor per wire, and makes a credential
a function of principal as well as provider. Worked through for the first such
provider in [docs/internal/opencode-go-provider.md](opencode-go-provider.md).

## 5. The hot path

Rules, each of which is a bug if missed:

1. **Never parse the request body.** A depth-aware scanner reads top-level `model` and `stream` out of the first few KB without building objects. Full parse happens on `spawn_blocking`, after the response is already streaming. (A naive regex false-positives on `"model"` inside message content; the depth check is what makes it correct.)
2. **Never copy a buffer.** `Bytes` clones are refcount bumps; the capture tee is free.
3. **Never compress or serialize on the request path.** zstd and `simd-json` go to `spawn_blocking`.
4. **Never touch the DB per request.** Keys live in memory.
5. **Never decompress.** Pass `content-encoding` through as received and capture the compressed bytes; the writer decompresses for analytics. reqwest/hyper don't auto-decompress unless you ask.
6. **Check status before returning a stream.** Buffer the body only on `!status.is_success()`. Once the first byte is out you can no longer return a clean JSON 502.

**Streaming** is `upstream.bytes_stream()` into `Body::from_stream()`, with a tee that clones each frame into the capture channel. That is LiteLLM's Rust design, and they have a test asserting byte-for-byte fidelity with upstream SSE. Their *Python* path — `json.loads` then a Pydantic construction then `model_dump_json` per chunk — is the largest cost in their whole trace, and they patched around it three times rather than removing it. Format-preserving relay is our default, not an opt-in bypass.

**The verbatim guarantee is per upstream, and rules 1, 2 and 5 hold only where `relays_verbatim()` does.** Bedrock inherently cannot: the body is rewritten and signed, and the response arrives as binary AWS event-stream frames that an Anthropic client cannot read, so every frame is decoded and re-emitted as SSE. That is the per-chunk cost this design otherwise exists to avoid, and on that path it is unavoidable — a property of Bedrock, not a flaw here. The published latency figure is therefore stated per upstream rather than once for the gateway, which is more defensible anyway.

**And rule 1 holds only for a body that needs nothing.** A model that declares a restriction (`capability.rs`) has its requests' bytes scanned, and a body the scan flags is parsed and reshaped before it goes upstream -- routed or named alike, since 2026-10-09. The parse is paid only by a request that model would otherwise refuse; everything else is relayed byte for byte.

For capture this changes what ground truth means on the Bedrock path: we store the raw event-stream frames we received *and* the SSE we emitted, because the client's experience and the provider's response are no longer the same bytes.

**Client and pool.** One client keyed by upstream host, not by internal route — LiteLLM's Rust has four separate `OnceLock<reqwest::Client>` instances with independent pools to the same hosts, which fragments pooling for no benefit. Set `pool_max_idle_per_host`, `pool_idle_timeout`, HTTP/2 keepalive, a short connect timeout and effectively no total timeout, and **`SO_KEEPALIVE`** — LiteLLM wires it explicitly to survive AWS NAT Gateway's 350s idle reap on long LLM calls, which silently kills long thinking turns. Prewarm the pools at boot; their one quantified benchmark is a connection-prewarm win of p50 367ms to under 1ms.

**Client aborts.** Claude Code cancels turns constantly. On client disconnect, destroy the upstream request and record `client_aborted` with whatever usage arrived, rather than letting it look like a truncated success.

**Header hygiene.** Strip hop-by-hop plus `content-length`, `host` and `accept-encoding` (so upstream renegotiates rather than sending undecodable brotli). Hard blocklist that a client can never override: `authorization`, `api-key`, `x-api-key`, `host`, `content-length`, `accept-encoding`, `x-amz-*`. Everything else — `anthropic-beta` included — forwards verbatim.

**Panics.** No `unwrap`/`expect` on anything derived from a request or an upstream response. One malformed body must not take down the process.

## 6. Inbound surface

| Route | Protocol | Behaviour |
|---|---|---|
| `POST /v1/messages` | anthropic | proxy, stream-aware |
| `POST /v1/messages/count_tokens` | anthropic | proxy — Claude Code calls this internally |
| `POST /v1/chat/completions` | openai-chat | proxy, stream-aware |
| `POST /v1/responses` | openai-responses | proxy, stream-aware (Codex) |
| `GET /v1/models` | both | served from the registry |
| `GET /healthz` | — | unauthenticated |
| `ALL /*` | passthrough | forward to the protocol's default provider, record `unmatched_route` |

`GET /v1/models` is the one path both protocols share with incompatible shapes, so we emit a superset: each entry carries `id`, `type`, `object`, `display_name`, `created`, `created_at`, `owned_by`; the envelope carries `data`, `object: "list"`, `has_more: false`.

The catch-all is a discovery tool. We already know from LiteLLM that Claude Code posts telemetry to `/api/event_logging/batch` — they ship a stub endpoint solely to stop the 404s. After a day of real use, `router stats --by path` tells us the rest instead of us guessing.

## 7. Capture

**One row per request**, with structural counts denormalised so the common questions never open a body.

- identity — `id` (ulid), `received_at`, `key_id`, `client_ip`
- routing — `inbound_protocol`, `method`, `path`, `provider_id`, `model_requested`, `model_upstream`, `upstream_url`, `unmatched_route`, `body_rewritten`
- outcome — `stream`, `status`, `stop_reason`, `error_type`, `error_message`, `client_aborted`, `upstream_request_id`
- timing/size — `ttft_ms`, `duration_ms`, `request_bytes`, `response_bytes`, `sse_event_count`
- usage — `input_tokens`, `output_tokens`, `cache_creation_tokens`, `cache_read_tokens`, `cache_creation_5m`, `cache_creation_1h`, `reasoning_tokens`, `usage_source` (`reported` | `absent`)
- money — `cost_usd`, `price_table_version`
- client fingerprint — `harness`, `harness_version` (from user-agent), `session_id`, `agent_id`, `betas`
- shape — `message_count`, `tool_count`, `system_bytes`, `has_images`, `thinking_enabled`
- blob refs — `req_blob`, `resp_blob`, `sse_blob`, `req_headers`, `resp_headers` (jsonb, auth redacted)

Index for **dataset building**, not just for time-range queries: model, harness, session, task-relevant fields in combination. LiteLLM's `SpendLogs` indexes only `startTime`, `(startTime, request_id)`, `end_user` and `session_id`, which is enough for budget checks and useless for "give me every review turn on the payments repo."

**Usage extraction.** Anthropic streams report usage twice — `message_start` carries input and cache counts including the 5m/1h creation split, `message_delta` carries final `output_tokens`; merge them. OpenAI Responses reports on `response.completed`. **OpenAI chat/completions streams only report usage if the client sent `stream_options.include_usage`** — Codex may not. Record `usage_source: absent` rather than guessing; a per-provider `inject_usage` flag (which re-serializes) is the opt-in fix once we've seen whether it's a real gap.

### Quota fields — captured as `anthropic_limits`, not yet columns

Anthropic reports rate limits in two disjoint shapes, and which one arrives
depends on `credential_mode`. Both are in `response_headers` today; neither is a
field yet. Recorded here so the shapes do not have to be rediscovered.

Under a **provider credential** (API key), token counters:

```
anthropic-ratelimit-requests-limit / -remaining / -reset
anthropic-ratelimit-input-tokens-limit / -remaining / -reset
anthropic-ratelimit-output-tokens-limit / -remaining / -reset
anthropic-ratelimit-tokens-limit / -remaining / -reset
```

Under a **client credential** (claude.ai subscription), fractional utilization
over rolling windows:

```
anthropic-ratelimit-unified-5h-utilization    0.26
anthropic-ratelimit-unified-5h-status         allowed
anthropic-ratelimit-unified-5h-reset          1788802200
anthropic-ratelimit-unified-7d-utilization    0.03
anthropic-ratelimit-unified-7d-status         allowed
anthropic-ratelimit-unified-representative-claim   five_hour
anthropic-ratelimit-unified-overage-status         rejected
anthropic-ratelimit-unified-overage-disabled-reason org_level_disabled
```

Why this matters more than a metric usually would: **subscription traffic has no
per-token price**, so `cost_usd` is meaningless for it and utilization is the
only honest unit. "Your subscription goes further" is measurable as movement in
5-hour utilization; it is not measurable in dollars. `representative-claim`
names the window currently binding, which is the one a router would eventually
want to act on — de-escalating as it fills.

The two shapes are mutually exclusive, so a record should end up with either a
dollar cost or a quota utilization, chosen by `credential_mode`, and never a
fictional dollar figure for subscription traffic. Land it alongside pricing.

Note also that the org id differs between the two paths — the personal
claude.ai org versus the Console org — so the billing path is identifiable from
the response alone, independently of `credential_mode`.

### Retention

Three stores, three answers, and only one of them is a policy question.

**The spool is a write-ahead log, not an archive.** A day-file whose checkpoint
offset equals its size is a redundant copy: the bodies are in the blob store and
the metadata in Postgres, both written before the checkpoint advanced. It is
worth reclaiming because the spool holds bodies *uncompressed* while the blob
store zstds them — 173MB of spool backing 63MB of blobs. `router prune` reports
and, with `--apply`, deletes; today's file and the newest `--keep` drained files
are never offered. A checkpoint claiming more than a file holds reclaims nothing,
because something is wrong and deleting the evidence is the worst response to it.

**Rows are free.** About 4KB each — 942 of them are 3.9MB. Keep them
indefinitely: they carry usage, cost and shape, so spend and model-mix queries
survive whatever happens to the bodies.

**Bodies are the retention question**, at ~94% of durable bytes and the thing
that makes an eval dataset possible. **Six months**, then swept or tiered to S3
behind the existing `BlobStore` trait. Worth knowing they barely dedup — 1,862
blobs across 942 requests — because a request body grows monotonically within a
session, so every one is unique and no two rows share a blob.

#### Not capturing, considered and parked

Bytes by traffic class over the first 942 requests:

| class | requests | bytes | share |
|---|---:|---:|---:|
| subagent | 387 | 81 MB | 47.0% |
| security monitor | 391 | 53 MB | 30.6% |
| main thread | 164 | 38 MB | 22.4% |

Nearly a third of everything stored is Claude Code's own security monitor, which
§10 already excludes from datasets — so the cheapest retention would be not
capturing it, and the `capture:` dial and retention are the same lever from
opposite ends.

**Parked anyway, because there is no non-arbitrary rule.** The observed monitor
is uniform to the point of caricature — `claude-sonnet-5`, non-streaming, no
tools, one or two messages, exactly nine output tokens, a system prompt in a
600-byte band around 126KB — and real traffic tops out under 50KB with nothing
in between. But that is one developer's 942 requests. Any predicate drawn from
it is a description of what we happened to see, and would silently eat traffic
we have not seen yet. Revisit when there is traffic from more than one shape of
user, or when Claude Code labels this traffic the way Codex labels its own
(`thread_source: system`), at which point the rule reads a field instead of
inferring one.

### Durability — the deliberate divergence

LiteLLM's capture is **lossy by design**: a 50,000-item queue that silently drops on full, byte-budget eviction of oldest rows, aggregate writes that vanish after three failed retries, and `store_prompts_in_spend_logs` defaulting to *False* so their durable table doesn't hold prompts at all. That is the right trade when logging is secondary to serving traffic. It is the wrong trade when capture is the product.

So:

1. The request path hands `Bytes` plus metadata to a bounded channel and returns. It never blocks on capture.
2. A spool task appends length-prefixed frames to a **local append-only file**. This is the durability point: a Postgres outage, a slow blob store, or a process crash cannot lose a trace that reached the spool.
3. A writer task drains the spool — zstd the bodies, `put` blobs content-addressed by sha256, insert the row, advance a checkpoint offset.
4. Channel overflow increments `capture_dropped_total`, logged at error and surfaced by `router stats`. Treated as a P0 signal, not a debug line.

Budget by **bytes, not item count** — LiteLLM chose exactly this because including prompts makes row size vary by orders of magnitude, and for us full bodies are the normal case rather than the exception. Cap any single write statement independently of queue size; they measured a driver's resident memory high-water at 151MB with 1000-row statements versus 25MB at 100, never shrinking.

**Store raw wire bytes as ground truth.** Every LiteLLM sink but one stores a *reconstructed* response object rather than the literal bytes. For eval datasets that means inheriting every reconstruction bug as silent corruption. We store the raw SSE stream; the assembled message is a derived view, computed in the writer, and a reassembly failure is loud rather than a silent downgrade to token counts. Their own `stream_chunk_builder` fails on what their comments call "large agentic streams" — precisely our traffic.

A `capture: full | metadata_only | sampled(rate)` dial and a retention job exist from day one, defaulting to full.

## 8. Inspection

```
router tail [--follow] [--model] [--key]
router show <id> [--request | --response | --sse | --raw] [--out file.json]
router stats --since 24h --by model|harness|path|session
router migrate
router classify [--once] [--interval N]   # the shadow classifier worker
```

`classify` is the one command here that is not inspection: it reads a queue out
of Postgres, asks a small model what kind of work each turn is, and writes the
answer back. It routes nothing. Alongside it, `scripts/shadow-report.py` reads
the shadow columns — turn-kind mix, warm/cold accuracy against what the
provider reported, the horizon, and prefix-size error.

`tail` prints one line per request — model, stream, in/cache-read/cache-write, out, TTFT, duration, cost, abort flag. `show` prints the request, the reassembled response, the SSE event sequence, headers and usage. This is the deliverable for "what does the data actually look like."

## 9. Milestones

**M0 — Anthropic, end to end. — DONE.** Config, registry, key auth, `/v1/messages` + `count_tokens` + `/v1/models`, streaming tee, spool and writer, blob store, Postgres, `router keys` / `tail` / `show`.

*Exit criteria* — the Anthropic column of LiteLLM's Claude Code compatibility matrix (`tests/e2e/claude_code/manifest.yaml`), which is a ready-made acceptance suite someone else already paid to discover.

**Green as of 2026-09-07**, all fifteen rows, via `scripts/compat.py` — a rerunnable harness rather than a checklist. Every row asserts twice: that the upstream answered correctly *through* the gateway, and that the gateway recorded it correctly. A proxy that forwards perfectly but captures nothing fails the suite, because capture is the product.

| Row | Also asserted |
|---|---|
| basic messaging, non-streaming | recorded non-streaming with usage |
| basic messaging, streaming | SSE framing intact, event count and merged usage recorded |
| tool use | `tool_count` captured |
| tool use, streaming / fine-grained | `input_json_delta` frames present |
| prompt caching, 5m TTL | `cache_creation_5m` populated |
| prompt caching, 1h TTL | `cache_creation_1h` populated *and* the 5m bucket clean |
| vision | `has_images` captured |
| thinking, adaptive | `thinking_enabled` captured |
| thinking, `budget_tokens` | accepted on the model that still takes it |
| thinking + tool use | both captured together |
| PDF document input | document block accepted |
| web search (server tool) | accepted |
| structured outputs | `output_config` accepted |
| `count_tokens` endpoint | positive `input_tokens`, call captured under its own path |
| tool search / MCP discovery | `anthropic-beta` forwarded *and* captured |

A row the upstream declines is a skip, not a failure: a model or account without a feature is not a proxy bug. Only a gateway-side failure fails.

The two cache rows use deliberately different prefixes. Sharing one let the 1h row read the 5m row's entry and pass while proving nothing about its own TTL — the split prices differently and is not derivable from the total, so a row that cannot tell them apart is not a test.

Plus: **set `ENABLE_TOOL_SEARCH=true` and `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`** — Claude Code disables tool search when `ANTHROPIC_BASE_URL` is not a first-party Anthropic host, and the degradation is silent.

M0's empirical questions are **answered** from a real session: Claude Code calls only `/v1/messages` and `/v1/messages/count_tokens` (the catch-all logged nothing else); session identity arrives as `x-claude-code-session-id`, with `x-claude-code-agent-id` naming subagents under the same session; bodies run 140-150KB; no aborts observed yet.

Two findings from that session that were not on the list. Roughly **48% of requests were Claude Code's own security monitor** — a 125KB system prompt on `claude-sonnet-5`, `max_tokens: 64`, returning about nine tokens, independent of the developer's model choice. And switching models mid-session costs a **full prefix rebuild**: the first request on the new model read zero from cache and wrote 39,233 tokens, against a warm 38.8k read on the model before it. Both are measurement, never routing (§10).

**M1 — Bedrock as an upstream. — streaming DONE, three items open.** The first real exercise of the adapter seam, and ahead of Codex because it is what unblocks enterprise dogfooding: the Bedrock-only shops are the ones who cannot use M0 at all.

*Streaming path green as of 2026-09-07*, via `scripts/bedrock-check.py` — a mock `bedrock-runtime` speaking real event-stream framing, so the decoder is tested against bytes built independently rather than against itself. It asserts what the gateway sent (rewritten body, endpoint chosen, signature over only our headers), what the client received (SSE decoded from binary frames, across a deliberately split write), and what was captured (usage decoded back out of the stored raw frames, 1h cache split intact).

*Confirmed against real AWS as of 2026-09-08*: bearer-token auth, URL construction, body transform, and the event-stream decoder, on live traffic. Basic messaging, streaming, tool use and a 469KB multimodal request with an image and 15 tools all return 200, the last decoding 126 frames with usage recovered from the stored bytes.

One normalization has earned its place. Bedrock returned `400 context_management: Extra inputs are not permitted` on a real Claude Code turn, so that field is now dropped, with the observed error quoted beside the entry in `UNSUPPORTED_FIELDS`. Expect more: Claude Code sends thirteen betas and Bedrock implements a subset. The pattern is cheap — the error names the field, it goes in the list with its quote.

That failure also taught the shape of Bedrock's validation, which the two open items below turn on: **Bedrock validates the body strictly and ignores unknown betas in the header.** A body field it does not know is a hard 400; thirteen header betas it mostly does not implement returned 200.

#### Still open

**`count_tokens` against Bedrock's separate API.** Claude Code calls `/v1/messages/count_tokens` internally, and on a Bedrock provider we currently forward it to InvokeModel, which is not that endpoint. Bedrock exposes a distinct CountTokens API. LiteLLM's compatibility matrix cites a real Claude Code bug in exactly this area for Vertex (release notes 2.1.121, "count_tokens returning 400 errors for proxy gateways"), so treat it as load-bearing rather than a nicety. Their handler is ~544 lines; ours should be far less, since we need one model family and one request shape.

**The non-streaming Bedrock path** is implemented and covered by unit tests, but never exercised end to end by `scripts/bedrock-check.py`, which only drives the streaming endpoint.

**`anthropic-beta` capability mapping — a silent-failure risk, not a crash.** We forward the client's `anthropic-beta` verbatim to every upstream. Bedrock ignores what it does not recognise, so the *drop* case costs nothing today, which is why this has not bitten.

The *rename* case is the hazard. The same feature carries different flags on different backends — LiteLLM's example is `advanced-tool-use-2025-11-20` on Anthropic and Azure becoming `tool-search-tool-2025-10-19` on Bedrock and Vertex. Forward the name the backend does not know and it ignores the header: **the capability silently does not activate**. No error, no log, just a session that behaves subtly worse, which a developer will attribute to the model rather than to the gateway.

That is strictly worse than a 400, and it matters more for this product than for a general gateway. A comparison claiming "Bedrock Sonnet matches Anthropic Sonnet on your code" is invalid if one arm had tool search on and the other did not because we mangled a header. Silent capability drift corrupts exactly the measurement the routing thesis rests on.

What to build when it is time: a static table keyed by upstream, plus a `betas_dropped` field on the record so a drop shows up in a query rather than nowhere. Same discipline as `UNSUPPORTED_FIELDS` — an entry needs evidence.

Why it is not built yet: **the renames cannot currently be verified.** Unknown betas are silently ignored, so probing cannot distinguish "accepted" from "ignored", and copying LiteLLM's table would be inheriting their guess, which is what the standing rule exists to prevent. Wait for either a capability difference that shows up in a real comparison, or AWS documentation naming the accepted set.

- `CredentialProvider` trait with the static-env impl; SigV4 signing over **a subset of headers** (§11).
- URL construction: model id and streaming mode move into the path — `/model/{id}/invoke` versus `/model/{id}/invoke-with-response-stream`.
- The minimal body transform: drop `model`, drop `stream`, inject `anthropic_version`. Nothing else until a real request fails.
- AWS event stream decoder, re-emitting Anthropic SSE. The largest single piece, and exacting: frame prelude, headers, base64 payloads, CRC32s, then mapping Bedrock's chunk shapes onto Anthropic event names.
- `count_tokens` against Bedrock's separate CountTokens API. Claude Code calls this internally, and LiteLLM's matrix cites a real Claude Code bug in exactly this area for Vertex — treat it as load-bearing, not a nicety.
- `anthropic-beta` capability mapping, now live: some betas are renamed per backend (`advanced-tool-use-2025-11-20` becomes `tool-search-tool-2025-10-19`), and an unsupported one must be dropped rather than forwarded.

*Exit criteria*: the same compatibility table as M0, run against a Bedrock provider, plus a capture assertion that both the raw frames and the emitted SSE are stored.

**M2 — Codex and the OpenAI shapes. — PASSTHROUGH DONE, awaiting real traffic.**

*Green as of 2026-09-08*, via `scripts/codex-check.py` — a mock OpenAI speaking
both shapes, asserting that the request reached the upstream byte-for-byte, that
the SSE survived a deliberately split write, and that the exchange was captured
correctly. Twenty-four checks.

Two capture decisions are worth stating because they are silent failures
otherwise. **OpenAI reports `input_tokens` inclusive of the cached prefix**
where Anthropic reports the two disjoint, so every count is made disjoint on the
way in; storing it as sent would bill the cached tokens twice, once at the input
rate and again at the cache-read rate. And **there is no cache write on this
path at all** — OpenAI's caching is automatic, with no opt-in and no write
premium — so `cache_creation_*` is structurally zero here rather than merely
unobserved, and the 5m/1h split stays Anthropic's.

`previous_response_id` and `store` are captured on every Responses turn. They are
the fields that decide whether the gateway can see a conversation at all, and
the first real session is what settles which way Codex actually behaves.

#### What the first real Codex session settled (2026-09-08)

Eight turns from `codex-tui/0.153.4` on `gpt-5.6-sol`, ending with an image.

**The stateful-conversation hazard does not apply to Codex.** Every turn sent
`store: false` and *no* `previous_response_id`, replaying the whole
conversation each time — the input array grew 7, 9, 12, 15, 18, 21, 24 items.
So the classifier can read prior context straight from the request body, and
the `upstream_response_id -> record` map is not needed for this client. It stays
a seam for a client that does chain server-side, not work to do now.

**`cache_write_tokens` is the field name**, under `input_tokens_details`, and
both counts are subsets of `input_tokens` exactly as inferred: one real turn
reported 23,231 cached + 16,271 written + 3 new = 39,505 total. Pricing is
correct; `CACHE_WRITE_KEYS` can be narrowed to the one confirmed spelling
whenever it is next touched.

**Two capture bugs, both found only because the traffic was real.** Every turn
reached `response.completed` and yet seven of eight recorded as client aborts:
Codex closes the socket on `[DONE]` without consuming the trailing frame, so
end-of-body never arrives. A terminal event now settles it — see
`really_aborted`. And `system_bytes` read zero on every turn, because Codex
sends no `instructions` at all and puts tens of kilobytes of prompt in
`developer`-role input items instead.

**Codex reports far more about itself than Claude Code does**, and most of it is
already in `request_headers`:

* `session-id` / `thread-id` as plain headers — now captured, no parsing.
* `x-codex-turn-metadata`, a JSON blob carrying `turn_id`, `root_turn_id`,
  `agent_name`, `request_kind`, `sandbox_mode`, and `workspaces` with the repo
  path, its **latest git commit hash**, and whether it is dirty. That is the
  brief's `repo` routing dimension arriving deterministically, which Claude Code
  never gave us, plus a traffic class (`request_kind`) we had to infer from
  system-prompt size on the Anthropic side.
* `include: ["reasoning.encrypted_content"]` in the body — Codex asks for
  encrypted reasoning and replays it. The reasoning-affinity constraint above is
  therefore live on this path, not hypothetical.

**`tool_count` reads zero for Codex, deliberately.** There is no `tools` key on
a Codex request; an `additional_tools` input item carries named groups instead.
Digging them out was built and then removed: the count is tools *offered*, which
is a client fingerprint rather than a routing input — the brief's criteria are
repo, task type, domain and complexity, none of which a menu size speaks to — and
it is not worth parsing a shape nothing else reads. What the model actually
*called* is in the response, and is not captured either, for the same reason.

`message_count` does skip `reasoning` and `additional_tools` items, because
neither is a conversation turn and counting them made Codex turns look longer
than equivalent Anthropic ones, which defeats a field that exists to compare
across harnesses. On one real turn: 19 messages and 33,993 system bytes, against
24 and 0 before.

**Codex labels its own housekeeping.** The two requests that opened the session
53ms apart were not a retry: one carries `thread_source: user` and the other
`thread_source: system`, each with its own session id. That is the analogue of
Claude Code's security monitor, which we had to infer from a 125KB system
prompt — Codex says so outright, in `x-codex-turn-metadata` alongside
`agent_name` and `request_kind`.

This is what §10's traffic classification needs, and it costs no new parsing:
the whole header is already in `request_headers`, so it is queryable from jsonb
today. Promote it to a column when classification is actually built, not
before.

**Codex dropped `wire_api = "chat"` entirely.** As of v0.153.4 it refuses to
start with one configured (`"no longer supported"`, pointing at
openai/codex#7782). Two consequences. Our `/v1/chat/completions` route is no
longer part of Codex support at all and cannot be exercised by it — it stays for
the other coding agents that still speak that shape, and needs one of them to
test it. And the cross-protocol work below only ever needs **Responses in**, not
both OpenAI shapes, which removes an adapter before it was written.

**Codex labels subagents too, and they dominate.** A second session ran one
subagent: 29 of 32 requests carried `thread_source: subagent` with
`agent_name: /root/audit_codex_support` — a path, under `/root`, sharing the
parent's `session_id`. The remaining three were two `user` turns and one
`system`. So Codex distinguishes user / system / subagent traffic outright,
where the Anthropic side had to be inferred from prompt size and an opaque
agent-id header, and 91% of that session's spend belonged to a subagent.

`agent_name` is deliberately not promoted to `agent_id`: it would mean parsing a
JSON header on the request path, and traffic classification has no consumer yet.
It is in `request_headers` and queryable from jsonb until then.

### M2b — routing across wire formats

Both conversions exist: `openai_responses` ↔ `anthropic_messages`. So Codex
reaches Claude models and Claude Code reaches gpt models, chosen by the model
name in the client's own config and nothing else. `openai_chat_completions`
converts to neither, deliberately — Codex dropped it in v0.153.4 and nothing we
serve needs it.

*Green as of 2026-09-08*: `scripts/codex-anthropic-check.py` (29 checks) and
`scripts/claude-openai-check.py` (31), each asserting all three hops against a
mock of the target provider and the request shape a real client sends.

The two directions are not symmetric, and the asymmetries are the design:

* **Structure.** Anthropic nests tool calls and results as blocks *inside* a
  message; the Responses shape lifts them out as top-level items. One direction
  collapses, the other expands.
* **Reasoning.** Neither direction can carry it, for different reasons.
  Anthropic thinking blocks hold a signature only Anthropic verifies; OpenAI
  reasoning is ciphertext bound to the issuing organization. Both are dropped
  and named in `dropped`, and the checks assert that neither ever reaches a
  client that could not read it.
* **Usage.** Responses reports `input_tokens` inclusive of cached and written;
  Anthropic reports the three disjoint. Each direction converts, and getting it
  backwards would show a developer a number that does not match their bill.
* **The thinking budget has no equivalent.** `thinking.budget_tokens` is a token
  count and `reasoning.effort` is a named level; deriving one from the other
  would be a guess, so it is dropped. The models this reaches reason by default,
  so nothing is lost but control.

#### What the first reverse session showed (2026-09-08)

Four turns of Claude Code on `gpt-5.6-sol`: 11 translated turns to OpenAI, 21
subagent turns that Claude Code sent to `claude-haiku-4-5` and 3 security-monitor
turns on `claude-sonnet-5`, both of which passed straight through to Anthropic.
**Zero non-200s** — the conversion holds against the real API, and the mixed
session is the interesting part: one client, two providers, chosen per request
by the model name with no configuration in between.

It also found two bugs a mock could not.

**The stored request was ours, not the client's.** `in_flight.request_body` was
set after the conversion, so a translated turn stored the body *we* generated and
then measured it with the inbound reader — reporting zero messages and no images
for every one, including a turn that carried an image. The rule now stated in
`relay()`: **capture whatever we did not generate.** On the way back that is the
provider's bytes, because the client's view is derived from them; on the way out
it is the client's, because the provider's view is derived from those.

**One unreadable record hid every record after it.** `SpoolReader::next` returned
`None` when a record's metadata would not deserialize, which in an iterator means
end-of-log — so a build reading a log written by an earlier one saw nothing at
all. The framing is self-describing, so an unparseable record is now skipped and
counted (`SpoolReader::skipped`), and only a magic desync still stops the read,
where we genuinely cannot know where the next frame begins.

### M2b notes — Codex onto non-OpenAI models

Two decisions, taken 2026-09-08:

**A direct Responses → Anthropic adapter, not an intermediate representation.**
LiteLLM routes Responses → chat-completions → Anthropic, which is what lets one
bridge serve every provider they support. We are coding-agents-only, so that
generality is not ours to want, and each hop is somewhere fidelity leaks.

**The resolver knows an adapter exists.** `registry.rs` currently refuses to hand
a `Protocol::Openai` request an Anthropic-protocol provider, and that refusal is
the seam. It opens by the resolver consulting the set of available adapters
rather than by a provider declaring itself translatable — a provider should not
have to know what conversions exist, and config that lists them would drift from
the code that implements them.

The known limit to declare up front: Codex's primary tool `exec` is
`type: "custom"` carrying a **Lark grammar** that constrains freeform output, and
the model emits JavaScript rather than JSON arguments. Anthropic has no
grammar-constrained tool, so `exec` maps to an ordinary schema tool taking a
code string and **the grammar guarantee is lost**. Its 13KB description survives
whole, which is where all ten nested tools are documented, so only the syntactic
constraint goes. `wait` and `request_user_input` are ordinary functions and map
cleanly.

*Green as of 2026-09-08*, via `scripts/codex-anthropic-check.py` — 29 checks
across all three hops: a valid Anthropic Messages body reaching the upstream,
Responses SSE reaching the client with the tool call unwrapped, and the
provider's own bytes read back for usage and priced.

Two further limits, both deliberate:

* **Streaming only.** A non-streaming translated request is refused with a clear
  message rather than handed an Anthropic JSON body it cannot read. Codex always
  streams, so this costs nothing today.
* **Tool input cannot stream.** Anthropic sends a tool call's arguments as
  partial JSON and the string Codex wants is a field inside it, not valid until
  the block closes. So it is buffered and emitted whole. Codex renders a command
  once complete anyway; what is lost is the typewriter effect.

And one gap worth reading up on before designing for it: **server-side built-in
tools**. Codex's nested `list_mcp_resources` / `read_mcp_resource` calls and
anything like web search have no equivalent on the Anthropic side of this
adapter.

Still to come: `/v1/chat/completions`, `/v1/responses`, their usage extraction, cost on every row, `router stats`, and a report of what the catch-all caught. Also the point at which the writer grows a normalization layer mapping N wire shapes onto one internal trace shape — Bedrock frames and Responses-API events both need it, so it is shared work rather than Bedrock's tax.

**M3 — set up the product. — NOT STARTED.** Session and turn correlation against the enterprise session store, the body-rewrite path proven end to end via a static model rename (`auto` to a fixed target), and an export of captured traffic in the shape an eval dataset wants.

**`auto` arrives by being advertised, not by overriding defaults.** We control `GET /v1/models`, so the gateway offers `auto` alongside the concrete names, the developer selects it with `/model`, and Claude Code sends `model: auto`. LiteLLM instead overrides `ANTHROPIC_DEFAULT_{SONNET,HAIKU,OPUS}_MODEL`, but that is a workaround for a constraint we do not share — their router registry is keyed by literal model string with no wildcard support, so they had no way to advertise a synthetic name.

The distinction is not cosmetic. Overriding the tier defaults would intercept **every** call that resolves a model through them, including Claude Code's own internal traffic. This session shows what that would catch: a security monitor on `claude-sonnet-5` accounting for 48% of requests, which named its model explicitly and was never the developer's choice to make. Advertising `auto` touches only what the developer selected, so the brief's rule — *an explicitly named model is forwarded as-is* — holds for that traffic by construction rather than by our vigilance.

**But it does not hold for all of Claude Code's housekeeping**, and the earlier
claim that it did was wrong. The security monitor names its model, so `auto`
never reaches it. Next-prompt suggestions and slash-command echoes *follow the
developer's selection* — observed on `claude-haiku-4-5-20251001`,
`us.anthropic.claude-opus-4-8` and `claude-opus-5` as the selection changed — so
selecting `auto` sends them to the router too, at roughly a quarter of what
arrives there. They have to be excluded by inspection, which is what §9's M3
turn detection is for.

### M3 — the routing decision

Measured against the 942 captured requests unless stated. Numbers from one
developer over two days on Claude Code 2.1.263/265, so treat the *mechanisms* as
established and the *proportions* as indicative.

Per request, in order:

1. **Is this a turn a router may decide?** Only a request the developer's own
   turn produced. Everything else forwards on the session's current model.
2. **Is the cache warm, and how much is at stake?** A prefix lookup, not a clock.
3. **Classify and pick** — task type, complexity, domain, then the config's most
   specific matching rule gives `predicted_model`.
4. **Stay or move**, on cache economics.

#### 1. Which requests carry a decision

Codex states it outright: `x-codex-turn-metadata` carries `turn_id` (identity, so
continuations inherit for free), `thread_source` (`user` / `system` / `subagent`)
and `parent_turn_id`. Read the header; infer nothing.

Claude Code offers no equivalent, so it takes two tests. **Structural:** walk
back from the end of `messages`, *skip `system`-role entries*, and ask whether
the last one is a `user` message carrying no `tool_result` block. The skip is not
optional — 39.7% of captured requests end in a trailing `system`-role message
(the `mid-conversation-system` beta), and reading the raw last element instead
misclassifies **336 of 414 continuations as fresh asks**.

That rule yields turn *starts*, which is a superset of user turns. The remainder
is harness housekeeping, separated by a named exclusion list:

| class | n | signal | own cache lineage |
|---|---:|---|---|
| security monitor | 432 | its system prompt's own first line | yes — 0/432 share the user anchor |
| next-prompt suggestion | 10 | ask opens `[SUGGESTION MODE` | **no** — 10/10 share it |
| conversation title | 4 | `output_config` schema requesting `{title: string}` | yes |
| slash-command echo | 3 | *a block* opens `<command-name>`, and no real block follows | no |
| activity summary | 36¹ | ask opens `Describe your most recent action` | no |
| quota probe | 5 | `max_tokens <= 4` | n/a — reads nothing |
| **user turn** | **30** | none of the above | — |

So the classifier runs on **3.5%** of requests, which settles any worry about an
LLM call per turn.

Where a structural signal exists it wins — the title schema and the probe's
`max_tokens` are properties, not wording.

¹ Counted over the 108 turns the classifier ran on, not the 942-request corpus
the rest of the table is drawn from. `activity_summary` was added on
2026-09-13, found by classifying rather than by reading captures: it is
indistinguishable from a developer ask by every structural test, and it does
not look like junk in the output either, because it asks the model to name the
file it just touched and so reads as `coding:explore`.

**The unit of matching is the text *block*, not the message.** Claude Code
batches consecutive user-side content into one message as separate text blocks
— session reminders, what the developer typed, a slash command's echo, that
command's stdout, then what they typed next — and only starts a new message
once the assistant replies. Joining them first put a `<system-reminder>` at the
front of every ask, so `slash_command_echo` matched nothing for two days while
the echoes were plainly there. Two cases fall out and both have a test: a turn
whose blocks are *all* machinery is a slash echo, and a developer who runs
`/model` and then types a question has asked a question.

**Corrected, 2026-09-11.** The monitor's signal above was `125KB system prompt`
and `max_tokens: 64`, and it is wrong: four captured monitor calls arrive with
`max_tokens: 8192`, and a size-and-budget rule reads every one of them as a
developer ask — the expensive direction, since a monitor call carries the whole
125KB prefix. The prompt's own opening line separates all 432. So the monitor
joins the string-matched classes rather than the structural ones, which is the
opposite of what this section assumed, and the match is recorded for the same
reason theirs are. Second correction in the same place: the opening must be
tested against each system *block*, not against the blocks joined — Claude Code
puts a billing header in the first one, so the concatenation never starts with
the prompt. Suggestions and slash echoes have none:
they carry the full conversation, the same tools and system prompt, the same
model, and stream. Only the ask's opening text separates them. Those entries are
matched verbatim from captures and recorded as `harness_prompt_kind` on the
record, so drift shows up in a query rather than as quietly worse routing — the
same discipline as `UNSUPPORTED_FIELDS`, and the same reason: these are
client-owned strings that change with client releases.

**Housekeeping routes but never pins.** Whether it should also be forced to the
cheapest tier depends on whether it has its own cache lineage. The monitor does,
so one rebuild buys 391 cheap calls. A suggestion call reads a median **57,128**
tokens off the *main thread's* prefix, so sending it elsewhere forks a second
copy of the conversation. LiteLLM and Weave both recommend cheapest-tier
unconditionally; on this traffic that is right for one class and wrong for the
other.

#### 2. Cache warmth is a lookup, not a timer

The gateway creates the cache, so it can keep a shadow copy rather than guess.
On the way in, hash the request's cacheable prefixes; on the way back, record
what the response says they were worth.

- **Segments** in the order the provider builds its prefix: tools, system,
  messages. Hash each running prefix, with the `cache_control` object stripped —
  the marker moves between turns, the content it covers does not.
- **Probe** at every segment boundary, longest first, for a live
  `(model, prefix_hash)`. **Store** only where this request declared a
  breakpoint. The asymmetry is the point: the client walks its breakpoints
  forward, so the entry being looked for usually sits where this request has no
  marker.
- **Update** from `message_start`, which carries the cache counts at TTFT rather
  than end-of-stream. The value is `cache_read + cache_creation` — the live
  prefix size — with an expiry from the marker's own TTL.

Only the anchors matter. Claude Code declares four breakpoints, two fixed at the
end of `system` and two sliding along the conversation tail; restricting the hash
to the fixed pair gives **identical** warm/cold accuracy over a median 8 segments
instead of 53. The entry is ~48 bytes, in memory, TTL-expired, so §5's rule 4
holds.

Replayed over every stored body against the usage the provider actually
reported:

| | accuracy | misses caught | **false "warm"** |
|---|---:|---:|---:|
| LiteLLM affinity key | 4.8% | 41/41 | 0 |
| session timer, 1h TTL (Weave's) | 97.0% | 19/41 | 22 |
| session timer, 5m TTL | 97.2% | 21/41 | 20 |
| **prefix shadow table** | **99.4%** | **41/41** | **0** |

Re-measured through the shipped implementation over 1,277 captured requests
(`scripts/routing-replay.py`), which is a second implementation reaching the
same numbers rather than the same analysis run twice:

| provider | n | accuracy | misses caught | false "warm" |
|---|---:|---:|---:|---:|
| Anthropic API | 884 | 99.2% | 15/15 | **0** |
| Bedrock | 101 | 100% | 11/11 | **0** |
| OpenCode Go | 26 | 80.8% | 3/3 | **0** |

Six of Anthropic's seven residual errors are the table starting empty against a
prefix the provider had cached before the replay's window — a cold start, not a
misprediction. OpenCode Go is the low row because it caches implicitly while the
Claude Code client in front of it declares breakpoints anyway; the anchors are
still read, they just describe a cache built on the provider's terms.

**And then measured a third time, on the cluster, where it was worse.** Over
782 scored requests: 96.3% accurate with **13 false warms**, against zero in
every replay. The table is not what changed — its *placement* is. Shadow mode
runs in the writer, which drains a channel in **completion** order while both
`probe` and `observe` stamp times from the request's `received_at`. A subagent
call received 1–14s later but finishing in 3s is scored first, writes an entry
expiring from *its* arrival, and the longer parent — scored second, probing
with its own earlier timestamp — finds that entry live. It reads warm on a
prefix built by a request that, from its point of view, has not happened.

Eight of the thirteen carry the signature exactly: a sibling in the same
session, received after, completed before, writing precisely the token count
the parent was told to expect. All thirteen are on one Bedrock model added
after the replay corpus was captured, which is why no replay could have caught
them.

Two things in §9's placement note were wrong, and the second is the one worth
keeping. "Within one conversation that cannot happen, because an agent's next
call waits for the previous answer" — true of a linear conversation, false the
moment a subagent runs concurrently with its parent. And the predicted effect
was that recorded warmth would be "very slightly more pessimistic": a false
*cold*, in the safe direction. It is a false warm, in the expensive one. A
caveat stated as harmless is worth re-deriving rather than re-reading.

LiteLLM's row is a constant, not a classifier: their key runs to the *last*
marker, which on agent traffic is the conversation tail, so it never repeats —
837 distinct keys across 866 requests.

The timer's errors are the expensive direction. Believing a cold cache warm makes
the router price staying as cheap and switching as costly on exactly the turns
where switching was free. And the fix is not a better TTL: dropping 1h to 5m
removed 2 of 22 errors. The residual is content — the system text *inside* the
cached prefix changes on 14.7% of consecutive turn pairs (and 0% after it), which
a clock cannot see. `session_id` is not the key either; one Claude Code session
fans out to four or more prompt families with independent lineages.

#### Whose cache — the key names a tenant

The key is `(tenant, provider, upstream model, prefix digest)`. Two of those
were learned rather than designed.

**The tenant.** The anchor is Claude Code's system prompt, which is
byte-identical for every developer on a client version — so without a tenant
in the key, every customer of a hosted gateway reads warm off the first one's
entries, on their very first turn, against a workspace holding nothing. Note
this is not a flaw in the anchor: **the accuracy and the exposure are the same
design choice.** Anchoring on the stable system prefix is exactly what lets a
lookup survive across turns and sessions, and exactly what makes it shared.

The tenant is the account that owns the provider credentials: a constant
self-hosted, the team for a hosted deployment. That boundary is where two
independent arguments coincide, which is what makes it defensible rather than a
judgement call between them — it is a real correctness boundary, since
providers isolate per workspace (Claude API) or per organization (Bedrock,
Vertex) and never share across organizations; and it is a real trust boundary,
since "warm, 41,928 tokens" on a chosen prefix is an oracle for whether someone
else on this gateway sends exactly those bytes. The second argument is the
load-bearing one: it needs no knowledge of a provider's policy, which differs by
provider and changes without notice.

Finer than that is wrong in the other direction. A team on one workspace shares
a cache, so partitioning per developer or per gateway key is a silent
undercount — a false "cold" is indistinguishable from a cold. Session is
wronger still: one Claude Code session carries four or more independent
lineages, and separate sessions of one developer genuinely share.

Conservatism here is also not permanent. Because we record what the provider
reported, merging two partitions is testable — predict warm across the boundary
in shadow, see whether the provider agrees, and only then act on it.

**The provider and upstream model**, from `Resolved`, rather than the name the
client asked for. Two gateway ids aliasing one upstream model split a cache
that is really shared; one gateway id whose `upstream_id` is re-pointed by a
config edit keeps entries live against a cache that no longer exists. The
first loses savings, the second is a false "warm".

#### What the prior art does here — nothing, and instructively

Neither reference router partitions, because neither keys on a stable shared
prefix, so neither has the problem.

**LiteLLM** (`router_utils/prompt_caching_cache.py`) keys
`sha256(cacheable_prefix + tools) -> {model_id}`, TTL 300s, in a `DualCache`
that is Redis-backed on a real proxy — no tenant, no key id, no team, no
provider. It does not bite them because `extract_cacheable_prefix` runs to the
*last* `cache_control` block, i.e. the conversation tail, so the key is
near-unique per conversation by accident. The same property makes it inert:
4.8% accuracy, 837 distinct keys over 866 requests.

**The Go router** (`internal/proxy/session_key.go`) keys
`sha256(apiKeyID, user_id, first_user_message)`. `apiKeyID` is in there as a
domain separator against caller-controlled strings, by its own comment, not as
a tenancy decision — and it is moot anyway, since `user_id` plus the first user
message already scopes the key to one conversation. Warmth is the timer
measured above (`cacheWarm` = `time.Since(pin.LastTurnEndedAt) <
CacheTTLFor(provider)`), and provider and model are fields *on* the pin rather
than parts of the key, which is why it cannot represent two models both warm.

So the tradeoff is explicit rather than a matter of taste: state scoped to a
conversation is tenancy-safe for free and measures 4.8% or 97%; state scoped to
the content prefix measures 99.2% with zero false warms and has to name a
tenant. One opaque string in the key is a cheap price for that.

One convergence worth recording: the Go router carries
`LastCachedReadTokens + LastCachedWriteTokens` on its pin, which is the same
`cache_read + cache_creation` volume this table stores. That half is settled.

Two further properties fall out. The model is part of the key, so routing away leaves the
old model's entry live and a switch-back within its TTL is free — something a
session timer cannot represent. And a request with no markers is skipped
outright: it can neither hit nor write, which is a different state from a cold
miss.

**Declared-versus-implicit is a property of the format, not of the request.**
Tempting and wrong to read it off the body — markers present means the provider
was told where to keep a prefix, markers absent means it decides for itself.
Absent markers on the *Anthropic* wire mean neither: they mean the client
declined to cache, and treating that as "the provider keeps everything" writes
entries for prefixes Anthropic is holding nothing for. That mistake produced
the only false "warm" answers this table has given in any replay, and it is the
one class of error the whole design exists to have none of.

**Revised: the OpenAI path can use the same table after all.** The rule below
— warmth and size from the previous turn's usage, keyed on `prompt_cache_key` —
works, and hashing running prefixes over `input` works better. Head to head over
180 captured Responses requests:

| | accuracy | false "warm" | requests it can answer for |
|---|---:|---:|---:|
| previous turn, keyed on `prompt_cache_key` | 93.5% | 2 | 169/180 |
| **running-prefix digests** | **92.8%** | **1** | **180/180** |

Every false "cold" on the digest row is a cold start, so in steady state it is
99.4%. The key rule loses on both counts for one reason worth writing down:
**`prompt_cache_key` is not unique to a lineage.** Codex hands a subagent the
*parent thread's* key, so two conversations interleave under one entry and each
one's prediction lands a turn behind the other's. Content-derived digests
separate them with no header to read, which also covers the eleven captured
requests that carry no `prompt_cache_key` at all.

What survives of the paragraph below is the part that matters for routing
economics rather than for lookup:

**The OpenAI path needs no breakpoints.** There are no markers, and the cache
absorbs the whole turn: `cache_read(N) = cache_read(N−1) + cache_write(N−1)` held
on 35 of 37 turns keyed on `prompt_cache_key`. Warmth and size both come from the
previous turn's recorded usage. Note also that retention there is **24h** against
Anthropic's 5m, so cold seams — the moments a switch is free — barely exist on
that wire.

#### 3. Stay or move

Cold: route to `predicted_model`. Warm, and it is an escalation: route anyway,
per the brief. Warm, and it is a downgrade across `plan → implement`: route.
Otherwise the arithmetic.

**The horizon is API calls, not user turns**, and getting that wrong once
inverted this entire section's conclusion. A decision taken at a user turn
governs every request until the next decision — the tool-loop continuations
included, and those are the bulk of agent traffic. Each one reads the cache, so
each one carries the saving.

| horizon, in API calls | median | mean | p90 | max |
|---|---:|---:|---:|---:|
| until the next user turn | 6 | 16.2 | 58 | 63 |
| until end of thread | 11 | 20.1 | 59 | 63 |

Counted in *user turns* the same horizon reads median 0, mean 0.8 — which is why
an earlier draft of this section concluded the branch would never fire.

Nor is `N · prefix` the right volume, because the prefix grows as the turn runs.
Sum the real per-call reads instead:

```
stay   = Σᵢ readᵢ · pin$   · cache_read_rate            + Σᵢ outᵢ · pin$   · output_rate
switch = (read₀ + write₀) · fresh$ · cache_write_rate
                + Σᵢ₌₁ readᵢ · fresh$ · cache_read_rate + Σᵢ outᵢ · fresh$ · output_rate
move when stay − switch > threshold
```

Over the horizon that sum is a median **244,900** and a mean **1.13M** cache-read
tokens — two orders of magnitude above the single-turn prefix, and `read₀ +
write₀` is known to a median 0% error from the last turn on that hash.

Replayed over the real sequences, Opus 5 → Sonnet 5 at every warm decision point:

| | warm decisions | EV-positive | always-stay | EV policy |
|---|---:|---:|---:|---:|
| input only | 17 | 6 (35%) | $11.62 | **$7.70 — 33.7% saved** |
| input + output | 17 | 7 (41%) | $14.86 | **$9.90 — 33.4% saved** |

So the branch fires on roughly a third of warm decisions and saves about a third
of the input-side bill, which lands squarely inside the brief's 30–50% claim and
is the first version of that number computed from real traffic rather than
quoted. Including output moves one more decision over the line, as expected: it
adds savings without adding rebuild cost.

Two caveats that matter more than the numbers. `n = 17` decisions from one
developer, so this is a demonstration that the branch is live, not a forecast.
And **the EV math is cost only** — it assumes Sonnet does the job. Whether it
does is the benchmark half of the brief, and no amount of cache arithmetic
substitutes for it.

`ExpectedRemainingTurns` as a static constant is therefore the wrong shape: the
horizon varies from 1 to 63 calls, and it is observable per session rather than
guessable. Track it from capture; fall back to the measured median of 6 for a
thread with no history.

Escalation has the same price and is not free either: $0.28 median, up to $1.55.
It is a deliberate quality-over-cost choice, and the savings figure the product
reports should net it out.

Two corrections to the prior art, both worth keeping because both fail silently.
Weave prices a cold turn at `1.0 × input` when it is a cache *write* — 1.25× at
5m, 2× at 1h — which under-prices switching; they have the write multiplier and
use it only in shadow. And their `<transcript>` test reads the security monitor
as a sub-agent dispatch, putting 387 of 391 monitor calls on the scored path.
Neither is sloppiness; both are calibration against an older client, which is the
argument for recording what matched rather than only branching on it.

#### 4. The classifier

Prior art is `tuneloop-enterprise`'s `processors/classify-turns.ts`, and more of
it transfers than expected. The **system prompt goes over nearly verbatim**,
because it was already written for this: its first rule is *"CAUSAL: classify
each turn using only information from that turn and earlier turns"*, which is the
constraint an inline classifier lives under and the hard part to get right.
`stripReminders` transfers directly.

The router also has *more* context than the offline processor, not less. That one
reconstructs `[Tools used]`, `[Assistant]` and `[Cumulative tools]` from the
session store; we are holding the request body that contains all of it, already
walked for turn detection.

**Classify all three fields, route on one.** `task_type`,
`predicted_complexity` and `steering` come from one call, one schema, one prompt
— restricting the classifier to `task_type` saves nothing at runtime and only
narrows what the config can express. Emitting all three from day one accumulates
the evidence for whether complexity earns a place in the rules, instead of
requiring a re-run to find out. `steering` is the one the brief's rules do not
yet use and probably should: a turn that corrects the agent is a direct
escalation signal.

Note that **§3's algorithm needs only `task_type`** — escalate, downgrade, and
the `plan → implement` exception are all defined on it. Complexity widens the
config, not the decision.

What does *not* transfer is `buildRoutableBlocks` — `MIN_BLOCK_TURNS`,
absorption, coalescing. That is retrospective smoothing over a finished session
and cannot run forward. Its routing analogue already exists in a different form:
always-escalate plus downgrade-only-on-EV *is* the hysteresis. Worth saying so in
the code, because the block logic looks portable and is not.

The two exclusion lists are complements rather than duplicates.
`SYNTHETIC_USER_RE` filters injected turns *inside a transcript* — caveats, skill
preambles, interrupts, tool rejections. §1's list filters whole *API calls that
are not turns* — monitor, suggestion, title. They overlap only on
`<command-name>`, and both are needed.

**Latency is the part not yet designed, and it is a published number.** The
launch post commits to "latency overhead is ~X ms without smart routing, ~X ms
with", so this is a claim to measure, not an internal curiosity. Observed TTFT
through the gateway today:

| model | p50 TTFT | p90 |
|---|---:|---:|
| `claude-opus-5` | 1,563 ms | 2,903 ms |
| `claude-haiku-4-5` | 693 ms | 1,195 ms |

A classifier call returns a *complete* structured object rather than a first
token, so budget ~700–1,200 ms on Haiku. In front of an Opus turn that already
takes 1.5s to first token, that is a ~60% increase in perceived latency at the
single most visible moment — right after the developer hits enter. It lands on
only 3.5% of requests and amortises over the following median 6 calls, but the
amortisation is invisible to the person waiting. Cost is not the constraint:
30 classifications across the whole captured corpus is roughly $0.12.

Options, none chosen yet: a heuristic pre-filter so the LLM runs only on
plausible switch candidates; a hard timeout falling through to the current model;
or accept it and measure whether anyone notices. **Measure first** — the
instrumentation below is what makes that possible, and it now exists.

##### Timing instrumentation — done

`started` was taken at the top of the handler, so `ttft_ms` and `duration_ms`
were client-observed wall time *including* the upstream, and nothing isolated our
own overhead. Three fields now split it, on every path:

- `dispatch_ms` — handler entry to the upstream request going on the wire. This
  is the passthrough overhead, and it is the "without smart routing" number.
- `upstream_ttft_ms` — dispatch to first upstream byte. `ttft_ms` minus this is
  the gateway's contribution, reportable per transport as §5 requires.
- `classifier_ms` — null on a named model, the blocking classifier call on
  `auto`. The gap between the two published numbers, by construction.

The mark lives inside `forward()` on the same line as the send rather than at
the call site, because a caller that has to remember will eventually forget and
the result would be a quietly flattering number rather than a missing one.

**First measurement: gateway overhead is under 1ms on a verbatim relay** — the
p50 and p90 of `dispatch_ms` both round to zero against a mock that stalls
400ms, with the stall landing entirely in `upstream_ttft_ms`. Read it with
`router latency [--by transport|model|provider|harness]`.

`scripts/latency-check.py` is the guard, and it earns its place by being
mutation-tested: moving `timings.dispatched()` one line, to after the upstream
call returns, turns 9/9 green into 7/9 with the gateway reporting 411ms of its
own. A timing bug does not crash, so the only thing standing between us and
publishing a wrong number is a test that can tell the two apart.

#### Shipping order

Shadow mode first: detect the turn, look up warmth, classify, compute the
decision, **record it, and keep serving the model the client asked for.**

**Where shadow mode runs — the writer, not the request path.** §5's first rule
is that a request body is never parsed on the hot path, and shadow mode has to
parse every one, because it runs on *named-model* traffic: `auto` traffic does
not exist yet, so gating it on `auto` would observe nothing. The writer already
parses each body for `Shape`, so running it there costs a live request nothing
and leaves the rule intact.

One caveat comes with that placement, stated now rather than discovered later:
the writer sees exchanges in **completion** order, so a long turn is scored
after shorter ones that started later. Within a conversation that cannot happen
— an agent's next call waits for the previous answer — and across conversations
the prefixes differ, so the entries never meet. The effect is that recorded
warmth is very slightly pessimistic against what a request-path lookup would
see. When the decision moves to the request path it reads from `message_start`
at first token instead, which is where §2 says the counts arrive.

Two failures here are silent rather than loud, so both have a test that dies
without them. Probing *after* observing finds the entry the same request just
wrote and calls everything warm — a 100% accuracy figure that means nothing.
And keying on the client's model name rather than the resolved one splits a
cache that two gateway aliases really share. `scripts/shadow-check.py` drives a
mock that caches the way Anthropic does, and each mutation fails it. That
yields a real distribution of `task_type` and of EV outcomes before a single
request is re-routed, and it is the same discipline Weave uses for `shadowCosts`.
It is also the only honest way to fill in the launch post's `[X]% cost savings`,
since the counterfactual is exactly what shadow mode records.

M0 is the one that has to land fast. Every day it runs is a day of real traces.

**Where this stands, 2026-09-13.** Detection, warmth, recording and the
`task_type` classifier are built and deployed, all in shadow. Steps 1 and 2
below are done; the decision and the tier config are not.

1. ~~**Let it run.**~~ **Done.** `scripts/shadow-report.py` answers the three
   questions as queries. Two of the three answers moved: the horizon is about
   half the corpus median, and the share of requests carrying a developer
   decision read 10.7% but is inflated by the harness traffic the classifier
   then exposed — nearer 6% once `activity_summary` is excluded.
2. ~~**The classifier.**~~ **Done, with one field rather than three.** Latency
   lands inside §4's 700–1200ms estimate. It did *not* force the shadow table
   onto the request path, because it runs as a worker over a Postgres queue
   instead — which is also why it could ship without touching the data plane.
3. **Move the shadow table to the request path.** Promoted from a consequence
   of step 2 to a step of its own, because the 13 false warms are that
   placement and nothing else. A request-path probe reads in arrival order and
   observes at `message_start`, so the inversion cannot be represented rather
   than being fixed. This is also the move that makes the classifier's answer
   usable *during* a request instead of after one.
4. **Tier config and the EV arithmetic**, still in shadow: record
   `predicted_model` beside what actually served, so the savings figure is
   computed from real counterfactuals before a single request is re-routed.
   Re-run the EV replay on cluster horizons first — the 33% figure assumes a
   horizon twice as long as the cluster's.
5. **Turn shadow off**, one rule at a time.

**What is still missing and is not on that list: a way to know the labels are
right.** Cache warmth self-scores — `cache_read_tokens` on the same row says
what actually happened, which is how 13 false warms were findable at all.
Nothing in a response says "this was a debug turn". The candidates are a
hand-labelled sample taken *before* any prompt tuning, and agreement with
`classify-turns.ts` on sessions present in both stores, which is what the
session-correlation row in §1a is for. Until one exists, the distribution is
well-formed and unvalidated, and that distinction should survive into anything
the launch post says.

## 10. Seams held open

| Deferred | Where it lands |
|---|---|
| Anthropic-in → OpenAI-out translation | The `Protocol`/`Upstream` split already expresses it; M1's Bedrock adapter establishes the shape. A pair of adapters selected when `upstream.serves() != inbound_protocol`. |
| Smart routing / `model: auto` | `registry.resolve(model, protocol)` is the single resolution point. Classifier plus rules replaces the lookup; M1's body-rewrite path applies it. `auto` is advertised by `GET /v1/models` and selected with `/model` — never plumbed by overriding tier defaults (§9). |
| Traffic classification | Now load-bearing for routing as well as measurement, which is a reversal: `auto` reaches the harness's own suggestion and slash-command calls because those follow the developer's selection, so deciding *whether a request carries a decision at all* requires it (§9 M3). Still excluded from eval datasets, and a named model is still forwarded as-is. |
| Routing config (tiers + rules) | Same YAML, new top-level keys, matching the launch post. |
| Cache-aware routing | Designed in §9 M3 as a prefix shadow table. Explicitly **not** keyed on `session_id`: one Claude Code session carries four or more independent prefix lineages, and a session-scoped timer produced 22 false "warm" calls against the table's zero. |
| Reasoning-state affinity | A conversation carrying reasoning state is pinned to a **model family**, not just a provider. Anthropic thinking blocks carry a `signature` verified on replay; OpenAI reasoning items are encrypted and provider-decodable only. Neither survives a move to another family, so `auto` needs affinity rules and a notion of a safe switch point. Derivable retroactively from stored bodies, so it does not have to be captured now. |
| Responses-API conversation state | `previous_response_id` is relayed verbatim and resolved through an `upstream_response_id -> record` map, so the hot path keeps its byte relay. The map is read on **every routed turn**, not only when a conversation moves: the brief's classifier needs the user message plus N previous ones, and on this path they are not in the request body. Moving a conversation additionally requires expanding the id into a full `input` array. |
| OpenAI long-context pricing | These models price on two context tiers: long context costs 2x on input, cached input and cache writes, and 1.5x on output. Our table has one rate per model and carries the **short**-context tier, so a long-context turn is under-priced. The threshold is not recorded here because it is not verified. Adding the dimension changes a schema shared with `tuneloop-enterprise`, which is why it is a decision rather than a fix. |
| ~~OpenAI cache-write field name~~ | **Resolved.** `usage.input_tokens_details.cache_write_tokens`, confirmed on 52 real responses alongside `cached_tokens`; `prompt_cache_retention` reports `24h`. `CACHE_WRITE_KEYS` can narrow to the one spelling. |
| Client-side retries | Codex ships `stream_max_retries = 5` and `request_max_retries = 4`, so one logical turn can arrive as several requests. Until they can be told apart, record counts, cost totals and eval datasets all over-count. Measure before choosing a signal. |
| Eval datasets | `requests` + blobs already are the dataset; the export is a query. |
| Full AWS credential chain | Behind `CredentialProvider`. Profile, SSO, IMDS, ECS task role and STS assume-role become an added impl. |
| Quota fields for subscription traffic | Header shapes for both credential modes are recorded in §7. **Revised:** a subscription turn now records a *notional* dollar cost at list price rather than no price at all, with a separate column stating the cost basis — subscription credits burn against published per-model rates, so the number is meaningful. Quota utilization stays a distinct, provider-shaped field. [docs/internal/opencode-go-provider.md](opencode-go-provider.md) §5. |
| Vertex as an upstream | Structurally the same problem as Bedrock — OAuth instead of SigV4, and `rawPredict` instead of InvokeModel. Whatever M1 learns should generalise. |
| `count_tokens` on a provider that does not serve it | A provider capability, not a transport property — today's check keys on `Transport`. Deliberately left degraded until captures say what breaking it actually costs an agent. [docs/internal/opencode-go-provider.md](opencode-go-provider.md) §3. |
| ~~Per-provider price matrix~~ | **Resolved.** A provider names its own list with `price_list:`, defaulting to the wire's when unset; carried on `Resolved` and keyed by list plus *upstream* model id, so the same model from three hosts prices three ways. `Wire::price_list()` survives only as that default. Remaining: DeepSeek carries its Off-Peak rate because a time dimension would change the schema shared with `tuneloop-enterprise` — [docs/internal/opencode-go-provider.md](opencode-go-provider.md) §4. |
| Per-principal provider credentials | `CredentialProvider` again, from the other direction: a credential as a function of principal *and* provider rather than a static env lookup. Pooling one subscription across developers burns one set of limits, so this gates offering a subscription provider to more than one person. Three shapes and the security tradeoff in [docs/internal/opencode-go-provider.md](opencode-go-provider.md) §2. |
| ~~Prompt caching across a conversion~~ | **Resolved.** A Responses client carries no `cache_control` — OpenAI caches on its own — so a converted Anthropic request arrived marked nowhere and cached nothing, with no error and a faithfully-recorded larger bill. Two breakpoints are now injected into spare capacity: end of system, end of conversation. Client breakpoints are counted first and never rewritten, because exceeding Anthropic's four is a 400. Keyed on the Anthropic *target*, so a future converter into that format inherits it. |
| ~~Reasoning effort and tool choice across a conversion~~ | **Resolved.** Both were dropped in every direction. A dropped effort hands the upstream its own default; a dropped `tool_choice` turns a forced call optional. One normalised ladder, clamped per vocabulary — [docs/internal/chat-completions-adapter.md](chat-completions-adapter.md) §3. |
| Redaction, multi-tenancy, budgets, dashboard | Untouched. Capture stays local-only until redaction exists. |

## 11. Risks

- **Billing.** Pointing Claude Code at `ANTHROPIC_BASE_URL` authenticates with an API key, so usage bills at API rates rather than against a Max/Team subscription. Dogfooding moves personal spend onto the API bill.
- **Captures contain everything** — source code, whatever the agent read, potentially secrets. Local Postgres and local blobs only, no export, until redaction exists.
- **Claude Code replays malformed history.** LiteLLM sanitises because "Claude Code routinely loops assistant responses that contain [empty text/thinking blocks] back as conversation history." Don't assume well-formed input.
- **`serde_yaml` is archived.** Less pressing than it was: once configuration
  lives in Postgres and is edited through a UI (§4), YAML is a local-development
  convenience rather than the interface the launch post advertises. Still worth
  replacing, no longer worth blocking on.
- **Timeout, keepalive and buffering defaults** each fail confusingly. First place to look when a stream stalls.
- **SigV4 must sign a subset of headers, not all of them.** From LiteLLM's `aws_base.rs`: *"Python signs only these and reattaches the rest afterwards, so a forwarded [header breaks the] signature. Signing everything instead makes the request 403..."* This collides head-on with our forward-headers-verbatim rule, and the failure mode is a 403 that looks like a credential problem rather than a header problem. Decide the signed set explicitly and test a request carrying unexpected client headers.
- **A silently dropped capability corrupts a comparison.** Betas we forward that an upstream does not recognise are ignored rather than refused, so a feature can be off on one arm of a model comparison and on in the other with nothing in the logs to say so. See §9 for why the `anthropic-beta` mapping is not built yet and what would make it buildable. Until it exists, treat cross-upstream comparisons as suspect whenever a beta-gated feature is in play.
- **AWS event-stream decoding is exacting and fails opaquely.** Frame prelude, header block, base64 payload, two CRC32s. A desync produces garbage rather than a clean error. Keep the raw frames in capture so a decode bug is diagnosable after the fact rather than only reproducible live.

## 12. Pointing Claude Code at it

```bash
export ANTHROPIC_BASE_URL=http://localhost:4318
export ANTHROPIC_AUTH_TOKEN=tl_sk_...
export ENABLE_TOOL_SEARCH=true
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude
```
