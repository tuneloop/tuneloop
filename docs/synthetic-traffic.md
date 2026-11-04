# Synthetic traffic: keeping it out of analysis

Status: design agreed 2026-11-04, not built. This document is the brief for
the session that builds it.

## Why

Not every session through the gateway is a developer at work. The enterprise
pipeline replays benchmark tasks through the prod gateway. The mining service
asks its model through the gateway too. Today nothing marks either kind of
traffic, and analysis treats them as developer work.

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
  developer's own key (`bharath-key`), as is that developer's real work.

PR and ticket linkage, line attribution and cost per artifact
(`docs/session-analytics.md`, E4 and E6) will meet the same problem once they
exist. A replay's spend charged to a PR is wrong in the same way.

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

**Mining stops excluding by key.** The mining service sends
`x-tuneloop-synthetic: mining` on its own gateway calls. Session picks read
the mark and nothing else:

- the `mining_key_id` clause in `_PICK_SESSIONS`
  (`mining/src/tuneloop_mining/db.py`) goes;
- `s.synthetic is null` replaces it.

The Mining key itself stays; it still authenticates the mining model's calls.

## Semantics

- **The mark is per session, and sticky.** A session is synthetic once any of
  its requests carries the header. A later request without the header doesn't
  clear it, and neither does a rebuild.
  - Clients send it on every request anyway: Claude Code's
    `ANTHROPIC_CUSTOM_HEADERS` reaches subagents and side calls too.
- **It's set at capture time, not at rebuild.**
  - The per-request session upsert (`crates/core/src/store.rs`, the
    `insert into sessions … on conflict` near line 1201) sets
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
- mining session picks, the only consumer today;
- PR and ticket linkage, line attribution and cost per artifact (E4, E6) when
  they're built. Add this rule to `docs/session-analytics.md` under E4 so it's
  part of the plan.

**Still in:**
- **routing and classification:** a replay has to route exactly as live
  traffic would, or the replay measures nothing;
- **cost, usage and spend:** it's real money;
- **rate limits;**
- **the Sessions list:** synthetic sessions stay listed, with a badge that
  shows the reason. The badge is control-plane work and can follow.

A frozen task from a synthetic session can't spread to new datasets.
`attach_frozen` attaches only tasks whose key is a candidate in the dataset,
and candidates come only from picked sessions.

## Client setup (`deploy/CONNECT.md`)

Add a section, "Marking traffic that isn't developer work", with:

- **Claude Code:** add it to the custom headers, comma-separated:
  `ANTHROPIC_CUSTOM_HEADERS="x-tuneloop-key: …, x-tuneloop-synthetic: replay"`.
- **Codex:** a static header in the provider block:
  `http_headers = { "x-tuneloop-synthetic" = "replay" }` under
  `[model_providers.tuneloop]`.
  - Not `env_http_headers`: it maps a header to an environment variable, and
    the Codex app-server daemon never sees the terminal's environment.
- **opencode and pi:** each has static provider headers. Check the exact
  field in each harness before documenting it.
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

  This has to ship in the same migration: once the key clause is gone, those
  sessions become pickable. List the migration in `MIGRATIONS` in
  `crates/core/src/store.rs`, or prod never runs it.

- **The Oct 9–22 replays: a one-off backfill after the deploy, not part of
  the migration.** Their requests carry no header, so they can only be
  inferred.
  - **The rule:** the start commit (`git.start.commit` in the session
    document) is 7 or more days older than `started_at`.
    - In `tds-3`, this caught 38 of 40 sessions. The commits were 18–110 days
      old, against a same-day commit for real work.
    - `/root/` paths in the calls support it: replays run as root at the
      original `/Users/...` path.
  - **Sessions whose start commit no mirror holds** (13 of the 40) can't be
    judged that way. Most are other people's repos from Oct 9–10. Whether to
    mark those by date is the user's call.
  - **Before writing anything:** list the sessions (id, start, commit age)
    and get the user's OK.
  - It's a one-off script, so it needs no red→green test.

- **`tds-3` (`ds_h0yk92zm2gcz54j5`):** whether to discard it is the user's
  call. It wasn't decided on 2026-11-04.

## Tests (red→green)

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

## Out of scope

- **A flag on API keys:** rejected 2026-11-04. The header covers every client,
  and one mechanism is simpler.
- **Stripping `x-tuneloop-*` headers from upstream requests.**
- **Two miner gaps seen only on replay traffic so far:**
  - Claude Code skills that run as a forked subagent: the rebuild links
    subagents only to `Agent` calls, in `linked`,
    `crates/core/src/session/assemble.rs`;
  - isolated subagents' worktrees: the replay never creates
    `<repo>/.claude/worktrees/agent-<agentId>`, though the subagent's own
    calls name it.

  Revisit both if real sessions show them.
