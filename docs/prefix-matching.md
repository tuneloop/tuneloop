# Prefix matching — every breakpoint, and a token count that means something

> **Design record, not kept current** (2026-12-11). Built on 2026-09-16
> (506130f; 5587be9 for §4.9; migration 015). §9.2 measures the built version.
> The code is authoritative.

Sources: [auto-routing.md](auto-routing.md) §2 and §8, `crates/core/src/cache.rs`,
`crates/core/src/cache_redis.rs`, `crates/core/src/routing.rs` §2's arithmetic,
and Anthropic's prompt-caching semantics (§3 below). It was written as the
design, before it was built. It assumes R5 (rules + EV on the request path) is
done, and the decision-warmth fix (PR #18) is in.

## 1. What this is

Two changes to the prefix shadow table, which are one change wearing two hats.

**The value.** `tokens` becomes a property of the key: the cumulative token
count of the prefix that key's digest covers. Today it is the whole request's
usage total, written identically to every anchor.

**The read path.** Stop discarding breakpoints in the messages array, and
emulate the backward walk Anthropic actually performs instead of testing for an
exact match at two fixed positions.

**In scope** — per-content-block segmentation with run collapsing, keeping all
declared breakpoints, the 20-position walkback, and cumulative per-key token
counts written at the tip only.

**Out of scope, deliberately** — the EV constants themselves (§2.3 notes what
this does and does not rescue), `CacheScope`'s composition, which is correct as
it stands (§4.1), and any attempt to tokenize request content locally (§4.3).

## 2. Why

### 2.1 `tokens` describes a different object than the key identifies

`ShadowTable::observe` writes one figure to every anchor:

```rust
for anchor in &anchors.store {
    let entry = Entry { tokens: live_tokens, .. };
```

`live_tokens` is `cache_read_tokens + cache_creation_tokens` — a property of
*the request that wrote it*. The key is `(CacheScope, digest)`, and the digest
covers tools + system only. Those are different objects, and the consequences
follow from that alone:

- `CacheScope` is `(tenant, provider_id, upstream_model)`. No lineage. Every
  Claude Code session on the same model with the same preamble hashes to one
  row.
- `WRITE_NEWER` guards on `created_at_ms` and nothing else, so newest-wins is
  the whole rule. It cannot ask whether the newer observation came from the
  same conversation.
- Therefore a fresh session's 15k overwrites a long session's 200k the moment
  it is one millisecond newer, and the next downgrade is priced against someone
  else's conversation length.

For the *longest* anchor the figure is exactly right — `cache_read +
cache_creation` is precisely the prefix length through the final breakpoint.
Today the only anchors kept are the short ones, so the figure is an over-count
everywhere it is actually stored.

### 2.2 The reason given for dropping tail breakpoints is wrong about the provider

`anchors_of` says:

> the sliding pair sits at a different place every turn, so an entry stored
> there is written once and never looked for again

Anthropic's backward walk is exactly the mechanism that looks for it (§3), and
Claude Code's sliding pair is designed around that window. The stated reason
does not hold.

The measurement beside it — "changed no warm/cold answer on any captured
request" — is still true, but it is a claim about the **bit**, and it held for a
reason that does not generalise: the system+tools anchor is warm essentially
always in an active session, so the bit was right by luck of the shared
preamble. Magnitude was never tested, and magnitude is what `expected_value`
consumes.

### 2.3 What that costs, and what it does not

`tokens` reaches exactly one decision. Every other branch of `arbitrate`
returns before reading it: `Cold`/`Unmarked` apply immediately, escalation is
never cost-gated, equal rank holds, `Probe::Unavailable` returns
`WarmthUnavailable`. It survives only into a **downgrade against a warm cache**,
as `prefix_tokens` in §2's arithmetic — where it sits on *both* sides, because
staying means re-reading that prefix at the incumbent's rate for the horizon.

With the deployed constants (`horizon_calls: 3`, `output_tokens_per_call: 350`,
`switch_threshold_usd: 0.0`) and the rates in `models.json`:

| downgrade | prefix coefficient | behaviour |
|---|---|---|
| opus → haiku | **+0.05**/Mtok | always switches — both terms positive, no value of `tokens` can gate it |
| opus → sonnet | −2.85/Mtok | holds above 3,684 tokens — i.e. always, in a real session |
| sonnet → haiku | −0.55/Mtok | holds above 19,091 tokens |

So this work sharpens two of the three downgrade paths and rescues none of
them from the third. On opus → haiku the cache is decision-irrelevant: warm or
cold, the move happens once the classifier says `t1`. Worth knowing before
anyone reads a corrected `tokens` as a corrected decision.

The second consumer is observability — `Warmth::tokens()` feeds
`cache_prefix_tokens`, which 014 has just redefined as the deciding probe's
figure. A column that is a per-key property is auditable; one that is the last
writer's conversation length is not.

## 3. What Anthropic actually does

Three principles, and every design choice below follows from one of them.

**Writes happen only at breakpoints.** Marking a block with `cache_control`
writes exactly one entry: a hash of the prefix ending at that block. No entries
are written for earlier positions. The hash is cumulative, so changing any
block at or before the breakpoint changes it.

**Reads look backward for entries prior requests wrote.** The system computes
the prefix hash at the breakpoint and checks for a match. If none exists it
walks backward one block at a time, testing the prefix hash at each earlier
position. It is looking for prior *writes*, not for stable content.

**The window is 20 positions**, counting the breakpoint itself as the first.
Finding nothing, checking stops — or resumes from the next explicit breakpoint
earlier, if there is one. A run of consecutive `tool_use` blocks counts as one
position, and so does a run of consecutive `tool_result` blocks, so a turn with
many parallel tool calls does not push the previous request's entry out of the
window on its own.

## 4. Decisions taken, and what each one costs

### 4.1 The digest stays cumulative, and `CacheScope` stays content-free

`anchors_of` keeps one running `Sha256` over segments in provider order and
snapshots it at each wanted boundary, so the digest at breakpoint *n* is
`hash(tools + system + messages[0..=n])` — never the span from *n−1* to *n*.
That is forced: Anthropic's hash is cumulative, and a span hash would
correspond to nothing they ever computed, leaving the table permanently cold.

`CacheScope` should likewise keep no content and no lineage. It is a partition,
and putting a lineage in it would give every conversation a private table that
could never report the shared system-prefix cache the provider genuinely holds.
The mismatch was never in either half of the key; it was in the value.

### 4.2 The token count is cumulative, matching the key

An entry's `tokens` is the full prefix length through its own breakpoint.

The alternative — storing each breakpoint's own span and summing the matched
chain at read time — is rejected twice over. It describes a different span than
the key identifies, so one entry answers nothing on its own; and the sum needs
every earlier entry still resident in Redis. Claude Code's sliding breakpoints
move each turn, so older entries lapse on their own TTL while the conversation
runs on. Losing one makes the sum silently short — an under-count, which per
§2.3's coefficients biases toward switching, with nothing in the row to show
it.

Cumulative is exactly key-determined (same digest ⇒ same hashed content ⇒ same
count), needs no subtraction, survives partial expiry, and answers "what would
I rebuild if I moved" in a single lookup.

### 4.3 Only the tip is measurable, so only the tip is written

There is no local tokenizer and none is wanted. What each response hands us is
one exact number: `cache_read + cache_creation` is the prefix length through
the **last** breakpoint in the request.

That sentence holds only for an upstream that accounts for what it *writes* to
its cache. It is not true of one that reports only what it read, on any wire,
and §4.9 is what that costs.

That is sufficient, because every breakpoint is the tip on the turn it is
created. The sliding pair rotates through that role, so each position gets its
exact figure on the turn it first appears, and later turns that merely match it
need not rewrite it. No estimator, no proportional apportioning by bytes, and
no next-turn correction pass — all of which earlier drafts of this design
carried and none of which are needed.

The cost: an entry's count is written once and never revised. Since the count
is a property of the key and the key is a property of the content, there is
nothing to revise.

### 4.4 The fixed system/tools anchor never gets a count, and stays unwritten

`cache_read + cache_creation` always ends at the last *message* breakpoint, so
the system+tools prefix is only measurable on a request that declares no
message breakpoint at all — which Claude Code never sends.

Rather than estimate it, write no entry. A probe that matches nothing else then
reads `Cold`, which under-states the prefix. That is the safe direction: a
false cold costs one rebuild we might have avoided, a false warm holds a
conversation on an expensive model against a prefix that is not there.

This is a real loss of coverage relative to today, and it is deliberate: today's
figure for that anchor is not a smaller number than the truth, it is an
unrelated number.

### 4.5 Segmentation moves to content blocks

`segments()` today emits one segment per **message**. Anthropic counts
positions per **content block**, with runs collapsed. For the shapes Claude
Code sends these are not equivalent:

| shape | positions | segments today | seen in corpus |
|---|---|---|---|
| user `[{text}]` | 1 | 1 | 9× |
| results `[{tool_result} × N]` | 1 (run) | 1 | yes |
| assistant `[{thinking},{tool_use}]` | 2 | **1** | 23× |
| assistant `[{text},{tool_use},{tool_use}]` | 2 | **1** | never |

*(Corpus column added after §9's pass. The row this section was written around
does not occur; the mismatch is real anyway, and `[{thinking},{tool_use}]` is
its most common form by a wide margin.)*

Segments undercount positions, so a 20-segment walk reaches further back than
the provider's 20-position window and would report a match at a position
Anthropic has already abandoned — a **false warm**, the one error class
`observe` says this design has none of.

So the conversation must be split per content block, with both run-collapsing
rules applied. This retires the "median probe from 53 digests to 2" figure in
`anchors_of`, which was counted at message granularity; the new number needs
measuring rather than adjusting.

There is a second, quieter mismatch to fix with it. `marker_within` attributes a
breakpoint found on any content block to the whole message, so the digest
boundary is the end of the message. Where the breakpoint is not on the final
block, the digest covers bytes the provider's entry does not. Per-block
segmentation removes the discrepancy by construction.

This section originally called that case "benign only if the final block".
§9's pass says otherwise: **4 of 21** message breakpoints in the corpus sit on
a non-final block. It is not a corner.

### 4.6 `hash_into` already skips `cache_control`, and must keep doing so

```rust
for (key, child) in map {
    if key == CACHE_CONTROL_KEY {
        continue;
    }
```

This is load-bearing for everything above. The sliding pair moves every turn, so
if the marker were hashed, a message shedding its `cache_control` would change
every cumulative digest after it and nothing would match across turns. It is
already content-only; the plan does not touch it, and a test should say why it
must not be touched.

> **Correction from §9's pass: necessary, but not sufficient.**
>
> Skipping the key is not enough, because Claude Code does not merely add and
> remove `cache_control` — it changes the **shape of the content** around it.
> A message the sliding breakpoint sits on goes out as a one-element array:
>
> ```json
> {"role":"user","content":[{"text":"…","cache_control":{"type":"ephemeral"}}]}
> ```
>
> often with **no `type` key at all**. The same message, once the breakpoint has
> moved past it, goes out as a bare string:
>
> ```json
> {"role":"user","content":"…"}
> ```
>
> Skipping `cache_control` leaves `[{"text":"…"}]` against `"…"` — different
> bytes, different digest, for a message that did not change. Every cumulative
> digest after it moves, and the walkback misses on exactly the turns it exists
> to serve.
>
> Anthropic canonicalises these, and their own numbers prove it: turn `40003`
> reported `cache_read` **43,109**, to the token the `cache_write` **43,109**
> that turn `40001` had left at that very breakpoint — across a re-spelling of
> the marked message. Modelling the walkback in Python went from 7 hit / 2 miss
> to **9 hit / 0 miss** once canonicalisation was applied.
>
> So §5 must fold all three spellings — bare string, `{"type":"text","text"}`,
> and untyped `{"text"}` — onto identical bytes before hashing. Without it P3
> reports cold on every user-ask turn, which is every turn a developer takes.
>
> **A consequence to hash for.** Per-block hashing drops the message wrapper,
> and with it `role` — so `user:"a", assistant:"b"` and `assistant:"a",
> user:"b"` collide, which is a false warm. The role must be hashed before each
> message's first block.

### 4.7 One `MGET`, because this runs in front of a first token

The candidate list grows from 2 digests to roughly 20–40. The walk is
logically "stop at the first hit", but issuing them as one `MGET` and taking
the first live entry in order gives the same answer in one round trip.
`routing-check` already asserts the routed path adds no blocking call; that
assertion is the constraint, and it must still hold afterwards.

### 4.8 No backward compatibility

Entries written by the current build carry an over-count under a key whose
meaning is unchanged. Rather than parse around them, flush the `cache:*`
keyspace on deploy. Every entry expires within 24h at the outside and within
5m in the common case, and a cold table costs one rebuild per lineage, which
is the same price as a deploy.

`parse_entry`'s existing tolerance stays as it is — it protects against a value
shape it cannot read, which is a different concern from a value it can read
that means something else.

### 4.9 What an anchor is worth is a property of the upstream, not the wire

Everything above was written against Anthropic, and §4.3's "one exact number"
quietly assumed something Anthropic always does and most upstreams do not:
report what it *wrote* to cache, not only what it *read*.

An upstream that reports a write figure has told us everything it now holds, so
`cache_read + cache_creation` is complete and whatever is left in `input_tokens`
genuinely was not cached. An upstream that reports only a read has told us what
it *hit*. The rest of what it was sent is being held silently, and recording the
two counts alone values the entry at the hit instead of the holding.

**This is not the `Anchoring` distinction**, which is the mistake this section
was first written to describe. Where to store is a wire property — the wire
decides whether the client marks breakpoints. What the entry is worth is an
upstream property, and the two vary independently. The 2026-09-11 spool has
every combination: `grok-4.6`, `glm-5.3`, `mimo-v2.5-pro` and `muse-spark-1.3`
all report no write figure on **both** `/v1/messages` and `/v1/responses`, while
`gpt-5.6` reports one on both. Keying the value on the wire would have fixed 11
of the 40 affected turns and broken 14 that were already exact.

The evidence is that sessions chain: what one turn holds is what the next turn
reports reading.

| upstream | wire | read | creation | new | recorded | next turn read |
|---|---|---|---|---|---|---|
| `gpt-5.6-sol` | responses | 26,903 | 2,784 | 3 | 29,687 | 29,687 |
| `gpt-5.6-luna` | responses | 27,038 | 64 | 3 | 27,102 | 27,102 |
| `grok-4.6` | responses | 128 | 0 | 32,956 | **128** | 33,024 |
| `mimo-v2.5-pro` | messages | 0 | 0 | 28,458 | **nothing** | 28,416 |
| `glm-5.3` | messages | 50 | 0 | 27,070 | **50** | 27,119 |

Across 14 turns from upstreams that report writes, the next turn's read equals
`read + creation` to the token — so adding `input_tokens` there would overstate
every one. Across 20 turns from upstreams that do not, the next turn's read
instead lands on everything that was sent. The rule is therefore keyed on the
reporting fact, carried as `Usage::reports_cache_writes`:

```text
live_tokens = read + creation                  when the upstream reports writes
            = read + creation + input_tokens   when it does not
```

The grok row is the one that settles it: 33,024 is 258 × 128, which is the
33,084 that was sent rounded down to that provider's cache granularity. The
prefix was held in full and we would have predicted 128 for it — and a
`Warm { tokens: 128 }` is worse than a `Cold`, because it is not discarded and
it prices a 33k prefix at nothing, so moving off it looks free.

The `mimo` row is the first turn of a session and does not depend on the
reporting shape at all: nothing is hit yet, both counts are zero, and `observe`
drops zero-valued entries (correctly — see §4.4). Under the old value every such
session was invisible to the table for its first turn and one turn behind after
that.

Two honest limits. The corrected value is a slight **over**-estimate for
providers that cache in fixed blocks: we claim 33,084 where 33,024 was held, a
0.2% bias toward judging the incumbent's prefix worth keeping. And the signal is
the key's *presence*, so an upstream that starts emitting `cache_write_tokens`
mid-corpus changes category — `glm-5.3` does this once, on a 530-token first
turn, where the two rules differ by 530 tokens and nothing downstream notices.

`reports_cache_writes` is `#[serde(default)]` and therefore reads `false` on
frames captured before it existed. That is wrong for the `gpt-5.6` rows in any
replay of an old spool, so `examples/spool-cache-usage.rs` recomputes it from
the upstream's own bytes rather than trusting the stored field.

## 5. Approach

### 5.1 `segments()` — blocks, with runs collapsed

Emit one segment per content block for the conversation. Collapse a run of
consecutive `tool_use` blocks into one segment, and likewise `tool_result`.
Tools and system are unchanged; they are already per-block.

Each segment carries whether a breakpoint is declared **on that block** —
`marker`, not `marker_within`, which becomes unnecessary and should go.

### 5.2 `anchors_of` — keep every declared breakpoint, snapshot every position

Drop the `fixed` filter and the `Anchoring::Declared` special case that
implements it. `fixed` itself stays on `Segment`: §4.4 needs it to know which
anchors are the unmeasurable ones.

Two lists come out, and they are no longer the same list:

- **probe positions** — the running digest at *every* segment boundary, since
  the walkback tests positions no one ever wrote.
- **store positions** — the tip breakpoint only.

`Anchors` currently models `probe: Vec<u64>` and `store: Vec<Anchor>`, which is
already the right shape; what changes is how each is filled.

### 5.3 `probe` — candidate order

Build the candidate list in the order Anthropic checks:

1. the tip breakpoint,
2. walking back up to 20 run-collapsed positions,
3. on exhaustion, the next explicit breakpoint earlier, and its own 20,
4. and so on to the front.

Longest first is preserved — the existing rule that "the first live entry a
probe finds is the best one" is unchanged and still correct, because cumulative
counts make the longest match the largest figure.

### 5.4 `observe` — the tip, exactly once

Write one entry: the tip breakpoint's digest, with `tokens = cache_read +
cache_creation`. Where the tip is a fixed anchor (§4.4), write nothing.

The `live_tokens == 0` guard stays — recording an entry for nothing cached
asserts warmth that does not exist.

`WRITE_NEWER` stays exactly as it is. With a key-determined count, two writers
now agree on `tokens` by construction, and the guard's remaining job is what it
always was: keeping an older reading from expiring an entry early.

## 6. Milestones

**P1 — segmentation.** Per-block splitting with run collapsing, `marker_within`
removed. No behavioural change to probe or observe yet; the anchors list is
filtered to `fixed` as before. Existing cache tests must pass unchanged, which
is the point of doing this alone: it proves the new segmentation reproduces the
old digests at the anchors that survive.

**P2 — the value.** Cumulative tokens, tip-only writes. Still no walkback.
Measurable on its own: `cache_prefix_tokens` stops being the shared
conversation total.

**P3 — the walkback.** Every declared breakpoint kept, probe positions at every
boundary, 20-position window with breakpoint resumption.

**P4 — measurement.** Re-count the median probe width, and re-run the claim
`anchors_of` used to make: does keeping the tail change a warm/cold answer now
that there is something for it to change?

## 7. Files

- `crates/core/src/cache.rs` — `segments`, `anchors_of`, `probe`, `observe`,
  `Segment`, `marker_within` (removed).
- `crates/core/src/cache_redis.rs` — `probe`'s `MGET` list, `observe`'s single
  write. Key and value shape unchanged.
- `crates/gateway/src/shadow.rs` — the `observe` call site passes the same
  `live_tokens`; what changes is which anchors it lands on.
- `migrations/` — a doc-only migration for `cache_prefix_tokens`, as 014 did
  for `cache_warmth`. The column's meaning changes from "the last writer's
  conversation" to "the prefix this key covers", and that belongs where it is
  read.

## 8. Verification

- `redis_and_memory_answer_a_session_identically` is the property that holds
  the two backends together and must still pass. It is also the natural home
  for the walkback: both implementations have to walk the same candidates in
  the same order.
- A test that a run of `tool_use` blocks counts as one position, and one that a
  mixed `[text, tool_use]` message counts as two — §4.5's table, as assertions.
- A test that breakpoint movement does not change a digest (§4.6), named so
  that anyone deleting the `cache_control` skip has to read why.
- A test that the tip's `tokens` equals `cache_read + cache_creation` and that
  a fixed-anchor tip writes nothing.
- A false-warm test: a position 21 blocks back must read cold even when an
  entry exists there.
- `routing-check` must still find no blocking call added to the routed path
  (§4.7), against a fresh `--release` build.

## 9. To confirm before building

Both changes hinge on shapes this document assumes rather than measures, and
the assumption has already been wrong once in this design's history (§2.2).
One captured body from prod settles all of it:

- where Claude Code actually places `cache_control` within a message's content
  array — §4.5's second mismatch is benign only if it is the final block;
- the real distribution of content-block shapes per message, which decides
  whether §4.5's table is representative or a strawman;
- how many positions a typical turn advances by, which decides whether the
  20-position window is comfortable or marginal for this client.

A blob fetch and a `jq` pass answer all three. Nothing in §5 should be written
before then.

### 9.1 Results of that pass

Done against **11 captured bodies** from session `b56338bf` — opus and sonnet,
2 to 18 messages, up to 152KB. It changed four things in this document and
found one the document had not imagined.

| § | what it said | what the corpus says |
|---|---|---|
| 2.2 | 4 breakpoints: 2 fixed + 2 sliding | **3–4**: 2 fixed + **1–2** sliding, and the TTL is **`1h`**, not the 5m default |
| 4.5 | `[{text},{tool_use},{tool_use}]` | never occurs; real shapes are `[{thinking},{tool_use}]` ×23 and `[{text}×4]` ×9 |
| 4.5 | non-final-block breakpoints are a corner | **4 of 21** message breakpoints sit on a non-final block |
| 4.6 | skipping `cache_control` is what makes matching work | **insufficient** — the content shape changes too; see the correction in §4.6 |

The fourth is the one that mattered: without canonicalising the three spellings
of a text block, the walkback misses on every user-ask turn. It is not visible
from the API docs, only from the bodies.

### 9.2 What the built implementation measures

P1's exit criterion held as a genuine before/after check. Baseline anchors were
recorded before any edit (`07bc22cf1438ce02`, `49beccd8d8adbfe2` on opus;
`75a64aeb89ae4322` on sonnet; median probe 2). After the change, tools- and
system-only bodies reproduce **byte-identical** digests at the surviving
anchors, with `STORE 0` confirming §4.4.

P4's re-measurement, over the same 11 bodies:

- probe width **median 20, max 38** — matching §4.7's "roughly 20–40" estimate
  and an independent Python model of the walk;
- store count **1** per request, as §4.2 requires;
- turn N finds what turn N-1 stored **9 times out of 9**, at candidate rank 1
  to 4.

That last line is the one to keep. The old read path also answered warm nearly
every turn — the fixed system digests are identical turn after turn — so the
change is not warm-where-it-was-cold. It is a *correct size* where the old one
reported the whole request's cached total. See migration 015.

`cargo run -p tuneloop-core --example prefix-anchors -- <bodies>` reproduces
all of it.
