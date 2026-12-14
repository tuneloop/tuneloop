# tuneloop control plane

The web application in front of the gateway. It keeps what makes the gateway multi-tenant
(organizations, their people, providers, routing and gateway keys) in the Postgres the gateway
shares, so onboarding is a form rather than a redeploy. It also serves the screens built on what the
gateway captures: sessions, benchmarks and metrics.

This file is how to run the package, and the rules that span it and the gateway. Each feature's
design and decisions are in `docs/`: [`control-plane.md`](../docs/control-plane.md) for this
application; `provider-types-and-catalog.md`, `custom-providers.md`, `session-analytics.md`,
`studies.md`, `metrics.md` and `artifacts.md` for what sits on it.

## Running it

The whole stack (Postgres, both migration runners, the gateway and this) is in the root
[`README.md`](../README.md). This package on its own:

```sh
pnpm install
export DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_dev"

cargo run -p tuneloop-cli -- migrate   # from the repository root: the gateway's tables first
pnpm migrate                           # then this package's
pnpm build                             # the SPA into apps/server/dist/client, then the server
CONTROL_PLANE_COOKIE_INSECURE=1 node apps/server/dist/main.js
```

Open <http://127.0.0.1:4400> and sign up. **Signing up creates an organization** and makes you its
owner; everyone else joins by invitation. There is no bootstrap mode and no seeded row.

For frontend work, `pnpm dev` runs the API under `tsx watch` and
`pnpm --filter @tuneloop/cp-server dev:web` runs Vite with hot reload, proxying `/api` to the API.

### Two migration runners, one database

The gateway and the control plane **each migrate the tables their own process reads**, each with its
own ledger: `router migrate` records in `schema_migrations` (`migrations/`, listed in
`crates/core/src/store.rs`), `pnpm migrate` in `control_plane_migrations`
(`packages/store/migrations/`). `organizations` is the gateway's, because the gateway reads it on
every request, and this package's tables reference it. So **`router migrate` runs first**, and
`pnpm migrate` refuses a database without it, naming `router migrate`, rather than failing on a
missing relation. The server itself never migrates; in the cluster each runner is its deployment's
init container.

### Environment

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | The database the gateway uses |
| `PORT` / `HOST` | no | Default `4400` / `0.0.0.0` |
| `CONTROL_PLANE_ORIGIN` | no | The external origin, for invitation links and the CSRF check. Needed only behind a proxy that rewrites `Host` |
| `CONTROL_PLANE_COOKIE_INSECURE` | no | `1` for plain-HTTP localhost. A `Secure` cookie is never sent over `http://`, so without it sign-in silently fails |
| `TUNELOOP_GATEWAY_URL` | to edit | The gateway, which judges every configuration edit (below) |
| `TUNELOOP_CONFIG_KEY` | to edit, and for credentials | The gateway's master key, 64 hex characters. It seals provider credentials and derives the validator's bearer. Without it the credential routes answer 503 |
| `PUBLIC_GATEWAY_URL` | no | The gateway origin shown in setup snippets, when `TUNELOOP_GATEWAY_URL` is an in-cluster or container-network address |
| `BLOB_S3_BUCKET` (and `BLOB_S3_PREFIX`) or `ROUTER_BLOB_DIR` | no | The gateway's blob store, set as the gateway has it. Imported repos are written there, and refused with a 503 without one; `router labels` reads it |
| `ROUTER_BIN` | no | The `router` binary the idle pass labels turns with (`docs/artifacts.md` §13). Default `router` on the path, which the image carries. Without a working one, sessions get no labels and so no review links |
| `SANDBOX_PROVIDERS` | no | The sandbox providers this deployment offers for task replay: a comma list of `kubernetes` and `docker`, none when unset; anything else stops the server at boot. Modal is always offered on top, on an organization's own token. Setup is in `docs/session-analytics.md` |
| `SANDBOX_BASE_IMAGE` | no | The public image sandboxes start from when an organization names none. Defaults to ours |
| `LOG_LEVEL` | no | Default `info` |

## The gateway decides what is valid

Configuration is edited here as rows, compiled into a document, and **sent to the gateway to be
judged** before anything is written:

```
zod (shape, per field)  ->  compile(rows)  ->  POST /internal/config/validate  ->  org_config_versions
                                                 (expands, validates, and        (stores what the
                                                  returns the snapshot)           gateway returned)
```

Nothing in this app decides whether a configuration is acceptable. The invariants live in
`crates/core/src/validate.rs`, the same functions the gateway loads with, so the two cannot drift. A
refusal is a **422** you fix by editing; an unreachable gateway is a **503** an operator fixes, and
the two are never collapsed. With no gateway configured the surface is read-only: the label sets the
forms offer come from the gateway too, and editing against a stale copy of them is how a rule ends
up naming something nothing emits.

A catalog provider is authored by **type**, so its row holds only what the type leaves open: an
instance name, a credential, a region or endpoint where the type takes one, and the catalog models
to enable. A custom provider is the one whose author writes the base URL, wires and models, so those
are on its row. Either way `compile.ts` writes what the rows say, the gateway's compiler expands it
into the full snapshot and returns it in the report's `compiled`, and **that** is what publishing
stores: the gateway loads snapshots without reading the catalog.

The validator's bearer is derived from `TUNELOOP_CONFIG_KEY` (HMAC-SHA256 with a domain-separating
label), so there is no second secret to distribute, and two processes holding **different** keys
find out at the first edit, with a 503 saying so.

## Credentials are written and never read

A provider's credential is sealed with AES-256-GCM under the **organization's id as the AAD**, so a
blob lifted into another organization's row does not open. Nothing reads one back: there is no
`getCredential`, and every route that answers with a provider goes through `publicProvider` first,
which serves `credentialSet`, `credentialKind` and `credentialKeyVersion` and no material at any
depth. The compiled preview keeps the document's shape with `<sealed>` where each blob was.

Publishing opens every sealed leg first, under the key this process holds, and refuses with
`CredentialWillNotOpen` rather than handing the gateway a snapshot it would reject on its next load.
The gateway's validator cannot make that check, because it substitutes a placeholder for every blob
(which is what makes it stateless), so the check is on this side.

## Importing a configuration

`POST /api/config/import` takes the YAML the gateway reads and `router publish --config` accepts:
`providers:`, `aliases:`, `routing:`, `classifier:`, or any subset. It is an API only; the UI has no
paste box. `crates/core/data/example-config.yaml` is a complete one to copy.

```
YAML -> gateway parses -> gateway converts -> strict schema -> rows -> compile -> validator
```

- **The YAML parser is the gateway's** (`/internal/config/parse`). There is no YAML in this package,
  so a file means the same thing through `router publish` and through here; the cost is that
  importing needs the gateway up, as editing does.
- **A file written before provider types is converted by the gateway** (`/internal/config/convert`,
  `crates/core/src/convert.rs`), because recognising a type needs the catalog. Each untyped provider
  is matched to the type its host, billing and credential forwarding state; its models are mapped to
  catalog ids; tier options and the classifier are renamed to the `provider/model` id each old name
  reached. Everything it did is reported, and a provider no type matches is a 422 naming the nearest
  types. `crates/core/data/legacy-config.yaml` is its fixture.
- **The schema is strict.** Every object in `import.ts` is `.strict()`, so a key with no column
  (`wire:` on a catalog provider, say) is refused by name rather than stored nowhere.

Three rules a caller has to know:

- **A section arrives whole.** A `providers:` block *is* the provider list, so anything missing from
  it is removed. A section the document does not mention is left alone. A `routing:` block holding
  only `bare_alias_fallback` sets that and leaves the ladder alone; one with a ladder and no policy
  resets the policy to `none`.
- **Credentials are never in a document and are never lost by one.** They live on the provider row,
  matched by `id`, and a re-import updates that row in place. The `*_env` fields an old file carries
  are stripped and reported as "set a credential on these", because a published configuration may
  not name an environment variable.
- **The validator's verdict is reported, not enforced.** A draft may be invalid: a converted file's
  provider has no credential until someone sets one, and `routing:` may arrive before `providers:`.
  An import writes rows and never a version, so publishing stays the gate.

## Gateway keys are minted here

**Gateway → Keys** mints the credential a client sends to the gateway, and it is the only place one is
minted. Every key belongs to its authenticated creator, which is how a request through the gateway is
attributed to a person: the mint API takes no user id, and pending invitees cannot hold new keys.
Anyone revokes their own keys; an owner or admin may revoke anyone's in the organization. Removing a
member revokes their keys, including a mint already in flight, and withdrawing an invitation revokes
any keys assigned to it.

The raw key exists once, in the 201 from `POST /api/keys`; only its sha256 is stored. A key that was
not copied is revoked and minted again. Keys are revoked rather than deleted because
`requests.key_prefix` has no foreign key, so a deleted row would leave what that key spent
attributed to `(unknown key)` forever. **Reading the list is every role's**, because the usage
screen already reports spend per key, by name, to a member.

A new key and a revocation both reach the gateway on its 30-second reconcile pass, and both answers
carry `reconcileSeconds`, so a caller driving the API is told what the screen says rather than
discovering it as an intermittent 401.

## Formats written twice

Three files in `crates/core/data/` pin a format both languages implement. A test on each side fails
when the checked-in copy drifts, so neither language can move alone. Regenerate after changing the
TypeScript side, and commit the result.

| File | Pins | Regenerate | Tests |
|---|---|---|---|
| `sealed-vectors.json` | Credential sealing, `packages/config/src/sealed.ts` | `pnpm emit-vectors` | `sealed.test.ts`, `crates/core/src/sealed.rs` |
| `key-vectors.json` | The gateway key format the gateway hashes | `pnpm emit-vectors` | `packages/store/src/keys.test.ts`, `crates/core/src/keys.rs` |
| `compiled-snapshots.json` | Documents this compiler produces, with the verdict and facts the gateway must agree on | `pnpm emit-snapshots` | `snapshots.test.ts`, `crates/core/src/validate.rs` |

Why each is worth the trouble:

- **Sealing.** Node returns the GCM tag from a separate call and RustCrypto expects it appended to the
  ciphertext. Getting that wrong fails every credential in every organization at once, with an error
  that says only "aead". The vector carries whole `SealedCredential` envelopes as well as single
  blobs, because single blobs would not notice `access_key` becoming `accessKey`.
- **Keys.** A drift is a 401, and a 401 on a key minted a minute ago reads as the reconcile delay, a
  revocation or a mistyped header long before it reads as two minters disagreeing about trimming.
- **Snapshots.** A document can be valid and wrong: providers in the wrong order hand every bare name
  to a different account, and an alias's options reversed bill a different one first. So the fixture
  carries facts derived from the rows as well as verdicts, and the Rust side checks each expanded
  model against the catalog.

## Tests

```sh
export TUNELOOP_TEST_DATABASE_URL="postgres://$USER@127.0.0.1:5432/tuneloop_check"
pnpm typecheck && pnpm test
```

**A missing test database is a hard failure, not a skip.** The suite is the only coverage of the
authorization surface, and a skip would report green while verifying none of it. Each test file gets
its own Postgres schema, with both migration sets applied in the order a deployment applies them.

Route tests go through `app.inject()` rather than calling the store, because the property being
tested is not "the queries filter correctly". It is that no route, at any role, with a deliberately
chosen foreign id, returns or changes another organization's row.
