# Mining and replay: what still assumes one corpus

Enterprise's `eval/taskreplay/GENERALIZING.md` (status 2026-10-06) lists
everything in its Task Replay v2 that assumes one team's corpus, machine or
provider. This checks each of its rows against our port (`mining/`, the
gateway's session document, the Benchmarks pages), so the pipeline can run on
any organization's sessions.

Status as of 2026-11-09, at `e65c13c` (after PR #134). Every row was checked by
reading the code; nothing was run. About a third of enterprise's ~75 rows still
apply:

- Most of its **blocks** rows went with the port's design: GitHub App mirrors,
  the sandbox provider interface, every model call through the gateway, the
  organization's signals as the taxonomy, and worker stages over migrations.
- What remains is mostly **quality** heuristics, and many came over unchanged.
  `reach.py` is enterprise's file ("ported unchanged"), and the secret patterns
  in `rules.py` match enterprise's character for character.

Paths are under `mining/src/tuneloop_mining/` unless they start with `crates/`,
`control-plane/`, `deploy/` or `docs/`. Each section lists what still applies,
then the enterprise rows that no longer do. Rows the port added are marked
*(new)*.

Impact tags, as in enterprise's list:

- **blocks**: another organization could not run the stage without changing code.
- **quality**: it runs, but output degrades on a different corpus.
- **tuning**: a threshold set on our data; re-check it on new data.
- **bug**: wrong for every organization, ours included.

## Summary

What blocks another organization:

- **GitHub only.** Repos come from one GitHub App installation per organization.
  Remotes parse only as github.com URLs, and the checkout's remote is always
  github.com. GitLab, Bitbucket and Azure DevOps repos can't be mirrored at all.
- **Bun repos.** `bun.lockb` maps to `bun install` and the image has no bun, and
  a text `bun.lock` falls through to `npm install`. The snapshot is made without
  dependencies, so the repo's tests can't run.

Bugs worth fixing regardless:

1. **A declared repo is dropped.** The gateway takes `x-tuneloop-repo` as
   `owner/name` (its own test sends `tuneloop/tuneloop-router`,
   `crates/core/src/session/git.rs` `declared`). `start.py` `_repo_and_commit`
   passes it through `mirror.repo_of_remote`, which matches only github.com
   URLs. So the declared repo silently becomes None, and lookup falls back to
   the commit, then the folder name.
2. **Patch and notebook writes are missed.** `session.path_of` reads only
   `file_path`, `filePath` and `path`, not the document's `target.paths`. So
   `outside.Files.see` and `replay/grader.py` `written` miss `apply_patch` writes
   (Codex, opencode) and NotebookEdit (`notebook_path`).
3. **The segmenter's model call isn't redacted.** `segment.py` `_ask` sends up to
   4,000 characters of developer text per turn, plus call arguments, and
   `tr_candidates.first_prompt` is stored as is. Every other mining model call
   is redacted.
4. **The mirror doesn't persist.** Fixed by AL-200: the mirrors are on a
   persistent volume (`deploy/k8s/mining.yaml`), and each installed
   organization is synced in the background every `mirror_every_s`
   (`worker.GitHub.keep_synced`), so `mirror.SEEN` records a branch while
   GitHub still has it. Drafting syncs a missing mirror before reading it.
5. **A session that created its repo can't be mined.** The driver supports
   `empty: true`, but `plan.py` always writes `"empty": False`.
6. **Smaller ones:**
   - `outside.Files.scripts` expands `cd ~/x` with the worker's own HOME, not the
     developer's.
   - `BLOB_S3_BUCKET` is optional in `deploy/k8s/mining.yaml`. Without it,
     `blobs.py` falls back to a relative local folder in the pod, which the
     gateway can't read and which is lost on restart.
   - `docs/task-replay.md` §3 says the grader is "the model in a loop the worker
     runs", but the code runs `claude -p` in the sandbox, as §8 says.

## Repos and mirrors

| What | Where | Impact | General version |
|---|---|---|---|
| Repo identity is the `owner/name` string: `github.Repo` has no repo id, and mirrors are keyed by name. After a rename, a session whose remote names the old repo finds no mirror, and snapshots stored under the old name lose theirs. A stale old mirror still on disk is returned and errors, instead of falling back to the commit lookup. Sessions that recorded a commit are found by it. | `github.py` `Repo`; `mirror.py`; `start.py` `_repo_and_commit`; `worker.py` | quality | Key mirrors by the host's repo id |
| Only the start's repo is placed in the sandbox. Other repos a session used count as outside and are not placed. | `plan.py`; `image.py`; `outside.py` | quality for multi-repo sessions | Place every mirrored repo the session touched, each at its own commit |
| With no remote and no commit (opencode, pi), a folder of the cwd must equal a mirrored repo's name, deepest first. A `router-feature` worktree folder doesn't match, and a generic folder name can match the wrong repo. | `start.py` `_repo_and_commit` | quality | The declared repo (bug 1), and folder names learned from other sessions |
| The remote is assumed to be `origin`: `ORIGIN`, `_TRACKING` and `_WORKTREE_BASE = "origin/HEAD"`, and a push to any other remote is not modeled. The offline fetch and push write only `refs/remotes/origin/*`, and the checkout has a single remote, `origin`, set to the mirrored repo. In a fork workflow, the org repo's branches show up as the fork's. | `plan.py`; `driver.py`; `image.py` `build_checkout`; `docs/replay-git-gaps.md` | quality for teams working from forks | List every remote the session used; strip any `<remote>/` prefix |
| The sandbox checkout gets no tags and no `refs/pull/*`: it is fetched with `--no-tags`, with only the start commit and branch tips. The mirror fetches GitHub's `refs/pull/*` but not GitLab's `refs/merge-requests/*`. | `image.py` `build_checkout`; `mirror.py` | quality | Per-host PR refs; the tags the session used |
| No empty-repo base: `start.py` raises when the branch had no commit at the start, and the planner never uses the driver's `empty` mode (bug 5). | `start.py`; `plan.py`; `driver.py` | quality | Use `empty` when the branch had no commit yet |
| *(new)* Submodules and LFS are not handled; this was inferred from the code, not exercised. `fill_mirror` passes `--recurse-submodules=no`, and `build_checkout` sets up neither, so submodule folders come up empty and LFS files as pointers. | `image.py` | quality | Submodules from their own mirrors; LFS through the App's token |

No longer applies:

- **The hand-written registry.** Repos are the organization's GitHub App installation, mirrored per organization (`github.py`, `mirror.py`). A session's repo is found by its remote, then its commit, then its folder name (`start.py`).
- **`IN_SCOPE`, repos placed "beside", `DIR_NAMES`.** There is one checkout, the start's repo, rooted at the recorded cwd's ancestor whose paths exist at the commit (`start.py`).
- **Default branch.** It is read from GitHub's listing into the mirror's HEAD and set as the checkout's `origin/HEAD`. A leftover `or "main"` fallback sits in `image.py`.
- **Fetched history.** The mirror is a `clone --mirror --filter=blob:none` that fetches `refs/pull/*`, and keeps deleted branches' last tips under `mirror.SEEN`.
- **A mirror lost on every deploy (bug 4).** It is on a persistent volume, and synced in the background (AL-200).
- **`git archive`.** The checkout is `git init`, a fetch and a checkout, packed with `tarfile`.
- **Local-path and legacy-registry fallbacks.** A frozen task carries its snapshot ref.

## Developer machines

| What | Where | Impact | General version |
|---|---|---|---|
| Paths are POSIX only, and home folders are only `/Users/<name>` or `/home/<name>`. The home is guessed from the cwd, never recorded, and the two `home_of` functions disagree on `/root`. Fixed root lists appear in several places. | `start.py` `home_of`; `replay/cell.py` `home_of`; `draft.py` `_ABS_PATH`, `_HOME`; `outside.py` `_PATH`; `rules.py` `_CREDENTIAL_FILE`; `replay/hook.py`; `replay/env_agent.py`; `replay/stand_ins.py` | quality; blocks Windows | The home folder and OS recorded with the session (the SessionStart hook can send them) |
| Commands that are read without running them (outside files, script sources, heredoc writes, draft path resolution) use the session's start cwd, or a `cd` at the start of the same command. The driver itself keeps a persistent shell and tracks the cwd. | `outside.py` `Files`, `heredoc_writes`; `draft.py` `_resolve` | quality | Each call's cwd, from the driver's replay |
| `cd ~/x` is expanded with the worker's own HOME (bug 6). | `outside.py` `Files.scripts` | bug | The developer's home |
| Toolchain caches and system folders come from fixed macOS and Linux lists. | `outside.py` `_TOOLCHAIN`; `replay/env_agent.py` `_SYSTEM_DIR`; `replay/stand_ins.py` `_TEMPORARY` | quality | Per-platform defaults plus per-organization additions |
| Read-only shell commands come from a fixed list, and the writer test catches only redirects, `sed -i` and `tee`. On check-only lines, and on lines with an outside part, `awk -i inplace`, `git remote add` and `git branch -D` count as reads, so the whole line is skipped. | `rules.py` `_QUIET`, `_QUIET_GIT`, `_part`; `plan.py` | quality | The same lists, extended per stack |
| *(new)* Every replayed command runs in zsh when the image has it, whatever shell the developer used. | `driver.py` | quality | The shell the session's harness used |
| Lockfiles are ignored in grading by a fixed list, which has no `gradle.lockfile`, `packages.lock.json` or `Package.resolved`. | `replay/files_check.py` `_IGNORE` | quality | A per-ecosystem list plus `linguist-generated` |

No longer applies:

- **Scratch and generated-folder lists.** The driver reads each tree as git would commit it, so the repo's own `.gitignore` decides.
- **Lists of commands that make or rewrite files.** Every replayed line runs in the sandbox, and its effect is read from git.
- **Lockfiles treated as generated in mining.** References are git diffs.
- **Offset-less timestamps read as local time.** The gateway writes UTC with a `Z` (`crates/core/src/time.rs`). `session.py` would still read a string without an offset as the worker's local time, but none reaches it.

## Harnesses (session documents)

Mining reads the gateway's session document, which is rebuilt from captured
requests, not from harness transcript files.

| What | Where | Impact | General version |
|---|---|---|---|
| Machinery strings: one regex, mostly Claude Code's, for every harness on the Messages wire. It exists in five hand copies that already differ: `history.py`'s lacks `<environment_context>`. On the Responses wire, Codex envelopes are moved aside at parse time. | `crates/core/src/turn.rs` `is_synthetic`; `crates/core/src/session/assemble.rs` `is_machinery`; `segment.py` `_SYNTHETIC`; `replay/history.py` `_SYNTHETIC`; `control-plane/packages/store/src/session-doc.ts` `SYNTHETIC_USER_RE` | quality | Adapters flag machinery as they build the document; one list |
| The text history keys on Claude Code's `<task-notification>`, `<bash-input>`/`<bash-stdout>`/`<bash-stderr>`, "This session is being continued…" and `<local-command-stdout>`. Its `isMeta` check never fires, because the document has no `isMeta`. | `replay/history.py` | quality | The same flag |
| `apply_patch` writes are missed outside the checkouts (bug 2). | `session.py` `path_of`; `outside.py` `Files.see`; `replay/grader.py` `written` | bug | Read `target.paths` |
| Whole-file reads: the planner's read checkpoints know only Claude Code's and opencode's numbered formats. pi Reads are skipped as "not a text read", though replay has `_pi_lines`. Codex reads come only through shell, with a 10,000-character guess at the harness's clip. | `session.py` `numbered_lines`; `plan.py`; `replay/file_reads.py` `_pi_lines`, `SHELL_CLIP`, `READ_LIMIT` | quality | One reader per harness's Read format, shared by mining and replay |
| Commits, pulls, pushes and worktrees are read from git's English output. This is wider than in enterprise, since `gitOperation` isn't on the wire. A commit counts only if the mirror holds it. | `plan.py` `_COMMIT_LINE`, `_UPDATING`, `_PUSH_FAILED`, `_TRACKING`, "HEAD is now at", "Preparing worktree" | quality for non-English git locales | Refs from the mirror; output parsing only as a fallback |
| User decisions are read only from Claude Code's `AskUserQuestion` and its result shapes. Codex's `request_user_input` is never read as a decision. | `draft.py` `answers`, `_ANSWERED`, `_LISTED`; `curate.py`; `replay/simulator.py` | quality | A normalized "question to the user" action in the document |
| Nothing drops a stopped subagent run for any harness; it is left to the verifier. | `session.py`; `segment.py` | quality | A normalized subagent outcome |
| Harness worktrees use Claude Code's `EnterWorktree`/`ExitWorktree` names and result text, `isolation: "worktree"` on a spawn, and an `origin/HEAD` base. The driver finds worktrees with `git worktree list`, so the folder layout isn't assumed. | `plan.py` `_CREATED`, `_WORKTREE_BASE`; `session.py` | quality | Worktree events from the adapters |
| *(new)* pi is recognised by the user agent `Anthropic`, so any client on Anthropic's JS SDK is read with pi's tool names, and a pi on another SDK is unknown. `plan._FRESH_SHELL` keys on the same label, and `provider_of` maps only claude-code and codex. | `crates/core/src/session/assemble.rs` `Vocabulary::of`, `provider_of`; `plan.py` `_FRESH_SHELL` | quality | A declared client name |
| *(new)* Claude Code's shell text and tool names sit in shared code: "Shell cwd was reset to", `ReportFindings`, `<tool_use_error>`. | `plan.py` `_CWD_RESET`; `replay/grader.py` `SHOWN_TO_USER` | quality | Per adapter |
| A Codex subagent whose spawn message is encrypted can't be mined (`SpanError`). | `session.py` | quality | None known |

No longer applies:

- **Turn spine.** Turns open where the router's per-request reading says (`crates/core/src/turn.rs`), which `Document.turns` and the segmenter read.
- **File edits.** The gateway's adapters normalize `action` per harness. One `session.edit_pairs`/`applied` reads Claude Code's, opencode's and pi's edits, and `plan` applies patches.
- **Subagent links.** The gateway links every spawn by the id its result names, Codex's `task_name` path, or the prompt.
- **The harness-commands list.**

## Replay and grading

| What | Where | Impact | General version |
|---|---|---|---|
| The grader and the pairwise judge are always Claude Code (`claude -p` in the sandbox), at effort `high`. The grader's $5 and the judge's $8–$32 (scaled by evidence size) are `--max-budget-usd`, priced by Claude Code's own table or its fallback for unknown ids, which can differ from gateway spend. | `replay/grader.py` `EFFORT`, `BUDGET`; `replay/pairwise.py` `budget`; `replay/cell.py` | quality | A spend cap from the gateway's `requests.cost_usd` |
| *(new)* Harness versions are pinned in code for every organization. Every layer installs all four harnesses from the public npm registry, so one failed install fails the layer for all of them. They run on whatever Node major the repo asked for. | `replay/harness.py` `CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `OPENCODE_VERSION`, `PI_VERSION`; `replay/layer.py` | quality | Versions as configuration; a layer per harness |
| Kubernetes's stream is the exec websocket through the API server: every model call's history goes through the cluster's control plane, on a connection held open for hours, and the relay doesn't reconnect. Unmeasured. | `sandbox/kubernetes.py` `KubernetesStream` | quality | The sandbox dialling the worker over the pod network, with the same frames |
| A task replays only on the provider it was frozen on, so switching provider means freezing again. | `replay/cell.py` | quality | Snapshots rebuilt on another provider from the same recipe |
| The outside-program lists are now one `reach.py`, but `hook.py` keeps its own script-extension list and a copy of the environment agent's path regex. | `replay/hook.py` `CODE_FILE`; `replay/env_agent.py` | quality | One list |
| MCP stand-ins offer the recorded names with an open schema. The capture holds each request's real `tools` array, but nothing reads it. | `replay/mcp_stub.py` `tools`; `replay/task.py` | quality for MCP-heavy teams | Freeze the recorded schemas |
| The grader lists outside writes from the normalized `file_write` action, but misses `apply_patch`, NotebookEdit, shell and heredoc writes (bug 2). | `replay/grader.py` `written` | bug | `target.paths`, and shell writes from the driver |
| Rubrics are keyed on `coding:*` and `writing:*`, and other types fall back to implement or answer. The pairwise judge still carries enterprise's `strategy` rubric. | `replay/rubrics.py` `rubric_for`; `replay/pairwise.py` `TASKS`, `pair_rubric`; `replay/score.py` `spec_for` | quality | Per-type rubrics as data |
| Every prompt is in English. | `replay/rubrics.py` `RULES`, `ENVIRONMENT_RULES`; `replay/grader.py`; `replay/simulator.py` `SYSTEM`, `NUDGE`; `replay/env_agent.py`; `replay/history.py` `TEXT_PREAMBLE`; `replay/cell.py` `stamped` | quality | Prompts per language |
| Context windows come from the gateway listing's `max_input_tokens`. Only 5 catalog entries declare it, so most models get `DEFAULT_WINDOW` (200k) or `LONG_WINDOW` (1M). `CHARS_PER_TOKEN = 3` is too high for CJK text, so a history can overflow the window. | `replay/cell.py`; `replay/history.py`; `crates/core/data/providers.json` | quality | Windows declared in the catalog; a token count |
| *(new)* Every Codex candidate gets a copy of the bundled `gpt-5.5` catalog entry. It breaks if a Codex release drops that slug, and gives other models GPT's instructions. | `replay/codex_catalog.py` `REFERENCE` | quality | An entry built from the gateway's model |
| *(new)* `MAX_OUTPUT = 32000` is used for every model in pi and opencode, and `EFFORTS` is declared for every model, relying on the gateway to round. | `replay/harness.py` | quality | Both from the catalog |
| *(new)* The Elo anchor is `ANCHOR = "sonnet"`, matched as a substring, falling back to the first model. | `replay/pairwise.py` `elo` | quality | An organization setting |

No longer applies:

- **Claude Code only.** The candidate runs under Claude Code, Codex, opencode or pi through adapters, all on text history, and freeze takes sessions from any harness.
- **Resuming a session recorded on another CLI version.** Nothing resumes a native session.
- **The Modal sidecar.** `Sandbox.stream` plus a loopback relay, on Docker and Modal.
- **Bedrock, region, models and a price table.** Every call goes through the gateway on the Mining key. Models are chosen per role and checked against the gateway's listing, and cost is summed from `requests.cost_usd`.
- **`HARNESS_HOSTS`.** The cell has no network, and records its real settings.
- **Drift between mining's outside lists and the environment agent's.** Both use `reach.py`.

## Sandbox, image and tests

| What | Where | Impact | General version |
|---|---|---|---|
| Toolchains are fixed: Node 18/20/22/24; Debian's Python 3.11, with nothing reading `.python-version` or `requires-python`; Rust only when `Cargo.toml` is at the root. There is no Go, Ruby, JDK, .NET, PHP, bun or deno. Nested projects are found only by node and python lockfiles, and only the session's own checkout gets installs. | `toolchain.py` `NODE_MAJORS`, `LOCKFILES`; `mining/sandbox-image/Dockerfile`; `image.py` | quality | Toolchains per ecosystem, from the project's declarations |
| Bun: `bun.lockb` maps to `bun install` with no bun in the image, and a text `bun.lock` isn't in `LOCKFILES`, so it falls to `npm install`. A failed install no longer fails the build: the snapshot is made without dependencies, and the failure is kept in its `reasons`. | `toolchain.py`; `image.py` | blocks Bun repos' tests | The package manager the lockfile or `packageManager` names |
| Go and Ruby: a verifier-named command that can't run is dropped with its reason. But `go mod download` fails silently, Ruby gets no install at all, and tasks frozen before freeze v3 still get a guessed `go test ./...` or `bundle exec rspec`. The grader is told the repo's tests ran whenever any test's exit file exists. | `toolchain.py`; `replay/prep.py`; `replay/cell.py`; `replay/rubrics.py` | quality | No test command without its toolchain |
| No services are started. The verifier drops commands that need one, and keeps a suite that only partly needs one with its passing subset, so tests that need a database give no signal. | `verify_agent.py` | quality | Start the services a repo's tests declare |
| Python: the runner is whatever the verifier reads from CI or scripts, but the fallback is pytest only. `pip install -r requirements.txt` and `-e .` install no extras and no `requirements-dev`. | `replay/prep.py`; `toolchain.py` | quality | Install test extras; detect the runner |
| JUnit comes only from a verifier-named command that writes `$TR_JUNIT` (the prompt shows pytest and vitest only); the fallback is vitest and mocha, and cargo is read by exit code. Classnames are matched to a path or basename as vitest writes them, so pytest, mocha, Java and jest-junit never match. Fail-on-base then reads "none appear in the suite report", and a red own test goes unseen. `_unloadable` assumes vitest's shape. | `replay/tests_check.py` `_own_tests_failing`, `_own_tests_pass`, `_unloadable`; `replay/prep.py`; `verify_agent.py` | quality | Per-runner report adapters that map results to files |
| AL-199 widened which files count as tests, but `FooTest.java`/`.kt` outside `test/`, `androidTest/`, `commonTest/`, `.UnitTests/` and `*.cy.ts` are still missed. Fail-on-base appends file paths to the command, which breaks `go test ./...`, `cargo test` and `make test`. | `replay/files_check.py` `TEST_PATH`; `replay/verifier.py` | quality | Per-ecosystem globs; a per-runner "run these files" form |
| *(new)* Scripts assume a GNU userland: `base64 -w0`, `stat -c`, `grep -lzx` on `/proc/*/environ`. | `replay/grader.py`; `replay/harness.py` | quality for non-Debian images | Portable forms |
| *(new)* Images resolve for linux/amd64 only, so arm64 nodes fail. Only ECR signs in through ambient IAM; any other registry needs a static user and password. The runtime class defaults to gVisor, and the default base image is `ghcr.io/tuneloop/sandbox:2`. | `sandbox/registry.py`; `sandbox/__init__.py`; `worker.py` | quality | Per-platform images; registry auth per provider |

No longer applies: nothing in this section entirely. Since freeze v3, the
verifier names a test command per project, which narrows the Go, Ruby and
Python rows.

## Taxonomy and English-language heuristics

| What | Where | Impact | General version |
|---|---|---|---|
| Behaviour is keyed on the seed type names: `CODE_TYPES = {"coding:implement", "coding:testing"}`, `curate.reference_kind`, `rubric_for`, `spec_for`, `pair_rubric`. | `snapshot.py`; `draft.py`; `verify.py`; `worker.py`; `curate.py`; `replay/rubrics.py`; `replay/score.py`; `replay/pairwise.py` | blocks a taxonomy that renames these | A per-type config: reference kind, grading |
| Whether an MCP tool wrote is decided by English verbs in its name where the rules settle it; a model settles the rest. | `reach.py` `WRITE_HINT`; `outside.py` `_READ_VERBS`, `_WRITE_VERBS` | quality for non-English tool names | The model for every unsettled call |
| The leakage shingles are ASCII words (`[a-z0-9_]+`). A reference with fewer than 5 shingles passes as too short to scan, and accented Latin text is split mid-word. Citation identifiers are ASCII too. | `verify.py` `_grams`, `_IDENT` | quality for non-English | Unicode word or character n-grams |
| Prompts name our environment (`~/.tuneloop`, `~/.tuneloop/tuneloop.sqlite`, Jira), and all are in English. | `outside.py` `SYSTEM`, `WRITE_SYSTEM`; `verify_agent.py`; `replay/env_agent.py`; `replay/rubrics.py` | quality | Examples from the organization's observed systems |
| *(new)* The segmenter's prompt is English and can't be overridden per organization, unlike the classifier's. | `segment.py` `SYSTEM`, `INSTRUCTIONS` | quality | An organization template, as the classifier has |
| *(new)* Signal values must be ASCII, so an organization can't name task types in a non-Latin script. | `crates/core/src/signal.rs` `is_value` | blocks non-Latin type names | Unicode values |

No longer applies:

- **Our team's task types.** Types are the organization's signals, and the seed has no `strategy` or `model_training`. The segmenter types only from the organization's declared values, and the verifier's type rating is recorded, not adopted.
- **Prefilter drops, returning-turn attachment, report columns and legacy scorers.**
- **The non-ASCII approval bug.** No `isApproval` exists anywhere: the classifier sends any non-empty ask, and its truncation counts characters.
- **The approval, context-load, "PR #N" and `--stat` regexes.**

## Outside systems

`reach.py` is enterprise's file, so every row here still applies, except where a row says otherwise.

| What | Where | Impact | General version |
|---|---|---|---|
| *(AL-236)* The network-binary list is a fixed seed, and grows per organization by what classify-calls names (`db.org_programs`), but MCP `node_repl` counts as local. Unwrapping removes only `VAR=`, `sudo`, `env`, `time`, `exec`, `npx`, `uvx` and the words that open a loop's or a condition's body (`do`, `then`, `if`, `while`, …), so `timeout 30 curl`, `bunx`, `nohup`, `xargs`, `nice`, `bash -c` and `sh -c` hide the program. A flag after a wrapper breaks it too: in `sudo -u postgres psql` the program read is `-u`. `rules._RUNNERS` unwraps more, but only to detect checks. The environment agent has the same gap: a candidate's `timeout 10 psql` gets no target, so it runs and fails offline instead of being matched to its recording. | `reach.py` `NETWORK_BINARIES`, `binaries`; `rules.py` `_MCP_LOCAL`, `_RUNNERS`; `replay/env_agent.py` `request_targets` | quality | One unwrapper |
| *(AL-236)* The model pass sees calls that run code, name a home path, or run a program the rules don't know (`bq`, `snowsql`, `vault`), which it names for the organization's list. What counts as known is a fixed list of this machine's own (`reach.LOCAL_PROGRAMS`), and a program the model found local is asked about again in every call. `INTERPRETERS` has no bash, sh, zsh or java, and `RUNNERS` has no mvn, gradle, dotnet or make. `./probe.py` isn't counted as running code. `TOOLING` is searched over the whole line, so `python3 seed.py && pytest` isn't code, and tests that hit a database are skipped. | `outside.py` `candidates`, `unknown_programs`; `reach.py` `LOCAL_PROGRAMS`, `INTERPRETERS`, `RUNNERS`, `TOOLING`, `runs_code` | quality | Remember the programs found local per organization; per-stack defaults |
| Whether a call wrote is decided by fixed rules: MCP verbs, `_CLEAR_READ` (gh, kubectl, aws, helm), curl and `gh api` sends. A model settles the rest. | `outside.py` `_settled_part`, `_CLEAR_READ`; `tr_call_writes` | quality | The same lists, extended per organization |
| docker, compose and sqlite3 count as local. `MIGRATION` has no `manage.py migrate`, flyway, liquibase, sqlx, diesel, goose or drizzle-kit. Every remote git command is kind `github`, whatever the remote. MCP servers map to github or jira by substring. | `reach.py` `LOCAL_HOST`, `MIGRATION`, `GIT_REMOTE`; `replay/env_agent.py` | quality | The git host from the remote |
| Registry lookups cover only npm, pnpm, yarn, bun, pip, cargo and gem. | `reach.py` `REGISTRY` | quality | The same, extended |
| Playback windows are per kind: a write to any database withholds reads of every database, and the same holds for clusters, HTTP hosts and `github` (a GitLab push included). Hosts are already parsed, but only to decide local or remote. MCP calls are scoped per server, and outside files per path. | `draft.py` `_scope`, `_overlap`; `reach.py` | quality, worse with several databases or clusters | Scope by host, database or kube context |

## Credentials and privacy

| What | Where | Impact | General version |
|---|---|---|---|
| The secret patterns are enterprise's list verbatim. They miss `glpat-`, `sk_live_`, JWTs, passwords in URLs, gcloud/az/vault, `kubectl get secret` and `.git-credentials`. Every redaction is only as good as this list. | `rules.py` `SECRET_NAME`, `SECRET_TEXT`, `_CREDENTIAL_FILE`, `_ASKS_FOR_TOKENS` | quality (security) | A maintained secret-scanner rule set plus per-organization patterns |
| Not redacted: the segmenter's model call and `tr_candidates.first_prompt` (bug 3); `router labels`' classifier calls, which see what live routing sees; and the candidate's rebuilt session as the grader and simulator read it. | `segment.py` `_ask`; `db.py`; `crates/` | quality (security) | Redact before every model call and every stored blob |

No longer applies: redaction now covers the history and session slices,
recorded call inputs, outputs and script sources, the first message, replay
script and final answer, and every replayed step, so files the session wrote
reach the sandbox redacted. It also covers the prompts of curate, verify,
outside and fix.

## Git hosting

| What | Where | Impact | General version |
|---|---|---|---|
| GitHub only. The API host is a constant whose comment calls it a setting, but nothing passes one. Remotes parse only as github.com, the checkout's remote is always `https://github.com/<repo>.git`, and draft flags github.com PR links as input issues. The control plane has `GITHUB_WEB`/`GITHUB_API` too. There is one App per organization, and a private App installs only on its owner, so a team whose repos span two GitHub orgs can mirror only one. | `github.py` `API`, `app_for`; `mirror.py` `repo_of_remote`; `image.py` `build_checkout`; `draft.py` `input_issues`; `control-plane/packages/store/src/github.ts` | blocks GitLab, Bitbucket and Azure DevOps | A git-host interface; host-aware remote parsing that keeps the full namespace |

No longer applies: the `gh` CLI (the App's REST calls replace it), review
sizing, and placing a review at the PR head. `gh pr checkout` replays as
`true`, and a PR head is still reachable through the mirror's `refs/pull/*`.

## Thresholds tuned on our data

All **tuning**. Carried from enterprise:

| What | Where |
|---|---|
| Mining clips: curate's 6,000 / 5,000 characters, 25 tool lines, 40,000-character file clip, `MAX_RENDER = 500_000` and fallback `SMALL = (2000, 1500, 8)`; `REPLY_CLIP = 2000`; the verifier's 3,000 / 2,500 render and 80 listed calls; classify-calls `BATCH = 10` and 6,000 / 8,000 / 2,500; write judging in batches of 20 with a 1,500-character output; the fixer's `WINDOW = 200_000`; staged files up to `MAX_FILE = 2_000_000` | `curate.py`; `draft.py`; `verify_agent.py`; `outside.py`; `fix.py`; `driver.py` |
| Verification: leakage 8-grams at 0.5 / 0.15, with fewer than 5 shingles passing; a fix asked for above 0.5 unresolved citations; `MAX_ROUNDS = 2`; 2 per session, for reused tasks only | `verify.py`; `fix.py`; `control-plane/apps/server/src/web/src/lib/spread.ts` |
| Replay: `MAX_RUNS = 8`, 30 min per run, `SANDBOX_S` 3 h, 2 CPUs and 8 GB; the grader's $5, 250k of history and 6,000-character outside clip; the simulator's 2,000; the environment agent's 30k per recording and 150k in all; text-history cuts 6,000 / 2,000 / 500 | `replay/cell.py`; `sandbox/base.py`; `replay/grader.py`; `replay/simulator.py`; `replay/env_agent.py`; `replay/history.py` |
| Clock skew: one hour, as `SKEW = 3600` and the landing window's start | `plan.py`; `snapshot.py` |

New in the port:

| What | Where |
|---|---|
| Start-commit search: `ANCHOR_DAYS = 120`, `SKEW = 3600`, `MAX_COMMITS = 4000` | `plan.py` |
| Landing gate: `LANDING_DAYS = 14`, `MIN_KEPT = 0.7`, `MIN_LINES = 10`, the first 200 files | `snapshot.py` |
| Segmenter: `PROMPT_CHARS = 500`, `MAX_RENDER = 420_000`, `TIERS` | `segment.py` |
| Verifier: `MAX_TURNS = 60`, `COMMAND_S = 120`, `MAX_TESTS = 6`, `OUTPUT_CLIP = 20_000`, `RECORDED_CLIP = 100_000`; a 2 h lease. Nothing in dollars replaced enterprise's $10. | `verify_agent.py`; `db.py` |
| Replay: `TEST_S = 600`, the verifier's `TIMEOUT_S = 600`, `COPY_S = 600`, `COMPACT_AT = 0.8`; the grader's 40 min and `TRACE_MAX = 150_000`; the judge's $8 per 500,000 evidence characters (min $8, max $32), 50 min and `PRIOR = 1.0`; `MIN_TASKS = 10` per routing slice | `replay/tests_check.py`; `replay/verifier.py`; `replay/prep.py`; `replay/cell.py`; `replay/grader.py`; `replay/pairwise.py`; `replay/routing.py` |
| Mining: `OVERSAMPLE = 2.5`, `MAX_OVERSAMPLE = 10`; at most 4 drafts and 4 fixes per organization; a 256 KiB cap per file in the leakage scan; `INLINE = 4000` | `mine.py`; `db.py`; `worker.py`; `freeze.py` |

No longer applies: commit attribution (`reference.py` wasn't ported), the
overlay's day and the 120 s skew, review sizing, returning-turn attachment and
chore folding (a model segmenter replaced them), 30 tasks per type, the $10 per
verification, and the classifier's text limits as a mirror (they live only in
`crates/core/src/classify.rs`).

## Infrastructure

| What | Where | Impact | General version |
|---|---|---|---|
| Clocks: commit time is still a filter (a commit at most `SKEW` after the read it explains; the landing window), and calls are split into before the task and the task by timestamp alone. Enterprise's fallback for imported sessions whose turns share one timestamp is gone, so such a session puts every call in the task. | `plan.py`; `snapshot.py`; `session.py` | quality | Prefer transcript evidence; record clock skew per session |
| The blob store falls back to a local folder in the pod (bug 6). | `deploy/k8s/mining.yaml`; `blobs.py` | bug | Require the bucket |
| *(new)* The object store is S3 or a local folder, in mining and in the gateway. There is no GCS or Azure backend. | `blobs.py`; `crates/core/src/blob.rs` | blocks other clouds' storage | A blob backend per cloud |
| *(new)* The deploy files hard-code one AWS account's ECR, an ACM certificate, the region, the profile and the kube context. Fixed: `deploy/k8s` is a base naming no cluster, each cluster an overlay (`deploy/clusters/<name>`), and `deploy.sh --cluster` (deploy/aws/README.md sets one up from nothing). Still AWS-only: ECR, the ALB Ingresses, IRSA. | `deploy/k8s/*.yaml`; `deploy/deploy.sh` | blocks another cloud's deploy | An overlay per cloud |

No longer applies:

- **Local Postgres from a dump.** Tables are gateway migrations, listed in `crates/core/src/store.rs` and applied by the `router migrate` init container, and every row carries `org_id`.
- **One machine.** Stages are leased rows the worker claims, artifacts go to the blob store, nothing loads a `.env`, and the `claude` CLI runs only inside sandboxes.
- **Bedrock and a price table.** Calls go to the gateway with the organization's `mining_model` on the Mining key.
- **Not ported:** the classifier re-run, the v11 comparison UI and the legacy pipeline.
