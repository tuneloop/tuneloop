# User-defined signals

How `task_type` and `complexity` stop being two enums this binary knows and
become the first two rows of a list an organization edits.

Status (2026-12-11): built. S1–S5 shipped on 2026-09-22 in PRs #38 (S1–S5),
#39 (§9's column drop) and #40 (rules checked against the organization's
signals at publish). Since then:
- **Signals and the classifier stand apart from routing** (#291, 2026-12-07).
  The classifier's settings moved from `org_routing` to `org_classifier`
  (control-plane migration 025), and both are configured on Gateway → Signals.
  An organization can publish signals and a classifier without turning on
  auto-routing, use them in signal-routed studies, and keep them when it turns
  routing off.
- **A signal's block carries all its instructions** (classifier-models.md §3).
- **The classify worker is a one-off `router classify` Job** (#72, §8).
- **Rules name model lists, not tiers** ([tierless-routing.md](tierless-routing.md)).

## 1. What this is

`auto-routing.md` §10 queues `domain` and `repo` to join `Match`, and describes
each as "a schema change and a prompt change, not a code change". That is true
of any *one* of them and false of the mechanism: every arrival so far —
`harness_prompt` at R5, `complexity` at R6 — cost a Rust enum, a `Vocabulary`
field, a `RoutingError` variant, a migration, a pin encoding and a chip picker
in the control plane. The fourth would cost the same, and the customer who
wants it cannot ship it.

So the dimension list becomes data. An organization defines its own signals on
Gateway → Signals; a signal is a named, multi-valued classification of a turn;
rules match on whatever the organization defined. `task_type` and `complexity`
ship as the two defaults, with today's values and today's prompt, so the day
this lands nothing routes differently.

**What this is not.** It is not a second routing mechanism. `auto-routing.md`
§7 has refused that twice — `harness_prompt` is "a second match dimension, not a
second mechanism", and `complexity` "a field on the rules list rather than a
second mechanism".
This generalizes the dimension, and `Match`, `Routing::check` and `by_rules`
keep their shape.

## 2. A signal

```
name         an identifier; the key in `match:` and the column in a group-by
method       how a value is obtained: `llm` or `header`
values       the closed set a value comes from -- required for `llm`, absent for `header`
description  what this signal means, handed to the classifier
```

Two methods, and the split is about where the answer comes from rather than
what it costs:

- **`llm`** — one field of the single classifier tool call. Requires a declared
  value set, because the value set *is* the schema's `enum` and a classifier
  that may answer anything answers nothing a rule can be written against.
- **`header`** — read from `x-tuneloop-<name>` on the request. No declared value
  set: the case that motivates the method is `repo`, whose values are whatever
  repositories the organization has, and enumerating them would be a list
  someone has to maintain against reality.

`harness_prompt` is **neither, and stays where it is**: a separate built-in
field on `Match`, derived by the gateway from the request's own shape
(`turn.rs:188`), with a platform-owned value set served by the vocabulary
endpoint. Folding it in would mean inventing a third method whose only member is
platform-owned and uneditable, and the one real consequence of the fold — a
co-occurrence table saying which methods can appear on one turn — is today a
single sentence about a single field. That doc's dead-rule check stays as
written: a rule naming `harness_prompt` alongside any signal covers no turn
there is, because a harness turn is never classified and carries no client
headers worth routing on.

### The reserved value: `not-enough-data`

Every `llm` signal also answers `not-enough-data`: the ask points at something
(a PR, a ticket, a file) whose contents decide the answer, and they are not in
the conversation yet (docs/internal/classifier-not-enough-data.md). It is the
platform's, not an organization's value:

- it is appended to every `llm` signal's answers (`Signal::answers`), never
  stored with its values, so it cannot be deleted;
- a signal value of that name is refused (`SignalError::ReservedValue`), at the
  control plane's form and at publish;
- a rule may name it, like any answer: `match: {complexity: [not-enough-data]}`,
  and the rules editor offers it on every `llm` signal. An unstated signal
  covers it too, so a rule on it overlaps every rule that leaves that signal
  open and must be comparable with it (§6);
- the vocabulary endpoint serves it (`reserved_signal_value`), and the signals
  page lists it as reserved.

### The two defaults

Seeded into `system_routing_template`, and from it into an organization's own
rows: when it enables routing with no signals of its own (`enableRouting`,
`config-routing.ts`), or when it asks for them (`POST /api/signals/seed`,
which adds whichever default it lacks). Migration 008 seeded every
organization that routed at the time:

| name | method | values |
|---|---|---|
| `task_type` | `llm` | the ten from `TaskType::ALL`, in order |
| `complexity` | `llm` | the four from `Complexity::ALL`, in order |

`repo` is **not** seeded, and that is deliberate: it is already read by the
classifier as prompt context (§5), and seeding it as a routing signal would
publish a rule surface nobody asked for. An organization that wants to route on
it adds it, which is one row.

**Both defaults are fully editable — values included — and that is the feature
rather than a concession.** An organization may delete `other` from
`task_type`, add `coding:migration`, or replace the four complexity rungs with
three of its own. Two consequences follow, and neither is a reason to refuse:

- **`TaskType` and `Complexity` stop being types.** They survive S1 as the
  built-in seed and are demoted at S2 to what they actually are — a constant
  the migration copies into `org_signal_values` once. After that no Rust enum
  has an opinion about what a `task_type` may be, `TaskType::parse` has nothing
  left to validate against, and `Classification::Labelled { task, complexity }`
  carries strings keyed by signal name. Leaving the enums in place as a
  "default" that the document can contradict would be the worst of both: a
  closed set that is not closed.
- **The offline comparison is lost for that organization, and only for it.**
  `auto-routing.md` §12's whole case for the `predicted_complexity` column name
  is that a label written here and one written by `classify-turns.ts` are
  comparable without a mapping. An organization that edits the value set is no
  longer asking the processor's question, so the comparison stops meaning
  anything for its rows — which is fine, because it is *their* vocabulary, and
  the platform baseline is still the seed. What matters is that a later query
  can tell the two populations apart, and the fingerprint of §4 is what does
  that. Without it, an edited `task_type` and a default one land in the same
  column looking identical.

§9 follows from this rather than working around it: a signal is stored under the
name the organization gave it, in one place, with no column reserved for the
seeded pair. A `task_type` key holds whatever this organization's classifier
said, and the fingerprint records which question it was answering.

## 3. The classifier call: generated schema, authored prompt

One call answers every `llm` signal, as it does today. What changes is where the
two halves of that call come from.

**The tool schema is generated** from the signal rows — one property per signal,
`enum` from its values, every property `required`, `additionalProperties:
false`. It is not authored, and the reason is the failure this codebase keeps
citing against itself: if a user writes the value list in prose and the schema
is built from the definitions, the two drift and the drift is silent. The same
argument that makes `effort:` a load error rather than an ignored field
(`routing.rs:41-49`).

**The prompt is authored**, in two parts:

```
system:  ... instructions ...  {{signals}}  ... more instructions ...
user:    ... preamble ...      {{conversation}}  ... suffix ...
```

`{{signals}}` renders one block per `llm` signal, from the signal's own
`description` and its values' descriptions. So adding a signal in the UI tells
the model about it as an invariant rather than as a thing the operator
remembered to do. Since classifier-models.md §3 a signal's block carries all of
its instructions, and the default template only what holds for any signal. Today's prompt already anticipates this: it substitutes
`Values: {values}` and `Values: {complexities}` (`classify.rs:682-762`), with
the four complexity descriptions sitting inline underneath. Those descriptions
move onto the value rows and render from there.

**The schema's `enum` is the signal's values then `not-enough-data`** (§2), and
`{{signals}}` ends with one line describing it, after every signal's own block,
so a custom template is told about it as well. Its last sentence, "Don't use it
when the words are enough", is the half that keeps it from absorbing every
merely ambiguous ask. A decision model's choices carry the same line as the
reserved choice's description.

`{{conversation}}` expands to the assembled turn chunks. **The cache breakpoint
is not in the template's gift.** The gateway assembles chunks and places
`cache_control: ephemeral` on the last one, exactly as `invoke_body` does now
(`classify.rs:883-900`) — so template text before the placeholder is cached as a
consequence and text after it is not, which is precisely where `CLASSIFY_SUFFIX`
already sits. A hand-written template therefore cannot destroy the
prefix-reuse property that makes a per-turn classification cheap. The per-turn
layout *inside* `{{conversation}}` — `=== Turn N ===`, `[User]:`, `[Tools
used]:`, `[Cumulative tools: …]` — stays ported and fixed, for the reason §4
gives. One addition: on a continuation the **open** turn renders what the agent
has done so far under `[This turn so far]` (its text, each call with its input,
each result cut to its start and end inside about 12k tokens of tool output).
The request that opens a turn is read without it (`classify::extract`), so
its prompt is unchanged even when tool output follows its last ask, as it does
when the newest message is harness machinery; earlier turns render as before.
Only a re-run reads a continuation, so far (`classify::extract_so_far`, §8).

**Load-time checks on the template**, each refusing rather than accepting-and-
ignoring:

- `{{conversation}}` appears exactly once in the user template. Zero means a
  classifier that sees no conversation; twice means the chunks are sent twice
  and the breakpoint has two candidates.
- `{{signals}}` appears at least once in the system prompt, whenever any `llm`
  signal is defined.
- An unrecognized `{{...}}` is an error. A placeholder that renders as itself is
  the `NormalizationNotes` failure with a new spelling.
- `max_tokens` is derived from the generated schema rather than left at the
  current constant of 128. Two fields fit in 128; eight do not, and the symptom
  of not fitting is a truncated tool call, which arrives as a `parse` failure
  and falls through to the incumbent — silently, and only under load.

## 4. Fidelity, and what editing the prompt spends

`classify.rs:13-19` is blunt about why the prompt is a near-verbatim port:

> a `task_type` column has no ground truth of its own — nothing in a provider's
> response says "this was a debug turn" — so agreement with the offline
> processor is the only external check available, and it only means anything
> while both ask the same question in the same words.

Once any organization can edit the prompt, that check holds only for the ones
that have not. Three things keep the data interpretable anyway, and all three
are cheap:

- **The shipped default is byte-identical to today's.** The rendered template,
  with the two default signals, must equal the current `system_prompt()` output
  exactly. This is an assertion in a test, not an intention. It held until the
  per-signal split (classifier-models.md §3), which changed the default on
  purpose: the test now pins the new rendering, and the change was measured by
  replaying captured turns rather than assumed harmless.
- **The UI says *modified from default*, and offers a revert.** An organization
  that edited the prompt in March should be able to see that in November.
- **The row carries a fingerprint** of the signal set and the prompt text. This
  is the load-bearing one: without it a later `group by task_type` silently
  mixes labels produced by different questions, and `router classify` never
  revisits a row (`classifier_status is null` is the claim predicate), so the
  mixing is permanent and invisible.

## 5. `repo` is read twice, on purpose

`repo` already exists (`repo_of`, `classify.rs:463-475`): read from `x-tuneloop-repo`,
falling back to Codex's `x-codex-turn-metadata.workspaces`, and rendered as
`Session repo:` at the head of every turn chunk. That line is part of the
**turn-chunk rendering**, ported from `classify-turns.ts` where the processor
reads the same field off its session store.

It stays there, and an organization that also defines `repo` as a `header`
signal gets the same value in `Match`. So the value is read by two mechanisms
and that is not a defect: one is prompt context that predates signals and whose
removal would break both the byte-identical criterion above and the port, and
the other is a routing input.

**Header signal values are otherwise not injected into the prompt.** A new
header signal reaches `Match`, the row and the pin, and never the classifier.
That closes a prompt-injection channel from client-supplied header text into a
model whose answer picks a tier, at the cost of header values being unable to
inform `llm` signals. Revisit with a reason, not by default.

## 6. Matching: specificity is a subset test, not a count

`auto-routing.md` §7 defined "most specific match wins" by counting: the label
space is finite, so
`Match::breadth()` (`routing.rs:358`) is the number of turn-shapes a rule
covers, and `check_comparable` (`:1149`) does set algebra over
`HarnessPrompt::ALL ∪ (TaskType::ALL × Complexity::ALL)`.

**A `header` signal has no enumerable value set, so nothing can be counted.**
That is the one place this feature genuinely breaks an existing mechanism rather
than widening it.

The counting was never the property, though — it was an implementation of one.
What `by_rules` needs is that the matching rules form a chain under coverage, so
the narrowest is unique and file order decides nothing. That is a **subset
relation**, and it is per-dimension:

- A dimension a rule does not state covers everything.
- `A ⊆ B` iff for every dimension, A's covered set ⊆ B's covered set.

**How a dimension's covered set is computed depends on whether its values are
declared**, and this is the part worth being exact about rather than reaching
for one mechanism:

- **`llm` signals, and `harness_prompt`, expand.** The value set is declared and
  finite, so a glob is expanded against it and the comparison is ordinary set
  algebra — exactly what `shapes()` does today, with the organization's values
  in place of `TaskType::ALL`. Nothing is lost and nothing new is needed.
- **`header` signals compare symbolically**, because there is no set to expand
  against. Patterns are an exact name or a trailing-`*` prefix (`covers`,
  `routing.rs:246`), so an exact name `n` is covered by `Q` iff some `q ∈ Q`
  covers it, and a glob `p*` is covered by `Q` iff some `q* ∈ Q` has `q` a
  prefix of `p`. An exact name can never cover a glob, because the glob's
  language is infinite.

Mixing is free, because the relation is an AND across dimensions: a rule naming
`task_type` and `repo` is compared by expansion on the first and symbolically on
the second.

Every load-time guarantee survives:

| today | after |
|---|---|
| `breadth() == 0` → `UnmatchableMatch` | some dimension's covered set is empty, or the rule names `harness_prompt` beside a signal |
| overlapping rules must be subset-related | unchanged for expanded dimensions; symbolic for `header` ones |
| `AmbiguousRules { first, second, overlap: usize }` | `overlap` becomes the **name of the dimension** they intersect on. A count over an infinite set is not a number, and the dimension is the more useful error anyway. |
| narrowest match is unique | **strengthened** — see below, because today it is not |

### Two rules of equal coverage, and a hole that is already open

> **Tierless (2026-11-09):** the fix below shipped before lists did. Equal
> coverage on two different lists is refused as `AmbiguousRules`. Rules naming
> the same list, meaning the same models in the same order, are not compared.
> See [tierless-routing.md](tierless-routing.md).

`check_comparable` asks whether either rule's coverage is a subset of the
other's. For **equal** sets both answers are yes, so the pair is accepted. Then
`by_rules` picks with `min_by_key(breadth)` (`routing.rs:1372`), the breadths
tie, and `min_by_key` returns the first. **So file order decides**, which §7
says it never does.

This is reachable on `main` today, with no signals feature and nothing deleted —
two spellings of one coverage, sent to two tiers:

```yaml
rules:
  - match: {task_type: ["writing:*"]}
    tier: t1
  - match: {task_type: [writing:doc, writing:email, writing:summary]}
    tier: t2
```

`Routing::check` returns `Ok(())` on that document. Confirmed by running it, not
by reading: a test asserting `AmbiguousRules` fails with `check_error`'s own
`should not have checked out`. The fix is to treat equal coverage with unequal
tiers as ambiguous — a condition in `check_comparable`, not a new concept — and
it is a bug fix that stands alone, before and independent of anything here.

It matters more after this feature, which is why it is in this document. Deleting
a value moves the lattice: if `writing:summary` is removed from `task_type`, then
`{task_type: ["writing:*"]}` and `{task_type: [writing:doc, writing:email]}` stop
being strict-subset related and become *equal*, and today nothing notices.

**That, and not coverage shrinking, is what deleting a value does wrong.** A glob
covering less after a value is deleted is what a glob is *for* — `auto-routing.md`
§7 calls `writing:*` "every writing label there is and every one there will be",
and a list that follows the value set is the whole point. An explicitly-named
value is a foreign key into `org_signal_values` and the delete is refused by the
database; a glob names nothing and needs no refusal. What needs the check is the
pair of rules whose relationship silently changed, and the equality condition
above catches it at the next publish.

Globs keep their place, and the justification is rewritten rather than
inherited. `auto-routing.md` §7 wanted them because "the enum can grow, and
forgetting to add one
here fails silently" — an argument about a *platform* enum that an organization
does not control, and one that weakens now that the organization owns its own
value list. What replaces it is `header`: `acme/*` is the only way to name a
family of repositories that has no list, and under a subset test a glob is an
ordinary member of the lattice rather than a special case.

## 7. The header namespace has occupants

`x-tuneloop-<name>` is not an empty namespace:

| header | what it is | file |
|---|---|---|
| `x-tuneloop-key` | the gateway credential | `gateway/src/auth.rs:117` |
| `x-tuneloop-route-model` | response: what served the request | `gateway/src/app.rs:4176` |
| `x-tuneloop-task-type` | response: the label, from the pin | `gateway/src/app.rs:4178` |
| `x-tuneloop-repo` | the repo, read into prompt context | `crates/core/src/classify.rs:478` |

A signal named `key` would shadow authentication. So **the reserved names are a
list checked at load**, and the check is on the signal name rather than on
anything happening at request time — a signal that cannot be read is a
configuration error, not a runtime miss.

Names are `[a-z][a-z0-9_]*`. Underscores are allowed because `task_type` already
has one and a signal name is also a column key in a group-by, but the header
spelling maps `_` to `-`, so `task_type` is sent as `x-tuneloop-task-type`.
That mapping is not cosmetic: nginx drops header names containing underscores by
default (`underscores_in_headers off`), which this deployment does not hit —
it is behind an ALB (`deploy/k8s/gateway.yaml:230`) — and a self-hosted one
would, silently, as an absent signal.

Values are trimmed, capped at 200 characters, and restricted to printable ASCII.
The cap is the whole defence, and it is enough because header values never reach
the prompt (§5).

### What a client can buy

A header signal is client-supplied, so a rule that routes `repo: acme-api → t3`
can be claimed by any client that says so. Today nothing a client sends can
move a tier; after this, something can.

This is accepted rather than defended against, for two reasons. The client
already chooses its model by naming one — a caller that wants Opus sends
`model: claude-opus-5` and skips the router entirely — so the router is not the
control surface for that. And the header value is recorded on the row, so the
claim is auditable in a way that naming a model is not. What it does mean is
that a header signal is **not a security boundary**, and the UI should not
suggest otherwise.

## 8. The classifier can be skipped

A `header` signal is known before the classifier call rather than after it. So
when no rule reads an `llm` signal, the blocking call — p50 908ms / p90 981ms in
front of a developer's first token — does not have to happen on the request
path at all.

> **Since 2026-10-19 the worker no longer runs continuously.** It was the only
> classifier spend in production, on labels nothing read back, so the `classify`
> Deployment is gone and `router classify` is a one-off over the last day
> (`deploy/k8s/classify-job.yaml`). Named traffic and skipped turns stay
> unlabelled unless someone runs it.

The saving was designed to be clean, because the label is not lost.
`auto-routing.md` §6 kept the queue worker so that named traffic still got
signals for the model-mix audit, and it claims on `classifier_status is null`.
A routed turn the request path skipped matches that predicate, so it is
labelled off the path, at a far looser deadline. Since #72 that happens only
when `router classify` runs (the note above). Either way the developer does
not wait for the label.

Two conditions, both checkable at publish:

- No rule's `match:` names a signal whose method is `llm`.
- `route_reason` records `classifier_skipped`, distinct from `default_tier` and
  from `classifier_timeout`. `auto-routing.md` §8's whole argument is that a
  fallback without a recorded reason makes a working router and a broken one
  look identical.

**Which signals keep a turn unresolved** is the same test, by name: a deciding
turn whose labels put `not-enough-data` on a signal some rule reads
(`Routing::lacks_data`) takes the default tier as any unmatched label does,
recorded as `not_enough_data` rather than `no_rule`, and is classified again
on its continuations until that signal resolves (docs/internal/classifier-not-enough-data.md). A signal no rule reads
may stay `not-enough-data`: it decides nothing either way. A rule that *names*
the value routes the turn meanwhile but does not settle it.

That reason, and the hold that goes with it, is for a turn that carried no
header label either. A skipped turn whose header label no rule names is
`no_rule` and targets the default tier, exactly as it would with no classifier
configured. The skip means no rule asked the classifier anything; it says
nothing about the label the turn did carry.

## 9. What the row and the pin carry

**The row is one column.** `signals jsonb` on `requests` and `classifications`,
written by both producers, and the `task_type` and `predicted_complexity`
columns are **dropped**. There is no dual-write and no projection: a signal
lives in exactly one place, keyed by the name the organization gave it.

This is the option that costs the most to build and the least to live with, and
the reasoning is worth writing down because it goes against a decision this
schema already took once.

**What it costs.** Migration 009 promoted `turn_id` *out of* the `record` jsonb
precisely because "how many API calls did this decision govern" was a jsonb
query. Two purpose-built partial indexes exist for the same reason —
`requests_task_type` (007), "the distribution query, which is the thing this
column set exists to answer", and `requests_predicted_complexity` (013), which
carries `task_type` as a second key because "the interesting table is the two
crossed". A `GROUP BY task_type` cut for the usage screen was planned on them too.
All of that has to be rebuilt against jsonb, and the history has to be
backfilled before the columns can go.

**Why it is still right.** The alternative preserves a fast path for exactly two
names and cannot preserve one for the third, because **an index cannot be
created for a key whose name is not known at migration time**. Keeping typed
columns for the seeded pair would therefore build in a permanent asymmetry —
`task_type` queryable and `deployment_target` not — dressed as a compatibility
measure. §2 already decided the defaults are ordinary editable rows; storing
them differently from every other signal would contradict that on the one
surface an operator actually reads. One shape, uniformly slower, beats two
shapes where the fast one is reserved for the platform's own guesses.

Latency is not what decides this, in either direction. The capture write is in
the capture task, off the hot path by `auto-routing.md` §4's construction, and
the gateway never reads `requests` on the request path at all — pins come from
Redis and config from the 30s reconcile. Nothing here touches `dispatch_ms`.

**The indexes become expression indexes**, and the partial predicate becomes a
key test rather than a null test:

```sql
create index requests_task_type on requests
    ((signals->>'task_type'), received_at desc)
    where signals ? 'task_type';

create index requests_complexity on requests
    ((signals->>'complexity'), (signals->>'task_type'), received_at desc)
    where signals ? 'complexity';

-- Filtering on any signal, including ones this migration cannot name.
create index requests_signals on requests using gin (signals jsonb_path_ops);
```

The GIN index is what the third signal gets instead of a column: `signals @>
'{"repo":"acme/api"}'` is indexed, and `group by signals->>'repo'` scans. That
is the honest trade — arbitrary signals are filterable but not cheaply
groupable, and the two seeded ones keep an expression index only because the
seed is known, not because they are special.

**The backfill maps the long name away.** `predicted_complexity` becomes
`signals->>'complexity'`, because §14 named the signal `complexity` and there is
no longer a column to disagree with it. `auto-routing.md` §12 chose the long
name so a label here and one from `classify-turns.ts` were "comparable without a
mapping"; that mapping is now one SQL alias in an ad-hoc query, which is a
smaller cost than a name no user would choose. The migration carries a comment
saying so, since it is undoing a decision with a written reason.

**The pin.** `Pin { model, task_type, complexity, context_tokens }` encodes as a
tagged, length-prefixed string (`pin.rs`), and `x-tuneloop-task-type` and
`/v1/route` serve from it. A map of N signals needs a v4 encoding, with the
property v2→v3 already established and tested: an older decoder must **miss**
rather than mis-parse, because a mangled field is served for a full
`MIN_PIN_TTL_MS` of a rolling deploy
(`an_older_decoder_reads_a_miss_rather_than_a_mangled_field`, `pin.rs:589`).

> **Tierless (2026-11-09):** the scripts now read `rank.position rank.of`.
> `tier` stays in the response as `null` for copies that still read it, for
> the reason this paragraph gives. See [tierless-routing.md](tierless-routing.md).

**`/v1/route` keeps its field names even though the columns go**, and the
asymmetry is deliberate. The statusline scripts read it as named JSON fields —
`json_fields state model task_type predicted_complexity tier.id tier.rank
tier.of` (`deploy/statusline.sh:282`, `deploy/subagent-statusline.sh:228`) — and
**those scripts live on developer machines, outside the deploy cycle**. The
database is ours to migrate in one step; a shell script somebody copied into
their Claude Code settings in August is not. So the response grows a `signals`
object and keeps `task_type` and `predicted_complexity` as top-level aliases,
which is compatibility on the one surface that genuinely cannot be migrated
atomically — not the reasoning that was just rejected for the row.

**A turn short of data adds three things** (docs/internal/classifier-not-enough-data.md):

- On the row: `not-enough-data` is an ordinary value in `signals`. A
  continuation a re-run rode carries the re-run's labels and its classifier
  columns, but no `classifier_ms`, since it was off the request path. A
  continuation that decided again on resolved labels carries those labels and
  `recheck_attempt` (migration 040), the attempt that resolved them.
- On the pin: an open recheck, written as v5 (`pin.rs`). That is the decision
  it belongs to, the attempts that have reported, and whether the last one
  resolved. Every other pin is still v4, so a rolling deploy's previous build
  misses only on the turns being rechecked.
- To `router labels`, which studies read: a turn's label is its last
  classification under the question (`StoredTurn::label`), which for a
  pointer ask is the re-run that read what it pointed at.

`x-tuneloop-task-type` stays for the same reason, asserted against the pin by
`scripts/statusline-check.py:397`. Other signals are published inside `signals`
and not as response headers, because a header per signal is a namespace
commitment made before anything asks.

## 10. Configuration

```yaml
signals:
  - name: task_type
    method: llm
    description: the USER'S GOAL, not the agent's activity
    values:
      - {name: "coding:plan",      description: "..."}
      - {name: "coding:implement", description: "..."}
      # ...
  - name: complexity
    method: llm
    description: how big the TASK this turn advances looked WHEN IT WAS ASKED
    values:
      - {name: trivial,     description: "one-liner; no thought required"}
      - {name: routine,     description: "clear scope, known shape, one or two files"}
      - {name: substantial, description: "multi-file, design decisions needed, but bounded"}
      - {name: open-ended,  description: "ambiguous scope, exploratory, will iterate"}
  - name: repo
    method: header            # x-tuneloop-repo

classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: 1200
  system_prompt: |
    You classify user turns in coding agent sessions.
    ...
    {{signals}}
    ...
  user_template: |
    {{conversation}}

    Classify the LAST turn only.

routing:
  rules:
    - match: {harness_prompt: [security_monitor, conversation_title]}
      tier: t1
    - match: {task_type: [coding:explore, "writing:*"]}
      tier: t1
    - match: {repo: ["acme/infra"], complexity: [open-ended]}
      tier: t3
```

> **Tierless (2026-11-09):** rules now name `models: [...]` in place of
> `tier:`. See [tierless-routing.md § The shape](tierless-routing.md#the-shape).

`signals:` is top-level rather than nested under `classifier:`, because a
`header` signal has nothing to do with a classifier. One new refusal follows
from that: **an `llm` signal with no `classifier:` configured is a load error.**
A blank classifier model today legitimately means "leave turns unlabelled"
(`compile.ts:141-146`), and it must stop also meaning "and silently ignore the
four signals you defined".

Bounds, all refused at load: 8 `llm` signals, 32 values per signal, 64
characters per value. The first is the one with teeth — the schema's output
tokens scale with it, and so does the wait in front of a developer's first
token. `auto-routing.md` §6 set `timeout_ms` at the budget's ceiling rather than
a margin over the
measured p90, deliberately, so that a classification slower than the design
assumed fires the deadline instead of quietly absorbing it. Eight is the number
at which that promise is still the design's rather than the operator's.

## 11. Control plane

### Tables

```
org_signals(id, org_id, name, method, description, position)
    method: 'llm' | 'header'
org_signal_values(id, signal_id, value, description, position)
    unique (signal_id, value)

org_routing:      + classifier_system_prompt text, + classifier_user_template text
org_routing_rules: drop match_task_type[], drop match_complexity[]
                   keep match_harness_prompt[]     -- still a built-in dimension
org_rule_matches(id, rule_id, org_id, signal_name, patterns text[], position)
                   foreign key (rule_id) references org_routing_rules (id) on delete cascade
                   foreign key (org_id, signal_name) references org_signals (org_id, name)
                       on update cascade on delete restrict
```

The two prompt columns, and every other `classifier_*` column, have been in
`org_classifier` since control-plane migration 025 (#291), keyed by
organization alone, so the classifier no longer needs a routing row.

`system_routing_template`'s JSONB document gains a `signals` block. Migration
seeds every organization that routes with the two defaults and rewrites its rules'
`match_task_type` / `match_complexity` arrays into `org_rule_matches` rows, so
that a published configuration before and after compiles to the same document.
That equality is the migration's test.

### The vocabulary endpoint inverts

`GET /internal/config/vocabulary` exists so "the form can only offer what the
validator accepts" (`validate.rs:428-438`). For `task_type` and `complexity` the
validator no longer has an opinion — the document does — so those two fields
**leave** `Vocabulary`. `harness_prompt` stays, as do `wire`, `transport`,
`billing`, `credential_kind` and `reasoning_effort`, and `method` joins as a new
closed set.

This is the change most likely to be got subtly wrong, because the endpoint's
own doc comment explains a policy that is about to be true of less than it was.
Rewrite the comment with the boundary in it: the gateway is still the authority
on *closed platform sets*, and the organization is now the authority on its own
signal names and values. The chips on the rules editor come from the draft
rather than from the endpoint.

### Page

Signals and the classifier were first a section above Rules on the routing
page, because a rule cannot be written before the signal it matches on
exists. Since #291 they are a page of their own, Gateway → Signals, beside
Routing, so they can be set up and published before auto-routing is on. What
the page decides, not how it is laid out (that is
[gateway-ux.md](gateway-ux.md)):

- **Owners and admins edit; other roles see it read-only.**
- **A signal is its name, method, description and, for `llm`, its values**
  with their descriptions.
- **The classifier prompt is plain text**, with no editor dependency; a
  prompt is prose. The page says when a template differs from the default
  and offers the default back. A null column is the default, so "modified" is
  a null test (migration 008's comment). Placeholder errors come back from the
  validator attached to a field path, like every other validation error.
- **The rules editor offers one picker per signal plus `harness_prompt`.** A
  signal set that changes under a saved rule is why `org_rule_matches` is a
  child table rather than a jsonb blob on the rule: deleting a signal that a
  rule matches on is a refusal naming the rules (`SignalInUse`,
  `config-signals.ts`), held by a foreign key rather than a scan.

## 12. Milestones

Each has an exit criterion that can fail, and the order is chosen so every step
is checkable against something already measured.

### S1 — `Match` reads a signal map; nothing is user-defined yet

`Match` becomes a map from dimension name to pattern list, with
`harness_prompt` still its own field. `TaskType` and `Complexity` are still
Rust enums and still the authority — this step changes how a rule is *compared*,
not where its vocabulary comes from. `breadth`/`shapes` are replaced by the
symbolic subset test of §6.

*Exit*: `scripts/routing-replay.py` reproduces every decision on the corpus
unchanged, **and** `Routing::check` refuses exactly the configurations it
refuses today — the existing `AmbiguousRules`, `UnmatchableMatch` and
`EmptyMatch` tests pass with only the `overlap` field's type changed.

### S2 — `signals:` in the document, and the row and the pin learn its shape

The config gains `signals:`; rules validate against it; the two defaults are
seeded. `signals jsonb` lands, the two typed columns are backfilled into it and
dropped, the partial indexes are rebuilt as expression indexes, and the pin goes
to v4.

The column drop is the irreversible step in this plan and the only one, so it
goes last within the milestone and behind its own verification: backfill, build
the new indexes, check that every shipped query and `scripts/*-check.py` reads
the same numbers as before, *then* drop. A dropped column with no backfill is
the one mistake here that history cannot recover from — §4's fingerprint
included, since it is written going forward and cannot be reconstructed
backwards.

**This is where `TaskType` and `Complexity` are deleted as types** (§2). They
become a seed constant the migration copies once, `TaskType::parse` and
`Complexity::parse` go with them, `Classification::Labelled` carries strings
keyed by signal name, and `Vocabulary` loses both fields. Keeping them as a
default the document can contradict would leave a closed set that is not
closed — and the specific way that fails is `TaskType::parse` returning `None`
for a label this organization legitimately defined, which reads as a classifier
`parse` failure and falls through to the incumbent.

The row and the pin belong here rather than later, and that is the ordering
decision in this plan: the moment an operator can write a third `llm` signal
into YAML, a v3 pin cannot carry the answer. Waiting for the UI would ship a
window in which the mechanism exists and its state does not.

*Exit*: a pod on the S1 build reads an S2 pin as a **miss**, not as a mangled
task type — the `pin.rs:589` property, extended. Today's template, with the
signals block, publishes to a byte-identical compiled document. An organization
that deletes a default value routes on the remainder without a single `parse`
failure on the row — the check that the enums are really gone rather than merely
unused. And the distribution query over the backfilled `signals` returns the
same counts as the pre-migration query over the columns, row for row, which is
the only thing that makes the drop safe to take.

### S3 — the prompt is data

Generated tool schema, `{{signals}}` and `{{conversation}}`, derived
`max_tokens`, the placeholder refusals.

*Exit*: the rendered default prompt is byte-identical to today's
`system_prompt()` output, asserted in a test; and a replay classification run
agrees with the offline processor at the rate it agrees at now.

### S4 — `header` extraction

`x-tuneloop-<name>`, the reserved-name list, the value caps, and the
classifier skip with its own `route_reason`.

*Exit*: an organization whose rules read only header signals serves a routed
turn with a null request-path `classifier_status`, zero classifier spend on the
row, and the label written later off the request path (by the worker then; by
a `router classify` run since #72).

### S5 — the control plane

Tables, migration, compiler, the vocabulary change, the Signals section (its
own page since #291, §11).

*Exit*: an organization adds a signal, publishes, and a rule matching on it
fires — visible as a `route_reason` of `rule_matched` on a row whose `signals`
jsonb carries the new key.

## 13. Punted, with reasons

| | why, and what it costs |
|---|---|
| **Per-turn chunk layout as a template** | `=== Turn N ===`, `[User]:` and the cumulative-tools block are ported from `classify-turns.ts`, and §4's fidelity argument is about them as much as about the instructions. Editable later if someone has a reason; the wrapper is the surface that was asked for. |
| **Header values in the classifier prompt** | §5. Closes an injection channel from client-supplied text into a model whose answer picks a tier. The cost is that a header signal cannot inform an `llm` one — `repo` is the case that would want it, and `repo` already has its line. |
| **Signals as response headers** | Only `x-tuneloop-task-type` is published, because only it has readers. Publishing all of them is a namespace commitment made before anything asks. |
| **Per-signal classifier models** | One call, one model. Splitting by signal multiplies the request-path latency this design spends most of its §6 defending (`auto-routing.md`). |
| **Re-classifying history when a signal set changes** | Not on the row: `router classify` claims on `classifier_status is null`, so a labelled row is never revisited, and the fingerprint of §4 is what makes the discontinuity visible instead. `router labels` asks a study's sessions again under the current question and records the answer in `classifications` alone (`crates/cli/src/classify.rs`, module doc). |
| **Numeric or free-text signals** | Every value is a name from a set, or a header string matched by name or prefix. A threshold comparison would need an operator in `match:` and a second kind of specificity. |

## 14. Open questions

**Nothing here is open any more.** The four questions this section carried are
all settled, and they are recorded here because two of them were settled by
changing the design rather than by picking a side:

- **The signal is named `complexity`**, everywhere — the schema property, the
  `match:` key, the jsonb key and the `/v1/route` field. `predicted_complexity`
  survives only as a `/v1/route` alias for the statusline scripts (§9) and in
  the backfill that renames it. §9's move to jsonb-only is what removed the last
  reason to keep the long name: there is no column left for it to agree with.
- **An organization may edit the default signals' values** (§2), which is what
  demotes `TaskType` and `Complexity` from types to seed data.
- **Deleting a value that a glob covered** turned out not to be a deletion
  question at all but a comparability one, and is §6 — along with the
  equal-coverage hole that is already open on `main`.
- **Storage is one jsonb column**, not typed columns and not a dual-write (§9).

What is *not* settled is anything that needs numbers rather than a decision: how
many `llm` signals an organization actually defines, whether the §10 bound of
eight survives contact with the `timeout_ms` promise, and what the classifier's
agreement rate does once a prompt has been edited. All three are measurable
after S3 and none of them can be argued to a conclusion now.
