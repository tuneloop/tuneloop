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
- Key **expiry** is exact (checked in-process) but **revocation** has up to 30s of lag. Decide
  whether that asymmetry is acceptable. *(R4)*
- A Postgres outage at boot is fatal after R4, where today it degrades to spool-only. *(R4)*
- `TaskType` (10), `Complexity` (4), `HarnessPrompt` (7) are closed Rust enums; the UI can only
  offer what the validator accepts. *(C1)*
- The price table (`crates/core/data/models.json`, `PRICE_TABLE_VERSION`) stays compiled in, and a
  missing model silently prices as free.
- Pin TTL (`MIN_PIN_TTL_MS`), health cooldown bounds, timeouts and pool sizes stay compiled-in
  constants in `crates/core/src/constants.rs`.
- `019`'s `delete from api_keys` is verified by hand, not by test — store-level query coverage is
  zero across the repo. *(R2)*
- Whether any `scripts/*.py` harness depends on `router.config.yaml`'s *contents* (not just writing
  it) was not verified; if one asserts a specific tier ladder, R5's rewrite is larger than "publish
  a snapshot instead". *(R5)*
