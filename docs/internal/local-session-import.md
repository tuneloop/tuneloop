# Local session import

Status (2026-12-11): built and on main. Step 1 of the
[order of work](#order-of-work) (#196), steps 2 to 5 stacked on it (#197,
#199, #202, #205) and the follow-ups merged into its branch,
`local-import-conform` (among them #206, Docker Compose, and #209, the first
compose run's fixes), reached main with #196 on 2026-11-20. Step 7 came with
#252 (2026-12-01), and Antigravity with #294 (2026-12-09). Steps 6 and 8 are
open; see [Status](#status). A way to bring a
developer's existing coding-agent sessions, and the repos they ran in, into a
deployment that has never seen them, so a first study can run minutes after
sign-up.

## Why

- **Studies are what we lead with**: re-running real sessions under other
  models or routing configs ([studies.md](studies.md)). Today a study needs
  sessions captured by the gateway, so a new deployment has nothing to study
  until someone has set up a provider, pointed a harness at the gateway and
  worked through it for a while.
- **The data is already on the developer's machine.** Claude Code, Codex, pi,
  opencode and Antigravity keep transcripts on disk, and the repos those
  sessions ran in are next to them.
- **It is a second way in, not a replacement for capture.** An imported
  session had no live routing and no gateway prices, and it shows on neither
  Usage nor spend. Ongoing traffic still goes through the gateway.
- **It has to work for both deployment shapes.** Docker compose on the
  developer's own machine, and a shared Kubernetes install that many
  developers import into.

## The flow

1. Bring the stack up and sign up, which creates the organization.
2. The **Import transcripts** dialog on Sessions (`/import` redirects to
   `/sessions?import=1`), or onboarding's Import step
   ([onboarding.md](onboarding.md)), shows one command with the server and a
   token filled in:

   ```sh
   npx -y <origin>/api/import/client/tuneloop-import-<hash>.tgz \
     --server <origin> --token <import token> --dry-run   # what would be sent
   npx -y <origin>/api/import/client/tuneloop-import-<hash>.tgz \
     --server <origin> --token <import token>
   ```

3. Imported sessions appear on the Sessions tab, whose Source filter tells
   them from captured ones.
4. **A new study runs them on other models** (piece 9): choose the models to
   try and the sessions, and each session runs start to end once per model,
   graded against what the session itself did. No signals, classifier or
   routing are set up for it. Studies that route turns by signals are the
   advanced option, there when wanted.

## Decisions

- **The client is in this repo and the control plane serves it**
  (decided 2026-11-16): `tuneloop-import`, plugin-setup's backfill taken
  for one-time imports, none of its per-harness plugin setup (Reuse, below).
  The server still takes plugin-setup's upload as it is, so either client
  works.
- **Only the session path is taken.** Environment capture, such as the
  skills inventory, is not ported.
- **The client runs on the developer's machine; the services run in
  containers.** The client reads transcripts and repos where they are and
  uploads them. No container mounts a home folder, and the same command works
  against a Kubernetes install, where the stack isn't on the developer's
  machine at all.
- **Import writes session documents, not captured requests.** The upload
  becomes a `sessions` row and a `session_blobs` document, the shape the
  gateway's rebuild writes, made by enterprise's parsers and a conform step
  of ours (piece 5). Synthetic `requests` rows would show on Usage, spend and
  key attribution, and would need request bodies that most transcripts don't
  have.
- **Repos come from the developer's own clones**, as git bundles, in place of
  the GitHub App for imported sessions. A local clone holds unpushed commits,
  local branches and reflogs, which the App never sees.
- **A session's start is read, not guessed.** The client records each
  session's repo, root, commit and branch from the harness's own record and
  git's reflog, and the server takes them as declared.
- **The first study needs no signals** (decided 2026-11-16). Re-running whole
  sessions on another model is the study an imported session is for, and it
  routes nothing, so signals, a classifier and a published routing are not
  asked for. A study that routes turns by signals stays, as the advanced path
  (piece 9).
- **Parsing runs in the control plane's process** (step 2), because the
  adapters are TypeScript. A worker of its own was the alternative.
- **The adapters are copied, with a drift check** (step 1): enterprise's parse
  layer sits verbatim in `packages/import/src/enterprise/`, and `pnpm
  import-drift` byte-compares it against an enterprise checkout. A shared
  package waits for this repo to be open source (Reuse).
- **The import marker is `cost_source = 'import'`** (step 2), not a column of
  its own.
- **Claude Code goes through the adapters and the conform step, not our
  assembler** (piece 5). The diff matched it closely enough (step 1) that the
  assembler path was not built.

## Reuse

The client is taken from `tuneloop-plugin-setup` (repo
`tuneloop/tuneloop-plugin-setup`, 0.2.0 on npm): the ingest client split out
of enterprise's `packages/ingest`, and since then the one with the fixes. Its
backfill is copied into this repo (Status, step 3). The server side comes
from enterprise.

| Piece | From | Here |
|---|---|---|
| Discovery and backfill | plugin-setup `backfill.ts`, `walk.ts`: `--backfill` with `--since`, `--limit`, `--dry-run`; a walk that follows symlinks without looping; `CODEX_HOME` and opencode's `XDG_DATA_HOME` honoured | As is, plus the changes in piece 1 |
| Session bundling | plugin-setup `bundle.ts` (a Claude Code session's `<id>/` folder, subagents included; its session key from the transcript) and `codex.ts` (sub-agent threads fold into their root, a fork stays its own session, and each session is keyed so a resume or re-upload replaces the older bundle) | As is |
| Repo context | plugin-setup `git.ts`: remote, branch, toplevel, every worktree root, git email; `TUNELOOP_EMAIL` overrides the email | As is, extended by piece 7 |
| Upload | plugin-setup `upload.ts`: gzipped multipart to `/api/ingest/transcript`, Bearer token, content hash | As is, with new parts (pieces 6 to 8) |
| opencode | plugin-setup `opencode.ts`: read `opencode.db` and upload each session's rows as they are (`opencode-raw`); the server loads them into a database in memory for enterprise's adapter | As is |
| Directory filter | enterprise `config.ts` `cwdAllowed` (`--dir`), added there after the split and missing from plugin-setup | Ported |
| Per-harness plugins | plugin-setup `generate/`: a Claude Code plugin or marketplace, a Codex hook (trusted through `codex app-server`, managed-hook artifacts for fleets, a detached upload because Codex allows its hook only a few seconds), an opencode plugin, a pi extension | Not part of import; the way to keep uploading without the gateway (open questions) |
| Upload route | enterprise `routes/ingest.ts`: hash the bytes, store, parse off the request path | Same path and shape (piece 4) |
| Parsers | enterprise `packages/core/src/adapters/{claude-code,codex,pi,opencode}/parse.ts`, `core/model.ts` | As is, then a conform step of ours (piece 5) |
| Merging a session's files | enterprise `core/merge.ts` (`trimInheritedPrefix`, `mergeSessions`), grouping by root, `assignSeq`, as `apps/worker/src/analyze.ts` runs them | As is |

The parsers are OSS tuneloop's sync surface: enterprise keeps them
file-compatible with `tuneloop/tuneloop` and checks drift with
`scripts/sync-from-oss.ts`. Our `crates/core/src/session/model.rs` is
already a port of `model.ts`. So the router takes the same files under the
same rule (copied, and added to a drift check) rather than forking a third
copy. Once this repo is open source, a shared package for the sync surface
would replace the copies.

Not reused: environment capture (plugin-setup's `skills.ts` and its skills
report; enterprise's skills and instructions inventories), Jira, PR
attribution, pending users minted from a claimed email, the deployment-wide
ingest token, and pg-boss.

## Pieces

### 1. The client

plugin-setup's backfill, with these changes:

- **A per-user import token** in place of the deployment-wide one (piece 3).
  It goes in the same `--token` flag.
- **Backfill only.** The import dialog doesn't install the per-harness plugins:
  beside the gateway they would bring the same session in twice. An
  organization that never sets up the gateway may want them (open questions).
- **One command for every harness.** plugin-setup's backfill requires
  `--harness` and reads one harness per run. This client sweeps every harness
  installed by default (`--harness` narrows it), so the dialog shows one
  command.
- **`CLAUDE_CONFIG_DIR` for transcripts.** Backfill hard-codes
  `~/.claude/projects`; only the skills code reads the variable. A `--root`
  flag for anything else was not built.
- **The `--dir` filter** from enterprise: only sessions whose working folder
  is under the folders named.
- **A preview before anything is sent**: sessions per repo and harness, the
  repos, how big each bundle is, which branches go, and what is skipped and
  why (no repo, a repo that is gone, a filter).
- **The client version it reports is its own.** plugin-setup's `upload.ts`
  sends `CLIENT_VERSION = '0.1.0'` while the package is 0.2.0.
- **Node 22**, as the package requires (`engines`); reading opencode's
  database is what needs it.
- **No Node at all, under compose (not built):** `docker compose run --rm
  import ...` would run the same CLI in a container that mounts the home
  folder read-only for that one run. `docker-compose.yml` has no `import`
  service, and onboarding's Docker fallback was removed (dde9d0a), so the
  host install with Node 22 is the only way.
- **Platforms:** macOS and Linux. Windows, native or under WSL, is untested;
  transcript paths, `cwd` values and git paths all differ there.

### 2. Distribution, and where the client posts

- **The control plane serves the client** as an npm tarball, and `npx` runs
  it from that URL. The URL names the tarball's content hash: npx keeps what
  it installed under the URL it came from, so a fixed name would never be
  fetched again. Each deployment hands out the client it was built with, so
  there is no version drift and no npm package to publish.
- **The server URL and the token are flags**; the client keeps no config
  file. The import dialog fills `--server` with the control plane's
  configured public origin, or else the origin the page was opened at. A
  developer who can open the page can reach the endpoint, because they are one
  origin. Under compose that is `http://localhost:4400`, which works because
  the client runs on the host: inside a container, `localhost` would be the
  container.

### 3. The credential

- **The import dialog mints an import token for the viewer** on request and
  shows it inside the command; onboarding mints one on its Welcome screen.
  Both keep it in the browser tab's session storage, so a reload shows the
  same command. It is revocable from Gateway → Keys.
- **It can only import.** The control plane accepts it on the import routes
  alone, which take no cookie, so the CSRF check doesn't apply. The gateway
  refuses it for model calls, so a token in a shell history can't spend money.
- **Uploads belong to the token's user and organization.** The git email the
  client reports is kept as data, not used as identity (enterprise mints a
  pending user from it, because its token names nobody).

### 4. Server: from upload to session document

- **`POST /api/ingest/transcript`**, the route and shape plugin-setup already
  posts: a Bearer token, a `meta` JSON part (harness, session key, client
  version, repo context) and the gzipped session bundle. The published
  package works against it unchanged. The new parts (start facts, repo
  bundles, pre-edit copies) are optional: an upload without them gives a
  session that can't be studied until its repo arrives, by a later import or
  through the GitHub App. The server hashes the bytes it received, stores the
  upload and answers. Nothing slow happens on the request.
- **Uploads are kept** (`session_uploads`: organization, user, harness,
  session key, content hash, meta, the gzipped bytes), so a parser change can
  parse them again. The same bytes twice are a no-op; a session that grew
  arrives with a new hash and replaces the document.
- **A parse loop** claims uploads (Postgres as a queue, with a lease, as `router
  sessions` claims rebuilds), runs the harness's adapter and the conform step,
  and writes the `sessions` row and its `session_blobs` document with an
  import marker.
- **It runs in the control plane's process,** because the adapters are
  TypeScript. The control plane then writes two tables the gateway owns, as
  it already writes `routing_drafts`. The tables' migrations stay with
  `router migrate`.
- **`router sessions` never rebuilds an imported session.** It rebuilds from
  captures and an imported session has none, so a `PARSE_VERSION` bump would
  otherwise replace its document with an empty one. A bump to an adapter's
  version re-parses the stored uploads instead.
- **A session both captured and imported keeps the captured one.** The
  gateway's session ids are the harnesses' own (`crates/core/src/lineage.rs`:
  `x-claude-code-session-id`, Codex's `session_id`), and the transcript
  carries the same id. That the two match for Claude Code is not yet
  verified.
- **Attachments go to the blob store.** The document marks each image or file
  the developer sent by the sha256 of its bytes, and the blob store names
  blobs by that hash. The importer stores the bytes, and prep reads them by
  hash instead of from the captured request (`db.request_body` today). So the
  control plane needs the blob store: a volume shared with the gateway and
  workers under compose, S3 on Kubernetes.
- **Costs** are priced from the transcript's token usage with our price
  table (`crates/core/data/models.json`), not enterprise's copy, and marked
  `cost_source = 'import'`. The control plane holds no copy of the table, as
  it holds no YAML parser: the parse loop asks the gateway (step 5).

### 5. Document fidelity

Enterprise's adapters produce the model our document was ported from, not
the document our readers were tuned on. Comparing them field by field
(`model.ts` and the adapters against `model.rs`, `assemble.rs` and the Python
readers) gives these gaps. Each one is a reader that fails or misreads:

| Gap | Who reads it | Adapter output | Filled from |
|---|---|---|---|
| `requestId` on user events, and which of them open a turn | `Document.turns`, `asks`, `span`, `attached`; the simulator; decisions; `db.openings` | none, and no request rows, so `turns()` is empty and prep fails (`SpanError`) | on each message the developer sent, the id of its turn's first such message, the harness's own (a Claude Code entry's `uuid`, a Codex rollout item, a pi entry, an OpenCode message), and `turnKind`; no request is named (see Status) |
| `abandoned` on what a rewind or an edited prompt left behind | `session.py`, the simulator, `segment.py` | none: `parentUuid` is kept as written | Claude Code's `parentUuid` tree: whatever is off the path from the session's last leaf to its root |
| `git.start` | `start.py`, which raises without a `source` | none: only `project.cwd` and `branch` | the client's start facts (piece 7), under a `source` of their own, ranked first |
| image and document blocks with a `sha256` | `prep.attachments` | dropped: only text and tool results are kept | the raw transcript's content blocks, with the bytes to the blob store |
| Codex exec results | `exec_result` wants `raw` as a list, and long commands are finished from later `exec_command` and `write_stdin` polls | `raw` is a string, and `wait` output is joined onto the call | rewritten to our shape; the polling difference needs checking against `exec.rs` |
| `compact_boundary` from Codex | the simulator | none | Codex's compaction records, which the adapter doesn't handle |

`uuid`, `parentUuid` (whose meanings differ), `seq` and token usage are not
read anywhere in `mining/`, so they need nothing.

So: enterprise's parse and merge path as it is (parse, `trimInheritedPrefix`,
grouping by root, `mergeSessions`, `assignSeq`, as
`apps/worker/src/analyze.ts` runs them), then a **conform step** of ours that
fills the table above and writes our document. The conform step sits outside
the OSS sync surface, so the parsers stay file-compatible. Readers change
only where they read request rows: openings and attachment bytes (piece 9).

**The gate is a diff.** Build the same sessions both ways, from captures and
from their transcripts, and compare what the readers get: turns, asks and
spans, starts, attachments, exec results. Anyone who has used the gateway has
both for every session whose transcript is still on disk, so this is a check
any developer can run, not a one-off on one machine.

**An alternative for recent Claude Code.** From 2.1.300, Claude Code's
transcript also records each API request: the system prompt and tools by
hash, the params, and the messages as blobs, with a digest of the request.
Rebuilt in memory and run through our own Rust assembler, these should give
the gateway's document without writing any `requests` rows. That covers one
harness from one version on, so it can't replace the adapters. If the diff
shows the conform step can't match Claude Code closely, it is the fallback
for that harness.

### 6. Repos

**Which repos.** Every folder a session ran in or touched: its `cwd`, a folder
it entered (Claude Code's `worktree-state` and `relocated` entries), the
files its tools read or changed, and `cd` and `git -C` targets in its
commands. For each, `git rev-parse --show-toplevel --git-common-dir` names
the repo. All worktrees of a repo share one common folder, so the main
checkout, a sibling `../repo-x` and `.claude/worktrees/x` are one repo and
one bundle. A worktree removed since still has its commits in that folder.
A folder that is no repo, or no longer exists, is reported in the preview.

**Identity.** A repo is named by its remote: `owner/name` on GitHub, as the
App names it, so an import and the App fill one mirror, and `host/path`
elsewhere (`gitlab.example.com/group/sub/name`). Mirrors sit at
`<org>/<name>.git`, at any depth. With several remotes, `origin` is the name,
since a fork's upstream is not where the developer pushes. A repo with no
remote gets a local name from its root folder and the client's machine id,
and can't be matched with anyone else's. The same repo from two machines, or
two clones on one machine, is one mirror.

**What a bundle is.** A git bundle is one file: a header listing refs (a
name and a commit each) and a pack of every commit, tree and file version
those refs reach. Git fetches from it as from a remote.

**What the client sends.**

- **The first import of a repo sends a full bundle; later ones send only
  what's new.** The client asks the server which tips it already holds for
  the repo and bundles `--all ^<those tips>`.
- **Commits no ref reaches are included too**: a start commit later amended
  or rebased, a deleted branch's tip, commits a session made and then reset.
  A bundle carries only refs, so the client makes a temporary bare repo that
  borrows the developer's objects (`objects/info/alternates`), adds refs for
  those commits there, and bundles from it. Nothing is ever written into the
  developer's repo. Commits git has already garbage-collected (about two weeks
  after nothing reaches them) are gone.
- **Which branches** is a privacy choice (piece 10). The default (decided
  2026-11-16) is the branches in use while the sessions ran, read from the
  reflogs, the default branch, and their remote-tracking refs.
- **Shallow clones** (`git clone --depth N`) send their `.git/shallow` list
  with the bundle. A bundle from a shallow repo can't be cloned on its own
  ("remote did not send all necessary objects"); with the list written into
  the mirror before the fetch, it can, and the mirror is as shallow as the
  developer's clone.
- **Partial clones** (`--filter=blob:none`) lack old file versions, and
  bundling one would make git fetch them from the developer's remote first,
  with their network and credentials. The client leaves one out and counts it.
- **Git LFS** files are not in git, so a bundle carries only their pointers.
  The client sends the LFS objects the start commits point to, from
  `.git/lfs/objects`. The GitHub path has the same gap today: the mirror
  doesn't fetch LFS, and the sandbox has no network.
- **Submodules** are repos of their own, bundled the same way from
  `.git/modules/<name>`. The GitHub path has this gap too: its fetches pass
  `--recurse-submodules=no`.

**On the server**, the bundle goes to the blob store, kept (decided
2026-11-16), and the mining worker fetches it into the organization's
mirror, the same mirror the GitHub App fills. Refs go under a namespace per
machine (`refs/imported/<machine>/…`),
so two developers' branches never overwrite each other's, and objects are
shared. An organization that later connects the App gets GitHub's refs in the
same mirror. Snapshots read it as they read any mirror.

**Size.** A bundle is about the size of the repo's pack. That adds no new
limit: a session snapshot already holds the full history of every branch
where it stood at the start (`image.py` `build_checkout` fetches everything
the start commit and branch tips reach), so a repo too big to bundle is
already too big to snapshot. What import adds is the first upload: seconds
under compose, a long wait to a remote install for a multi-gigabyte
monorepo. If repos that size matter, a history cut has to apply to
snapshots too, and it changes what agents see in `git log` and `git blame`.

### 7. Where each session started

For each session the client sends its repo, root, start commit (full hash),
branch, and where the default branch stood at the start. Two sources, both
read on the developer's machine:

- **The harness's own record.**
  - Claude Code: every transcript entry carries `gitBranch`. The first
    request's git status block, when the transcript holds it, has
    `Current branch:` and, first under `Recent commits:`, HEAD's short hash,
    which the client resolves in the repo (`git rev-parse <short>^{commit}`).
  - Codex: `session_meta.git` has `commit_hash` (full), `branch` and
    `repository_url`.
  - opencode and pi record only the working folder.
- **Git's reflog.** `git -C <cwd> log -g --date=unix --format='%H %gd' HEAD`,
  and the client picks the last entry at or before the start. Run from a
  linked worktree it reads that worktree's own HEAD. The same over the
  remote-tracking default branch's log (`git symbolic-ref
  refs/remotes/origin/HEAD` names it) gives where that branch stood as the
  developer had last fetched it.

The harness's record is what the agent saw, so it wins where there is one.
The reflog gives the full hash, the default branch, and a start for harnesses
that record none. Both are sent, and a disagreement is a flag on the session,
never resolved silently.

Traps:

- **The start time is the first turn's**, not a thread's creation time. A
  Codex `session_meta` timestamp can be well before the first turn when the
  thread was made ahead of it.
- **`HEAD@{<date>}` is unsafe**: when the log doesn't reach back that far, git
  warns and returns the oldest entry anyway, and it rejects ISO `T…Z` times.
  The client reads the log and picks, so it also knows when the log doesn't
  cover the start.
- **A worktree removed since** has lost its HEAD log (`git worktree remove`
  deletes it). Then the harness's short hash, resolved in the main repo, and
  the branch's own reflog, kept in the common folder until the branch is
  deleted.
- **No reflog** (`core.logAllRefUpdates=false`, or a fresh clone made after
  the session): the harness's record alone. For opencode and pi that means no
  start, and the session is skipped with that reason.
- **A session that began outside any repo** and then worked in one starts in
  the first repo its tools touched, from that repo's reflog alone.
- **A detached HEAD** has no branch, and its commit is found as any other.
- **A session that ran in no repo** (a scratch folder) has no start and is
  skipped.

### 8. Uncommitted changes at the start

Git doesn't hold them. For the files a session edited, Claude Code does: the
`file-history-delta` entries point at copies of each file taken before the
session changed it (under `~/.claude/file-history/<session>/`), and Edit and
Write results carry `originalFile`. The client sends those copies with the
session, and the snapshot lays them in. Files that were dirty but only read
stay unknown, as with captured sessions, and get the stand-ins they get today
(`replay/stand_ins.py`). Claude Code's git status block names the dirty
files, so the gap is counted, not hidden. Codex's patches carry only the
lines around each change.

### 9. Studies on imported sessions

Two paths, one kind of study ([studies.md](studies.md)). The first is the one
onboarding leads to; the second is today's study, for when routing by
signals is the question.

**Whole sessions on other models.** Each session runs from its first turn to
its last on one model, once per model tried. In a study's own terms: a rule
with no entries, Everything else's candidates the models tried, and a
one-model baseline. Each config is one model for every turn, and runs, grading
and judging are as for any study.

- **What it asks for:**
  - the models to try, at least one, each one the Mining key is served;
  - a baseline model, prefilled with the model most of the chosen sessions
    ran on (the documents record it), so the verdict reads as "against what
    you used";
  - the sessions: chosen by hand (sessions selected on the Sessions tab
    open New study on them, `/benchmarks?sessions=…`) and N more at random
    from a range, as today;
  - the run settings, as today.
- **What it doesn't ask for:** signals, a classifier, or a published routing.
  Readiness is a published configuration whose providers serve the models,
  a sandbox setup with its mining model and key, and repos (an import, or
  the GitHub App).
- **Its configs are models, not drafts** (decided 2026-11-16). A config of
  one model for every turn runs as that model, as a one-model baseline
  always has: no draft, no validator, and no published routing whose
  `model_id` a draft is served under. Its identity is `model:<m>`, so a run
  of a session on that model is reused by any study, in either role.
- **Picking labels nothing.** With no entries, every turn of a session takes
  the config's model, so every session is touched by every candidate that
  isn't the baseline model, with an exposure of 1. A session is kept when its
  start resolves. `router labels` isn't called, so an imported session needs
  no classifying on this path.
- **The dialog opens on it.** New study shows Models to try, Baseline, the
  sessions and the run settings. "Route by signals" is a section below,
  closed, that adds the rule's entries and the current-routing baseline; it
  is offered when the published configuration has signals and a classifier,
  and says what is missing otherwise.

**Studies that route by signals** (the advanced path) are today's: entries
per signal, Everything else, a current-routing or one-model baseline, and the
base routing ([studies.md](studies.md)). On imported sessions they need more
than captured sessions do:

- **Picking (`router labels`).** The classifier claims turns from `requests`
  (`turn_kind`, the request body, its headers) and writes status on those
  rows, and `turn_labels` walks them. For an imported session, turns come from
  the document instead: the classifier's input is a `Turn` (the ask, the last
  assistant text, the tools used), which enterprise's `extractTurns` built
  from the same model. Labels go in `classifications`, whose `request_id` has
  no foreign key to `requests`. Signals read from headers have none to read.
- **Readiness** adds a published routing with signals, and a classifier.

On both paths:

- **Which user messages open a turn** (`db.openings`, from
  `requests.turn_kind`): the imported document carries it (piece 5).
- **Attachments**: by hash from the blob store (pieces 4 and 5).
- **Repos**: a GitHub App, or an imported repo for each session picked.
- Everything else (prep, runs, grading, judging) reads the document or the
  run's own traffic, which still goes through the gateway.

### 10. Privacy

- **What leaves the machine:** transcripts (everything the agent read or
  printed, secrets included), each repo's history on the branches sent,
  pre-edit copies of edited files, and LFS objects.
- **Under compose nothing leaves the machine** until a study runs, when the
  sessions go to the model providers the study names, as any study's do.
- **On a shared install** the team's server gets all of it, so the defaults
  send the least: only branches the sessions touched, and the preview lists
  every repo and branch before anything goes.
- **Controls:** `--dir` (only sessions under these folders), `--since`,
  `--limit`, `--harness`, `--dry-run`.
- **The client only reads.** Bundles come from a temporary repo; the
  developer's repos and settings are never written. Installing a per-harness
  plugin is a separate, explicit step.

### 11. Retention

Claude Code deletes transcripts after `cleanupPeriodDays`, 30 by default, so
an import reaches the last few weeks unless the developer raised it. Other
harnesses' retention is not checked. The import dialog doesn't say so yet.

## Evidence so far

From one developer's machine (macOS, git 2.39), 2026-11-13, plus a reading
of both repos' code for piece 5. The scripts are not in the repo. None of it
stands for the general case on its own.

- **Start facts.** For 46 Claude Code sessions across 5 repos, the first
  request's short hash matched HEAD from the reflog at the first message, and
  `gitBranch` matched `Current branch`, every time. For 60 Codex sessions,
  `session_meta.git` matched the reflog, once timed by the first turn (one
  thread was created 90 minutes before its first turn, with a pull in
  between). Sessions in scratch folders had `gitBranch: HEAD` and no status
  block.
- **Bundles.** A 103 MB repo with 10,799 commits bundled to 99 MB in about two
  seconds. An incremental bundle of 5 commits came to 50 KB. A bundle with an
  unreferenced commit, made from a borrowing repo, carried it and left the
  developer's repo untouched. A shallow clone's bundle failed to clone alone
  and fetched cleanly with the shallow list in place. Several of the larger
  repos on that machine were depth-1 clones (57–85 MB on disk against
  0.7–2.9 GB of history on GitHub), which bundling as they are keeps small and
  faithful.
- **Transcripts.** Claude Code 2.1.300 and later also record each API request
  (`api-request`, `api-request-shape`, `api-request-blob` entries). This
  design doesn't need them.

To test before calling it general: other harness versions; Linux and
Windows; repos with no remote, several remotes, or a non-GitHub host; partial
clones; LFS; submodules; monorepos of several gigabytes; worktrees outside
the home folder; reflogs turned off; two machines importing one repo.

## Open questions

- **Uploading without the gateway:** offer plugin-setup's per-harness plugins
  to an organization that never sets up the gateway, or leave the gateway as
  the only ongoing path?

Where parsing runs, how the adapters are shared, the import marker and Claude
Code through our assembler were open here and are settled (Decisions).

## Order of work

1. **The conform step and its diff** (piece 5): the same sessions built from
   captures and from their transcripts, compared. It decides how much of the
   table is real work.
2. **The server:** upload route, `session_uploads`, the parse loop, the
   rebuild guard, attachments to the blob store.
3. **The client:** plugin-setup's backfill with the changes in piece 1
   (`--harness all`, `CLAUDE_CONFIG_DIR`, `--dir`), the import token, the
   Import page (a dialog on Sessions since #257).
4. **Repos and starts:** bundles, start facts, intake into the mirror,
   readiness.
5. **Whole-session studies** (piece 9): readiness by path, configs with a
   `model_id` of their own, picking without labels, and the dialog's first
   form. This is what the onboarding flow needs.
6. **Attachments by hash**, on both paths.
7. **Studies that route by signals, on imports:** classifying from the
   document.
8. **Uncommitted starts** from Claude Code's file history.

As of 2026-12-11, steps 1 to 5 and 7 are done; 6 and 8 are open.

## Status

*2026-12-11: steps 1 to 5 are built and on main (#196, 2026-11-20), step 7
with #252, and Antigravity with #294. The steps below are as each was built
and first run; later changes are noted where they apply.*

### Step 1: the converter

The converter is `control-plane/packages/import` (`@tuneloop/cp-import`):

- `src/enterprise/`: enterprise's parse layer, copied verbatim. `pnpm
  import-drift` byte-compares it against an enterprise checkout.
- `group.ts`: `analyze.ts`'s trim, grouping and merge.
- `build.ts`: the entry. `build(harness, paths)` takes transcript files;
  `buildOpencode(uploads)` takes plugin-setup's `opencode-raw` rows.
- The conform step, one module per harness: `conform.ts` (Claude Code),
  `codex.ts`, `pi.ts`, `opencode.ts`, sharing `event.ts` and `openers.ts`.
- `antigravity.ts` (#294): Antigravity has no enterprise adapter, so this
  builds its document directly and marks its openers through `openers.ts`.

**Turns are named, not requests.** The readers key a turn on the message that
opens it, and a transcript holds no request. So an import puts `requestId`
and `turnKind` (`user` or `subagent`) only on the messages the developer
sent; `requestId` is the id of the turn's first such message. A compaction's
summary opens no turn. A reply the provider refused (nothing in it, nothing
billed) is no reply, so a retry goes with the message it repeats.

**The diff** is `python -m tuneloop_mining.import_diff`. Run against one
machine's sessions that the gateway also captured:

| Harness | Sessions | Captured turns the import matches |
|---|---|---|
| Claude Code | 108 | 928 of 946 |
| Codex | 44 | 100 of 105 |
| pi | 5 | 11 of 11 |
| OpenCode | 7 | 14 of 16; the other 2 open at the same message |

The scripts that build and total it are not in the repo.

Differences that are expected (the import's on purpose, or the wire's):

- A compaction's summary is a captured turn only (16 Claude Code, 3 Codex).
- Prompts typed mid-turn show as imported turns only (51): prod rows from
  before `ddd9ca0` recorded them as `continuation`, and `turn_kind` is never
  recomputed.
- The harness's own text sent with a prompt; the diff compares it away.
- OpenCode's system prompt is a captured `context` mark only. OpenCode doesn't
  keep it, and no reader reads the mark.
- A tool's result with an image: the capture keeps what went over the wire,
  the import what the harness recorded.
- When OpenCode couldn't read an attached file, it wrote an error into the
  prompt it sent; its database has the prompt as typed.
- An MCP call with no arguments: `{"_raw": ""}` captured, `{}` imported.
- A retry after a call the gateway refused before recording opens at the
  first try, so its turn starts earlier.

Open in step 1:

- **Attachments:** only Codex fills the markers (`sha256`). Claude Code, pi
  and OpenCode don't yet. OpenCode's file parts hold data URLs, as Codex's do.
- **Claude Code:** it stores Bash commands without the model's leading
  `cd <dir> &&`, which needs a decision (undo the stripping, or accept the
  difference for imports). Branches a rewind left aren't marked abandoned
  (6). System marks such as `turn_duration` aren't written.
- **Codex:** a paginated `/fork` holds no copied history. acorn reads more
  calls out of an `exec` program than `exec.rs` does. The compaction
  handling is provisional.
- **pi and OpenCode, with no local data to check against:** compaction, pi's
  `!` commands (`bashExecution`) and extension messages, OpenCode's synthetic
  parts, pi forks. A pi file with branches makes a document per branch, as
  enterprise splits it.

Gateway bugs the diff found:

- **AL-271:** a Codex compaction is read as `history_branch`, and the work
  before it is marked abandoned.
- **pi's tools are read as `other`** when pi's user agent says `pi`:
  `Vocabulary::of` in `assemble.rs` maps only the older `Anthropic` label to
  pi.

### Step 2: the server

The server takes plugin-setup's upload as it is today, so its published
client works against it unchanged.

- **The import token** is an `api_keys` row of kind `import` (gateway
  migration 060). `POST /api/import/tokens` mints one for the viewer
  (`tl_imp_…`); Gateway → Keys lists it and revokes it. `Store::active_keys`
  loads only kind `gateway`, so the gateway refuses it. An imported session's
  `key_id` is its token, so its owner comes through `api_keys.user_id` as a
  captured session's does, and no reader changed.
- **`POST /api/ingest/transcript`** (`routes/ingest.ts`) checks the token,
  the format, the gzip and the bundle, stores the upload in
  `session_uploads` (control-plane migration 016) and answers. The same bytes
  twice are one upload.
- **The parse loop** (`import-loop.ts`, in the control plane's process)
  claims uploads under a lease, writes each bundle to a temporary folder for
  the adapters, and writes the `sessions` row and `session_blobs` document.
  An upload is due until it has been parsed under the current
  `IMPORT_VERSION` (`packages/import/src/upload.ts`), so a bump parses every
  stored upload again.
- **The import marker is `cost_source = 'import'`.** An imported row has no
  captures and no `parse_version`, and its `first_prompt` follows
  `assemble.rs`'s rule (`summary.ts`).
- **Captured wins.** The import never writes over a row that has captures, a
  row the gateway opened, someone else's session, or a document that ends
  later. `router sessions` skips an imported row until the gateway captures
  the session; its rebuild then replaces the document and sets `cost_source`
  back to `gateway`.
- **A session that grew** arrives with a new hash. Its document is replaced,
  and its older uploads are deleted once the new one parses.
- **OpenCode** uploads one bundle per session. A subagent's rows go into its
  root's document, so each parse builds the whole family from each session's
  newest upload. A subagent that arrives before its root waits for it.

Run end to end (2026-11-16): plugin-setup 0.2.0's backfill against the built
server on a scratch database, from one machine's sessions. All 87 uploads
parsed (15 Claude Code, 15 Codex, 15 pi, 42 OpenCode). The Sessions API lists
85 sessions, each with its owner: OpenCode's 2 subagents went into their
roots. A second backfill stored only the session that had grown since.

Found by that run, not handled yet:

- **Codex guardian threads become sessions.** A thread with `thread_source:
  guardian_review` names a parent, but plugin-setup folds only
  `thread_source: subagent` into its root, so it uploads a guardian thread as
  a session of its own (3 of the 15). The gateway makes them side calls that
  are never mined. The import's own client skips them (step 3).
- **A Codex `/fork` arrives without its parent.** plugin-setup uploads a fork
  as its own session, so its inherited history isn't trimmed
  (`trimInheritedPrefix` needs the parent in the same set). The step-1 smoke
  built forks with their parents, so the diff didn't show it.

Open in step 2:

- **Attachments** aren't stored in the blob store yet. The control plane can
  write it since step 4 (`cp-config/blob-store.ts`).
- **The loop parses in the request process.** A large upload's parse holds
  the event loop while it runs.

### Step 3: the client

`control-plane/packages/import-client` is plugin-setup's backfill (0.2.0,
6e722b0): its discovery, bundles, Codex grouping, OpenCode reader, git
context and upload, without the live hooks, the plugin generators or the
skills report. On top of it:

- **Every harness by default** (`--harness` narrows it), `CLAUDE_CONFIG_DIR`
  for Claude Code, `XDG_DATA_HOME` for OpenCode, and `--dir` (enterprise's
  `cwdAllowed`).
- **OpenCode is cut by `--since` and `--limit` too**, a session and its
  subagents together, so no subagent goes without its root.
- **Left out, and counted:** Codex guardian threads (`thread_source:
  guardian_review`), and Codex threads opened and never used (nothing past
  `session_meta`), which made empty sessions.
- **`--dry-run` previews** sessions and sizes by harness and repo (a
  removed worktree's under the repo it was a worktree of), a folder that no
  longer exists, and what is left out with why.
- **Its version is its own** (0.3.0 at this step, above plugin-setup's;
  0.4.0 since step 4, in `import-client/src/version.ts`), and `node:sqlite`
  loads only for OpenCode (and since #294 Antigravity), so a Node without it
  still imports the rest.

The server's build bundles it to `dist/import-client/cli.js`; the server
packs that into the tarball at startup (`import-client.ts`) and serves it at
`/api/import/client/<file>`, public like the upload. `GET
/api/import/client` names it for the Import transcripts dialog on Sessions
(the **Import** tab until #257, 2026-12-01; `/import` now redirects to
`/sessions?import=1`) and for onboarding's Import step, which show the
command filled in, with its dry run.

Run end to end (2026-11-16): the built server on the scratch database, the
command from the page through `npx -y` from that URL: 24 sessions from the
last two days uploaded and parsed, every repo session with a start commit.

### Step 4: repos

The client sends the repos of the sessions it sent, and the mining worker
takes each into the organization's mirror, with or without a GitHub App.

- **The client** (`packages/import-client/src/repos.ts`, 0.4.0). One repo
  per common git folder among the folders the sessions worked in (each
  transcript's `cwd` values; a folder removed since, such as a cleaned-up
  `.claude/worktrees/x`, is looked for from the nearest folder above it,
  short of a repo at the home folder). From `git log -g --all`, over a window
  from the repo's first session's start, less an hour: the default branch;
  every branch a worktree has checked out, HEAD moved to or from, or that
  moved; their remote-tracking branches; and the commits those reflogs name
  in the window, and where each stood when it opened, that none of them
  reaches, as `refs/tuneloop/kept/<commit>`. The bundle is cut from a
  temporary bare repo that borrows the developer's objects, less the commits
  the server already holds; with nothing new, the refs alone go. A partial
  clone is left out and counted. `--no-repos` sends the sessions alone, and
  `--dry-run` lists each repo with its folder, its branches and its size on
  disk, and counts the sessions no repo was read for at all.
- **Other repos a session used** (`reads.ts`): the paths its tool calls'
  inputs name, by mining's rule (`start.others`), never their results: the
  path fields, the home-folder paths in a command, the files a Codex patch
  names. Subagents' transcripts and Codex sub-agent threads count. Each path's
  repo goes as any other (a repo at the home folder never does), counted as
  "read by N sessions", and mining checks it out beside the session's own.
  `--dir` picks sessions alone (decided 2026-11-16): a session it keeps sends
  the other repos it read, wherever they are.
- **The control plane** (`routes/import-repos.ts`). `POST /api/import/repos`
  names each repo's mirror and lists the commits the server holds of it, from
  the bundles a mirror has taken. `POST /api/import/repos/bundle` streams the
  bundle into the blob store and writes a `repo_bundles` row (gateway
  migration 061). The control plane now writes the blob store itself
  (`cp-config/blob-store.ts`: the gateway's layout and variables), through a
  temporary file, so a bundle is never held in memory and nothing partial is
  stored. With no store configured both routes answer 503, and the client
  still sends the sessions. On Kubernetes the control plane's new
  `control-plane` ServiceAccount needs the gateway's S3 policy through IRSA
  (`deploy/k8s/control-plane.yaml`).
- **Names.** `owner/name` on GitHub, as the App names it, so an import and
  the App share a mirror; `host/path` elsewhere; `local/<machine>/<folder>`
  with no remote. Mining (`mirror.repo_of_remote`) and the control plane
  (`cp-import/repos.ts`) test against one fixture,
  `mining/tests/fixtures/remote-names.json`. Mirrors are listed at any depth,
  and a working folder matches a mirror by its name's last part.
- **The mirror** (`Mirrors.intake`). Each machine's refs go under
  `refs/imported/<machine>/{heads,remotes/origin,kept}/`, and nothing prunes
  them. `Mirror.branches` reads them after GitHub's branches and the sync's
  record, a remote-tracking branch before the developer's own. A shallow
  clone's bundle is taken with its shallow list, and a mark goes once the
  mirror holds what lies behind it. A mirror an import made takes the App
  later as a partial clone. A checkout of a repo with no remote has no
  `origin`, and its branches are local ones.
- **The worker.** `GitHub.sync` takes each bundle a mirror hasn't
  (`tuneloop-bundles.json` in the mirror), each repo's oldest first, so a
  mirror lost since is made again from its bundles. One that won't take is
  tried three times, and its repo's later bundles wait for it. An
  organization with no App has no token and asks nothing of GitHub, and the
  background sync covers every organization with an import.
- **Readiness.** A study needs a GitHub App or an imported repo.

Run end to end (2026-11-16) on the scratch database: the built server and
client, over two days of one machine's sessions, sent one repo (5.4 MB, 17
branches, 7 commits no branch reached); a second run sent 12 KB. The worker
took both. Of the organization's imported sessions, every declared start
resolved in the imported mirror (Claude Code 13 of 13, Codex 15 of 15); pi
and OpenCode sessions in that repo resolved to the default branch, guessed;
the rest ran in scratch folders, or in repos that run didn't send. A checkout
built from the mirror stood at the start commit, clean, with 17 branches as
`origin/*`.

Open in step 4:

- **Relative paths** a session reached through `cd` don't name another repo:
  following its shell is mining's (`start._shells`), and the client reads
  absolute and home-folder paths alone.
- **Starts from the reflog** (piece 7). pi and OpenCode starts are still
  guessed from the default branch, and a checkout in a folder not named like
  its remote finds its mirror only by a commit.
- LFS objects and submodules aren't sent; partial clones are left out.
- Two machines' branches of one name: the first machine by id wins.
- A bundle the worker gives up on is said only in its log.
- **AL-304:** imported repos lose branches deleted before the import. The
  client sends only branches that still have a `refs/heads/<name>` on the
  machine (`repos.ts`), so a session that worked on a branch merged and
  deleted since finds no such branch in an import-only mirror, though the
  mirror holds its commits.

### Toward studies on imports

- **Openings.** The worker reads a turn's opening from `requests.turn_kind`,
  and an import has no request rows. `worker._openings` now adds what the
  document declares (`Document.declared_openings`: `turnKind`), so spans,
  drafts and study prep see an imported session's turns.
- **Starts from the transcript** (`start.ts`), in the gateway's order. Claude
  Code records the git status block it sends as a `session_context`
  attachment (`attachment.context.gitStatus`), in every session run in a
  repo here, 2.1.288 to 2.1.325; the import reads the main thread's first,
  under the gateway's source, `claude_code_git_status`. A Codex rollout's
  `session_meta.git` gives the full commit, the branch and the remote, under
  a source of its own, `codex_session_meta` (declared in `model.rs`).
  Otherwise, and for pi and OpenCode, the working directory alone. The
  reflog (piece 7) is still the client's.
- **Diffed** against the captured starts: Claude Code matches in all 108
  sessions. Codex matches commit and remote in all 44, and differs as
  expected: the source, a branch only the rollout has, `dirty` only the
  turn header has, and, once, the folder (the rollout's is where the session
  ran, below the checkout; the header names the checkout, and `_root` walks
  up to it either way).

- **Repos** (step 4): imported sessions' starts resolve in mirrors filled
  from the developer's clones.

- **Whole-session studies** (step 5).

- **Picking by signals** (step 7: `router labels`, AL-308, #252). An
  imported session's turns are the ones its document declares
  (`session::imported`: a user message with `requestId` and `turnKind`),
  each read as the request that
  opened it would have carried it: its thread through the turn's last
  message, from its last compaction, without what a rewind left, in the
  Messages format, through the extraction captured openers go through. Each
  is asked with the organization's classifier and recorded in
  `classifications` alone, under its organization and session (073), since
  the ids are the harness's. `labelled_turns` reads them back by the turn's
  id, so `sessions` and `routes` read as they do for captured sessions.
  Limits: a turn short of data isn't re-run (there are no continuations);
  an import records no headers, so header signals are empty and the prompt's
  repo is `unknown`; a transcript keeps no `@`-mention expansions.

### Step 5: whole-session studies

A study of models alone, with no signals, classifier or published routing:
the onboarding path (piece 9).

- **Configs of one model** (`createStudy`, `study-rule.ts`). A rule with no
  entries makes a config of each model it tries, which runs as that model,
  with no draft. One equal to a one-model baseline is left out, as one equal
  to the base routing is. Drafts, and with them the published routing and
  the validator, are made only for entries or a current-routing baseline
  (`routesBySignals`).
- **Readiness by path.** Every study needs providers, a sandbox setup with
  its mining model and key, and repos (`unready`). Routing by signals, or a
  current-routing baseline, also needs a published routing and a classifier
  (`unreadySignals`).
- **Picking labels nothing** when a study has no draft (`pick.py`). Each
  session's main-thread turns come from its document, as prep reads them
  (`worker.turn_counter`), and every turn is touched: exposure 1, nothing
  spent. A one-model candidate against the base routing is compared turn by
  turn, as before.
- **Prep needed no change.** Its document steps (openings, the whole-thread
  span, the draft, the halves, the decisions' conversation) pass for every
  imported session with turns in the scratch database (116 of 121; the
  other 5 are plugin-setup's uploads of Codex guardian and never-used
  threads, which the import client now leaves out). Where the step-4 mirrors
  were filled, every start that resolves builds its reference's replay plan:
  63, none dropped. A prep test pins declared openings.
- **Prices.** The gateway's `POST /internal/price` prices calls named by
  their model alone (`pricing::price_of_model`: a Bedrock id by its vendor,
  else every list by `price_for`'s rules, a leading `provider/` dropped; the
  lists that answer must agree, so an open model hosts serve at different
  rates is unpriced). The parse loop sends every reply's model and tokens and
  writes the sum as `cost_usd`; none when nothing is priced or the gateway
  can't be asked. IMPORT_VERSION 3 prices the stored uploads.
- **The dialog** opens on Models to try and a baseline model, prefilled with
  the one the chosen sessions first replied with (`usualModel`). "Route by
  signals", closed below, holds the entries, the current-routing baseline
  and the base routing, and says what is missing when the organization
  can't route.
- **`/benchmarks?new=imported`** opens New study on the viewer's latest
  ten (the sessions list's hidden `imported=1`), none at random. The Import
  tab's "New study of my imported sessions" linked to it; that link went
  when Import became a dialog on Sessions (2026-12-01), and nothing links
  to it now.

Checked in a browser against a local control plane with the fake validator:
an organization with providers alone made a study of two models from its
imported sessions, with no draft validated.

Open in step 5:

- **A live study on imported sessions** (sandboxes and model spend): done,
  first on 2026-11-19 (below).
- The study page shows the rule as authored, so a model equal to the
  baseline is still listed under "tries".

### Antigravity (#294, 2026-12-09)

A fifth harness, on both sides:

- **The client** (`import-client/src/antigravity.ts`) reads
  `~/.gemini/antigravity-cli` and `~/.gemini/antigravity` (`GEMINI_CONFIG_DIR`
  and `ANTIGRAVITY_HOME` move them), and uploads each conversation with its
  subagents as one `antigravity-jsonl` bundle, with the working folder and
  the start commit, branch and remote read from git. `--harness antigravity`
  narrows to it.
- **The converter** (`packages/import/src/antigravity.ts`, step 1) builds the
  document. `IMPORT_VERSION` 4 parses the format, and also puts each
  session's repo, branch and working folder on its row.

Still open for studies, in order:

1. **Attachments** by hash (step 6).
2. **Uncommitted starts** from Claude Code's file history (step 8).

### A study end to end on one machine (done)

The goal (the user's, 2026-11-16): a study of imported sessions run on a
developer's own machine, everything under docker compose, the replays in
Docker containers, no Modal. CI had run the Docker provider only through
replay cells.

**`docker-compose.yml`**, at the root, and README's "With Docker Compose" is
the walkthrough a new user follows:

- **Services**, as `deploy/k8s` has them: Postgres 16, `router migrate`,
  the gateway, `router sessions` (grading reads a run's candidate session as
  it rebuilds it), the control plane's migrator and server, the mining
  worker (`snapshot`) and the replay loop (`replay`), all sharing one
  `TUNELOOP_CONFIG_KEY` from `.env`. No Redis: one gateway keeps its tables
  in memory.
- **Volumes:** one blob folder (`ROUTER_BLOB_DIR=/data/blobs`) for the
  gateway, `router sessions`, the control plane, mining and replay, in place
  of S3; the mirrors for mining; the gateway's spool; Postgres. The control
  plane runs as root here, since it writes into fan-out folders the gateway
  (root) may have made.
- **Docker sandboxes:** the host's `/var/run/docker.sock` in the mining and
  replay containers (sandboxes run beside them, and need no network: the
  relay carries their calls), and `SANDBOX_PROVIDERS=docker` on the control
  plane.
- **Published images (AL-280), or one build:** `docker-compose.yml` pulls
  the router, control plane and mining images of the version its `x-images`
  names, which CI publishes for amd64 and arm64
  (`.github/workflows/images.yml`); the sandboxes' base image
  (`ghcr.io/tuneloop/sandbox:2`, both architectures) and the harness image
  are public, and are the mining service's to pull. `docker-compose.build.yml`
  builds them all from the checkout instead: the gateway's image (root
  `Dockerfile`), the control plane's, mining's, which takes `router` from the
  gateway's image through a `service:gateway` build context (Compose 2.17+),
  and `mining/sandbox-image` natively as `tuneloop-sandbox:local`, named the
  deployment's default (`SANDBOX_BASE_IMAGE`, on the control plane and
  mining). The root `.dockerignore` leaves out `.claude`, `control-plane`
  and `mining`, so worktrees and `node_modules` stay out of the gateway's
  build context. The driver already finds libfaketime under
  `aarch64-linux-gnu`.
- **No `CONTROL_PLANE_ORIGIN`:** nothing in front rewrites Host, so
  `localhost` and `127.0.0.1` both pass the CSRF check and get an Import
  command that reaches the machine.

Done. The first run from a clean machine to a study's runs on Docker was on
2026-11-19, on the published images of release 0.1.2: `docker compose up`,
sign-up, an import from the host with its repo bundles, and two studies of
the imported sessions. Since #273 to #277, onboarding leads a new user
through the same path ([onboarding.md](onboarding.md)).

Gaps that remain on it: an imported session's attachments don't reach its
runs (step 6, attachments by hash), and Claude Code's stripped `cd <dir> &&`
is undecided (step 1).
