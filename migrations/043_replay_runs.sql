-- Task replay's runs and cells (docs/internal/task-replay.md §4, §10): a dataset's
-- frozen tasks run against models, in a harness, by the mining service.
--
-- Gateway ledger, as the other mining tables are: the control plane creates a
-- run and its cells from the Benchmarks tab, and the mining service (`mining/`,
-- Python) claims each cell with a lease and writes what came of it. There is no
-- queue: the cells a run is created with are its queue, and the comparisons
-- queued when its cells end are its judging's. Ratings and routing evidence
-- are recomputed from them once a run's judging ends.

-- A run: the models picked for one dataset, in one harness, with the settings
-- they ran with. Models missing the same tasks share a run, so a run's cells
-- are its models × the tasks they missed.
create table if not exists replay_runs (
    org_id      text        not null,
    id          text        not null,
    -- The dataset it was started from. Its cells serve every dataset that
    -- holds their tasks: a cell is a task, a model and a harness, whichever
    -- dataset asked for it.
    dataset_id  text        not null,
    label       text        not null,
    harness     text        not null check (harness in ('claude-code', 'codex', 'opencode', 'pi')),
    models      text[]      not null,
    -- `{effort, parallel, grader, simulator, environment}`: the candidate's
    -- reasoning effort (null: the model's own), the cells it runs at once, and
    -- the support agents' gateway models.
    settings    jsonb       not null,
    -- Started with "re-run existing cells": its cells ran whatever had run before.
    force       boolean     not null default false,
    -- Cells it was created with.
    cells       integer     not null,
    -- queued → running → judging → done; cancelled; failed when it could not start.
    status      text        not null default 'queued'
                check (status in ('queued', 'running', 'judging', 'done', 'failed', 'cancelled')),
    error       text,
    -- `users.id`, control-plane ledger; no foreign key across the boundary.
    created_by  text        not null,
    created_at  timestamptz not null default now(),
    started_at  timestamptz,
    finished_at timestamptz,
    -- When what it judged was last put into its pools' ratings: when it was
    -- done, or, cancelled while judging, once its last judgment came in. A
    -- resumed run is rated again.
    rated_at    timestamptz,
    primary key (org_id, id),
    foreign key (org_id, dataset_id) references datasets (org_id, id) on delete cascade
);
-- For a database that ran this file before it had the column.
alter table replay_runs add column if not exists rated_at timestamptz;
create index if not exists replay_runs_dataset on replay_runs (org_id, dataset_id, created_at desc);

-- One task run by one model in one harness, and what came of it. The latest
-- graded cell for a (task, model, harness), from any run, is the one every
-- page reads.
create table if not exists replay_cells (
    org_id         text        not null,
    id             text        not null,
    run_id         text        not null,
    task_id        text        not null,
    model          text        not null,
    harness        text        not null,
    -- An `ok` cell with no score is ungraded: shown, left out of counts, and
    -- run again on resume. A cell's error is its result.
    status         text        not null default 'queued'
                   check (status in ('queued', 'running', 'ok', 'error', 'cancelled')),
    score          real,
    verdict        text,
    stopped_reason text,
    seconds        real,
    -- Summed from `requests` by the header each call carries: the candidate's
    -- own calls, the grader's, and the simulated user's and environment
    -- agent's together.
    agent_cost_usd  numeric,
    grade_cost_usd  numeric,
    replay_cost_usd numeric,
    -- The grade's gates and criteria, `[{name, kind, score, weight, passed, detail, informational}]`.
    checks         jsonb       not null default '[]',
    -- The grade, the simulated user's decisions, the environment's log, each
    -- agent run and the settings it ran with.
    detail         jsonb       not null default '{}',
    -- What it keeps in the blob store, by name: `{transcript, patch, …}`.
    blobs          jsonb       not null default '{}',
    error          text,
    attempts       integer     not null default 0,
    claimed_at     timestamptz,
    created_at     timestamptz not null default now(),
    started_at     timestamptz,
    finished_at    timestamptz,
    primary key (org_id, id),
    unique (org_id, run_id, task_id, model, harness),
    foreign key (org_id, run_id) references replay_runs (org_id, id) on delete cascade
);
create index if not exists replay_cells_latest on replay_cells (org_id, task_id, model, harness, created_at desc);
create index if not exists replay_cells_live on replay_cells (org_id, run_id) where status in ('queued', 'running');

-- A task's harness layer (docs/internal/task-replay.md §5.2): its snapshot with the
-- pinned harnesses installed, made once per bundle of harness versions and
-- started by every cell of the task. The row is its own claim, as a snapshot's
-- is: a cell that finds another making it waits its turn.
create table if not exists replay_images (
    org_id       text        not null,
    -- The task snapshot's key (`tr_tasks.sandbox -> snapshot -> key`), which
    -- names its provider, and the harness versions installed on it.
    snapshot_key text        not null,
    bundle       text        not null,
    provider     text        not null,
    status       text        not null check (status in ('running', 'ok', 'failed')),
    ref          text,
    error        text,
    attempts     integer     not null default 0,
    claimed_at   timestamptz,
    created_at   timestamptz not null default now(),
    primary key (org_id, snapshot_key, bundle)
);

-- What a task's cells share, made by its first (docs/internal/task-replay.md §5, §9):
-- its test command and the test baseline at `start`. `version` is the prep
-- code's: a new one makes it again.
create table if not exists replay_task_prep (
    org_id     text        not null,
    task_id    text        not null,
    version    integer     not null,
    test_cmd   text,
    baseline   jsonb,
    created_at timestamptz not null default now(),
    primary key (org_id, task_id, version)
);

-- The environment agent's decisions for a task (`env_agent`), by its own key,
-- which names its version: every model and harness gets the same answer.
create table if not exists replay_env_cache (
    org_id     text        not null,
    task_id    text        not null,
    key        text        not null,
    decision   jsonb       not null,
    created_at timestamptz not null default now(),
    primary key (org_id, task_id, key)
);

-- One judge's verdict on two cells of a task (docs/internal/task-replay.md §6): which
-- side did the task better, per criterion and overall. A side is a model in a
-- harness (`<harness>/<model>`). Queued when a run's cells have all ended,
-- between the latest graded cells on its dataset's tasks, whichever run made
-- them, and claimed with a lease as a cell is. Which side is A is drawn per
-- pair; so is its judge, from the organization's panel.
create table if not exists replay_comparisons (
    org_id        text        not null,
    id            text        not null,
    -- The run whose judging asked for it.
    run_id        text        not null,
    task_id       text        not null,
    cell_a        text        not null,
    cell_b        text        not null,
    side_a        text        not null,
    side_b        text        not null,
    judge_model   text        not null,
    -- The judge's prompt for the rubric, hashed: a changed rule starts new comparisons.
    judge_version text        not null,
    rubric        text,
    status        text        not null default 'queued'
                  check (status in ('queued', 'running', 'ok', 'error', 'cancelled')),
    -- A_clearly | A_slightly | tie | B_slightly | B_clearly
    preference    text,
    -- `{criterion: {preference, evidence}}`, and the judge's few sentences on what decided it.
    criteria      jsonb,
    analysis      text,
    error         text,
    -- Summed from `requests` by the header the judge's calls carry.
    cost_usd      numeric,
    turns         integer,
    -- What it keeps in the blob store, by name: `{session, judge}`.
    blobs         jsonb       not null default '{}',
    attempts      integer     not null default 0,
    claimed_at    timestamptz,
    created_at    timestamptz not null default now(),
    finished_at   timestamptz,
    primary key (org_id, id),
    unique (org_id, cell_a, cell_b, judge_model, judge_version),
    foreign key (org_id, run_id) references replay_runs (org_id, id) on delete cascade
);
create index if not exists replay_comparisons_live on replay_comparisons (org_id, run_id) where status in ('queued', 'running');
create index if not exists replay_comparisons_cells on replay_comparisons (org_id, cell_a, cell_b);

-- A pool's ratings (`pairwise.rate`), appended to: readers take the latest row
-- per (pool, metric, scope). A pool is `dataset:<id>` or `all`; a metric is
-- pairwise, per-cell or combined; a scope is overall, a task type, or
-- `complexity:<level>`.
create table if not exists replay_ratings (
    org_id      text        not null,
    pool        text        not null,
    metric      text        not null,
    scope       text        not null,
    -- `{side: {elo, low, high, wins, ties, losses, score?}}`
    ratings     jsonb       not null,
    comparisons integer     not null,
    tasks       integer     not null,
    method      jsonb       not null,
    computed_at timestamptz not null default now()
);
create index if not exists replay_ratings_latest on replay_ratings (org_id, pool, metric, scope, computed_at desc);

-- A pool's routing evidence (`routing.evidence`), replaced whole each time:
-- per slice of task type, complexity and repo, and per two sides, how far the
-- cheaper (candidate) is behind the dearer (baseline), its spread over
-- resampled tasks, and what each costs per task.
create table if not exists replay_routing (
    org_id      text        not null,
    pool        text        not null,
    slice       jsonb       not null,
    baseline    text        not null,
    candidate   text        not null,
    tasks       integer     not null,
    gap         real        not null,
    quantiles   jsonb       not null,
    parts       jsonb       not null,
    cost        jsonb       not null,
    method      jsonb       not null,
    computed_at timestamptz not null default now()
);
create index if not exists replay_routing_pool on replay_routing (org_id, pool);

-- The organization's judge panel: the gateway models a comparison's judge is
-- drawn from. Null or empty: the mining model alone.
alter table org_sandbox add column if not exists judges text[];
