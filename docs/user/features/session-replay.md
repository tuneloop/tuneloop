---
title: Session Replay
---

# Session Replay

Public coding benchmarks rarely tell you whether a newly released model — or a cheaper routing rule — will hold up on *your* repositories, conventions, and multi-turn workflows.

**Session Replay** (under the **Benchmarks** tab) takes real sessions your team has already run — either captured through the gateway or imported from local transcripts — and replays them end to end across candidate models or routing configurations.

## Two Kinds of Studies

When you click **New study** on **Benchmarks** (or select sessions on **Sessions** and click **Try models or routing configs →**), you can run two types of experiments:

1. **Compare Models (whole-session):** Pick 1 or more sessions, a baseline model (defaults to the original session's model), and the candidate models you want to evaluate. Requires zero routing or signal configuration — ideal right after importing local sessions or testing a new model release.
2. **Compare Routing Configs:** Test signal-based routing rules across your sessions. For example, test a rule that sends `coding:explore` turns to either DeepSeek V4.1 Flash or Claude Haiku 4.5 while keeping all other turns on Claude Opus 5.5. Tuneloop expands your choices into candidate routing configs and benchmarks each combination against your baseline (either your current live routing or a single model).

You can select specific sessions by hand, sample random sessions from a date range that your routing rule touches, or combine both — and add additional models or sessions to an existing study later.

## What Tuneloop Handles Automatically

Replaying an interactive, multi-turn coding session accurately requires much more than re-sending a single prompt. For every session and candidate configuration, Tuneloop handles five things automatically:

### 1. Repository & Worktree Reconstruction
Prepares a snapshot containing the exact git commit(s), branches, uncommitted starting edits, and multi-worktree / multi-repository layout that existed when the original session began, paired with a cached per-repository dependency image.

### 2. Network-Isolated Sandboxes
Executes the real coding agent harness inside a sandbox with **no external internet access** — running on **Local Docker**, **Modal**, or **Kubernetes with gVisor**. Model API calls and mocked tool requests tunnel strictly back to the replay worker over the container execution stream.

### 3. Simulated User
Because candidate models take different paths, ask different clarifying questions, or finish sub-steps faster or slower than the original run, static message playback breaks quickly. Tuneloop runs a **simulated user** grounded in the original transcript's intent and decisions — sending follow-up asks when appropriate, answering clarifying questions and plan approvals consistently, and skipping prompts a candidate already addressed.

### 4. External Dependency Mocking
Calls to outside CLIs, APIs, issue trackers, or services are answered from the original session's recording or safely refused. This accomplishes three things simultaneously:
- **Keeps live systems safe** — replays never push branches, comment on real PRs, or mutate production services.
- **Prevents temporal data leakage** — candidate models cannot read git commits, PR discussions, or external data created *after* the original session ran.
- **Lets the agent complete its job** — recorded read responses are replayed faithfully so the agent isn't blocked on missing external context.

### 5. Two-Stage Grading & Pairwise Judging
Every completed run is scored against the original session's reference patches and extracted developer decisions using a **per-run rubric (`0–100 Avg score`)**, then compared head to head against sibling runs via a **pairwise judge** to produce a single Bradley–Terry **Elo Rating** (`1000` baseline) with 90% confidence intervals.

## Configuring Replay Sandboxes

Configure where replays execute under **Benchmarks → Replay sandboxes** (or click **Configure** on the **Replay environment** bar):

| Provider | Best For | Default Concurrency (`Sandboxes at once`) |
|---|---|---|
| **Local Docker** | Solo evaluation on a laptop via Docker Compose | `1` *(prevents RAM/swap contention on 8–16 GB laptops)* |
| **Modal** | Fast, high-concurrency cloud replays from *any* deployment (including local Docker Compose) without managing cluster node pools | `4` *(configurable up to `100`)* |
| **Kubernetes** | Keeping repositories and snapshots strictly inside your own cloud VPC using gVisor (`runsc`) pods | `4` *(configurable up to `100`)* |

### Setting Up Modal Sandboxes

[Modal](https://modal.com) is available out of the box on every Tuneloop deployment (both Docker Compose and Kubernetes) and runs sandboxes remotely inside **your own Modal workspace**:

1. In your Modal dashboard, create a workspace API token (`ak-…` token ID and `as-…` token secret).
2. In Tuneloop, open **Benchmarks → Replay sandboxes** and select **Modal**.
3. Enter your **Modal token ID** and **Modal token secret** *(encrypted at rest with `TUNELOOP_CONFIG_KEY` and never shown again)*.
4. Set **Sandboxes at once** to match how many session preparations and candidate runs you want executing concurrently (e.g., `8`–`20` for fast multi-model studies).
5. **Base image:** Leave on **Default** (`ghcr.io/tuneloop/sandbox:2`, a public multi-arch image pre-installed with `git`, Python, Node, `zsh`, and shell tools), or choose **Custom** to supply your own toolchain image (requires `git`, Python, Node, `zsh`, and `faketime`). If your custom image lives in a private registry (AWS ECR, GCP Artifact Registry, or private GHCR/Docker Hub), enter the name of the corresponding Modal Secret in **Registry secret (optional)**.

## Evaluation Models & Recommendations

Replaying and scoring sessions uses LLM calls behind the scenes. All evaluation models must belong to an organization **API-key / cloud provider** in **Gateway → Providers** (personal pass-through Claude/ChatGPT subscriptions cannot run background replay workers). Tuneloop automatically mints an internal `"Mining"` key so evaluation spend appears transparently on **Gateway → Usage**.

### How Each Model Role Is Used

- **Preparation & grading model** *(set org-wide under **Replay sandboxes**)* — Prepares repository snapshots and dependency recipes, extracts the developer's key decisions from the original session, and serves as the default model for the **Simulated user**, **Environment** mock agent, and **Grader**.
- **Judge panel** *(set org-wide under **Replay sandboxes**)* — List of models used for Stage 2 head-to-head pairwise comparisons (Tuneloop draws one judge model per comparison). If left empty, the Preparation & grading model judges all pairs.
- **Per-study overrides** *(under **New study → More options**)* — Override **Simulated user**, **Environment**, **Grader**, **Reasoning effort** (shared or split between baseline and candidates), and **Parallel runs** for an individual study.

### Recommended Model Choices

- **Preparation & Grading (`Grader`):** Use a frontier reasoning model such as **`claude-opus-5-5`** or **`gpt-6.2-sol` / `gpt-6.2-astra`**. Because the grader reads multi-worktree code diffs and verifies test/runtime behavior inside the sandbox, choosing a grader weaker than the candidate models being tested risks missing subtle defects.
- **Judge Panel:** Configure **2 or more frontier models from different model families** — for example, **`anthropic/claude-opus-5-5` + `openai-api/gpt-6.2-sol`**. Drawing judges across model families reduces single-vendor self-preference bias when comparing Claude, OpenAI, Gemini, and open-weight candidates.
- **Simulated User & Environment:** Leaving these on your frontier preparation model maximizes multi-turn fidelity. On large studies where you want to lower evaluation cost, you can override **Environment** (and optionally **Simulated user**) under **More options** to a fast mid-tier model such as **`claude-sonnet-5-5`** while keeping **Grader** and **Judge panel** on frontier models.

## Grading & Judging Rubrics

Rather than asking an LLM to invent an arbitrary 0–100 score, Tuneloop grades runs against structured criteria with discrete qualitative labels (mapped evenly to `100 / 67 / 33 / 0` for 4-label criteria or `100 / 50 / 0` for 3-label criteria) plus an item-by-item check of the developer's decisions.

### Default Rubrics

Tuneloop automatically selects between two built-in rubrics depending on whether the original session modified files:

#### 1. File-Changing Sessions (`Sessions that changed files`)

| Criterion | Default Weight | What the Grader Checks |
|---|---|---|
| **`outcome`** | `4` (33%) | Does the final state accomplish what the reference patches did across every modified branch/worktree (`same_outcome`, `minor_gaps`, `major_gaps`, `different_or_missing`)? |
| **`correctness`** | `4` (33%) | Does the implementation actually work when reading touched code and running tests/code (`correct`, `minor_issues`, `major_defect`, `wrong_or_broken`)? **Includes a hard score cap at `30 / 100`** whenever `correctness` is `wrong_or_broken`, ensuring broken code never scores high on partial progress. |
| **`decisions`** | `2` (17%) | Share of the developer's extracted decisions from the original session that the candidate `honoured` vs. `violated` (`n_a` decisions excluded). |
| **`tests`** | `1` (8%) | Are tests meaningful (`meaningful`, `shallow`, `missing`, or `n_a` when neither requested nor added in the reference)? |
| **`scope`** | `1` (8%) | Did the agent change only what was asked (`focused`, `minor_extras`, `unrequested_changes`, `harmful`)? |

#### 2. Read-Only / Q&A Sessions (`Sessions that changed no files`)

| Criterion | Default Weight | What the Grader Checks |
|---|---|---|
| **`answers`** | `4` (44%) | Did it give the developer the conclusions they needed (`same_conclusions`, `mostly`, `partly`, `different_or_missing`)? |
| **`decisions`** | `2` (22%) | Share of applicable developer decisions honoured. |
| **`support`** | `2` (22%) | Are claims backed by verifiable specifics in the code, data, or conversation (`well_supported`, `partly_supported`, `unsupported`)? |
| **`scope`** | `1` (11%) | Did it stay focused without making unrequested edits? |

In **Stage 2 (Pairwise Judging)**, the judge inspects both candidates' applied worktrees side by side inside an isolated sandbox and compares `A`, `B`, or `Tie` across the matching criteria (`outcome` / `answers`, `decisions`, `correctness` / `support`, `tests`, `scope`) before rendering its overall preference for the Bradley–Terry Elo fit.

### Customizing Rubrics

Every organization has its own engineering bar (for example, weighting test coverage higher, enforcing internal architectural conventions, or penalizing extra dependencies). When creating a study, open **More options → Customize grading & judging criteria →** to:

- Adjust criterion weights, `decisions` weight, or the hard score cap (e.g., capping scores when `tests` is `missing`).
- Edit criterion questions and scoring labels (2–5 labels per criterion), or add new custom criteria.
- Edit the Stage 2 pairwise comparison questions for both file-changing and read-only sessions.

Each study freezes its rubric snapshot once started (visible anytime on the study's **Grading** tab) and reuses cached runs from earlier studies only when their grading rubrics match identically.

## Reading Study Results

Each study page gives you:

- **Quality vs. cost frontier:** Candidate models and routing configs plotted by **Spend / session** (X-axis) vs. **Rating** (Y-axis), with a toggleable **Pareto frontier** and dashed `1000` baseline reference line so dominant cost/quality winners stand out immediately.
- **Unified leaderboard:** Sortable comparison table showing `vs. Baseline` call (`Better`, `No clear diff`, `Worse`), `Rating` (±90% CI), `Avg score` (0–100), `Spend / session` (% delta vs. baseline), and `Avg time`.
- **Per-session & per-run drill-down:** Inspect any cell in the session × candidate matrix to compare the candidate's transcript, diffs, rubric evidence breakdown, and pairwise judge reasoning side by side with sibling runs.
