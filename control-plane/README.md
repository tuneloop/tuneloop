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

The whole stack — Postgres, both migration runners, the gateway and this — is
the root [`README.md`](../README.md). What follows is this package on its own.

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
| `PUBLIC_GATEWAY_URL` | no | The external gateway origin shown in onboarding agent setup snippets when `TUNELOOP_GATEWAY_URL` is an in-cluster or container-network address |
| `CONTROL_PLANE_COOKIE_INSECURE` | no | `1` for plain-HTTP localhost. A `Secure` cookie is never sent over `http://`, so login silently fails without this in development |
| `TUNELOOP_GATEWAY_URL` | for editing | The gateway, for the configuration validator |
| `TUNELOOP_CONFIG_KEY` | for editing and credentials | The same master key the gateway holds, 64 hex characters. It seals provider credentials under the organization's id, and it derives the validator's bearer token. Without it the surface works and the two credential routes answer 503 |
| `ROUTER_BIN` | no | The `router` binary the idle pass labels turns with (`router labels`, docs/artifacts.md §13). Default `router` on the path, which the image carries. Without it sessions are enriched with no labels, so no review links. It reads the gateway's blob store, so `BLOB_S3_BUCKET` or `ROUTER_BLOB_DIR` as the gateway has them |
| `SANDBOX_PROVIDERS` | no | The sandbox providers this deployment offers for task replay: a comma list of `kubernetes` and `docker`, none when unset. Each needs the deployment's own setup (docs/session-analytics.md, E5 "Setup"). Modal is always offered on top, on an organization's own token; anything else in the list stops the server at boot |
| `LOG_LEVEL` | no | Default `info` |

## The gateway decides what is valid

Configuration is edited here as normalized rows, compiled into the *authored* document, and then
**sent to the gateway to be judged** before anything is written:

```
zod (shape, per field)  ->  compile(rows)  ->  POST /internal/config/validate  ->  org_config_versions
                                                 (expands, validates, and       (stores what the
                                                  returns the snapshot)          gateway returned)
```

A provider is authored by **type** (`docs/provider-types-and-catalog.md`): a type from the gateway's
catalog, an instance name, a credential, a region for Bedrock and the catalog models to enable. The
rows hold nothing the type fixes — no wire, base URL, billing, upstream id or capability flag — so
`compile.ts` writes `{id, type, region?, credential?, models: [ids]}` plus any hand-written
`aliases:` and `routing.bare_alias_fallback`. The gateway's compiler expands that into the full
snapshot and hands it back in the report's `compiled`, and **that** is what publishing stores:
the gateway loads snapshots without reading the catalog. The report's `aliases` is the bare-name
table the Providers screen shows. A provider can only be stored typed (`provider_type` is `not
null`), so "untyped is refused at publish" holds by construction here; `router publish` still
takes an untyped file, which is what the check scripts publish.

Migration `007_typed_providers.sql` **deleted every untyped provider row** when it added the type
column: every organization holding them was a development one. Routing rows, keys, captured
requests and published versions were kept, and an organization keeps serving its last published
snapshot until it republishes. A tier option kept from before still names a bare id, which the
validator refuses (`TierNamesAlias`) until it names `provider/model`. Enabling routing resolves the
platform template's bare names to the first provider serving each, by the compiler's owner rule.

Nothing in this app decides whether a configuration is acceptable. The ~15 invariants — a model in
at most one tier, comparable rules, a servable tier model — live in `crates/core/src/validate.rs`
and are the same functions the gateway loads with, so the two cannot drift. A refusal is a **422**
you fix by editing; an unreachable gateway is a **503** an operator fixes, and the two are never
collapsed.

With no gateway configured the surface is read-only: it will show a configuration and refuse to
change or publish one. That is deliberate — the closed label sets the forms offer come from the
gateway too, and editing against a stale copy of them is how a rule ends up naming something
nothing emits.

The bearer is derived from `TUNELOOP_CONFIG_KEY` (HMAC-SHA256 with a domain-separating label), so
there is no second secret to distribute. `crates/core/data/sealed-vectors.json` pins the derivation
across both languages — which also means a deployment whose two processes hold **different** keys
finds out at the first edit, with a 503 saying so, rather than at the first request the gateway
cannot authenticate.

## Credentials are written and never read

A provider's credential is sealed with AES-256-GCM under the **organization's id as the AAD**, so a
blob lifted into another organization's row does not open. Nothing reads one back: there is no
`getCredential`, and every route that answers with a provider goes through `publicProvider` first,
which serves `credentialSet`, `credentialKind` and `credentialKeyVersion` and no material at any
depth. The compiled preview keeps the document's shape with `<sealed>` where each blob was.

Publishing opens every sealed leg first, under the key this process holds, and refuses with
`CredentialWillNotOpen` rather than handing the gateway a snapshot it will reject thirty seconds
later. The gateway's validator cannot do that check — it substitutes a placeholder for every blob,
which is what makes it stateless — so it is this side's.

### The crypto vector

`crates/core/data/sealed-vectors.json` is generated from `packages/config/src/sealed.ts`, the sealer
this app runs. Regenerate it after changing that module — `pnpm emit-vectors` writes it and the key
vector below in one command, because a second command is one nobody would know to run.

Node returns the GCM tag from a separate call and RustCrypto expects it appended to the ciphertext;
getting that wrong fails to open every credential in every organization at once, with an error that
says only "aead". `sealed.test.ts` fails if the checked-in copy has drifted from what this sealer
would write, and `crates/core/src/sealed.rs` fails if Rust cannot open what is checked in. The
vector carries whole `SealedCredential` envelopes as well as single blobs, because the blob cases
pin three field names and would not notice `access_key` becoming `accessKey`.

### The compiled-snapshot fixture

`crates/core/data/compiled-snapshots.json` holds documents **this** compiler produced, with the
verdict the Rust validator must return and the facts the expanded snapshot must still say.
Regenerate it after changing the compiler:

```sh
pnpm emit-snapshots    # then commit the result
```

A test on each side fails if the checked-in copy has drifted, so neither language can move alone.
The facts matter as much as the verdicts. A typed provider refuses unknown fields, but a document
can still be valid and wrong: providers in the wrong order hand every bare name to a different
account, and an alias's options reversed bill a different one first. The facts are derived from the
rows, and the Rust side also checks each expanded model against the catalog.

## A configuration can be pasted

`POST /api/config/import` takes the same YAML the gateway reads and `router publish --config`
accepts (the UI's paste box was removed in AL-255; the endpoint stays) — `providers:`, `aliases:`, `routing:`, `classifier:`, or any
subset. `crates/core/data/example-config.yaml` is a complete typed one to copy.

```
paste -> gateway parses -> gateway converts -> strict schema -> rows -> compile -> validator
```

**A file written before provider types is converted, by the gateway** (`/internal/config/convert`,
`crates/core/src/convert.rs`), because recognising a type needs the catalog. Each untyped provider
is matched to the type whose host, billing and credential forwarding it states; its model ids are
mapped onto catalog ids through their upstream ids (`bedrock-claude-opus-5` → `claude-opus-5`); a
glob enables the catalog models it covers; providers of one type naming the same credential merge
(OpenCode Go's three wire splits become one); and tier options and the classifier are renamed to
the `provider/model` id each legacy name reached. Everything it did is reported. A provider no type
matches is a 422 naming the nearest types. `crates/core/data/legacy-config.yaml`, the file this
repository shipped until R5, is its fixture.

**The YAML parser is the gateway's**, reached at `/internal/config/parse`. There is deliberately no
YAML in this package: the same file has to mean the same thing whether it goes through
`router publish` or through a browser, and two parsers agreeing about duplicate keys and about which
scalars are booleans is a property to test rather than assume. The cost is that pasting needs the
gateway up, which editing already did.

**The schema is strict, and that is the point.** Every object in `import.ts` is `.strict()`, so a key
with no column — `wire:` on a typed provider, say — is refused by name rather than stored nowhere.

Three rules a person has to know, and the screen says all three:

- **A section arrives whole.** A `providers:` block *is* the provider list, so anything missing from
  it is removed. A section the document does not mention is left alone, so `routing:` alone replaces
  the ladder and keeps the providers. A `routing:` block holding only `bare_alias_fallback` sets
  that and leaves the ladder alone; one with a ladder and no policy resets the policy to `none`.
- **Credentials are never in a document and are never lost by one.** They live on the provider row,
  matched by `id`, and a re-import updates that row in place — same row, same sealed material. The
  five `*_env` fields an old file still carries are stripped and reported as "set a credential on
  these", because a published configuration may not name an environment variable.
- **The validator's verdict is reported, not enforced.** A draft is allowed to be invalid — that is
  what a draft is — and refusing here would make the two ordinary cases impossible: pasting a
  pre-R5 file, whose bedrock provider has no credential until somebody sets one on a provider that
  does not exist yet, and pasting `routing:` before `providers:`. Publish is the gate, and an import
  writes rows and never a version, so nothing in front of a gateway moves either way.

Importing is also the only way to **reorder** anything: position is the document's order, and the
forms still have no drag handle.

## Gateway keys are minted here

The Keys screen mints the credential a client sends to the *gateway*, and it is the only place one
is minted. Every key belongs to a user, and that is how a request through the gateway is attributed
to a person: every new key belongs to its authenticated creator. The mint API accepts no user id,
and pending invitees cannot hold new keys. Anyone revokes their own keys; an owner or admin may
revoke anyone's in the organization. Removing a member revokes their keys, including a mint that
was already in flight. Withdrawing an invitation also revokes any keys previously assigned to it.

The raw key exists once, in the 201 from `POST /api/keys`. Only its sha256 is stored, so there is no
route that reads one back and no way to add one: a key that was not copied is revoked and re-minted,
which costs nothing. Revoking rather than deleting is deliberate — `requests.key_prefix` has no
foreign key here, so a deleted row would leave whatever that key spent attributed to `(unknown key)`
on the usage screen forever.

**Reading the list is every role's**, because the usage screen already reports spend per key, by
name, to a member. Refusing the list would hide nothing and would put a boundary somewhere it does
not hold.

A new key and a revocation both reach the gateway on its 30-second reconcile pass, and both answers
carry `reconcileSeconds` — so a caller driving the API is told what the screen says rather than
discovering it as an intermittent 401.

### The key format is written twice

The control plane mints keys and `crates/core/src/keys.rs` hashes them for the gateway, which looks
the sha256 up in a map. So
`crates/core/data/key-vectors.json` pins the format across the two, exactly as `sealed-vectors.json`
pins the sealing, and `pnpm emit-vectors` regenerates both.

`packages/store/src/keys.test.ts` fails if the checked-in copy has drifted from what this minter
writes today; `crates/core/src/keys.rs` fails if Rust would not agree with what is checked in. A
drift here is louder than a sealing drift — the gateway answers 401 — but its *cause* is not: a 401
on a key minted a minute ago reads as the reconcile delay, as a revocation, or as a mistyped header
long before it reads as two minters disagreeing about trimming.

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
