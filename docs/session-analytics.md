# Session analytics in the router

Bringing the parts of `~/projects/tuneloop-enterprise` that matter into this
repo, with the gateway's capture as the way session content arrives. A
one-time import of a developer's existing sessions is the one other way in
(§2). Background, measurements and the reasoning behind each decision are in
`~/projects/newCo-X/docs/oss_plan.md` and the discussion of 2026-10-22. This
document is the plan of record.

Status (2026-12-11):
- **Built:** E0; E2; E3's Sessions tab, with the block partition but without
  the rest of the analysis; E4 (merged 2026-11-29, PR #245,
  [artifacts.md](artifacts.md)), deployed with the fixes its deploy turned up
  (#248, merged 2026-11-30); E5's driver and sandboxes (the `mining/`
  service), on Modal, Docker and Kubernetes; E6's line matching, as part of
  E4.
- **Built, then removed (2026-11-17):** E7, with the Benchmarks tab, datasets
  (dataset-builder.md, since deleted) and task replay runs. Studies
  ([studies.md](studies.md), the Benchmarks tab) replay whole sessions
  under candidate routing configs or models, with no segmenting, task
  snapshots, verify or freeze. They run on the replay machinery task replay
  built (the relay, environment agent, simulated user, grader and judge;
  [task-replay.md](task-replay.md)), which stays.
- **Local session import** (merged 2026-11-20,
  [local-session-import.md](local-session-import.md)): a developer's existing
  Claude Code, Codex, pi and opencode sessions, and Antigravity's since
  2026-12-09 (#294), and the repos they ran in, uploaded once into a
  deployment, so a first study can run before anything has been captured
  (§2).
- **E4, in short:**
  - PR and ticket links, the Artifacts tab and cost per artifact, polled
    rather than sent by webhooks.
  - Content match, on a reference made for every recent session, and for an
    older one that opened a PR merged after it started (#253).
  - Its exits aren't yet recorded as met (E4 below).
  - Follow-ups done: AL-308 (#252), AL-311 (#260) and AL-313 (#249). Open:
    AL-307, AL-309, AL-310 and AL-312.
- **Enrichment** (AL-308, #252, merged 2026-12-01, [artifacts.md](artifacts.md)
  §13): enterprise's ticket runs, the owner's open tickets and review
  inference, in an idle pass behind Settings → Analysis, off by default.
  Enterprise's session enrichment (use case, complexity, intent, decisions
  and the rest) is not ported (artifacts.md §11).
- **Metrics** ([metrics.md](metrics.md)): teams (people only, dated
  memberships, a team-lead role) and the Metrics tab, merged on 2026-12-03
  as #259 with #260–#264 and deployed the same day; follow-ups #267–#272.
  Cost per shipped
  artifact; time to ship, which metrics.md §5 defines, since enterprise has
  only a mock of it (§2); and defect rate (metrics.md §6), which E6 planned
  as a ledger reader and which is built on git blame instead (E6 below).
  Churn is not ported.
- **Deferred indefinitely (decided 2026-12-11):** E1, the start-context
  hook; and E3's analysis beyond the block partition (segments, outcomes
  and enterprise's session enrichment), with the viewer features that need
  it.
- **Not recorded as met:** E2's coverage and parity exits, and E5's exit.
  E7's exit and next steps went with E7.

## 1. What this is

The enterprise product gets sessions from a Claude Code `SessionEnd` hook that
uploads the transcript, plus a few git facts read on the developer's machine.
From those it builds the session viewer, links sessions to PRs and tickets,
attributes merged code to sessions line by line, and mines benchmark tasks.

Here, the gateway already sees every model call. So:

- **Session content comes from capture.** Sessions are rebuilt from `requests`
  rows and their blobs, for every agent the gateway serves. The exception is
  a developer's sessions from before the deployment existed, imported once
  from their machine (§2).
- **Git state comes from what the agent sends** (§6). A small
  `SessionStart` hook for Claude Code was planned (E1) and is deferred
  indefinitely.
- **Linkage, attribution and replay run on the rebuilt sessions,** with GitHub
  and Jira reached from the server.

## 2. Decisions already made

- **The router's Postgres is the central database.** Enterprise tables arrive
  as migrations in this repo as each milestone needs them; nothing is copied
  wholesale.
- **The `SessionEnd` transcript upload is dropped** for ongoing traffic, and
  so are the per-harness hooks and plugins that perform it.
  - Revised on 2026-11-16 (on main since 2026-11-20): the ingest client's
    `backfill` came back as a one-time import
    ([local-session-import.md](local-session-import.md)). A developer uploads
    their existing sessions and repos, and enterprise's transcript parsers
    (copied into `control-plane/packages/import`) turn each session into the
    rebuild's `sessions` row and `session_blobs` document.
  - An imported session is marked `cost_source = 'import'` and has no
    captures. It shows on neither Usage nor spend, and `router sessions`
    leaves it alone until the gateway captures the same session. Then the
    captured document replaces the imported one.
- **A `SessionStart` hook is added for Claude Code,** for the session's git
  state. Codex sends the same facts in `x-codex-turn-metadata.workspaces` on
  every turn and needs no hook (§6).
  - Revised on 2026-12-11: deferred indefinitely, with E1. A session's
    start is what its agent sends, and mining reads its worktrees from
    the session's own calls (AL-230).
- **Identity is the gateway key.** Every key belongs to one user. No header
  carries an email.
- **No job queue until there is an event to queue.** Session analysis runs from
  a worker that sweeps for idle sessions. The queue was to be chosen at E4,
  when webhooks brought the first real events (open decision 8). E4 polls
  GitHub and Jira instead (decided 2026-11-28, [artifacts.md](artifacts.md)),
  so it brings none. The work since is rows claimed with a lease too (open
  decision 8).
- **Task Replay v2 was ported, then removed on 2026-11-17 in favour of
  studies (E7). Bench (one task per merged PR) was never ported.**
- **Not ported:** skills, instructions and CLAUDE.md snapshots, tool health
  and tool-error advice, recurring themes and insights, kitchen-sink detectors,
  sharing and access requests, and enterprise's own auth. The control plane's
  sign-in, orgs and invites stay. Time to Ship is a demo mock in enterprise
  (`apps/server/src/mock/time-to-ship.ts`): only its panels and response
  shape were ported, and [metrics.md](metrics.md) §5 defines the durations.

## 3. What the two codebases look like

| | Router (this repo) | Enterprise |
|---|---|---|
| Server | Fastify, `pg` (`control-plane/apps/server`) | Fastify, `pg` (`apps/server`) |
| UI | React 19 + Vite (`control-plane/apps/server/src/web`) | Vanilla TS single-page app (`apps/server/src/client`) |
| Jobs | No queue: workers claim rows with a lease (`router sessions`, the mining service, and the control plane's import, analysis and enrichment loops, GitHub and Jira polls and defect sweep); `router classify` is a one-off Job | `pg-boss` in Postgres (`apps/worker`) |
| Tenancy | Multi-org: `org_id` on users, keys and requests | **Single-tenant: no `org_id` in any migration** |
| Migrations | Gateway ledger `migrations/` (001–076 on 2026-12-11); control-plane ledger `packages/store/migrations` (001–025) | `packages/store/migrations` (001–045) |

Three consequences shape every milestone:

1. **Every ported table gains `org_id`, and every ported query is scoped by
   it.** This is the bulk of the porting work and the place a leak would come
   from. The control plane's isolation tests are the model to follow.
2. **UI is a rewrite into React, not a move.** The enterprise client's logic
   (filters, viewer layout) carries over; its DOM code does not.
3. **Migrations follow the existing ownership rule: a table belongs to the
   ledger of whoever reads it on the request path**
   (`control-plane/packages/store/migrations/001_users.sql`). Anything the
   gateway reads or writes per request goes to the gateway ledger. The plan
   put session, artifact, attribution and replay tables in the control-plane
   ledger. In practice, sessions and everything mining writes are in the
   gateway ledger, because Rust wrote them first: the rebuild writes
   `sessions` (028), and `router mine` wrote `datasets` (029) before mining
   moved to Python. The mining, replay and study tables after them followed.
   The control-plane ledger holds sign-in, invites, providers, credentials,
   signals, routing, the import's uploads (`session_uploads`, 016), teams
   (019), onboarding (024) and the classifier (`org_classifier`, 025). The
   import loop runs in the control plane but writes the gateway ledger's
   `sessions` and `session_blobs`, as it writes `routing_drafts`.
   - Artifact, block and attribution tables are in the gateway ledger (071),
     because both the control plane and the mining service write them.
   - The control plane writes the session side and the PR and ticket records;
     the mining service writes references and content match.
   - Enrichment's tables, `org_analysis` and `session_enrichment` (074, 075),
     are in the gateway ledger too, beside `session_analysis`.
   - Jira's connection (`org_jira`) and the commit identity (018), and the
     defect tables (`defects`, `defect_queue`, `org_defect_sweeps`, 020–023),
     are in the control-plane ledger, because only the control plane reads
     them.

## 4. Milestones

Each exit criterion is written so it can fail. Where a criterion compares
against enterprise output, the enterprise prod dump
(`~/projects/tuneloop-enterprise/tuneloop-prod.dump`) supplies hook-uploaded
transcripts of sessions the team also ran through the gateway. Check the
overlap before relying on it.

### E0 — Foundation: identity

- **Every key belongs to a user.**
  - `api_keys` gains a required `user_id`. It is plain `text` with no foreign
    key, like `org_config_versions.published_by`: `api_keys` is gateway ledger,
    and `users` is control-plane ledger, which migrates after it.
  - Existing keys go to their org's earliest active owner, else its earliest
    active admin. An org with keys and neither fails the migration, which
    names the org. (019 deleted keys it could not assign; this refuses
    instead.)
- **Capture records `key_id`.** Today it keeps only `key_prefix`, which is six
  hex characters with no uniqueness constraint, although `KeyIdentity` already
  holds `key_id` (`crates/core/src/keys.rs`).
  - The user is resolved through `api_keys` when reading, not copied onto the
    request. Correcting a key's user corrects its history.
  - Rows captured before this have no `key_id`. Readers fall back to
    `key_prefix` within the org, the join `usage.ts` uses today.
- **The control plane is the only place keys are minted.**
  - Every role mints keys only for themselves, scoped to the authenticated
    creator. The mint API takes no user id. Members revoke their own keys;
    owners and admins may revoke any key in the org.
  - The keys screen shows each key's user.
  - `router keys` and `router orgs` are removed, along with the Rust mint
    path. `scripts/gateway.py` seeds its org and key with SQL.
- **Tests:** red→green for the mint and revoke rules and for capture's
  `key_id`. The backfill runs once, so it is verified on a database copy, not
  tested.
- **Exit:**
  - A request made with a key records that key's `key_id`, which resolves to
    the key's user.
  - A member can mint a key for themselves and is refused one for anyone else.
  - Migrations apply to a copy of the dev database (`createdb -T
    tuneloop_router <copy>`), never to `tuneloop_router` itself first.
  - Before deploying, the cluster database has no org with keys and neither
    an active owner nor an active admin. The migration runs as the gateway's
    init container, so such an org would fail the deploy.
- **Hands to E1/E2:** a `key_id` on every new request, and a user behind every
  key.

### E1 — Session start context

**Deferred indefinitely (decided 2026-12-11).** None of it is built; E4
and E5 landed without it (§5). The plan is kept below as it stood.

Ship it before attribution and replay need it (E5). Like capture, it only
records sessions from the day it's installed.

- **An endpoint on the gateway,** authenticated with the gateway key. Agents
  already reach the gateway; the control plane may not be reachable from
  laptops. A table `session_context` (gateway ledger) holds one row per
  session per start event.
- **The hook** is a managed-settings snippet: a command using only `git` and
  `curl`, with no `jq`. It sends:
  - the same fields as Codex's `workspaces`: `remote_urls`, the full HEAD SHA,
    and a dirty flag;
  - the git root;
  - every worktree of the repo, as `git worktree list --porcelain` prints
    it: each one's path, full HEAD SHA, and branch (none for a detached
    HEAD), siblings (`../repo-x`) and ones inside the checkout
    (`.claude/worktrees/<name>`) alike;
  - for each worktree besides the session's own, a dirty flag and its `git
    diff HEAD`, under the same cap and secret rule as the start's;
  - the branch;
  - the repo-local `git config user.email`;
  - `git diff HEAD`, size-capped, skipping files named like secrets (the rule
    `eval/taskreplay/mine/overlay.py` uses);
  - the list of untracked files.
- **SessionStart fires on startup, resume, clear and compaction.** Keep every
  event, so a resumed session gets its new state.
- **Codex rows** are written into the same table from the first user turn's
  `x-codex-turn-metadata.workspaces`. Then the readers see one shape.
- **Mining's worktrees come from the row first** (`start.others`, AL-230).
  A session may work in a worktree an earlier session made. Without the row,
  mining infers it from the session's own `git worktree list` output and from
  the remote its pushes print, which misses one the session never listed or
  pushed from, and takes a branch's commit from GitHub, not the worktree's
  own HEAD. The row says which worktrees were there and where each stood. The
  session's calls still decide which ones it used, and the inference stays
  for sessions without a row (Codex's `workspaces` names only its own roots,
  and opencode and pi send nothing).
- **Exit:**
  - A Claude Code session started through the gateway with the hook gets a
    `session_context` row whose SHA equals `git rev-parse HEAD`, and whose diff
    applies cleanly to that commit.
  - One started in a checkout with other worktrees lists each with the path,
    HEAD and branch `git worktree list --porcelain` shows, and each dirty
    one's diff applies cleanly to its HEAD.
  - A Codex session gets a row from its header, with the same remote and SHA.
  - A session without the hook gets no row, and nothing downstream fails.

### E2 — Sessions rebuilt from capture

Requests and blobs become the enterprise `Session` model
(`tuneloop-enterprise/packages/core/src/core/model.ts`). The gateway is one
more adapter: what enterprise's `tuneloop-normalized` format was made for, a
source with no transcript file. Everything downstream reads `Session` and runs
unchanged.

- **A Rust worker builds it,** `router sessions` (`crates/cli/src/sessions.rs`,
  `deploy/k8s/sessions.yaml`), beside the gateway's decoders. It writes a
  complete `Session`, `toolCalls` and `subagents` included. The harness
  transcript parsers are not ported for the rebuild; the wire replaces them.
  Local import uses them (§2).
- **Stored the way enterprise stores it** (`migrations/028_sessions.sql`,
  gateway ledger because Rust writes both): a `sessions` summary row and a
  gzipped `session_blobs` row, moved here from E3.
  - Both gain `org_id`. `key_id` replaces `user_id`; the user is resolved
    through `api_keys.user_id` (E0).
  - Cost is summed from `requests.cost_usd` over every request in the
    session, side calls and subagents included, with `cost_source = 'gateway'`.
  - Worker state: `last_request_at` (kept current by the capture writer, and
    what idleness is measured from), `captures` and `rebuilt_captures` (a
    rebuild is due whenever they differ, so a request written late still
    gets in), `rebuilt_through`, a `claimed_at` lease, `rebuild_attempts`,
    `rebuild_error`.
  - Whose a session is: the person whose key opened it, fixed then. A request
    on another person's key that names it is not part of it.
  - What opens one: any request that names it, except a side call
    (`harness_prompt_kind` set), which only counts toward a session already
    open. Harnesses send some under an id of their own (Codex's titles,
    Claude Code's rate-limit probes), and each made a session of one request
    that the rebuild could only refuse; migration 038 deleted those.
  - `first_prompt`, by enterprise's `firstUserPrompt` rule, applied per text
    block. Titles exist only for sessions a study keeps, written by the
    mining model (`session_titles`, migration 052, AL-216). Other sessions
    have none, and nothing special-cases the agent's own title-generation
    call.
  - `cwd`, `repo`, `branch`, `start_commit`, `start_source` (migration 032,
    2026-10-28): where the session started, the summary of the document's
    `git` section. See "Where a session started" below.
  - Dropped: `analyzed_at` (E3 adds it), `bench_attempt_id`,
    `price_table_version` (per request here; a session can span two).
- **Three layers, because capture stores the two sides of an exchange
  differently** (`crates/core/src/session`): a request as the client sent it,
  in the client's format; a response as the provider sent it, in the
  upstream's format.
  - **Read** (`read.rs`): a reader per client format, Messages, Responses
    and, since 2026-12-09, Gemini's `generateContent`, which Antigravity
    sends (`gemini.rs`, #293), turns a request's history into format-neutral
    items. Responses items are grouped back into the messages they amount
    to. What an agent injects (developer messages, Codex's environment and
    AGENTS.md) is context, shown as system events. Side calls are recognised
    again from the body with the turn reader, because older rows mis-tag a
    suggestion's tool loop.
    Provider-held state is handled whenever a request carries it: input after
    `previous_response_id` or `conversation` is a delta on what was rebuilt up
    to the turn it names, and a turn not in capture is a `history_gap`. Prod
    had none on 2026-10-26 (5,138 Responses requests, all `store: false`, none
    chained), so that is covered by fixtures.
  - **Decode** (`decode.rs`): a stored response run back through the gateway's
    own response path: Bedrock's event stream unwrapped, the upstream's
    events through `translate::Encoder` when the formats differ (built from
    the client's request, as the gateway built it), then folded into the one
    reply. Every pair of client and upstream format the gateway serves.
    Rows from 2026-09-27 to 2026-10-15 record the upstream as a provider name
    (`fireworks`, `openai`, `meta`, `gemini`); the format is then read from
    the bytes.
  - **Assemble** (`assemble.rs`): format-neutral. Each lineage's history is
    a log that is only appended to: a request adds what follows the last
    message already placed, then its reply.
    - Messages are found by identity -- a tool call or result by its id,
      anything else by its text. Not by bytes: a copy carries cache markers
      the reply did not (Claude Code marks the previous reply in every
      request), and Claude Code clears old tool results. Not by position:
      Claude Code inserts messages before earlier replies, which are then not
      placed at all.
    - The reply wins over the client's copy of it, and the first copy of a
      message over later ones. A translated reply's minted ids are minted
      from the request's id, as the gateway minted them live.
    - Where the last message placed is not in the request, it picks up at the
      latest placed message it carries, and what came after stays:
      - a lone reply after it is one the client did not keep (a retry), and is
        dropped;
      - anything more is a branch the client left (a rewind), kept behind a
        `history_branch` mark, or `compact_boundary` when the agent's
        summariser ran just before (a compaction that kept some messages);
      - a request that carries nothing placed starts again behind
        `compact_boundary` or `history_break`.
    - Unanswered requests place nothing.
    - Each message names the one it follows on its branch (enterprise's
      `uuid` / `parentUuid`). A request is the path the model read, from the
      first message to the newest, so the rebuild knows each parent as it
      places it: the message before it in the request, or where the request
      picked up -- for a rewind, the message it went back to. A history
      started again (a compaction, a break, a gap) follows its mark, which
      follows no message but names the last one before it as its
      `logicalParentUuid`, as Claude Code's `compact_boundary` does: context
      (`parentUuid` alone) stops there, the conversation goes on through it.
      A compaction that kept messages is the same, except that its mark
      follows what it kept, so context goes on through those.
      - Checked against Claude Code's own transcript of a session in this repo
        (2026-10-27), rebuilt from prod capture around its three rewinds: all
        three fork points agree, and 1,449 of 1,454 messages present in both.
        The five others are one choice, not an error: after a compaction that
        keeps the last message, the request reads summary → kept message →
        next prompt, and the links follow it; Claude Code's transcript chains
        the kept message to its pre-compaction parent instead. The request's
        order is what the model read, which is what replay needs.
      - Not knowable from the wire: a rewind not followed by a request, and
        whether a rewind also restored the files (E5's concern).
    - Each user message names the request that first carried it
      (`requestId`). For a message that opens a turn, that is the request the
      router's classifier labels (`requests.signals`), so turn labels for
      mining (E7) are a join, not a second classifier. On the local dev
      database (2026-10-28), every prompt in the 7 rebuilt sessions resolved
      to a `turn_kind = 'user'` request, and every such request to its prompt.
  - **Subagents:** each lineage (`agent_id`: Claude Code's agent id, Codex's
    thread, opencode's own session id) is its own thread, emitted as sidechain
    events after the main thread's, and linked to its spawning call: the spawn
    whose result names it (Claude Code's `Agent` result carries `agentId: …`,
    Codex's spawn result `agent_id`, opencode's `sessionID`), else the call
    whose prompt is its first message. Enterprise reads Claude Code's link
    from the `toolUseId` in the subagent's `.meta.json` instead.
  - **opencode's children are lineages, not sessions.** opencode's
    `x-session-id` carries its affinity -- a child's parent, a fork's source --
    and `x-opencode-session-id` the session's own id
    (`crates/core/src/lineage.rs`). So a child is its parent's session on a
    lineage of its own, as a Claude Code subagent is. A fork is the same: a
    thread in its source's session, not a session of its own as enterprise has
    it. Before 2026-09-24 the gateway derived no session for opencode, and on
    09-24/25 it keyed one by a coarser `session-id`; that history is not
    rebuilt into these shapes.
  - **Tool vocabularies:** Claude Code's, Codex's, opencode's and pi's, ported
    from enterprise's `actions.ts`, and Antigravity's
    (`session/antigravity.rs`, #293), which enterprise doesn't have. pi
    arrives labelled `Anthropic` (its SDK's user agent). Any other client's
    tools are left unclassified.
- **Session end.** There is no end event, so a session is rebuilt once it has
  been quiet for `--idle-minutes` (30), and again whenever it resumes and goes
  quiet again. Any number of workers can run: a claim is a lease taken with
  `for update skip locked`, and a worker whose lease lapsed cannot write.
- **Gaps, each a fidelity question rather than a session that fails to
  build:**
  - Codex's unified `exec` envelope is unpacked into the `tools.*` calls in
    its program (`session/exec.rs`), read and never run. A program the reader
    can't follow, or one of several calls that stopped part way, stays one
    call; a call that may run more than once is kept without its argument's
    value; a call gets output only where the printed blocks say whose is whose.
  - A forked Codex subagent's history copies its parent's calls. Each call is
    counted once, in the thread that made it first.
  - Skills invoked without a tool call (Claude Code's injected `SKILL.md`,
    Codex's `<skill>`) are not synthesised as calls; enterprise reads the
    first from a transcript-only flag.
  - User text carries Claude Code's `<system-reminder>` blocks, which a
    transcript's typed prompt does not.
- **To do (both still open on 2026-11-28):**
  - **Mark Claude Code's compaction as `compact_boundary`.** Its compaction
    call is the main history with "CRITICAL: Respond with TEXT ONLY…"
    appended to the last user message. It reads as a continuation, which is
    the right routing: unlike pi's, it reads the main thread's cached prefix.
    But the summary is placed as a reply, and the request after it is marked
    `history_break`. The fix belongs in the session reader alone: recognise
    the instruction in a main-thread request and set the flag pi's summariser
    sets, leaving the turn reader and routing as they are. Unverified: whether
    a compaction at a turn boundary (a manual `/compact`, or an auto-compact
    before a new prompt) sends the instruction as a user message of its own,
    which would read as a developer ask and pin. One capture of a manual
    `/compact` settles it.
  - **Recognise Claude Code's activity summary again.** Its tag stopped
    appearing in prod at 2.1.281: 828 of 11,306 requests on 2.1.263, none from
    2026-09-24 on (2.1.289's 97,968 requests, 2.1.309–311's 1,174), while
    suggestion and monitor tags kept arriving. The 2.1.311 binary assembles
    the ask from pieces ("Describe", "the agent's", "most recent action in 3-5
    words…", beside "say something NEW"), so `ACTIVITY_SUMMARY_OPENING` likely
    no longer matches. Capture one 2.1.311 activity summary before changing
    the matcher. It matters for routing too: arriving as a user message of
    its own, it reads as a developer ask, is classified, and pins.
- **Exit (worker):** met by `store::postgres_backed`.
  - With two worker replicas running, each idle session is processed exactly
    once.
  - A session that resumes after being processed is processed again.
- **Exit (coverage):** a stratified sample of prod sessions -- up to six per
  combination of client format, upstream format and transport over 30 days --
  rebuilds, and every one that does not says why.
- **Exit (parity):**
  - For sessions present both as an enterprise upload and as gateway capture,
    the rebuilt session matches on:
    - user turns, by text;
    - tool calls, by name and input;
    - subagent count;
    - token totals, within the gateway's own accounting.
  - Every mismatch is listed and explained, or fixed.
- **Coverage and parity are not recorded as met** (2026-11-28).

### E3 — The Sessions tab

- **Port the analysis pipeline to the worker:** `segment-blocks`,
  `block-outcomes` and `enrich-session`, with their tables: `turns`,
  `turn_annotations`, `blocks` and the rest (`sessions` arrived in E2). All
  of them gain `org_id`. `classify-turns` is not ported: turns are labelled
  by the router's own classifier (open decision 5).
- **Rewrite the session list and viewer in the control plane's React app.**
  Scope them by org, then by team and person.
- **Status (2026-10-27): the tab is built without the analysis.**
  - **Since 2026-11-29 (E4):** enterprise's block partition is ported.
    - The control plane's analysis loop writes each session's usage rows,
      blocks and links (`session_analysis`, `usage_facts`, `blocks`; see
      [artifacts.md](artifacts.md) §3).
    - The drawer shows the session's PRs and tickets as chips.
  - **Since 2026-12-01 (AL-308, [artifacts.md](artifacts.md) §13):**
    `enrich-session`'s ticket runs, the owner's open tickets and review
    inference, in an idle pass, off until an admin turns it on. Its session
    enrichment (use case, complexity, autonomy, intent, decisions, success,
    features) is not ported; routing's signals stand in for work type and
    complexity (artifacts.md §11).
  - **Deferred indefinitely (decided 2026-12-11):** the rest of the
    analysis, that is segments, outcomes and the session enrichment.
  - **List:** Session (named by the first prompt, which the rebuild records by
    enterprise's `firstUserPrompt` rule), Owner (the session's key's user),
    Date and Cost; the time window, a search of the first prompt, and a person
    filter for owners and admins. Keyset paged. That is the list as built on
    2026-10-27; its layout since #298 (2026-12-09) is in
    [sessions-ux.md](sessions-ux.md).
  - **Drawer:** enterprise's, ported (`control-plane/apps/server/src/web/src/sessions/`).
    Transcript, Files and Summary tabs; the main thread and each subagent as
    threads, with the spawn banner and the link back; the turn stepper,
    scroll-spy, outline and search; the error stepper; per-file diffs headed
    by their prompt. The server shapes the transcript with enterprise's own
    code (`buildTranscriptCore`, `fileChanges`, `parseApplyPatch`), ported to
    `control-plane/packages/store/src/session-doc.ts`. One addition: the
    rebuild's marks are a divider where a thread was rewound, compacted or
    broken. A rewind's divider names the turn the branch went back to, with a
    jump to it, and what the rewind left is folded away and kept out of the
    turn count, the outline and the stepper. What was left is decided from
    ancestry, not placement: what the thread's latest message goes back
    through (across compactions by their logical parents) is never left, so
    a branch returned to (pi's `/tree`) shows again, and a branch that had a
    compaction of its own is left whole. The rebuild decides it and marks
    each such event `abandoned` in the document (`mark_abandoned`), so the
    viewer and the mining service read one answer.
  - **Who sees what:** owners and admins every session, and may narrow the
    list to a team or a person; a team lead their team's sessions (the
    owner's team when the session started) and their own; a member only
    those run on their own keys. Others' sessions are a 404. Teams came with
    [metrics.md](metrics.md) §2 (control-plane migration 019); enterprise's
    shares and access requests are not ported.
  - **Deferred with the analysis, which each needs** (artifacts.md §11):
    - blocks in the viewer and the "View by" filter;
    - the Outcomes, Complexity and Work type columns and facets;
    - intent and decisions, which only enterprise's session enrichment
      writes.
  - **Not built, though it needs no analysis:** per-turn served model and
    cost (the document carries them; enterprise's viewer does not show
    them).
- **Exit:**
  - A session run through the gateway appears in the list within the idle
    timeout plus one analysis run.
  - Its viewer shows turns, tool calls, subagents, blocks, cost, and the
    served model for each turn. Blocks in the viewer went with the
    deferral (2026-12-11).
  - A second org cannot see it (an isolation test).

### E4 — GitHub, Jira, the Artifacts tab, cost per artifact

**Built (merged 2026-11-29, PR #245) as [artifacts.md](artifacts.md) plans
it,** which supersedes the plan below wherever they differ. Deployed to
`tuneloop-router` with the fixes its deploy turned up (#248, merged
2026-11-30).

- **What it is:**
  - The control plane's analysis loop: blocks, usage rows, PR links from tool
    calls, and ticket keys in a session's commits.
  - Its GitHub and Jira polls, the GitHub and Jira panels (Settings →
    Integrations since #296), and a commit-identity field (Settings → Your
    account).
  - The Artifacts tab: PRs and tickets and their cost. Cost per merged PR
    and per closed Jira item are on the Metrics tab since 2026-12-03
    ([metrics.md](metrics.md) §4).
  - The mining service's references for every recent session, which give way
    to studies, with each line's step.
  - Content match: enterprise's PR attribution, run on those references.
- **Follow-ups:**
  - AL-307: ticket links from Jira MCP and `acli` calls, and branch names.
    Open.
  - AL-308: enterprise's LLM layers. Done (#252, artifacts.md §13).
  - AL-309: several tickets per PR. Open.
  - AL-310: links added and removed by hand. Open.
  - AL-311: unconverted spend. Done (#260, metrics.md §4).
  - AL-312: Jira Data Center. Open.
  - AL-313: a background-task notification is never a user turn. Done
    (#249).

How it differs from the plan below:
- **No webhooks.** GitHub and Jira are both polled, since a deployment may
  sit in a VPC with no inbound access. So there is no `webhook_deliveries`,
  and no webhook added to the App.
- **Content match comes forward from E6,** run on the session replay's
  reference rather than on edit-tool inputs. The cost number is published
  with it. That is the change "inferred links will change it", below,
  waited for.
- **Tickets come from keys in PRs and commits,** and, with enrichment on,
  from enterprise's LLM layers (ticket runs and the owner's open tickets,
  artifacts.md §13). The rest of `jira-ticket` is AL-307.
- **The cost queries are enterprise's, ported exactly.**

- **Port the GitHub App and its pieces:**
  - the webhook route and `pull_requests`/`webhook_deliveries`;
  - installation tokens;
  - an app-manifest setup flow, because each self-hosted install needs its
    own App;
  - `outcomes-git` and `github-pr`.
- **Port Jira:** the webhook, the API client, `outcomes-ticket` and
  `jira-ticket`.
- **Port the artifact tables,** `block_artifacts`, and the Artifacts tab.
- **Cost per artifact uses the gateway's recorded cost,** not costs estimated
  from token counts.
  - Until E6 it counts only explicit links: sessions that opened the PR,
    touched the ticket, or were linked by hand.
  - Don't publish the number before E6. Inferred links will change it.
- **Synthetic sessions are left out** (`docs/synthetic-traffic.md`). PR and
  ticket linkage, cost per artifact and E6's line attribution skip a session
  marked `sessions.synthetic`, since a replay's spend charged to a PR is wrong.
  Spend and usage still count it.
- **Exit** (as artifacts.md §10 revises it; not recorded as met on
  2026-11-29):
  - A session that runs `gh pr create` shows that PR in Artifacts, charged
    with that session's block spend.
  - A PR merged on GitHub lands a `pull_requests` row through the poll,
    within one poll interval.
  - A ticket key mentioned through the Jira tools links the ticket: deferred
    to AL-307. For now, a ticket a merged PR's title names is on the Tickets
    view with that PR's cost.
- **Started first, for mining (decided 2026-10-28): the App and a repo
  mirror.** Resolving a task's starting commit and drafting it both need git
  history, so these come ahead of the rest of E4. Webhooks, PR and ticket
  records and the Artifacts tab stay where they are.
  - **One private App per organization,** registered by an owner or admin
    from Settings through GitHub's manifest flow and owned by the
    organization's GitHub account. Its permissions are read-only (`contents`,
    `metadata`, `pull_requests`). It subscribes to no events and has no
    webhook: GitHub refuses a hook URL it cannot reach (localhost), even one
    switched off. E4 was to add one on the App's settings page, without a
    new App; it polls instead (above), so the App still has none. The
    repos it reaches are the ones chosen when installing it. Being private,
    it installs only on its owner, so one organization is one GitHub account.
    github.com only; the web and API bases are settings, for GitHub Enterprise
    Server later.
  - **Setup.** The control plane stores a one-hour `state` and posts the
    manifest to GitHub. It exchanges the returned code
    (`POST /app-manifests/{code}/conversions`), seals the private key and
    client secret under the organization, and sends the admin to
    install the App. The `installation_id` GitHub adds to the setup redirect
    can be spoofed, so it is checked with the App's own token
    (`GET /app/installations/{id}`) before it is kept.
  - **Storage.** `org_github`, gateway ledger like `api_keys`: written by the
    control plane, read for the mining service. Tokens are never stored. The App's
    key signs a 10-minute JWT (RS256, `iss` its client ID), which buys an
    hour's installation token, minted where it is used: Node's crypto in the
    control plane, `cryptography` in the mining service (`github.py`). A
    fixture signed by the control plane keeps the two writing the same JWT.
  - **The mirror** (`mining/src/tuneloop_mining/mirror.py`, synced in the
    background by the mining service every `mirror_every_s`, ten minutes,
    and by hand as `python -m tuneloop_mining mirror --org`). The
    organization's repos come from `GET /installation/repositories`. Each is
    a bare partial clone (`--filter=blob:none`, plus `refs/pull/*`) on a
    persistent volume (`deploy/k8s/mining.yaml`; the pod's scratch space
    until AL-200, PR #138), through the `git` command, with the token passed
    per command and never written down. Resolving a start reads commits and
    trees alone; a snapshot fetches the file contents its checkout needs.
  - **Status (2026-10-28): built (PR #87).** Connecting, the setup link,
    installing, and recovering from a stale installation id were run live
    against a real GitHub organization. The token, repo list and clones were
    a Rust command (`router mirror`) until 2026-11-02, when they moved to the
    mining service, their only caller.
  - **When the admin is not a GitHub owner.** GitHub lets an organization's
    owners (and App managers) register an App, and only owners (or repo admins,
    on their own repos) install one; anyone else gets *Request*, which an owner
    approves on GitHub. So:
    - the installation is looked up as the App (`GET /app/installations`, on
      its owner) whenever Settings shows it not installed, rather than taken
      only from the setup redirect, which goes to whoever approved;
    - Settings lists the repos the installation reaches, so a partial install
      shows as one, and offers the install link to copy;
    - an admin can make a **setup link** (`github_links`, migration 031): one
      use, a week, refused once an App is connected, only its hash kept. A
      GitHub owner opens it with no account here and registers the App for
      the organization. After installing they land on a public page; nothing
      is recorded without a session.
    - Not built: entering an App by hand (`TBD.md`).

### E5 — The replay driver, as a shared engine

Port `eval/taskreplay/mine/snapshot.py` and `snapshot_driver.py`. They were
the engine for Task Replay (E7, removed 2026-11-17), and since E4 they make
the references that shell-aware attribution (E6b) reads.
Designed and built 2026-10-29 (`mining/`). Prod runs the mining service on
the cluster with Modal sandboxes (decided 2026-10-30), and the Kubernetes
provider was shelved then. It was taken up again on a second cluster,
`tuneloop-k8s`, built from scratch with Kubernetes sandboxes
(`deploy/aws/README.md`, step 6). There a whole study's preps, runs and
judgments ran in gVisor sandboxes on 2026-11-26, and the provider changes
that needed (PRs #239, #242, #243) merged on 2026-11-28. Repo images aren't
built on Kubernetes yet (AL-303), so a prep there installs its repo by the
rules.

- **A Python service, `mining/`,** for everything after the rebuild:
  snapshots, agent replay and references, and, until 2026-11-17, task
  mining's candidates, drafts, verify and freeze. Enterprise's
  mining and replay code is Python (about 17,000 lines with tests), and our
  session documents are a port of its `Session` model, so its code reads them
  with small changes. Modal's first-class SDK is Python too. Rust keeps what
  belongs to the gateway: the rebuild (documents and their `git` section) and
  labelling with the router's classifier (`router labels`, which the service
  runs). Segmenting into `tr_candidates` moved to the service on 2026-11-02.
  The boundary is Postgres plus the blob store. The service mints its own
  installation tokens from the App's key and keeps the mirrors itself (moved
  from Rust on 2026-11-02, since it was their only caller), so the App's
  signing is in the control plane and the service.
- **Snapshots, in three steps.**
  1. *Base image:* system dependencies only (git, Python, Node, zsh,
     faketime), and nothing of ours besides. Ours is public
     (`ghcr.io/tuneloop/sandbox`), so starting from it needs no credentials;
     an organization may name its own.
  2. *Session snapshot:* a sandbox from the base image, with network for this
     step only. The repos go in at the session's start commit, from the mirror
     (with their history as of then), so no GitHub token enters the sandbox.
     Git's system settings are written (an identity for the replay's commits,
     every checkout trusted), then the repos' own install commands run, and
     the sandbox is snapshotted. No session command runs here.
  3. *Task snapshot:* a sandbox from the session snapshot, with no network.
     The driver replays every call before the task, resetting where the
     evidence pins the tree (snap points, below), and the sandbox is
     snapshotted. The task's own calls then run in the same sandbox; what they
     changed is a code task's reference. Task replay (E7, removed) started
     from the task snapshot.
- **Snapshots are each provider's own,** behind one interface (`start(ref)`,
  `exec`, files in and out, `snapshot() -> ref`). An organization uses one
  provider, and rerunning its snapshots elsewhere is possible since they are
  reproducible.
  - *Kubernetes:* a Pod per sandbox on a gVisor `RuntimeClass`, in a namespace
    with a deny-all NetworkPolicy (VPC CNI in strict mode), with no
    service-account token. A snapshot is an OCI image: what changed inside the
    sandbox, tarred there with deletions as OCI whiteouts, appended as a layer
    on the image it started from and pushed to ECR through the registry API.
    No image builder. That is the native format: containerd starts pods only
    from registry images.
  - *Modal:* `snapshot_filesystem`, kept with no expiry. Its ids are tracked
    in Postgres, since Modal has no listing.
  - *Docker,* for development and single-host installs: a session snapshot is
    a BuildKit build, one save at a time per engine (AL-285,
    [sandbox-images.md](sandbox-images.md)); a sandbox's own snapshot is `docker commit`.
  - Layers are shared by digest, so a session's tasks differ by one small
    layer, and a node that has started one pulls only that layer for the next.
    The session layer is the one that costs, so it carries dependencies, not
    build output.
- **Snap points.** The tree is reset where the evidence pins it: a commit the
  session made (its tree checked), a fast-forward its output shows (`Updating
  a..b`, replayed as `git merge --ff-only b`), and the commit the session's own
  reads fit (enterprise's `anchors`: the commit whose files match a file read
  before the session wrote it). Commits a reset needs after the session's start
  go in as a bundle, never past the task's start, so a task's history holds
  nothing from its own future.
- **What runs and what is skipped,** as enterprise does: checks (tests, types,
  lint, builds) unless asked for, outside systems, background commands and
  credential reads are skipped. Key-like strings are redacted before anything
  reaches the sandbox. A check is known by the program it runs, read past env
  assignments, `env`, a runner and its flags (`uv run -q`, `npx --yes`), a
  package manager's own flags (`pnpm -C web`) and `cargo +<toolchain>`
  (`rules._program`, AL-282). A flag the rules don't know leaves it a command,
  which runs; so does a script named to fix or update (`lint:fix`).
- **Reads from the wire.** A Read's start line and line count are parsed from
  the numbered text the model saw. Nothing on the wire says whether a read
  covered the whole file, so a read checks the tree but never restores a file.
- **Setup.** The deployment declares which providers it offers:
  `kubernetes` needs a gVisor node group, the sandbox namespace and its
  policies, RBAC for the mining service and an ECR repository, all set when
  the deployment is installed; `docker` is for development. Modal needs only
  an organization's own credentials. On the Benchmarks tab, an owner or admin
  picks one of those (`org_sandbox`), with Modal's token sealed under the
  organization, a base image other than ours if they have one, and a cap on
  concurrent sandboxes. On Modal, an image of their own in a private registry
  is pulled with a Secret the organization keeps in its own Modal workspace,
  named here (`modal_registry_secret`, migration 036): its credentials never
  leave Modal. Ours is public, so a secret goes only with an image of their
  own (migration 037).
- **Exit:**
  - A task snapshot started again gives the tree the driver left: the same
    files, the same `start` tag.
  - Replaying a session reproduces the content of its later reads at a
    measured rate, and the rate is recorded.
  - A session whose edits were made by `python3 - <<EOF` scripts has those
    edits in its task snapshots.
  - Not recorded as met (2026-11-28). In particular, no rate of later reads
    fitting is recorded.
- **Since 2026-11-29 (E4, [artifacts.md](artifacts.md) §5):** the driver
  records the lines each step changed, so each line of a reference names the
  step that wrote it.
  - The mining service makes a reference for every recent session with a
    shell or edit call, not only a study's.
  - It does this only for an organization with its GitHub App installed, and
    only on spare sandbox capacity.
  - A running reference gives way to a study waiting for its sandbox.
  - A study's prep reuses a current reference.

### E6 — Line attribution, churn, defect rate

**Re-planned (2026-11-28), and built otherwise than planned:**

- **Line matching was built in E4 (2026-11-29).** The `pr-attribution` job
  and its ledger moved to E4 ([artifacts.md](artifacts.md) §5–6). There, a
  session's lines come from its replay's reference, which counts shell
  edits, so E6a and E6b become one step. A line's repo and repo-relative
  path come with the reference, so they no longer wait on `session_context`.
- **Defect rate was built in [metrics.md](metrics.md) §6** (#262–#264,
  merged with #259 on 2026-12-03; follow-ups #267–#272), not as a reader of
  that ledger. A bug's origin is the PR or commit that last wrote the lines
  its fix removed, found by git blame at the commit before the fix, and the
  rate is read over every merged PR, with no AI split. The ledger is read
  only for the session that wrote the origin's lines, and for a PR's agent.
- **Churn is not ported** (decided 2026-12-01, metrics.md).

The plan, as it stood until 2026-11-28:

- **E6a: port it as it is.**
  - `authored-lines` (edit-tool inputs only), the `pr-attribution` job, the
    ledger tables and `user_git_identities`.
  - Repo identity comes from `session_context`'s remote, and repo-relative
    paths from its git root and worktree paths. Committer matching uses its
    repo-local email.
  - Then churn. Defect rate needs both the ledger and Jira (E4).
- **E6b: shell-aware attribution.**
  - The authored-lines index also takes lines from E5's per-step diffs.
  - This is the change that counts work done through scripts. In the team's
    own sessions, 47% of file-changing calls were shell commands, mostly
    Python `s.replace` scripts.
- **Exit:**
  - E6a: a merged PR whose lines the agent wrote with Edit credits that
    session in the ledger.
  - A merged PR whose lines came from a `python3 - <<EOF` replace credits
    nobody under E6a and the session under E6b. That is the red→green pair.
  - A session with no start context is skipped, with a reason, not
    mis-attributed.

### E7 — Task Replay

**Removed (2026-11-17).** The old Benchmarks tab, its datasets and task mining, and task replay runs were removed in favour of studies ([studies.md](studies.md)), whose tab took the Benchmarks name on 2026-12-01. No tables were dropped. The replay machinery studies run on stays ([task-replay.md](task-replay.md)). What follows is the plan and its status as they stood on 2026-11-13; its next steps and exit no longer apply.

Port `eval/taskreplay` from a hand-run laptop CLI to worker jobs:

- **Mining stages become jobs.** Their `tr_*` tables, created ad hoc in
  `mine/db.py` today, move into migrations. So do the `taskreplay_*` tables
  (enterprise 031–045).
- **Mining reads rebuilt sessions (E2) and start context (E1)**, not uploaded
  transcripts. History is passed as plain text, because Claude Code's native
  resume needs the local JSONL.
- **Remove the hard-coded repo registry and paths** (`mine/repos.py`,
  `config.py`). The repo mirror replaces the operator's clones, and
  GitHub App REST calls replace `gh`.
- **Extend redaction** to the history and model inputs before mining any other
  org's data (`GENERALIZING.md`).
- **Sandboxes:** see open decision 4.
- **Status (2026-11-13): built through freeze (below), then agent replay
  and grading ([task-replay.md](task-replay.md)) and the dataset builder
  (dataset-builder.md, since deleted).** Only Task Replay v2 is
  ported; enterprise's Bench and its v1
  `taskreplay_*` tables are not.
  - **The Benchmarks tab** (owners and admins): a dataset is a name, a number
    of tasks, a window and whose sessions. Creating one queues a `datasets`
    row (`migrations/029_datasets.sql`).
  - **The mining service claims it** (`mining/src/tuneloop_mining/mine.py`)
    with a lease, as `router sessions` claims a session; there is no job
    queue. A batch of sessions at a time, it labels their turns with the
    organization's own classifier and segments them, until they hold 2.5
    times the tasks asked for, enterprise's oversampling. The lease is
    renewed after every session, and the writes that record progress present
    it. This was a Rust worker, `router mine`, until 2026-11-02.
  - **Labelling stays the gateway's** (`router labels`,
    `crates/cli/src/labels.rs`; open decision 5): the published question,
    prompt, turn reading and sealed credential routing uses, so a task's slice
    is the one live routing would put it in. The service runs it once a
    session and reads its labels as JSON. It holds the organization's
    classifier while it labels (an advisory lock, which `router classify`
    takes too), so two workers never hand back each other's rows in flight.
    A turn's label is its **last** classification: a pointer ask short of
    data is classified again over its continuations at the organization's
    `classifier.recheck` schedule, as live routing does, and a continuation a
    live re-run already answered is not asked again
    (docs/classifier-not-enough-data.md §5). Unlike live routing, it asks
    again for every `llm` signal, whether or not a rule reads it and whether
    or not the organization routes (dataset-builder.md, decision 5).
  - **The segmenter** (`mining/src/tuneloop_mining/segment.py`, a port of
    the Rust one that cut the same candidates from the local documents): a
    task is a run of a
    thread's turns with one `task_type`, nothing else; there is no `new_task`
    signal. A turn opens at a user message whose `requestId` is a `user` or
    `subagent` request. An unlabelled turn continues its task (and
    `not-enough-data` is no label, never a type of its own), what a rewind
    left (`abandoned`) is skipped, each subagent run is its own task, and
    other signals take their turns' majority. Enterprise's flags and
    pre-draft drops (approval starts, context loads, `other`) are not
    carried over: they were tuned to one team's corpus, and the verifier
    judges such tasks. "No edits" stays a verifier check on the replayed
    diff, not on edit-tool calls, because shell edits are common.
  - **Where a session started** (`crates/core/src/session/git.rs`, PR #89,
    merged 2026-10-29). The rebuild reads it off the wire into the
    document's `git` section and `project`, and the session row's summary
    columns. It is
    evidence, not resolution: a short hash stays short and a remote stays a
    URL, because resolving them needs the repo mirror, which only mining has.
    The opt-in `SessionStart` hook (E1) becomes one more source.
    - The start is only what the agent declares, best first:
      `x-tuneloop-repo/commit/branch` (documented for any client); Codex's
      `x-codex-turn-metadata.workspaces`, at the checkout its
      `<environment_context>` cwd is in; Claude Code's git status block; the
      working directory alone (opencode, pi). opencode and pi were 6 of the
      1,302 prod sessions in the 30 days to 2026-10-29.
      What commands showed is never the start, since it may be another
      checkout's or another thread's (decided in PR #89's review). Inferring
      a start from it is mining's, where the mirror can check it.
    - Commands are not read here. Parsing their output in the rebuild gave
      evidence that was easy to misattribute (several commands in one call,
      fallbacks with `||`) and that nothing read, so it was taken out in PR
      #89's review. The calls stay in the document, and mining reads them
      itself, as steps to replay.
    - Capture kept header values to 1 KiB, which cut Codex's
      `x-codex-turn-metadata` on long sessions (6 of 79 in prod, up to 1,115
      characters). PR #89 raises the cap to 16 KiB. Rows captured before keep
      the cut, and the reader takes such a header as far as it goes.
  - **Task snapshots** (`mining/`, built 2026-10-29, E5). For each candidate
    of a `ready` dataset, the mining service resolves its session's start
    against the mirror (`mining/src/tuneloop_mining/start.py`), makes the
    session's snapshot once, replays the session up to the task, and keeps the
    task's snapshot, starting state and code reference (`tr_snapshots`). A
    Codex task is dropped when a call in its replay is one the replay can't
    read (an `exec` program left whole, or a call in one that may write and
    whose input it computes), and so is a task of a subagent in a worktree of
    its own.
  - **Drafts** (`mining/`, built 2026-10-29). Each task whose snapshot is ok
    becomes a task spec, versioned (`tr_task_drafts`, enterprise's
    `tr_task_drafts` with an organization, and with the snapshot in place of
    the workspace), in three steps run by the same worker:
    - *classify-calls* (`outside.py`): the mining model says which of the
      session's calls the rules can't place reached something the sandbox
      won't have, and which recorded calls wrote. Per call, so a session's
      tasks share it (`tr_call_classes`, `tr_call_writes`). It also names the
      programs a call reached outside through (`bq`, a script's `kubectl`):
      across the organization's sessions they are its list beside the rules'
      seed, and a replay gives each a stand-in on its PATH (AL-236).
    - *draft* (`draft.py`): the first message verbatim with what the sandbox
      can't resolve in it, the session before the task as a pointer (rendered
      as plain text where an agent reads it), the later messages for the user
      simulator, the captured calls with their playback windows, and the
      reference: a code task's (implement, testing) is its snapshot's patch.
      Reads and writes of files outside every checkout by a file tool (Read,
      Write, Edit, a patch) or a heredoc are captured too, one system per file.
    - *curate* (`curate.py`): any other task's reference, written by the model
      from the whole session and the files the task left (`tr_snapshots.ended`):
      claims for explore and debug (a diagnosis: the cause and what fixing it
      takes; the fix is an implement task of its own), findings for review, a
      document for the rest.

    None of enterprise's prefilter drops carry over. **The mining model** is
    the organization's choice on the Benchmarks tab (`org_sandbox.mining_model`,
    one the published configuration serves on a credential of its own), asked
    **through the gateway** on a "Mining" key minted for the admin who saved
    it, each call tagged with its dataset (`x-tuneloop-dataset`). So the
    gateway prices it, and a dataset's model spend is summed from `requests`.
    A dataset never picks a session marked synthetic (`sessions.synthetic`,
    `docs/synthetic-traffic.md`), and the mining model's calls mark their own
    (`x-tuneloop-synthetic: mining`). For a ready dataset,
    the Benchmarks tab shows how many candidates have their snapshot and their
    draft and how many tasks are frozen, and refreshes until it is done.
  - **Verify, fix and freeze** (`mining/`, built 2026-10-29; migration 035).
    Enterprise's S3–S5, as its code stands since its own snapshot stage.
    - *Verify* judges a task's latest spec version (`tr_verifications`). The
      mechanical checks (`verify.py`) leave out what the snapshot gates
      already settled (placement, the overlay, a reference that holds earlier
      work) and enterprise's approval regex, and add a start from a dirty
      tree or a guessed commit. "No edits" is a code task whose snapshot
      changed nothing in its checkout: dropped, and never curated. The
      verifier (`verify_agent.py`) is the mining model in a loop the worker
      runs. Its one tool is a shell in a sandbox started from the task's
      snapshot, with no network: the worker asks the model through the
      gateway, and the sandbox only runs the commands, so no key enters it.
      Each recorded outside call goes in with what it returned
      (`/tr/verify/recorded/`), its only view of those systems.
      Its reading of the task's type and complexity is recorded, never
      applied.
    - *Fix* (`fix.py`): one model call returns only what changes. Edits to the
      first message, later messages and a text reference make the task's next
      version, and the messages' edits are applied again on a re-draft
      (`tr_task_edits`). A trim, split or merge is a task of its own in
      `tr_fix_spans`, with the type, labels and question of the task it came
      from, which it replaces; every claim reads `tr_mining_candidates`, the
      segmenter's candidates and the spans, less what a span replaced. Not
      columns on `tr_candidates`: the segmenter writes those again when it cuts
      a session. A code reference is never edited, a subagent's span never
      moves, and a line of fixes gets two rounds. A second round's edits
      keep the first's, and a span inherits the ones that still apply to it.
    - *Freeze* (`freeze.py`): a version that passed becomes an immutable
      `tr_tasks` row. Its `sandbox` half is the snapshot to start from, the
      first message, the history before the task (the session document cut
      there, a background subagent's thread cut at the same moment; rendered
      and cut to budget where it is read) and the start folder; its `host` half the replay script, the session through the task,
      the recorded calls with their outputs, the reference and the
      verification. A title is written beside it (`tr_task_titles`).
    - *Datasets:* a frozen task fills the ready datasets that hold it
      (`dataset_tasks`), including one that picked its session after it was
      frozen, and a dataset is `done` at its size, or short of it once every
      one of its tasks has come to an end.
  - **Next steps (from 2026-10-29), in order, with where each stood on
    2026-11-13:**
    1. **Deploy #89's rebuild** (every prod session at version 4); then read
       the starts back from `sessions`, and how many start dirty. Deployed;
       the dirty count is not recorded here.
    2. **Run it for real, once per provider:** Docker locally (the
       `@pytest.mark.docker` tests), Modal with a token, and the cluster after
       its sandbox node group, namespace and ECR repository are set up
       (`deploy/k8s/SANDBOXES.md`). Publish the base image
       (`mining/sandbox-image/`). Measure what E5's exit asks: how often a
       replay's later reads fit. Partly done: the Docker tests run in CI and
       prod runs on Modal. The cluster provider is shelved (E5), and the
       read-fit rate is not recorded.
    3. Done (2026-10-30): Codex's `exec` envelope is unpacked in the rebuild,
       and Codex tasks replay.
    4. **The agent replay runtime and grading,** on the frozen halves: the
       candidate in a sandbox from the task's snapshot, the user simulator, the
       environment agent and the grader. The candidate needs a model inside its
       sandbox, so egress to the gateway on a key of its own. Then a
       seeded-defect run of the verifier (enterprise's "Evaluating the
       pipeline"). Planned in [task-replay.md](task-replay.md). Built there,
       except the seeded-defect run, which has not been done.
    5. **The dataset builder** (dataset-builder.md, since deleted;
       PR #117, merged 2026-11-04): datasets filtered by
       signals and a range, filled first from frozen tasks that match and
       then by mining only matching candidates, in top-up rounds until
       full.
- **Exit:**
  - Tasks mined from gateway capture pass the existing gates: the
    starting-state gate and the commit gate.
  - On sessions that exist in both forms, yield is compared against mining
    from uploaded transcripts. The gap is measured, not assumed.
  - Neither is recorded as met (2026-11-13).

## 5. Order

As first planned: E0 → E2 → E3 → E1 → E4 → E5 → E6a → E6b → E7.

As it happened: E5 came before E4 (only E4's App and mirror went first, for
mining); E6's line attribution was built inside E4, without E1; and E7 was
built, then removed on 2026-11-17.

- E1's data is not retroactive, and it was first planned alongside E2 for
  that reason. Deferred on 2026-10-26: what the gap costs is the uncommitted
  diff of Claude Code sessions that start on a dirty tree. Branch, short SHA,
  working directory and dirty file names are already in Claude Code's prompt
  text, a short SHA resolves against the repo mirror later, and Codex sends
  its start state in a header with no hook. Its first consumer is E5, so it
  only has to land before that. E5 and E7 landed without it: mining reads
  the start from the wire, and the worktrees from the session's own calls
  (AL-230). Deferred indefinitely on 2026-12-11.
- E6a needs E4's PR events and E1's repo facts.
- E6b and E7 need E5.
- E4 landed on 2026-11-29 with E6's line matching (E6a and E6b as one step)
  and without E1: a session's reference gives each line's repo and path, and
  committers match by the sign-in email or a commit identity.

## 6. What each agent sends today

Measured on 2026-10-22 against the local gateway (spool `2026-10-22.tlr`).

| | Working dir | Root | Remote | Commit | Branch | Uncommitted | Where |
|---|---|---|---|---|---|---|---|
| Codex 0.163 | ✓ | ✓ | ✓ | full SHA, every user turn | — | flag | `x-codex-turn-metadata.workspaces` |
| Claude Code 2.1.308 | ✓ | — | — | short SHA | ✓ | file names | Prompt text; moved three times between 2.1.263 and 2.1.308 |
| opencode 1.18.30 | ✓ | ✓ | — | — | — | — | `<env>` in the system prompt |
| pi | ✓ | — | — | — | — | — | Last line of the system prompt |
| Antigravity | ✓ | | | | | | `<user_information>` in `systemInstruction`: `Command Working Directory`, else the first of `Active Workspaces` |

Notes:
- Antigravity's row is not from the 2026-10-22 measurement. It is what the
  rebuild reads (`crates/core/src/session/git.rs`, #293): the working
  directory alone. Whether Antigravity sends more is not recorded here.
- pi's user-agent is `Anthropic/JS`, so the gateway labels its harness
  "Anthropic JS".
- Codex 0.163 bodies carry no `tools` key; tools arrive in an
  `additional_tools` input item.
- Codex sends its model calls from a background daemon, so a gateway key
  exported in a terminal can silently go missing. Prefer `http_headers` over
  `env_http_headers` in `deploy/CONNECT.md`.

## 7. Open decisions

Still open on 2026-12-11: 2, 6, 7 and 8.

1. ~~**Where decoding happens.**~~ Decided 2026-10-26: a Rust worker writes the
   complete `Session` (E2).
2. **Raw body retention.** Bodies grow with the square of session length and
   are ~94% of stored bytes, with no retention policy today (`PLAN.md`). Once
   sessions are rebuilt, keep the rebuilt form and expire raw bodies after N
   days?
3. ~~**Untracked files in the start context.**~~ Moot since 2026-12-11: E1,
   which would have sent them, is deferred indefinitely. The question was a
   list only, or the contents of small text files too.
4. ~~**Task Replay sandboxes.**~~ Decided 2026-10-29: both, behind one
   interface, each provider's own snapshots (E5). Open within it: who pays for
   in-cluster sandboxes when one deployment hosts many organizations.
5. ~~**One turn classifier.**~~ Decided 2026-10-28: `classify-turns.ts` is not
   ported. Task mining labels turns with the router's own classifier, the org's
   published question and model, over the sessions it picks (`router labels`), so a task's slice is the one live routing would put it in. A
   turn answered under another question (a republish) or none (a live timeout)
   is asked again into `classifications` alone, and its `requests` row keeps
   what routing was told; `Store::turn_labels` reads both. No `new_task`
   signal. Tasks split where `task_type` changed until 2026-11-05; since then
   (segmenter 3) the mining model cuts each thread by deliverable and types
   each task by the question's definitions, its other signals the majority of
   its turns'. Drift from the online labels is accepted: each candidate
   records the turn they first reach its type (`type_reached_at`), and none
   is left out for it.
6. **opencode and pi start state.** Use the default branch at session start,
   or write a small plugin or extension for each?
7. **Capture durability.** The 1024-entry capture queue drops records when it
   fills, and the cluster spool sits on temporary pod storage. Neither
   mattered while capture fed routing analysis. Both matter once capture is
   the only copy of a session. Both still hold on 2026-12-11: the queue is
   1024 deep and drops when full, and the spool is an `emptyDir`. Since PR
   #118 the gateway drains the spool before it exits, which covers a clean
   stop only.
8. **A job queue** (first planned for E4). GitHub and Jira webhooks were to be
   the first real events, and Task Replay runs need concurrency limits and
   timeouts. Neither forced it: the webhooks aren't built, and study runs and
   the import's uploads are rows claimed with a lease, the runs capped by the
   sandbox limit. On 2026-11-28 E4 chose polling over webhooks
   ([artifacts.md](artifacts.md)), so E4 forces no queue either. This stays
   open for whatever first brings real events. How the work since E4 is done
   (2026-12-11), all without a queue:
   - **GitHub and Jira are polled** every 10 minutes, each organization
     claimed as a row (`github_polls`, `org_jira.claimed_at`).
   - **The analysis loop and the enrichment pass** claim sessions as rows
     under a lease (`session_analysis`, `session_enrichment`).
   - **The defect sweep** claims organizations as rows (`org_defect_sweeps`)
     and queues the closed bugs it finds in a table, `defect_queue`. A trace
     that fails is tried again an hour later, five times at most, then a day
     after the last when its row is one to retry ([metrics.md](metrics.md)
     §6).
   - **The mining service** claims references and content match as rows under
     a lease too.

   What was found when this was deferred (2026-10-26):
   - **Redis** exists, but only for the gateway's prefix and pin tables. It is
     set up as a throwaway cache (no snapshots, no append-only file, no
     volume) and is optional: with `REDIS_URL` unset, a single gateway keeps
     both tables in process (`deploy/k8s/redis.yaml`). A queue in it would
     share the 256 MB cap under `volatile-ttl`, which evicts the prefix
     table's entries (they have TTLs) to make room for queue keys (which
     don't). So: a second Redis, and Redis made mandatory for analytics.
   - **pg-boss** adds no infrastructure, and enterprise's jobs are written
     against it. It migrates its own schema when it starts, outside both
     ledgers and the init container. In enterprise, web and worker starting
     together on a fresh database deadlocked on that (`40P01`), fixed with an
     advisory lock (`tuneloop-enterprise/packages/store/src/queue.ts`).
     Starting it only in the worker, or `migrate: false` with its schema
     applied from a ledger, avoids it.
