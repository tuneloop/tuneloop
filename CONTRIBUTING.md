# Contributing to Tuneloop Router

Thank you for your interest in contributing!

## Repository Layout

- `crates/` — Rust workspace (`tuneloop-core`, `tuneloop-gateway`, `tuneloop-cli`).
- `control-plane/` — TypeScript/Node.js Fastify API, React web UI, and PostgreSQL store (`pnpm` workspace).
- `mining/` — Python service for session prep, replay, grading, and sandbox execution (`uv` + `pytest`).
- `deploy/` — Kubernetes (Kustomize) base manifests, example overlay, and AWS/client guides.

## Running Checks Locally

CI runs all four suites on every pull request (`.github/workflows/ci.yml`):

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

## Pull Requests

- Keep pull requests focused on a single change.
- Include tests for bug fixes and new behavior.
- Never commit live credentials, secrets (`secrets.yaml`, `.env`, `.claude.env`), or organization-specific overlays.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
