# `model: tuneloop-auto` — putting the routing decision on the request path

> **Design record, not kept current** (2026-12-11). R0–R5 are built; R6
> (one rule at a time) is not. R7 onward is [tier-fallback.md](tier-fallback.md),
> also built, and effort routing (R12, #69) was closed unmerged. Since this
> was written, routing went tierless ([tierless-routing.md](tierless-routing.md)),
> signals became per organization ([signals.md](signals.md)) and the SQL below
> reads columns migration 024 dropped for `requests.signals`. The classifier
> is a one-off `router classify` Job, not a worker (#72). A third inbound
> wire, Gemini's, and Antigravity's lineage arrived in #292 and #293. The code
> is authoritative.

Sources: [v0-plan.md](v0-plan.md) §9 M3, `~/projects/newCo-X/docs/smart_router_brief.md`,
`smart_router_routing_logic.md`, `smart_router_launch_post_v2.md`. This document
is the design for the step v0-plan.md's shipping order calls 3, 4 and 5; the three
building blocks it depends on are built, deployed and measured in shadow.

> **Tiers are superseded** by [tierless-routing.md](tierless-routing.md)
> (2026-11-09). Rules name ordered model lists, `default` replaces
> `default_tier`, and a model's rank is its output price, frozen into the
> snapshot at publish. The reasoning here (escalate-or-hold, the EV arithmetic,
> the fallbacks) still stands. Where it says tier, the code now says list, and
> where it compares ranks, it compares prices.

## 1. What this is

A client that names a model gets that model, byte-for-byte, exactly as today.
A client that names **`tuneloop-auto`** gets a model chosen per developer turn
from a configured tier list, and every request in that turn runs on the same
choice.

The verbatim guarantee (§5 rules 1, 2, 5) is preserved for named traffic. That
is not a nice-to-have: `dispatch_ms` measures **under 1ms** on a verbatim relay
today and the launch post publishes it. §4 below is the part of this design that
exists to keep that number true.

**Amended 2026-10-09: named traffic is reshaped too.** A remedy
(`capability.rs`) changes the body and never the model, so it was never the
question this guarantee answers -- and a body the configuration says the named
model will refuse is not worth relaying byte for byte. A model that declares a
restriction now costs its named requests a byte scan, and only a body the scan
flags is parsed and reshaped: a parse paid by a request that would otherwise
fail. A body that needs nothing still goes verbatim. The trigger was Fireworks'
qwen3.8-max, named directly from Claude Code, failing every turn on a
mid-conversation `system` message the remedy existed for.

**In scope** — the pin and cache tables in Redis, turn-kind-aware routing, the
blocking classifier, tier config, the EV decision, and the shadow-to-live
transition.

**Out of scope, deliberately, each with a note in §10** — effort as part of a
tier, reasoning-state affinity and safe switch points, a permanent holdout arm,
an L1 cache in front of Redis, `predicted_complexity` and `domain`.

## 2. The decision

> **Tierless (2026-11-09):** rank is the frozen output price, and an equal
> price goes to the arithmetic instead of holding by rule. The current table is
> in [tierless-routing.md § The decision](tierless-routing.md#the-decision).

Two specs disagree and this resolves them. The brief's routing logic holds on a
warm downgrade except across `plan → implement`; v0-plan.md §3 replaces the hold
with expected-value arithmetic, which is where its 33% replayed saving comes
from. **We build v0-plan.md's version.** Escalation is never cost-gated — that is
the product's quality claim — so EV governs the downgrade branch only.

Per request arriving on `tuneloop-auto`:

```
lineage = (tenant, session_id, agent_id)        # headers only, no parse
turn    = turn::read_of(wire, headers, body)    # this is what forces the parse

match turn:
    Continuation                          -> inherit
    Harness(h) if !h.has_own_lineage()    -> inherit
    Harness(h) if  h.has_own_lineage()    -> route by rules, do not pin
    Indeterminate                         -> inherit; default_tier if no pin
    Subagent                              -> decide, on its own key (§9)
    User                                  -> decide
```

`inherit` means: read the pin, rewrite the model, forward. Nothing else runs —
no probe, no classifier, no rules.

`decide` is:

```
anchors = anchors_of(body, wire)             # §4: the full-body hash, computed once
warmth  = probe(scope(tenant, provider, upstream_model of incumbent), anchors, now)
held    = { m: probe(scope(tenant, provider, upstream_model of m), anchors, now)
            for m in every tier option }     # §3: the targets, at the same anchors
task    = classify(...)                      # blocking; §6 bounds it
target  = rules.resolve(task, repo)          # most specific match, else default_tier
current = pin.tier

if pin is absent          -> apply(target)   # nothing to hold against
if warmth is Cold         -> apply(target)   # a move is free
if warmth is Unmarked     -> apply(target)   # reads nothing, writes nothing
if rank(target) > rank(current)  -> apply(target)      # escalate, always
if rank(target) == rank(current) -> hold, unless back to the caller's subscription
if rank(target) < rank(current)  -> apply(target) iff EV(held[target]) is positive
```

**The equal-rank exception (2026-10-19).** A window 429 moves a session from the
caller's own subscription to a metered sibling, and the pin follows the sibling.
Holding at equal rank then kept the session on metered for the rest of its life
after the window reset. So an equal-rank decision whose pick is on the caller's
subscription (`ModelFacts::callers_subscription`, per request), while the
incumbent is not, applies the pick. The rebuild lands on the subscription, and
staying costs money on every call. Continuations still inherit, so the session
moves back at its next user turn.

The order matters and an earlier draft had it backwards: **the EV arithmetic
cannot run before the classification**, because it prices staying against
switching *to a target*, and the target comes from the rules, which read the
classification.

That is also why `held` is a map over *every* option rather than one probe of
the target: the target is not known until the rules have run, and by then the
classifier call it would have hidden behind is over. Probing the whole tier list
costs one pipelined round trip beside a ~900ms classifier call, and it reuses
`anchors` — the expensive part (§4) — rather than recomputing it.

**`warmth` and `held` map an unknown in opposite directions, on purpose.** For
the incumbent, an unanswered probe reads *warm*: `Cold` is the branch that says
moving is free, so reading a Redis blip as cold buys a rebuild priced at zero.
For a target, warm is the branch that makes moving look cheap, so an unanswered
probe reads *cold* — zero credit. Both rules resolve to *hold*, which is the
bias the whole ladder has; they only look contradictory written side by side.

### The arithmetic

From v0-plan.md §3, with three corrections — see below:

```
prefix = read₀ + write₀
held   = min(held[target], prefix)           # what the target is already holding
build  = prefix − held
g      = output_tokens_per_call              # what each call appends; a floor

stay   = Σᵢ₌₀ (prefix + i·g) · pin.read   + H · g · pin.write   + H · out · pin.output
switch = build · fresh.write + held · fresh.read
       + Σᵢ₌₁ (prefix + i·g) · fresh.read + H · g · fresh.write + H · out · fresh.output
move when stay − switch > threshold
```

**`write` is a rate at the request's TTL, and never zero** (`ModelPrice::write_at`):

- The price table records `0.0` as the write rate for hosts that bill no cache
  creation — every Fireworks row, and the `-` rows of `opencode-go` (20 of 28,
  including t1's first two options). That is right for pricing usage, since
  they report no creation tokens, and wrong for pricing a rebuild, which they
  bill as plain input. Read literally, the `0.0` priced every rebuild onto
  such a host at nothing, so any downgrade to one looked free. `write_at` falls
  back to the input rate.
- The TTL is the one the request would carry to that model
  (`app::write_ttl`): the client's last breakpoint where the body reaches a
  Messages upstream as sent, and five minutes where the gateway converted it,
  because `translate::mark_anthropic_cache_points` writes breakpoints that
  name no TTL. The rebuild used to be priced at five minutes on the strength
  of the replay corpus (2,589 of 2,651 breakpoints declared none); on the
  cluster the TTL follows the credential, and Claude Code on a subscription
  writes 70–100% of its cache for an hour. At Anthropic's 2x against 1.25x
  input, that under-stated a subscription rebuild onto Claude by 1.6x. A test
  in the gateway converts a Codex body and reads the converter's TTL back, so
  changing the converter's breakpoints fails there rather than here.

**`g` is what each call appends to the prompt**, written on whichever model
serves it. It was not priced at all, which charged a model whose writes cost 3x
the target's nothing for them — on the session that found it, Opus 5.5 at the
hour rate ($8/M) against qwen3.8-max ($2.50/M). It is set to
`output_tokens_per_call`, which is a floor: the previous call's output comes
back as input, and tool results ride along too — measured at about 2.7x the
output alone on that session (1,907 tokens a call, 744 of them output). The
floor errs toward holding, which is this ladder's bias everywhere else.

`read₀ + write₀` is `Warmth::Warm { tokens }` — an observation of what the
provider actually reported, not an estimate, and replayed against the next
turn's usage it lands within a median 0%.

**The correction: v0-plan.md charged the whole prefix at the target's write rate,
always.** That is the assumption §3 below says not to make — warmth is a
question about a model, not about a conversation — and for two years of this
document §2 and §3 disagreed about it in writing while the code followed §2.
Only the first call differs, because from call 1 the target holds the whole
prefix either way. The overstatement was bounded by
`prefix · (cache_write_5m − cache_read)`, about $0.115 per 100k tokens at
shipped Haiku rates, and it always pushed the decision toward holding — so it
cost savings rather than money, which is why it survived.

`min` is load-bearing rather than defensive, and it is reachable. `held[target]`
and `prefix` come from probes that walked back to breakpoints chosen
independently in two different scopes, so the target's entry can legitimately
describe a *longer* prefix than the incumbent's. Unclamped, `build` goes
negative and the formula manufactures a saving out of arithmetic — the expensive
direction. `requests.target_prefix_tokens` (migration 016) records the clamped
figure, not the raw probe, so the clamp is auditable in the one place it matters.

**The horizon is API calls, not user turns**, and getting that wrong once
inverted v0-plan.md's entire conclusion. Counted in user turns the same horizon
reads median 0. Seed `N` from config, refresh it on a timer from capture, and
fall back to the measured median.

Note the cluster's horizon is **median 3** against the corpus's 6. v0-plan.md's
33% figure assumes the longer one, so **the EV replay is re-run against cluster
horizons before that number is quoted anywhere** — fewer switches are
EV-positive over a shorter horizon.

## 3. State — two tables, two keys, one Redis

Redis as its own service on the cluster. Both tables are TTL-native, which is
why Redis rather than Postgres: an entry's expiry *is* its lifetime, so
`ShadowTable::sweep()` disappears and expiry moves to one server clock with no
pod skew to reason about.

### The pin

```
key    pin:{tenant}:{session_id}:{agent_id}
value  {model, task_type}
TTL    the cache TTL
```

`Turn::pins()` (`turn.rs:69-77`) already defines what this holds: *"the decision
taken here becomes the session's model until the next developer ask."* The
structure is new; the concept is not. §9 corrects which turns satisfy it.

**`agent_id` is derived, not a header copy.** It names a lineage, and each
harness states one differently:

| harness | session | agent (the thread) |
|---|---|---|
| Claude Code | `x-claude-code-session-id` | `x-claude-code-agent-id` |
| Codex | `session_id` from `x-codex-turn-metadata` | `thread_id` from the same |
| opencode, pi, anything else | the first of `session-id`, `x-session-affinity`, `x-session-id`, `session_id` | none — the main thread |

opencode sends `x-session-id` and `x-session-affinity`; pi sends
`x-session-affinity` on Anthropic's wire (with `sendSessionAffinityHeaders`) and
`session_id` on OpenAI's. A subagent in either is a session of its own.

**A request that names no session has no pin.** Its key would be one slot per
organization, shared by every client that states no session, and reading it
hands one conversation another's decision: captured, a continuation served on
the model a different client's session had pinned. So such a request neither
reads nor writes a pin.

**And it is routed by its header rules alone, every call of it alike.** With no
pin, a classified user turn would govern one call: the continuations after it
have nothing to inherit and would land on `default_tier`, a model switch on
every turn. A rule on `header` signals gives the whole session one answer,
because the client sends the same headers on every call. So a request naming no
session -- user turn, continuation or subagent -- is matched against the rules
on its headers only, with no classifier call and no pin lookup (`pin_read`
stays null). A matching rule is `rule_matched`; nothing matching is
`default_tier` as `no_session`. A rule that also reads an `llm` signal cannot
match, since there is no classification to read. Two things a pin would have
held now move per call: the option within a tier (a cooldown or the window can
pick another), and a header the client changes, which applies on its next call
rather than its next turn. Harness calls still route by rule on their kind --
pi's compaction calls, the main sessionless traffic, are those -- and an
unreadable body is still `indeterminate`. Set pi's `sendSessionAffinityHeaders`
to get classified routing.

One function, one test per harness — `lineage.rs`. Today's `agent_id`
(`capture.rs:160`, `record.rs:578`) is the raw Claude Code header and is **null
on every Codex row**, so a key built on it would collapse a Codex parent and all
its subagents into one pin — in a session where v0-plan.md records 29 of 32
requests as subagent traffic. Populating it for Codex is an improvement, not a
break, but historical rows will not match and a query spanning the change has to
know that.

**Verified before R1, and the answer changed the design.** The question was
whether Codex's `agent_name` is unique per subagent *instance* or per subagent
*type*. **It is a type.** Every main thread in the corpus sends
`agent_name: "/root"` and the one subagent sends
`/root/audit_codex_support` — a path naming which subagent kind was spawned. Two
concurrent subagents of one kind would derive one `agent_id` and share a pin,
which is the exact failure the key exists to prevent.

`thread_id` in the same header is the instance, and the corpus shows it
directly:

```text
session_id                            thread_id                             agent_name                 source
01a08251-cd15-7373-89ba-c0a50f002f6b  01a08251-cd15-7373-89ba-c0a50f002f6b  /root                      user
01a08251-cd15-7373-89ba-c0a50f002f6b  01a08261-a6cb-75e1-b999-9e14a1986894  /root/audit_codex_support  subagent
```

It equals the session on every main thread and differs on the subagent, which
carries `parent_thread_id` pointing back. So the rule is **the thread id, unless
it is the session itself** — which yields null for the main thread and keeps
"null means the developer's own thread" true on both wires.

**The session is derived too**, which was not in the original design — but not
for the reason first claimed here. A draft of this section said 42 of 141
captured Codex requests send the metadata and no `session-id` header. That was
wrong: all 141 send both, and all 141 agree. The 42 are rows whose `session_id`
*column* is null, because the gateway of the day read only Claude Code's header
— a fact about our code read off a derived column, not a fact about Codex.

The real reason is consistency. The agent half has to come from the metadata, so
taking the session from the same statement keeps one key's two halves from
drifting apart if the harness changes one of them, and the blob is already
parsed. The header stays as a fallback.

**`model` is the gateway model id, not the resolved provider/upstream pair**,
re-resolved through the registry on each request. Same choice `classifier:`
makes (`config.rs:306-309`), and for the same reason: a config edit that
repoints a provider takes effect, instead of leaving pins aimed at a model
nobody serves.

**An open recheck rides on the pin** (docs/classifier-not-enough-data.md §3):
the decision it belongs to (that request's capture id), how many re-runs have
reported, and whether the last one resolved the turn. A pin carrying one is
encoded v5; every other pin is still v4. Which continuation is due is counted
from the body (the open turn's tool-result rounds), not kept in a counter, so a
lagging writer cannot make two continuations read the same count. A re-run's
answer lands only while the pin still holds the decision it was for. If the
developer has asked something new since, that decision's write stands.

That is the one place the pin is written by compare-and-set
(`PinTable::replace`). A re-run's labels reach the writer up to five seconds
after their continuation, so they can meet a sibling's refresh or the next
decision landing from another gateway, which the single-threaded lineage below
does not rule out. A refresh and a landing write only over the value they read;
a decision is still last-write-wins.

**`tier` is not stored** — it is `model` looked up in the tier list. If a config
edit orphans a pinned model so it belongs to no tier, its rank is undefined and
the comparison has nothing to compare: treat it as a pin miss.

**The TTL is derived, not tuned.** The pin must survive within a turn, or the
model changes mid-tool-loop. Across turns it must survive too, or a seam takes
the no-pin branch and can downgrade against a warm cache — the one thing the
hysteresis exists to prevent. But once the cache is genuinely cold, deciding
afresh *is* correct. So the pin expires exactly when the thing it protects stops
mattering.

**That rule is about the prefix's lifetime, not about one write of it**, and R1
got this wrong before fixing it. A prefix entry is re-dated by every request
that touches the conversation, so a turn that keeps looping keeps its cache warm
indefinitely; a pin written once at the seam and never touched does not. It
expired part-way through a long tool loop while the cache was still hot, and the
next continuation took the no-pin branch straight to `default_tier` — the
downgrade-against-a-warm-cache above, fired *mid-turn* rather than at a seam,
on turns running past five minutes, which is routine.

So the pin is refreshed wherever the prefix is: on every request that
**inherits** it. Deliberately not on one that reads a prefix of its own — an
own-lineage harness call shares the developer's key but is no evidence about the
developer's cache, and letting the security monitor refresh would keep a
decision alive on a conversation that had gone quiet. A pin therefore expires on
a lineage that has genuinely stopped, and only then.

`Turn::inherits()` is where that set is defined, alongside `decides()` and
`pins()`. It used to **overlap `decides()`** for a no-own-lineage harness call:
`decides()` called every harness prompt a routing decision, while the table
above says a `NextPromptSuggestion` inherits. R1 left the disagreement standing
because nothing read either function. **R3 closed it**, and by making `decides()`
the literal complement of `inherits()` rather than a second list — two lists
that must agree are two lists that will eventually not.

### The cache prefix table

Unchanged in shape from `cache.rs`; moved out of process.

```
key    cache:{scope_hex}:{prefix_digest_hex}
value  tokens
TTL    from the anchor — 5m, 1h, or 24h implicit
```

```
CacheScope(u128) = sha256_128( len‖tenant, len‖provider_id, len‖upstream_model )
```

Length-prefixed so tenant `a` + provider `bc` cannot collide with tenant `ab` +
provider `c`. 128 bits against the prefix digest's 64 because, per
`cache.rs:225-227`, *"a prefix collision is content meeting content while a
scope collision would cross the boundary this type exists to hold."*
Provider and upstream model come from `Resolved`, never the client's name.

Deliberately **not** in this key (`cache.rs:208-221`): session, gateway key or
user, harness or client version.

### They are almost disjoint, and that is the point

| | cache | pin |
|---|---|---|
| key | tenant, provider, upstream model, **content digest** | tenant, **session, agent** |
| value | `tokens` | `{model, task_type}` |
| written | every response, at `message_start` | developer turns only |
| read | seams only | **every `tuneloop-auto` request** |

Only `tenant` is common. Session is excluded from one *because* including it
discards most of the saving — it is what makes LiteLLM measure 4.8% and the Go
router 97% — and is the whole key of the other, because the pin answers a
conversation-identity question and the cache answers a content question. Sharing
one Redis is convenience, not coupling.

The consequence worth exploiting: **warmth is a question about a model, not
about a conversation.** Routing away leaves the old model's entry live, so a
switch-back inside its TTL reads warm — something a session timer structurally
cannot represent. Probe the target as well as the incumbent.

That instruction sat here unimplemented while §2's own pseudocode probed only
the incumbent — the two sections contradicted each other in writing, and the
code followed §2. Both now say the same thing; see §2's arithmetic for what the
omission cost and which direction it erred in.

### Why not in-process, and one correction to v0-plan.md

v0-plan.md's replica row says a session landing on a pod that did not serve its
previous turn *"reads cold: a systematic undercount, in the safe direction."*
That is true in shadow and **false once routing is live.** Cold means *switching
is free*: the algorithm applies the target tier and unlocks cross-family
options. A false cold buys a full prefix rebuild the router priced at zero.
That is the expensive direction, and it is the error class the shadow table
exists to have none of. At N pods with no shared state, warmth is right about
1/N of the time.

## 4. Where the work happens — the split that preserves the hot path

`cache::anchors_of` walks the whole parsed body and SHA-256s every segment. On
150KB bodies that is the real cost here, and `cache.rs`'s module header justifies
breaking §5's no-parse rule only because it runs on the ~3.5% of traffic that
carries a decision. Writing a cache entry for *every* request would put a parse
and a full-body hash on 100% of traffic, including pure passthrough — and
destroy the sub-1ms number the launch post publishes.

**The split is on "does anything read this during the request," not on
named-versus-auto.**

| | request path | capture task |
|---|---|---|
| **named** | nothing — verbatim relay intact (since 2026-10-09: a byte scan where the model declares a restriction, and a parse only on a hit) | anchors, cache write, pin write |
| **auto, inherit** | parse, turn detect, pin read, model rewrite | cache write, **pin refresh** |
| **auto, seam** | parse, turn detect, probe, classify, decide | cache write, **pin write** |

Nothing reads a cache entry until the next probe, which is a human turn away;
nothing reads a named pin until the developer switches to `tuneloop-auto`, which
is a human action. Both defer safely.

**The pin *write* stays in the capture task, which is a change from this table
as first drafted, and §8 is the reason.** That section requires the pin to be
written after a successful dispatch rather than before it: a 403 or a 429
arriving from the upstream after we pinned would leave every continuation in
the turn retrying into the same failure for the life of the pin. The capture
task is already exactly that moment — it runs on a completed exchange and
`carries_a_decision` excludes anything that was not a 2xx — so putting the write
there satisfies §8 by construction instead of by a second check. It also keeps
`anchors_of`, which the derived TTL needs and which SHA-256s the whole body, off
the request path on the inherit branch, where §4's whole argument is that
nothing expensive belongs.

What that buys is a race, and it is worth naming rather than discovering: a
continuation that arrives before the capture task has drained its turn's opening
reads a pin miss. It is bounded the same way §4 bounds the deferred `observe`
— within a lineage requests are serial, so the previous response completed
before the next request was sent — and it is harmless while a miss and a
decision produce the same model, which is true until R5. **R5 is where this has
to be revisited**, because there a miss re-decides against a warm cache. The
pin-miss rate is already a query (`pin_hit`), so the cost of the race is
measurable before anything depends on it being small.

**Revisited at R5, and left as it is.** A continuation that loses the race
records `pin_missed` and takes `default_tier`, which is now a visible event
rather than a no-op: on the shipped config it puts one mid-turn call on Opus
that should have been on whatever the lineage decided. Three things make that
the right trade rather than a bug to fix. It fails *upward*, so the cost is
money and never a worse answer. It cannot compound, because the pin it missed
is still there for the next call. And the alternative — writing the pin before
dispatch — is the thing §8 forbids by construction, since a 403 or a 429 would
then leave every continuation in the turn retrying into the same failure for
the pin's whole life. What R5 changes is that the rate is now worth watching:
R3's replay put it at 4.1% of inheriting rows, and that figure now has a price.

**Deferring `observe` does not reintroduce the 13 false warms.** That inversion
came from stamping `received_at` on both sides, not from where the work ran: the
capture task drains in completion order while both clocks were arrival times, so
a short subagent wrote an entry the longer parent then read as live. The fix is
the clock, not the thread. Stamp real time at `message_start` — the tee already
stamps `first_byte_at` (`capture.rs:566-578`) — carry it through the channel, and
compute `expires_at = stamped + anchor.ttl`. Probes stamp real time at arrival.
Both are monotonic real time, so the inversion becomes unrepresentable.

The residual is a probe that beats its own lineage's deferred observe, which
reads cold — now the expensive direction. It is bounded: within a lineage
requests are serial, so the previous turn's response completed before the next
request was sent, giving the capture task a full agent round trip to catch up.
It is removed entirely for `auto` traffic by observing synchronously there, which
has already paid for the parse.

**A lineage is effectively single-threaded** — an agent's next call waits for the
previous answer, and concurrent subagents are separate lineages. That is what
makes last-write-wins correct for decisions. Refreshes and a re-run's labels are
written by compare-and-set since PR 114 (§3, "An open recheck rides on the
pin"), because a re-run's answer arrives seconds after its own request.
It is also the assumption that would quietly break if a harness ever pipelined,
so it is written down rather than relied on silently.

### The parse still lands on every `auto` request

Telling a seam from a continuation needs `turn::read_of`, which needs the parsed
body. So the parse is on 100% of `auto` traffic, not 3.5%. Accept and measure:
**report `dispatch_ms` split by `auto` versus named**, so the "without smart
routing" figure stays a fact about the path it describes. A tail scanner — walking
back from the end of `messages` the way `peek.rs` walks forward — is the
optimization if the measurement demands one, and not before.

## 5. Routing by turn kind

| `Turn` | action | pins? | why |
|---|---|---|---|
| `User` | decide | **yes** | the only decision point |
| `Continuation` | inherit | no | mid-turn; switching breaks the turn and the cache |
| `Harness`, `has_own_lineage()` | route by rules | no | own prefix — one rebuild buys every later call |
| `Harness`, `!has_own_lineage()` | **inherit** | no | rides the developer's prefix |
| `Subagent` | decide | **yes** | own lineage, own pin key — §9 |
| `Continuation`, its turn's labels just resolved by a re-run | **decide** (arbitrated) | **yes** | the turn was short of data; docs/classifier-not-enough-data.md |
| `Indeterminate` | inherit; `default_tier` if no pin | no | we could not tell; a switch is worse than a guess |

**The one continuation that decides** (2026-11-02). A deciding turn whose
rule-read signal came back `not-enough-data` (a pointer ask: "review PR 85")
is classified again on every `every`th continuation, at most `max` times
(`classifier.recheck`, every 2nd and at most 3 unless the organization moves
them). The re-run is off the request path:
the continuation is forwarded on the pin as it stands, its capture waits for the
answer, and the writer lands the labels on the pin in the same write as the
refresh. The next continuation finds them resolved and decides as a
developer's ask does, on those labels against the model the turn is running on,
through `arbitrate`. A climb applies at once, and a drop only where the
expected value says so. It pins like a decision and closes the recheck, so
the rest of the turn inherits. Its row carries `recheck_attempt`. The pin
holds the recheck state; see §3.

The invariant behind the `pins?` column, which §9 derives:

> **A request pins iff its routing decision is stored under its own pin key.**

**R4 makes that column decide something else too: a request classifies iff it
pins.** The `action` column above says an own-lineage harness call routes by
rules, and rules read a `task_type` — but it does not get one, and §11's R4
entry has the argument. The short form is that §3's pin value is
`{model, task_type}`, so a decision stored under nobody's own key has nowhere
to put a label; that these outnumber real asks four to one; and that their tier
is already deterministic from `harness_prompt_kind`, which is a string match
rather than a model call. R5 gives them a rule keyed on that instead.

**The harness split is the expensive one to get wrong**, and both reference
gateways get it wrong. `HarnessPrompt::has_own_lineage()` (`turn.rs:142-170`)
already encodes it:

> *"A suggestion call reads a median 57k tokens off the main thread's prefix, so
> sending it to another model forks a second copy of the conversation and pays to
> build it. Both reference gateways send housekeeping to the cheapest tier
> unconditionally. On this traffic that is right for one class and wrong for the
> other."*

Own lineage: `SecurityMonitor`, `ConversationTitle`, `QuotaProbe`,
`HarnessThread`. Shares the developer's: `NextPromptSuggestion`,
`SlashCommandEcho`, `ActivitySummary`. Routing the second group to a cheap tier
is a cost *increase* of roughly one 57k-token cache write per user turn, which
would surface as "auto is more expensive than Opus" and be very hard to
attribute.

`Indeterminate` inherits rather than defaulting because it means *we could not
tell*, and an unparseable body mid-tool-loop sent to the default is a model
switch mid-turn. It still resolves to `default_tier` for the entire
`openai_chat_completions` wire, where `turn.rs:285` always returns
`Indeterminate` — nothing there ever pins, which is the honest answer for a wire
we cannot read.

`count_tokens` inherits and never decides. `carries_a_decision`
(`shadow.rs:131-135`) already excludes it; that exclusion has to survive the
move.

## 6. The classifier on the request path

`core::classify` is already a pure library with no CLI binding — `extract`,
`invoke_body`, `task_type_of`, `usage_of`. The CLI worker's only non-portable
parts are its own hyper client, a blob fetch it needs because the queue threw the
body away, and its `Store` writes. On the request path the body is in hand.

**It blocks, with a deadline, falling through to the incumbent.** Measured off
the path at p50 908ms / p90 981ms, inside §4's 700–1200ms budget. In front of an
Opus turn at 1,563ms p50 TTFT that is a ~58% increase at the most visible
moment. We take it, measure it in production, and revisit with real data — the
alternative that costs nothing (deciding a turn late) gets `plan → implement`
exactly wrong, since that rule is about a transition.

Three constraints carry over:

- **It must not recurse.** `cli/classify.rs`'s `invoke` calls Bedrock directly
  rather than through this gateway, because a classification arriving as a
  captured request satisfies the queue predicate and schedules another forever.
  A request-path classifier inherits that.
- **`Timings::classified`** (`capture.rs:221`) is the hook, already plumbed
  through `Captured`, the record, the store, migration 004 and the CLI, and
  called by nothing. Its comment says so: *"Written by `model: auto` handling,
  which does not exist yet."* **R4 calls it**, and the thing to know about the
  resulting column is that `classifier_ms` is a *part* of `dispatch_ms` rather
  than a sibling of it: the call happens before dispatch, so its wait is inside
  the window `dispatch_ms` measures. That nesting is what makes one row answer
  "what did routing cost" — and reporting the two as siblings would
  double-count and break the identity below.
- **`Timings::start()` has to move up.** It sits at `app.rs:598` inside `relay`,
  after `proxy` resolves the model at `app.rs:508`. Classification precedes
  resolution, so the clock has to start in `proxy` or `dispatch_ms` will not
  bracket the work it exists to measure. Preserve the asserted identity
  `dispatch_ms + upstream_ttft_ms == ttft_ms` (`capture.rs:741-747`).

**It takes the deadline from config, and the default is the budget's ceiling
rather than a margin over the measured p90.** `classifier.timeout_ms`, seeded at
1200ms. The two are different statements: a deadline set from the observed
distribution drifts with it and quietly absorbs a regression, while one set at
the budget says that a classification slower than the design assumed is not
worth a developer's wait. When it starts firing, the thing to change is the
model or the prompt, and the `classifier_timeout` rate is what says so. The
worker keeps its own far looser bound — a queue row that takes three seconds
costs nobody a pause.

> **Since 2026-10-19 the worker no longer runs continuously.** It was the only
> classifier spend in production, on labels nothing read back, so the `classify`
> Deployment is gone and `router classify` is a one-off over the last day
> (`deploy/k8s/classify-job.yaml`). Named traffic and skipped turns stay
> unlabelled unless someone runs it.

**The queue worker stays.** It classifies *named* traffic, which is where the
task_type distribution comes from — and the brief's step 1 ("for each user
message we extract lightweight signals") feeds the model-mix audit and dataset
creation, which are the product rather than the router. During rollout nearly all
traffic is named; after it, anyone on an explicit model still needs signals. The
gateway writes `classifier_status` for turns it classified so the queue predicate
(`classifier_status is null and turn_kind in ('user','subagent')`) skips them.
Without that, every auto turn is classified and billed twice.

## 7. Configuration

> **Tierless (2026-11-09):** `tiers`, `default_tier` and `rules[].tier` are
> gone. `default` and `rules[].models` replace them, and subscription-first is
> one climb across every list. See [tierless-routing.md § The
> shape](tierless-routing.md#the-shape) and
> [§ Fallbacks](tierless-routing.md#fallbacks).

A top-level `routing:` key, alongside the `classifier:` precedent
(`config.rs:311`).

```yaml
routing:
  model_id: tuneloop-auto
  default_tier: t3
  horizon_calls: 3            # seeded; refreshed from capture

  tiers:                      # ordered, low -> high
    - id: t1
      options: [{model: bedrock-claude-haiku-4-5}]
    - id: t2
      options: [{model: bedrock-claude-sonnet-5}]
    - id: t3
      options: [{model: bedrock-claude-opus-5}]

  rules:                      # most specific match wins
    # R5. A harness call that reads a prefix of its own decides, and never gets
    # a `task_type` (§5, §6), so it matches on what the harness told us instead.
    - match: {harness_prompt: [security_monitor, conversation_title]}
      tier: t1
    # `writing:*` rather than three names: the enum can grow, and forgetting to
    # add one here fails silently. `other` is deliberately absent -- see below.
    - match: {task_type: [coding:explore, "writing:*"]}
      tier: t1
    - match: {task_type: [coding:implement, coding:debug, coding:testing]}
      tier: t2
    - match: {task_type: [coding:plan, coding:review]}
      tier: t3
```

### `use_subscription_models_first`: no dollars for notional savings (2026-10-19)

A caller who brings their own subscription (PR #73's `forwards`: Claude Code to
an `anthropic-subscription`, any other client to an `openai-subscription`)
costs the organization nothing on it, while every metered option costs money.
The price list can't see that; it prices a subscription model at list. So with
`routing.use_subscription_models_first` on, per request and only for such a
caller:

- **Within a tier**, an eligible option on the caller's subscription comes
  ahead of list order.
- **A tier with none climbs** to the nearest tier above whose pick is on the
  caller's subscription (`route_reason = subscription_first`, `predicted_model`
  = what the rules' tier would have served). Going up never lowers quality. It
  applies wherever a tier is entered: rules, the default tier, harness calls.
  A downgrade is therefore never from a subscription model to a metered one
  while the subscription serves: the climbed target is at or below the
  incumbent's tier, and a subscription-to-subscription downgrade is priced at
  API rates as before, which is the right unit for quota.
- **A refused climb goes back to the rules' tier.** The 429 hop `divert`s a
  `subscription_first` route to the tier `predicted_model` is in, not to the
  climbed tier's metered head, which would be a dearer tier paid in money.
- **An exhausted subscription incumbent holds nothing.** Its warm cache is on a
  model that cannot serve, so the target applies as against a cold cache;
  holding would divert the session to the climbed tier's metered head.

Once the subscription is out (the health memo, per caller, until the window's
own reset), nothing climbs and the tiers serve their other options. Escalation
is unchanged.

**Past the plan is not out (2026-10-19).** A subscription can keep serving
past its plan on paid usage: Anthropic's extra usage, or ChatGPT credits. Those
requests succeed, so the health memo never sees them, and they bill at API
rates. `note_plan` reads every successful response to a caller's own
credential (`record::plan_state`):

- **Anthropic**, by Claude Code's own rule: `-unified-status: rejected` with
  `-overage-status: allowed` or `allowed_warning`, or `-overage-in-use: true`.
  Until `-unified-reset`.
- **ChatGPT**, which states no "on credits": a success while an
  `x-codex-*-used-percent` window reads 100. Until that window's `-reset-at`.

Either way, the model is marked past the plan for that caller, in a second
map beside the health memo. `callers_subscription` then reads false, so the
model loses its in-tier preference, the climb and the same-tier return, but
stays fully servable and is priced at API rates, which is how it bills. A
response within the plan clears the mark.

**Absent is off**, so snapshots published before the flag route as they did.
The compiler writes it into every snapshot with a ladder: as set, or, unset, on
exactly when a provider forwards the caller's own subscription. An org-held flat
plan (OpenCode Go) does not count: one shared plan preferred first for every
caller would be drained at once. The control plane stores null for "not
chosen", so the setting follows the providers until someone picks. Under the
flag, compile warns about each tier lacking an option of a subscription type
some other tier has, naming where its callers climb to.

**Eligibility lost its as-sent preference** in the same change. A tier's pick
was "up and serves as sent", then "up and serves after remedies", whatever the
list order. Now any option that serves as sent or after remedies is eligible,
and list order (after the subscription, under the flag) decides. A remedy is a
difference we know how to close, and list order is the operator's preference.
The one lossy remedy, dropping hosted web search, is not special-cased yet.

### `harness_prompt` is a second match dimension, not a second mechanism

R4 settled that an own-lineage harness call decides without a classifier, which
leaves it with no `task_type` and therefore no rule it can match — so on R5's
rules it would land on `default_tier`. On the shipped config that is Opus, for
the one class `turn.rs:188` says belongs on the cheapest tier always, and on
**34% of captured requests**. That is the largest single thing R5 has to get
right, and it is invisible until R5: while `default_tier` is `t3` every
decision is Opus anyway.

The fix is one extra field on `Match`, and deliberately **not** a parallel
`harness:` block. The rules list already means "when the turn looks like this,
use that tier"; a second mechanism would need its own precedence rule and give
an operator a second place to look. §10 already has `predicted_complexity`,
`domain` and `repo` queued to join `Match`, so this is that shape arriving
early rather than a new concept.

**The own-lineage kinds do not want the same answer, which is why this is
config rather than a default in code:**

| kind | what is known | tier |
|---|---|---|
| `security_monitor` | 125KB identical system prompt; one cache build pays for hundreds of calls | cheapest, stated at `turn.rs:188` |
| `conversation_title` | naming a conversation for the session list | cheapest |
| `quota_probe` | one token, exists only to read rate-limit headers | **unsettled** — see below |
| `harness_thread` | Codex's own turn; *"what it is for — compaction, review, something else — is deliberately not recorded"* | **no rule** |
| `conversation_summary` | pi's compaction: the conversation as one user message under pi's summarizer system prompt | **no rule** |
| `away_notification` | Claude Code's away-notification check: a 16k-character system prompt of its own over one message; seen only naming Claude Code's small model, so not routed | **no rule** |
| `guardian_review` | Codex's auto-review: a thread of its own (`history_initialization: new`) reviewing an action waiting on approval, its tool loop included | **no rule** |

`harness_thread` and `conversation_summary` are left to fall through on purpose, and that is not an
omission: §8 makes `default_tier` the *safe* tier for "we could not tell", and
a compaction turn is exactly where guessing cheap is expensive — it writes the
summary the rest of the session runs on. Hardcoding "harness → cheapest" in
code would get it wrong, and would be the same move the design already refuses:
*"both reference gateways send housekeeping to the cheapest tier
unconditionally. On this traffic that is right for one class and wrong for the
other."*

Note how little this costs to be right about: `security_monitor` alone is 434
of the 483 own-lineage rows in the replay corpus, so one rule covers almost all
of it.

Two things R5 has to build alongside the field, **both now built**:

- **The names are validated at load**, like `effort:` and for the same reason.
  `security_moniter` would otherwise parse, match nothing, route nothing and
  look configured — the `NormalizationNotes` failure exactly. This needs
  `HarnessPrompt::ALL` and `HarnessPrompt::parse` mirroring
  `TaskType::ALL`/`parse` (`classify.rs:46-76`); neither existed. Both now do,
  and `task_type` names are validated on the same pass — the argument for one is
  the argument for the other, and `coding:explor` was as writable as
  `security_moniter`.
- **"Most specific match wins" has to be defined**, which this section has
  asserted since R2 without saying what it means. The useful observation is
  that the two dimensions are **disjoint in practice** — a harness turn has no
  `task_type` and a classified turn has no `harness_prompt` — so they cannot
  collide yet. First match in file order is sufficient, and the reason it is
  sufficient should be written down rather than a specificity lattice invented
  for a collision that cannot occur. **Now enforced rather than observed**: the
  disjointness holds only while no rule can match everything, so a `match:`
  naming neither dimension is a load error.

  **Superseded by R6**, which adds the collision this argument said could not
  occur — see *`complexity` is the third dimension* below. Kept as written
  because the reasoning was sound on two dimensions and the thing that changed
  is the premise, not the logic.

**A separate question this turned up, recorded rather than folded in.**
`quota_probe` reads rate-limit headers off its response. If those headers are
per-model rather than account-wide, then *routing the probe changes what it
measures*: the client reads one model's limits and applies them to a session
running on another. `has_own_lineage()` returns true for it on cache grounds —
*"reads nothing at all, so there is no lineage to fork"* — which is right on its
own terms, but `inherits()` derives a **routing** answer from that **cache**
answer, and for this one kind the two come apart. It is checkable rather than
arguable, because `anthropic_limits` is captured per row:

```sql
select model_upstream, anthropic_limits from requests
where harness_prompt_kind = 'quota_probe' and anthropic_limits is not null;
```

If they differ by model, `quota_probe` belongs in `inherits()` and not in this
table at all.

### `complexity` is the third dimension, and it ends the disjointness argument

R6 adds `predicted_complexity` to the classifier's answer and to `Match`,
following the pattern above — a field on the rules list rather than a second
mechanism, which is what §10 always queued it as.

The prompt is ported near-verbatim from `classify-turns.ts` (processor version
11), including the four value descriptions and the *"Unsure between two levels?
Pick the LOWER one"* tiebreak, and including the clause in step 1 that carries
the in-flight task's **type AND complexity** forward. That fidelity is not
tidiness: `task_type` has no ground truth to check against, so agreement with
the offline processor is the only external check either label has, and a prompt
that has drifted quietly gives that up. One forced tool call answers both
fields, both `required`, so the fields are `Some` together or the response is a
`parse` failure — a turn labelled on half the answer would route on a pair the
model never gave. (The per-signal split, classifier-models.md §3, rearranged
this text by signal; its agreement with the deployed prompt was measured by
replay, §4 there.)

**The precedence definition above no longer holds, and this is what replaces
it.** R5 could define "most specific match wins" as first-match-in-file-order
because the two dimensions were disjoint in practice. Complexity is present on
**every** classified turn, alongside `task_type` rather than instead of it, so
`{task_type: [coding:implement]}` and `{complexity: [open-ended]}` are two rules
one turn genuinely satisfies, and file order would answer that by whichever the
operator happened to type first.

So specificity is now **counted**. The label space is finite, so the universe of
turn-shapes is `HarnessPrompt::ALL` plus `TaskType::ALL × Complexity::ALL`, a
rule covers a knowable number of them (`Match::breadth`), and the smaller number
is the narrower rule. Two load-time checks make the minimum meaningful rather
than approximate:

- **Comparability.** Two rules whose coverage overlaps must be strict-subset
  related, or must name the same tier. A pair that merely *intersects* — each
  covering shapes the other does not — is refused by name, because neither is
  more specific and any rule for picking between them would be the router
  inventing a preference the operator did not express. Given comparability, the
  narrowest match is unique and file order never decides anything.
- **Dead rules.** A rule naming `harness_prompt` alongside `task_type` or
  `complexity` covers no turn there is. Every name in it validates, which is
  exactly why it needs a check of its own: it reads as configured and can never
  fire.

**Nothing routes on it on the day it lands.** No shipped configuration gains a
complexity rule; the mechanism ships so that the first rule can be written from
the distribution rather than from a guess:

```sql
select task_type, predicted_complexity, count(*) from requests
where predicted_complexity is not null group by 1, 2 order by 3 desc;
```

**One operational note.** The pin value carries the new field, and the old
encoding could not simply grow one: `task_type` is the greedy tail, taken whole
with no validation, so a pod on the previous build would have read
`11:substantial:coding:plan` *as the task type* and served it on `/v1/route` and
in `x-tuneloop-task-type` for a full `MIN_PIN_TTL_MS` of a rolling deploy. The
value is now tagged `v2:`, which fails the old decoder's expiry parse and gives
a clean miss in both directions — which is what §3 always promised an unreadable
value would do.

- Models are **gateway model ids**, resolved through the registry, so credential,
  region, transport and price list are decided in one place.
- **`effort:` is rejected at load, not accepted and ignored.** §10 explains the
  punt; a field that parses and does nothing is the exact failure v0-plan.md cites
  against the Go router's `NormalizationNotes`.
- **Every tier model is resolved at startup**, failing there rather than on the
  first request. `classifier.model` sets the precedent (`cli/main.rs:891`) — and
  shows the gap to close: it is validated ad hoc rather than in
  `Config::resolve`, so `routing:` should be validated there and `classifier:`
  moved alongside it.

  **Built as `Config::check_models(&Registry)`, not inside `Config::resolve`,
  and the reason is an ordering one.** `resolve` turns `*_env` names into
  credentials and hands back providers; a *model* id cannot be checked until
  those providers are a `Registry`, which is built from what `resolve` returns.
  So it is a second pass, called by both binaries right after the registry
  exists, covering `classifier:` and every tier under `routing:`. Each tier
  model is resolved on **both** wires `proxy` resolves with —
  `anthropic_messages` and `openai_responses`, since `proxy` collapses
  chat-completions callers onto the latter — because reachability is a property
  of the pair: a tier model a Claude Code client can reach and a Codex client
  cannot is a config that works until someone points Codex at it.

`tuneloop-auto` is not a provider model and must not become one. A synthetic
registry entry would make pricing, `Resolved` and the capture columns all treat a
non-model as real. Two hooks instead: `proxy` intercepts the id **before**
`registry.resolve` (`app.rs:508`), and `advertised_models()` (`registry.rs:163`,
which iterates only the exact map) appends it.

It will **not** appear in Claude Code's `/model` picker, which keeps only ids
containing `claude` or `anthropic`. That is accepted: `claude --model
tuneloop-auto` and a settings default both send the string regardless. The
consequence to know is that a developer who opens the picker mid-session cannot
get back to auto from it.

## 8. Failure paths

> **Tierless (2026-11-09):** a fallback stays within the rule's list or the
> default list. A continuation takes its list from the rules, run on the labels
> its pin stores. The `route_reason` strings below are unchanged. See
> [tierless-routing.md § Fallbacks](tierless-routing.md#fallbacks).

Every one has a named fallback and a recorded reason. A routing decision that
fails silently is worse than one that fails loudly, because the symptom is a
bill rather than an error.

| condition | action | `route_reason` |
|---|---|---|
| *(none — it worked)* | serve the lineage's decision | `inherited` |
| *(none — a rule matched)* | serve the tier it named | `rule_matched` |
| classifier exceeds deadline | inherit; `default_tier` if no pin | `classifier_timeout` |
| classifier errors — `NoToolCall`, `OffEnum`, upstream | inherit; `default_tier` if no pin | `classifier_error` |
| classifier skipped (no rule reads an `llm` signal) and no header label | inherit; `default_tier` if no pin | `classifier_skipped` |
| Redis unreachable on pin read | `default_tier` | `pin_unavailable` |
| Redis unreachable on probe | **treat as warm and hold** | `warmth_unavailable` |
| pin absent | `default_tier` | `pin_missed` |
| no session named, and no `header` rule matches | `default_tier`, no classifier, no pin read | `no_session` |
| no rule matches | target `default_tier`, arbitrated like a matched rule | `no_rule` |
| …and a signal a rule reads came back `not-enough-data` | the same | `not_enough_data` |
| target model will not resolve | hold on incumbent | `target_unresolvable` |
| target provider missing credential | hold on incumbent | `target_unavailable` |
| body unparseable | inherit (`Indeterminate`) | `indeterminate` |

**R5 adds the second row, and it is the other one that is not a failure.** The
table as drafted had no name for the ordinary case — a rule fired and its tier
was applied — which reads like an oversight until you notice that until R5 there
was no such case. It cannot borrow `inherited`, which means the opposite, and it
cannot be left blank: on the shipped config `t3` is both `default_tier` and
where `coding:plan` lands, so a rule firing and a rule missing produce the same
`route_model` and only this column separates them.

The top row is added by R3 and is the only other one here that is not a failure.
It earns a place because of how many of the others land on the **same model**:
`default_tier`, `pin_missed`, `pin_unavailable` and `indeterminate` are all the
default tier, so `route_model` cannot tell a router that is working from one
whose Redis is down. This column is the only thing that can.

R3 also leaves `no_rule` deliberately unspent. It reads as the obvious name for
"decided, and nothing chose a tier", which at R3 is every decision — but §8
means it for a turn that was *classified* and matched nothing. Spending it now
would make R5's arrival invisible, because every row would already claim the
rules had been consulted. A decision taken with no classifier records
`default_tier`, which is what actually happened.

**R4 keeps it back for a sharper reason.** Every deciding turn is now
classified, so "decided with no label" is no longer the case being described —
and a labelled decision still records `default_tier`, because the rules have not
been *consulted*. That is exactly the distinction R5 adds, and from R4 it is
visible on the row: a populated `task_type` beside a `route_reason` that does not
mention it.

**A pin that is unreadable and a pin that is absent are both `pin_missed`,**
and one more case joins them: a pinned model belonging to no tier (§3's orphan
rule). All three mean *there is no usable decision here*. What separates them
from `pin_unavailable` is whether the table answered.

Two of the rows below are not obvious.

**An unavailable probe is treated as warm, not cold.** Unknown warmth must
default to *hold*, because cold is the branch that says moving is free. Failing
to the expensive direction on a Redis blip is exactly the mistake this design
spent three measurements finding.

**The pin is written after a successful dispatch, not before it.** The target's
credential is checkable synchronously — `Resolved.missing_credential_env` is on
`Resolved` — but a 403 or a 429 arriving from the upstream after we pinned would
leave every continuation in the turn retrying into the same failure for the life
of the pin.

## 9. Subagents, and the `pins()` correction

A subagent spawn decides and pins, on its own key. That falls out of fixing one
line rather than adding a rule, and the reasoning is worth keeping because the
current code encodes the opposite for a reason that has expired.

### `Turn::Subagent` only exists on one wire

`read_anthropic` (`turn.rs:290-298`) returns `Continuation`, `Harness(_)` or
`User` and **never `Subagent`**. The only producer is `turn.rs:528`, reading
`thread_source: "subagent"` out of `x-codex-turn-metadata`.

| | Claude Code subagent | Codex subagent |
|---|---|---|
| spawn call | `Turn::User` → **pins today** | `Turn::Subagent` → does not pin |
| tool-loop calls | `Continuation` | `Continuation` — `turn.rs:502` returns before the metadata is read |

**R3 corrected the second column, and the fix was not where this section
assumed.** `read_responses` did return early — but on a spawn it returned
early *every* time, because `starts_a_turn` asked only whether the last `input`
item carries `role: "user"` and a spawn ends with an `agent_message`, which
carries no `role` at all. So the Codex spawn never reached the `thread_source`
check, and `Turn::Subagent` was unreachable from traffic rather than merely
rare. §11's R3 entry has the replay figures; the shape to know is that the same
`agent_message` carries the subagent's **answer back to its parent**, where it
is mid-turn and must stay a continuation.

The answer has a second shape: when the parent waits on its subagent, the
result comes back as a `role: "user"` item opening `<subagent_notification>`,
under the parent's unchanged `turn_id`. `starts_a_turn` reads that item as a
continuation too, so the parent's turn is not classified afresh halfway through.

So the same situation already gets opposite answers by harness, and not by
design: a Claude Code subagent's opening message is a user-role message with no
`tool_result` block, and nothing distinguishes it. `Subagent` is not a class of
traffic — it is the class of traffic that *tells us*.

### The guard's reason has expired

> *"a subagent runs on a lineage of its own and must not drag the main thread
> with it."* — `turn.rs:72-74`

That guards against overwriting **the parent's pin**, which was the only failure
available when the pin was implicitly session-scoped and nothing had a key of its
own. Under `(tenant, session_id, agent_id)` a subagent writes its own entry and
cannot reach the parent's. The guard is redundant, and now harmful: `decides()`
is `true` for `Subagent` (`turn.rs:66`), so the pair currently says *take a
routing decision, apply it to this one API call, then discard it* — and every
continuation of that subagent finds no pin and falls to `default_tier`. That is
coherent for a harness prompt, which genuinely is one call. It is not coherent
for a lineage several calls long.

### The invariant

`pins()` is a subset of `decides()` — nothing pins without deciding — so the only
question is which members are excluded, and there is exactly one legitimate
exclusion. **Harness prompts** route by rules but share the developer's
`(session_id, agent_id)`: a `NextPromptSuggestion` provably rides the main
thread's prefix (`has_own_lineage() == false`, 10/10 sharing the anchor), and
sharing a conversation's prefix means sharing its session. If one pinned, it
would overwrite the developer's decision with the cheapest tier for the rest of
the turn.

> **A request pins iff its routing decision is stored under its own pin key.**

which is `User | Subagent`:

```rust
pub fn pins(self) -> bool { matches!(self, Turn::User | Turn::Subagent) }
```

The doc comment is rewritten to state that reason rather than the obsolete one.
It is load-bearing and would otherwise mean the opposite of what it says.

### Why classifying a spawn is the cheapest decision in the design

A subagent has its own system prompt, so its own cache lineage, so `probe`
returns `Cold` and the algorithm takes `apply(target)` with **no EV arithmetic
at all**. There is nothing to rebuild, so the switch is free. A spawn is the one
moment where a routing decision costs nothing but the classifier call.

And it is where the money is. v0-plan.md puts subagents at 47% of captured bytes,
387 of 942 requests, and one Codex session where 91% of spend was a subagent's.
Inheriting the parent's tier means a developer who asks for a plan (→ t3) runs
every subsequent exploration subagent at t3 — which is exactly the "82% of tokens
were going to Opus models" that opens the brief.

The alternative was real rather than strawman: strip `agent_id` to reach
`(tenant, session_id, NULL)`, copy the parent's pin, skip the classifier. It is
cheaper per spawn and forfeits the largest single saving available.

### What is left, and it is calibration rather than design

The classifier prompt was written for developer asks and benchmarked on them; a
subagent's prompt is written by the parent model. v0-plan.md notes ~30% of
classified asks are already agent-to-agent machinery, and the resynced prompt
sends "machinery with no work in flight" to `other`. If spawns come back
overwhelmingly `other`, classification still happens — it just yields a constant,
and the fix is a prompt case or an `other` rule. That lands in R5, where the
distribution is read.

Both wires already classify these turns (the queue predicate is
`turn_kind in ('user','subagent')`), so the data exists:

```sql
select turn_kind, task_type, count(*)
from requests
where turn_kind in ('user','subagent') and task_type is not null
group by 1, 2 order by 1, 3 desc;
```

Note that `turn_kind = 'subagent'` returns **Codex only**, for the reason above.
Claude Code subagent volume lives in rows that read `user` and `continuation`,
and is found through `agent_id`:

```sql
select turn_kind,
       count(*) filter (where agent_id is not null) as claude_subagent,
       count(*) filter (where agent_id is null)     as main_or_codex
from requests
where received_at > now() - interval '7 days'
group by 1;
```

## 10. Punted, with reasons

| | why, and what it costs |
|---|---|
| **Effort as part of a tier** | The brief's t3/t4 are one model at `high` and `max`, so punting collapses them. Effort passes through as the client sent it, consistent with §2's "client's parameters are used as given". Its own design pass after routing lands: effort is part of the cache key, so applying it at a seam and not on continuations misses cache on every one — silent, and 5-10x. It is also not a splice — `reasoning.effort` and `thinking.budget_tokens` are usually *absent* rather than present, so inserting one means a real parse and reserialize on every `auto` request, and on Anthropic it interacts with `max_tokens`. |
| **Reasoning-state affinity / safe switch points** | At a user seam the previous assistant turn's thinking blocks are in history carrying signatures only the issuer verifies. v0-plan.md §10 calls for "a notion of a safe switch point" and none exists. Whether Opus→Sonnet within one provider preserves validity — and whether `claude-opus-5` and `bedrock-claude-opus-5` are one family or two — is checkable against captures, because we hold both sides. Do that before the algorithm's `family` concept gets a definition by default. |
| **An L1 cache in front of Redis** | Makes the common case free and turns a Redis outage into today's per-pod behaviour instead of every in-flight conversation switching models mid-turn. Revisit once Redis latency through the gateway is measured rather than assumed. |
| **A permanent holdout arm** | The counterfactual inverts at go-live: shadow knows what it would have done, live knows only what it did. A holdout fraction is the only way the savings figure stays measured rather than modelled. Deferred, which means the number after go-live is an estimate and should be described as one. |
| ~~**`predicted_complexity`**~~ | **Landed in R6.** The classifier emits it alongside `task_type` from one tool call, `Match` reads on it, and precedence became true narrowest-wins to accommodate a dimension that co-occurs with `task_type`. The re-benchmark was skipped deliberately: the prompt is ported from `classify-turns.ts` rather than written, so agreement with the offline processor is the check. No shipped rule reads it yet. |
| **`domain`** | The brief's rules match on it; the classifier does not emit it. A schema change and a prompt change, not a code change — `complexity` is the shape that arrival takes. |
| **`repo`** | Deterministic from headers — Codex's `x-codex-turn-metadata.workspaces`, otherwise `x-tuneloop-repo`. Absent for Claude Code unless set via `ANTHROPIC_CUSTOM_HEADERS`. Rules may match it where present. |
| **Session affinity at the ingress** | A locality optimization once Redis holds the state, not a correctness mechanism. Composes later; would make correctness depend on a load-balancer annotation, where the failure is silent. |

## 11. Milestones

Each has an exit criterion that can fail. The order is chosen so that every step
is verifiable against something already measured, rather than against itself.

### R0 — Redis, and the cache table moves out of process

Redis as a cluster service. `ShadowTable` behind a trait with the in-memory
implementation kept; cache entries written from the capture task with a
`message_start` timestamp carried through the channel. Still pure shadow —
nothing routes.

*Exit*: `scripts/shadow-report.py` reproduces the in-memory run's accuracy, **and
the 13 false warms go to zero.** That number is the whole reason this step
exists, it is already measured, and it is the one thing that proves the clock
fix rather than asserting it.

### R1 — the pin table, written and read, acting on nothing ✅

Written from the capture task on turns where `pins()` holds; read and recorded
but never applied. Carries the two §3/§9 corrections, because the key depends on
both: **`agent_id` derived per harness**, and **`pins()` extended to
`Subagent`** with its doc comment rewritten to the real invariant.

*Exit*: replayed over captured sessions, the pin at turn N names the model that
actually served turn N+1's continuations. Named traffic has a ground truth — what
really served — so this validates `(tenant, session_id, agent_id)` as a lineage
key *before* anything depends on it. A disagreement here is a key problem, and
much cheaper to find now.

**Partly met, and the gaps are named below rather than rounded off.**
`scripts/routing-replay.py` over 1,294 captured requests: 255 scored, **95.7%
agreement**; 11 disagreements, of which 9 are rows sharing no cache prefix with
the row that pinned and 2 cannot be attributed because the pinning row anchored
nothing. Inspected by hand, the 9 are one session that genuinely ran three
models, where a haiku call read as `user` pinned the developer's key and later
opus continuations disagreed. That is consistent with an undetected harness
prompt rather than with a key collision — **and telling those apart is R3's
job, not R1's.** No disagreement anywhere is two lineages on one key.

**Two coverage gaps that the number does not show, and which matter more than
it does:**

- **`Turn::Subagent` never occurs in the corpus.** `read_responses`
  (`turn.rs:502`) returns `Continuation` before `thread_source` is read unless
  the last `input` item has `role: "user"`, and the corpus's only Codex subagent
  spawn ends with an `agent_message` item that has no `role`. So the §9 `pins()`
  correction — the centrepiece of this milestone — is exercised **only by
  constructed tests**, never by traffic, and that one real subagent lineage
  records a pin miss on all 30 of its calls. Fixing the detection is R3's
  branch-table work; until then the correction is argued, not measured.
  **Fixed in R3, and the 30 misses went to zero** — see that milestone for the
  before/after replay.
- **Agreement is computed over rows that *found* a pin.** 42 of 297 inheriting
  rows (14%) found nothing and are outside the denominator, so a key that is too
  *fine* — one that splits a lineage in two — shows up as `pin missed` rather
  than as lower agreement. The two have to be read together, and the report now
  prints both.

Three things the replay had to be corrected on before the number meant anything,
each of which made it *worse* and truer:

- **Only rows that inherit are scored.** §5's branch table says an own-lineage
  harness call routes by rules rather than inheriting, so scoring the security
  monitor against the developer's pin measures the harness's model choices. That
  is 36% of this corpus, and including it read 59.6%.
- **Rows with no captured headers are skipped**, not scored. `request_headers`
  was not captured whole until partway through the corpus, and a row without
  them derives an *empty* lineage — so all 841 of them key alike and would be
  scored against each other as one long conversation. Including them read 98.2%.
- **Disagreements are attributed by cache prefix, not by model.** The first
  version asked whether the lineage had ever been served more than one model —
  which is derived from the same two facts as the disagreement itself, so it was
  always true and "unexplained disagreements" was **identically zero for any
  corpus**. It reported 0 because it could report nothing else. The check now
  asks whether the row shares a prefix with the row that pinned, which digests
  content and is independent of the model.

A fourth correction is still outstanding and is recorded rather than hidden: the
**concurrent-subagent check remains close to tautological.** It compares the raw
header against the pin key, but the derived `agent_id` *is* that raw value on
both wires, so two rows sharing a key necessarily share a thread. It is a useful
regression guard — it would fire if the derivation went back to `agent_name` —
but "0 collapsed over 5 threads" is arithmetic, not evidence about the current
derivation.

Two cases must be in the replay explicitly, because both are invisible in the
aggregate and both were wrong in the first draft of this design:

- **A Codex session with concurrent subagents.** On today's null `agent_id` they
  collapse into one pin and stomp each other. This is also where `agent_name`
  being a type rather than an instance would show up — and it *is* a type; see
  §3. Replay: 66 rows named a thread, 5 distinct threads, 5 pin keys, **0
  collapsed.** The corpus holds only one Codex subagent thread, so the genuinely
  concurrent two-spawns-of-one-kind case is carried by a constructed test
  (`shadow.rs`, `concurrent_subagents_of_one_kind_keep_separate_decisions`)
  rather than by traffic.
- **A Claude Code session with a `NextPromptSuggestion`.** It shares the
  developer's key, so a `pins()` that let it through would overwrite the
  developer's pin once per turn. Replay: **19 such calls found a live decision on
  the developer's own key** and would have overwritten it.

### R2 — `tuneloop-auto` resolves and forwards, with no intelligence ✅

Config, `advertised_models()`, interception before `registry.resolve`,
`Timings::start()` moved into `proxy`, model rewrite. Every request routes to
`default_tier`.

*Exit*: a full Claude Code session on `tuneloop-auto` with every request served;
`dispatch_ms` on **named** traffic unchanged at under 1ms; `dispatch_ms` on auto
measured and reported separately. This is where the cost of the parse becomes a
number instead of an argument.

**Met, with one claim in that exit criterion withdrawn.** `scripts/latency-check.py`
now sends the same turn twice — once naming a model, once naming
`tuneloop-auto` — against an upstream that stalls 400ms on purpose, and asserts
what reached it. Nineteen checks: the tier's model arrives upstream and the
routed id does not, `route_tier`/`route_model`/`route_reason` land on the row,
`model_requested` still says `tuneloop-auto`, and a named request records no
decision at all. Both `dispatch_ms` figures read 0ms and the stall lands wholly
in `upstream_ttft_ms`.

**The parse is not in this number, and R2 was never going to put it there.**
§4 says the parse lands on every `auto` request because telling a seam from a
continuation needs `turn::read_of`. Nothing in R2 tells them apart — every
request goes to `default_tier` — so no `auto` request parses a body, and the
0ms measured here is a *floor*, not the cost §4 argues about. The harness that
will report it exists and is wired; the number it reports changes at **R3**,
which is the milestone that adds the parse and therefore the one whose exit
criterion this sentence belongs to.

Four things the milestone turned up that the design did not say:

- **`count_tokens` needed the same interception, and §5 does not mention it.**
  The branch table says `count_tokens` inherits, which is a statement about R3
  and later. In R2 there is nothing to inherit, and `count_tokens` resolves the
  model itself (`app.rs`, before the Bedrock/passthrough split) — so without an
  interception of its own, every `count_tokens` call in an `auto` session 404s.
  Claude Code calls it constantly and degrades quietly when it stops answering,
  so this would have read as "auto sessions behave oddly" rather than as an
  error.
- **The pin had to stop naming `model_requested`.** §3 says the pin stores the
  gateway model id; R1 implemented that as `model_requested`, which *was* one
  until a client could send `tuneloop-auto`. A pin holding the routed id
  re-resolves to nothing on the next continuation, reads as a miss, and sends a
  turn already in flight to the default tier — the mid-turn re-decision the pin
  exists to prevent, arriving through the feature that introduced the pin. It
  now stores `InFlight::gateway_model()`: the routed model where there was one.
- **The same correction applies to a query, not just to the code.**
  `scripts/shadow-report.py` scored the pin as `pin_model = model_requested`.
  On routed rows that compares a real model against `tuneloop-auto` and reports
  `differs` for a pin working exactly as designed. It is now
  `coalesce(route_model, model_requested)` — what served, whoever chose it.
- **A translated response was going to name a model nobody serves.** A
  passthrough relay echoes the provider's own bytes, so the client sees the real
  model; a translated one has no bytes to echo and the gateway writes the name
  itself, which was `model_requested`. Same class of bug as the pin, one layer
  out.

The clock now starts in the **handler** rather than in `proxy`, which is one
step earlier than §6 asks for and for the same reason: `InFlight::begin` parses
`x-codex-turn-metadata` to derive the lineage (`capture.rs`), and that work is
the gateway's own. `capture.rs` asked for it to be measured rather than assumed
when R2 reported `dispatch_ms` by kind. Measured: below the millisecond the
column records, on both paths, which at this resolution is the answer.

**And moving that clock broke the identity §6 asks to preserve**, intermittently,
which is how it was found — two of the nineteen checks failing on roughly one
run in six. `dispatch_ms`, `upstream_ttft_ms` and `ttft_ms` were three
independent `as_millis()` truncations, so 0.9ms of dispatch and 401.5ms to the
first byte read as `0 + 400` against a `ttft_ms` of 401. It was latent while
the clock started immediately before the upstream call and dispatch was a
rounding error's worth of time; starting it at arrival gives the truncation
something to lose. `upstream_ttft_ms` is now the subtraction rather than a third
measurement, so the identity holds by construction — accurate to within a
millisecond of the measured interval instead of being it, which on a figure
whose entire purpose is that subtraction is the right way round.

**`default_tier` is `t3` in the shipped config, so R2 routes every `auto`
request to Opus.** That is not an oversight and it is not a saving: §8 makes the
default tier the landing place for every "we could not tell", and escalation is
never cost-gated. A dogfood session on `tuneloop-auto` today costs what an Opus
session costs. The savings arrive with the rules and the EV arithmetic at R5,
measured against this as the baseline.

The tiers name **Anthropic-API ids rather than the `bedrock-` aliases**, which
is a dogfooding choice with one consequence worth stating: that provider sets
`allow_client_credential`, so a developer on a claude.ai subscription who
switches to `tuneloop-auto` keeps paying the way they already were. The
`bedrock-*` aliases accept no client credential, so the same tier list pointed
there would move that spend onto the org's AWS account, leaving
`credential_mode: provider` as the only trace. Neither is wrong; only one of
them is what you get by not thinking about it.

### R3 — turn kinds route differently, still no classifier ✅

The §5 branch table: continuations and no-own-lineage harness calls inherit;
own-lineage harness calls route by rules; `count_tokens` inherits.

*Exit*: in a real session, a `NextPromptSuggestion` call reads the main thread's
prefix rather than writing a fresh one — visible directly in
`cache_read_tokens` against `cache_creation_tokens` on that row. The failure this
guards against is a silent cost increase, so the test has to be a usage
assertion, not a code path.

**Met in mechanism, and the exit criterion as written cannot fail — which is
the first thing R3 turned up.** With one tier reachable the branch table is
invisible: `default_tier` is `t3`, every decision is Opus, every pin names
Opus, so inheriting and deciding land on the same model and a suggestion call
reads the main thread's prefix either way. The criterion describes R5's
observable, written down at R3.

So `scripts/routing-check.py` creates the difference the way a developer would
— the session opens on an explicitly named model, which pins it, then switches
to `tuneloop-auto` — after which inherit serves `claude-sonnet-5` and decide
serves `claude-opus-5`, and a mock upstream records which arrived. Fourteen
checks: a continuation and a suggestion call ride the developer's model, a
developer ask and a security monitor take the default tier, `count_tokens`
inherits, and `route_reason` names which of §8's rows each one was. Forcing
every request to decide fails four of them; forcing every request to inherit
fails two. The usage assertion the criterion asks for stays a **cluster**
observation, because the mock's token counts are fabricated — what the script
can assert honestly is `cache_warmth`, which is our own prefix table's answer
and whose scope is `(tenant, provider, upstream model)`, so a suggestion routed
anywhere else could not find the entry at all.

**R1's unmeasured correction is now measured, and the number moved exactly as
predicted.** R1 recorded that `Turn::Subagent` never occurs in the corpus, so
the §9 `pins()` correction was argued rather than observed, and that the one
real Codex subagent lineage recorded a pin miss on all 30 of its calls.
`starts_a_turn` asked only whether the last `input` item carries `role: "user"`;
a spawn ends with an `agent_message`, which has no `role`, so it read as a
continuation and returned before `thread_source` was consulted. Replayed over
the same captured traffic, before and after (`scripts/routing-replay.py
--spool`):

| | before | after |
|---|---|---|
| `continuation` | 659 | 658 |
| `subagent` | — | **1** |
| decisions written | 66 | 67 |
| scored | 253 | 282 |
| agreement | 95.7% | **96.1%** |
| disagreed | 11 | 11 |
| pin missed | 42 — 14.2% | **12 — 4.1%** |

One row moves from `continuation` to `subagent`, one more decision is written,
and 30 pin misses disappear: the spawn, and the 29 continuations that can now
find what it decided. The 11 disagreements are unchanged, which is the part
worth stating — the gain is entirely in the coverage gap R1 named and not in
the agreement figure, where a change would have meant the key itself had moved.

**The same `agent_message` carries the answer back, and admitting it blindly
would have re-decided a live turn.** Not in the design document, and found by
reading the corpus rather than by reasoning: a finished subagent hands its
parent a `FINAL_ANSWER` in an item shaped exactly like the `NEW_TASK` that
spawned it. But it arrives **mid-turn on the parent's own lineage** — the
parent spawned, waited on a tool call, and is reading the reply — so calling it
a turn start would re-decide the developer's model in the middle of their ask
and against a warm cache, which is the failure the pin exists to prevent. Both
of the corpus's only two `agent_message`-terminated bodies are these, one in
each direction. The harness separates them (`thread_source` is `subagent` on
the spawn and `user` on the reply) and we let it, which keeps this module's
division of labour intact: structure says something is opening, the metadata
says whose it is.

Three more things the milestone turned up that the design did not say:

- **`pin_hit` was about to start lying, and in the flattering direction.** §12
  has it recorded by the shadow, which reads the pin from the capture task —
  after the fact, asking about arrival. That is a fair counterfactual for named
  traffic and wrong for routed traffic, where the request path has already read
  the pin and *served* on it: the writer drains later, so its read can see a
  write the request path missed, and the column would report a decision as
  found that nothing acted on. Precisely the number used to judge the router,
  biased upward. The request path now records what it found, and the shadow
  reports that wherever the request path asked.
- **`count_tokens` cannot be routed by going back through `proxy`.** R2 found
  it needed its own interception; R3 finds it needs its own *decision*. Its
  body carries the whole conversation and reads as a fresh developer ask, and
  falling through `proxy` would also have read the pin a second time on the
  endpoint Claude Code calls most. It resolves and calls `relay` directly.
- **An inherited model is the one model id startup cannot vouch for.** Every
  tier model is proved against the registry before the process listens
  (`check_models`). A pin holds whatever a client once asked for, and a config
  edit can retire it underneath a conversation already running on it. That
  falls back to the default tier and records `target_unresolvable` rather than
  404ing a developer mid-turn. §3's orphan rule gets the same treatment one
  level up: a pinned model belonging to no tier is a pin miss, because a model
  with no place in the ladder has no rank, and rank is what R5's
  escalate-or-hold comparison is made of.

**§4's accepted cost is now a number, and it is not zero.** R2 reported 0ms on
both paths and said plainly that the parse was not in that figure, because
nothing in R2 told turn kinds apart. It is now. On a ~143KB body built from
~1,200 small blocks — structure, not one long string, which is the cheapest
150KB `serde_json` will ever see — the named path stays at **0ms** and the
routed path reads **2–5ms**. The verbatim figure the launch post publishes is
untouched, which is exactly what putting the split on "does anything read this
during the request" was for. Two caveats before that 2–5ms is quoted as the
cost of routing: `dispatch_ms` truncates to whole milliseconds, so the named
0ms is a bound rather than a measurement; and the pin read in that harness is
in-process, where on the cluster it is a Redis round trip. §4's tail scanner
now has a measurement behind it rather than a hypothesis, and still does not
pay for itself against a 1,563ms p50 TTFT.

**Nothing observable changes on the shipped config**, for the same reason the
exit criterion cannot fail on it: every decision and every pin is `t3`. R3 is
safe to deploy and saves nothing, which is the same shape as R2. The one
behaviour a developer could notice is an improvement — a session switched from
a named model to `tuneloop-auto` mid-turn now finishes that turn on the model
it started on, rather than jumping to the default tier.

### R4 — the classifier on the request path ✅

`core::classify` called in-process with a deadline and fall-through;
`Timings::classified` wired; `classifier_status` written so the queue worker
skips what the gateway did.

*Exit*: `classifier_ms` populated on auto turns; p50/p90 through the gateway
measured against the 908/981ms off-path figures; `scripts/latency-check.py`
extended to cover it; the timeout fall-through exercised by forcing one.
Mutation-test it the way the latency check already is — a timing or fall-through
bug does not crash, so only a test that can tell the two apart stands between us
and a flattering number.

**Met in mechanism, with the p50/p90 half deferred to the cluster for the same
reason R3's usage assertion was.** `scripts/latency-check.py` now runs two slow
upstreams — the provider stalling 400ms before its first byte, and a Bedrock
classifier mock stalling a known amount before its tool call — and asserts where
each landed. Forty-one checks: `classifier_ms` carries the classifier's stall,
`dispatch_ms` *contains* it rather than sitting beside it, the upstream's share
is untouched, the identity `dispatch + upstream == ttft` still holds with a
blocking call in the way, `task_type` and `classifier_status` land on the row,
and the classifier's own spend is priced rather than silently zero. The mock's
stall is fabricated, so **the real p50/p90 against 908/981ms is a cluster
observation** and is not claimed here; what the script can prove is that the
wait is measured where it happens and charged to the right column.

**The timeout fall-through is forced, not waited for.** One gateway process
exercises both cases against its real configured deadline, because the mock
reads the rendered prompt and stalls past the deadline only for an ask carrying
a marker. So the fast turn classifies and decides, and the slow one holds
`claude-haiku-4-5` — the model its lineage was already on, which the check
arranges to differ from the default tier, since with one reachable model a
fall-through that decided blind would pass every assertion.

**Mutation-tested, and the first version of one check could not fail.** Four
mutations, each caught by exactly one name: a fall-through that takes the
default tier instead of holding, a dropped `timings.classified` call, a
classifier wired to `decides()` rather than `pins()`, and the same wiring
dropped entirely. The fourth is the one worth recording. The script's original
"a continuation paid for no classification" assertion was guaranteed by
`route_auto` returning early on `inherits()`, *before* the branch that guard is
on — so it passed under a mutation that removed the guard, and tested nothing
about it. The fix was a security-monitor step: an own-lineage harness call is
the only class that reaches the decision branch and still must not classify.
This is v0-plan.md §1a's lesson arriving again — check that a matcher can ever see
what it claims to test.

Four things the milestone turned up that the design did not say:

- **§5 and §6 disagreed about which deciding turns classify, and R4 had to
  settle it.** The branch table says an own-lineage harness call "routes by
  rules", and the rules match on `task_type` — so on that reading a security
  monitor needs a classification. §6's queue predicate is `turn_kind in
  ('user','subagent')`, which says it does not. The rule R4 implements is **a
  request classifies iff it pins**, and the two coincide for a reason rather
  than by coincidence: §3's pin value is `{model, task_type}`, so a decision
  stored under nobody's own key has nowhere to put a label and nothing later
  that would read one. `turn.rs:163-168` had already written down the cost of
  the other answer — *"routing them as developer asks would send a classifier
  call after each one and let a title-generation prompt decide what the next
  hour of work runs on"* — and these outnumber real asks four to one on
  captured traffic. Their tier is deterministic from `harness_prompt_kind`, a
  string match rather than a Haiku call, so R5 gives them a rule of their own.
- **The deciding path needed a pin read after all, and only on failure.** R3
  established that a seam reads no pin, because it had nothing to hold against
  until R5 and a Redis round trip on the request a developer is watching is the
  one place not to spend one. §8's fall-through *is* an inherit, so it needs the
  pin — which is why the read is now lazy: it happens after a deadline has
  already been spent, where a round trip is not what anyone will notice. A
  classification that succeeds still reads nothing.
- **`no_rule` stays unspent, and now for a sharper reason.** R3 kept it back
  because no turn had been classified; R4 classifies every deciding turn and
  still records `default_tier`, because the rules have not been *consulted*.
  That distinction is the whole of what R5 adds, and it is now visible as a
  `task_type` populated beside a `route_reason` that does not mention it.
- **The evidence table is not written from the request path, and that is a
  named gap rather than an oversight.** The worker appends every prompt and
  response to `classifications` because `task_type` has no ground truth. The
  prompt is a pure function of the request body and headers — `classify::extract`
  takes nothing else, and both are captured — so it is reconstructible; the
  response JSON is not, and that is what is lost. Writing ~12KB of prompt into
  every routed turn's spool record to keep a debugging aid would be the wrong
  trade. **R5 is where this has to be revisited**, since its exit criterion asks
  for a hand-labelled sample and agreement with `classify-turns.ts`, and both
  need the label and the body rather than the response.

**On the shipped config R4 costs money and latency and saves nothing**, which is
the same shape as R2 and R3 but is worth stating more plainly because this is
the first milestone where the cost is real. `default_tier` is `t3`, so every
decision is still Opus; what changed is that each deciding turn now pays for a
Haiku call and waits for it. At the measured 908ms p50 in front of a 1,563ms p50
TTFT that is a ~58% increase at the most visible moment in a session, for no
saving until the rules land. The number to watch before R5 is the
`classifier_timeout` rate, which is what says whether the 1200ms deadline is set
anywhere near right:

```sql
select route_reason, classifier_status, count(*), percentile_cont(0.5)
         within group (order by classifier_ms) as p50,
       percentile_cont(0.9) within group (order by classifier_ms) as p90
from requests
where classifier_ms is not null and classifier_model is not null
group by 1, 2 order by 3 desc;
```

### R5 — tiers, rules and EV ✅ (mechanism; the savings figure is outstanding)

> **Tierless (2026-11-09):** R5's tiers became model lists ranked by price. See
> [tierless-routing.md](tierless-routing.md).

The full decision runs and is **served**: the rules choose the tier, escalation
is applied unconditionally, and the expected-value arithmetic governs the
downgrade. `predicted_model` records what the rules named, beside what served.

**The milestone list said "computed in shadow, clients are still served the pin
or the default", and that was withdrawn rather than met.** It contradicted both
of the exit criteria R4 handed down — *"a `security_monitor` call reaches the
upstream on t1"*, and *"a row carrying a `task_type` and a `route_reason` of
`default_tier` is the signal that the rules are not yet live; when that
combination disappears, they are"*. `route_tier`, `route_model` and
`route_reason` are §12's only non-shadow columns: they say what the client was
served on. Neither criterion means anything unless the rules decide that. R6
keeps its name — what it turns off is per-rule, which is a different switch from
the one this paragraph was describing.

*Exit*: the EV replay re-run on **cluster** horizons, and the savings figure
computed from real counterfactuals rather than the corpus's 33%. Also the thing
v0-plan.md flags as missing and still is: nothing in a response says "this was a
debug turn", so `task_type` has no ground truth. A hand-labelled sample taken
*before* any prompt tuning, or agreement with `classify-turns.ts` on shared
sessions, is what turns a well-formed distribution into a validated one — and
that distinction should survive into whatever the launch post says.

**The savings figure is not computed here, and that is a gap rather than a
deferral to the cluster.** The two are worth telling apart, because R3 and R4
both deferred a *measurement* of something already working. This is a piece of
the exit criterion that has not been built: the EV replay needs a corpus that is
both labelled and lineage-keyed, and the local spool is neither — 564 rows, zero
with a `task_type`, because every label in the corpus was written by the offline
worker into Postgres and the spool predates the request path classifying
anything. `scripts/routing-replay.py` reads Postgres for exactly this reason.
What *is* established is the arithmetic (unit-tested against the formula worked
by hand, and against the monotonicity the hysteresis argument rests on) and the
end-to-end behaviour (asserted both ways in `scripts/routing-check.py`). What is
not established is what either is worth on real traffic. **Nothing should quote
a savings number until that replay runs**, and v0-plan.md's 33% in particular
remains a corpus-horizon figure that §2 already required re-running.

**Met in mechanism, and the exit criterion R4 wrote can fail.** R3's could not,
and R4's note said this would be the second time — so `scripts/routing-check.py`
now configures three tiers and reaches all three by three different routes: a
`harness_prompt` rule with no classifier involved (t1), a `task_type` rule
escalating past the incumbent (t3), and no rule at all (`default_tier`, t3).
Forty-three checks, against a mock upstream that records which model actually
arrived.

The arithmetic is checked on **one pair of asks that differ only in what the
classifier called them**, which is what makes the EV branch observable rather
than asserted. Both are downgrades against the same warm 41,928-token prefix,
and they come out opposite ways because the incumbent differs:

| | stay | switch | |
|---|---|---|---|
| sonnet → haiku | $0.0535 | $0.0661 | holds, and records `predicted_model: claude-haiku-4-5` beside the sonnet it served |
| opus → haiku | $0.0891 | $0.0661 | switches |
| sonnet → haiku, haiku warm | $0.0535 | $0.0178 | switches — same pair, other way |

Both numbers come from the real price table and the shipped seeds, so a change
to either flips an assertion.

**The third row was added when the target's own cache started being priced, and
the first two did not move.** That was the prediction worth checking rather than
assuming: the first two steps serve sonnet and then opus, and nothing serves
haiku before the step that considers moving to it, so the target reads cold and
the arithmetic is byte-for-byte what it was. The script now asserts that
explicitly — `target_prefix_tokens == 0` on the held row — because "unchanged"
is only evidence if the new input is *observed* to be zero rather than assumed
to be. The third step drives the lineage back down to haiku after it has already
been served there, inside the TTL, and the same pair that held at $0.0535 vs
$0.0661 now moves at $0.0535 vs $0.0178: the whole 41,928-token prefix is
credited at haiku's read rate instead of charged at its write rate. The gap that
closes is the one §3 named and §2's pseudocode did not implement — worth about
$0.115 per 100k tokens at shipped haiku rates, always in the direction of
holding, which is why it cost savings rather than money and why nothing in
production looked wrong.

**All three rows moved when §2 started pricing what each call appends, and none
flipped.** With `g` = the 350-token output floor, the same steps read $0.0577 vs
$0.0675 (holds), $0.0962 vs $0.0675 (switches) and $0.0577 vs $0.0192
(switches); the script's quoted figures were updated and it passes 46/46. That
none flipped is the check doing its job rather than a coincidence worth
leaning on: the growth term favours the cheaper write, and on this pair it
narrows sonnet → haiku's losing margin from $0.0126 to $0.0098 without
crossing it. The mock's bodies declare no TTL, so the hour-rate half of the
same change — `write_ttl`, priced per model — is exercised by the unit tests
instead.

Getting that step to exercise the branch at all took one correction that is
worth recording, because it is a property of the pin rather than of this change:
the switch-back turn was first written as a `tool_result`, which is a
`Continuation` and therefore does not pin. The lineage never left haiku, the
step was an equal-rank hold, and the arithmetic never ran — the assertions
failed for a reason that had nothing to do with what they were testing. Only a
developer turn pins, so only a developer turn can be the subject of an EV
comparison.

**Mutation-tested, and one mutation got past the unit tests entirely.** Six,
each a bug that would not crash: rules that never fire, a cost-gated escalation,
an inverted EV comparison, a hold that forgets its target, a match dimension
that treats "absent" as "matches", and `no_rule` collapsed back into
`default_tier`. Five were caught by both the unit suite and the check script.
The sixth — dropping `predicted` from a hold — broke **no unit test at all** and
was caught only end-to-end. That is the R4 lesson arriving in a new shape: a
column whose whole purpose is to be read after the fact has no in-process
reader to notice it is empty, so nothing in the library was looking. There is
now a unit test for the three states it has, and re-running that mutation
catches it.

Nine things the milestone turned up: eight the design did not say, and one where
it said two incompatible things. That one leads, because it is the same argument
as the bullet after it.

- **§2 and §3 disagreed about which models get probed, and the code followed
  §2.** §3 is explicit — *"warmth is a question about a model, not about a
  conversation… probe the target as well as the incumbent"* — and §2's `decide`
  pseudocode probed only the incumbent, so the arithmetic charged the whole
  prefix at the target's write rate on every downgrade, unconditionally. Both
  documents shipped saying different things for four milestones. Resolved in
  favour of §3, which is now what §2 shows: `anchors_of` is computed once and
  every tier option is probed against its own `CacheScope`, since the hash is a
  property of the request body rather than of any model. The two polarities are
  opposite on purpose and both resolve to *hold* — an unknown on the incumbent
  reads **warm**, an unknown on the target reads **cold** — and that is stated
  in the code, because side by side they look like one of them is a bug.
- **§2 and §8 disagree about an unavailable probe, and only on one branch.** §8
  says *"treat as warm and hold"*; §2 says *"escalation is never cost-gated —
  that is the product's quality claim"*. Read literally the first refuses an
  escalation when Redis is down, which would mean a `coding:plan` turn silently
  staying on Haiku because of a blip in a table that has nothing to say about
  escalations. Resolved in favour of §2: an unavailable probe is treated as
  warm, which is to say it takes the *rank* branch normally and only blocks the
  downgrade, where `read₀ + write₀` is exactly the number that went missing.
  `warmth_unavailable` is recorded on that hold, because `inherited` would make
  an outage look like ordinary hysteresis.
- **§2's formula multiplies by a number the design never names.** `Σᵢ outᵢ` is
  in both sides of the comparison and is where most of a downgrade's saving
  comes from — the cache-read terms nearly cancel, the output terms do not. It
  is now `output_tokens_per_call`, seeded and refreshed exactly as
  `horizon_calls` is. The seed is the **mean** of captured output tokens rather
  than the median, and the two differ by more than a factor of two (346 against
  164 over 406 priced rows): the formula sums over a horizon, and a sum of draws
  converges on the mean. Seeding it from the median would have under-priced both
  sides of every comparison.
- **The rebuild is priced at the 5-minute cache-write rate, which is a
  measurement rather than a default.** 2,589 of 2,651 `cache_control`
  breakpoints in the corpus declare no TTL, which Anthropic reads as five
  minutes; 62 ask for an hour. The 2.3% tail is under-priced by the ratio
  between the two write rates, which biases those toward switching. `Anchors`
  already carries the per-anchor TTL if that stops being a rounding error.
- **The pin read came back to the deciding path, and is now free.** R3 kept it
  off because a seam had nothing to hold against; R4 made it lazy for the
  classifier's fall-through alone, on the grounds that a Redis round trip does
  not belong on the request a developer is watching for a first token. §2
  removes the option — the downgrade branch prices staying against switching,
  and staying *is* the pin. So the pin read and the probe now run concurrently
  with the classifier, which was already going to block for ~900ms. Two round
  trips behind a call that dominates them both is a better answer than laziness
  was, and it is why `dispatch_ms` on the routed path is unchanged at 2–3ms.
- **`predicted_model` is load-bearing in a way §12 did not say.** §12 calls it
  *"what the router would have chosen, for R5's shadow and for any later
  holdout"*, which reads optional once the rules are live. It is not: a hold
  records `inherited`, which is the same value an ordinary mid-turn
  continuation records, and correctly so — a hold *is* serving the lineage's
  decision. So without this column an EV hold and a continuation are the same
  row, and R6's whole question has no answer. Migration 011 carries it, with a
  partial index on the disagreement.
- **`route_reason` alone stops meaning "this turn decided".** A steady-state
  session converges: once the lineage is on the tier its asks classify to,
  every subsequent ask matches a rule naming the tier it is already on, and §2's
  middle branch holds. Those rows read `inherited` with a populated `task_type`
  and a `classifier_ms`, which is a *third* thing that column now covers
  alongside continuations and EV holds. `turn_kind` and `predicted_model`
  beside it are what separate the three, and any query that counted decisions by
  `route_reason` needs revisiting.
- **"Most specific match wins" is first match in file order, and the reason it
  is sufficient is now enforced rather than observed.** §7 argued the two
  dimensions are disjoint in practice. That holds only while no rule can match
  everything, so a `match:` naming neither dimension is refused at load —
  otherwise one catch-all rule would shadow the rest of the list and file order
  would start arbitrating collisions the design says cannot occur. A stated
  dimension must also be *present* on the turn, not merely un-contradicted by
  it; the mutation that got that backwards sent every developer ask to the
  security monitor's tier.
- **`quota_probe` is still unsettled and is now absent from the shipped rules
  rather than pending.** §7 records the question — if rate-limit headers are
  per-model, routing the probe changes what it measures — and the SQL that
  settles it. Leaving it out of the rules means it falls to `default_tier`,
  which is the safe direction while the question is open.

**Two things R4 handed down that R5 did not close**, recorded so they are not
mistaken for done: the `classifications` evidence row is still not written from
the request path, so the hand-labelled sample and the `classify-turns.ts`
agreement check both remain outstanding alongside the savings figure; and §7's
`quota_probe` question is unanswered, which is why that kind has no rule.

**Three corrections after the first read of the shipped rules**, all of which
change what R5 does rather than how it says it.

- **An unmatched label targets the default tier, through the same
  arbitration as a matched rule.** An organization that writes rules for a few
  labels means "everything else" by its default tier, so an unruled
  `coding:implement` after a cheap explore turn escalates to it, and a
  downgrade to it happens only where the EV says so. A turn with no label at
  all -- a classifier timeout or error, or a skipped classifier on a turn with
  no header label -- holds instead, by §8's rule that unknown defaults to hold.
  A header label on a skipped turn is a label like any other: unmatched, it
  targets the default tier, as it does with no classifier configured. An own-lineage harness call reads no pin, so it has
  nothing to hold and takes the default tier: it does not share the
  developer's cache, and §7 wants a compaction turn on the safe tier.
- **`other` escalates unless a rule names it.** The classifier answers `other`
  when there is not enough in the turn to tell, so on a ladder whose default
  is its top tier an `other` turn moves a cheap lineage up. Name `other` in a
  rule on the cheap tier to keep it there. A subagent spawn labelled `other`
  has no incumbent either way; §9 records the query that says how often that
  happens, and a rule keyed on `turn_kind` is the fix if it matters.
- **`writing:summary` was the only writing label with a rule**, so
  `writing:doc` and `writing:email` matched nothing and went to Opus. Rules now
  take a trailing-`*` prefix and the shipped config says `writing:*`. A glob is
  validated by the same question an exact name is — does it cover anything the
  enum can emit — so `writeing:*` is a boot failure, and a bare `*` is refused
  like an empty `match:`, because the disjointness argument for first-match
  ordering only holds while no rule can match everything.

**On the shipped config R5 is the first milestone that changes a bill.** R2, R3
and R4 each cost something and saved nothing, because `default_tier` is `t3` and
every decision was Opus. From R5 a security monitor runs on Haiku, an explore
turn runs on Haiku where the arithmetic says the rebuild pays back, and a plan
turn still runs on Opus. The queries that say whether that is working:

```sql
-- the rules, firing. A `task_type` beside `default_tier` means they are not.
select route_reason, route_tier, count(*)
from requests where route_reason is not null
group by 1, 2 order by 3 desc;

-- what holding cost: every turn the arithmetic decided not to move.
select task_type, route_model, predicted_model, count(*)
from requests
where predicted_model is distinct from route_model and predicted_model is not null
group by 1, 2, 3 order by 4 desc;
```

**Three things R4 hands to this milestone, written down here so they are not
rediscovered.**

- **`harness_prompt` as a match dimension, and the exit criterion that can fail
  on it.** R4 settled that an own-lineage harness call decides without a
  classifier, so it reaches R5 with no `task_type` and no rule it can match —
  landing on `default_tier`, which is Opus, on 34% of captured requests, for
  the class `turn.rs:188` says belongs on the cheapest tier always. §7 has the
  shape, which kinds get a rule, and why `harness_thread` deliberately does
  not. *Exit*: with tiers that genuinely differ, a `security_monitor` call
  reaches the upstream on t1 and a `harness_thread` on `default_tier` — asserted
  against the mock the way `scripts/routing-check.py` asserts R3's table.
  **This has to be checked on tiers that differ, or it cannot fail**: on the
  shipped config every decision is Opus, so a rule that never fires is
  indistinguishable from one that does. That is the same trap R3's exit
  criterion fell into, and it is now the second time.
- **`no_rule` gets spent here, and `default_tier` stops meaning two things.**
  R3 and R4 both kept the name back so that R5's arrival would be visible. From
  R5 a decision that was classified and matched nothing records `no_rule`, and
  `default_tier` narrows to a decision taken with no label to match on at all.
  A row carrying a `task_type` and a `route_reason` of `default_tier` is the
  signal that the rules are not yet live; when that combination disappears,
  they are.
- **The evidence gap R4 left.** The request path writes the label, the status
  and the cost, but not the `classifications` row the worker writes — the
  prompt is reconstructible from the captured body and headers, the response
  JSON is not. R5's hand-labelled sample and its agreement check against
  `classify-turns.ts` both need the label and the body rather than the
  response, so this is expected to be sufficient; it is recorded so that if it
  turns out not to be, the reason is already on the page.

### R6 — one rule at a time

**Renamed from "turn shadow off", because R5 turned it off.** What is left is
the other half of that sentence and the half the exit criterion always
described: the ability to move one rule at a time and to revert one without
reverting the router. R5 ships the rules as a list an operator edits, which is
most of the mechanism; what it does not have is a per-rule enable flag or a
record of *which* rule fired, so "revert one rule" is currently a config edit
and "per rule" is not yet a `group by`.

*Exit*: realized cost per session against the shadow-predicted figure, per rule,
with the ability to revert a single rule without reverting the router.

## 12. Schema

Migration 009 landed with R1 and carries the three columns R1 actually writes —
`pin_hit`, `pin_model`, and `turn_id` promoted out of the jsonb. Migration 010
landed with R2 and carries `route_tier`, `route_model` and `route_reason`. The
rest below belong to the milestone that first writes them, rather than to one
migration that adds columns nothing fills.

- `route_tier`, `route_model`, `route_reason` — the decision and why. **Landed
  in 010, and the first columns here that are not shadow**: they record what the
  client was actually served on. All three are null on named traffic, which is
  what keeps "was the router consulted" a query — `model_requested` holds the
  id the client sent and these say what it became. R2 writes one reason,
  `default_tier`, because it has no other; the rest of §8's table arrives with
  the milestone that can produce it. This is also the column that closes 009's
  own caveat, where a null `pin_hit` could not distinguish a Redis failure from
  a row that carried no decision at all.
- `task_type` and the six `classifier_*` columns — **written by the gateway from
  R4**, on the turns its own classifier labelled, into the same columns
  migration 007 gave the worker. Sharing them is deliberate: the distribution is
  one query over both producers, and `classifier_model` says which one wrote a
  row. What must *not* be shared is the work, and `classifier_status` is what
  prevents it — the worker claims on `classifier_status is null and turn_kind in
  ('user','subagent')`, which a routed turn the gateway already labelled matches
  on every field but that one. Without it every auto turn would be classified
  twice and billed twice, silently, since both answers are usually the same
  label. A *failure* writes a status too, for the same reason: the row has been
  decided on, and re-labelling it later would answer a question about a turn
  that is over. `classifier_status = 'timeout'` is the one value only the
  request path can produce.
- `predicted_complexity` — the second half of the classifier's answer, on
  `requests` and on `classifications`. **Landed in 013.** Written by both
  producers on exactly the rows `task_type` is written on, because one tool call
  answers both fields and a response missing either is a `parse` failure. Named
  for the offline processor's own field rather than shortened, so a label
  written here and one written by `classify-turns.ts` are comparable without a
  mapping — which is the only external check a field with no ground truth has.
  It has nothing to do with `predicted_model` below, which is a routing term;
  the collision is the price of that fidelity and there is a table comment
  saying so. Null for all history, and no backfill is possible: the worker
  claims on `classifier_status is null`, so a turn already labelled is never
  revisited.
- `predicted_model` — what the **rules** named, before the escalate-or-hold
  comparison. **Landed in 011.** Equal to `route_model` when the choice was
  applied, different when something held the lineage where it was, null when the
  request took no decision of its own. It reads optional and is not: a hold
  records `route_reason = 'inherited'`, the same value an ordinary continuation
  records — correctly, since a hold *is* serving the lineage's decision — so
  this is the only column in which an EV hold exists at all. Also what a later
  holdout arm would read.
- `target_prefix_tokens` — how much of the prefix the **target** already held
  when the downgrade arithmetic ran. **Landed in 016.** Written on exactly the
  rows `predicted_model` is written on — the ones that reached the escalate-or-
  hold comparison — and null everywhere else, including on every row written
  before 016. **Null and zero are different answers**: zero means the target was
  probed and held nothing, null means no downgrade was priced here at all. It is
  the credit *actually applied*, post-clamp, not the raw probe: the clamp
  (`min(prefix_tokens)`) is reachable, because the two probes walk back to
  breakpoints chosen independently in two different scopes, and recording the
  raw number would leave that correction invisible in the one place it could be
  audited. There is a partial index on `target_prefix_tokens > 0`, because the
  interesting query is how often the credit is non-zero at all — the answer
  bounds what closing this gap is worth, and it is the only read on that until
  the EV replay R5 still owes exists.
- `pin_hit` — so `pin_missed` frequency is a query rather than a guess.
  **Landed in 009, and nullable on purpose**: true found a pin, false is a real
  miss, and null means the table did not answer. Collapsing null into false
  would make a Redis blip indistinguishable from a cold start, and the two call
  for opposite behaviour (§8). **R3 changed where it is sourced from**, and had
  to: on a routed row it is now what the *request path* found, because that is
  the read the client was actually served on. The shadow's read happens in the
  capture task, after the fact, asking about arrival — so it can see a write the
  request path missed and would report a decision as found that nothing acted
  on. Generous in exactly the place the number judges the router. Named traffic
  is unchanged and still records the shadow's counterfactual.
- `pin_model` — what the pin named, landed in 009. Scored against what actually
  served the following rows of the same lineage, which is R1's exit criterion.
- `cache_prefix_digest` — a warm claim that cannot name the prefix it found is
  unfalsifiable after the fact. `Anchors::digests()` (`cache.rs:140`) is already
  exposed for exactly this, and its doc comment says so.
- **`agent_id` changes meaning** — from the raw `x-claude-code-agent-id` to the
  derived lineage id of §3, populated on the Codex wire for the first time.
  Rows written before R1 have it null for every Codex request, so a query
  spanning the change is comparing two different fields. No backfill is
  possible: it depends on headers that were not captured for most of the corpus
  (only 525 of 1,295 replay-eligible rows hold any).
- **`turn_id` promoted to a column**, landed in 009 and backfilled from the
  jsonb where it is present. It was written only inside the `record` jsonb
  (`store.rs:236-239` pushed four shadow fields and not this one), so "how many
  API calls did this decision govern" — the horizon, the number the entire EV
  arithmetic multiplies by — was a jsonb query.

`model_requested` keeps `tuneloop-auto`, what the client actually sent. The
decision is recorded beside it. Overwriting it with the routed model would make
the capture data unable to answer how often the router was even consulted.

## 13. Findings from ongoing testing

Dogfooding sessions run after R4 deployed, recorded here rather than folded into
the milestone sections above, because these are observations about what traffic
did and the milestones are claims about what was built. Where one of these
changes a milestone's status, it says so.

Unless stated otherwise the window is **2026-09-14 22:00Z – 2026-09-15 06:00Z**,
which holds 72 successful classifications and 14 failures. Two caveats bound
everything below: the window straddles a `classify` deploy at 00:36:52Z (43
classifications before, 29 after), and every classified row in it is
`claude-cli` — no Codex or opencode turn was classified, so none of the
distribution figures say anything about the other two wires.

### R1's subagent gap is closed by traffic

R1 recorded that `Turn::Subagent` never occurs in the corpus, so the §9 `pins()`
correction — the centrepiece of that milestone — was "exercised **only by
constructed tests**, never by traffic". One Codex session
(`01a0a3a2-c8c2`, 68 requests) now exercises it:

| lineage | requests | spawn | continuations | pin hit | pin miss |
| --- | --- | --- | --- | --- | --- |
| main (`agent_id` null) | 15 | — | 13 (+2 user) | 14 | 1 |
| `01a0a3a3-2d3e` | 11 | 1 | 10 | 10 | 1 |
| `01a0a3a4-52c8` | 8 | 1 | 7 | 7 | 1 |
| `01a0a3a8-46ca` | 19 | 1 | 18 | 18 | 1 |
| `01a0a3a8-540f` | 15 | 1 | 14 | 14 | 1 |

Four spawns, 49 subagent continuations, **49/49 found their own lineage's pin**,
and each spawn recorded a miss.

**The misses carry the evidence, not the hits.** Everything here served on
`gpt-5.6-sol`, so `pin_hit` alone cannot separate a correct key from a collapsed
one — R1's own "almost tautological" caveat applies unchanged. What is not
tautological is that each spawn *missed* while other pins were live: the
`01a0a3a3-2d3e` spawn at 05:56:15Z missed four seconds after the main thread
pinned at 05:56:11Z, and the `01a0a3a8-540f` spawn at 06:01:53Z missed with two
live pins already in the table. A key that collapsed a subagent into its parent
would have reported those as hits.

`agent_name` is **null on all four spawns**, which strengthens 009's reasoning
rather than merely confirming it. That migration rejected `agent_name` because
the corpus showed it naming a subagent *kind* rather than an instance; on this
traffic it is not populated at all, so a key built on it would have collapsed all
five lineages into one. The kind is present in the body — the spawn payloads
open `Message Type: NEW_TASK Task name: /root/codex_specific` — but nothing
lifts it onto the row, and nothing should until a consumer needs it.

### Concurrency holds; one case is still not in traffic

The last two spawns are genuinely concurrent, not merely adjacent:

```
01a0a3a8-46ca   06:01:50Z → 06:04:00Z
01a0a3a8-540f   06:01:53Z → 06:03:45Z     overlap 06:01:53Z–06:03:45Z
```

Their calls interleave for most of two minutes, with the main thread active
across both, and all three lineages kept their own decisions. The first two
spawns in the same session (`2d3e`, `52c8`) did not overlap — 05:56:15–05:57:16
then 05:57:30–05:58:18 — so the concurrency evidence rests on the second pair.

**R1's specific outstanding case is still open.** It asks for two concurrent
spawns *of one kind*, because that is what `agent_name` keying would have
merged. These two are different kinds (`/root/codex_specific` and
`/root/opencode_specific`), so they would have stayed apart under either
derivation. Since the key is a per-spawn `thread_id`, same-kind spawns should
behave identically and the risk is now small — but it is reasoning, and
`concurrent_subagents_of_one_kind_keep_separate_decisions` in `shadow.rs` is
still the only thing that checks it.

### An eighth harness prompt, undetected

`HarnessPrompt::ALL` (`turn.rs:230`) has seven variants. Claude Code sends an
eighth that none of them match:

> The user stepped away and is coming back. Recap in under 40 words, 1-2 plain
> sentences, no markdown. […]

The nearest variant, `ActivitySummary`, matches on `ACTIVITY_SUMMARY_OPENING`
= `"Describe your most recent action"` (`turn.rs:760`) — a different prompt for a
different purpose. So the recap lands as `turn_kind = 'user'`: it takes a fresh
routing decision instead of inheriting, pays the full request-path classifier,
and enters the distribution as developer intent. It appeared four times in the
window and drew two different labels.

This is the same failure class `ActivitySummary`'s own doc comment
(`turn.rs:199-207`) was written to record — 36 of the first 108 shadow-classified
turns, 76% of `coding:explore`, "exactly the shape of error that would have been
invisible had the classifier been wired to route on its first day." The
classifier is now wired to route. Detection should carry
`has_own_lineage = false`, as `ActivitySummary` does, since the recap is sent on
the developer's own conversation and reads their prefix.

Worth stating on its own: **all 72 classified rows in the window carry
`turn_kind = 'user'` and `harness_prompt_kind` null.** Every one is believed to
be a person asking, and at least four demonstrably are not.

### `other` is mostly not a developer ask

`other` is 14 rows, 19.4% of the window. Thirteen were read by hand:

| what it actually is | n |
| --- | --- |
| `<agent-message from="…">` — another agent's notification | 4 |
| the "user stepped away / recap" harness prompt above | 3 |
| long agent bootstrap prompts (`You are the inference agent for…`) | 2 |
| a person typing | 4 |

So the bucket is not measuring unclassifiable developer intent. Nine of thirteen
are machine-generated asks, and the bucket is absorbing a job nobody assigned
it. Two consequences for R5: a rule keyed on `other` is mostly routing agent
traffic, and the true "no confident label" rate for human asks is far below 19%
and currently unmeasurable.

`turn.rs:296` already says the ask is "what a person (or a dispatching agent)
actually wrote", so an agent-message is arguably in scope by intent — but it
takes a fresh decision today, and whether it should is undecided rather than
decided.

### The classifier is not stable on identical input

Over a 65-row pass taken part-way through the window (the live sessions were
still adding rows), 54 distinct asks; 5 were sent more than once; **2 of those 5
drew inconsistent labels.** The sharpest:

```
SFT bootstrap prompt, session 302d6c01, byte-identical, over 90 minutes
  22:09Z → coding:explore
  22:39Z → coding:explore
  23:09Z → coding:plan
  23:39Z → other
```

The recap prompt split `other` ×3 / `writing:doc` ×1. For contrast the
agent-message (×4) and `implement @docs/auto-routing.md…` (×2) were stable, so
this is not uniform noise: it is instability on long, ambiguous asks and
stability on short imperative ones — and long ambiguous asks are exactly where a
tier decision is worth the most.

**This is the finding that should gate R5.** A rule keyed on `task_type`
inherits this variance directly: the same turn routes to different tiers on
different calls. The pin currently hides it, because only the turn that decides
re-rolls and its continuations inherit — so the symptom is not a visible error
but occasional unexplained tier changes between turns. Label stability should be
measured deliberately (one ask, N times) before any rule depends on it; 2-of-5
on accidental repeats is a floor, not an estimate.

### A refused routed request records nothing

A Codex session pointed at `tuneloop-auto` failed with a clear, correct message:
the tiers currently name Anthropic-native models, the caller had no subscription
credential to forward, and `credential_plan` (`app.rs:969`) returned the 403 that
says so. The routing worked. The record did not.

```rust
// app.rs:305-308
let plan = match credential_plan(&resolved, key.client_credential_available, &inbound_headers) {
    Ok(plan) => plan,
    Err(response) => return response,
};
```

That `return` bypasses every `capture.submit` on the path. By the time it fires,
`in_flight` is fully populated — `record_route` ran at `app.rs:221`, so the
decision is *in hand* — and is then dropped. `sign_bedrock` two lines later has
the same shape. Searching all harnesses over the three hours around the attempt
found no row: no `tuneloop-auto` from Codex, no 4xx, no `error_kind`.

§8 argues that "a routing decision that fails silently is worse than one that
fails loudly, because the symptom is a bill rather than an error". This failure
is quieter than that: not a bill, nothing. `route_reason` has
`target_unresolvable` for exactly this case and no row ever arrives to carry it,
so a misconfigured tier list cannot be counted, alerted on, or found afterwards
— and unlike the loud client-side error, it is invisible to whoever owns the
config rather than to whoever ran the session.

### The request-path classifier cost, measured

R2 reported 0ms dispatch and called it a floor rather than the cost §4 argues
about, because no R2 request parsed a body. R4 makes it measurable. On the auto
session's user turns, `dispatch_ms` tracks `classifier_ms` almost exactly —
786/785, 865/864 — averaging **825ms**, while continuations and harness calls on
the same session average 0.4ms and 0.2ms.

So the parse is ~1ms and the classifier is the entire cost. It lands on 7% of
routed requests, which is the branch table working; the latency is real and
arrives immediately after the developer presses enter. The comparison that fixes
the attribution: every *other* session on the gateway shows 0–3ms dispatch on
rows where the classifier ran, because there it runs in the capture task. Cost
is ~$0.0027 per classified turn on `bedrock-claude-haiku-4-5`, negligible beside
the turn it routes.

### Smaller notes

- **Three of ten task types never fire.** No `coding:debug`, `coding:testing` or
  `writing:email` in 72 classifications. Zero debug across that many coding
  turns is not a true rate; it is being absorbed, most likely into `explore` and
  `implement`, which means a rule on either also routes debugging.
- **14 classifier failures, all one incident.** Every one a Bedrock 503
  (`"Bedrock is unable to process your request."`) inside 00:48Z–01:21Z, across
  three sessions, none before or since. Bursty upstream unavailability rather
  than a background rate — but on the request path each is a silent fallback to
  `default_tier`.
- **The classifier works on the Responses wire.** Four Codex spawns classified
  `ok`, so `pieces_responses` handles real Codex bodies, including classifying
  the spawn itself as §9 intends. None of them were *routed*, so this says
  nothing yet about Codex on `tuneloop-auto`.
- **Every auto request so far has served Opus.** `default_tier` is t3 and
  nothing else can be chosen yet, so no cost comparison is available and none
  should be quoted.
