# TBD

Gaps that are known, deliberate, and not yet closed. Opened with the control-plane work
(`docs/control-plane.md`), which asks for this ledger from day one.

An entry leaves this file when the gap closes, not when it stops being interesting.

## Open

### The crypto vector is checked in, but nothing runs it on every commit
`docs/control-plane.md`'s verification section asks for the TypeScript-produced vector to decrypt in
Rust **in CI, on every commit after R1**. The vector and its test exist
(`crates/core/data/sealed-vectors.json`, `sealed::tests::the_typescript_vectors_open`), and the test
was confirmed to fail against a tag-prepended blob. But this repo has no CI at all — no
`.github/workflows`, and nothing runs `scripts/*-check.py` automatically either. Until that exists,
"on every commit" is a person remembering to run `cargo test`.

### Two migration runners will share one database
R2 put `organizations` and `org_config_versions` in the gateway's migration set, because the gateway
reads both. `docs/control-plane.md` §C0 also lists `organizations` among the control plane's own
migrations, which cannot both be true. The rule taken here is **ownership by reader**: `router
migrate` owns what the data plane queries, and the control plane's runner owns `users`,
`auth_sessions`, `invites` and the normalized provider/routing rows. C0 must therefore *depend on*
`organizations` rather than create it — and must not name its ledger table `schema_migrations`, or
its `001` and this repo's `001_init` collide in one primary key. Nothing enforces either constraint
yet; the first control-plane migration is where it gets tested.

### `router publish` is a second compiler, and R5 takes its input away
R4 added `router publish`, which compiles a YAML file into a snapshot and seals the credentials it
names. The control plane will compile the same shape from normalized rows. Two compilers producing
one format is tolerable — they share the validator, which is the part that matters — but R5 deletes
the five `*_env` fields this one reads, and there is no decision yet about what replaces them.
Prompting for the material, or reading a variable named on the command line, are both plausible; a
`--credential provider=$VAR` flag is probably it. The nine check harnesses are the consumer.

### The check harnesses now need a Postgres
`scripts/*-check.py` used to need nothing but the built binaries. They publish a snapshot now, so
they need `TUNELOOP_TEST_DATABASE_URL` (or `DATABASE_URL`) and fail with instructions when it is
absent — deliberately, rather than skipping, on the same principle this document's plan states about
`describe.skipIf`. Nothing runs them automatically either way.

### `optional` on bedrock changes what routing can see
R1 made `credential_absent` reachable for the bedrock transport for the first time, so
`ModelFacts.unavailable` can now be true for a signed transport and routing's decline path sees a
case it never has. Covered by one test at the registry boundary
(`an_optional_bedrock_provider_with_no_credential_reads_as_unavailable`) and one at the config
boundary. Not yet exercised end-to-end through a tier ladder that has to fall back past it.

### Key rotation has a version but no procedure
`Sealed.key_version` and `ConfigKey::version` exist and a mismatched version is refused with a named
error rather than an opaque authentication failure. There is no second key slot, so the gateway
holds exactly one version at a time and a rotation would be a flag day. Re-sealing on a schedule
needs the control plane to hold both.

### `CONFIG_KEY_ENV` is read as version 1, always
`ConfigKey::from_env` hardcodes version 1. Correct until a rotation exists; wrong the moment one
does.

## Carried from the plan

These are `docs/control-plane.md`'s own "Track in `TBD.md` from day one" list, restated here so one
file answers "what do we know is missing". They are not yet actionable — the milestones that create
them have not landed.

- CSRF rests on `SameSite=Lax` alone in the borrowed pattern — add a token or Origin check. *(C0)*
- Key **expiry** is exact (checked in-process) but **revocation** has up to 30s of lag — and
  unbounded lag while Postgres is unreachable, since a failed refresh keeps the previous set.
  Decide whether that asymmetry is acceptable. *(open; the behaviour landed in R4)*
- ~~A Postgres outage at boot is fatal after R4, where today it degrades to spool-only.~~ *Landed in
  R4, unmitigated and on purpose.* Caching the last good reconcile on disk beside the spool would
  restore the old behaviour. An outage *while running* still degrades to spooling.
- `TaskType` (10), `Complexity` (4), `HarnessPrompt` (7) are closed Rust enums; the UI can only
  offer what the validator accepts. *(C1)*
- The price table (`crates/core/data/models.json`, `PRICE_TABLE_VERSION`) stays compiled in, and a
  missing model silently prices as free.
- Pin TTL (`MIN_PIN_TTL_MS`), health cooldown bounds, timeouts and pool sizes stay compiled-in
  constants in `crates/core/src/constants.rs`.
- ~~`019`'s `delete from api_keys` is verified by hand, not by test — store-level query coverage is
  zero across the repo.~~ *Closed in R2:* `store::postgres_backed` runs against a real Postgres in a
  schema per test, and `keys_that_predate_organizations_are_deleted_by_the_upgrade` reconstructs the
  pre-017 database and asserts the deletion. It is `#[ignore]`d on the Redis tests' precedent, so
  with no CI it still only runs when someone runs it — see the first entry above.
- ~~Whether any `scripts/*.py` harness depends on `router.config.yaml`'s *contents*~~ *Answered in
  R4:* exactly one does. `compat.py` runs against the shipped configuration on purpose — it is the
  Claude Code compatibility matrix and the point is the configuration that actually ships — so it
  now publishes that file rather than relying on the gateway reading it, and still needs the real
  provider credentials in the environment. The other eight write their own.
