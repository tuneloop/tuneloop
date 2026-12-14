# Task replay: running frozen tasks against models

**Partly removed (2026-11-17, #213).** Datasets, frozen tasks, task replay runs and their pages were removed with the old (task) Benchmarks tab. So were the task grader and the task-type rubrics (`grade_task`, its GRADE.md), and `replay/judging.py` and `replay/routing.py`: §6's `rate` over datasets' pools, and the routing evidence and rules. The per-task harness layer (§5.1, §5.2, §8's `layer.py`, §10's `replay_images`) was replaced on 2026-11-18 by one harness image per organization, mounted into each run's sandbox (AL-284, #217; [sandbox-images.md](sandbox-images.md)). The replay machinery this describes (the cell, relay, environment agent, simulated user, the grader phase, the pairwise judge and ratings) is what studies run on ([studies.md](studies.md)), and stays. A section that describes only removed machinery says so at its head.

Status (2026-12-11): built 2026-11-04/05 (#119), partly removed 2026-11-17
(#213), its harness layer replaced 2026-11-18 (#217). What stays runs every
study's runs and judgments, on Docker, Modal and Kubernetes (#239), in five
harnesses: Antigravity joined on 2026-12-09 (#295).

Status when built (2026-11-04): **step 1 of §12 built** on branch `replay-runs`
(migration 043, starting, cancelling and resuming runs, the Run models dialog
and the Runs section). **Step 2 built** there too, on Claude Code: the
relay, streams in the providers, the environment agent, its hook and the MCP
stub, text history, the simulated user, `router session-doc`, task prep, the
verifier phase, harness layers, the cell and `python -m tuneloop_mining
replay`. **Step 3 built** there too: Claude Code grades each cell in its
sandbox, and the task page's Results and the result page show it. **Step 4
built** there too: judging, ratings and routing evidence, the judge panel
setting, and the dataset page's verdict, Routing, Quality vs. cost,
Leaderboard and heatmap, with the list's headline. A cell ran end to end,
graded, with real Claude Code on Docker against a stub gateway; the judge has
not yet run with real Claude Code, and nothing has run on Modal or against a
real gateway. Gaps left in step 2 are listed
under it in §12. The sidecar was
dropped on 2026-11-04 (§14). Part of
[session-analytics.md](session-analytics.md) E7 (its next step 4). It follows
benchmarks-ui.md (deleted with the old Benchmarks tab), which built its pages with
"No replays yet" where results go.

## 1. Goal

**Removed (#213):** this was task replay's goal. A study's is in
[studies.md](studies.md).

Run a dataset's frozen tasks against a few models, grade and compare the
results, and show them on the old (task) Benchmarks tab:

- **Run models** on a dataset: pick a harness (Claude Code, Codex, opencode
  or pi), models, settings and the support agents' models. Each picked model
  gets a cell for every task it has no result for in that harness.
- **The mining service runs each cell:**
  - the candidate model, in the chosen harness, in a sandbox started from the
    task's snapshot;
  - a simulated user replaying the developer's later messages;
  - the session's outside calls, played back from their recordings;
  - then the grader.
- **Judging and rating:** pairs of results on the same task are judged. A
  Bradley-Terry fit gives each model a rating with an interval, overall and
  per slice, plus routing evidence.
- **The UI**, mimicking enterprise's (§11):
  - the dataset page: routing rules, quality vs cost, the leaderboard, the
    task × model grid and the runs;
  - the Run models dialog;
  - the task page's results;
  - the result page.

The deliverable, as in enterprise, is routing rules. A rule is a slice of work
(task type, complexity, repo) that can move from the model it's on to a
cheaper one. It says what the move saves and how far behind the cheaper model
could be.

**Port enterprise's code as it is,** changing only what this repo needs. That
means `eval/taskreplay/replay/`, the v2 path of `run.py`, `verify.py` and
`tests_check.py`, and the Benchmark tab's client, store and routes. §3 lists
every change, with its reason.

## 2. What enterprise has

Paths are under `~/projects/tuneloop-enterprise`. The live UI is at
https://98-89-220-38.sslip.io/#/replay. A good dataset page to look at is
`?id=d0915d2d-5e8c-4ee5-9ce7-28bc3782ba97` ("coding:plan study", 14 models).

One run, end to end:

1. **Create.** `POST /api/replay/datasets/:id/runs`
   (`apps/server/src/routes/replay.ts:97`) takes models, effort, parallel
   cells, the support models (grader, simulated user, environment) and
   `force`.
   - Each model gets the dataset's tasks it has no ok, queued or running cell
     for, in any dataset's run. With `force` it gets all of them.
   - Models missing the same tasks share a run.
   - One `taskreplay_runs` row is written, plus a queued `taskreplay_results`
     row per task × model. Then a pg-boss job is queued.
2. **Dispatch.** The TS worker spawns `python -m taskreplay.run --run-id`
   (`apps/worker/src/taskreplay.ts:81`). That launches up to `maxParallel`
   cell processes, polls them every 10 s, and collects each one's folder into
   its results row.
3. **The cell** (`eval/taskreplay/replay/cell.py`) runs on Modal, in order:
   - a sandbox from the task's snapshot image, with the environment agent in
     a sidecar container, which kept the recordings and the agent's key out of
     the candidate's own container;
   - up to 8 `claude -p` runs, with the simulated user deciding between them;
   - the verifier phase: the patch, the tests, fail-on-base;
   - the grader: `claude -p`, or Codex, in the same sandbox.
4. **Judge and rate.** After the cells, `pairwise.after_run` runs:
   - It judges pairs of results. The judge is an agent in a sandbox, drawn
     per pair from a panel of two models.
   - It fits ratings (`taskreplay_ratings`) and routing evidence
     (`taskreplay_routing`) for every dataset holding the run's tasks.
   - The run stays `running` until then; the UI shows it as "judging".
5. **Show.** The pages read all of that. The rules are recomputed in the
   browser (`apps/server/src/shared/replay.ts`).

A cell's identity is (task, model). Every page reads the latest graded cell
for a (task, model) across all datasets' runs (commit `29b2efd`), so a task
that sits in two datasets runs once.

**Not in this plan:**

- **The dataset builder:** "+ New dataset" and "Add tasks"
  (`client/replay/builder.ts`, `GET /api/replay/pool`). These build a
  dataset by sampling the pool of frozen tasks (mined from sessions) by type,
  complexity and repo, sized by the interval it buys. Today ours mines a
  dataset's own tasks on demand. Moving to enterprise's model is its own
  plan.
- **`replay/active.py`:** an offline study that nothing imports.
- **Old code:** the v1 Task Replay tab, Harbor, `frozen.py`, `pricing.py`,
  `briefs.py`, `rescore.py`.
- **Bedrock-direct candidates** (`CLAUDE_CODE_USE_BEDROCK`), and Bedrock or
  OpenAI clients for the support agents: every model call goes through the
  gateway here.
- **Native history and per-model `/compact`** (§3).

## 3. What changes, and why

| | Enterprise | Here | Why |
|---|---|---|---|
| Harness | Claude Code only. A v2 task on any other harness is an error cell. | The run's choice: Claude Code, Codex, opencode or pi, each through an adapter (§5.2). A cell is (task, model, harness). | The organization picks the harness its developers use. |
| Jobs | A pg-boss job per run. A Node worker spawns `run.py`, which spawns a process per cell. | A run's cells are rows, inserted when the run is created. The mining service claims them with a lease (§4). | There is no job queue in this repo. Rows inserted up front are the queue, and they are claimed the way every mining stage claims its work. |
| Sandbox | Modal directly (`Sandbox.create`, `_experimental_sidecars`, `outbound_domain_allowlist`). | The provider interface (`mining/src/tuneloop_mining/sandbox/base.py`), extended with a held-open exec stream (§5.1). One container, no sidecar. | An organization's sandboxes run on Modal, Docker or Kubernetes. A stream rides each provider's own exec channel, so it needs no network and no second container. |
| Network | The candidate's container reaches Bedrock and the gateway directly, holding the gateway key. | None. A relay server in the candidate's container, on loopback, carries what it asks of the world to the worker over an exec stream the worker holds open (§5.1). | A gateway may be private, for example behind a client's VPN, where Modal can't reach it. The worker can always reach it: it already calls the gateway for mining. The key stays in the worker. |
| Image | The task's Modal snapshot (`sandbox.image_id`). Claude Code and Codex are baked into every image (`replay/image.py`). | The task snapshot plus a harness layer, made once per task and cached (§5.2). | Our base image has no harness. Adding one changes the base image reference, and that reference is part of every session snapshot's key, so every snapshot would be made again, and again at each harness upgrade. |
| History | Native Claude Code resume from the raw transcript, compacted per model; text as a fallback. | Text history for every task and harness (`history.text_history`). | We have no raw transcripts. `sandbox.history` is a slice of the session document, which is what text history reads. Text also works the same way for all four harnesses. Enterprise measured the same scores at lower cost with text on the two tasks it compared. |
| Environment agent | A FastAPI app in a sidecar container. Claude Code's hook and the MCP stub POST to `env:8080`. | The same rules, one object per cell in the worker. Each harness's interceptor and the MCP stub reach it through the relay's environment port on loopback (§5.3). | Enterprise's sidecar kept the recordings and the agent's key out of the candidate's container, and gave the hook something live to call. The relay already gives both: the agent, its recordings and its model stay in the worker, and the sandbox needs no network or second container. |
| Grader, judge | `claude -p` (or Codex) inside a sandbox, holding a key. | The model in a loop the worker runs; its commands run in the sandbox (§5.7, §6). | No key enters a sandbox, and any gateway model can grade. The verifier was ported the same way (`verify_agent.py`). Prompts, rubrics, schemas and scoring are unchanged. |
| Transcript | Parsed from Claude Code's stream-json (`cell.py`, `compact.ts`); Codex's session file for the grader (`mine/codex.py`). | The candidate's own session, rebuilt from capture by the gateway's session reader (§5.6). | One reader for all four harnesses: the same reader, and the same document, the Sessions tab uses. |
| Model calls, key | Bedrock and OpenAI clients; the candidate on `TUNELOOP_API_KEY` through the gateway. | Everything through the gateway on the organization's Mining key, added by the worker (§7). | The key never enters a sandbox, so a key of its own buys nothing. Mining-key sessions are already kept out of dataset picks. |
| Cost | Priced in Python from `models.json` (`llm.claude_code_cost`, `cell.settle_usage`). | Summed from `requests.cost_usd` by a header the worker adds to each call (§7). | The gateway prices every call already. A dataset's mining spend is summed the same way. |
| Tables | `taskreplay_*`, single-tenant; `tr_env_cache`, `tr_start_baselines`, `tr_compactions`, `tr_artifacts`. | `replay_*`, each with `org_id`, in the gateway ledger (§10). | Tenancy. The mining service writes them, as it writes the other `tr_*` tables. |
| Cell outputs | A folder on disk, then copied into `tr_artifacts`. | The blob store; references on the cell row. | |
| Task fields | Read from the `taskreplay_tasks` mirror and from enterprise's `turns` table. | Read from `tr_tasks` and the session document. | There is no mirror here (§9). |
| Models offered | Hard-coded (`RUN_MODELS`, `config.GATEWAY_MODELS`). | The organization's published models that hold a credential, as the mining model picker lists them (`miningModels`). | |
| Judge panel | An environment variable (`TR_JUDGE_PANEL`). | An organization setting beside the mining model. | Verdicts are reused across runs and datasets, so the panel belongs to the organization, not to a run. |

Since AL-284 (2026-11-18) the Image row's harness layer is one harness image
per organization, mounted read-only into the session snapshot's sandbox, for
the same reason: a harness in the base image would remake every session
snapshot ([sandbox-images.md](sandbox-images.md)). The Task fields row was
task replay's; a study run reads its session's prep (§9).

## 4. A run

**Removed (#213):** task replay runs and cells, their creation, statuses,
cancel and resume. The `replay` loop stays: it claims a study's runs and
comparisons the same way, with a lease and under `max_sandboxes`
(`replay/loop.py`, [studies.md](studies.md)).

### Creating one

The Run models dialog posts the harness, the models, effort, parallel cells,
the support models and `force`. The control plane then does all of this in
one transaction (a port of `store.missing` and `createRun`):

- **Missing tasks.** For each model, in that harness: the dataset's frozen
  tasks with no ok, queued or running cell for that model and harness in any
  run. With `force`, all of them.
- **Grouping.** Models with the same missing tasks share a run. A run of more
  than 1,000 cells is refused.
- **The rows.** The run (`queued`), and one `queued` cell per task × model.

Running needs the sandbox setup, the mining model with its Mining key, and at
least one frozen task in the dataset. A dataset that is still mining can be
run; tasks that freeze later show up as "N to run" for every model.

A cell's identity is (task, model, harness): the leaderboard has a row per
model and harness. Effort and the support models are not part of the
identity, as in enterprise.

### Running

`python -m tuneloop_mining replay` is a loop of its own, beside `snapshot`,
with its own threads, so a cell that holds a thread for an hour doesn't stall
mining. It ships in the same image, in a Deployment of its own. Each pass:

1. **Claims a cell:** a queued cell, or a running one whose lease lapsed, of
   a run that isn't cancelled. It takes it with `for update skip locked`, as
   long as:
   - the organization's running sandboxes stay under `max_sandboxes` (counted
     over snapshots, verifications, harness layers, cells and judgings);
   - the run's running cells stay under its parallel setting.

   The lease is 3 hours, the sandbox's life, renewed after every agent run and grader turn:
   the test stages (the baseline, the verifier phase) run without a renewal.
2. **Runs it** (§5) and writes the result.
3. **Claims a comparison** to judge (§6).
4. **Closes runs:**
   - a run whose cells are all final queues its comparisons and becomes
     `judging`;
   - a judging run with no comparisons left gets its datasets rated and
     becomes `done`.

**Statuses:**

- **Run:** queued → running → judging → done. It can also end `cancelled`,
  or `failed` when it can't start (no sandbox setup, no Mining key, a model
  the gateway doesn't serve).
- **Cell:** queued → running → ok, error or cancelled.
  - An `ok` cell with no grade is *ungraded*. It opens in the UI but is left
    out of counts and means, and Resume runs it again.
  - A cell's error is its result. It is retried only when its lease lapsed,
    up to 2 attempts, as enterprise does.

**Cancel** (from the Runs table):

- The run becomes `cancelled`, and its queued cells too.
- A running cell finishes its current agent run, sees the cancel at its next
  lease renewal, and stops.

**Resume** applies to a run that isn't live and has cells that aren't ok:
those cells go back to queued, and the run goes back to `queued`. This is
enterprise's `resumeRun`.

## 5. The cell

Since #213 the cell takes its task, limits, lease renewal and grader phase
from its caller: a study run (`study/run.py`) passes its session's prep as the
task (`ReplayTask`). Since AL-284 its image is the session snapshot with the
harness image mounted, not a task's harness layer
([sandbox-images.md](sandbox-images.md)).

A port of `cell.run` (`replay/cell.py:353-538`), run in the worker:

| Step | Enterprise | Here |
|---|---|---|
| Load | `task.load`: `tr_tasks.sandbox` and `host` | The same, plus the task snapshot's state, for the task's own checkout (§9). |
| Per-task prep | Baseline in `tr_start_baselines`; `test_cmd` frozen into the task | `replay_task_prep`, made by the first cell of a task: the test commands (one per project, frozen into the task by the verifier, §5.5), their baselines, the simulator's renderings, the stand-ins and the MCP tools (§9). |
| Image | The task's snapshot, with the harness in it | The task's harness layer (§5.2) |
| Sandbox | `Sandbox.create(image_id, allowlist = Bedrock + gateway)`, plus the `env` sidecar | `provider.start(layer)` with no network; the relay server held open in it on a stream |
| Files | `hook.py` and `mcp_stub.py` written over the image's; `mcp.json` and `placeholders.json` from the image; `settings.json` | All written by the cell: the harness's interceptor and config, the MCP stub, stand-ins, and the outside programs' stand-ins (`cli_stub.py`, `/tr/bin/<name>`) |
| History | Native JSONL, compacted if long; text as a fallback | Text, placed above the first message, cut to the model's budget |
| Agent runs | Up to 8 × `claude -p`, 30 minutes each, under `timeout -k 10` | Up to 8 runs of the harness, 30 minutes each, under `timeout -k 10`, continuing one session |
| Simulated user | Between runs, on the host | The same, through the gateway |
| Verifier phase | `gen.VERIFIER_SH` | The same script |
| Transcript | Claude Code's stream-json | The candidate's session, rebuilt from capture |
| Grader | `claude -p` in the sandbox | A worker loop |
| Outputs | `result.json` and the folder | Blobs and the cell row |

### 5.1 Sandbox and relay

```
worker (mining service)                                  sandbox: the task's harness layer, no network
                                                         ┌──────────────────────────────────────────────┐
  gateway ◄── model calls ──┐                            │ relay_server                                 │
  (its own URL; Mining key, │                            │   127.0.0.1:8081 ◄── harness (model calls)   │
   cell tag added here)     ├◄── frames, one exec ───────┤   127.0.0.1:8080 ◄── hook, MCP stub          │
  environment agent ◄───────┘    stream, held open       │                     (/decide, /read, /call)  │
  (recordings, cache, model)                             │ no key, no recordings                        │
                                                         └──────────────────────────────────────────────┘
```

- **The sandbox has no network.** It is one container, started with none
  (`network_mode=none` on Docker, `block_network` on Modal). What it asks of
  the world goes to the relay server on loopback instead:
  - the harness's model base URL is `http://127.0.0.1:8081`;
  - the hook and the MCP stub call `http://127.0.0.1:8080` (`TR_ENV_URL`).
- **The relay.** When the cell starts, the worker puts `relay_server` into the
  sandbox (two stdlib files under `/tr/relay`, nothing else of the worker's),
  starts it through the provider's exec, and holds it open for the life of the
  cell. It says `ready` once both ports listen.
  - On Modal that is `Sandbox.exec(..., text=False)`, whose stdin the worker
    writes (`write`, `drain`) and whose stdout it reads as a stream. On Docker
    it is an attached exec on a socket of its own; on Kubernetes it is the
    exec websocket the provider already uses, in binary mode with stdin,
    which one thread of its own reads and writes (`KubernetesStream`: the
    client is built for one thread, and a TLS connection isn't safe to read
    and write from two).
  - The connection is the worker's own, outward, to the provider's API.
    Nothing connects into the network the gateway is in, and the sandbox needs
    no network for it.
- **Frames.** Each request becomes a frame on stdout: an id, its `source`
  (the port it came in on), the method, the path, the headers and the whole
  body. The worker answers on stdin:
  - `head` (status and headers), then `data` chunks as they arrive, so SSE
    stays streaming, then `end` or `error`;
  - `cancel` goes the other way, when the caller hangs up;
  - heartbeats keep a quiet stream from being cut, the Kubernetes exec
    websocket's known risk.

  Frames are multiplexed by id, since subagents and parallel calls overlap.
- **The worker routes by source.**
  - A harness call goes to the gateway at `TUNELOOP_GATEWAY_URL`, its own
    in-cluster URL. The worker drops the sandbox's credentials and any
    `x-tuneloop-*` header the sandbox sent, and adds the Mining key, the
    synthetic mark and the cell's tag, `agent-<n>` for the agent run in
    progress (§7). Session headers pass through untouched, so the gateway
    sees the candidate's session as it sees any session. Gateway errors pass
    back as they are, so a harness retries a 429 as it would against the
    gateway itself.
  - An environment call goes to the cell's environment agent (§5.3). A model
    call on the environment's port is refused, so the candidate's spend is
    always tagged as its own.
- **Calls to another model.** The Mining key can call any of the
  organization's models. Calls a harness makes to a model other than the
  candidate are recorded and shown on the result (enterprise's
  `other_models`), not refused, since a harness's housekeeping calls could
  break.
- **Cost of the hop:** one more hop per call, sandbox → provider API →
  worker → gateway. Each request carries its whole history (often hundreds
  of KB, about 1 MB late in a long session), so a cell moves hundreds of MB
  through one exec. Measure both on the first real run.
- **Why through the worker.** A gateway may be private, for example behind a
  client's VPN. A Modal sandbox can't reach it, and a domain allowlist
  doesn't help. The worker always can: it already calls the gateway for
  mining, and it reaches Modal's API from the same network. The key never
  leaves the worker.
- **What the candidate can do to it.** It sees the relay server's process and
  could kill it. That only breaks its own run: the cell ends in an error, not a
  score. It can call the environment port itself, as enterprise's candidates
  could call the sidecar; that only ever answers with what a real command
  would have printed.
- **If the stream drops,** the candidate loses its model. The cell fails and
  is claimed again once its lease lapses.

**The provider interface grows** by one call: `stream(argv) -> Stream`, a
long-lived exec with stdin and stdout, on the sandbox's own container.

### 5.2 Harnesses

Each harness has an adapter: how it runs headless, how it reaches the relay,
how its tool calls are intercepted, and how the recorded MCP tools are
offered.

The versions below are those of 2026-11-04; `replay/harness.py` pins today's.
Antigravity (`agy`) is a fifth adapter since #295 (`harness.Antigravity`),
not in the table. It reads its models from the relay's Gemini model listing,
which names the candidate alone: agy keeps only the first 32 models a gateway
lists, and with `AGY_LLM_GATEWAY_MODELS` instead it holds `tuneloop-auto` and
GPT to 4,096 output tokens with no thinking (AL-343). A config that names no
effort leaves agy at its own, as with every harness: through a gateway, a
1,024-token thinking budget, which the gateway reads as `low`.

| | Claude Code 2.1.318 | Codex 0.166.0 | opencode 1.19.5 | pi 1.5.0 |
|---|---|---|---|---|
| Headless | `claude -p --output-format stream-json`, `--resume` between runs | `codex exec --json`, `exec resume <thread>` between runs | `opencode run --auto --format json`, `--session` between runs | `pi --mode json --session-id`, the cell's id from the first run |
| Wire to the gateway | Messages | Responses | Messages (`@ai-sdk/anthropic`, bundled) | Messages (`anthropic-messages`) |
| Pointed at the relay by | `ANTHROPIC_BASE_URL`; a placeholder `ANTHROPIC_API_KEY` | `model_providers` in `$CODEX_HOME/config.toml`; a placeholder bearer | the only enabled provider, in `OPENCODE_CONFIG_CONTENT` | a provider in the agent dir's `models.json` |
| Window from | `<id>[1m]` | its catalog: one entry, a copy of Codex's own `gpt-5.5` with the candidate's id and window (`codex_catalog.py`, in the sandbox, from the installed Codex) | the model's `limit.context` | the model's `contextWindow` |
| Every model it picks is the candidate | `ANTHROPIC_MODEL`, the subagent model with `_FORCE`, the small fast model, each default tier | `-m`, the review model, the subagent model; the catalog holds no other | `model`, `small_model`, every agent (titles, subagents, compaction) | its default model; pi has no subagents |
| Shell and file interception | `PreToolUse` hook (Bash, Read) with `updatedInput` | the same hook on `Bash`. Codex reads through the shell; its edits are `apply_patch`, a tool of its own the hook leaves alone | a plugin's `tool.execute.before`, for bash and read | an extension's `tool_call`, for bash and read |
| Recorded MCP tools | MCP stub | MCP stub (`mcp_servers`, behind Codex's tool search) | MCP stub (`mcp`) | MCP stub (pi's built-in MCP, each tool by name) |
| Turned off | AskUserQuestion, the native web tools, plan mode | its question tool, hosted web search, plugins and analytics (they reach for chatgpt.com and github.com), retrying a dead relay forever | `webfetch`; the title call (`--title`) | nothing built in |
| A run failed when | the result event says so | its turn failed, or never completed | an `error` event came, or no step finished with `stop` | the last reply stopped on an error, or pi never settled |

- **Interceptors share one client.** Each harness hands its shell and read
  calls to the same `hook.py`, in Claude Code's event shape, and applies its
  answer: the opencode plugin and the pi extension are small TypeScript files
  that run it; Codex's hooks speak Claude Code's protocol already. The
  decisions, the refusal wording and the stand-ins are the environment
  agent's, so they are the same for every harness.
- **The outside programs have stand-ins** (`cli_stub.py`, AL-236). An
  interceptor sees only the command a shell tool is given, so a program a
  candidate's script starts ran its own `kubectl` unseen, and a candidate
  that checked first (`which kubectl psql`) found nothing. Each outside
  program the session's calls ran (`captured_calls[].programs`) is
  `/tr/bin/<name>`, first on every agent run's PATH (`harness._timed`), and
  asks the environment agent's `/decide` as the hook does. It prints what
  comes back, or, when the call stays local, runs the sandbox's own program of
  that name (so curl is shadowed safely), or else is "command not found".
- **What each harness got wrong, that its adapter puts right** (each found by
  running it against a stub gateway):
  - opencode stores a rewritten call as the model's own, so the model would
    read back the heredoc it never wrote. The plugin keeps the model's own
    args by call id and puts them back in every history sent.
  - opencode makes effort variants only for ids it knows; for any other id
    `--variant` is dropped without a word. The candidate declares every rung
    (`reasoning_options`), and the gateway rounds one it lacks.
  - opencode's local MCP calls time out after 5 seconds by default (600 here);
    Codex's MCP servers get none of its environment (`TR_ENV_URL` is set).
  - pi waits at most 10 seconds for its MCP servers, not configurable, then
    sends the first request without their tools. The extension holds the
    first request until every server has its tools (two minutes at most).
  - Codex skips untrusted hooks silently. `--dangerously-bypass-hook-trust`
    trusts them, and the task repo's `.codex/` with them, whose
    `config.toml` may then set the model; so the model, the subagent and
    review models, the catalog, web search and effort are set again on the
    command line, which beats every config. Codex gives subagents its
    catalog's default effort, so they get the candidate's.
  - Codex runs commands in a login shell, and Debian's `/etc/profile` resets
    PATH there (the default image is bookworm): `allow_login_shell = false`
    keeps the cell's environment.
  - opencode needs `rg` for glob and grep, and downloads it otherwise; the
    layer installs it (`@vscode/ripgrep`).
- **The task repo's own config** reaches each harness as it would a
  developer's: Claude Code reads its settings and CLAUDE.md, opencode merges
  its `opencode.json` under the adapter's and reads AGENTS.md or CLAUDE.md
  (`OPENCODE_DISABLE_PROJECT_CONFIG` would drop the instructions too, so it
  is not set), Codex reads AGENTS.md and `.codex/`, pi reads AGENTS.md. The
  model is the candidate's whatever it says.
- **The harness layer** (replaced by the harness image, AL-284, 2026-11-18:
  [sandbox-images.md](sandbox-images.md)). Each task got a layer, made once
  per harness bundle version:
  - start a sandbox from the task snapshot, with network for this step only;
  - install all four harnesses at their pinned versions, each its own npm
    install, and check each runs;
  - snapshot it.

  The reference is kept in `replay_images`, a job row claimed like the
  others, and every model, harness and run on that task reuses it. Raising a
  harness version means a new bundle version, so a new layer per task; no
  session or task snapshot is made again. This is enterprise's per-task image
  cache, made with the providers' own snapshots.
- **The model's window.** Before it starts a sandbox, the cell reads the
  gateway's `GET /v1/models` on the Mining key: the list a developer's harness
  reads.
  - A model not on the list is an error: the gateway doesn't serve it to the
    organization.
  - The gateway lists a model whose catalog entry is `context_1m` as
    `<id>[1m]`. That id is the only way Claude Code learns of a window over
    200,000 tokens behind a gateway, so Claude Code is given it, as a developer
    picking the model from `/model` would be. Claude Code strips the suffix
    before a request leaves; checked with 2.1.318 in the Docker test.
  - The window is the one the model declares (`max_input_tokens`, which the
    listing carries when the catalog declares it); else a million tokens for
    an id listed as `[1m]`; else 200,000, which is what Claude Code assumes for
    an id it doesn't know.
- **History** is text for every harness, placed above the first message
  (`history.text_history`), cut to 80% of the model's window.
- **Time stamp.** Each message starts with the session's own time at that
  point (`stamped`). Enterprise took that time from its `turns` table; here
  it comes from the timestamp of the session document's event for that
  request.
- **Effort** goes to each harness its own way: `--effort` for Claude Code,
  `model_reasoning_effort` for Codex (and its subagents), `--variant` for
  opencode, and `--thinking` for pi.

### 5.3 The environment agent

`env_agent.py` is ported with its rules, prompts and cache as they are. It runs
in the worker, one `Environment` per cell, and the relay hands it each request
from the hook and the MCP stub (`Environment.dispatch`):

- rules first (`reach.py`, already ported);
- a call the recordings hold word for word gets the recorded output;
- related calls, and refusals in the fixed wording;
- the model is asked only where a recording could answer;
- decisions are cached per task (`replay_env_cache`), so every model and
  harness gets the same answer.

The cell gives it the task's recordings (`task.recordings`) and the decisions
cached for the task. When the cell ends, it saves the new decisions and keeps
the log as a blob. Nothing of it enters the sandbox.

Five things change:

- **Files outside the checkouts are read like any other outside system**
  (`replay/file_reads.py`). Enterprise recorded a file outside the checkouts
  only when the shell read it. A Read of one was never recorded, so a
  developer's memory or notes read with Read came back "File does not exist".
  Draft now captures a file tool's read of such a file as an `outside-files`
  read (`draft.file_access`), and its writes, a patch's files and heredoc
  writes as writes. Each file is a system of its own for the playback window,
  so a read after the task's own write is withheld.

  A plain read (Read, `cat`, `head`, `sed -n`) of such a file that the sandbox
  lacks, or holds as a stand-in, is decided without the model. The rule uses
  the lines the recordings show of the file, by number: a Read's own
  numbering, or what a plain shell read printed when its harness can't have
  cut it.
  - Every line asked for is known (or every one up to a known end): it gets
    those lines.
  - Some are known: it gets the recorded read that shows most of them, as a
    related answer, so the candidate learns which range exists.
  - None are known: it is refused.
  - A file nothing recorded reads, in a folder where others were read: it is
    refused rather than "no such file".

  A file's end is known only from a read that came back short. Any other
  command over such a file goes to the model, which is told the lines known.
  Claude Code's and opencode's Read results number their lines. pi's is the
  file's own text from its offset, followed by a note only when it stopped
  early (pi 1.5.0's `read.js`; a prod read came back byte for byte the file).
  A Read in any other format is recorded but places no lines, so the model
  decides it as before.

  A file in a checkout that git lacks (a gitignored handoff), which a study's
  session read before writing it, is read the same way (AL-235,
  [studies.md](studies.md), "Files a checkout ignores"): its reads are
  captured, and a run starts with it written when they show it whole, or as
  a stand-in when they don't.
- It runs in the worker rather than in a sidecar, so several cells' agents
  share one process; each keeps its own state.
- Its model is asked through the gateway (`llm.Model`, tagged as the cell's
  `environment` part) rather than a Bedrock or OpenAI client. It rides out a
  busy model as every mining call does (§5.4). When the model still gives no
  decision, the call is refused that once and nothing is cached, so the same
  call later, or another candidate's, asks again (AL-247). A refusal cached
  for want of an answer stood for the task's every cell.
- A recorded call that ran a script the session wrote itself (with Write,
  Edit or a heredoc) carries that script's source as it stood when the call
  ran. Freeze saves the sources, as enterprise's did (`outside.script_sources`;
  `scripts` on each recorded call, redacted blobs). The agent reads the hosts
  and paths in a script as what its call reached, and compares a candidate's
  script with the recorded one before answering from the recording. The
  sandbox can't stand in for this: it holds the checkout at the task's start,
  and these scripts were mostly written later or outside it. A script the
  candidate's own command runs, the hook sends with the request, as in
  enterprise.

### 5.4 The simulated user

`simulator.py` is ported as it is, asked from the worker through our
`llm.structured`, with the run's simulator model.

It reads renderings of the original session (`render_original`). Enterprise
froze those in `host.simulator`. Here they are rendered from `host.session` at
prep and cached per task.

**Its own decisions** (AL-261). Each decision is shown to every later one,
with why it was made, as a `YOUR DECISION` block (`Shown.decided`). One on a
user's message goes right after that message's part of the original, and an
answer goes right before the agent run it started. Blocks are still only
appended, so the cache is read as before. Without them, a skipped message
read like one the user had sent. In take 3, the simulated user skipped the
user's approval of a fix the candidate never raised, then rewrote a later
"fix all 7" into that fix. The prompt also says a rewrite may refer only to
what the candidate did. A message that refers to something the re-run lacks
(the original agent's own findings, a PR it never had, a skipped message) is
skipped.

**The final decision** (AL-264). Once none of the user's messages remain,
the decision reads both sessions like any other. Before, a cheap look at the
candidate's last reply decided whether to ask it at all. A candidate that
agreed a plan and stopped without asking read as finished, and the run ended
on an empty patch, scored 0, where the original agent had gone on to make
the change. The final decision may also:

- nudge the candidate with a fixed message (`NUDGE`, "Go ahead and implement
  it."), once per run. The cell opens a nudge only when the session's
  reference has changes and the candidate has none (`changes.py changed`
  counts the places `pick` would keep). With a nudge open, an end is a
  nudge.
- send or rewrite a message it skipped (held), once each, when what the
  message refers to now exists in the re-run. Only the final decision sees
  the held messages, so none goes out of order mid-session.

The tool is the same for every decision, so each one still reads the one
before it from the cache, and what a decision may choose is in its ask. A
choice it doesn't offer is asked once more. Made again, it ends the run,
graded, as a declined decision does.

**A busy model** (AL-247). On Bedrock a busy spell lasts minutes. In the
DeepSeek study, two quick retries, and none for an error inside a 200's
stream, ended four runs in errors and left one ungraded.

- Every `llm.Model` call asks a busy or unreachable gateway again, up to
  seven times, waiting 2 s, then twice as long each time up to a minute, a
  random share of each wait. That is three minutes at most. A retried
  status (429, 503, 529, …) counts as busy, and so does an `overloaded_error`
  or `api_error` inside the stream. Past the retries, the call raises
  `llm.Unavailable`.
- The simulated user's model, unavailable past those retries, doesn't end
  the run. The run keeps its sandbox, renews its lease every minute and asks
  again, for up to 30 minutes (`cell.SIM_WAIT_S`). A cancel seen at a
  renewal stops it. After 30 minutes the run ends in an error, as before. A
  reply without its tool call still ends the run at once, in an error.
- A declined decision isn't waited on either: it is asked once more at once,
  since other runs were answered the same decision (AL-249). Declined again,
  a decision that was sending the message sends it as it is, and any other
  ends the run, graded on what the candidate did, as a blocked one is.
- The run isn't handed back to the queue instead. A run's calls are tagged
  `<id>/<part>`, with no attempt in the tag, so a second attempt would read
  the first's session as its own: its re-run, its grade, its spend. A rerun
  after a lapsed lease has that problem today.

### 5.5 The verifier phase

A study's run runs no tests (AL-277, #210): its verifier phase gets no test
command and only takes the run's patches (`SESSION_LIMITS`, `replay/cell.py`).

`gen.VERIFIER_SH` becomes a script the cell writes. It:

- takes the candidate's own patch (`changes.py`, below);
- runs the repo's tests, one command per project, each in its own folder of
  the checkout, stopped at 10 minutes (`/logs/verifier/tests/<n>/`);
- runs fail-on-base: each new test file is re-run, against the base source
  (the base the candidate's patch is from), by the command whose folder
  holds it. Test files are told by path, by each runner's default discovery
  (`files_check.TEST_PATH`, which the script is given). Rust tests inside a
  source file (`mod tests`) count as tests for scoring, but reverting the
  file would take them too, so fail-on-base reports them as not applied;
- puts the candidate's tree back afterwards.

Enterprise kept the largest diff from `start` in any worktree or branch. That
credits the candidate with whatever else the sandbox holds: a worktree made
from `origin/main` read as every difference between `origin/main` and the
session's branch, and a candidate that changed nothing got a branch an
earlier step left. So before the first agent run the cell records each
worktree of the task's repo (its tree, as git would commit it) and each
branch's tip. Afterwards only what is new or moved counts, each from where it
stood:

- a worktree that was there: from its tree then;
- a new worktree: from the commit it was made at (its HEAD's oldest reflog
  entry, as mining's driver diffs one);
- a moved branch: from its old tip;
- a new branch: from the commit it was made at.

Of those the verifier keeps the one with the most files changed. On a tie a
worktree beats a branch, and a deeper worktree beats a shallower one, as the
driver picks the reference's checkout. A worktree's tree leaves out the
worktrees inside it (`.claude/worktrees/…`), which `git add -A` would take as
embedded repositories.

`tests_check.evaluate_p2p`, `evaluate_fail_on_base` and `files_check` come
with it. Each command is gated on its own baseline: a regression in any
project fails pass-to-pass, and fail-on-base scores the share of projects
whose new tests test the change.

The test commands are frozen into the task (`sandbox.tests`:
`[{workdir, command, why}]`). The mining verifier names one per project
holding a file the reference changes, the way the repo itself runs that
project's tests (CI, package scripts, Makefile, README), writing JUnit to
`$TR_JUNIT` where the runner can. After a pass verdict, the worker runs each
once at the task's start, in a copy of the checkout, and drops one that takes
longer than 10 minutes or leaves nothing a gate can read: no exit 0 and no
test passing in a JUnit report (a suite that needs a database the sandbox
lacks, say). The dropped ones and why are kept in the verification. A task
frozen before this has no list: prep guesses one command from the files at
its checkout's root, the test half of enterprise's `toolchain.detect` (our
`toolchain.py` ported only its install half). An empty list is none that run,
and nothing is guessed. Per-test results for Rust (`cargo test` reports only
its exit) are not read yet.

### 5.6 The transcript

The candidate's model calls are captured like any other traffic, on the
Mining key, tagged with the cell. When the agent runs are done:

- The worker has the gateway rebuild the candidate's session on demand, with
  the same reader and the same document the Sessions tab uses: a new
  `router session-doc --org <org> --session <id>`, which the service runs as
  it runs `router labels`. It writes the document out gzipped and stores
  nothing, so it takes no claim from the workers that rebuild sessions for
  good.
- The session is the one the harness reported, as its own output names it
  (`harness.py`'s `parse`); the gateway keeps it by the same id. It is never
  looked up in capture by the cell's header, which no index holds (AL-263).
- Capture writes behind the calls, so the worker rebuilds until the document
  holds every agent run, the last one ending in the reply the harness
  printed (`simulator.holds_runs`), a few tries a few seconds apart
  (`cell.TRANSCRIPT_TRIES`). If it never does, the cell is graded on what
  capture held, and its detail says so (`capture_behind`). The simulated
  user's view of the re-run is rebuilt the same way after each agent run
  (`cell.RERUN_TRIES`), and falls back to the replies the harness printed.
- From that document come the conversation the grader reads
  (`conversation.txt`), the tool trace with the environment's answers
  (`environment.txt`), and the result page's Replay timeline.

That gives one reader for all four harnesses, where enterprise parsed Claude
Code's stream-json and Codex's session file. The harness's own stdout is
still kept as a blob, for debugging.

### 5.7 The grader

**Partly removed (#213):** the task grader, its GRADE.md and the task-type
rubrics. The grader phase stays: one Claude Code run in the cell's sandbox,
given a study's session grader's inputs and rubric (`study/grade.py`,
[session-grading.md](session-grading.md)), and scored by its grader alone,
with no gates (AL-277).

Enterprise's grader, ported as it ran: one Claude Code run (`claude -p`) in
the cell's own sandbox after the verifier phase, on the run's grader model,
reading `/grader/GRADE.md` and returning the grade through `--json-schema`
(decided 2026-11-04). By then the candidate's processes are gone
(`timeout -k`), and the grader has its own config dir, so the candidate's
hook doesn't apply and its commands run for real.

Ported unchanged:

- `grader.py`'s inputs in `/grader`: GRADE.md, history.txt,
  conversation.txt, outside.json, written.txt, `reference/`, the verifier
  phase's results, baseline.json and environment.txt;
- `rubrics.py`: the rubrics, the schema, `grade_md` and `compose`;
- the host's arithmetic, the v2 path of `verify.evaluate` (`score.py`):
  `GRADER_SPECS`, `spec_for`, gates at weight 0, and ungraded cells; with
  `tests_check`'s pass-to-pass and fail-on-base, and `files_check`.

What changes:

- conversation.txt, environment.txt and written.txt are read from the
  candidate's session as the gateway rebuilt it (§5.6), not from Claude
  Code's stream output, so they read the same for every harness. A
  subagent's calls are listed under the call that spawned it. With no
  session rebuilt, the conversation is each run's reply and the trace says
  so.
- Its model calls go through the relay, tagged as the cell's `grader` part;
  its cost is the gateway's (`db.spend`), not Claude Code's estimate.
- It is always Claude Code: the gateway serves any model there, so
  enterprise's Codex grader for an OpenAI model isn't ported.
- `--max-budget-usd 5` stays, though Claude Code prices only the ids it
  knows; a 40-minute timeout bounds the rest. The cell renews its lease just
  before grading, so the grader fits inside it.
- A grader that failed on its model isn't left ungraded at once (AL-247).
  Claude Code gets its most retries (`CLAUDE_CODE_MAX_RETRIES=15`, the
  judge's too). A run that still ends on "API Error" with a retried status,
  or with none, is asked once more after two minutes, from the start, with
  the files written outside the checkouts put back. Two runs fit the lease.
  A grader that failed on its answer (its budget, no structured output) is
  not asked again.
- environment.txt's note on the history says when it was cut to fit the
  window, where enterprise's said it was compacted.
- A cell checks before starting that the gateway serves the simulated
  user's, the environment agent's and the grader's models, as it does the
  candidate's.

Checked with real Claude Code 2.1.318 on Docker: `--json-schema` sends a
`StructuredOutput` tool and ends the run once the model calls it; every
grader call carried the `grader` part and the grader's model.

Regrading (`cell --regrade`) comes later: put the patch and the files written
outside the checkouts on a fresh sandbox, then run the grader alone.

### 5.8 What a cell keeps

The row was `replay_cells`, removed from use with task runs (#213). A study
run keeps its detail and blob references on its `study_runs` row
(migration 049).

**On the row:** status, score, verdict, stopped reason, seconds, costs (§7),
`checks`, and `detail`. `detail` has enterprise's shape: the grade, the
simulator's decisions, the environment log (clipped), each agent run, and the
settings.

**In the blob store,** referenced from the row: the rebuilt transcript, the
patch and diffstat, the environment log, the grader's conversation, each agent
run's stdout, and the history text. The UI reads them through a route that
serves only the cell's own blobs, as the task page's blob route does.

## 6. Judging, ratings and routing

**Partly removed (#213):** queuing by a run's dataset, `judging.py` (`rate`
over datasets' pools), `routing.py` and the rules. A study queues, judges and
rates its own pairs with `pairwise.py`: one pool, `study:<id>`, overall only
(`study/judging.py`; [session-grading.md](session-grading.md), "The pairwise
judge").

A port of `pairwise.py` and `routing.py`.

**Queuing.** When a run's cells are all final, its comparisons are queued:

- on the tasks of the dataset the run was started from;
- between the latest graded cells from any run (`run_pairs`), where a side is
  a model and harness;
- skipping pairs already judged under this judge version, and pairs outside
  the sampling share (`in_share`);
- with one judge per pair, drawn from the organization's panel by a hash of
  the task and the two sides (`judge_of`).

**Judging.** A comparison is a row, claimed the way a cell is.

- The judge is the panel model, in a worker loop.
- Both sides' work is put into a sandbox started from the task snapshot,
  with no network: the patches and the files written outside the checkouts,
  from blobs.
- JUDGE.md, the schema and `SCORE` are unchanged.
- The judge's allowance is $8 per 500,000 characters of its supplied evidence
  files, rounded up, with an $8 minimum and a $32 ceiling, under Claude Code's
  own pricing. Its 50-minute timeout still applies; a budget stop without a
  judgment remains an error.
- The comparison's three-hour lease is renewed after preparing the harness
  layer and after starting the judge sandbox. It covers the sandbox's entire
  two-hour lifetime, including pair preparation. A worker that has lost its
  claim stops before judging.

**Rating.** Once the run has no comparisons left, `rate` and
`routing.refresh` run for each dataset holding the run's tasks and for the
organization's `all` pool.

- `rate`: Bradley-Terry over three metrics (pairwise, per-cell, combined),
  with 1,000 bootstrap resamples, overall, per task type and per complexity.
- `routing.refresh`: slices of at least 10 tasks over type, complexity and
  repo.
- The Elo anchor stays as it is: the first model whose id contains "sonnet"
  is rated 1000, else the first model.

**Rules** are computed from the evidence in the browser (`shared/replay.ts`),
and on the server for the datasets list's headline:

- margin 35 Elo, at least 20% saved;
- the bound read at 95%, 99% or 99.5%, by how many dimensions the slice
  fixes;
- only the broadest slice is kept;
- close calls carry how many more tasks would settle them.

## 7. Cost

Since #213 the cells and comparisons are a study's runs and comparisons, and
there is no dataset spend. A study's judge is tagged like any part, through
the relay: `x-tuneloop-replay-cell: <comparison>/judge` (`study/judging.py`).

Every model call a run makes goes to the gateway from the worker, on the
organization's Mining key, with a header naming what it is for:

- `x-tuneloop-replay-cell: <cell id>/<part>`, where part is `agent-<n>`,
  `simulator`, `environment` or `grader`;
- `x-tuneloop-replay-comparison: <id>` for the judge.

The relay adds these to the candidate's calls, never trusting anything the
sandbox sends: a model call only ever comes in on the harness's port, and is
always tagged as the candidate's. `llm.py` adds them to the worker's own
calls: the simulated user's, the environment agent's (which runs in the
worker), the grader's and the judge's. They carry no `x-tuneloop-dataset`, so
a dataset's mining spend stays mining's alone.

Capture keeps request headers (credentials redacted), so the costs are sums
over `requests` on the Mining key, by header:

- **Agent cost:** the sum of `requests.cost_usd` over the cell's `agent-*`
  parts. This is the $/task the pages show: what a user of the model would
  pay. The same rows also say which models each agent run's calls went to
  (enterprise's `other_models`).
- **Grading cost** and **replay-agent cost** (simulator plus environment),
  the same way.
- **Run spend:** its cells plus its comparisons.
- **Dataset spend:** mining plus its runs.

Costs are read as capture holds them, without waiting for it: the support
spend after each agent run (for its ceiling), a cell's costs when it
finishes, a comparison's when it does. The capture writer is asynchronous,
so each can miss its last calls. Once a run is done (or rated cancelled),
after judging, its cells and comparisons are costed again from capture in
one read (`db.reprice`), before its pools are rated; a study's own runs and
comparisons the same way when it is done. Capture drops records when its
queue fills (session-analytics open decision 7), so a cost can still come out
low. Sandbox compute isn't counted, as in enterprise.

**Replay traffic isn't a developer's sessions.** Every call a run makes
also carries `x-tuneloop-synthetic: replay` (docs/internal/synthetic-traffic.md,
#115): the relay adds it to the candidate's and the environment agent's
calls, and `llm.py` to the worker's own. Session picks read that mark, not
the key: a study picks from `tr_mineable_sessions`, which leaves synthetic
sessions out (migration 042). Routing and
classification still apply to it, as they must for a replay to measure
anything.

## 8. Module map

The map as planned. Since #213 `routing.py` and `judging.py` are gone, and
the control plane's datasets, tasks and task replay routes and pages; since
AL-284 `layer.py` is `harness_image.py`, with `harness.Dockerfile`
([sandbox-images.md](sandbox-images.md)).

The new package is `mining/src/tuneloop_mining/replay/`. Sources are under
enterprise's `eval/taskreplay/`.

| Here | From | Change |
|---|---|---|
| `cell.py` | `replay/cell.py` | Provider instead of Modal; the relay; the harness adapters; the transcript from capture; cost from `requests`; outputs to blobs; row writes |
| `relay.py` (worker side), `relay_server.py` (sandbox side), `frames.py` | new | Framed HTTP over an exec stream; the worker routes model calls to the gateway and the hook's to the environment agent |
| `harness/` | `cell.agent_flags`, `cell.agent_env` | One adapter per harness: command, config, model pinning, interceptor, MCP |
| `harness/hook.py` | `replay/hook.py` | Shared by Claude Code and Codex |
| `harness/opencode-plugin.ts`, `harness/pi-extension.ts` | new | The same client as `hook.py`; pi's also registers the recorded tools |
| `mcp_stub.py` | the same | |
| `layer.py` | `replay/image.py`'s harness install | Harness layers, claimed and cached |
| `task.py` | `replay/task.py` | Reads our halves (§9); `from_draft` dropped |
| `prep.py` | `cell._baseline`, `image.placeholders`, `image.frozen_test_command`, `task.mcp_tools` | Cached per task |
| `env_agent.py` | `replay/env_agent.py` | One `Environment` per cell, in the worker; model through `llm.Model` |
| `simulator.py` | the same | Renders our session documents, cut by request id; the re-run from the candidate's rebuilt session; `llm.Model` |
| `history.py` | `replay/history.py` | Only `text_history` and `text_first_message` |
| `grader.py`, `rubrics.py` | the same | `claude -p` in the sandbox through the relay, never Codex; inputs rendered from the rebuilt session; `codex_mount` and `hide_codex` dropped |
| `score.py` | the v2 path of `verify.py`, and `judge._verdict_from_score` | The judge checks of older replays dropped |
| `tests_check.py`, `files_check.py` | the same | v1 halves dropped |
| `verifier.sh`, `changes.py` | `gen.VERIFIER_SH` | The candidate's own patch, from what stood before its first run, not the largest diff from `start` |
| `pairwise.py` | the same | Comparisons claimed; sides are model and harness |
| `routing.py` | the same | Pools per organization |
| `../toolchain.py` | `toolchain.py`'s test half | |
| `../db.py` | `store.py`'s run lifecycle, comparisons, ratings, routing | Claims and leases; scoped by organization |
| `../llm.py`, `../messages.py` | | Per-call headers and cache marks; the stream reader moved to a stdlib module |
| `../sandbox/` | | `stream` |
| `crates/cli`: `router session-doc` | new | Rebuild one session on demand, written nowhere |

**Control plane:**

- `packages/store/src/replay.ts`, a port of enterprise's `ReplayStore`;
- routes for runs and cells;
- a rules module shared by the server and the web app, a port of
  `shared/replay.ts`;
- pages under `pages/benchmarks/` (§11).

**Tests:**

- Enterprise's `replay/test_replay.py` (89 tests, none needing network or
  Modal) comes along with the modules it covers.
- `test_reuse.py` and `test_run_finish.py` become Postgres tests of the
  claims.

## 9. What a frozen task lacks

Frozen tasks went with #213. A study run reads its session's prep as a task
(`ReplayTask`, `study/run.py`), with the same halves.

Enterprise's cell reads a few fields our freeze doesn't write. Only one,
`scripts`, needed freeze to change (freeze v2); the tasks frozen before it are
to be deleted rather than replayed without them.

| Enterprise reads | Ours has | Plan |
|---|---|---|
| `sandbox.image_id` | `sandbox.snapshot.ref`, with `snapshot.provider` | Read the ref. A task replays on the provider it was frozen on. |
| `sandbox.prefix.blob` | `sandbox.history.blob` | The same document slice. |
| `sandbox.history` (native JSONL) | Nothing | Text history. |
| `sandbox.test_cmd` | `sandbox.tests`, one per project, since freeze v3 | Prep runs them; a task frozen before gets toolchain's test half, run against the checkout in the sandbox (§5.5). |
| `sandbox.checkouts[]` with `task_checkout`, `commit`, `kind`, `created_by_task` | `{path, repo, base}` | The task's own checkout comes from the task snapshot's state (the driver's `task_checkout`). |
| `host.simulator` (rendered blobs) | `host.session.blob` | Rendered at prep and cached. |
| `host.captured_calls[].scripts` | The same, since freeze v2 | Freeze saves them from the session's own writes (§5.3). |
| `/tr/mcp.json`, `/tr/placeholders.json` (in the image) | Nothing | Written by the cell from the recorded calls. |
| The `taskreplay_tasks` mirror: `ground_truth`, `instruction`, `spec.gt_git` | `host.reference`, `sandbox.input`, `task_type` | Read directly. |
| `turns` (turn times) | The session document's events | Read from the document. |

Git state a replay can't rebuild (deleted branches, tags, fetches and pulls
the driver doesn't model, remote git in the candidate's run) is listed in
[replay-git-gaps.md](replay-git-gaps.md).

## 10. Schema: migration 043

No table was dropped. Since #213 nothing writes `replay_runs`, `replay_cells`,
`replay_comparisons` or `replay_routing`, and since AL-284 nothing writes
`replay_images`. Studies still use `replay_env_cache`, `replay_ratings` (pool
`study:<id>`) and `org_sandbox.judges`; `replay_task_prep` only for a run with
tests, which a study's isn't (AL-277).

The tables go in the gateway ledger, like the other mining tables: the mining
service writes them, and the control plane creates runs and reads the rest.
The migration must also be listed in `store.rs`'s `MIGRATIONS`.

- **`replay_runs`**:
  - `org_id`, `id`;
  - `dataset_id`: the dataset it was started from. Its cells serve every
    dataset that holds their tasks.
  - `label`, `status`, `harness`, `models text[]`;
  - `settings jsonb`: effort, parallel, grader, simulator, environment, and
    the harness bundle version;
  - `force`, `cells`;
  - `error`, `created_by`, `created_at`, `started_at`, `finished_at`.
- **`replay_cells`**:
  - `org_id`, `id`, `run_id`, `task_id`, `model`, `harness`, `status`;
  - `score`, `verdict`, `stopped_reason`, `seconds`;
  - `agent_cost_usd`, `grade_cost_usd`, `replay_cost_usd`;
  - `checks`, `detail`, `blobs`, `error`;
  - `attempts`, `claimed_at`, `created_at`, `started_at`, `finished_at`.

  Unique on (`org_id`, `run_id`, `task_id`, `model`, `harness`), with an
  index on (`org_id`, `task_id`, `model`, `harness`, `created_at desc`) to
  find the latest cell.
- **`replay_comparisons`**:
  - `org_id`, `id`, `run_id`, `task_id`;
  - `cell_a`, `cell_b`, `side_a`, `side_b` (each a model and harness);
  - `judge_model`, `judge_version`, `rubric`;
  - `preference`, `criteria`, `analysis`;
  - `status`, `error`, `cost_usd`, `session` (a blob);
  - `attempts`, `claimed_at`, `created_at`.

  Unique on (`org_id`, `cell_a`, `cell_b`, `judge_model`, `judge_version`).
- **`replay_ratings`**, appended to:
  - `org_id`;
  - `pool`: `dataset:<id>` or `all`;
  - `metric`, `scope`, `ratings`, `comparisons`, `tasks`, `method`,
    `computed_at`.

  Readers take the latest row per (pool, metric, scope).
- **`replay_routing`**, replaced per pool:
  - `org_id`, `pool`, `slice`, `baseline`, `candidate`, `tasks`;
  - `gap`, `quantiles`, `parts`, `cost`, `method`, `computed_at`.
- **`replay_images`**: a task's harness layer.
  - `org_id`;
  - `snapshot_key`: the task snapshot's, which includes the provider;
  - `bundle_version`, `ref`, `status`, `attempts`, `claimed_at`, `error`,
    `created_at`.
- **`replay_env_cache`:** `org_id`, `task_id`, `key`, `decision`.
- **`replay_task_prep`:**
  - `org_id`, `task_id`, `version`;
  - `tests` (prep version 3: the commands, `[{workdir, command, why}]`),
    `baseline` (`{tests: [...]}`, one per command), `simulator`,
    `placeholders`, `mcp`, `created_at`; `test_cmd` is the older
    versions'.
- **`org_sandbox.judges text[]`:** the judge panel. Absent means the mining
  model alone.

There is no `tr_compactions`, since history is always text. There is no key
of the run's own either.

## 11. Control plane

**Removed (#213)** with the old (task) Benchmarks tab: these routes and pages.
What studies use of them stays in `packages/store/src/replay.ts` and
`studies.ts` ([studies.md](studies.md), "Control plane").

### API

All of it is for owners and admins, as datasets are, and every query is
scoped by organization.

- **`GET /api/datasets`** adds:
  - the routing headline, computed with the default settings;
  - the models run;
  - replay spend.
- **`GET /api/datasets/:id`** adds:
  - per task: its score, its latest cell per model and harness, and which
    models and harnesses have a cell (enterprise's `taken`);
  - `runs[]`, with each run's failures;
  - the latest ratings;
  - model stats overall and per complexity;
  - the routing evidence.
- **`GET /api/datasets/:id/run-options`:**
  - the harnesses and models offered;
  - averages for the cost estimate (a port of `planning()`).
- **`POST /api/datasets/:id/runs`** returns `{runs: [{id, tasks, models}]}`.
- **`POST /api/replay-runs/:id/cancel`** and **`/resume`**.
- **`GET /api/cells/:id`:** the result page, in enterprise's `result()`
  shape, including its comparisons.
- **`GET /api/cells/:id/blobs/:digest`:** serves only that cell's blobs.
- **`GET /api/tasks/:id`** adds `results[]`.
- The Benchmarks setup adds the judge panel.

### Pages

The pages mimic enterprise's structure and interactions in the control
plane's look (open decision 1 of the deleted benchmarks-ui.md). The charts are hand-rolled
SVG, as enterprise's are. Pages poll while a run is live. Enterprise doesn't
poll, but our Benchmarks tab already does while a dataset mines.

**Datasets list.** It gains a Routing column ("`<slice>` → `<model>` −N%",
"no rule · N close", or —) and a Models column. Spent includes replays.

**Dataset page,** in enterprise's order:

1. **Header.**
   - Facts: tasks, models, spent, last run, and runs in progress (a link to
     the Runs section).
   - The Run models action.
   - Below it, the verdict box: the best rule, or the closest call.
2. **Section links,** with the complexity filter at their right: all, plus
   each complexity with at least 5 tasks.
3. **Routing.**
   - Controls: "For traffic on [baseline], a margin of [N] Elo, and at least
     [N%] saved".
   - Rule cards, each with the strip of gap and bound.
   - Close calls, with how many more tasks would settle each.
4. **Quality vs. cost.**
   - Rating against cost per task, on a log scale, with 90% interval bars.
   - The Pareto frontier.
   - "Show labels" and "Show Pareto" toggles.
5. **Leaderboard.** #, Model (with its harness beneath, as enterprise shows
   the agent), Rating [low, high], Own score, $/task, Time, Tasks. Sortable.
6. **Composition.** Already built.
7. **Tasks.** The existing table gains a score column per model and harness,
   which makes it enterprise's heatmap: "best in row" boxed, and a click opens
   the result.
8. **Runs.**
   - Columns: Label, Status (running shows as "judging" while it judges),
     Harness, Models, Cells done/total, Failed, Spent, Started.
   - Cancel and Resume.
   - Failures, each linking to its result.
9. **Mining.** Ours alone; already built.

**Run models dialog.**

- A harness picker: Claude Code, Codex, opencode or pi. The models list
  below is for that harness (enterprise's "Models · Claude Code").
- Models, each showing "N to run" or "nothing to run". Only published
  models are offered; enterprise's free-text model id isn't ported.
- Effort.
- Parallel cells, defaulting to the organization's `max_sandboxes`.
- Grader, Simulated user and Environment, each from the organization's
  models, defaulting to its mining model.
- "Re-run existing cells".
- Tiles: Cells, Agents, Grading, Judging, Total.
- The button: "Run N cells".

**Task page.** Results replaces "No replays yet": Model (with harness), Score,
Verdict, Agent cost, Time, Run and When, newest first.

**Result page** (`/benchmarks?dataset=…&task=…&cell=…`):

- **Header:** the score badge, and tiles for Score, Verdict, Time, Agent
  runs and Cost (with grading and replay agents beneath).
- **Notices:** why it stopped; calls that went to a model other than the
  candidate.
- **Grade:** gates; criteria with their labels and evidence; counted items
  ("3 of 4 found"); the environment's effect on the run; the analysis.
- **Judge:** each comparison, as Against, This one, Judge, Why.
- **Replay:** one timeline of the messages sent and the candidate's work,
  with the environment's answers marked and the simulated user's decisions
  between runs. "Show history" above it.
- **Changes:** the existing `DiffView`.
- **Runs and settings:** a row per agent run, plus harness, effort, history,
  test baseline and the support models.

## 12. Order of work

As built (#119, 2026-11-05, and follow-ups); what #213 removed is listed at
the top.

One PR each:

1. **Runs and cells, with no runtime yet.**
   - Migration 043.
   - The control plane's run creation, cancel and resume.
   - The judge panel setting.
   - The Run models dialog and the Runs section.
   - Cells stay queued.
2. **The cell, on Claude Code.**
   - `stream` in the providers (Modal, Docker), and the relay. *Built.*
   - The environment agent in the worker, `hook.py` and the MCP stub.
     *Built.*
   - The simulated user and text history. *Built.*
   - `router session-doc`, and the transcript from capture. *Built.*
   - Harness layers, prep and the verifier phase. *Built.*
   - Cost from `requests`, outputs to blobs. *Built.*
   - The `replay` loop and its claims. *Built.*
   - A recorded call's scripts, saved by freeze (v2). *Built.*
   - The model's window from the gateway's listing, and `[1m]` for Claude
     Code; the listing carries a declared `max_input_tokens`. *Built.*
   - Cells finish ungraded.

   Checked: every piece against fakes and a real Postgres, and one cell end
   to end on a real Docker daemon (`test_replay_cell_docker.py`, marked
   `slow`: `pytest --slow`, run nightly in CI rather than on each pull
   request): the harness
   layer installs Claude Code 2.1.318 from npm, and Claude Code runs as root in
   a sandbox with no network, through the relay, against a stub gateway on the
   host that only the worker reaches, over two agent runs, the second
   resuming the first, given a `[1m]` id and sending the bare one. Left out
   of step 2, to come:
   - Since built (2026-11-05): **stand-ins** (`replay/stand_ins.py`,
     enterprise's `image.placeholders`), empty files of a recorded size and
     date for files the recordings read that the sandbox lacks. Enterprise
     took its paths from the draft's `host.missing`, which our freeze never
     wrote; here the sandbox says what it lacks when the cell starts. A path a
     recorded write names, or a temporary one, gets none (the session may have
     made it); one in a checkout goes in its repo's `info/exclude` (a
     worktree's `.git` is a file), out of the graded diff. A file in a
     checkout the recordings show whole is written instead (AL-235), as is
     each instruction file Claude Code loaded at the session's start, its
     user's CLAUDE.md and memory index (AL-269, docs/internal/studies.md). Each
     stand-in is listed with the device, inode, size and date of the file
     made, and `hook.py` treats a path as one only while the file there still
     has them (AL-237): once the candidate moves it away and puts its own file
     there (a `git worktree add` over a folder of them), or writes to it,
     reads of it run as any other. A command names one by path or by a
     pattern the shell expands to it (`for f in *.gz`).
   - **A history over the window is cut, not compacted** (deferred,
     2026-11-04). Enterprise's native resume compacted it first with the
     candidate's own `/compact`, cached per task and model (`tr_compactions`);
     its text path, the one ported here, cuts oldest first. Proposed: the
     candidate model compacts the older part of the text, cached per task and
     model, its cost counted as agent cost.
   - **Deploy order:** the gateway before the `replay` worker. Against an
     older gateway the listing carries no declared window, so a model that
     declares one would get 200,000 or a million instead.
   - **Run on Modal (2026-11-05)**, with the CLI's login: the sandbox tests
     (`-m docker`) take `TR_TEST_PROVIDER=modal` (`tests/sandbox_under_test.py`),
     and the stubs stay on the host, reached through the relay as a deployed
     worker reaches the gateway. Under `block_network` a sandbox has loopback,
     so the harness reaches the relay, and reaches nothing else; the harness
     layer installs, snapshots and starts again with no network; a cell in each
     harness and the judge pass, and a relay stays up for 65 minutes.
     **Not yet run:** against a real gateway and model, or by the `replay`
     Deployment.
3. **The grader and the result page.**
   - The grader, the rubrics and the scoring. *Built:* Claude Code grades
     each cell in its sandbox, and the row gets its score, verdict and
     checks. Checked against fakes, a real Postgres, and real Claude Code on
     Docker (`test_replay_cell_docker.py`).
   - The task page's Results section and the result page. *Built:* the
     task's cells in any run, newest first, each opening its result; a run's
     failures open theirs too. The result page has the tiles, why it stopped,
     the grade (gates, a gate with nothing to measure shown as n/a, criteria
     in the rubric's order, counted items, environment, analysis), the replay
     as one timeline (each prompt as the user said it, the environment's
     answers marked, the simulated user's decisions between runs), the
     history on request, the changes, and each run with the settings. Blobs
     are read by name through `GET /api/replay-cells/:id/blob`, only those
     the cell's row names; the candidate's session through
     `/api/replay-cells/:id/transcript`, built as the Sessions viewer builds
     one. Checked in a browser on a seeded clone, through the real gateway's
     blob store. The Judge section comes with step 4.
4. **Judging, ratings and routing.** *Built.*
   - Comparisons and their claims, `rate`, `routing.refresh`
     (`replay/pairwise.py`, `routing.py`, `judging.py`). When a run's cells
     have all ended it is judging: the pairs among the latest graded cells on
     its dataset's tasks are queued, A, B and the judge drawn as enterprise
     drew them. When none is left it is done, and each dataset holding its
     tasks and the `all` pool are rated. Each of these moves is claimed by the
     update that makes it.
   - A side is a model in a harness (`<harness>/<model>`) everywhere: ratings,
     routing evidence, the pages.
   - The judge panel setting (`org_sandbox.judges`), in the Benchmarks setup.
   - The dataset page's verdict, Routing, Quality vs. cost, Leaderboard and
     heatmap, the list's headline, Models and replay spend, and the result
     page's Judge section. The rules are enterprise's `shared/replay.ts`,
     ported with its tests to `packages/store/src/replay-rules.ts`, which the
     web app bundles.

   Checked: against fakes and a real Postgres; the ratings and routing
   evidence computed by `judging.rate` on a seeded clone, and the pages read
   in a browser. Left out of step 4, to come:
   - Since checked (2026-11-05): the judge with real Claude Code on Docker
     (`test_replay_judge_docker.py`), which found a side that only added files
     looking unchanged to `git diff start`; the worktrees now mark new files
     (`git add -A --intent-to-add`).
   - Since built (2026-11-05): **the Run models dialog's cost to run**, split
     into agents, grading and judging (enterprise's `planning()` and
     `estimate`, in `replay-rules.ts`). Its averages are the organization's,
     and a candidate's are by side (`<harness>/<model>`): a model costs what
     it did in that harness. Not yet looked at in a browser.
   - Since built (2026-11-05): **a run cancelled while judging** cancels its
     queued comparisons and lets a running one finish; once nothing of it is
     judging, its pools are rated with what it judged (`replay_runs.rated_at`
     claims that once). Resuming it with every cell finished judges again
     what failed or was cancelled.
5. **Codex, opencode and pi.** *Built.* Their adapters (`replay/harness.py`),
   the opencode plugin, the pi extension and Codex's catalog
   (`opencode_plugin.ts`, `pi_extension.ts`, `codex_catalog.py`), all four in
   the harness layer. The harness picker offers all four, as it did.

   Checked: each adapter's files, command and parser against the streams its
   harness wrote (`tests/fixtures/harness/`); and each harness run for real on
   the host (`test_replay_harness_live.py`, `-m harness`, with
   `TR_HARNESS_PATH` naming where they are installed) against a stub gateway
   and environment agent: a recorded command played back through `hook.py`,
   the model's own call in its next request, the recorded MCP servers
   offered, the repo's AGENTS.md read, the session continued by a second run,
   and only the candidate and the placeholder key on the wire. Left out of
   step 5, to come:
   - Since run (2026-11-05): a cell in each of Codex, opencode and pi, in a
     sandbox with no network, through the relay to a stub gateway
     (`test_codex_opencode_and_pi_each_replay_a_task_through_the_relay_with_no_network`),
     on Modal. Building the layer with all four on linux/amd64 found
     ripgrep's package keeps `rg` in a package per platform.
   - Since built (2026-11-05): a run stopped at its time limit leaves nothing
     it started running, opencode's shell commands included (its bash tool
     starts each in a session of its own, which `timeout` misses). Every
     run's environment carries `TR_RUN=<cell>`, and after a timeout each
     process carrying it is killed (`harness._reaped`; checked on Docker in
     `test_replay_harness_docker.py`).
   - **Codex's `write_stdin`**, typing into a command still running, is not
     seen by any hook.
   - **The transcript rebuilt from capture, across a compaction** (open, the
     user's call). The rebuild (`session/assemble.rs`) marks a break wherever
     a history keeps none of what came before, whichever harness sent it, so
     two conversations are never read as one. What it names a compaction
     (`compact_boundary`), and leaves out of the conversation, is the
     summarising call the gateway recognises as the harness's own
     (`harness_prompt_kind = conversation_summary`): Claude Code's and pi's
     (`turn.rs`). Codex's and opencode's are not recognised, so their
     summarising call shows in the transcript as one more turn before the
     break. Recognising them is a change to the gateway's turn classifier,
     which routing reads too: a summary turn there reads none of the
     conversation's cache, which is true of pi's (its own system prompt over a
     transcript) but not of Codex's (the whole history and a `CONTEXT
     CHECKPOINT COMPACTION` message), so Codex's needs a kind of its own. The
     Docker tests reach a stub, not the gateway, so they never check it.
6. **Deploy.**
   - The `replay` Deployment (`deploy/k8s/replay.yaml`), and notes in
     `deploy/k8s/MINING.md`. *Built.* `deploy.sh` builds it with mining and
     rolls it after the gateway, only while `busy --replay` says it holds no
     cell, comparison or harness layer (the user's call, as for mining); a busy
     one keeps its image, and `--only replay --skip-build` rolls it later.
   - Then a first real run, which is the user's call since it spends money:
     a small slice of a prod dataset with two or three models. It doubles as
     the grader's calibration pass (enterprise's REPLAY_V2, "Calibration
     before it becomes the default").

## 13. Tests and exit criteria

**Tests** come first, red then green, for what's new:

- the relay (framing, streaming, concurrent requests, header rewriting,
  routing by source), streams, harness layers, cost sums, claims and leases;
- each harness adapter's command and config;
- the run-creation rules (missing tasks, grouping, `force`);
- an isolation test for every route.

Enterprise's tests for ported code come along with it. The cell gets a Docker
end-to-end test (`@pytest.mark.docker`) per harness, in which the harness
runs against a stub Messages or Responses endpoint the worker relays to. A
stub is used so the test spends no money.

**Exit criteria:**

- **A full run:** a run of two models on a small dataset finishes on local
  Docker and on Modal. Every cell is graded, or is an error with a reason.
  Comparisons are judged, ratings and routing are written, and the dataset
  page shows them.
- **Every harness:** each of the four replays at least one task through the
  relay. A recorded call is played back through its interceptor, and an
  outside call is refused.
- **No network:** a cell's sandbox reaches nothing; a request to any outside
  host fails in it. The relay still works with a gateway the provider can't
  reach, which local Docker against a gateway on the host's loopback shows
  (`test_replay_relay_docker.py`, passing since 2026-11-04).
- **No key or recording in a sandbox:** no cell's, grader's or judge's
  sandbox holds the Mining key or the task's recordings, in its files or its
  environment.
- **Cost:** a cell's agent cost equals the sum of its requests.
- **No reruns:** a run where nothing is missing creates no cells.
- **Same math as enterprise:** the ratings and rules computed from a fixed
  set of comparisons equal enterprise's for the same input. Its Bradley-Terry
  and rules tests are ported with their fixtures.
- **Isolation:** a second organization can't read another's runs, cells,
  comparisons or blobs.
- **Calibration:** about 10 cells graded twice, with the spread between the
  two grades recorded.

## 14. Decisions

**Settled (2026-11-04):**

- **Harnesses:** Claude Code, Codex, opencode and pi, chosen per run.
- **The judge panel** is an organization setting.
- **The dataset builder** follows enterprise's model, in a plan of its own
  (moot since #213: datasets are gone).
- **The key:** the Mining key is reused, which the relay makes safe.
- **No sidecar.** Enterprise's sidecar held the environment agent, so the
  recordings and the agent's key stayed out of the candidate's container and
  the hook had something live to call. The relay gives both: the environment
  agent runs in the worker, one per cell, and the hook reaches it through the
  relay's environment port on loopback. The sandbox is one container with no
  network, the providers need only `stream`, and nothing depends on Modal's
  sidecar API.
- **The grader is enterprise's:** Claude Code in the cell's sandbox (§5.7),
  not a loop in the worker. The relay already reaches the gateway from the
  sandbox with no key there, which was the only reason for a loop, and its
  prompt and calibration carry over. Mining's verifier, a loop in the worker
  for that same reason, moves to Claude Code too, as a change of its own
  after this one.
- **A history over the window is cut, not compacted, for now** (§12,
  step 2).

**Proposed, for confirmation.** Each has a recommendation, and the plan above
assumes it:

1. **Model calls go through the worker always,** rather than straight from
   the sandbox to the gateway when the gateway is public. One path, which
   works for private gateways and keeps the key out of every sandbox. The
   cost is a hop through the worker and a stream that must stay up for the
   cell.
2. **The judge runs as the grader does** (§6): enterprise's `claude -p` in
   a sandbox, through the relay, unless step 4 finds a reason it can't.
3. **Harnesses come in a per-task layer** (§5.2), rather than in the base
   image (`sandbox:2`). The base image would remake every session snapshot,
   and remake them again at each harness upgrade. Superseded by AL-284: one
   harness image per organization, mounted, for the same reason
   ([sandbox-images.md](sandbox-images.md)).
4. **The transcript is rebuilt from capture** (§5.6), rather than parsed
   from four harnesses' stdout formats.
5. **Deploys during long cells.** The busy guard (#100) keeps a busy pod on
   its old image, and a cell can run for hours. Recommended: the `replay`
   Deployment rolls anyway. On SIGTERM it stops claiming and waits out the
   grace period; a cell cut off is claimed again after its lease, and the
   spend so far is lost.

**To check first,** before relying on them:

- Checked 2026-11-05, on Modal: loopback under `block_network`; the pinned
  harnesses installing and running in the layer, on Linux (§12, steps 2 and
  5); and a relay held open for 65 minutes, with calls through it after
  quiet stretches of about 21 (`test_the_relay_stays_up_as_long_as_a_cell_runs`,
  `TR_TEST_HOLD_S=3900`).
