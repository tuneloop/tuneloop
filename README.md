# tuneloop-router

A protocol-preserving gateway for coding-agent traffic, and the control plane that configures it.

Two processes over one Postgres:

| | What it is | Where it lives |
|---|---|---|
| **gateway** (`tuneloop-gateway`) | The data plane. Proxies `/v1/messages` and `/v1/responses`, captures every request and response in full, and routes between models. Rust. | `crates/` |
| **control plane** | The web app. Organizations, people, providers, credentials, models, routing and gateway keys — all rows, so onboarding is a form rather than a redeploy. TypeScript. | `control-plane/` |
| `router` | The CLI: read what was captured, migrate, publish a configuration from a file, mint keys, run the classifier. | `crates/cli/` |

The gateway reads a **published snapshot** from Postgres and never a file; the control plane compiles one from its rows and asks the gateway to validate it before writing. `docs/control-plane.md` is the design and `deploy/README.md` is the cluster.

## Running the whole thing locally

### With Docker Compose

`docker-compose.yml` brings up every service on one machine: Postgres, the
gateway and its migrations, the session rebuilder, the control plane and its
migrations, and the mining and replay workers. Sandboxes are containers on
this machine's own Docker.

You need Docker 28 or later with Compose and Buildx (Docker 28 is required for
image mounts in local Docker sandboxes, and Buildx builds sandbox/harness
images) and, to import sessions, Node 22 or later on this machine. A study needs
memory and disk on the machine itself, not only in Docker's share of it: read
[Memory and disk](#memory-and-disk) before the first one.

The images are published to GitHub's registry and, until this repository is
public, private: sign in to it once, with a token that can read packages.

```sh
gh auth refresh -h github.com -s read:packages
gh auth token | docker login ghcr.io -u <your GitHub login> --password-stdin
```

Then:

```sh
echo "TUNELOOP_CONFIG_KEY=$(openssl rand -hex 32)" > .env   # once, and keep it
docker compose up -d
```

That pulls the images of the version `docker-compose.yml` names, about 2 GB.
The image sandboxes start from (about 1.8 GB) and the harnesses (about
1.4 GB) are public, and are pulled when the first session is prepped and the
first study starts. `TUNELOOP_CONFIG_KEY` seals every credential you enter,
so a new key means entering them again.

To run this checkout's own code instead, when you are working on it or its
version isn't published, build every image from source (Compose 2.17 or
later; about 14 minutes the first time, most of it the gateway's Rust
build):

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d
```

Then open <http://localhost:4400>. First-run setup walks you through creating
your admin account and either:

1. **Replaying existing sessions (recommended):** run the `npx` command shown
   on screen to import your local Claude Code, Codex, pi and OpenCode
   transcripts (plus the git repos they ran in), pick 1–3 sessions, connect one
   or more per-token API providers, and start a side-by-side study on local
   Docker sandboxes. *(Studies spend real money on your connected API keys for
   replays, user simulation, grading and judging.)*
2. **Capturing live sessions through the Gateway:** connect providers
   (including pass-through Claude or ChatGPT subscriptions), get a gateway key,
   and point your coding agents at `http://localhost:4318`.

You can also skip setup at any time and configure providers, keys (`Gateway`),
transcript imports (`Sessions`), and sandboxes/studies (`Benchmarks`) directly.

| | |
|---|---|
| Control plane | <http://localhost:4400> |
| Gateway | <http://localhost:4318> |
| Postgres | `127.0.0.1:5434`, user, password and database `tuneloop` |
| Logs | `docker compose logs -f mining replay` (or any service) |
| Stop | `docker compose down`; `down -v` also drops the volumes: the database, blobs and repo mirrors |
| Disk | Each studied session keeps a snapshot, often a few GB, and the harnesses are one image of about 1.4 GB: `docker images --filter label=tuneloop.dev/kind`. `docker image prune` leaves them; `prune -a` deletes them, and the studies that use them can't run again until they are made again |

The mining and replay containers are given this machine's Docker socket, to
start sandboxes beside them. Anything holding that socket controls Docker
here, so this setup is for one person's machine, not for a shared host.

#### Memory and disk

**Memory.** Size Docker's share of memory by the machine's RAM.
Docker Desktop's VM keeps the memory it has used, mostly as page cache, so
over a study it holds everything you gave it. On an 8 GB machine, give
Docker 4–5 GB (Settings → Resources). At 8 GB, macOS swaps, and one link of
a test binary in a sandbox can take 20 minutes.

The stack takes about 1.2 GB. On Docker, a study runs one sandbox at a time:
a session's prep and the runs take turns. A sandbox building a Rust
workspace's tests takes about 2.5 GB more, so raise the count only with that
much memory free for each extra sandbox. One setting holds it to one:
**Sandboxes at once**, under Benchmarks → Sandboxes (1 on Docker, 4 on
Kubernetes and Modal). It caps everything the organization runs, and a new
study's **Parallel runs** starts from it. The `mining` and `replay` services
in `docker-compose.yml` each take up to 4 at once (`--parallel 4`), so above
4, raise those too.

To tell whether Docker is swapping on a Mac (Apple Virtualization
framework), compare the VM's footprint with how much of it is in RAM:

```sh
pid=$(pgrep -f com.apple.Virtualization.VirtualMachine | head -1)
footprint -p "$pid" | grep -i footprint  # the Mac's memory the VM holds
ps -o rss= -p "$pid"                     # KB of it in RAM; the rest is compressed or swapped out
vm_stat | grep -E 'Swapins|Swapouts'     # run twice: rising counts mean swapping
sysctl vm.swapusage
```

A footprint near Docker's whole share with little of it in RAM, and swap
counts rising while a study runs, mean the machine is swapping. Give Docker
less memory, or run fewer sandboxes at once.

On Linux (Docker Engine directly on the host, with no VM):

```sh
docker stats --no-stream   # per-container memory and CPU
free -h                    # host RAM and swap
vmstat 2 3                 # watch si/so (swap in/out)
```

**Disk.** Everything a study writes lands on the machine's own disk.
On macOS Docker Desktop, Docker's disk is a file that grows as Docker writes,
up to the size set in Settings → Resources, and macOS swap uses the same disk.
Plan for about 5 GB of images (the stack, the sandbox image, the harnesses), a
snapshot of a few GB for each session studied, and a running sandbox's build: a
cold build of a Rust workspace's tests writes about 5 GB. If Docker's disk
fills, Postgres stops, and the stack goes down with it. Check both:

```sh
df -h ~           # free space on the machine
docker system df  # what Docker holds: images, containers, volumes, build cache
# macOS Docker Desktop: space Docker's disk file takes now (`ls -l` shows the max size)
du -h ~/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw
# Linux Docker Engine: free space on Docker's data root
df -h /var/lib/docker
```

### By hand

Everything below assumes a Postgres you do not mind being written to. The two
processes share one database and **each migrates its own tables**, so the order
in step 2 is not a preference.

#### 1. One environment, shared by every process

```sh
createdb tuneloop_dev

export DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_dev"
export TUNELOOP_CONFIG_KEY="$(openssl rand -hex 32)"   # 64 hex characters
```

`TUNELOOP_CONFIG_KEY` must be **the same value in both processes**. It seals
provider credentials and it derives the bearer the gateway's validator expects,
so two processes holding different keys fail at the first configuration edit
with a sentence saying exactly that — not at the first request. Save it: it is
the only thing that opens credentials already in the database, and there is no
second key slot to rotate through.

#### 2. Migrations, gateway first

```sh
cargo run -p tuneloop-cli -- migrate          # requests, api_keys, organizations, org_config_versions
cd control-plane && pnpm install && pnpm migrate   # users, auth_sessions, invites
```

`organizations` belongs to the gateway because the gateway reads it on every
request, and `users.org_id` references it — so `pnpm migrate` checks and refuses
rather than letting a foreign key fail with a missing relation.

#### 3. The gateway

```sh
ROUTER_BIND=127.0.0.1:4318 cargo run -p tuneloop-gateway
```

It boots with zero organizations and answers 401 to everything, which is
correct rather than broken: there is no seeded org and no single-tenant mode.
`DATABASE_URL` and `TUNELOOP_CONFIG_KEY` are both required to start.

| Also reads | Default | |
|---|---|---|
| `REDIS_URL` | unset | Shared prefix/pin tables. Unset is right for one process; **set and unreachable is fatal**, because the alternative is a silently worse cache hit rate |
| `ROUTER_SPOOL_DIR` | `spool` | The durable buffer in front of the writer |
| `ROUTER_SPOOL_KEEP` | `0` | Drained spool day-files to keep. The gateway deletes the rest once they're past a 6-hour grace after midnight UTC, because S3 and Postgres already hold them. Raise it to keep a local spool for debugging |
| `ROUTER_BLOB_DIR` | `blobs` | Where compressed bodies go, without S3 |

#### 4. The control plane

```sh
cd control-plane
export TUNELOOP_GATEWAY_URL=http://127.0.0.1:4318
export CONTROL_PLANE_COOKIE_INSECURE=1
pnpm build && node apps/server/dist/main.js
```

Open <http://127.0.0.1:4400> and **sign up** — that creates the organization and
makes you its owner. Everyone else joins by invitation, and the invitation is a
link you pass on by hand, because nothing here sends mail.

`CONTROL_PLANE_COOKIE_INSECURE=1` is the one that bites: a `Secure` cookie is
never sent over `http://`, so without it you sign in and land back on the sign-in
form with nothing to read.

| Also reads | Default | |
|---|---|---|
| `PORT` / `HOST` | `4400` / `0.0.0.0` | |
| `CONTROL_PLANE_ORIGIN` | unset | The external origin, for invitation links and the CSRF check. Needed only behind a proxy that rewrites `Host` |
| `PUBLIC_GATEWAY_URL` | unset | The gateway origin shown in setup snippets, when `TUNELOOP_GATEWAY_URL` is an in-cluster or container-network address |
| `BLOB_S3_BUCKET` (and `BLOB_S3_PREFIX`) or `ROUTER_BLOB_DIR` | unset | The gateway's blob store, set as the gateway has it. Imported repos are written there and refused with a 503 without one; `router labels` reads it |
| `ROUTER_BIN` | `router` | The binary the idle pass labels turns with ([docs/artifacts.md](docs/artifacts.md) §13). Without a working one, sessions get no labels and so no review links |
| `SANDBOX_PROVIDERS` | unset | Sandboxes this deployment offers for task replay: a comma list of `kubernetes` and `docker`; anything else stops the server at boot. Modal is always offered, on an organization's own token ([docs/session-analytics.md](docs/session-analytics.md)) |
| `SANDBOX_BASE_IMAGE` | ours | The public image sandboxes start from when an organization names none |
| `LOG_LEVEL` | `info` | |

For frontend work, `pnpm dev` runs the API under `tsx watch` and
`pnpm --filter @tuneloop/cp-server dev:web` runs Vite with hot reload, proxying
`/api` to the API.

#### 5. Configure, publish, and mint a key

In the UI, on the **Gateway** tab: add a provider and its credential and pick its
models, set up signals and routing, then **Publish** from the bar across the top,
which shows whenever the draft differs from the version running. Or send the whole
thing to `POST /api/config/import`, which takes the YAML the gateway reads
(`crates/core/data/example-config.yaml` is a complete one to copy; the UI's paste box
is gone). An imported document cannot carry a credential (set those on the provider
card afterwards), and a `providers:` or `routing:` block replaces that section entirely. The gateway must be reachable to *edit* as well as to
publish — the vocabulary the forms offer and the ~15 invariants are both its,
which is what stops a second definition of "valid" existing here. A refusal is a
422 you fix by editing; an unreachable gateway is a 503 an operator fixes.

Then mint a gateway key on the **Keys** tab. That is what a client sends:

```sh
curl http://127.0.0.1:4318/v1/messages \
  -H "x-tuneloop-key: tl_sk_…" -H 'content-type: application/json' \
  -d '{"model":"claude-haiku-4-5","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

`x-api-key` and `Authorization: Bearer` also carry a gateway key;
`x-tuneloop-key` is preferred because it leaves the caller's own
`Authorization` header free to be forwarded.

**A publish, a new key and a revocation all reach the gateway on one 30-second
reconcile pass.** A 401 or a stale configuration in the seconds after any of the
three is the schedule, not a bug. `/healthz` is not a readiness signal for one
organization either — `orgs_serving` counts every organization in the database.

#### Optional

- **GitHub and Jira** — for the Artifacts tab (pull requests, tickets and what
  they cost) and Benchmarks' repo history:
  [deploy/INTEGRATIONS.md](deploy/INTEGRATIONS.md).

- **Classifier worker** — fills `task_type` on captured turns, one worker per
  organization: `cargo run -p tuneloop-cli -- classify` (`--once` for a single
  batch).
- **A configuration from a file**, without the UI:
  `router publish --org <id> --config <path>`. The file is a *source* format: it
  may name environment variables holding credentials, which are read and sealed
  here and which no published snapshot can express.

## Tests

```sh
export TUNELOOP_TEST_DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_check"

cargo test                                    # the Rust tree
cargo test -p tuneloop-core -- --ignored --test-threads=1 --skip write_the_frozen_prompt   # the Postgres-backed store tests (and Redis ones: TUNELOOP_TEST_REDIS_URL)
(cd control-plane && pnpm typecheck && pnpm test)
(cd mining && uv run pytest)
```

A missing test database is a hard failure rather than a skip on both sides: the
TypeScript suite is the only coverage of the authorization surface, and a skip
would report green while verifying none of it.

`scripts/*-check.py` drive real binaries against mock upstreams, including the
two pairs of tests that hold the cross-language fixtures together
(`crates/core/data/sealed-vectors.json` and `key-vectors.json`, each read by one
test in each language). Run `cargo build --workspace && cargo build --release
--workspace` first: some scripts exec `target/debug`, the rest `target/release`.

### Lint

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
uvx ruff@0.17.3 check . && uvx ruff@0.17.3 format --check .   # scripts/, deploy/, mining/ (ruff.toml)
(cd control-plane && pnpm lint)                                # ESLint, then prettier --check
```

`cargo fmt`, `uvx ruff@0.17.3 format .` and `pnpm format` fix formatting.

### CI

`.github/workflows/ci.yml` runs all of the above on every pull request and push
to `main`: lint and tests per language, the Postgres- and Redis-backed tests
against service containers, and every `scripts/*-check.py` against fresh debug
and release builds.
