---
title: Docker Compose
---

# Docker Compose

`docker-compose.yml` runs the entire Tuneloop stack on a single machine: PostgreSQL, the Rust gateway, the session rebuilder, the control plane UI/API, and the replay preparation and execution workers. Replay sandboxes run as network-isolated containers on your machine's local Docker daemon.

::: warning Single-user workstation setup
The `mining` and `replay` containers mount `/var/run/docker.sock` so they can launch sibling sandbox containers. Because Docker socket access grants control over the local Docker daemon, use Docker Compose on an individual developer machine rather than a shared multi-tenant server. For shared team deployments, see [Kubernetes](/getting-started/kubernetes).
:::

## Prerequisites

- **Docker 28 or later** with **Docker Compose** and **Buildx** *(Docker 28+ is required for image mounts in local Docker sandboxes, and Buildx builds repository sandbox images)*
- **Node.js 22 or later** on your host machine *(used by the `npx` command that imports existing local session transcripts)*
- **~10 GB of free disk space** *(more if replaying sessions across large repositories; see [Memory and Disk Sizing](#memory-and-disk-sizing))*

## Quick Start

Clone the repository, generate an encryption key in `.env`, and start the stack:

```sh
git clone https://github.com/tuneloop/tuneloop.git
cd tuneloop
echo "TUNELOOP_CONFIG_KEY=$(openssl rand -hex 32)" > .env
docker compose up -d
```

::: warning Keep your `TUNELOOP_CONFIG_KEY`
`TUNELOOP_CONFIG_KEY` encrypts every provider API key, GitHub App credential, and Jira token stored in Postgres. Generate it once and keep `.env` intact. Changing it later makes previously saved credentials unreadable until you re-enter them.
:::

`docker compose up -d` pulls the published multi-arch images (`linux/amd64` and `linux/arm64`) from GitHub Container Registry (~2 GB). The base sandbox image (~1.8 GB) and coding-agent harness image (~1.4 GB) are pulled automatically the first time you prepare and run a session replay study.

## First-Run Onboarding

Open **http://localhost:4400** in your browser. First-run setup creates your admin account and organization, then walks you through two ways to start:

1. **Replay existing local sessions (recommended first step):**
   - Run the `npx` command shown on screen to import existing transcripts (and git repositories) from Claude Code, Codex, OpenCode, pi, or Antigravity on your machine.
   - Select 1–3 sessions, connect at least one **per-token API provider** (such as Anthropic API, OpenAI API, AWS Bedrock, Gemini, Fireworks, or OpenRouter), and start a side-by-side comparison study.
   - *Note:* Batch replays spend real API credits for candidate runs, user simulation, grading, and pairwise judging (an estimated cost is shown before you start). Pass-through Claude and ChatGPT subscriptions cannot run batch replays.
2. **Capture live sessions through the Gateway:**
   - Connect your model providers (both per-token API keys and pass-through Claude or ChatGPT subscriptions work for live traffic).
   - Create a gateway key (`tl_sk_…`) and point your coding agent at `http://localhost:4318`.

You can also skip the wizard at any time to configure providers and keys under **Gateway**, import transcripts under **Sessions**, or configure sandboxes under **Benchmarks**.

## Ports & Operations

| Resource | Address / Command |
|---|---|
| **Control Plane UI** | `http://localhost:4400` |
| **Gateway Endpoint** | `http://localhost:4318` |
| **PostgreSQL** | `127.0.0.1:5434` (user, password, and database: `tuneloop`) |
| **Follow logs** | `docker compose logs -f gateway control-plane mining replay` |
| **Stop stack** | `docker compose down` |
| **Reset all data** | `docker compose down -v` *(drops Postgres, captured blobs, and repo mirrors)* |

### If a Port Is Already in Use

If `docker compose up -d` fails with `port is already allocated` or `address already in use`, something else is using port `4400`, `4318`, or `5434`. Often it is another Tuneloop stack, whose containers restart whenever Docker does. `docker ps` lists the containers and their ports.

Stop whatever holds the port, then remove the half-started containers before you try again:

```sh
docker compose down   # keeps your data
docker compose up -d
```

Don't skip `docker compose down`. Docker can leave the container that failed without a network, and the next `up` reuses it. `migrate` then exits with `failed to lookup address information: Name or service not known`, even though the port is free.

If only PostgreSQL's port clashes, you can move it instead: set `TUNELOOP_POSTGRES_PORT` in `.env` to a free port, then run the same two commands.

## Building from Source

If you are developing on Tuneloop locally or testing an unpublished commit, build the images directly from your checkout (requires Compose 2.17+; first build takes ~10–15 minutes, mostly compiling the Rust workspace):

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d
```

## Updating

To pull the version pinned in `docker-compose.yml` after `git pull` (or after setting `TUNELOOP_VERSION=<tag>` in `.env`):

```sh
docker compose pull
docker compose up -d
```

Database migrations run automatically via the `migrate` and `control-plane-migrate` init services before the gateway and control plane start.

## Memory and Disk Sizing

### Memory

Size Docker's memory allocation according to your machine's total RAM. On macOS, Docker Desktop's Linux VM retains page cache up to the full limit you allocate. On an 8 GB Mac, allocate **4–5 GB** to Docker (Settings → Resources); allocating all 8 GB starves macOS and causes heavy swap during compiled-language test builds inside sandboxes.

- The idle Tuneloop stack uses ~1.2 GB of RAM.
- On local Docker, **Sandboxes at once** (under **Benchmarks → Replay environment → Configure**) defaults to **1** so session preparation and candidate runs take turns safely.
- A sandbox compiling a large workspace (such as Rust or C++) can use ~2.5 GB of RAM. Only increase **Sandboxes at once** if you have ~2.5 GB of headroom per additional concurrent sandbox.

To check whether Docker Desktop is swapping on macOS (Apple Virtualization framework):

```sh
pid=$(pgrep -f com.apple.Virtualization.VirtualMachine | head -1)
footprint -p "$pid" | grep -i footprint   # host memory footprint held by the VM
ps -o rss= -p "$pid"                      # KB resident in RAM (rest is compressed/swapped)
vm_stat | grep -E 'Swapins|Swapouts'      # run twice while a study runs; rising = swapping
sysctl vm.swapusage
```

On Linux (native Docker Engine, no VM):

```sh
docker stats --no-stream
free -h
vmstat 2 3
```

### Disk

Plan for:
- ~5 GB for stack, base sandbox, and harness images
- A snapshot image of a few GB per studied repository/session (`docker images --filter label=tuneloop.dev/kind`)
- Temporary build artifacts inside running sandboxes (e.g., ~5 GB during a cold Rust workspace build)

::: tip Cleaning up Docker images safely
`docker image prune` leaves Tuneloop's snapshot and harness images intact. `docker image prune -a` deletes them, so studies referencing pruned snapshots cannot re-run until prepared again. If Docker's virtual disk fills completely, PostgreSQL stops accepting writes until space is freed.
:::

Check disk usage on host and inside Docker:

```sh
df -h ~
docker system df
# macOS Docker Desktop virtual disk usage:
du -h ~/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw
# Linux Docker Engine:
df -h /var/lib/docker
```
