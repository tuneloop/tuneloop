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

### ~~`router publish` is a second compiler, and R5 takes its input away~~
*Closed in R5, by the premise being wrong.* `seal_provider` reads the `*_env` fields off the untyped
YAML and removes them before anything parses a `Provider`, so deleting them from that struct never
reached the compiler. What the milestone settled instead is the distinction: **`router publish`'s
input is a source format and a snapshot is the compiled output.** A source document may name
environment variables — an operator wrote it and has the environment in their hands — and a
published one may not, because any tenant can write one. No `--credential` flag, and the nine
harnesses needed no change.

Two compilers producing one format is still the standing risk, and it is unchanged: they share the
validator, which is the part that matters.

### The check harnesses now need a Postgres
`scripts/*-check.py` used to need nothing but the built binaries. They publish a snapshot now, so
they need `TUNELOOP_TEST_DATABASE_URL` (or `DATABASE_URL`) and fail with instructions when it is
absent — deliberately, rather than skipping, on the same principle this document's plan states about
`describe.skipIf`. Nothing runs them automatically either way.

### Nothing checks that two entries for one model declare the same capabilities
R5 deleted `router.config.yaml`, and with it the test that compared the two `claude-haiku-4-5`
entries — direct and Bedrock — flag for flag. That test caught a real incident on 2026-09-17: the
Bedrock twin omitted what the direct entry declared, `Routing::pick` prefers whichever option claims
to serve the request *as sent*, so the silent entry took the traffic and the upstream refused it with
`Extra inputs are not permitted`. **An omission does worse than fail to protect — it attracts the
request.**

The comparison survives as a test of the comparison
(`twin_entries_for_one_model_can_be_compared_flag_for_flag`), against a fixture whose twins agree
because they were written to agree. No published configuration is checked for this, and there is no
principled automatic check to write: two entries for one model behind two hosts are two different
ids, and the only thing linking them is an upstream name, so deriving "same model" from a document
is a heuristic. It belongs in the control plane as a per-model view across providers, where a person
can see the two rows side by side. *(C1)*

### `optional` on bedrock changes what routing can see
R1 made `credential_absent` reachable for the bedrock transport for the first time, so
`ModelFacts.unavailable` can now be true for a signed transport and routing's decline path sees a
case it never has. Covered by one test at the registry boundary
(`an_optional_bedrock_provider_with_no_credential_reads_as_unavailable`) and one at the config
boundary. Not yet exercised end-to-end through a tier ladder that has to fall back past it.

### An HTTP provider's absent credential means two things, and `optional` is the only tell
R5 deleted the five `*_env` fields, so a document can no longer say "this provider expects a
credential and has none" by naming a variable that is unset. `optional:` carries that meaning now:
unmarked plus absent is a local model server that needs no authentication, marked plus absent is an
account that was switched off, and the second marks its models unavailable rather than calling the
upstream unauthenticated. It is the reading the 403's own text already assumed, and it fixed a live
R4 bug — but it is a *convention* resting on one boolean, and a control plane that publishes a
provider with a cleared credential and forgets the marker gets silent unauthenticated calls. The
validator cannot catch it: both documents are valid, and which one is meant is not in them. *(C2)*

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
  R4, and moot since R5:* exactly one did. `compat.py` ran against the shipped configuration on
  purpose — it is the Claude Code compatibility matrix and the point was the configuration that
  actually ships. R5 deleted that file, so it now carries the one provider its fifteen rows ask for
  and still needs a real `ANTHROPIC_API_KEY` for the publish. The other eight always wrote their own.
