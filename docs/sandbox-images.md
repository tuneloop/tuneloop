# Sandbox images

Status (2026-11-18): AL-284 (the harnesses as one image, mounted into each
run), AL-285 (Docker saves images with BuildKit, one at a time per engine)
and AL-283 (an image per organization, written by an agent) are built
([Order of work](#order-of-work)).

## Why

Every session's snapshot installs its repo's toolchains and dependencies
from nothing (`toolchain.installs`), and every session's first run installs
all four harnesses on top of that snapshot (`replay/layer.py`). Study
deepseek-luna-sol (local compose, 2026-11-17), one Rust, Node and Python repo:

- Rust stable with `profile = "default"`: about 1.4 GB unpacked and about
  5.5 minutes, in every session's snapshot.
- Session snapshots took 1398 s and 1381 s, a large share of that the save
  (AL-285).
- Session d3e45c79's harness layer added 1.88 GB, and its run spent more than
  20 minutes in setup.

`toolchain.py`'s rules are a short hand-written list, and already miss common
cases: `bun.lock` (only `bun.lockb` is read, and bun isn't in the image); Go
(read, but the image has no Go); a second package manager at a repo's root
(`package.json` plus `pyproject.toml` installs JS only); a nested project with
no lockfile; `devcontainer.json`, `mise.toml`, `.tool-versions`,
`packageManager`, CI setup actions, system packages. Those are the test cases
for what replaces them.

## The images

An example organization, used through this doc:

| Repo | Toolchain (default branch) | Dependencies | Catch |
|---|---|---|---|
| `engine` | Rust 1.98 (`rust-toolchain.toml`, profile default) | Cargo.lock, `protoc` | older commits pin 1.95 |
| `api` | Go 1.24 | go.sum | |
| `web` | Node 20 (`.nvmrc`), pnpm 9 | pnpm-lock.yaml | |
| `tools` | Node 22 (`engines.node`), bun | bun.lock, plus `py/pyproject.toml` | two package managers |
| `ml` | Python 3.12 (`.python-version`) | uv.lock | |

```
base ─► org image ─► session snapshot ─► run sandbox
                                          ▲ mounted, read-only
harness image ────────────────────────────┘
```

| Image | Built from | Holds | Built when | Keyed on |
|---|---|---|---|---|
| **Base** (`ghcr.io/tuneloop/sandbox:<n>`, or the organization's own) | `node:22-bookworm` | the OS, git, python3, zsh, faketime, uv, corepack, rustup with no toolchain | by CI, public, for amd64 and arm64, once `<n>` is new (AL-280); `docker-compose.build.yml` builds it locally | its tag |
| **Org image** (AL-283) | the base | the recipe's `Dockerfile`: every toolchain the repos ask for, side by side (Rust 1.98, Go 1.24, Node 20 and 22, bun, Python 3.12), system packages (`protoc`), caches warmed from each default branch's lockfile. No checkouts | when the organization's repos change, or its recipe does ([When](#when-the-org-image-is-built)) | the base's reference and the recipe version |
| **Harness image** (AL-284) | `replay/harness.Dockerfile` | a Node of its own, Claude Code, Codex, opencode and ripgrep, pi, and wrappers in `/opt/tuneloop/bin` | by CI, public, once per bundle (AL-288); pulled, or built when the pull fails, once per organization, provider and bundle, when a study starts | the bundle (`harness_image.bundle()`) |
| **Session snapshot** (today's) | the org image | the session's checkouts at its start, history as it stood then, and each repo's install script run at that commit: `node_modules`, `.venv`, the cargo and Go downloads, a toolchain the org image lacks | in a study's prep, once per session | the org image's reference, the checkouts and commits, the install scripts |

Not images: a **run's sandbox** starts from the session snapshot with the
harness image mounted. The **harness layer** per session (`replay/layer.py`)
is gone. The **agent's sandbox** and the **check's sandboxes** are never
saved.

**Where versions that conflict are settled.** The org image holds every
version any repo asks for, side by side (both Node majors under `n`, several
Rust toolchains under rustup, several Pythons under uv). A session snapshot
picks one set, for one commit: each repo's script reads the version from that
commit's own files (`rustup toolchain install`, `n auto`, `uv sync`), and the
repo the session started in has its script run last, as `session_snapshot`
already orders them, so its toolchain is the one left selected. A toolchain the
org image lacks (Rust 1.95 for an old `engine` commit) is installed in that
session's snapshot only: one session pays for it, and it says the recipe is
going stale.

## The recipe

An organization's recipe is two kinds of file, and versioned.

**A `Dockerfile` for the org image**, a step per need, each with a comment
saying which repo asked and why:

```dockerfile
# syntax=docker/dockerfile:1
ARG BASE
FROM ${BASE}

# engine: rust-toolchain.toml asks for 1.98, profile default
RUN rustup toolchain install 1.98 --profile minimal -c rustfmt -c clippy
# engine: build.rs calls protoc
RUN apt-get update && apt-get install -y protobuf-compiler && rm -rf /var/lib/apt/lists/*
# api: go.mod asks for go 1.24
RUN curl -fsSL https://go.dev/dl/go1.24.4.linux-$(dpkg --print-architecture).tar.gz | tar -C /usr/local -xz
ENV PATH=/usr/local/go/bin:$PATH
# web: .nvmrc 20; tools: engines.node >=22
RUN npm i -g n && n 20 && n 22
# tools: bun.lock
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
# ml: .python-version 3.12
RUN uv python install 3.12
# engine: warm the cargo registry from its default branch's lockfile
RUN --mount=type=bind,from=engine,target=/w cd /w && cargo fetch --locked
```

- `FROM` is always the sandbox setup's base image (`BASE`, filled in by the
  build), so the base image setting keeps one meaning.
- Each repo is a named build context at the commit the recipe was written
  from (`read_at`), so a step can read its files without copying them into a
  layer.
- A new repo appends its block. A build reuses every step above it.
- `CMD` and `ENTRYPOINT` mean nothing (a sandbox runs `sleep`). `USER` other
  than root is refused on save: sandboxes run as root. `COPY` has only the
  repos' contexts to copy from.

**An install script per repo** (`installs/<repo>.sh`), run from the
checkout's root at the session's commit, in every session snapshot. These
replace `toolchain.installs`:

```sh
# installs/web.sh
n auto                       # this commit's .nvmrc
corepack enable pnpm
pnpm install --frozen-lockfile || pnpm install --no-frozen-lockfile
```

```sh
# installs/tools.sh
n auto && { bun install --frozen-lockfile || bun install; }
( cd py && { uv sync --frozen || uv sync; } ) || echo "[install] py failed"
```

A script reads versions from the commit's own files wherever its tool can, so
an old commit gets its own toolchain and lockfile. A script fails as a whole,
so a nested project's failure is kept from stopping the rest with `|| echo`, as
`toolchain.installs` does today.

**A version's record**, beside the files and not edited: who wrote it (the
agent or a person), `read_at` per repo, the base's reference it was built on,
the built image's reference, each repo's check (passed or failed, with its
log's end), the agent's notes, and its status (building, checking, ready,
failed).

**Edits.** The sandbox setup page shows the current version's files and its
history. A save is a new version, built and checked as the agent's is, and
becomes the one preps use only once its checks pass. The next new repo has the
agent append to it.

**Building it is the provider's:**

- **Docker:** BuildKit, as it builds session snapshots and the harness image
  already ([Saving images on Docker](#saving-images-on-docker-al-285)), with
  the repos as named build contexts.
- **Modal:** `Image.from_dockerfile`. Unchecked: whether it takes named build
  contexts. If not, a cache-warming step copies only the lockfiles and
  manifests it needs.
- **Kubernetes:** no builder in the cluster. Either a subset (`ARG`, `ENV`,
  `RUN`, `WORKDIR`) run as exec and snapshot, or a BuildKit service. Waits
  with Kubernetes replays, which aren't built (`kubernetes.py`'s `stream`).

## When the org image is built

A prerequisite is the sandbox setup (provider, mining model, the base image if
the organization has its own). Then the repos arrive by either path: an import
that sent repo bundles, or a GitHub App whose repos the mirror syncs.

**The repos it covers are the ones sessions worked in**, not the mirror's.
The App's mirror holds every repo the installation reaches (`GitHub.sync`
lists them all), which can be hundreds nobody works in. So a repo joins the set
when a session brings it: `sessions.repo` for a captured session (the
rebuild's `owner/name`), once its mirror has it; and every repo an import sent
(`repo_bundles`), once taken into its mirror. An import's repos include the
ones its sessions only read, whose installs a session snapshot also runs.

**A periodic comparison, not events** (`recipe_job.py`, built 2026-11-18). A
thread of the mining worker's own looks every 30 s at each organization with a
sandbox setup and a mining model, on a provider that can run the agent (Docker,
Modal). It compares the repos above with those a request has asked for or a
version has a script for, and asks the agent for the missing ones once none
has come for 2 minutes, or the first has waited an hour. An import sends its
repos over a minute or so, and its first may be any of them, so the agent
writes for the whole batch in one run (the user's call). Nothing has to be
wired up from the control plane, the gateway or the sync, and a missed event
can't leave a repo out. A repo asked for once is not asked for again.

Also built: when the sandbox setup is saved with another base image or
provider; when a recipe is edited; from a button on the page. Not on new
commits.

**One agent run at a time per organization** (`recipe_requests`). A run under
way finishes; if the set changed meanwhile, the next pass asks for the rest.

**Off a study's path.** The agent runs on its own thread, never a prep's, and
nothing on a study's path waits for it or for a version's build (the user's
call, 2026-11-18): a prep uses the latest version that is ready when it runs,
and with none, the base image and today's rules. A first study then runs at
today's speed; the org image speeds up the preps after it. A session already
prepped keeps its prep, made on the rules, for every study that runs it.

**A rebuild costs lazily.** The org image's reference is part of each session
snapshot's key, but a study already prepped keeps its snapshots; a session
makes a new one only when it is next prepped.

## The agent

Claude Code (`claude -p`) in a sandbox, as the grader runs
(`replay/grader.py`).

**Its sandbox:**

- Starts from the base image, or from the current org image when it appends,
  so the steps already written are in place.
- **No network** (the user's call, 2026-11-18): no other step of the pipeline
  runs a model's commands with the network and the repos beside it. It tries
  no install; the host's build and checks are its test runs.
- `/repos/<name>`: each repo it writes for, at its default branch's tip,
  built from the mirror as a session's checkout is (`image.build_checkout`), so
  no GitHub token enters. When it appends, only the new repos.
- `/recipe/`: the current `Dockerfile` and `installs/*.sh` (empty the first
  time), which it edits in place.
- Claude Code from the harness image (AL-284), on its own Node.
- Its model calls go through the relay (`replay/relay.py`) on the Mining key,
  on the organization's mining model. The key stays out of the sandbox, which
  matters more here: installs run the repos' own code (`postinstall`,
  `build.rs`).

**What it does:** reads each repo's lockfiles and manifests, version files,
`devcontainer.json`, CI workflows (the versions in `setup-*` actions),
Dockerfiles and README, with `toolchain.installs()`'s output in its prompt as
a starting point, and runs what the image already has (`rustc --version`) to
see what it lacks; writes the `Dockerfile`'s steps and each repo's script. It
answers in a schema
(`--json-schema`): per repo, done or blocked, and notes for the person ("needs
a private npm registry token", "its tests need Postgres, not installed"). Its
files come back by `get_tar /recipe`.

**The check, on the host** (`recipe.py`). The host builds the `Dockerfile`
with the provider, then for each repo starts a fresh sandbox from the result,
with the network, and runs that repo's script at `read_at`. Every repo is run,
the new and the old: a new step can break an old repo (another `rustup
default`, a Node switch). A failure goes back to the agent as a new run, with
the version it wrote and what failed (no sandbox is kept while a build runs);
after 3 rounds it waits for a person, with the agent's notes.

**Limits:** the grader's (`--max-budget-usd`), and about 45 minutes.

## A dev image that already has everything

An organization may name a mature dev image of its own as the base. The agent
still runs: the install scripts are needed whatever the image holds (it holds
toolchains, not each commit's dependencies), and a dev image often lacks what
the replay driver needs (`faketime`, `zsh`).

**It short-circuits.** It first tests, in its sandbox from the base, what each
repo needs (`rustc` against `rust-toolchain.toml`, `go version` against
`go.mod`, `node` against `.nvmrc`) and the driver's tools. When nothing is
missing it writes no steps: the `Dockerfile` is `ARG BASE` and `FROM ${BASE}`
alone.

- **No build and no check** (the user's call, 2026-11-18): a version that
  changes nothing in the image is ready at once, its image the base itself
  (`recipe.changes_the_image`), whoever saved it.
- **The backstop is the first session snapshot of each repo,** which runs the
  script at a real commit and already records failed steps. (Sending that
  repo back to the agent from there, and showing it on the page, is not built.)

When the dev image covers some repos and not others, the agent writes only the
missing steps, and the build and check run as usual. There is no setting to
skip the agent.

## The harness image (AL-284)

Built 2026-11-18. One image per organization, provider and bundle of harness
versions (`replay/harness_image.py`):

- **What it holds**, under `/opt/tuneloop`: a Node of its own (`node/`, 24.22.3
  LTS), the four harnesses at their pinned versions (`pkg/`: Claude Code, Codex,
  opencode with ripgrep, pi; the versions in `replay/harness.py`, the latest of
  each on 2026-11-18), and a wrapper per command (`bin/`) that runs it on that
  Node, plus `rg`.
- **Built from `replay/harness.Dockerfile`**, the versions passed as build
  arguments, with no build context. Its last stage is the folder alone, so
  mounting the whole image gives `/opt/tuneloop`.
- **Published (AL-288)** by CI (`.github/workflows/images.yml`), public, for
  linux/amd64 and linux/arm64, as `ghcr.io/tuneloop/harness:<tag>`, the tag
  the first 12 hex digits of the bundle's sha256 (`harness_image.published()`).
  A Docker organization pulls it (`DockerProvider.pull`) and builds it with its
  provider (`Provider.build`) only when the pull fails: offline, or pins nobody
  has published, as on a change not yet merged. So the build is off the first
  study's path (4m13s in the 2026-11-18 run, holding the engine's save lock),
  and every install on the same pins runs the same bytes: a build resolves each
  harness's own dependencies on the day it runs, since `npm install -g
  <pkg>@<version>` pins only the top package. A Modal organization still
  builds its own, in its own workspace: whether an `Image.from_registry` image
  mounts with `Sandbox.mount_image` is unchecked.
- **Made when a study starts** (`harness_image.prebuild`): a thread of the
  replay worker's own looks every 30 s for organizations with a study that is
  picking or prepping its sessions and no image of the current bundle, and
  builds theirs, so it is ready by the time the sessions are prepped (their
  snapshots took 20+ minutes in the 2026-11-17 run, the image's build 25).
- **Claimed like a session snapshot** (`harness_images`, migration 064): one
  worker builds it, whether that thread or a run that found none, and a run
  that finds another worker building it is handed back to wait. A build
  counts against the organization's sandbox cap while it runs. Its bundle names every version and the
  Dockerfile's digest, so a bump, or a change to how it installs them, is a new
  image; nothing else is remade.

Not in the base or the org image: either's reference is in every session
snapshot's key, so each harness bump would make every snapshot again.

**Mounted read-only into each sandbox that runs a harness** (a run's cell and
its grader, a study's judge; the recipe agent's, when it is built), at
`/opt/tuneloop`, and `/opt/tuneloop/bin/*` linked into `/usr/local/bin`, where
`npm install -g` put the harnesses before, so every command that names one
finds it on any PATH an image sets (`harness_image.start`):

- Docker: an image mount (`--mount type=image`, Docker 28 and later).
- Modal: `Sandbox.mount_image`, once the sandbox is up. Unchecked on Modal
  itself: whether its Dockerfile builder takes a last stage `FROM scratch`.
- Kubernetes: refused, for builds and mounts alike, as Kubernetes runs no
  replays yet (image volumes, or an init container that copies it in, later).

Only the wrappers go on PATH, never the harness's `node`, so a candidate's
`npm test` runs on the Node the repo's script selected.

**What went away:** the layer per session and bundle (`replay/layer.py`,
`db.claim_layer`) and its save, 1.88 GB for one session in the 2026-11-17
run; a harness bump making every session's layer again; harnesses running on
whatever Node a repo selected. `replay_images`, the layers' table, is left in
place with the references of the layers already made, for whatever removes
old images.

## Saving images on Docker (AL-285)

Measured 2026-11-18 on Docker Desktop's containerd image store (arm64 Mac, 8
CPUs, 7.75 GB), saving one session snapshot's contents (tuneloop-router,
142,328 files, 2.22 GB unpacked) on a clean disk; one trial each, raw numbers
in the main checkout's `.claude/experiments/al-285/`:

| Saving | Alone | Three at once |
|---|---|---|
| `docker commit` | 139 s | over 1,390 s each on a nearly full disk, stopped |
| BuildKit, gzip | 86 s | 549 s each from start to end (about 333 s one after another) |

On that store a BuildKit step is already the image's snapshot, where a commit
compresses the container's changes and unpacks them into a new snapshot.
zstd (218 s) and uncompressed (312 s) were slower than gzip: the save is bound
by writes to Docker's disk. Saves at once were slower than the same saves one
after another, for both. Not measured: the classic store.

So the Docker provider:

- **builds session snapshots** (`snapshots_by_build`, `image.session_snapshot`):
  one Dockerfile from the base image, whose context holds each checkout's tar
  and each install script, read through bind mounts, with no build cache (the
  installs answer as the network does now). Its failed install steps are read
  from the build's log. Modal and Kubernetes still run the steps in a sandbox
  and snapshot it;
- **builds through `docker buildx build`** on the engine's own builder, so the
  mining image carries the Docker CLI with buildx (docker-py drives only the
  classic builder);
- **saves one image at a time per engine**: a Postgres advisory lock in the
  workers' database, keyed on the engine's id, around every build and commit,
  shared by the mining and replay workers.

Docker Desktop's disk is a sparse file on the Mac's disk: its own free space
says nothing of the Mac's. In the measurement, three commits at once filled
the Mac (25 GB free at the start) and crashed the engine.

## What changes elsewhere

- **The session snapshot's key** (`worker._session_key`): the org image's
  reference in place of the base's, and the scripts of the repos in the
  snapshot in place of `RECIPE_VERSION` and the installs it implied. A repo the
  recipe doesn't cover keeps today's rules.
- **`toolchain.py`** stays: as the agent's hints, and as the rules for a repo
  no recipe covers yet.
- **Rust without rust-docs:** `toolchain.rust` installs `--profile minimal`
  plus the repo's components, and rustfmt and clippy when the repo asks for
  `default`. Nothing in a sandbox reads the docs. The rules get it, and the
  agent is told the same.
- **Left out:** AL-283's fallback layer of toolchains keyed on their steps.
  With today's rules as the fallback it would cover only the time before an
  organization's image exists, and it would be a third kind of saved image,
  with its own key, waits and removal.

## Open questions

- **Modal and named build contexts.** Unchecked; the fallback is copying
  lockfiles and manifests.
- **A builder for Kubernetes.** A subset run as exec and snapshot, or a
  BuildKit service. Waits with Kubernetes replays.
- **Floating channels.** A repo on `channel = "stable"`: does a session take
  the image's stable, or download a newer one (`rustup toolchain install`
  updates a channel)?
- **A stale recipe.** How many sessions installing a toolchain the image lacks
  before the agent is asked again.
- **Images no recipe uses any more.** An old org image, once no snapshot
  starts from it, joins the removal question (the e2e ticket log's P3).
- **A base on musl** (Alpine) can't run the harness image's Node.

## Order of work

1. **AL-284, the harness image.** Built 2026-11-18. It depends on neither of
   the others, it is the largest single save (1.88 GB per session), and the
   agent needs a Claude Code on its own Node.
2. **AL-285, the measurement.** Built 2026-11-18: Docker saves with BuildKit,
   one save at a time per engine
   ([Saving images on Docker](#saving-images-on-docker-al-285)).
3. **AL-283, the org image**, in pieces (built 2026-11-18):
   1. Rust without rust-docs, in `toolchain.rust`.
   2. Recipe versions (`sandbox_recipes`, migration 065).
   3. Building and checking a version, per provider (`recipe.py`).
   4. The agent, offline, and its short circuit (`recipe_agent.py`).
   5. The periodic comparison that starts it, once a batch settles
      (`recipe_job.py`); imports count by their repo bundles, so they needn't
      fill `sessions.repo`.
   6. Session snapshots from the org image and its scripts, and the key.
   7. The Session Replay tab's "Sandbox image" section: the version sessions
      use, each repo's script with the agent's note and its check, the
      Dockerfile, history; Edit (a new version), Write it again (`asked`).
