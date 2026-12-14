# Synthetic traffic: keeping it out of analysis

Status (2026-12-11): built 2026-11-04 in PR #115 (migration 041). Since
then the Sessions list leaves synthetic sessions out by default (AL-251,
#189), study replays (`replay`) and the control plane's analysis model
(`analysis`, #252) mark their own calls, and artifacts, line attribution and
metrics leave synthetic sessions out (#245, #259). Task mining and its
datasets, the first readers, were removed in #213. Still to do elsewhere: the
enterprise pipeline's header.

## Why

Not every session through the gateway is a developer at work. The enterprise
pipeline replays benchmark tasks through the prod gateway. The mining service
asks its model through the gateway too. Until this change nothing marked
either kind of traffic, and analysis treated them as developer work.

What that cost, measured 2026-11-04 on prod (org `org_zt33fqtena0xdmde`):

- **Replays dominate the window.** From Oct 5, about 1,320 sessions can be
  picked for mining. About 1,280 of them started Oct 9–22: up to 326 a day,
  and they are the enterprise pipeline's replays. From Oct 23 on there are 39.
- **`tds-3` was mined almost entirely from replays.** Its 40 sessions,
  picked at random, all started Oct 9–22, and 13 of its 14 frozen tasks come
  from replay sessions. Those tasks are replays of tasks already mined, turned
  back into tasks.
- **Replay quirks looked like miner bugs.** All of these drops came from
  replay sessions:
  - 16 forked `code-review` skill subagents that link to no spawning call;
  - 16 reads in isolated-subagent worktrees (`.claude/worktrees/agent-<id>/`)
    that the replay never creates.
- **The key can't tell them apart.** Every one of those sessions is on the
  developer's own key (`dev-key`), as is that developer's real work.

PR and ticket linkage, line attribution and cost per artifact
(`docs/internal/session-analytics.md`, E4 and E6) were going to meet the same problem
once built. A replay's spend charged to a PR is wrong in the same way.

## The decision

**One published request header, `x-tuneloop-synthetic: <reason>`.**

- **It describes the traffic, not the policy.** The client knows its traffic
  is a replay; it doesn't know which analyses exist. The gateway decides what
  synthetic traffic stays out of, so an analysis added later inherits the
  exclusion without any client changing.
- **The value is a short reason,** such as `replay`, `eval`, `mining` or
  `test`.
  - Any non-empty value marks the request.
  - The value is kept only to show why a session is excluded. Store it
    trimmed and cut to 64 characters.
  - No consumer branches on the value.
- **It sits beside the headers clients already declare,** `x-tuneloop-repo`,
  `x-tuneloop-commit` and `x-tuneloop-branch` (`deploy/CONNECT.md`;
  `crates/core/src/session/git.rs`, `declared`).

**No flag on API keys.** Every client we support can send a static header
(below), so a key flag would only save a pipeline one line of setup. The cost
would be a second mechanism for every consumer to check.

**Mining stopped excluding by key.** The mining service sends
`x-tuneloop-synthetic: mining` on its own gateway calls, and session picks
read the mark and nothing else. In #115 that meant the `mining_key_id` clause
in `_PICK_SESSIONS` (`mining/src/tuneloop_mining/db.py`) went and
`s.synthetic is null` replaced it. Dataset picks went with task mining
(#213); a study's random picks read `tr_mineable_sessions` (migration 042),
which tests the same column.

The Mining key itself stays; it still authenticates the mining model's calls,
and a study's replays run on it.

## Who sends it

- **The mining service, `mining`:** every call to its model
  (`Model`, `mining/src/tuneloop_mining/llm.py`).
- **Study replays, `replay`:** the candidate harness's model calls, which the
  worker's relay sends on with the Mining key and this header, dropping any
  `x-tuneloop-*` header the sandbox sent (`replay/relay.py`); and the run's
  own agents, the simulated user and the environment agent, whose calls carry
  `replay` in place of mining's (`_model`, `replay/cell.py`).
- **The control plane's analysis model, `analysis`:** session enrichment's
  ticket call (AL-308, #252) and the defect tracer's model steps (#264), both
  through `control-plane/apps/server/src/gateway-model.ts`.
- **Anyone else's pipeline**, with any reason: the client settings in
  `deploy/CONNECT.md` (below).

## Semantics

- **The mark is per session, and sticky.** A session is synthetic once any of
  its requests carries the header. A later request without the header doesn't
  clear it, and neither does a rebuild.
  - Clients send it on every request anyway: Claude Code's
    `ANTHROPIC_CUSTOM_HEADERS` reaches subagents and side calls too.
- **It's set at capture time, not at rebuild.**
  - The per-request session upsert (`crates/core/src/store.rs`, the
    `insert into sessions … on conflict` near line 1643) sets
    `synthetic = coalesce(sessions.synthetic, excluded.synthetic)`.
  - The value comes from the captured request headers
    (`crates/gateway/src/capture.rs`, `request_headers`), carried onto the
    record that upsert reads, the way `harness` and `key_id` already are.
  - So the mark doesn't depend on `PARSE_VERSION`, it's there before the
    first rebuild, and no rebuild can drop it.
- **It's also set on the update path,** where a side call only updates a
  session that already exists.
- **The header is forwarded upstream.** That's the gateway's default for
  client headers (`crates/gateway/src/headers.rs`), and the other
  `x-tuneloop-*` headers already go upstream the same way. Whether to strip
  them all is a separate question.

## What it excludes, and what it doesn't

**Out of:**
- **the Sessions list, by default** (AL-251, #189). The page has no control
  for them; `?synthetic=1` in its URL brings them back, each with a badge
  giving its reason, and a link to one still opens it. One shown that way
  can't be picked for a study (`control-plane/packages/store/src/sessions.ts`);
- **study session picks:** the random ones (`tr_mineable_sessions`, migration
  042, read by `mining/src/tuneloop_mining/study/db.py`), and the ones chosen
  by hand (AL-258, #187), which the control plane refuses as "a replay's own
  session" (`unrunnable`, `studies.ts`);
- **artifacts** (#245): the analysis loop and session enrichment never claim a
  synthetic session (`control-plane/packages/analysis/src/store.ts`,
  `enrich-store.ts`), so neither links one to a PR or ticket, and the
  Artifacts tab's reads and cost per artifact leave them out
  (`control-plane/packages/store/src/artifacts.ts`);
- **line attribution:** session references skip them
  (`mining/src/tuneloop_mining/references.py`), and content match reads the
  lines of unmarked sessions only (`pr_attribution_db.py`), so the
  attribution ledger holds no synthetic session's;
- **metrics** (#259): cost per artifact and time to ship read the same rows
  as Artifacts (`artifacts.ts`; [metrics.md](metrics.md) §5), and a defect's
  origin sessions come from the attribution ledger.

Mining's own session picks, for datasets, were the first reader, and a frozen
task from a synthetic session couldn't spread to new datasets: `attach_frozen`
attached only tasks whose key was a candidate in the dataset, and candidates
came only from picked sessions. Both went with task mining in #213.

**Still in:**
- **routing and classification:** a replay has to route exactly as live
  traffic would, or the replay measures nothing;
- **cost, usage and spend:** it's real money;
- **rate limits.**

## Client setup (`deploy/CONNECT.md`)

`deploy/CONNECT.md`, "Marking traffic that isn't developer work", has the
setting for each client. The choices behind it:

- **Claude Code:** add it to the custom headers, one per line:
  `ANTHROPIC_CUSTOM_HEADERS=$'x-tuneloop-key: …\nx-tuneloop-synthetic: replay'`.
  - Not comma-separated: Claude Code splits the variable on newlines only, so
    `x-tuneloop-key: …, x-tuneloop-synthetic: replay` is one key header with
    the rest in its value. The gateway refuses that key (401), and no
    synthetic header is sent.
- **Codex:** a static header in the provider block:
  `http_headers = { "x-tuneloop-synthetic" = "replay" }` under
  `[model_providers.tuneloop]`.
  - Not `env_http_headers`: it maps a header to an environment variable, and
    the Codex app-server daemon never sees the terminal's environment.
- **opencode:** `headers` in the provider's `options`. **pi:** `headers` on
  the provider in `models.json`. **Antigravity:** `AGY_LLM_GATEWAY_HEADERS`.
- **The enterprise pipeline:** set the header in the replay container's
  environment. That change belongs to the enterprise repo.

## Existing data

- **Migration 041** adds `sessions.synthetic text` and marks the mining
  service's past sessions:

  ```sql
  update sessions s set synthetic = 'mining'
    from org_sandbox o
   where o.org_id = s.org_id and o.mining_key_id = s.key_id;
  ```

  It shipped in the same migration because, once the key clause was gone,
  those sessions would have become pickable. It is listed in `MIGRATIONS` in
  `crates/core/src/store.rs`, without which prod would never run it.

- **Past replays are left unmarked (decided 2026-11-04).** The Oct 9–22
  enterprise replays aren't backfilled, and `tds-3` was kept. Datasets went
  with task mining (#213); the decision still stands for Artifacts, where
  those replays carry links and spend ([artifacts.md](artifacts.md), step 8).

## Tests (red→green, #115)

- **Store:**
  - unmarked, then marked: the session is synthetic;
  - marked, then unmarked: it stays synthetic;
  - a rebuild's session update leaves the mark alone;
  - a side call's update path sets it too.
- **Capture:** an empty value doesn't mark; a long value is cut to 64.
- **Mining:**
  - `_PICK_SESSIONS` skips a synthetic session;
  - it now picks an unmarked session on the Mining key, because the key no
    longer counts;
  - `Model` (`mining/src/tuneloop_mining/llm.py`) sends
    `x-tuneloop-synthetic: mining` next to `x-tuneloop-dataset`.

  The first two, and `x-tuneloop-dataset`, went with task mining (#213).
  `mining/tests/test_llm.py` still holds `Model` to the header, and to a
  replay's `replay` in its place.

## Out of scope

- **A flag on API keys:** rejected 2026-11-04. The header covers every client,
  and one mechanism is simpler.
- **Inferring and marking past replays,** or deleting datasets mined from
  them (datasets themselves went in #213).
- **Stripping `x-tuneloop-*` headers from upstream requests.**
- **Two gaps seen only on replay traffic so far,** found as mining drops:
  - Claude Code skills that run as a forked subagent: the rebuild links
    subagents only to spawn calls (`TaskSpawn`, Claude Code's `Agent`), in
    `linked`, `crates/core/src/session/assemble.rs`;
  - isolated subagents' worktrees: the replay never creates
    `<repo>/.claude/worktrees/agent-<agentId>`, though the subagent's own
    calls name it.

  Revisit both if real sessions show them.
