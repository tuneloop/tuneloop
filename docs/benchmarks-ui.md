# Benchmarks UI: the enterprise task pages, ported

**Removed (2026-11-17).** The old Benchmarks tab, its datasets and task mining, and task replay runs were removed in favour of studies ([studies.md](studies.md)), whose tab took the Benchmarks name on 2026-12-01. No tables were dropped.

Status: **built** (2026-11-02), as four stacked PRs: #107 (the API and the
progress view), #109 (the datasets list and a dataset's page), #110 (the task
page) and #111 (blob access). Checked against a seeded copy of the dev
database, not yet against prod's `tds-2`. Part of
[session-analytics.md](session-analytics.md) E7 (Task Replay).

## Goal

The control plane's Benchmarks tab should read the way enterprise's Benchmark
tab (`#/replay`) does: a datasets list, a dataset page, and a **task page**
for every frozen task. Replay and grading don't exist here yet, so the
sections that need them come later. Build the skeleton now, in its final
order, so those sections slot in later without restructuring the pages.

Port the structure and the interactions. Don't port the visual style: see
open decision 1.

## Where things stand

**This repo (control plane: React, `control-plane/apps/server/src/web/src`)**

- `pages/Benchmarks.tsx`:
  - `DatasetList`: the sandbox panel above a table (Dataset, Status, Mined, Created, Spent).
  - `DatasetPage`: a header line, a type × complexity `Breakdown`, and a `CandidateTable`. The table lists **candidates** (`tr_candidates`), not frozen tasks. A row opens the session drawer on the Sessions tab.
  - There is no task page.
- The API is `routes/datasets.ts` (`GET /api/datasets`, `POST /api/datasets`, `GET /api/datasets/:id`), with queries in `packages/store/src/datasets.ts`. The client is `lib/api.ts` (`datasets.list/get/create`).
- `router.ts` is a minimal router: path, plus `queryParam`. Benchmarks already uses `/benchmarks?dataset=<id>`.
- `sessions/drawer.ts` is the transcript renderer, ported from enterprise's `client/sessions.ts`. It is imperative DOM: React renders a frame once and hands it an element to fill. It currently renders inside the Sessions drawer.
- UI kit: `components/ui/` (`chip`, `table`, `seg`, `tile`, `panel`, `card`, …).

**Enterprise (`~/projects/tuneloop-enterprise`, read-only reference: vanilla TS, `innerHTML`, no React)**

| Page | Code |
|---|---|
| dispatcher and URLs | `apps/server/src/client/replay/index.ts:59-68` |
| datasets list | `replay/datasets.ts:60` `renderDatasets` |
| dataset page | `replay/datasets.ts:117` `renderDataset`, `:139` `paintDataset` |
| task page | `replay/taskpage.ts:19` `renderTask` (sections `:40-72`, `results` `:74`, `reference` `:86`, `sandbox` `:108`, `verification` `:144`) |
| task's session | `replay/session.ts`; server side `packages/store/src/replay.ts:567` `session()` |
| task API | `apps/server/src/routes/replay.ts:169` → `packages/store/src/replay.ts:732-795` (`ReplayTaskDetail` type `:222-255`) |
| helpers | `replay/head.ts` (`pageHead`, `typeChip`, `onThisPage`), `replay/crumbs.ts`, `replay/fmt.ts` |
| v1 pieces | `client/task-replay.ts`: `scoreBar` :160, `statusPill` :187, `heatmap` :442, `ghDiff` :1743 (diff viewer) |
| intent | `eval/taskreplay/REPLAY_V2.md` "UI" (:420), "The Replay v2 tab" (:475, task page :509-514), "Proposed organization" (:519) |

To see the live enterprise UI, open https://98-89-220-38.sslip.io/#/replay; the
user is logged in there. For example, a task page:
`#/replay?id=d0915d2d-5e8c-4ee5-9ce7-28bc3782ba97&task=tr-f004ee51af3f`.
The control plane runs at https://control-int.tuneloop.io.

## What a frozen task already holds

Our freeze is enterprise's, ported (`mining/src/tuneloop_mining/freeze.py`,
`halves()`). Nearly everything the enterprise task page renders is stored
already:

| Shown | Where it is |
|---|---|
| title | `tr_task_titles.title`; fall back to `freeze.title_of` (the first line of `sandbox.input`) |
| type, labels, complexity | `tr_tasks.task_type`, `sandbox.labels` (complexity is a label) |
| repo, harness | `tr_tasks.repo`, `sandbox.harness` |
| span | `host.source`: `session_id`, `agent_id` (`main` or a subagent), `first_request_id`, `last_request_id`, `turns` |
| frozen | `tr_tasks.frozen_at`, `frozen_by`, `id` (`tr-…`) |
| first message | `sandbox.input` |
| later user messages | `host.replay` (`ReplayMessage` in `spec.py`) |
| checkouts | `sandbox.checkouts[{path, repo, base}]`, `sandbox.cwd`, `sandbox.started`, `sandbox.snapshot{provider, ref, key}` |
| outside the sandbox | the task snapshot's `tr_snapshots.state`: `outside` (path → blob), `skipped`, `uncertain_files`, `diverged`, … (built in `snapshot.py` around lines 250-280; read it before relying on the shape) |
| recorded outside calls | `host.captured_calls[]`: `CapturedCall` fields, plus `input` (inline up to 4,000 characters), `input_blob`, `output_blob`, `output_chars`, `found` |
| reference | `host.reference{kind, status, data}`. Kinds: `code` (`patch_blob`, `files`, `evidence`); `text` (`document`); `claims` (`claims[{claim, citations, central}]`, `document`); `review` (`findings`, `document`). See `spec.Reference`. |
| verification | `host.verification{verdict, model, summary, criteria{name: verdict}, complexity, task_type}`. The criteria's text is in `tr_verifications.findings`. |
| provenance (ours alone) | `tr_draft_jobs`, `tr_verifications` (one per version), `tr_llm_fixes`, `tr_fix_spans` |
| datasets holding it | `dataset_tasks(org_id, dataset_id, task_id)` |

**Blobs.** Patches, histories, long call inputs and call outputs are in the
gateway's blob store (S3 in prod: `<prefix>/<2 hex>/<62 hex>.zst`, zstd; see
`mining/src/tuneloop_mining/blobs.py` and `crates/core/src/blob.rs`). **The
control plane can't read it today.** It reads session documents from Postgres
(`session_blobs`). See open decision 3.

## Target pages

"Now" means the data exists today; "later" means it needs replay runs.

### 1. Datasets list: `/benchmarks`

Keep the sandbox panel. Columns:

| Column | Now / later |
|---|---|
| Dataset | now |
| Status and progress (mining on demand is ours alone) | now |
| Tasks: frozen of `size`, with a task-type mix bar (enterprise `mixBar`, `datasets.ts:108`) | now |
| Spent (labelling plus mining model) | now |
| Created and by whom | now |
| Routing headline | later |
| Models | later |

### 2. Dataset page: `/benchmarks?dataset=<id>`

In order:

1. **Header.** Back link, name, status badge, and facts: frozen of size,
   sessions, spent, created by. Then "On this page" links, and a complexity
   filter (enterprise `onThisPage`, segment control).
2. **Routing**: later. It goes in this position, as in enterprise.
3. **Composition** (now). Type and complexity chips, counted over **frozen
   tasks**, not candidates. Clicking a chip filters the tasks table.
4. **Tasks** (now). One row per frozen task: title, type chip, complexity,
   repo, span (turns, or "a subagent's run"), verdict, frozen date. A row
   opens the task page.
   - Later, per-model score columns attach on the right, which makes it
     enterprise's heatmap (`heatmap`, `task-replay.ts:442`). Lay the table
     out so those columns can be added without reworking it.
5. **Mining** (now, ours alone). Each candidate's path through the pipeline:
   snapshot, draft, verify (pass / fix / drop), fix, then frozen or dropped.
   Show counts per stage, and the drop and failure reasons grouped with
   counts. Expanding a group lists its candidates, each linking to its
   session.
   - This replaces `CandidateTable`.
   - It's the only place drops show without SQL. For example: Codex
     subagents whose task was sent encrypted, a session's files not matching
     its start commit, or a verifier's drop.
6. **Leaderboard, Runs**: later.

### 3. Task page: `/benchmarks?dataset=<id>&task=<tr-id>`

`dataset` is only used for the breadcrumb: a task can be in several
datasets. `task` alone must work too. In enterprise's order:

1. **Header** (now).
   - Breadcrumb: Benchmarks / dataset / Tasks.
   - Title.
   - Chips: type, complexity.
   - Facts: repo · span · frozen date · id.
   - "Open session ↗" → `/sessions?session=<id>`.
   - "On this page" links.
2. **Results** (later). For now, one line: "No replays yet".
3. **Session** (now). The source session, through the existing renderer:
   - scrolled to a "Task starts" divider, with "Task ends" and each later
     user message marked;
   - jump chips for the first message, each follow-up and the end;
   - "Load earlier / later", 20 messages at a time, as enterprise does.

   Events carry `requestId`, and the span names its first and last request,
   so the markers come directly from the document. Enterprise maps turn
   numbers instead.
4. **Reference** (now). By kind:
   - `code`: a GitHub-style diff with diffstat. The patch is a blob, so until
     blobs are readable, show `files` and "patch not shown".
   - `text`: the document, as markdown.
   - `claims`: C1… with a "central" pill and citations.
   - `review`: R1… findings with severity pills.
5. **Sandbox** (now).
   - A checkouts table: repo (with a "task" pill on the task's own), path,
     base commit.
   - The snapshot's provider.
   - "Not in the sandbox", from the snapshot's state.
   - "Recorded outside calls · N": collapsible rows showing kind, turn and the
     input. The output needs blobs.
6. **Verification** (now). Verdict pill, a ✓/✗ pill per criterion, "verified
   by <model>", the summary, and the text of each failed criterion (from
   `tr_verifications.findings`).
7. **Provenance** (now, ours alone). Drafted, then verify (fix), fixed,
   verify (pass), frozen. Each step shows its model, date and tokens; a fix
   shows what it changed. Enterprise's "Proposed organization" (:519) wants
   this on the task page too.

## API

- `GET /api/datasets`: add the frozen count and the type mix.
- `GET /api/datasets/:id`: return frozen `tasks[]` (`dataset_tasks` ⋈
  `tr_tasks` ⋈ `tr_task_titles`, plus verdict and span) and the mining
  progress per candidate.
  - **Don't write the progress logic a second time.** Mining already decides
    where each task stands (`_PROGRESS` and `ended()` in
    `mining/src/tuneloop_mining/db.py`, around line 766).
  - Move that into a SQL view (a gateway migration, listed in `store.rs`
    `MIGRATIONS`) that both the mining worker and the control plane read.
  - Built as migration 039: the view `tr_task_progress` gives each dataset
    task's `stage`, `status`, `ended`, `reasons` and, for a verifier's drop,
    `dropped_by`. The query needs the worker's snapshot, draft and verify
    versions and its limits, and a view takes no parameters. So the worker
    records them in the one-row `tr_mining_versions` as it starts
    (`db.record_versions`; the migration seeds today's). `close_datasets` reads
    `ended` from the view; `_PROGRESS` and `ended()` are gone.
  - One change in behaviour: without a sandbox setup a task now waits, where
    before an organization with no `org_sandbox` row had no tasks and its ready
    datasets closed as done.
- `GET /api/tasks/:id` (new), owners and admins only, as datasets are: the
  `tr_tasks` row, title, datasets holding it, verification findings and
  provenance.
- The session: reuse `GET /api/sessions/:id`, which serves the document the
  drawer renders, and slice it client-side.
- Blobs: see open decision 3.

## Order of work (one PR each)

1. **API and the progress view.** Route tests use
   `control-plane/apps/server/src/routes/harness.ts`. Write the tests first
   and see them fail.
2. **Datasets list and dataset page:** header, Composition, Tasks, Mining.
3. **Task page:** header, Results placeholder, Session (lets the drawer
   render inline with task markers), Reference without the patch, Sandbox,
   Verification, Provenance.
4. **Blob access:** the code patch (diff viewer) and call outputs. Built as
   `GET /internal/blobs/:digest` on the gateway (any sha256, behind the
   validator's token; the gateway cannot scope by organization) and
   `GET /api/tasks/:id/blobs/:digest` on the control plane, which serves only
   digests the task's own rows name.

Later, with replay: Results, heatmap columns, Leaderboard, Runs, Routing.

## Decisions (the user's, 2026-11-02)

1. **Visual style.** Enterprise's structure in the control plane's current
   look (sans-serif on white cards); any restyle is done separately.
2. **Placeholders.** One "No replays yet" line on the task page. Routing,
   Leaderboard and Runs stay off the dataset page until runs exist.
3. **Blob access.** A gateway internal endpoint, `GET /internal/blobs/:key`,
   behind the same derived bearer as `/internal/config/*`. The control plane
   asks only for keys its own organization's rows reference.
4. **Progress view parameters.** A one-row table the worker writes
   (`tr_mining_versions`), rather than versions hard-coded in the view or a
   view that ignores them.

## Verifying it

- Prod has real frozen tasks: `tds-2` (`ds_vwvgaq61w1f61ard`) in organization
  `org_zt33fqtena0xdmde`. Compare a task page against what it stores with
  `kubectl exec -n tuneloop postgres-0 -- psql -U router -d router`.
  **Never exec `router` in the gateway pod.**
- Locally, run the control plane as `control-plane/README.md` says, and use
  its own origin (`http://127.0.0.1:4400`) rather than the Vite dev server's:
  deep links and sign-out break on the latter.
- After PR #103 deploys and the sessions rebuild, Codex auto-review threads
  are no longer candidates, and Codex spawned subagents drop as "task was
  sent encrypted". Both should read clearly in the Mining section.
