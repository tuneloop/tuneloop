# Task replay: running frozen tasks against models

Status (2026-11-02): **planned**, nothing built. Part of
[session-analytics.md](session-analytics.md) E7 (its next step 4). It follows
[benchmarks-ui.md](benchmarks-ui.md), which built the Benchmarks pages with
"No replays yet" where results go.

## 1. Goal

Run a dataset's frozen tasks against a few models, grade and compare the
results, and show them on the Benchmarks tab:

- **Run models** on a dataset: pick models, settings and the support agents'
  models. Each picked model gets a cell for every task it has no result for.
- **The mining service runs each cell:**
  - the candidate model, in Claude Code, in a sandbox started from the task's
    snapshot;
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
   - a sandbox from the task's snapshot image, beside a sidecar running the
     environment agent;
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

**Not ported:**

- **The dataset builder:** "+ New dataset" and "Add tasks"
  (`client/replay/builder.ts`, `GET /api/replay/pool`). Our datasets are
  mined from sessions on demand.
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
| Jobs | A pg-boss job per run. A Node worker spawns `run.py`, which spawns a process per cell. | A run's cells are rows, inserted when the run is created. The mining service claims them with a lease (§4). | There is no job queue in this repo. Rows inserted up front are the queue, and they are claimed the way every mining stage claims its work. |
| Sandbox | Modal directly (`Sandbox.create`, `outbound_domain_allowlist`). | The provider interface (`mining/src/tuneloop_mining/sandbox/base.py`), extended with an egress allowlist (§5.1). | An organization's sandboxes run on Modal, Docker or Kubernetes. |
| Image | The task's Modal snapshot (`sandbox.image_id`). Claude Code and Codex are baked into every image (`replay/image.py`). | The task snapshot (`sandbox.snapshot.ref`), with the harness put into each cell (§5.2). | Our base image has no harness. Adding one changes the base image reference, and that reference is part of every session snapshot's key, so every snapshot would be made again. |
| History | Native Claude Code resume from the raw transcript, compacted per model; text as a fallback. | Text history for every task (`history.text_history`). | We have no raw transcripts. `sandbox.history` is a slice of the session document, which is what text history reads. Enterprise measured the same scores at lower cost with text on the two tasks it compared. |
| Environment agent | A FastAPI sidecar (`_experimental_sidecars`). The hook and the MCP stub POST to `env:8080`. | Runs in the worker. The hook and the MCP stub reach it through a mailbox of files that the worker reads over exec (§5.3). | Sidecars exist only on Modal and are experimental, and a Modal sandbox can't reach our worker. The mailbox keeps the recordings and the model's key out of the sandbox, as the sidecar did. |
| Grader, judge | `claude -p` (or Codex) inside a sandbox, holding a key. | The model in a loop the worker runs; its commands run in the sandbox (§5.6, §6). | No key enters a sandbox after the candidate is done, and any gateway model can grade. The verifier was ported the same way (`verify_agent.py`). Prompts, rubrics, schemas and scoring are unchanged. |
| Model calls | Bedrock and OpenAI clients; the candidate optionally through the gateway. | Everything through the gateway, on a key minted for the run (§4). | One price list and one record of spend. |
| Cost | Priced in Python from `models.json` (`llm.claude_code_cost`, `cell.settle_usage`). | Summed from `requests.cost_usd` by a header each call carries (§7). | The gateway prices every call already. A dataset's mining spend is summed the same way. |
| Tables | `taskreplay_*`, single-tenant; `tr_env_cache`, `tr_start_baselines`, `tr_compactions`, `tr_artifacts`. | `replay_*`, each with `org_id`, in the gateway ledger (§10). | Tenancy. The mining service writes them, as it writes the other `tr_*` tables. |
| Cell outputs | A folder on disk, then copied into `tr_artifacts`. | The blob store; references on the cell row. | |
| Task fields | Read from the `taskreplay_tasks` mirror and from enterprise's `turns` table. | Read from `tr_tasks` and the session document. | There is no mirror here (§9). |
| Models offered | Hard-coded (`RUN_MODELS`, `config.GATEWAY_MODELS`). | The organization's published models that hold a credential, as the mining model picker lists them (`miningModels`). | |

## 4. A run

### Creating one

The Run models dialog posts the models, effort, parallel cells, the support
models and `force`. The control plane then does all of this in one transaction
(a port of `store.missing` and `createRun`):

- **Missing tasks.** For each model: the dataset's frozen tasks with no ok,
  queued or running cell for it in any run. With `force`, all of them.
- **Grouping.** Models with the same missing tasks share a run. A run of more
  than 1,000 cells is refused.
- **The key.** A key named "Replay" is minted for the user who started the
  run and sealed into the run, as the Mining key is sealed into
  `org_sandbox`. Every model call the run makes uses it (§7).
- **The rows.** The run (`queued`), and one `queued` cell per task × model.

Running needs the sandbox setup and at least one frozen task in the dataset.
A dataset that is still mining can be run; tasks that freeze later show up as
"N to run" for every model.

### Running

`python -m tuneloop_mining replay` is a loop of its own, beside `snapshot`,
with its own threads, so a cell that holds a thread for an hour doesn't stall
mining. It ships in the same image, in a Deployment of its own. Each pass:

1. **Claims a cell:** a queued cell, or a running one whose lease lapsed, of
   a run that isn't cancelled. It takes it with `for update skip locked`, as
   long as:
   - the organization's running sandboxes stay under `max_sandboxes` (counted
     over snapshots, verifications, cells and judgings);
   - the run's running cells stay under its parallel setting.

   The lease is 45 minutes, renewed after every agent run and grader turn.
2. **Runs it** (§5) and writes the result.
3. **Claims a comparison** to judge (§6).
4. **Closes runs:**
   - a run whose cells are all final queues its comparisons and becomes
     `judging`;
   - a judging run with no comparisons left gets its datasets rated and
     becomes `done`.

**Statuses:**

- **Run:** queued → running → judging → done. It can also end `cancelled`,
  or `failed` when it can't start (no sandbox setup, the gateway refuses the
  key, a model isn't served).
- **Cell:** queued → running → ok, error or cancelled.
  - An `ok` cell with no grade is *ungraded*. It opens in the UI but is left
    out of counts and means, and Resume runs it again.
  - A cell's error is its result. It is retried only when its lease lapsed,
    up to 2 attempts, as enterprise does.

**Cancel** (from the Runs table):

- The run becomes `cancelled`, and its queued cells too.
- A running cell finishes its current agent run, sees the cancel at its next
  lease renewal, and stops.
- The run's key is revoked whenever a run ends, cancelled or not.

**Resume** applies to a run that isn't live and has cells that aren't ok:

- Those cells go back to queued.
- The run gets a new key and goes back to `queued`.
- This is enterprise's `resumeRun`.

## 5. The cell

A port of `cell.run` (`replay/cell.py:353-538`), run in the worker:

| Step | Enterprise | Here |
|---|---|---|
| Load | `task.load`: `tr_tasks.sandbox` and `host` | The same, plus the task snapshot's state, for the task's own checkout (§9). |
| Per-task prep | Baseline in `tr_start_baselines`; `test_cmd` frozen into the task | `replay_task_prep`, made by the first cell of a task: the test command, the test baseline, the simulator's renderings, the stand-ins and the MCP tools (§9). |
| Sandbox | `Sandbox.create(image_id, allowlist = Bedrock + gateway)` | `provider.start(snapshot.ref, egress = [gateway host])` |
| Harness | In the image | Pinned Claude Code, put into the sandbox |
| Files | `hook.py` and `mcp_stub.py` written over the image's; `mcp.json` and `placeholders.json` from the image; `settings.json` | All written by the cell |
| Environment agent | The sidecar | A worker thread serving the mailbox |
| History | Native JSONL, compacted if long; text as a fallback | Text, placed above the first message, cut to the model's budget |
| Agent runs | Up to 8 × `claude -p`, 30 minutes each, under `timeout -k 10` | The same |
| Simulated user | Between runs, on the host | The same, through the gateway |
| Verifier phase | `gen.VERIFIER_SH` | The same script |
| Grader | `claude -p` in the sandbox | A worker loop |
| Outputs | `result.json` and the folder | Blobs and the cell row |

### 5.1 Sandbox and egress

`Provider.start` gains `egress: list[str]`, a list of hostnames. The
candidate's sandbox may reach the gateway and nothing else.

- **Modal:** `outbound_domain_allowlist`. SDK 1.6.3 has it, and enterprise
  uses it.
- **Docker:** there is no allowlist. A sandbox with egress gets the host's
  network. Docker is for development.
- **Kubernetes:** a NetworkPolicy allowing egress to the gateway. Not built
  while the Kubernetes path is shelved.

Sandboxes reach the gateway at a URL of their own, `REPLAY_GATEWAY_URL`:

- on Modal, the gateway's public URL;
- locally, `http://host.docker.internal:<port>`.

It is not the in-cluster `TUNELOOP_GATEWAY_URL` the worker itself uses.

### 5.2 The candidate

**Harness.** Claude Code only, as in enterprise, where a v2 task on any other
harness was an error cell.

- The version is pinned in the service; enterprise pins 2.1.289.
- The worker fetches the package once, caches it, and puts it into each cell
  with `put_tar`. Node is already in the base image.
- Before relying on this, check what the pinned package needs offline
  (ripgrep, any native parts).
- If a per-cell copy proves too slow, the fallback is a per-task harness
  layer: start a sandbox from the task snapshot with network, install the
  harness, snapshot it, and keep that reference.

**Environment** (a port of `agent_env`):

- `ANTHROPIC_BASE_URL` is the gateway.
- `ANTHROPIC_CUSTOM_HEADERS` is `x-tuneloop-key: <run key>,
  x-tuneloop-replay-cell: <cell id>/agent-<n>`, where n numbers the agent
  run.
- `ANTHROPIC_API_KEY` is a placeholder, since Claude Code won't start without
  one.
- Every model Claude Code picks for itself is the candidate:
  `ANTHROPIC_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL` with `_FORCE`, the small
  fast model, and each default tier.
- The key travels in the exec's environment and is never written to disk.
  The candidate can still read it, from its own environment. It is the run's
  key, it reaches only the gateway, and it is revoked when the run ends.

**Flags,** as `agent_flags` sets them:

- stream-json output;
- permissions skipped;
- the MCP config;
- the run's effort;
- AskUserQuestion and the native web tools disallowed (the MCP stub offers
  the web tools instead);
- EnterPlanMode and ExitPlanMode disallowed.

**Time stamp.** Each message starts with the session's own time at that
point (`stamped`). Enterprise took that time from its `turns` table. Here it
comes from the timestamp of the session document's event for that request.

### 5.3 The environment agent

`env_agent.py` is ported as it is:

- rules first (`reach.py`, already ported);
- a call the recordings hold word for word gets the recorded output;
- related calls, and refusals in the fixed wording;
- the model is asked only where a recording could answer;
- decisions are cached per task (`replay_env_cache`), so every model gets the
  same answer.

What changes is how the sandbox reaches it:

- The hook (`hook.py`) and the MCP stub (`mcp_stub.py`) write each request to
  `/tr/env/in/<id>.json` and wait for `/tr/env/out/<id>.json`.
- While the candidate runs, a worker thread lists `/tr/env/in` over exec
  about every half second. It decides each request with the ported code and
  writes the answer back with `put`.
- When a decision needs the source of a script that a command runs, the
  worker reads it from the sandbox. Enterprise's freeze stored those scripts
  with the recorded call (`scripts`); ours doesn't.

The candidate could write requests itself. It would learn only what the
command would have printed, which is all the sidecar gave too. Each poll costs
one exec; measure that on the first real run.

### 5.4 The simulated user

`simulator.py` is ported as it is, asked through our `llm.structured`, with
the run's simulator model.

It reads renderings of the original session (`render_original`). Enterprise
froze those in `host.simulator`. Here they are rendered from `host.session` at
prep and cached per task.

### 5.5 The verifier phase

`gen.VERIFIER_SH` becomes a script the cell writes. It:

- takes the patch from `start` across every checkout and worktree;
- runs the repo's tests;
- runs fail-on-base;
- puts the candidate's tree back afterwards.

`tests_check.evaluate_p2p`, `evaluate_fail_on_base` and `files_check` come
with it. The test command and the baseline come from prep. Our `toolchain.py`
ported only the install half of enterprise's, so its test and JUnit half is
ported now.

### 5.6 The grader

Ported unchanged:

- `grader.py`'s inputs in `/grader`: GRADE.md, history.txt,
  conversation.txt, outside.json, written.txt, `reference/`, the verifier
  phase's results, baseline.json and environment.txt;
- `rubrics.py`: the rubrics, the schema, `grade_md` and `compose`;
- the host's arithmetic, the v2 path of `verify.evaluate`: `GRADER_SPECS`,
  `spec_for`, gates at weight 0, and ungraded cells.

What changes is who drives the grading agent:

- The run's grader model runs in a loop in the worker, as the verifier does.
- Its tools are a shell run in the sandbox, plus a final `grade` tool whose
  input schema is the rubric's. Enterprise used `--json-schema` instead.
- By then the candidate's processes are gone (`timeout -k`), and nothing in
  the sandbox holds a key.
- A turn cap replaces `--max-budget-usd 5`.

Regrading (`cell --regrade`) comes later: put the patch and the files written
outside the checkouts on a fresh sandbox, then run the grader alone.

### 5.7 What a cell keeps

**On the row:** status, score, verdict, stopped reason, seconds, costs (§7),
`checks`, and `detail`. `detail` has enterprise's shape: the grade, the
simulator's decisions, the environment log (clipped), each agent run, and the
settings.

**In the blob store,** referenced from the row: the transcript, the patch
and diffstat, the environment log, the grader's conversation, each agent
run's stream, and the history text. The UI reads them through a route that
serves only the cell's own blobs, as the task page's blob route does.

## 6. Judging, ratings and routing

A port of `pairwise.py` and `routing.py`.

**Queuing.** When a run's cells are all final, its comparisons are queued:

- on the tasks of the dataset the run was started from;
- between the latest graded cells from any run (`run_pairs`);
- skipping pairs already judged under this judge version, and pairs outside
  the sampling share (`in_share`);
- with one judge per pair, drawn from the panel by a hash of the task and the
  two models (`judge_of`).

**Judging.** A comparison is a row, claimed the way a cell is.

- The judge is the panel model, in a worker loop.
- Both sides' work is put into a sandbox started from the task snapshot,
  with no network: the patches and the files written outside the checkouts,
  from blobs.
- JUDGE.md, the schema and `SCORE` are unchanged.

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

Every call a run makes goes through the gateway on the run's key, with a
header naming what it is for:

- `x-tuneloop-replay-cell: <cell id>/<part>`, where part is `agent-<n>`,
  `simulator`, `environment` or `grader`;
- `x-tuneloop-replay-comparison: <id>` for the judge.

Capture keeps request headers (credentials redacted), so the costs are sums
over `requests`, restricted to keys named "Replay", as the mining spend is
restricted to "Mining":

- **Agent cost:** the sum of `requests.cost_usd` over the cell's `agent-*`
  parts. This is the $/task the pages show: what a user of the model would
  pay. The same rows also say which models each agent run's calls went to
  (enterprise's `other_models`).
- **Grading cost** and **replay-agent cost** (simulator plus environment),
  the same way.
- **Run spend:** its cells plus its comparisons.
- **Dataset spend:** mining plus its runs.

Costs are written onto the cell when it finishes, and once more after capture
settles, since the capture writer is asynchronous. Capture drops records when
its queue fills (session-analytics open decision 7), so a cost can come out
low. Sandbox compute isn't counted, as in enterprise.

**Replay traffic isn't a developer's sessions:**

- Dataset session picks skip keys named "Replay", as they skip "Mining".
- Check whether shadow classification asks the classifier about named-model
  requests. If it does, skip Replay keys there too.

## 8. Module map

The new package is `mining/src/tuneloop_mining/replay/`. Sources are under
enterprise's `eval/taskreplay/`.

| Here | From | Change |
|---|---|---|
| `cell.py` | `replay/cell.py` | Provider instead of Modal; the mailbox thread; the harness put; cost from `requests`; outputs to blobs; row writes |
| `task.py` | `replay/task.py` | Reads our halves (§9); `from_draft` dropped |
| `prep.py` | `cell._baseline`, `image.placeholders`, `image.frozen_test_command`, `task.mcp_tools` | Cached per task |
| `env_agent.py` | `replay/env_agent.py` | A FastAPI app becomes plain functions; model through `llm.py` |
| `hook.py`, `mcp_stub.py` | the same | HTTP becomes the mailbox |
| `simulator.py` | the same | `llm.structured` |
| `history.py` | `replay/history.py` | Only `text_history` and `message_of` |
| `grader.py`, `rubrics.py` | the same | A worker loop instead of `claude -p` or Codex; `codex_mount` and `hide_codex` dropped |
| `score.py` | the v2 path of `verify.py`, plus the parts of `judge.py` and `collect.py` it uses | |
| `tests_check.py`, `files_check.py` | the same | v1 halves dropped |
| `verifier.sh` | `gen.VERIFIER_SH` | |
| `pairwise.py` | the same | The judge as a worker loop; comparisons claimed |
| `routing.py` | the same | Pools per organization |
| `../toolchain.py` | `toolchain.py`'s test half | |
| `../db.py` | `store.py`'s run lifecycle, comparisons, ratings, routing | Claims and leases; scoped by organization |
| `../llm.py` | | Per-call headers; the grader and judge loops reuse `converse` |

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

Enterprise's cell reads a few fields our freeze doesn't write. None of them
needs `tr_tasks` to change, so tasks frozen today stay valid.

| Enterprise reads | Ours has | Plan |
|---|---|---|
| `sandbox.image_id` | `sandbox.snapshot.ref`, with `snapshot.provider` | Read the ref. A task replays on the provider it was frozen on. |
| `sandbox.prefix.blob` | `sandbox.history.blob` | The same document slice. |
| `sandbox.history` (native JSONL) | Nothing | Text history. |
| `sandbox.test_cmd` | Nothing | Prep: toolchain's test half, run against the checkout in the sandbox. |
| `sandbox.checkouts[]` with `task_checkout`, `commit`, `kind`, `created_by_task` | `{path, repo, base}` | The task's own checkout comes from the task snapshot's state (the driver's `task_checkout`). |
| `host.simulator` (rendered blobs) | `host.session.blob` | Rendered at prep and cached. |
| `host.captured_calls[].scripts` | Nothing | Read from the sandbox when a decision needs it. |
| `/tr/mcp.json`, `/tr/placeholders.json` (in the image) | Nothing | Written by the cell from the recorded calls. |
| The `taskreplay_tasks` mirror: `ground_truth`, `instruction`, `spec.gt_git` | `host.reference`, `sandbox.input`, `task_type` | Read directly. |
| `turns` (turn times) | The session document's events | Read from the document. |

## 10. Schema: migration 041

The tables go in the gateway ledger, like the other mining tables: the mining
service writes them, and the control plane creates runs and reads the rest.
The migration must also be listed in `store.rs`'s `MIGRATIONS`.

- **`replay_runs`**:
  - `org_id`, `id`;
  - `dataset_id`: the dataset it was started from. Its cells serve every
    dataset that holds their tasks.
  - `label`, `status`, `models text[]`;
  - `settings jsonb`: effort, parallel, grader, simulator, environment,
    harness and its version;
  - `force`, `cells`;
  - `key_id` and the sealed `replay_key`;
  - `error`, `created_by`, `created_at`, `started_at`, `finished_at`.
- **`replay_cells`**:
  - `org_id`, `id`, `run_id`, `task_id`, `model`, `status`;
  - `score`, `verdict`, `stopped_reason`, `seconds`;
  - `agent_cost_usd`, `grade_cost_usd`, `replay_cost_usd`;
  - `checks`, `detail`, `blobs`, `error`;
  - `attempts`, `claimed_at`, `created_at`, `started_at`, `finished_at`.

  Unique on (`org_id`, `run_id`, `task_id`, `model`), with an index on
  (`org_id`, `task_id`, `model`, `created_at desc`) to find the latest cell.
- **`replay_comparisons`**:
  - `org_id`, `id`, `run_id`, `task_id`;
  - `cell_a`, `cell_b`, `model_a`, `model_b`;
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
- **`replay_env_cache`:** `org_id`, `task_id`, `key`, `decision`.
- **`replay_task_prep`:**
  - `org_id`, `task_id`, `version`;
  - `test_cmd`, `baseline`, `simulator`, `placeholders`, `mcp`,
    `created_at`.
- **`org_sandbox.judges text[]`:** the judge panel (open decision 5).

There is no `tr_compactions`, since history is always text.

## 11. Control plane

### API

All of it is for owners and admins, as datasets are, and every query is
scoped by organization.

- **`GET /api/datasets`** adds:
  - the routing headline, computed with the default settings;
  - the models run;
  - replay spend.
- **`GET /api/datasets/:id`** adds:
  - per task: its score, its latest cell per model, and the models that have
    a cell (enterprise's `taken`);
  - `runs[]`, with each run's failures;
  - the latest ratings;
  - model stats overall and per complexity;
  - the routing evidence.
- **`GET /api/datasets/:id/run-options`:**
  - the models offered;
  - averages for the cost estimate (a port of `planning()`).
- **`POST /api/datasets/:id/runs`** returns `{runs: [{id, tasks, models}]}`.
- **`POST /api/replay-runs/:id/cancel`** and **`/resume`**.
- **`GET /api/cells/:id`:** the result page, in enterprise's `result()`
  shape, including its comparisons.
- **`GET /api/cells/:id/blobs/:digest`:** serves only that cell's blobs.
- **`GET /api/tasks/:id`** adds `results[]`.

### Pages

The pages mimic enterprise's structure and interactions in the control
plane's look (benchmarks-ui.md, open decision 1). The charts are hand-rolled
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
5. **Leaderboard.** #, Model, Rating [low, high], Own score, $/task, Time,
   Tasks. Sortable.
6. **Composition.** Already built.
7. **Tasks.** The existing table gains a score column per model, which makes
   it enterprise's heatmap: "best in row" boxed, and a click opens the
   result.
8. **Runs.**
   - Columns: Label, Status (running shows as "judging" while it judges),
     Models, Cells done/total, Failed, Spent, Started.
   - Cancel and Resume.
   - Failures, each linking to its result.
9. **Mining.** Ours alone; already built.

**Run models dialog.**

- Models, each showing "N to run" or "nothing to run". Only published
  models are offered; enterprise's free-text model id isn't ported.
- Effort.
- Parallel cells, defaulting to the organization's `max_sandboxes`.
- Grader, Simulated user and Environment, each from the organization's
  models, defaulting to its mining model.
- "Re-run existing cells".
- Tiles: Cells, Agents, Grading, Judging, Total.
- The button: "Run N cells".

**Task page.** Results replaces "No replays yet": Model, Score, Verdict,
Agent cost, Time, Run and When, newest first.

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
- **Runs and settings:** a row per agent run, plus effort, history, test
  baseline and the support models.

## 12. Order of work

One PR each:

1. **Runs and cells, with no runtime yet.**
   - Migration 041.
   - The control plane's run creation, cancel and resume, and the Replay key.
   - The Run models dialog and the Runs section.
   - Cells stay queued.
2. **The cell.**
   - Egress in the providers (Modal, Docker) and the harness put.
   - The environment agent with the mailbox, the hook and the MCP stub.
   - The simulated user, text history, prep and the verifier phase.
   - Cost from `requests`, outputs to blobs.
   - The `replay` loop and its claims.
   - Cells finish ungraded.
3. **The grader and the result page.**
   - The grader loop, the rubrics and the scoring.
   - The task page's Results section and the result page.
4. **Judging, ratings and routing.**
   - Comparisons and their claims, `rate`, `routing.refresh`.
   - The dataset page's Routing, Quality vs. cost, Leaderboard and heatmap,
     and the list's headline.
5. **Deploy.**
   - The `replay` Deployment, `REPLAY_GATEWAY_URL`, and notes in
     `deploy/k8s/MINING.md`.
   - Then a first real run, which is the user's call since it spends money:
     a small slice of a prod dataset with two or three models. It doubles as
     the grader's calibration pass (enterprise's REPLAY_V2, "Calibration
     before it becomes the default").

## 13. Tests and exit criteria

**Tests** come first, red then green, for what's new:

- the mailbox, egress, harness delivery, cost sums, claims and leases;
- the run-creation rules (missing tasks, grouping, `force`);
- an isolation test for every route.

Enterprise's tests for ported code come along with it. The cell gets a Docker
end-to-end test (`@pytest.mark.docker`) in which Claude Code runs against a
stub Messages endpoint on the host. A stub is used so the test spends no
money.

**Exit criteria:**

- **A full run:** a run of two models on a small dataset finishes on local
  Docker and on Modal. Every cell is graded, or is an error with a reason.
  Comparisons are judged, ratings and routing are written, and the dataset
  page shows them.
- **Egress:** on Modal, the candidate's sandbox reaches the gateway and
  nothing else. A request to any other host fails inside it.
- **No key in grading:** no grader or judge sandbox holds a key, in its
  files or in the environment of the commands it runs.
- **Cost:** a cell's agent cost equals the sum of its requests.
- **No reruns:** a run where nothing is missing creates no cells.
- **Same math as enterprise:** the ratings and rules computed from a fixed
  set of comparisons equal enterprise's for the same input. Its Bradley-Terry
  and rules tests are ported with their fixtures.
- **Isolation:** a second organization can't read another's runs, cells,
  comparisons or blobs.
- **Calibration:** about 10 cells graded twice, with the spread between the
  two grades recorded.

## 14. Open decisions

Each has a recommendation. The plan above assumes the recommendation.

1. **How the environment agent is reached.** Recommended: the mailbox over
   exec (§5.3), which works on every provider. The alternative is
   enterprise's sidecar: Modal only, an experimental API, and a second
   transport for Docker.
2. **Who drives the grader and the judge.** Recommended: loops in the worker
   (§5.6), as the verifier was ported. The alternative is enterprise's
   `claude -p` in the sandbox, which needs a key in the sandbox and Codex for
   OpenAI models.
3. **How the harness gets into the sandbox.** Recommended: a pinned package
   put into each cell. The alternatives:
   - bake it into the base image (`sandbox:2`), which remakes every session
     snapshot, and does so again at each harness upgrade;
   - a per-task harness layer, snapshotted once per task and harness
     version.
4. **The candidate's key.** Recommended: one per run, revoked when the run
   ends. The alternative is one per organization, minted with the setup like
   the Mining key: simpler, but long-lived and copied into every sandbox.
5. **The judge panel.** Recommended: an organization setting beside the
   mining model, defaulting to the mining model alone, since verdicts are
   reused across runs and datasets. Enterprise found that a judge favours its
   own model's work, so a panel of two model families is better where an
   organization has both. The alternative is a per-run setting, as the other
   support models are.
6. **Deploys during long cells.** The busy guard (#100) keeps a busy pod on
   its old image, and a cell can run for hours. Recommended: the `replay`
   Deployment rolls anyway. On SIGTERM it stops claiming and waits out the
   grace period; a cell cut off is claimed again after its lease, and the
   spend so far is lost.
7. **Docker egress.** Recommended: full network for a Docker sandbox with
   egress, documented as development-only. The alternative is a Docker
   network that only the gateway is on.
