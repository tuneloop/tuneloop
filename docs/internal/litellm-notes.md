# LiteLLM: architecture notes for tuneloop-router

> **Research notes, not kept current** (2026-12-11). Read in September
> 2026. Its open items are done: the session id comes from
> `x-claude-code-session-id`, harness sentinels are `harness_prompt`, and a
> host's refused betas are `refused_betas`. LiteLLM itself is now reachable as
> an upstream through a custom provider ([custom-providers.md](custom-providers.md)).

Read of `~/projects/litellm` @ `168a005` (branch `litellm_internal_staging`), Sep 2026. LiteLLM is the closest prior art to what we are building. This is what we learned and what we are copying, avoiding, or deliberately doing differently.

Line refs are to that commit and will drift.

## 1. Scale

| | |
|---|---|
| Python | 780,252 lines / 2,326 files |
| `litellm/proxy/` alone | 316,222 lines / 613 files |
| `proxy_server.py` | 18,701 lines |
| `router.py` | 13,855 lines |
| `llm_http_handler.py` | 13,518 lines |
| Provider directories | 140 |
| Rust (`litellm-rust/`) | 22,309 lines / 152 files |
| Price table | 3,850 model entries, 63,788 lines, 162 distinct keys |

That is the cost of "any client format to any of 100+ backends, for arbitrarily many tenants." We have two client formats, each mapping natively to one provider family, and one tenant. Almost none of that surface is our problem.

## 2. Two things they converged on that we should start at

**Data plane / control plane split.** `gateway/` (LLM data plane) and `backend/` (management/admin) are now separate entrypoints, plus a separate `ui/`. But both import the same monolithic FastAPI app and *delete routes from its route table at startup* by allowlist. The comment in `gateway/routes/allowlist.py` explaining why they can't just allow `/v1/*` — management routes like `/v1/key/info` share the prefix — is scar tissue from not splitting early.

**Rust for the data plane, managed language for the intelligence.** `litellm-rust/` is axum 0.7 + reqwest + rustls + PyO3, edition 2024, five crates. Their README draws the line explicitly:

> "Python continues to own configuration, retries, routing policy, logging, callbacks, spend tracking, and customer plugins until each Rust path has parity coverage and production evidence."

Both are the architecture we chose, arrived at from the opposite direction. They are retreating to it; we start there.

## 3. Streaming — the central lesson

**Their Rust `/v1/messages` route is exactly the design we want**, and there is a test asserting the response body is byte-for-byte identical to the upstream SSE text (`ai-gateway/src/routes/messages/mod.rs:360`):

```rust
// core/src/messages/handler.rs — buffer ONLY on the error path
let status = response.status();
if !status.is_success() {
    let text = response.text().await?;
    return Err(Error::Http { status: status.as_u16(), body: truncate_error_body(&text) });
}
Ok(response)   // success: hand back the live response untouched

// ai-gateway/src/routes/messages/mod.rs — splice bytes through
response.body(Body::from_stream(upstream.bytes_stream()))
```

The load-bearing detail: **check status and buffer the error body before returning the streaming response.** Once the first byte is out you can no longer return a clean JSON 502. They have a dedicated test for this too.

**Their Python path does the opposite, and it is the single biggest cost in their trace.** Per SSE chunk: `aiter_lines()` -> strip `data:` -> `json.loads()` -> construct a Pydantic `ModelResponseStream` (sometimes an extra `Delta`) -> `model_dump_json()` back out. A raw byte-relay bypass exists (`_litellm_raw_sse_stream`, `proxy_server.py:8747`) but is wired **only for Google GenAI passthrough** — not for `/v1/messages`, not for chat completions.

They patched around that cost three times instead of removing it: a hand-written `_fast_serialize_simple_model_response_stream` that skips Pydantic for the common text chunk, gating `model_copy()` off non-usage chunks, and gating per-chunk hooks after finding a version that "forced wasted `get_response_string` work per chunk on every deployment."

**Anti-pattern to avoid outright.** In the embedded-in-Python path, streaming through Rust does not exist. With `stream=True` they call the *non-streaming* Rust bridge, wait for the complete response, and fake an SSE stream by chunking it into synthetic `message_start` / `content_block_delta` / `message_stop` events (`fake_stream_iterator.py`). A consequence of bolting Rust onto a sync-first Python API. For coding agents it would destroy TTFT entirely.

## 4. Hot path cost inventory

Their numbers, self-reported in code comments:

- Router: **8 rps -> 100 rps**, a claimed 10x, from making cache calls async (`router.py:12518`).
- `cooldown_cache.py:140`: *"each redis call adds ~100ms latency."*
- Fixed a **double `json.dumps` of the request body explicitly citing Claude Code's long tool-history payloads** (`llm_http_handler.py:2211`). The fix covers the success path only; errors and retries still re-serialize.
- `print_deployment()` still does an unconditional `copy.deepcopy` per request because it's passed as a *logging argument*, evaluated regardless of log level.
- Deployment aliasing switched `deepcopy` -> shallow `.copy()`, claimed "100x+ faster."

Body handling: `await request.body()` fully buffers, `orjson.loads` fully parses, result memoized on `request.scope` so auth and the handler share one parse.

Auth: unsalted `hashlib.sha256(token).hexdigest()`, raw key never persisted, two-tier DualCache (in-memory then Redis), 60s TTL for management objects. Warm request = **zero network hops** — unless per-key budget enforcement is on, in which case the cross-pod spend counter deliberately bypasses the in-memory tier and does an **unconditional Redis GET every request**.

Their `AsyncHTTPHandler` presents httpx's API but the transport defaults to **aiohttp**, because "aiohttp offers much higher throughput and lower latency than httpx." An entire transport-swap layer that exists because the Python client wasn't fast enough. Not a requirement we inherit.

## 5. Connection tuning to copy

Their aiohttp connector: 1000 total connections, **500 per host**, 120s keepalive, 300s DNS cache. HTTP clients cached per provider for **3600s**, amortizing TLS handshakes to ~once per hour per provider.

**`SO_KEEPALIVE` socket wiring specifically to survive AWS NAT Gateway's 350s idle reap on long LLM calls.** A long thinking turn idles the connection past a NAT timeout and gets silently killed. Copy this.

Their Rust side has none of it: four separate `OnceLock<reqwest::Client>` instances (`ai-gateway/src/client.rs`, `core/src/{messages,chat_completions,audio_transcription}/client.rs`), each with an independent pool to the same hosts, only `timeout` + `connect_timeout` set, no `pool_max_idle_per_host`, no `pool_idle_timeout`, no keepalive. The `ai-gateway` one has no connect timeout at all. They also enable reqwest's `blocking` feature in an all-async codebase.

**For us: one client keyed by upstream host, not by internal route taxonomy.** reqwest pools per-host natively; per-request timeout overrides go on the `RequestBuilder`.

The only prewarming they built is a WebSocket pool for OpenAI Realtime — and it is the only quantified benchmark in the repo: session establishment **p50 367ms -> <1ms**, making their gateway faster than calling OpenAI directly on 4 of 6 metrics. Validates the instinct; for plain HTTPS a well-tuned pool captures most of it.

## 6. Capture: their schema, and where ours must differ

`StandardLoggingPayload` (`types/utils.py:3349`) is a good schema and worth copying the shape of: identity (`trace_id` / `session_id` / `litellm_call_id`), routing provenance (`model_map_information`, `routing_decision` — model, cause, tier, score, signals, classifier cost), a real `CostBreakdown` (input / cache_read / cache_creation / output / reasoning / tool_usage, plus discount and margin fields), and full `messages` / `response`.

Full content is captured by default. The only built-in truncation is base64 data-URIs at 64 chars. `turn_off_message_logging` redacts to a fixed sentinel `"redacted-by-litellm"` rather than omitting — **schema shape survives redaction**, which is a good property.

Their lifecycle asymmetry is correct and we should copy it:
- **Success = fire-and-forget.** `asyncio.create_task` into a bounded worker.
- **Failure = synchronous, awaited inline.** With the comment `# DO NOT MAKE THREADED - router retry fallback relies on this!` Anything feeding control flow must be inline.

Also worth copying: byte-budgeted queues rather than row-count (they chose this *because* including prompts makes row size vary by orders of magnitude), per-statement write-size caps independent of queue size (they measured Prisma's engine RSS high-water at **151MB resident with 1000-row statements vs 25MB at 100 rows**, and it never shrinks), and poison-row isolation by bisecting a failing batch to drop just the bad row.

### Where we must differ

**Their capture is lossy by design; ours is the product.** `LOGGING_WORKER_MAX_QUEUE_SIZE = 50,000` with silent drop-on-full; a 64MB spend-log byte budget that evicts oldest; non-Redis aggregate writes that vanish after 3 failed retries. Correct when logging is secondary to serving traffic. Wrong when capture is the point. We need a local durable spool (append-only file) ahead of the network sink, and "traces dropped" as a P0 metric, not a debug log.

**`store_prompts_in_spend_logs` defaults to False.** Their durable DB deliberately does *not* store prompts and responses; full content only reaches whichever callback sinks are configured. For us the DB *is* the trace store — there is no split.

**They store the reconstructed logical object, not the wire bytes.** Every sink except OpenTelemetry's `raw_request` span stores a rebuilt `ModelResponse`, not the literal JSON and SSE frames. For eval datasets we want the raw bytes as ground truth and the normalized object as a derived view, or we inherit every reconstruction bug as silent corruption.

**`CustomStreamWrapper.chunks` is an unbounded list**, and `stream_chunk_builder` can fail on what their own comments call "large agentic streams" — falling back to token-counts-only, silently losing content. That failure mode is aimed directly at our traffic shape.

**Their indexes are for budget checks, not dataset building.** `LiteLLM_SpendLogs` indexes only `startTime`, `(startTime, request_id)`, `end_user`, `session_id`. We need to filter by model x route x tier x tool x date in combination.

## 7. Config and keys

Their entire config validity rests on two required strings: `model_list[].model_name` and `model_list[].litellm_params.model`. Everything else defaults, and `extra="allow"` means unknown keys ride along. Copy that minimalism.

Worth copying:
- **`os.environ/NAME` interpolation** as a recursive walk-and-replace over the parsed config. Greppable, self-documenting, one function.
- **`credential_list` + `litellm_credential_name`** — named reusable credential bundles, so N model rows sharing a key have one place to rotate it.
- **Glob wildcards compiled to regex**: `re.escape(pattern).replace(r"\*", "(.*)")` with capture-group substitution into the upstream model name. `model_name: "anthropic/*"` -> `model: "anthropic/*"` is ~30 lines and covers our whole v0 need. Skip their specificity-sorting unless users define overlapping patterns.
- **Key handling**: `sk-` + `secrets.token_urlsafe`, persist only `sha256` hex, return the raw key exactly once. Not bcrypt — it's a high-entropy token, not a password.
- **Header hygiene**: strip `content-length`, `host`, `accept-encoding` when forwarding (the last so upstream renegotiates rather than sending undecodable brotli). Hard blocklist a client can never override: `authorization`, `api-key`, `x-api-key`, `host`, `content-length`, `accept-encoding`, `x-amz-*`. Their `x-pass-<name>` prefix convention for explicit header forwarding is a nice touch.
- **Cost when the response can't be parsed**, in strict order: per-provider body parser -> an explicit upstream-reported cost header -> a flat configured `cost_per_request` -> record zero. They refuse to fall back to an estimate when a value is present but garbage: *"a target that reports its own totals owns the cost for the request."*

Skip: multi-tenant org/team/project/budget hierarchy, DB-as-config-source with cross-pod cache-invalidation pub/sub, the 8-backend secret-manager matrix, the guardrail/PII/semantic-cache callback zoo.

## 8. Anthropic surface and Claude Code interop

Their `/v1/messages` forks: providers that genuinely speak Anthropic shape (Anthropic, Bedrock, Vertex, Azure AI, and a few others) keep the body in Anthropic wire format end to end with no translation; everything else goes Anthropic -> OpenAI -> provider -> OpenAI -> Anthropic. Their own docstring points users at the raw `/anthropic/{path}` passthrough over the unified endpoint, calling the latter a BETA compatibility shim. **Our v0 is the thing they recommend.**

### Landmines

- **Claude Code disables tool search when `ANTHROPIC_BASE_URL` is not a first-party Anthropic host.** Their `lite` CLI force-sets `ENABLE_TOOL_SEARCH=true` and `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` to compensate. Pointing Claude Code at a gateway silently degrades a feature otherwise.
- **`ANTHROPIC_DEFAULT_{SONNET,HAIKU,OPUS}_MODEL`** is how you make Claude Code request a synthetic model group. Their `autoroute` subsystem overrides all three, with a comment noting their auto-router registry is keyed by literal model string with no wildcard support, so this is the only interception point. This is how our `model: auto` gets plumbed.
- **Claude Code posts telemetry to `/api/event_logging/batch`.** They ship a stub endpoint solely "to prevent 404 errors from Claude Code clients that send telemetry."
- **Claude Code replays malformed history.** They sanitize because "Claude Code routinely loops assistant responses that contain [empty text/thinking blocks] back as conversation history."
- **`anthropic-beta` is a capability matrix, not a header to forward blindly.** `anthropic_beta_headers_config.json` maps provider -> beta -> mapped-or-null, remote-fetched with bundled fallback. Some betas are *renamed* per backend: `advanced-tool-use-2025-11-20` becomes `tool-search-tool-2025-10-19` on Bedrock and Vertex. Only bites with more than one Anthropic-shaped upstream.
- `is_claude_code_user_agent()` / `is_codex_user_agent()` (`litellm_pre_call_utils.py:792-808`) feed `should_auto_drop_params_for_agentic_cli()` — they detect both harnesses by user-agent and change parameter handling.
- **pi ignores `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`** and needs a provider entry written into its `models.json`.

### A ready-made acceptance checklist

`tests/e2e/claude_code/` is a compatibility matrix: ~14 feature rows (streaming and non-streaming messaging, tool use, fine-grained tool streaming, prompt caching 5m and 1h, vision, thinking incl. adaptive, thinking+tools, PDF input, web search, structured outputs, `count_tokens`, tool search / MCP discovery) x up to 9 provider columns. `manifest.yaml` cites real regressions, e.g. Claude Code release notes 2.1.121, *"Vertex AI count_tokens returning 400 errors for proxy gateways."* Use this as our M0/M1 test plan.

They also ship a `lite up` / `lite down` CLI that patches `~/.claude/settings.json` with backup and restore — setting `ANTHROPIC_BASE_URL` and an `apiKeyHelper`, and stripping any stray `ANTHROPIC_API_KEY` so it can't outrank the helper. Good onboarding UX to borrow.

## 9. Competitive position — read this before repeating the brief's claim

`smart_router_brief.md` describes LiteLLM's auto-router as four-tier heuristic classification. That is one of **four** strategies, and it understates them considerably.

`litellm_params.model: auto_router/...` is a marker deployment; the prefix selects:

| Strategy | Mechanism | Decision latency |
|---|---|---|
| semantic (default) | `semantic-router` embedding similarity vs. hand-written utterances | ~100-500ms, every request |
| `complexity_router` | rule/heuristic/LLM hybrid -> SIMPLE/MEDIUM/COMPLEX/REASONING. 3,738 lines + 1,636 of config | <1ms |
| `adaptive_router` | Thompson-sampling bandit over (request_type x model), learning online from post-call signals | <1ms |
| `quality_router` | static admin-declared `quality_tier` | <1ms |

They also have `shadow_eval_logger.py` (1,302 lines): samples real production traffic, replays it through candidate router configs, runs a **blind pairwise LLM judge** with randomized A/B labels, and records win/lose/tie plus cost per arm. And `adaptive_router` has a post-call hook running signal detectors (satisfaction, misalignment, stagnation, disengagement, failure, loop) against the *next* turn to credit the model that served the previous one, updating a Beta posterior persisted to Postgres.

They have also clearly reverse-engineered Claude Code: router stickiness on `x-claude-code-session-id` / `x-claude-code-agent-id` with CLI detection via `x-app: cli`; `route_housekeeping_to_cheapest_tier` detecting title-generation calls by literal sentinels captured from real traffic (citing "789 calls over one day"); `plan_mode_min_tier`; `stall_escalation` that watches the agent's own tool calls and escalates when 3 of the last 6 repeat or error.

### Where our differentiation actually survives

1. **The loop is open.** Shadow-eval produces a win-rate report a human reads and then hand-edits config. Nothing feeds judged outcomes back into tier boundaries. Our "Tuneloop suggests a config change, you review and apply" is the closed loop.
2. **Their success model is fit on public data.** `heuristic_v2` is a real Bayesian success-probability model with Beta-Binomial shrinkage — trained on a bundled **UltraFeedback** dump, shipped as a static artifact, license-gated. The mechanism exists; the per-customer grounding does not.
3. **Cache-awareness is binary with no de-escalation.** Either reclassify every turn (destroys the prompt cache) or `session_affinity` pins the first turn's model for the whole session. Escapes are one-way *up* only — a literal `LITELLM ESCALATE` keyword or detected tool-call stalling. Nothing ever drops back to cheaper once a task simplifies. The brief's plan -> implement downgrade has no analogue.

None of their three taxonomies is (task_type x domain x complexity) jointly, and none splits explore / plan / implement / review / debug.

## 10. Open items

- Verify empirically whether Claude Code session identity arrives as `x-claude-code-session-id` headers, inside `metadata.user_id`, or both. Our capture schema should carry both, nullable, until observed.
- Read their housekeeping and plan-mode sentinel strings directly and decide whether to detect the same signals.
- Decide whether to adopt `anthropic-beta` capability mapping at v0 (probably not — single Anthropic upstream) or defer to when Bedrock/Vertex Claude arrives.

## Responses ⇄ Anthropic: how they carry reasoning across the boundary

Relevant to Codex → Claude routing, and mostly confirming the design we'd
arrived at independently — with three details we would have got wrong.

**They write `encrypted_content` themselves, as plain JSON.**
`_encode_thinking_blocks` / `_decode_thinking_blocks_from_input_item` in
`responses/litellm_completion_transformation/transformation.py`. Their own
comment: *"LiteLLM writes this field itself for providers whose reasoning is
signed (Anthropic, Bedrock converse): it is a JSON array of the provider's own
`thinking` / `redacted_thinking` blocks, not an opaque OpenAI blob."* So the
client round-trips a container the gateway owns, and nothing is actually
encrypted. They live with the field name too.

**Only verifiable blocks are preserved.** `_is_replayable_thinking_block`: a
`thinking` block needs its `signature`, a `redacted_thinking` block needs its
`data`. Unsigned reasoning is dropped, because the provider cannot verify it
anyway and replaying it buys nothing.

**Block order is load-bearing.** *"Anthropic and Bedrock verify signatures
against the original block order."* Decoded blocks are placed ahead of any the
target message already carries. A wrapper that round-trips faithfully but
reorders still fails signature verification.

**A foreign blob is skipped, not forwarded.** The decoder returns `None` for
anything this deployment did not write, so real OpenAI ciphertext fails
`json.loads` and is dropped rather than sent upstream as garbage. That is the
cross-provider case handled deliberately rather than by accident.

**The shapes disagree about where reasoning lives, structurally.** The Responses
API emits prior-turn reasoning as its *own standalone input item*; Anthropic
wants thinking blocks *inside* the assistant message that carries the text and
tool calls. So a pass has to merge the standalone reasoning message into the
following assistant message — and keep it standalone when there is no following
assistant message, as in a stateless `reasoning` + `user` replay.

**OpenAI's encrypted reasoning is bound to the originating org's API key.** From
`router_utils/pre_call_checks/encrypted_content_affinity_check.py`: a follow-up
carrying those items routed to a different deployment is rejected with
`invalid_encrypted_content`, because the organization_id does not match. This is
stronger than "another provider cannot decrypt it" — affinity is required even
between two OpenAI deployments in different orgs. Their fix is the same wrapper
trick applied to routing rather than translation: encode the originating
`model_id` into the item (`litellm_enc:{base64};{original}` for items without
ids, which they note is the Codex case), decode it next turn to pin the
deployment, and restore the original before forwarding upstream.

**Architecture to diverge from deliberately.** They route Responses →
chat-completions → Anthropic, through an intermediate representation. That is
what lets one bridge serve N providers, and it is why the comments cite DeepSeek
and Kimi. For coding agents only, a direct Responses → Anthropic adapter avoids
a lossy middle hop at the cost of a per-provider adapter. Worth choosing on
purpose rather than inheriting.
