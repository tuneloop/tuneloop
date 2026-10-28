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

C2 widened what that costs. The vector is now **generated** from the control plane's own sealer
(`pnpm emit-vectors`), and two tests hold the pair together: `sealed.test.ts` fails if the checked-in
copy has drifted from what TypeScript would write today, and `sealed::tests` fails if Rust cannot
open what is checked in. Both are real, neither runs unless somebody runs it, and they are in
*different languages* — so the two commands that would catch a divergence are not the same
command.

C4 widened it again, by the same command now emitting a second fixture. `key-vectors.json` pins the
gateway-key format across `packages/store/src/keys.ts` and `crates/core/src/keys.rs`, with the same
shape of pair — `keys.test.ts` for drift, `keys::tests` for agreement. So there are **two**
cross-language contracts now whose only guard is a person remembering two commands in two languages,
and the second one is the quieter of the two to diagnose: an unopenable credential says "aead" and
stops everything at once, where a mis-hashed key is one 401 among the several things that produce a
401.

### ~~Two migration runners will share one database~~
*Closed in C0, with the mechanism corrected.* The rule taken is **ownership by reader**: `router
migrate` owns what the data plane queries and the control plane's runner owns `users`,
`auth_sessions` and `invites`, against its own ledger `control_plane_migrations`. Both constraints
are now enforced by tests — `does not create the table the gateway owns` greps the migration
directory, and `createTestDb` applies the gateway's `migrations/*.sql` first, so every route test
runs against the real two-ledger arrangement rather than a simplified one.

The collision this entry predicted was wrong, which is worth keeping rather than deleting. The two
runners would *not* have collided on a key: the gateway records a bare stem (`001_init`) and the
control plane records a filename (`001_users.sql`), so they would have coexisted in one table by
accident. What actually breaks under a shared name is the **column shape** —
`schema_migrations(version text primary key, …)` against `(name text primary key, …)`. The
`create table if not exists` silently keeps whichever ran first and the other runner's insert then
fails on a column that does not exist, part-way through a migration set.
`shows what sharing the gateway ledger name would do` demonstrates exactly that.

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
can see the two rows side by side.

**C1 did not build that view.** What it did build is the thing that makes the view possible and
makes the omission visible: every capability is a typed, nullable column edited through a three-way
control whose "Not stated" option says in words that the model is offered every request. A person
comparing two providers still has to open both. *(open; C1 made it a UI problem rather than a
format problem)*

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
validator cannot catch it: both documents are valid, and which one is meant is not in them.

**C2 made it visible rather than closing it.** Clearing a credential on a provider that is not
marked `optional` answers with a warning saying the upstream will now be called without
authentication, and the provider card states which of the two meanings an absent credential
currently has. That is a sentence at the moment somebody creates the situation, not a control:
nothing refuses the combination, and nothing says anything to whoever reads that configuration a
month later. *(open; C2 made it a warning rather than a silence)*

### Key rotation has a version but no procedure
`Sealed.key_version` and `ConfigKey::version` exist and a mismatched version is refused with a named
error rather than an opaque authentication failure. There is no second key slot, so the gateway
holds exactly one version at a time and a rotation would be a flag day. Re-sealing on a schedule
needs the control plane to hold both.

C2 added the two things a procedure would be built from and stopped there. `org_providers` carries
`credential_key_version` as a **column**, with a partial index, so "every provider still sealed under
version N" is one query rather than a reach into the per-kind shape of a jsonb blob — a reach that
has to know the union, and from which a new kind would silently drop out. And the pre-publish sweep
refuses material that will not open rather than publishing it. Neither re-seals anything: there is
no second key slot, no command that takes a from-version, and no way to give the control plane a key
it reads with but does not write with. Material cannot be recovered from a blob the current key will
not open, so a rotation without a second slot still means re-entering every credential by hand.

### `CONFIG_KEY_ENV` is read as version 1, always
`ConfigKey::from_env` hardcodes version 1. Correct until a rotation exists; wrong the moment one
does.

### One address, one account, deployment-wide
`users.email` is unique across every organization, not per organization, because login presents an
email and a password and nothing else — two rows sharing an address would make "which account is
this" unanswerable without also asking for an organization at the sign-in form. The cost is that one
person cannot hold accounts in two organizations on one address, which is a real limitation for
anyone consulting for two customers on one hosted deployment, and it leaks a little: inviting an
address that belongs to another organization is refused, so an admin learns the address is in use
somewhere. The refusal deliberately does not name the other organization.

Closing it means either an organization picker at the sign-in form or a person/membership split, and
neither is worth building before anybody has asked. *(C0)*

### Signup is open, including on a self-hosted deployment
Anyone who can reach the port can create an organization. **This is no longer only a local concern:**
`deploy/k8s/control-plane.yaml` puts the control plane behind an `internet-facing` ALB at
`control-int.tuneloop.io`, so the port is the internet. That is the correct behaviour for a hosted
control plane and an uncomfortable one for a box on somebody's network, and there is deliberately no
mode flag distinguishing the two — a mode flag is exactly what `docs/control-plane.md` deletes.

What a stranger gets is an empty organization: no providers, no credentials, no keys, and no query in
this codebase that reaches across `org_id`. That is an argument rather than a control. An allowlisted
email domain, or a first-run token, would be the smallest thing that closes it. *(C0)*

### Nothing sends mail, so an invitation link is passed by hand
`POST /api/members/invite` returns an accept URL and shows it once; there is no mail transport and no
queue. That is honest for a first milestone, and it has two consequences worth naming: an invitation
can be lost by a closed browser tab with no way to resend (the answer today is to withdraw and
re-invite), and the token travels through whatever channel the inviter chooses, which may be less
private than the inbox it was headed for.

### An invitation can be accepted into a browser that is already signed in
The accept page is deliberately reachable without a session, and accepting mints a session for the
invited account — replacing whoever was signed in on that browser. That is the right answer for the
common case, where the recipient opens their own link, and a surprising one for an admin who opens a
link to check that it works. Nothing warns about it.

### ~~The validator cannot tell whether a credential will open~~
*Closed in C2, by a different mechanism than this entry proposed.* The proposal was to seal and
immediately re-open, refusing a credential that does not round-trip. That check exists
(`sealChecked`) and it does **not** close this gap: a control plane and a gateway holding different
keys would each round-trip under their own. What closes it is a **pre-publish sweep** —
`/api/config/publish` opens every sealed leg under the organization's id before it writes a version,
and refuses with `CredentialWillNotOpen` naming the provider. The control plane holds both the key
and the org id, so it is the side that can answer, and the stateless endpoint stays stateless.

Part of the gap was already closed by C1 and nobody had noticed. The validator's bearer is derived
from `TUNELOOP_CONFIG_KEY`, so two processes holding different keys fail at the *vocabulary* call
with a sentence naming exactly that, before anything is sealed against the wrong key — verified
against a running gateway, which answers 401 to a token derived from another key. The sweep
therefore covers only the residual case, which is also the realistic one: the key was replaced in
both processes and the rows still hold material sealed under the old one.

What remains is narrower and belongs to the rotation entry above: the sweep *finds* material that
will not open, and nothing re-seals it.

### Rollback is not checked, and a re-sealed credential makes old versions unopenable
`/api/config/rollback` moves the pointer and deliberately does not re-validate — the snapshot was
validated when it was published and is immutable, and refusing here would leave an organization with
no reachable good version at all. C2's pre-publish sweep runs at **publish**, for the same reason.

That leaves a case the sweep cannot see. A published snapshot carries the sealed material as it was
at publish time, so re-entering a credential makes every *earlier* version carry the previous blob —
which still opens, since the key has not changed. Rotating the **master key** is the one that bites:
every historical snapshot then carries material the gateway cannot open, and rolling back to one
moves the organization to `Broken` rather than to a working configuration, which is the opposite of
what a rollback is reached for. Nothing warns, and `credential_key_version` is a column on the
editing rows rather than on the version, so nothing can currently even tell which versions are
affected.

The cheap partial fix is to record the key version on `org_config_versions` and mark a rollback
target that predates a rotation. The real fix is the second key slot the rotation entry asks for.

### Publishing needs the gateway to be reachable
The gateway is the authority on whether a configuration is acceptable, so a control plane that
cannot reach it refuses to publish — and, because the vocabulary comes from the same place, refuses
to *edit* as well. Reads still work and the refusal is a 503 naming `TUNELOOP_GATEWAY_URL`, kept
distinct from the 422 a real refusal gets.

This is deliberate and it is also a new coupling: before C1 the control plane needed only Postgres.
Caching the vocabulary on disk would let editing continue through a gateway outage; publishing could
not, and should not. Not built.

### Ordering can only be changed by pasting a document
`position` columns exist on providers, models, tiers, tier options and rules, and the compiler sorts
by them — which matters, because **the tier order is the rank** escalation compares and the option
order is the fallback sequence.

C5 gave this one answer and only one. A document has an order, so importing one sets every position
from it, and re-pasting with two tiers swapped is now how a ladder gets reordered. The forms are
unchanged: new rows still go at the end, there is still no drag handle, and somebody who has not
noticed the paste box still has to delete and re-add — which for a tier means moving its rules
twice. *(open; C5 made it possible without making it discoverable)*

### `system_routing_template` has no way to be edited
It is seeded by `005_routing.sql` and read by `enableRouting`. There is no platform-admin surface,
no API, and no migration path for changing it — a platform edit is a hand-written `UPDATE`, and
`version` is a column nothing bumps. An organization still on `'template'` is therefore trackable in
principle and tracks nothing in practice.

### ~~Gateway keys cannot be minted from the UI~~
*Closed in C4.* `POST /api/keys`, `POST /api/keys/:id/revoke` and a Keys tab. `canManageKeys` has a
caller; minting and revoking are an admin's and reading the list is every role's, because the usage
screen already names these keys to a member and a boundary that does not hold is worse than none.
`router keys create` was removed in session-analytics E0; the Keys screen is the only minter.

What the entry asked for and C4 did not do is **rename**. A key's name is the only human label on
what it spent, and fixing a typo still means revoking and re-minting -- which is not the same key,
so the usage rows split across two names. One `UPDATE`, deliberately not built: it was not needed to
make onboarding self-service, and every route added here is another one the isolation suite has to
probe.

Two smaller things the screen does not do. It shows no per-key usage -- that is the Usage screen's
job, and computing it here would mean joining `requests` on a prefix that **is not unique across
organizations**, which is the exact join C3 recorded a sabotage passing through. And the expiry
offered is a fixed menu (never / 30 / 90 / 365 days) rather than a date, because a date picker is a
time-zone question and nobody has asked for one.

A new gap this opened, and it is a real one: **anyone who can mint can spend money, and nothing
rate-limits or caps that.** An admin was always able to do this through the CLI, so C4 did not
create the capability -- it removed the step where somebody needed a database URL to exercise it.
There is no per-key budget, no limit on how many keys an organization may hold, and no notification
when one is minted.

### A usage query scans the window, and the rows are wide
Every figure is aggregated at read time from `requests`, which is what "fact tables only" asks for
and what makes a number checkable against the rows under it. The cost is that each of the five
aggregates on the usage screen is an index range scan plus heap fetches over the whole window, on a
table carrying the full `CaptureRecord` as jsonb on every row -- so it is expensive in a way the row
count alone does not suggest.

`022_requests_org_usage.sql` makes the range cheap to find; nothing makes it cheap to read. At one
organization's traffic over 90 days this is fine. The first thing to try if it stops being fine is a
covering index or a narrow companion table, **not** a rollup: a pre-aggregate is a second copy of
the truth that goes stale, and the first thing anybody asks of a usage screen is a cut nobody
pre-computed.

### The usage screen has no cut by person, session or task type
`requests` carries `session_id`, `agent_id`, `harness`, `task_type` and `predicted_complexity`, and
C3 surfaces the last two on individual rows and groups by none of them. "Which task types cost the
most", "what did this session spend" and "how much of our traffic is subagents" are all one
`GROUP BY` away and none of them shipped. Deliberate scope, not an oversight -- the milestone asked
for per-org usage and the cuts above are the ones a bill is read from.

### A paste replaces a section without showing what it will change
`POST /api/config/import` takes `dryRun`, which writes in a transaction, validates and rolls back —
so the preview is produced by the path that would apply it rather than by a second opinion about it.
What it reports is counts and the validator's verdict: *7 providers added, 3 removed, 2 credentials
kept*. It does not report **which** rows, and it shows no diff against what is there now.

That matters because a section arrives whole: a `providers:` block is the provider list, so a
provider missing from a pasted document is one being deleted, along with its sealed credential.
Somebody pasting a document they edited two weeks ago can lose a provider added since, and the
preview will tell them a number rather than a name. The mitigation today is that an import writes
rows and never a version, so the gateway keeps serving the published configuration until somebody
presses Publish — the damage is to a draft, and is recoverable by re-importing or re-editing, but
**not** the credential, which nothing can restore.

A field-level diff against the current compiled document is the fix, and the compiled document is
already served beside the rows on `/api/config/draft`, so both sides of it are in hand.

### The import is a third producer of the document format
`docs/control-plane.md` named two compilers producing one format as the standing risk and answered
it with "they share the validator, which is the part that matters". There are three producers now:
the compiler, `router publish`, and the import's inverse mapping in `packages/config/src/import.ts`.

The inverse is the new one and it is the one that can drift silently, because it is the only one
that has to know a field *exists in order to keep it*. A capability the compiler learns to emit and
the importer does not learn to read is a field that survives a publish and vanishes on the next
paste — valid both times, and the model quietly stops declaring it, which is the exact hazard the
typed columns exist for arriving from the other direction. The strict schema refuses unknown keys,
so it catches a field the importer has never heard of; it cannot catch a field **both** sides know
and only one maps.

What would close it is a round-trip test over a document that carries every field, failing when the
two disagree — the shape `compiled-snapshots.json` already has for the compiler. The route test
asserts round-trip *idempotence* on a document that exercises most of the format, which catches a
mapping that loses a field it was given and not a field nobody put in the fixture.

### Fourteen of the fifteen betas Claude Code sends are inert on Bedrock
Bedrock reads betas from `anthropic_beta` in the **body**; the first-party
Anthropic API reads them from an `anthropic-beta` **header**. The gateway forwards the header like
every other header — `headers.rs` lists it among the ones that "carry signal we need" — and Bedrock
ignores it, so until now every beta a client asked for was transmitted and had no effect on that
path. The symptom is never a refusal of the beta: it is a refusal of whatever the beta was going to
make legal, which is how this surfaced as
`Input tag 'tool_addition' ... does not match any of the expected tags` from a model AWS documents
as supporting exactly that.

`betas_for` now translates the header into the body, against an allowlist of **one**:
`mid-conversation-tool-changes-2026-07-01`, on Opus 5 only, which is what AWS's documentation
states. The other fourteen still do nothing on Bedrock. That is deliberate — a beta enabled on
suspicion is a behaviour change nobody asked for, and `interleaved-thinking` and `effort` both alter
what comes back — but it means the list is a standing gap rather than a finished feature, and
nothing tracks which of the fourteen a Bedrock model would take.

**`docs/litellm-notes.md` called this and it was deferred.** Line 133: *"`anthropic-beta` is a
capability matrix, not a header to forward blindly … some betas are renamed per backend:
`advanced-tool-use-2025-11-20` becomes `tool-search-tool-2025-10-19` on Bedrock and Vertex."* Line
172 deferred adopting it "to when Bedrock/Vertex Claude arrives". Bedrock Claude arrived and the
decision was not revisited. `BedrockBeta` has no rename field yet, deliberately, because nothing on
the allowlist needs one — the first entry that does has to add it.

### An application inference profile names no model, so nothing can be declared about it
`betas_for` matches a beta's documented models against `pricing::bedrock_model_name`, which parses
`us.anthropic.claude-opus-5-v1:0` down to `claude-opus-5`. An **application** inference profile ARN
carries an opaque id and no model name at all, so it parses to nothing and no beta is sent to it —
silently, and looking exactly like the behaviour every beta had before the allowlist existed.

This is a known shape of blind spot rather than a new one: the price table reads the same id the
same way, so a model reached through an application profile is already unpriced. Both would be
closed by the same thing — a provider-level statement of which model an opaque profile points at —
and neither is closed now.

### `UNSUPPORTED_FIELDS` may be hiding the same bug it was written to fix
`context_management` was added to `bedrock.rs`'s strip list from a live 400, with the comment *"the
context-management-2025-06-27 beta, which Bedrock does not implement."* But that beta had never been
enabled on the Bedrock path — no beta had — so "does not implement" and "was never switched on" were
indistinguishable from the evidence in hand. The same doubt covers `safeguards: Extra inputs are not
permitted`, observed on 2026-09-21 from a `dangerous-tool-use-2026-09-03` turn and not yet in the
list.

Each entry costs a feature if the diagnosis was wrong: the field is stripped, the request succeeds,
and nobody ever sees that it could have worked. Re-testing one is cheap now that betas reach the
body — send the turn with the beta enabled and see whether the field is still refused — and nothing
in the strip list has been re-tested.

### Published versions accumulate
`org_config_versions` is append-only by design — immutability is what makes rollback a pointer move
and what lets a replay say which configuration served a request. Nothing prunes it, and the
`compiled` column is a whole document per publish. Harmless at a publish a day; worth a retention
rule before it is a publish a minute.

### Two Gemini Flash prices double on 2027-01-01
`gemini-3.8-flash` and `gemini-3.7-flash` are priced at Google's promotional rate ($0.75/$3.75),
which ends 2026-12-31. The schema has one rate per model and no date, so from 2027-01-01 every Flash
turn is under-priced by half until `models.json` is edited.

### A Codex turn on Gemini always sends the stand-in thought signature
`docs/providers-together-gemini-bedrock-azure.md` §5. The Responses shape has no field a client
keeps and returns for us (its reasoning items are OpenAI ciphertext), so every tool-call step Codex
sends to Gemini carries `skip_thought_signature_validator`. Google documents that as working at some
cost to reasoning quality. Unmeasured; a real fix needs a reasoning item Codex echoes back.

### Bedrock Claude on a geographic profile is priced 10% low
Bedrock bills a geographic (`us.`, `eu.`, `apac.`) inference profile at 10% over the `global.` one,
and the catalog's Claude entries are geographic profiles priced at Anthropic's list rate, which is
the global rate. Moving the catalog to `global.` profiles would fix the price and lose the
data-residency a geographic profile gives, which is an organization's choice rather than the
catalog's; the honest fix is a per-geography price, which the schema has no dimension for.

### `gpt-5.4` on Bedrock stops streaming after `response.created`
Directly against `bedrock-runtime`, a streaming Responses request for `us.openai.gpt-5.4` returns
`response.created` and nothing more, while `gpt-5.5` and `gpt-6-luna` stream to completion and the
same request non-streaming answers. Bedrock's to fix; until it does, a Codex turn to
`bedrock/gpt-5.4` hangs until the client gives up.

### GLM 5.3 on Bedrock has never been run
AWS opens `global.zai.glm-5.3` only to accounts it approves, and ours answers 403 ("not available
for this account", 2026-10-12). The catalog entry follows the model card and the AWS launch post
(Responses on `bedrock-runtime …/openai/v1`, 1M context), but no request has been served.
`live-smoke.py --provider bedrock` fails its four GLM cases until the account is approved.

### MiniMax on Bedrock shows its reasoning as text
`minimax.minimax-m2.5` on `bedrock-runtime`'s chat completions puts its reasoning in `content`,
wrapped in `<reasoning>…</reasoning>` and split across several such spans, rather than in
`reasoning_content`, which the chat adapter turns into a thinking block. A Claude Code turn on it
therefore opens with the model's reasoning as visible text. Whether Bedrock has a request field
that separates it is unchecked. The other fix is parsing the tags in the adapter for this model.

### A catalog change reaches an organization only when it republishes
The gateway serves snapshots and never reads the catalog, so a change that lives in catalog data --
a type's `refused_betas`, a model's `reasoning_effort_levels` -- does nothing for an organization
until its configuration is published again. Either republish every organization on a catalog
change, or say so in the release.

### The warmth probe may read a warm cache as cold
On Azure Opus it read `cold` on turns the upstream reported 25-45k cached tokens for, which makes a
downgrade free and skips the EV check. Kimi on Bedrock reports no cache reads at all, so it always
reads cold. Which side is wrong is unverified.

### No way to force an `llm` signal's value
`x-tuneloop-task-type` sets nothing: only a `method: header` signal reads a header (signals.md §7).
Correct by design, but it leaves no way to pin a label when testing rules apart from the classifier.

### Classifier
- **opencode's `[Current time: …]` prefix reaches the classifier as part of the ask.** The
  extractor strips Claude Code's reminders and Codex's environment block, not this. Under the
  per-signal prompt Haiku reads a follow-up like "[Current time: …] use your judgment" as harness
  machinery and labels it `other` more often than before: four fewer of 51 production follow-ups kept
  their task (docs/classifier-models.md §4). Strip the prefix in `classify::extract`, and re-run
  `scripts/classifier-replay.py --prod --ids …` on the same sample to confirm.
- **The decision models and Haiku disagree on `complexity`** on 30–60% of turns. Nothing measured
  says which is right. Settle it before routing on complexity with a decision classifier.
- **A pasted error with no task in flight moved from `coding:debug` to `other`** in early spool
  replays (one turn). It's small, but on a seed ladder `other` goes to the default tier.

### A GitHub App can be connected only through GitHub's manifest flow
Settings → GitHub registers the App through GitHub's manifest flow, run by an admin who is a GitHub owner
or by a GitHub owner they send a setup link to. There is no form for entering an App made by hand (its
client ID and private key; the installation is found as the App). Three cases would need one:
- a security team that creates GitHub Apps itself and will not let a tool register one;
- an App that already exists, to be reused;
- a control plane on a network the GitHub owner's browser cannot reach, which the manifest flow's
  redirects need.

None has come up. The form would reuse `saveGithubApp` and the installation lookup, and should check the
App's permissions through `GET /app` (read-only) before keeping it, since hand-made ones are easy to get
wrong. The private key would also travel to the admin, by chat or email, which the link avoids.

### `router mine` runs one worker
`deploy/k8s/mine.yaml` runs one replica with `strategy: Recreate`, so no two workers run at once,
not even during a deploy. Several would mine datasets in parallel instead of in one line across
every organization. Three things stand in the way:

- **The lease is renewed only between batches.** A batch labels every turn of five sessions, one
  classifier call at a time, and can outlast the 30-minute lease. With one worker that is harmless,
  because renewal compares the lease token, not the clock. With two, another could take the dataset
  over mid-batch. Renew after every classifier pass and every segmented session instead.
- **The dataset's own writes do not present the lease.** `session_segmented` and the spend a renewal
  adds should, so a worker that lost the dataset stops at its next write. Candidates need no check:
  they belong to a session, and are identical whichever worker writes them.
- **Every claim starts with an organization-wide sweep** that hands back classifier rows left
  `running` (`Worker::requeue_running`), as `router classify` does at startup. A second worker in the
  same organization would hand back the first's rows in flight. The classifier's own note says what
  replaces it: past one worker per organization "means a claim timestamp rather than a startup
  sweep", a `classifier_claimed_at` on `requests` that lets a lapsed claim be taken back. The same
  sweep is why `router mine` and a `router classify` Job should not run at once in one organization.

Until the first of these lands, a batch cut off by a deploy or a crash adds nothing to the
dataset's `spent_usd`. Its calls are still priced on their requests, and the retry does not pay for
the labels again.

### Clients (docs/clients.md)
- **Chat completions from clients is not supported.** Turns on that wire are never read
  (`turn.rs`), so auto routing classifies nothing, and nothing converts it to Anthropic- or
  Responses-served models. opencode's `@ai-sdk/openai-compatible` and pi's `openai-completions`
  are the clients that would send it.
- **Hermes sends no session id to a custom endpoint.** It sends one only to the providers it has
  profiles for (OpenRouter's body `session_id`, Codex's backend, xAI, Nous). Its `llm_request`
  middleware can add a `session-id` header; neither that plugin nor a Hermes section in CONNECT.md
  exists yet.
- **Hosted `web_search` on Azure Foundry's and OpenCode Go's Responses models is unverified**, and
  they get it relayed. Bedrock's GPT models refuse it and declare `supports_hosted_search: false`.
  Fireworks takes it and runs a `web_search_call`; on an account without web search enabled the call
  errors inside the response and the model answers without it, so nothing is declared there.
- **pi's compaction calls name no session** (it drops `x-session-affinity` when cache retention is
  `none`), so they route on their own by rule with no pin. Recognised as `conversation_summary`.
- **Bedrock's Opus 5.5 is on its `us.` profile, like every other Bedrock Claude model.** On
  2026-10-09 `us.anthropic.claude-opus-5-5` answered every request "Bedrock is unable to process
  your request" while `global.` served. Taken for a launch-week blip and not moved: `global.` may
  serve from any region, and where a request is processed is an organization's choice (above).
  If it recurs, the fix is that choice, not a catalog default.
- **Thinking-block binding is the client's to ask for.** Azure's Opus 5.5 refused a block replayed
  under a changed system prompt; Bedrock's Opus 5.5, Sonnet 5.5, Haiku 5.5 and Opus 5 served it.
  The gateway sends `thinking.block_binding` on as written and adds only its beta (a header, or
  Bedrock's body allowlist). A client that never changes its prompt (Claude Code) pays nothing. One
  that does (opencode) sends the field for an id it recognises as Claude 5.1+, which `tuneloop-auto`
  is not, so opencode on auto still fails on Azure's Opus 5.5 after a skills change. Forcing the
  field there (opencode 2.x's `supportsThinkingBlockBinding`) sends it to every model behind auto.
  Unprobed: whether Haiku 4.5, which has no allowlist entry on Bedrock, refuses it.

## Carried from the plan

These are `docs/control-plane.md`'s own "Track in `TBD.md` from day one" list, restated here so one
file answers "what do we know is missing". They are not yet actionable — the milestones that create
them have not landed.

- ~~CSRF rests on `SameSite=Lax` alone in the borrowed pattern — add a token or Origin check.~~
  *Closed in C0:* `apps/server/src/csrf.ts` refuses a mutating request whose `Origin` names another
  host, and refuses `Sec-Fetch-Site: cross-site` outright. A request with **no** `Origin` is allowed
  on purpose — it is not a browser with an ambient cookie — which is the one judgement call in it.
- Key **expiry** is exact (checked in-process) but **revocation** has up to 30s of lag — and
  unbounded lag while Postgres is unreachable, since a failed refresh keeps the previous set.
  Decide whether that asymmetry is acceptable. *(open; the behaviour landed in R4)*
- ~~A Postgres outage at boot is fatal after R4, where today it degrades to spool-only.~~ *Landed in
  R4, unmitigated and on purpose.* Caching the last good reconcile on disk beside the spool would
  restore the old behaviour. An outage *while running* still degrades to spooling.
- ~~`TaskType` (10), `Complexity` (4), `HarnessPrompt` (7) are closed Rust enums; the UI can only
  offer what the validator accepts.~~ *Handled in C1, not removed:* `GET /internal/config/vocabulary`
  serves them from the same enums the validator judges against, and the zod schemas are built from
  what it returns, so a form cannot offer a label this binary does not know. Adding one is still a
  Rust change and a redeploy. The inconsistency the tests found on the way is worth keeping in mind:
  harness prompts use underscores (`security_monitor`) where task types use colons
  (`coding:plan`), so a form that guessed would have been wrong.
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
