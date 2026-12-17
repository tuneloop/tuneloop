# Sandbox images

Status (2026-12-11): built ([Order of work](#order-of-work)).

- **2026-11-18/19**, on the `local-import-conform` branch, which reached main
  on 2026-11-20 (#196): AL-284 (the harnesses as one image, mounted into each
  run), AL-285 (Docker saves images with BuildKit, one at a time per engine)
  and AL-283 (images written by an agent), #217; AL-280 and AL-288 (CI
  publishes the base and harness images; a Docker organization pulls the
  harness image), #221; AL-289 (an image per repo, made as a study's first
  step), #223; AL-299 (repo and harness images on Modal), #234.
- **2026-11-27:** Kubernetes sandboxes mount the harness image as an image
  volume, copied from the published one into the snapshot repository (#239).
- **2026-12-09:** the harness image holds Antigravity's `agy` (AL-334, #295).
  Anyone in the organization reads a repo's recipe and image state; only
  owners and admins edit or rebuild one (#297).

## Why

Before these images, every session's snapshot installed its repo's toolchains
and dependencies from nothing (`toolchain.installs`), and every session's
first run installed all four harnesses on top of that snapshot
(`replay/layer.py`). Study deepseek-luna-sol (local compose, 2026-11-17), one
Rust, Node and Python repo:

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
base ─► repo image ─► session snapshot ─► run sandbox
                                           ▲ mounted, read-only
harness image ─────────────────────────────┘
```

| Image | Built from | Holds | Built when | Keyed on |
|---|---|---|---|---|
| **Base** (`ghcr.io/tuneloop/sandbox:<n>`, or the organization's own) | `node:22-bookworm` | the OS, git, python3, zsh, faketime, uv, corepack, rustup with no toolchain | by CI, public, for amd64 and arm64, once `<n>` is new (AL-280); `docker-compose.build.yml` builds it locally | its tag |
| **Repo image** (AL-283, AL-289) | the base | the repo's recipe `Dockerfile`: the toolchains its default branch asks for (Rust 1.98 for `engine`), system packages (`protoc`), caches warmed from its lockfile. No checkout | as a study's first step, for each repo its sessions start in that has no recipe yet ([When](#when-a-repos-image-is-built)) | the base's reference and the repo's recipe version |
| **Harness image** (AL-284) | `replay/harness.Dockerfile` | a Node of its own, Claude Code, Codex, opencode and ripgrep, pi, Antigravity's `agy`, and wrappers in `/opt/tuneloop/bin` | by CI, public, once per bundle (AL-288); then once per organization, provider and bundle, when a study starts: Docker pulls it, and builds it only when the pull fails; Kubernetes pulls it into the snapshot repository; Modal builds its own | the bundle (`harness_image.bundle()`) |
| **Session snapshot** | its start repo's image | the session's checkouts at its start, history as it stood then; the start repo's install script run at that commit (`node_modules`, `.venv`, the cargo and Go downloads, a toolchain the image lacks), and its other repos installed by the rules | in a study's prep, once per session | the repo image's reference, the checkouts and commits, the start repo's script |

Not images: a **run's sandbox** starts from the session snapshot with the
harness image mounted. The **harness layer** per session (`replay/layer.py`)
is gone. The **agent's sandbox** is never saved.

**One image per repo, not one per organization** (AL-289, the user's call,
2026-11-19). A session's snapshot starts from the image of the repo it started
in; the other repos it read install by the rules (`toolchain.installs`) on top.
So no image holds two repos' toolchains side by side, a repo's steps can't
break another's, adding a repo never changes another repo's image (whose
reference is in each of its session snapshots' keys), and a failed build holds
up only that repo. The cost: a toolchain two repos need is stored in each
image, unless their steps match exactly. A version still picks a commit's own
toolchain: the script reads it from that commit's files (`rustup toolchain
install`, `n auto`, `uv sync`), so one the image lacks (Rust 1.95 for an old
`engine` commit) is installed in that session's snapshot only: one session
pays for it, and it says the recipe is going stale.

## The recipe

A repo's recipe is two files, versioned per repo (`sandbox_recipes`, migration
066).

**A `Dockerfile` for the repo's image**, a step per need, each with a comment
saying which file asked:

```dockerfile
# syntax=docker/dockerfile:1
ARG BASE
FROM ${BASE}

# rust-toolchain.toml asks for 1.98, profile default
RUN rustup toolchain install 1.98 --profile minimal -c rustfmt -c clippy
# build.rs calls protoc
RUN apt-get update && apt-get install -y protobuf-compiler && rm -rf /var/lib/apt/lists/*
# warm the cargo registry from the default branch's lockfile
RUN --mount=type=bind,from=acme-engine,target=/w cd /w && cargo fetch --locked
```

- `FROM` is always the sandbox setup's base image (`BASE`, filled in by the
  build), so the base image setting keeps one meaning.
- The repo is a named build context at the commit the recipe was written from
  (`read_at`), so a step can read its files without copying them into a layer.
  That matters beyond size: `read_at` is the default branch's tip when the
  study starts, newer than the commits of the sessions the image runs, so a
  file of it left in the image would show a candidate the repo's future. On
  Modal, whose builder can't mount, the build reads none of the repo (below).
  What a warming step writes does stay (a registry warmed from the default
  branch's lockfile holds the crates it names).
- The context holds every file of the repo but its root `.dockerignore`, which
  BuildKit would apply to it: that file is for the repo's own image, and may
  hide a lockfile the recipe installs from.
- A build reuses the steps an earlier version of the repo already built.
- `CMD` and `ENTRYPOINT` mean nothing (a sandbox runs `sleep`). `USER` other
  than root is refused on save: sandboxes run as root. `COPY` has only the
  repo's context to copy from.

**Its install script**, run from the checkout's root at the session's commit,
in every session snapshot of the repo, in place of `toolchain.installs`:

```sh
# acme/tools
n auto && { bun install --frozen-lockfile || bun install; }
( cd py && { uv sync --frozen || uv sync; } ) || echo "[install] py failed"
```

A script reads versions from the commit's own files wherever its tool can, so
an old commit gets its own toolchain and lockfile. A script fails as a whole,
so a nested project's failure is kept from stopping the rest with `|| echo`, as
`toolchain.installs` does today.

**A version's record**, beside the files and not edited: who wrote it (the
agent or a person), `read_at`, the base's reference it was built on, the built
image's reference, the agent's note, and its status (queued, building, ready,
failed).

**Edits.** An owner or admin edits a repo's recipe, or asks the agent to write
it again, on the Benchmarks tab ("Repository sandbox images", "Rebuild image";
layout in [benchmarks-ux.md](benchmarks-ux.md)). Anyone in the organization
may read its state (`GET /api/sandbox/recipe`); the card itself is shown to
owners and admins only (#297). A save is a new version, built as the agent's
is, and becomes the one preps use once it builds.

**Building it is the provider's:**

- **Docker:** BuildKit, as it builds session snapshots and the harness image
  already ([Saving images on Docker](#saving-images-on-docker-al-285)), with
  the repos as named build contexts.
- **Modal:** `Image.from_dockerfile`, with no repo. Checked on Modal
  (2026-11-19, AL-299; probes in the main checkout's
  `.claude/experiments/al-299/`): it takes no named build contexts; it skips
  `RUN --mount`, of any type, and runs the step without it; it sends only the
  files a `COPY` names; and it doesn't fill a global `ARG` into `FROM`. A
  `COPY` would leave the repo's newer files in the image, so the agent is told
  that on Modal no step reads the repo: what it reads goes into the steps as
  tools and versions, and warming a cache moves to the install script, at the
  session's own commit. The provider writes `BASE` into `FROM`, refuses
  `RUN --mount` before building, and puts the end of a failed build's log
  (`Image.logs`) in its error, which the agent's second round reads. An
  organization's own base image behind a registry Secret is pulled with it
  (checked on Modal from a private ECR image: "authentication required"
  without it). Only a build whose one `FROM` is that image gets it: Modal
  refuses a registry secret with a multi-stage Dockerfile, as the harness
  image's is.
- **Kubernetes:** no builder in the cluster, so no repo images: its
  organizations' sessions install by the rules (`recipe_job.writes`). Either
  a subset (`ARG`, `ENV`, `RUN`, `WORKDIR`) run as exec and snapshot, or a
  BuildKit service, later.

## When a repo's image is built

A prerequisite is the sandbox setup (provider, mining model, the base image if
the organization has its own), on a provider that can run the agent (Docker,
Modal). The repos arrive by either path: an import that sent repo bundles, or a
GitHub App whose repos the mirror syncs.

**A study's first step** (AL-289, the user's idea, 2026-11-19), after its pick
and before its preps:

- **The repos are its sessions' start repos**, as the pick resolved each
  session's start (`study_sessions.repo`), of the sessions still to be prepped.
  Not the mirror's (an App's can be hundreds nobody works in), and not the
  repos a session only read, which install by the rules.
- **Asked for together, once** (`recipe_job.for_study`): before the pick ends,
  one request for those that have no version for the setup's provider and base
  image and that no request since the setup was last saved asked for. A repo
  asked for once isn't asked for again until the setup is saved; an owner or
  admin can ask for it again ("Rebuild image").
- **Its preps wait** (`study.db.claim_prep`, `recipe.BUSY`): a session kept with
  its repo is prepped once its study's pick has ended and nothing is being
  written or built for its repo. Then its snapshot is made on the repo's image,
  if one built, or on the base with the rules.
- **Fall back rather than block.** The build is a version's only test. A
  failed build goes back to the agent once, with what the build said, in the
  same transaction as the failure (two rounds in all, the user's call); then
  the study goes on with the repo's last version built, or the base image.
  The agent's `blocked` is a note for the person and holds nothing up.
- **Writing and building run on the recipe thread** (`recipe_job.work`), one
  after the other, never in a prep's slot of the claim loop. One agent run at a
  time per organization (`recipe_requests`); a study that needs a repo another
  study's request is writing waits on that request.

The import-time trigger (2026-11-18: the agent wrote for an import's whole
batch once it settled) is gone: in the 2026-11-18 run it wrote for 8 repos when
the study needed one, and the first study's preps never used the image.

**What the study shows** (its steps, AL-295: docs/internal/studies.md "A study's
steps"; layout in [benchmarks-ux.md](benchmarks-ux.md)): the harness image,
the base image, the agent's run and each build, then the preps, runs and
judging, each with its time, and skipped when an earlier study made it. A
repo asked for and never built is named: its sessions use the default image.
The base image is downloaded by the recipe job before the agent's sandbox
starts, when the engine lacks it (`DockerProvider.has`), so it is a step of
its own and has the pull's hour rather than a control call's ten minutes. The
Benchmarks tab's "Repository sandbox images" card shows each repo's install
steps that failed in its session snapshots since its current version was
built, the backstop the per-repo checks were.

**A rebuild costs lazily.** A repo image's reference is part of each of its
session snapshots' keys, but a study already prepped keeps its snapshots; a
session makes a new one only when it is next prepped.

## The agent

Claude Code (`claude -p`) in a sandbox, as the grader runs
(`replay/grader.py`).

**Its sandbox:**

- Starts from the base image, which each repo's image is built from.
- **No network** (the user's call, 2026-11-18): no other step of the pipeline
  runs a model's commands with the network and the repos beside it. It tries
  no install; the host's build is its test run.
- `/repos/<name>`: each repo it writes for, at its default branch's tip,
  built from the mirror as a session's checkout is (`image.build_checkout`), so
  no GitHub token enters.
- `/recipe/<repo>/`: each repo's `Dockerfile` and `install.sh`, empty, or the
  failed version's when it fixes one, which it edits in place.
- Claude Code from the harness image (AL-284), on its own Node.
- Its model calls go through the relay (`replay/relay.py`) on the Mining key,
  on the organization's mining model. The key stays out of the sandbox, which
  matters more here: installs run the repos' own code (`postinstall`,
  `build.rs`).

**What it does:** reads each repo's lockfiles and manifests, version files,
`devcontainer.json`, CI workflows (the versions in `setup-*` actions),
Dockerfiles and README, with `toolchain.installs()`'s output in its prompt as
a starting point, and runs what the image already has (`rustc --version`) to
see what it lacks; writes each repo's `Dockerfile` and script. It
answers in a schema
(`--json-schema`): per repo, done or blocked, and notes for the person ("needs
a private npm registry token", "its tests need Postgres, not installed"). Its
files come back by `get_tar /recipe`.

**The build, on the host** (`recipe.build`, on the recipe thread). The host
builds each repo's `Dockerfile` with the provider. No script is run before a
session snapshot runs it (the user's call, 2026-11-19): every config in a study
runs on the same snapshot, so all get the same sandbox, impaired or not, and a
snapshot already goes on past a failed step and records it. A failed build
goes back to the agent once, as a new run with the version it wrote and the
build's error.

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

- **No build** (the user's call, 2026-11-18): a version that
  changes nothing in the image is ready at once, its image the base itself
  (`recipe.changes_the_image`), whoever saved it.
- **The backstop is the first session snapshot of each repo,** which runs the
  script at a real commit and already records failed steps, which the page
  shows. (Sending that repo back to the agent from there is not built.)

When the dev image covers some repos and not others, the agent writes steps
only for the others, whose images build as usual. There is no setting to skip
the agent.

## The harness image (AL-284)

Built 2026-11-18. One image per organization, provider and bundle of harness
versions (`replay/harness_image.py`):

- **What it holds**, under `/opt/tuneloop`: a Node of its own (`node/`, 24.22.3
  LTS); the harnesses at the versions `replay/harness.py` pins: four from npm
  (`pkg/`: Claude Code, Codex, opencode with ripgrep, pi), and Antigravity's
  `agy` (#295), a native binary from Antigravity's public release bucket,
  checked against its SHA-512, in `bin/` itself; a wrapper per npm command
  (`bin/`) that runs it on that Node when it is a Node script, and as it is
  when it is native; and `rg`.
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
  builds its own, in its own workspace: on 2026-11-19 (AL-299) the build took
  58 s and mounted, every harness at its pinned version. Whether an
  `Image.from_registry` image mounts with `Sandbox.mount_image` is unchecked.
  A Kubernetes organization only pulls it, into the snapshot repository
  (#239): it has no builder, so a bundle nobody has published fails there.
- **Made when a study starts** (`harness_image.prebuild`): a thread of the
  replay worker's own looks every 30 s for organizations with a study that is
  picking its sessions or under way (`selecting`, `running`) and no image of
  the current bundle, and pulls or builds theirs, so it is ready by the time
  the sessions are prepped (their snapshots took 20+ minutes in the 2026-11-17
  run, the image's build 25).
- **Claimed like a session snapshot** (`harness_images`, migration 064): one
  worker pulls or builds it, whether that thread or a run that found none, and
  a run that finds another worker making it is handed back to wait. Making it
  counts against the organization's sandbox cap while it runs. Its bundle
  names every version and the Dockerfile's digest, so a bump, or a change to
  how it installs them, is a new image; nothing else is remade.

Not in the base or a repo image: either's reference is in every session
snapshot's key, so each harness bump would make every snapshot again.

**Mounted read-only into each sandbox that runs a harness** (a run's cell and
its grader, a study's judge; the recipe agent's, when it is built), at
`/opt/tuneloop`, and `/opt/tuneloop/bin/*` linked into `/usr/local/bin`, where
`npm install -g` put the harnesses before, so every command that names one
finds it on any PATH an image sets (`harness_image.start`):

- Docker: an image mount (`--mount type=image`, Docker 28 and later).
- Modal: `Sandbox.mount_image`, once the sandbox is up. Its builder takes the
  Dockerfile's last stage `FROM scratch` and `COPY --from=build`, and the build
  args of the `ARG`s inside a stage (checked 2026-11-19, AL-299). Modal adds
  its own folders to such an image (`__modal`, `dev`, `proc`, …), which sit
  unused under `/opt/tuneloop`.
- Kubernetes (#239): an image volume (`volumes[].image`), read-only at the
  path: on in EKS 1.37 (checked 2026-11-20); older versions not checked. With
  no builder, the published image is pulled: copied into the snapshot
  repository and pinned by digest (`KubernetesProvider.pull`), as base images
  are.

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

- **The session snapshot's key** (`worker._session_key`): the start repo's
  image's reference in place of the base's, and its script. A repo with no
  recipe, and every repo a session only read, keeps today's rules.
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

- **A builder for Kubernetes.** A subset run as exec and snapshot, or a
  BuildKit service.
- **Floating channels.** A repo on `channel = "stable"`: does a session take
  the image's stable, or download a newer one (`rustup toolchain install`
  updates a channel)?
- **A stale recipe.** How many sessions installing a toolchain the image lacks
  before the agent is asked again.
- **Images no recipe uses any more.** An old repo image, once no snapshot
  starts from it, joins the removal question (the e2e ticket log's P3).
- **A base on musl** (Alpine) can't run the harness image's Node.

## Order of work

1. **AL-284, the harness image.** Built 2026-11-18 (#217). It depends on
   neither of the others, it is the largest single save (1.88 GB per
   session), and the agent needs a Claude Code on its own Node.
2. **AL-285, the measurement.** Built 2026-11-18 (#217): Docker saves with
   BuildKit, one save at a time per engine
   ([Saving images on Docker](#saving-images-on-docker-al-285)).
3. **AL-283, the org image**, in pieces (built 2026-11-18, #217):
   1. Rust without rust-docs, in `toolchain.rust`.
   2. Recipe versions (`sandbox_recipes`, migration 065).
   3. Building and checking a version, per provider (`recipe.py`).
   4. The agent, offline, and its short circuit (`recipe_agent.py`).
   5. The periodic comparison that starts it, once a batch settles
      (`recipe_job.py`); imports count by their repo bundles, so they needn't
      fill `sessions.repo`. Replaced by step 4's trigger.
   6. Session snapshots from the org image and its scripts, and the key.
   7. The Benchmarks tab's section for it (now "Repository sandbox images",
      step 9): the version sessions use, each repo's script with the agent's
      note and its check, the Dockerfile, history; Edit (a new version),
      Write it again (`asked`).
4. **AL-289, a repo's image as a study's first step** (built 2026-11-19, #223):
   an image per repo (migration 066 makes the recipe tables again, per repo),
   asked for once a study's sessions are picked, its preps waiting on it, the
   build as its only test with one more round after a failure, writing and
   building on the recipe thread, the import-time trigger gone; the study
   page's step and each repo's failed install steps on the Benchmarks tab.
5. **AL-280 and AL-288, published images** (built 2026-11-19, #221): CI
   publishes the base and harness images, public, for amd64 and arm64; a
   Docker organization pulls the harness image and builds it only when the
   pull fails.
6. **AL-299, Modal from a local stack** (built 2026-11-19, #234): a repo's
   image on Modal (`BASE` written into `FROM`, `RUN --mount` refused before
   building, a failed build's log in its error), and the harness image built
   and mounted there.
7. **Kubernetes** (built 2026-11-27, #239): the published harness image
   pulled into the snapshot repository and mounted as an image volume. Still
   no repo images ([Open questions](#open-questions)).
8. **AL-334, Antigravity in the harness image** (built 2026-12-09, #295):
   `agy` 1.5.25 beside the four npm harnesses, a new bundle.
9. **Who edits** (built 2026-12-09, #297): the Benchmarks tab opened to every
   role; the "Repository sandbox images" card, editing a recipe and "Rebuild
   image" stay with owners and admins.
10. **AL-343, `agy` 1.5.29** (built 2026-12-11, #308): the version its model
    listing and `--effort` were measured on, a new bundle.
