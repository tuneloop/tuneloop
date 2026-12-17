# Contributing to Tuneloop Router

Thank you for your interest in contributing!

## Repository Layout

- `crates/` — Rust workspace (`tuneloop-core`, `tuneloop-gateway`, `tuneloop-cli`).
- `control-plane/` — TypeScript/Node.js Fastify API, React web UI, and PostgreSQL store (`pnpm` workspace).
- `mining/` — Python service for session prep, replay, grading, and sandbox execution (`uv` + `pytest`).
- `deploy/` — Kubernetes (Kustomize) base manifests, example overlay, and AWS/client guides.
- `docs/user/` — User-facing documentation site ([VitePress](https://vitepress.dev/), served at `https://tuneloop.io/docs/`).
- `docs/internal/` — Internal engineering design and UX records.

## Running Services from Source (Without Docker)

To run the gateway and control plane directly against a local PostgreSQL instance during development:

1. **Create a database and shared environment:**
   ```bash
   createdb tuneloop_dev
   export DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_dev"
   export TUNELOOP_CONFIG_KEY="$(openssl rand -hex 32)"   # must match in both processes
   ```
2. **Run migrations (gateway first, then control plane):**
   ```bash
   cargo run -p tuneloop-cli -- migrate
   (cd control-plane && pnpm install && pnpm migrate)
   ```
3. **Start the gateway:**
   ```bash
   ROUTER_BIND=127.0.0.1:4318 cargo run -p tuneloop-gateway
   ```
4. **Start the control plane:**
   ```bash
   cd control-plane
   export TUNELOOP_GATEWAY_URL=http://127.0.0.1:4318
   export CONTROL_PLANE_COOKIE_INSECURE=1   # required over plain http://localhost
   pnpm build && node apps/server/dist/main.js
   ```
   For frontend hot reload, run `pnpm dev` alongside `pnpm --filter @tuneloop/cp-server dev:web` and open `http://127.0.0.1:4400`.

See [`docs/user/getting-started/configuration.md`](docs/user/getting-started/configuration.md) for the full environment variable reference.

## Running Checks Locally

CI runs all test and lint suites on every pull request (`.github/workflows/ci.yml`):

### Rust (`crates/`)

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

For Postgres- and Redis-backed integration tests, set `TUNELOOP_TEST_DATABASE_URL` and `TUNELOOP_TEST_REDIS_URL` and run:

```bash
cargo test --workspace --locked -- --ignored --test-threads=1 --skip write_the_frozen_prompt
```

For cross-process integration scripts (`scripts/*-check.py`), build both debug and release binaries first (`cargo build --workspace && cargo build --release --workspace`).

### Python (`mining/`)

```bash
uvx ruff@0.17.3 check .
uvx ruff@0.17.3 format --check .
cd mining && uv run --frozen pytest -q -rs
```

### Control Plane (`control-plane/`)

```bash
cd control-plane
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

### User Docs (`docs/user/`)

```bash
cd docs/user
pnpm install --frozen-lockfile
pnpm build
```

## Pull Requests

- Keep pull requests focused on a single change.
- Include tests for bug fixes and new behavior.
- Never commit live credentials, secrets (`secrets.yaml`, `.env`, `.claude.env`), or organization-specific overlays.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
