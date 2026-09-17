# tuneloop control plane

The web application that makes the gateway multi-tenant. Organizations, their people, and — from C1
— their providers, models, routing and keys, all in Postgres, so onboarding is a form rather than a
redeploy. `docs/control-plane.md` in the repository root is the design; this file is how to run it.

## Two migration runners, one database

The gateway and the control plane share a database and **each migrates its own tables**. The split is
by reader:

| Owner | Ledger table | Tables |
|---|---|---|
| `router migrate` (Rust) | `schema_migrations` | `requests`, `api_keys`, `organizations`, `org_config_versions` |
| `pnpm migrate` (here) | `control_plane_migrations` | `users`, `auth_sessions`, `invites` |

`organizations` belongs to the gateway because the gateway reads it on every request. This package
*depends* on that table and never creates it, so **`router migrate` runs first, always** — in the
cluster as the init container it already is. `pnpm migrate` checks and says so rather than letting a
foreign key fail with a missing relation.

## Running it

```sh
pnpm install

export DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_dev"

# The gateway's tables first. From the repository root:
cargo run -p tuneloop-cli -- migrate

pnpm migrate            # users, auth_sessions, invites
pnpm build              # the SPA into apps/server/dist/client, then the server
CONTROL_PLANE_COOKIE_INSECURE=1 node apps/server/dist/main.js
```

Then open <http://127.0.0.1:4400>, and sign up. **Signing up creates an organization** and makes you
its owner; everyone else joins by invitation. There is no bootstrap mode and no seeded row — a
self-hosted deployment is one organization that signed up on its own hardware.

For frontend work, `pnpm dev` runs the API under `tsx watch` and `pnpm --filter @tuneloop/cp-server
dev:web` runs Vite with hot reload, proxying `/api` to the API.

### Environment

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | The same database the gateway uses |
| `PORT` / `HOST` | no | Default `4400` / `0.0.0.0` |
| `CONTROL_PLANE_ORIGIN` | no | The external origin, for invitation links and the CSRF check. Needed only behind a proxy that rewrites `Host` |
| `CONTROL_PLANE_COOKIE_INSECURE` | no | `1` for plain-HTTP localhost. A `Secure` cookie is never sent over `http://`, so login silently fails without this in development |
| `LOG_LEVEL` | no | Default `info` |

## Tests

```sh
export TUNELOOP_TEST_DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_check"
pnpm typecheck && pnpm test
```

**A missing test database is a hard failure, not a skip.** The suite is the only coverage of the
authorization surface, and a skip would report green while verifying none of it. Each test file gets
its own Postgres schema, with both migration sets applied in the order a deployment applies them.

Route tests go through `app.inject()` rather than calling the store, because the property being
tested is not "the queries filter correctly" — it is that no route, at any role, with a deliberately
chosen foreign id, returns or changes another organization's row.
