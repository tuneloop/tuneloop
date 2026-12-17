//! Is the provider's cache warm for this request, and how much is at stake?
//!
//! This is the question that decides whether moving a conversation to another
//! model is free or expensive, and it has to be answered before the request
//! goes out. Everyone else guesses at it with a timer: a session was last seen
//! N minutes ago, so its cache is probably still there. We do not have to
//! guess. **The gateway creates the cache**, so it can keep a shadow copy of
//! what it created and look the answer up.
//!
//! The shape is a small in-memory table keyed by `(model, prefix digest)`,
//! written from what the provider reports and expired on the provider's own
//! TTL. Replayed over captured traffic against the usage the provider actually
//! reported:
//!
//! | | accuracy | misses caught | false "warm" |
//! |---|---:|---:|---:|
//! | affinity key (LiteLLM's) | 4.8% | 41/41 | 0 |
//! | session timer, 1h | 97.0% | 19/41 | 22 |
//! | session timer, 5m | 97.2% | 21/41 | 20 |
//! | **prefix shadow table** | **99.2%** | **15/15** | **0** |
//!
//! The timer's errors are all in the expensive direction. Believing a cold
//! cache warm prices staying as cheap and switching as costly on exactly the
//! turns where switching was free — and a shorter TTL is not the fix, because
//! the residual is *content*: the text inside the cached prefix changes on
//! 14.7% of consecutive turn pairs, which no clock can see.
//!
//! Two properties fall out of the key rather than being designed in. The model
//! is part of it, so routing away leaves the old model's entry live and a
//! switch back within its TTL is free — something a session timer cannot
//! represent at all. And a request that can neither read nor write the cache
//! is a *third* state, not a cold miss.
//!
//! ## Two ways a provider holds a prefix
//!
//! A client marks breakpoints and the provider honours exactly those, or the
//! provider caches on its own account and holds everything it was sent. The
//! same table serves both; only the choice of which boundaries to look at
//! differs. See [`Anchoring`].
//!
//! Which one applies is a property of the *format*, not of the request. An
//! earlier version of this read it off the request — markers present meant
//! declared, markers absent meant implicit — which is tidier and wrong: an
//! Anthropic request with no `cache_control` in it is not talking to an
//! implicit cache, it is declining to cache at all. Replayed over the corpus
//! that mistake wrote entries for prefixes Anthropic was holding nothing for,
//! and produced the only false "warm" answers this table has ever given.
//!
//! ## How a prefix is found
//!
//! A provider does not test the boundaries we happen to care about. Anthropic
//! walks *backward* from the last breakpoint over roughly 20 positions, and a
//! position is one content block, with consecutive `tool_use` and consecutive
//! `tool_result` runs collapsed to one. So the read path emulates that walk
//! rather than testing for exact matches at a couple of fixed places. An
//! earlier breakpoint further back resumes the walk with a window of its own,
//! which is what lets a long conversation still reach its system prompt.
//!
//! This costs a wider probe — a median of 20 digests where the old code asked
//! about 2, measured over the captured corpus — and what it buys is not a
//! warm/cold answer but a *true* one. Testing two fixed anchors did find the
//! system prompt, reliably: those digests are identical turn after turn, so the
//! old read path answered warm nearly every time. What it could never find was
//! any prefix the conversation had added since, because the tip moves every
//! turn and nothing ever probed where it had moved to. Warm against the system
//! prompt while reporting the whole request's cached total as its size is the
//! failure this replaces — see [`ShadowTable::observe`] and migration 015.
//!
//! Replayed over consecutive turns of captured sessions, the walk finds what
//! the previous turn stored 9 times out of 9, at candidate rank 1 to 4.
//!
//! ## Why a text block is canonicalised
//!
//! Claude Code spells one message two ways depending on where its sliding
//! breakpoint is. The message the breakpoint sits on goes out as a one-element
//! content array — `[{"text": …, "cache_control": …}]`, frequently with no
//! `type` key at all — and the very same message goes out as a bare string once
//! the breakpoint has moved past it. Hashing those literally changes the prefix
//! through that message when nothing about the conversation changed, which
//! breaks the walk above on exactly the turns it exists for.
//!
//! Anthropic evidently canonicalises, and their own numbers say so: a turn
//! reported `cache_read` of 43,109 against the `cache_write` of 43,109 that the
//! previous turn had left at that breakpoint, across a re-spelling of it. So
//! [`hash_content`] folds all three spellings — bare string, typed block,
//! untyped block — onto identical bytes. Without it the walkback reports cold
//! on every user-ask turn, which is every turn a developer makes.
//!
//! ## Whose cache
//!
//! The key names a *cache tenant*, and the tenant is the provider's, not ours:
//! `(tenant, provider, upstream model)`. See [`CacheScope`] for why each part
//! is in there and why session, user and gateway key are not.
//!
//! ## Cost
//!
//! This walks the parsed body, which [the hot-path
//! rules](../../../docs/v0-plan.md) forbid. The exemption is narrow and
//! deliberate: it runs only on requests that carry a routing decision — 3.5% of
//! captured traffic — and those are already paying for a classifier call
//! measured in hundreds of milliseconds.

use std::collections::HashMap;

use sha2::{Digest, Sha256};

use crate::config::Wire;

/// How the provider on the other side decides what to keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Anchoring {
    /// The client marks breakpoints and the provider honours exactly those.
    /// Anthropic's `cache_control`. A request that marks nothing caches
    /// nothing, which is a third state rather than a cold miss.
    Declared,
    /// The provider caches on its own account, so it holds everything it was
    /// sent and the boundaries are ours to choose. OpenAI's Responses API.
    Implicit,
}

/// Which of the two a format uses.
///
/// Note this is the *format*, not the provider. Third-party hosts serving
/// `anthropic_messages` cache implicitly whatever the client declares — and
/// reading them as declared costs nothing, because the breakpoints a Claude
/// Code client sends still mark a prefix such a host is in fact holding. The
/// asymmetry only matters in the other direction, where inventing an anchor
/// would assert warmth nobody has.
pub fn anchoring(wire: Wire) -> Anchoring {
    match wire {
        Wire::AnthropicMessages => Anchoring::Declared,
        Wire::OpenaiResponses | Wire::GeminiGenerateContent => Anchoring::Implicit,
        // Relayed and recorded, never routed: nothing we serve sends one.
        Wire::OpenaiChatCompletions => Anchoring::Declared,
    }
}

/// One point in a request at which a provider may be holding a prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Anchor {
    digest: u64,
    ttl_ms: u64,
}

/// The prefixes one request could hit, and the ones it will leave behind.
///
/// Probe and store are separate sets because they answer different questions.
/// Probing asks what a *previous* request left live; storing records what
/// *this* one will. On a declared-breakpoint request they coincide. On an
/// implicit one they do not: the provider will hold everything it was sent, so
/// there is one thing to record and a whole conversation's worth of boundaries
/// to look for it at.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Anchors {
    /// Longest prefix first, so the first live entry found is the best one.
    probe: Vec<u64>,
    store: Vec<Anchor>,
    /// The longest lifetime any breakpoint in this request declared, whether or
    /// not it is one we record. See [`Anchors::longest_ttl_ms`].
    longest_ttl_ms: u64,
    /// The lifetime of the last breakpoint the client declared, if it declared
    /// any. See [`Anchors::declared_tip_ttl_ms`].
    tip_ttl_ms: Option<u64>,
}

impl Anchors {
    /// A request that can neither read nor write the cache.
    ///
    /// A real state, and not the same as a cold miss: there is nothing to
    /// learn from it and nothing to lose by moving it.
    pub fn is_empty(&self) -> bool {
        self.probe.is_empty() && self.store.is_empty()
    }

    /// How many digests a probe walks: a median of 20 and a tail of 38 over the
    /// captured corpus, which is the window doing its job rather than a number
    /// to tune down.
    ///
    /// It used to be 2, and that was not a cheaper way of getting the same
    /// answer. Those two were the fixed system anchors, which survive
    /// unchanged from turn to turn — so the old probe kept finding them and
    /// kept reporting the size of whatever conversation had last written
    /// there. The extra digests here are the conversation's own positions,
    /// which is where a turn's real prefix lives.
    pub fn probe_len(&self) -> usize {
        self.probe.len()
    }

    /// The digests a probe walks, longest prefix first.
    ///
    /// Exposed for replay and for the record: a routing decision that says
    /// "warm" should be able to name which prefix it found, or the claim is
    /// unfalsifiable after the fact.
    pub fn digests(&self) -> &[u64] {
        &self.probe
    }

    /// The prefixes this request will leave behind, each with the lifetime the
    /// provider gave it. For a [`PrefixTable`] that has to write them somewhere
    /// this module cannot reach into.
    pub fn stores(&self) -> impl Iterator<Item = (u64, u64)> + '_ {
        self.store.iter().map(|a| (a.digest, a.ttl_ms))
    }

    /// How long the longest-lived prefix in this request survives at the
    /// provider — over every breakpoint the client declared, not just the one
    /// we record.
    ///
    /// The distinction is the whole reason this is a separate field. We store
    /// at the tip alone, because the tip is the only position whose token count
    /// the response actually measures. But a pin exists to stop a re-decision
    /// throwing away something the provider is *holding*, and the provider is
    /// holding every breakpoint it was given. A Claude Code body marks its
    /// system prompt for an hour and its last message for five minutes; reading
    /// the lifetime off the stored set would say five minutes and let the pin
    /// expire with 55 minutes of cached system prompt still live.
    pub fn longest_ttl_ms(&self) -> u64 {
        self.longest_ttl_ms
    }

    /// The lifetime the client declared on its *last* breakpoint, or `None`
    /// where it declared none -- which includes every wire that caches without
    /// breakpoints at all.
    ///
    /// The other half of [`Anchors::longest_ttl_ms`], and deliberately not the
    /// same number: the pin has to outlive the longest-lived thing the provider
    /// holds, but what a call's *new* tokens cost to write is decided by the
    /// breakpoint they land under, which is the tip. A body marking its system
    /// prompt for an hour and its last message for five minutes writes its
    /// appended tokens at the five-minute rate.
    ///
    /// `None` is not "five minutes". An implicit-caching wire's `longest_ttl_ms`
    /// is the provider's day-long retention, and reading that as an Anthropic
    /// TTL would price every converted request at the hour rate --
    /// `translate::mark_anthropic_cache_points` writes breakpoints that name no
    /// TTL at all. Which TTL applies is a question about the model serving the
    /// request as well as the request, so it is answered where both are known.
    pub fn declared_tip_ttl_ms(&self) -> Option<u64> {
        self.tip_ttl_ms
    }
}

/// What the table knows about this request's prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Warmth {
    /// A live entry. `tokens` is the size of **the prefix this key covers** —
    /// everything from the start of the request up to the breakpoint that was
    /// found, and so the volume that has to be rebuilt if this request moves to
    /// another model.
    ///
    /// A per-key property, not a per-request one. The probe walks backward and
    /// stops at the first live entry, which may be several positions behind the
    /// tip; the count it reads out has to describe *that* position, or a
    /// conversation is priced at a length it does not have.
    ///
    /// It is an observation rather than an estimate: replayed against the next
    /// turn's reported usage it lands within a median 0%.
    Warm { tokens: u64 },
    /// Boundaries to look at, nothing live at any of them. A move is free.
    Cold,
    /// No boundary either way — see [`Anchors::is_empty`].
    Unmarked,
}

impl Warmth {
    pub fn tokens(self) -> u64 {
        match self {
            Warmth::Warm { tokens } => tokens,
            Warmth::Cold | Warmth::Unmarked => 0,
        }
    }

    pub fn is_warm(self) -> bool {
        matches!(self, Warmth::Warm { .. })
    }

    /// The name recorded on a capture.
    pub fn as_str(self) -> &'static str {
        match self {
            Warmth::Warm { .. } => "warm",
            Warmth::Cold => "cold",
            Warmth::Unmarked => "unmarked",
        }
    }
}

/// Everything that must match for two requests to be looking at the same
/// cache: `(tenant, provider, upstream model)`.
///
/// **Tenant** is the organization that owns the provider credentials. Every
/// deployment has them, self-hosted included: a self-hosted gateway is one
/// organization that signed up on its own hardware, not a mode where the
/// partition is switched off. It is the boundary
/// where two separate arguments happen to coincide, which is what makes it
/// defensible rather than a judgement call between them. It is a real
/// *correctness* boundary, because providers isolate caches per workspace or
/// per organization and never share across organizations; and it is a real
/// *trust* boundary, because without it one tenant's routing decision is a
/// function of another tenant's traffic, and "warm, 41,928 tokens" on a prefix
/// I chose is an oracle for whether someone else on this gateway is sending
/// exactly those bytes.
///
/// That second argument is the load-bearing one: it needs no knowledge of any
/// provider's policy, which is good, because the policy differs by provider
/// and changes without notice.
///
/// **Provider and upstream model** are the provider's own identity for the
/// thing, taken from `Resolved` rather than from the name the client asked
/// for. Two gateway ids aliasing one upstream model would otherwise split a
/// cache that is really shared; one gateway id whose `upstream_id` is
/// re-pointed by a config edit would keep entries live against a cache that no
/// longer exists. The first loses savings, the second is a false "warm".
///
/// Deliberately **not** in the key:
///
/// - **session** — one Claude Code session carries four or more independent
///   prefix lineages, and separate sessions of one developer genuinely share a
///   cache. Keying on it discards most of the saving. It is what both
///   reference routers do, and it is why their warmth answers measure 4.8% and
///   97%: state scoped to a conversation is safe for free and cannot see
///   across turns.
/// - **gateway key or user** — finer than the boundary above. A team on one
///   workspace shares a cache; partitioning per developer inside it is a
///   silent undercount, because a false "cold" is indistinguishable from a
///   cold.
/// - **harness or client version** — already inside the prefix, since the
///   system prompt is what gets hashed.
///
/// Held as a digest rather than three strings: the same scope repeats on every
/// entry, and an entry has to stay small enough that the table is bounded by
/// live prefixes rather than by traffic. 128 bits, wider than the prefix
/// digest beside it, because a prefix collision is content meeting content
/// while a scope collision would cross the boundary this type exists to hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CacheScope(u128);

impl CacheScope {
    /// The scope as it appears in an out-of-process key.
    ///
    /// Lower-case hex of all 128 bits. A key has to be a string for Redis and
    /// this is the whole of the digest, so two scopes collide in the key space
    /// exactly when they collide as values and not a bit sooner.
    pub fn to_hex(self) -> String {
        format!("{:032x}", self.0)
    }

    pub fn new(tenant: &str, provider_id: &str, upstream_model: &str) -> Self {
        Self::of_parts(&[tenant, provider_id, upstream_model])
    }

    /// The scope a request reads and writes for one model, in its partition.
    ///
    /// [`Partition::Org`] is [`CacheScope::new`]. [`Partition::Session`]
    /// appends the session as a fourth part. Every part is length-prefixed, so
    /// four parts never hash as three.
    pub fn within(partition: Partition<'_>, provider_id: &str, upstream_model: &str) -> Self {
        match partition {
            Partition::Org(tenant) => Self::new(tenant, provider_id, upstream_model),
            Partition::Session { org, session } => {
                Self::of_parts(&[org, provider_id, upstream_model, session])
            }
        }
    }

    fn of_parts(parts: &[&str]) -> Self {
        let mut hasher = Sha256::new();
        // Length-prefixed, so a tenant named `a` with provider `bc` cannot
        // hash to the same scope as tenant `ab` with provider `c`. All of them
        // are operator-, config- or client-supplied strings.
        for part in parts {
            hasher.update((part.len() as u64).to_le_bytes());
            hasher.update(part.as_bytes());
        }
        let digest = hasher.finalize();
        Self(u128::from_le_bytes(
            digest[..16].try_into().unwrap_or([0; 16]),
        ))
    }
}

/// Whose entries in the prefix table a request reads and writes.
///
/// The organization's, as [`CacheScope`] argues: its sessions share a cache.
/// Routing-draft traffic is the exception (docs/internal/draft-routing-configs.md). A
/// study replays one session under several drafts, and every run shares an
/// opening, so a run that warmed a model at organization scope would make a
/// downgrade to it look cheaper in every later run. The study's result would
/// then depend on the order its runs went in. Partitioned by session, a run
/// is credited only for what it warmed itself, subagents included, since
/// they share the session id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Partition<'a> {
    Org(&'a str),
    Session { org: &'a str, session: &'a str },
}

/// Where the prefix table lives.
///
/// Two implementations, and the choice is a deployment property rather than a
/// behavioural one: [`LocalTable`] holds entries in this process, and a Redis
/// one holds them where every pod can see them. The answers must not differ,
/// which is the reason this is a trait rather than two call sites — a probe
/// that means something different depending on which backend answered would
/// make every measurement taken against one of them unusable against the other.
///
/// **Why it has to move out of process at all.** docs/internal/v0-plan.md reasoned that
/// a session landing on a pod that did not serve its previous turn "reads cold:
/// a systematic undercount, in the safe direction". That is true in shadow and
/// false the moment routing is live, because *cold means switching is free* —
/// the algorithm applies the target tier and unlocks cross-family options. A
/// false cold then buys a full prefix rebuild the router priced at zero, which
/// is the expensive direction and the error class this table exists to have
/// none of. At N pods with no shared state, warmth is right about 1/N of the
/// time.
///
/// `&self` rather than `&mut self`: a Redis handle is shared and a local one
/// takes a lock. The methods are `async` because one of the two does I/O, and a
/// blocking call on the writer task would stall every row behind it.
///
/// Both return a `Result`, which for the local table is always `Ok`. That is
/// not ceremony: "the store did not answer" is a third state, and a caller that
/// cannot tell it from `Cold` has to guess — where `Cold` is the answer that
/// says *moving is free*. §8 of the routing design turns an unavailable probe
/// into a hold on the incumbent under `warmth_unavailable`, which it can only
/// do if this signature leaves room to say so.
#[async_trait::async_trait]
pub trait PrefixTable: Send + Sync {
    /// Look for a live prefix, as of `now_ms`.
    async fn probe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        now_ms: u64,
    ) -> Result<Warmth, TableError>;

    /// Record what the provider reported holding, as of `now_ms`.
    ///
    /// `now_ms` is `message_start`, not the request's arrival — see
    /// [`ShadowTable::observe`], which is where that distinction is argued and
    /// where getting it wrong cost thirteen false warms.
    async fn observe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        live_tokens: u64,
        now_ms: u64,
    ) -> Result<(), TableError>;
}

/// The store did not answer. Never "the prefix is cold".
#[derive(Debug, thiserror::Error)]
#[error("the prefix table is unavailable: {0}")]
pub struct TableError(pub String);

/// What to record at this request's stored anchor, from what the provider said.
///
/// **This is not a [`Wire`] question, and reading it as one is a bug this
/// function used to have.** [`anchors_of`] chooses *where* to store, and that
/// is a property of the wire, because the wire decides whether the client marks
/// breakpoints. What the stored entry is *worth* is a property of the upstream:
/// whether it accounts for what it wrote to its own cache. The two vary
/// independently, and the corpus below has every combination of them.
///
/// An upstream that reports a cache-write figure has told us everything it now
/// holds — `cache_read + cache_creation` is complete, and whatever is left in
/// `input_tokens` genuinely was not cached. An upstream that reports only what
/// it read has told us what it *hit*, not what it *holds*, and the rest of what
/// it was sent is being held silently. So the reported counts are the whole
/// answer exactly when [`Usage::reports_cache_writes`] is set, and the tokens
/// that arrived new have to be added to them when it is not.
///
/// The evidence is that every session in the 2026-09-11 spool chains: what one
/// turn holds is what the next turn reports reading. Across 14 turns from
/// upstreams that report writes, the next turn's read equals `read + creation`
/// **exactly**, so adding `input_tokens` there would overstate every one of
/// them. Across 20 turns from upstreams that do not, the next turn's read
/// instead lands on everything that was sent, rounded down to the upstream's
/// cache granularity:
///
/// ```text
/// upstream     reported                      recorded  next turn read
/// gpt-5.6-sol  read=26903 creat=2784 new=3      29687   29687   (exact)
/// grok-4.6     read=128   creat=0    new=27633    128   27648   (= 216 × 128)
/// mimo-v2.5    read=0     creat=0    new=28458      0   28416   (= 222 × 128)
/// glm-5.3      read=50    creat=0    new=27070     50   27119
/// ```
///
/// The last three are on `/v1/messages` — the *declared* wire — which is why
/// keying this on [`Anchoring`] fixed only a quarter of the affected turns and
/// broke the exact ones. See §4.9 of `docs/internal/prefix-matching.md`.
///
/// [`Usage::reports_cache_writes`]: crate::record::Usage::reports_cache_writes
pub fn live_tokens(usage: &crate::record::Usage) -> u64 {
    let held = usage
        .cache_read_tokens
        .saturating_add(usage.cache_creation_tokens);
    if usage.reports_cache_writes {
        held
    } else {
        held.saturating_add(usage.input_tokens)
    }
}

/// A shadow copy of the prefixes we have seen a provider build.
///
/// Entries are tiny and expire on the provider's own clock, so this is bounded
/// by how many distinct live prefixes exist at once rather than by traffic.
/// `capacity` is a backstop against a pathological client, not a working
/// limit: expired entries are swept before anything is evicted, and on
/// captured traffic the sweep alone has always been enough.
///
/// This is the data structure. [`LocalTable`] is the [`PrefixTable`] around it;
/// the two are separate because the replay harness wants the `&mut` structure
/// with no lock and no async, and the gateway wants the shared one.
pub struct ShadowTable {
    entries: HashMap<(CacheScope, u64), Entry>,
    capacity: usize,
}

/// What the provider was holding for one prefix, and over what interval.
///
/// The interval is the part that was learned. An entry used to carry only an
/// expiry, which makes "is this live" a question about the *reader's* clock
/// alone — so a table written out of order answers differently from the same
/// table written in order. That is the whole of the thirteen false warms: a
/// subagent scored before its parent left an entry the parent then read as
/// live, having probed with a timestamp from before the sibling was written.
///
/// With both ends recorded, an entry is live over `[created, expires)` and no
/// probe can find one written after the moment it is asking about. The
/// inversion stops being a bug to fix and becomes a state that cannot be
/// represented.
#[derive(Debug, Clone, Copy)]
struct Entry {
    tokens: u64,
    created_at_ms: u64,
    expires_at_ms: u64,
}

impl Entry {
    fn live_at(&self, now_ms: u64) -> bool {
        self.created_at_ms <= now_ms && now_ms < self.expires_at_ms
    }
}

impl ShadowTable {
    pub fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            capacity,
        }
    }

    /// Look for a live prefix. [`Anchors`] is already ordered longest first,
    /// so the first entry found is the best one.
    pub fn probe(&self, scope: CacheScope, anchors: &Anchors, now_ms: u64) -> Warmth {
        if anchors.is_empty() {
            return Warmth::Unmarked;
        }
        for digest in &anchors.probe {
            if let Some(entry) = self.entries.get(&(scope, *digest)) {
                if entry.live_at(now_ms) {
                    return Warmth::Warm {
                        tokens: entry.tokens,
                    };
                }
            }
        }
        Warmth::Cold
    }

    /// Record what the provider said this request's prefix was worth.
    ///
    /// `live_tokens` is what [`live_tokens`] made of the reported usage —
    /// everything the provider is now holding for this prefix, whether it found it or built
    /// it. Reading only one of the two halves records a fresh build as worth
    /// nothing, which is precisely backwards: a build is the most expensive
    /// prefix there is and the one most worth not throwing away.
    ///
    /// That sum is a property of **one** prefix: the longest one this request
    /// declared. So it is written at the tip and nowhere else, and
    /// [`Anchors::stores`] holds at most one anchor. Writing it to every
    /// breakpoint, as this used to, gave a 40k count to a system prompt worth
    /// 3k — and since a probe answers with the first live entry it finds, the
    /// next turn read that inflated figure back out and priced a switch it had
    /// no business pricing.
    ///
    /// A *fixed* tip — one on the system prompt or the tool definitions, with
    /// no message breakpoint anywhere after it — is not written at all. The sum
    /// would in fact be accurate for it, since a provider caches up to the last
    /// breakpoint and no further. But Claude Code does not send that request:
    /// it always marks a message, so in real traffic the fixed anchors are
    /// never the tip and this branch is the one nothing exercises. An entry
    /// written down a path no captured request takes is an entry whose count
    /// has never been checked against a provider's own number, and this table's
    /// whole claim is that its figures are observations rather than estimates.
    /// A probe that finds nothing else reads `Cold`, which understates the
    /// prefix — the safe direction, costing one rebuild we might have avoided
    /// rather than holding a conversation against a prefix that is not there.
    ///
    /// Anthropic reports both in `message_start`, which arrives at first token
    /// rather than at the end of the stream.
    ///
    /// `now_ms` is **when the provider said this**, not when the request
    /// arrived, and the difference is not a detail: it is both ends of the
    /// entry's live interval. Passing an arrival time here dates a prefix from
    /// before it existed, which is what a caller draining in completion order
    /// did to produce thirteen false warms. See [`Entry`].
    pub fn observe(&mut self, scope: CacheScope, anchors: &Anchors, live_tokens: u64, now_ms: u64) {
        // Nothing is cached, so recording an entry would assert warmth that
        // does not exist — the one error class this design has none of.
        if live_tokens == 0 {
            return;
        }
        for anchor in &anchors.store {
            let entry = Entry {
                tokens: live_tokens,
                created_at_ms: now_ms,
                expires_at_ms: now_ms.saturating_add(anchor.ttl_ms),
            };
            match self.entries.entry((scope, anchor.digest)) {
                // The newer observation of a prefix wins, whichever order the
                // two are applied in. A caller draining in completion order
                // hands these over out of sequence, and letting an older
                // reading overwrite a newer one would expire the entry early —
                // a false cold rather than a false warm, but still an answer
                // that depends on arrival order at the table.
                std::collections::hash_map::Entry::Occupied(mut held) => {
                    if held.get().created_at_ms <= entry.created_at_ms {
                        held.insert(entry);
                    }
                }
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(entry);
                }
            }
        }
        if self.entries.len() > self.capacity {
            self.sweep(now_ms);
        }
    }

    /// Drop everything the provider has already forgotten.
    pub fn sweep(&mut self, now_ms: u64) {
        self.entries.retain(|_, e| e.expires_at_ms > now_ms);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// The in-process [`PrefixTable`]: one pod's own view.
///
/// Correct for a single gateway and for every test, and wrong for a replica set
/// in exactly the way the trait's doc comment describes. Kept rather than
/// replaced because it is what local development and the replay harness run on,
/// and because it is the thing a Redis outage is measured against.
pub struct LocalTable {
    inner: std::sync::Mutex<ShadowTable>,
}

impl LocalTable {
    pub fn new(capacity: usize) -> Self {
        Self {
            inner: std::sync::Mutex::new(ShadowTable::new(capacity)),
        }
    }

    /// A poisoned lock means another thread panicked mid-update. The table is
    /// a cache of observations, not a ledger: the worst an inconsistent entry
    /// can do is misprice one switch, where refusing to answer at all would
    /// take down the writer. Recover and carry on.
    fn lock(&self) -> std::sync::MutexGuard<'_, ShadowTable> {
        self.inner.lock().unwrap_or_else(|held| held.into_inner())
    }
}

impl Default for LocalTable {
    fn default() -> Self {
        Self::new(DEFAULT_CAPACITY)
    }
}

#[async_trait::async_trait]
impl PrefixTable for LocalTable {
    async fn probe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        now_ms: u64,
    ) -> Result<Warmth, TableError> {
        Ok(self.lock().probe(scope, anchors, now_ms))
    }

    async fn observe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        live_tokens: u64,
        now_ms: u64,
    ) -> Result<(), TableError> {
        self.lock().observe(scope, anchors, live_tokens, now_ms);
        Ok(())
    }
}

/// Entries kept before expired ones are swept. Generous: an entry is a few
/// tens of bytes and expires on the provider's own clock, so this is a backstop
/// against a pathological client rather than a working limit.
pub const DEFAULT_CAPACITY: usize = 100_000;

/// Read a request's cache anchors.
pub fn anchors(body: &[u8], wire: Wire) -> Anchors {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return Anchors::default();
    };
    anchors_of(&value, wire)
}

/// As [`anchors`], for a caller that has already parsed the body — which the
/// routing path has, because turn detection parsed it first.
pub fn anchors_of(value: &serde_json::Value, wire: Wire) -> Anchors {
    let blocks = segments(value, wire);
    if blocks.is_empty() {
        return Anchors::default();
    }

    // One pass over the request, hashing every block in provider order.
    //
    // Two lists come out of it, and they are no longer the same list. The
    // provider *writes* only at breakpoints, but it *reads* by walking
    // backward over positions nobody ever wrote — so the places worth looking
    // and the places worth recording are different questions with different
    // answers. `Sha256::clone` copies 100-odd bytes of state, so a snapshot
    // costs nothing next to hashing the content itself.
    let mut running = Sha256::new();
    let mut positions: Vec<u64> = Vec::new();
    let mut declared: Vec<Declared> = Vec::new();
    for (index, block) in blocks.iter().enumerate() {
        if let Some(role) = block.role {
            hash_role(&mut running, role);
        }
        hash_content(&mut running, block.content);

        // A breakpoint snapshots at the block it sits on, which is not always
        // the end of the position: a run collapses several blocks into one.
        if let Some(ttl_ms) = block.ttl_ms {
            declared.push(Declared {
                anchor: Anchor {
                    digest: truncate(running.clone()),
                    ttl_ms,
                },
                position: block.position,
                fixed: block.fixed,
            });
        }
        let ends_position = blocks
            .get(index + 1)
            .is_none_or(|next| next.position != block.position);
        if ends_position {
            positions.push(truncate(running.clone()));
        }
    }

    match anchoring(wire) {
        Anchoring::Implicit => {
            // The provider holds everything it was sent, so every boundary is
            // worth looking at: the entry we want was written at whatever
            // length the conversation happened to be last turn. One thing to
            // record — the tip — and the next turn finds it by probing.
            let mut probe = positions.clone();
            probe.reverse();
            Anchors {
                store: positions
                    .last()
                    .map(|digest| Anchor {
                        digest: *digest,
                        ttl_ms: IMPLICIT_TTL_MS,
                    })
                    .into_iter()
                    .collect(),
                probe,
                longest_ttl_ms: IMPLICIT_TTL_MS,
                // No breakpoints on this wire, so none was declared.
                tip_ttl_ms: None,
            }
        }
        Anchoring::Declared => {
            // Declared, and nothing declared: the client asked for no caching,
            // so there is neither anything to find nor anything to leave.
            let Some(tip) = declared.last() else {
                return Anchors::default();
            };
            let marks: Vec<usize> = declared.iter().map(|d| d.position).collect();
            Anchors {
                probe: walkback(&positions, &marks, tip.position),
                // Only the tip carries a measurable token count, and a fixed
                // tip carries none at all — see [`ShadowTable::observe`].
                store: if tip.fixed {
                    Vec::new()
                } else {
                    vec![tip.anchor]
                },
                // Over every breakpoint, not just the stored one: the pin has
                // to outlive what the provider holds, not what we record.
                longest_ttl_ms: declared
                    .iter()
                    .map(|d| d.anchor.ttl_ms)
                    .max()
                    .unwrap_or_default(),
                // The tip's, whether or not it is recorded: a fixed tip still
                // decides what the next write costs.
                tip_ttl_ms: Some(tip.anchor.ttl_ms),
            }
        }
    }
}

/// A breakpoint the client declared, and where it fell.
#[derive(Debug, Clone, Copy)]
struct Declared {
    anchor: Anchor,
    position: usize,
    fixed: bool,
}

/// How far back the provider looks before giving up, counting the breakpoint
/// itself as the first position.
const WINDOW: usize = 20;

/// The candidates a probe walks, in the order Anthropic checks them.
///
/// From the tip breakpoint, back one position at a time for up to [`WINDOW`]
/// of them; on exhaustion, resume from the next explicit breakpoint earlier and
/// walk its own window; and so on to the front of the request. Every position
/// is a candidate, not just the declared ones, because the backward walk is
/// looking for prior *writes* and a previous turn's breakpoint sits at a
/// position this turn declares nothing at.
///
/// Longest prefix first is preserved throughout, which is what lets a probe
/// stop at the first live entry it finds: cumulative token counts make the
/// longest match the largest figure, so the first hit is also the best one.
fn walkback(positions: &[u64], marks: &[usize], tip: usize) -> Vec<u64> {
    let mut out = Vec::with_capacity(WINDOW);
    let mut seen = vec![false; positions.len()];
    let mut start = tip;
    loop {
        let low = start.saturating_sub(WINDOW - 1);
        for index in (low..=start.min(positions.len().saturating_sub(1))).rev() {
            if !std::mem::replace(&mut seen[index], true) {
                out.push(positions[index]);
            }
        }
        // Checking stops at the end of a window, or resumes from the next
        // explicit breakpoint earlier if there is one.
        match marks.iter().rev().find(|mark| **mark < low) {
            Some(earlier) => start = *earlier,
            None => return out,
        }
    }
}

/// One content block of the prefix, in the order the provider hashes it.
///
/// A block, not a message. Anthropic counts *positions* per content block with
/// runs collapsed (§3 of the design), and a message is one position only when
/// it holds one block. Counting per message undercounts: captured traffic has
/// assistant turns of `[thinking, tool_use]` and user turns of four
/// consecutive text blocks, which a per-message walk would score as one
/// position each. An undercounted walk reaches *further* back than the
/// provider's own window and reports a match at a position it has already
/// abandoned — a false warm, which is the one error class this table has none
/// of.
struct Block<'a> {
    content: Content<'a>,
    /// The run-collapsed position this block belongs to. Consecutive blocks
    /// share one when they are a run (see [`Blocks::push`]).
    position: usize,
    /// The role of the message this block opens, on its first block only.
    role: Option<&'a str>,
    /// A breakpoint declared on *this block*, with the lifetime it named.
    ///
    /// On the block, not on the message around it. An earlier version
    /// attributed a breakpoint found anywhere in a message to the message as a
    /// whole, which put the digest boundary at the end of the message — so
    /// wherever the marker was not on the final block, the digest covered bytes
    /// the provider's entry did not. Captured traffic puts it on a non-final
    /// block in 4 of 21 message breakpoints, so this was not hypothetical.
    ttl_ms: Option<u64>,
    /// This block sits in the part of the request that does not move with the
    /// conversation — tools and the system prompt.
    fixed: bool,
}

/// Blocks in provider order, assigning each to a run-collapsed position.
struct Blocks<'a> {
    out: Vec<Block<'a>>,
    position: usize,
    previous: Option<&'a str>,
}

/// The block types a consecutive run of collapses into one position (§3), so
/// that a turn with many parallel tool calls does not push the previous
/// request's entry out of the twenty-position window on its own.
const RUNS: [&str; 2] = ["tool_use", "tool_result"];

impl<'a> Blocks<'a> {
    fn new() -> Self {
        Self {
            out: Vec::new(),
            position: 0,
            previous: None,
        }
    }

    fn push(
        &mut self,
        content: Content<'a>,
        kind: Option<&'a str>,
        role: Option<&'a str>,
        ttl_ms: Option<u64>,
        fixed: bool,
    ) {
        let runs_on = matches!(kind, Some(kind) if RUNS.contains(&kind)) && kind == self.previous;
        if !self.out.is_empty() && !runs_on {
            self.position += 1;
        }
        self.previous = kind;
        self.out.push(Block {
            content,
            position: self.position,
            role,
            ttl_ms,
            fixed,
        });
    }
}

/// The `type` of a content block, which is what decides whether it runs on.
fn kind_of(value: &serde_json::Value) -> Option<&str> {
    value.get("type")?.as_str()
}

/// Split a request into the blocks the provider hashes, in its own order.
///
/// Tools, then system, then the conversation. That order is the provider's,
/// not ours, and getting it wrong would produce digests that never match
/// anything — a table that is silently always cold.
fn segments(value: &serde_json::Value, wire: Wire) -> Vec<Block<'_>> {
    let (system_key, conversation_key) = match wire {
        Wire::AnthropicMessages => ("system", "messages"),
        Wire::OpenaiResponses => ("instructions", "input"),
        Wire::GeminiGenerateContent => ("systemInstruction", "contents"),
        // Relayed and recorded, never routed: nothing we serve sends one.
        Wire::OpenaiChatCompletions => return Vec::new(),
    };

    let mut blocks = Blocks::new();

    if let Some(tools) = value.get("tools").and_then(|t| t.as_array()) {
        for tool in tools {
            blocks.push(Content::Block(tool), None, None, marker(tool), true);
        }
    }

    match value.get(system_key) {
        Some(serde_json::Value::String(text)) => {
            blocks.push(Content::Text(text), Some(TEXT), None, None, true);
        }
        Some(serde_json::Value::Array(items)) => {
            for block in items {
                blocks.push(
                    Content::Block(block),
                    kind_of(block),
                    None,
                    marker(block),
                    true,
                );
            }
        }
        _ => {}
    }

    if let Some(items) = value.get(conversation_key).and_then(|m| m.as_array()) {
        for item in items {
            let role = item.get("role").and_then(serde_json::Value::as_str);
            match item.get("content") {
                // A message whose content is a bare string carries any
                // breakpoint on the message itself, there being no block to
                // put it on.
                Some(serde_json::Value::String(text)) => {
                    blocks.push(Content::Text(text), Some(TEXT), role, marker(item), false);
                }
                Some(serde_json::Value::Array(content)) => {
                    for (index, block) in content.iter().enumerate() {
                        blocks.push(
                            Content::Block(block),
                            kind_of(block),
                            // The role opens the message, so it is hashed once,
                            // before the first block.
                            (index == 0).then_some(role).flatten(),
                            marker(block),
                            false,
                        );
                    }
                }
                // No `content` at all is still one position: an OpenAI
                // `function_call_output` carries its payload under `output`.
                _ => blocks.push(
                    Content::Block(item),
                    kind_of(item),
                    role,
                    marker(item),
                    false,
                ),
            }
        }
    }

    blocks.out
}

/// The TTL of a breakpoint declared directly on this value, if there is one.
fn marker(value: &serde_json::Value) -> Option<u64> {
    let control = value.get("cache_control")?;
    Some(ttl_of(control))
}

fn ttl_of(control: &serde_json::Value) -> u64 {
    match control.get("ttl").and_then(serde_json::Value::as_str) {
        Some("1h") => HOUR_TTL_MS,
        // Anthropic's default when a breakpoint names no TTL.
        _ => DEFAULT_TTL_MS,
    }
}

/// One content block, in the form the provider hashes it.
///
/// The two spellings exist because Claude Code uses both for the same text —
/// see [`hash_text_block`], which is where that is argued.
#[derive(Debug, Clone, Copy)]
enum Content<'a> {
    /// A block as the client sent it.
    Block(&'a serde_json::Value),
    /// A bare string standing for `{"type":"text","text":…}`.
    Text(&'a str),
}

/// Hash one block, canonicalising the spellings of a text block into one.
fn hash_content(hasher: &mut Sha256, content: Content<'_>) {
    match content {
        Content::Text(text) => hash_text_block(hasher, text),
        Content::Block(value) => match as_text_block(value) {
            Some(text) => hash_text_block(hasher, text),
            None => hash_into(hasher, value),
        },
    }
}

/// The text of a block that is *only* text, or `None` for anything richer.
///
/// Deliberately strict. A block carrying anything beyond `type` and `text` —
/// `citations`, say — is hashed as the object it is, because folding it to its
/// text would make two different blocks identical, and that is a false warm.
fn as_text_block(value: &serde_json::Value) -> Option<&str> {
    let map = value.as_object()?;
    let text = map.get("text")?.as_str()?;
    // An absent `type` is a text block: that is one of the three spellings.
    match map.get("type") {
        Some(serde_json::Value::String(kind)) if kind == TEXT => {}
        None => {}
        _ => return None,
    }
    map.keys()
        .all(|key| matches!(key.as_str(), "text" | "type" | CACHE_CONTROL_KEY))
        .then_some(text)
}

/// Write a text block in the one canonical form, whichever way it was spelled.
///
/// Claude Code sends the same text three ways, and which one it picks depends
/// on where a breakpoint is: a message it is *marking* goes out as a
/// one-element content array, `[{"text":…,"cache_control":…}]`, and the same
/// message goes out as a bare `"…"` on the next turn once the sliding
/// breakpoint has moved past it. Captured traffic has this happen to every
/// message that ever carries a breakpoint.
///
/// Hashing those as written makes the prefix through that message change when
/// nothing about the conversation did, so the entry stored at the breakpoint is
/// never found again. Anthropic does not have that problem, and the capture
/// says so rather than the documentation: on the turn after the flip they
/// reported `cache_read` equal, to the token, to what the previous turn wrote
/// at that very breakpoint. They canonicalise; matching them is not a liberty.
///
/// The bytes are exactly what [`hash_into`] writes for
/// `{"text":…,"type":"text"}` — `serde_json` orders map keys and `text` sorts
/// before `type` — so a block already spelled that way hashes as it always did.
/// That is what keeps the system-prompt anchors, the only ones in the table
/// today, at the digests they already have.
fn hash_text_block(hasher: &mut Sha256, text: &str) {
    hasher.update(b"{");
    hash_key(hasher, "text");
    hash_str(hasher, text);
    hash_key(hasher, "type");
    hash_str(hasher, TEXT);
    hasher.update(b"}");
}

/// The role of the message a block came from, hashed before its first block.
///
/// Per-block hashing would otherwise drop it, and a conversation is not the
/// same conversation with the speakers swapped: without this, one turn's
/// `user: "ok"` and the next turn's `assistant: "ok"` hash alike, and two
/// conversations that differ only in who said what collide. A false warm.
fn hash_role(hasher: &mut Sha256, role: &str) {
    hasher.update(b"r");
    hasher.update((role.len() as u64).to_le_bytes());
    hasher.update(role.as_bytes());
}

fn hash_key(hasher: &mut Sha256, key: &str) {
    hasher.update((key.len() as u64).to_le_bytes());
    hasher.update(key.as_bytes());
}

fn hash_str(hasher: &mut Sha256, value: &str) {
    // Length-prefixed so `["ab","c"]` and `["a","bc"]` differ.
    hasher.update(b"s");
    hasher.update((value.len() as u64).to_le_bytes());
    hasher.update(value.as_bytes());
}

/// Feed one value to the hasher in a canonical form, skipping `cache_control`.
///
/// Stripping the marker is the point. Claude Code moves its two sliding
/// breakpoints forward every turn, so the *same* system block is marked on one
/// request and not the next. Hashing the marker along with the content would
/// make those two blocks different blocks, and every turn would look cold.
///
/// Stripping it is necessary and *not* sufficient: the block's own shape moves
/// with the marker too. See [`hash_text_block`].
///
/// Nothing is allocated: this walks the parsed value and writes into the
/// hasher directly, rather than re-serialising a stripped copy of a body that
/// is routinely 150KB.
fn hash_into(hasher: &mut Sha256, value: &serde_json::Value) {
    match value {
        serde_json::Value::Null => hasher.update(b"n"),
        serde_json::Value::Bool(b) => hasher.update(if *b { b"t" } else { b"f" }),
        serde_json::Value::Number(n) => {
            hasher.update(b"#");
            hasher.update(n.to_string().as_bytes());
        }
        serde_json::Value::String(s) => hash_str(hasher, s),
        serde_json::Value::Array(items) => {
            hasher.update(b"[");
            for item in items {
                hash_into(hasher, item);
            }
            hasher.update(b"]");
        }
        serde_json::Value::Object(map) => {
            hasher.update(b"{");
            // serde_json's default map is ordered, so a re-serialised body
            // hashes the same as the one it came from.
            for (key, child) in map {
                if key == CACHE_CONTROL_KEY {
                    continue;
                }
                hash_key(hasher, key);
                hash_into(hasher, child);
            }
            hasher.update(b"}");
        }
    }
}

/// Sixty-four bits of a SHA-256, which is what an entry stores.
///
/// A collision would report a prefix warm that is not — the expensive
/// direction — so the number is worth stating: at ten thousand live prefixes
/// the chance of any collision is about one in 10^11, and a colliding pair
/// would additionally have to share a model to be looked up together.
fn truncate(hasher: Sha256) -> u64 {
    let digest = hasher.finalize();
    u64::from_le_bytes(digest[..8].try_into().unwrap_or([0; 8]))
}

const CACHE_CONTROL_KEY: &str = "cache_control";
/// The one block type that has more than one spelling — see
/// [`hash_text_block`].
const TEXT: &str = "text";

/// Anthropic's default breakpoint lifetime.
const DEFAULT_TTL_MS: u64 = 5 * 60 * 1000;
const HOUR_TTL_MS: u64 = 60 * 60 * 1000;
/// OpenAI reports `prompt_cache_retention: 24h` on real responses. Long enough
/// that cold seams — the moments a switch is free — barely exist on that wire.
const IMPLICIT_TTL_MS: u64 = 24 * 60 * 60 * 1000;

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60 * 1000;

    /// The common case: one organization, one provider, one model.
    ///
    /// Spelled out rather than imported so a test that wants two tenants can
    /// just pass another string.
    const TENANT: &str = "org_test";

    fn scope(upstream_model: &str) -> CacheScope {
        CacheScope::new(TENANT, "anthropic", upstream_model)
    }

    fn anth(body: &str) -> Anchors {
        anchors(body.as_bytes(), Wire::AnthropicMessages)
    }

    /// A Claude Code request, trimmed: three system blocks with the breakpoint
    /// on the second, and two sliding breakpoints on the message tail.
    fn claude_code(ask: &str, mark_tail: bool) -> String {
        let tail_marker = if mark_tail {
            r#","cache_control":{"type":"ephemeral"}"#
        } else {
            ""
        };
        format!(
            r#"{{"model":"claude-opus-5",
                "tools":[{{"name":"bash","input_schema":{{"type":"object"}}}}],
                "system":[
                  {{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.263;"}},
                  {{"type":"text","text":"You are Claude Code.","cache_control":{{"type":"ephemeral"}}}},
                  {{"type":"text","text":"Session context."}}],
                "messages":[
                  {{"role":"user","content":[{{"type":"text","text":"{ask}"{tail_marker}}}]}}]}}"#
        )
    }

    // --- what gets hashed -------------------------------------------------

    /// The whole reason the marker is stripped before hashing. Claude Code
    /// walks its sliding breakpoints forward every turn, so the same system
    /// block is marked on one request and unmarked on the next. Hashing the
    /// marker with the content would make those two different blocks, and
    /// every single turn would read cold.
    ///
    /// **Do not delete the `cache_control` skip in `hash_into` to make some
    /// other test pass.** This is the one asserting it, and the failure it
    /// prevents is silent: the table keeps answering, it just answers `Cold`
    /// for every request forever, and the only symptom is a bill.
    #[test]
    fn moving_a_breakpoint_does_not_change_the_prefix_it_covers() {
        let marked = anth(&claude_code("hello", true));
        let unmarked = anth(&claude_code("hello", false));
        // Marking the tail adds a candidate at the tail's own position; every
        // position both requests reach has to hash identically, because the
        // content there is byte-for-byte the same.
        assert!(
            marked.probe.ends_with(&unmarked.probe),
            "the content is identical; only the marker moved\n \
             marked:   {:?}\n unmarked: {:?}",
            marked.probe,
            unmarked.probe,
        );
    }

    /// The second half of the same problem, and the one that is *not* fixed by
    /// stripping the marker — found in captured traffic rather than predicted.
    ///
    /// Claude Code spells a message's content two ways depending on where the
    /// sliding breakpoint is. A message it is marking goes out as a
    /// one-element content array; once the breakpoint moves past it, the same
    /// message goes out as a bare string. Hashing those as written changes the
    /// prefix through that message when nothing about the conversation did,
    /// and the entry stored at that breakpoint is never found again.
    ///
    /// Anthropic canonicalises them — on the turn after a flip they reported
    /// `cache_read` equal, to the token, to what the previous turn wrote at
    /// that very breakpoint. See [`hash_text_block`].
    #[test]
    fn the_two_spellings_of_a_text_block_hash_alike() {
        // Turn N: the sliding breakpoint is on this message, so Claude Code
        // sends it as a one-element content array carrying the marker.
        let marking = anth(
            r#"{"system":"s","messages":[
                 {"role":"user","content":[{"text":"hi","cache_control":{"type":"ephemeral"}}]}]}"#,
        );
        // Turn N+1: the breakpoint has moved on, and the very same message
        // goes out as a bare string instead.
        let moved_on = anth(
            r#"{"system":"s","messages":[
                 {"role":"user","content":"hi"},
                 {"role":"assistant","content":[{"type":"text","text":"ok","cache_control":{"type":"ephemeral"}}]}]}"#,
        );
        assert!(
            moved_on.probe.contains(&marking.probe[0]),
            "turn N+1 has to be able to find what turn N left at that breakpoint\n \
             stored: {:?}\n candidates: {:?}",
            marking.probe[0],
            moved_on.probe,
        );
    }

    /// The same canonicalisation stated directly: the spelling of a text block
    /// is not part of what it says. Three spellings, one prefix.
    ///
    /// The untyped one is the load-bearing case. A bare string and a `{"type":
    /// "text"}` block already agree by coincidence — `serde_json` orders object
    /// keys alphabetically, so `text` precedes `type` and the generic encoding
    /// lands on the canonical bytes by itself. Claude Code's untyped block does
    /// not, and it is the one it sends.
    #[test]
    fn a_text_block_hashes_the_same_however_it_is_spelled() {
        // A trailing marked message, so each variant has a tip to walk back
        // from and the position under test is behind it.
        let said = |content: &str| {
            anth(&format!(
                r#"{{"system":"s","messages":[{{"role":"user","content":{content}}},
                     {{"role":"user","content":[{{"type":"text","text":"go","cache_control":{{}}}}]}}]}}"#
            ))
        };
        let bare = said(r#""hi""#);
        let typed = said(r#"[{"type":"text","text":"hi"}]"#);
        let untyped = said(r#"[{"text":"hi"}]"#);

        assert_eq!(bare.probe, typed.probe);
        assert_eq!(
            bare.probe, untyped.probe,
            "a text block with no `type` is still a text block"
        );
    }

    /// The limit of that canonicalisation, and why it is written strictly. A
    /// block carrying anything beyond `type` and `text` is hashed as the object
    /// it is: folding it to its text would make two blocks that differ
    /// identical, which is a false warm rather than a missed saving.
    #[test]
    fn a_block_that_is_more_than_its_text_is_not_folded_into_it() {
        let plain = anth(r#"{"system":[{"type":"text","text":"hi","cache_control":{}}]}"#);
        let richer =
            anth(r#"{"system":[{"type":"text","text":"hi","citations":[1],"cache_control":{}}]}"#);
        assert_ne!(plain.probe, richer.probe);
    }

    /// Per-block hashing drops the message wrapper, and with it the role, so
    /// the role is hashed back in ahead of each message's first block. Without
    /// that, a conversation is the same conversation with the speakers
    /// swapped — two different histories, one digest, a false warm.
    #[test]
    fn who_said_what_is_part_of_the_prefix() {
        let one = anth(
            r#"{"system":"s","messages":[{"role":"user","content":"a"},
                                         {"role":"assistant","content":"b"},
                                         {"role":"user","content":"c","cache_control":{}}]}"#,
        );
        let swapped = anth(
            r#"{"system":"s","messages":[{"role":"assistant","content":"a"},
                                         {"role":"user","content":"b"},
                                         {"role":"user","content":"c","cache_control":{}}]}"#,
        );
        assert_ne!(one.probe, swapped.probe);
    }

    #[test]
    fn changing_the_content_changes_the_prefix() {
        let base = claude_code("hello", true);
        assert_ne!(
            anth(&base).probe,
            anth(&base.replace("You are Claude Code.", "You are something else.")).probe,
        );
    }

    /// Typing a new ask moves the tip and nothing before it.
    ///
    /// This used to assert that the whole probe was unchanged, which was true
    /// only because message breakpoints were dropped: the sole anchor sat in
    /// the system prompt, ahead of anything the user typed. Now the tip covers
    /// the ask and so moves with it, while every earlier position — the tools
    /// and the system prompt, which is where the bulk of the prefix is —
    /// hashes exactly as before.
    #[test]
    fn a_new_ask_moves_the_tip_and_nothing_behind_it() {
        let hello = anth(&claude_code("hello", true));
        let other = anth(&claude_code("something else entirely", true));
        assert_ne!(
            hello.digests()[0],
            other.digests()[0],
            "the tip covers the ask, so a new ask is a new prefix"
        );
        assert_eq!(
            hello.digests()[1..],
            other.digests()[1..],
            "and everything ahead of it is untouched"
        );
    }

    /// A prefix is an ordered thing, and a hasher fed unframed strings cannot
    /// tell where one ended.
    #[test]
    fn adjacent_segments_cannot_be_confused_for_one_another() {
        let a = anth(r#"{"system":[{"type":"text","text":"ab","cache_control":{}}]}"#);
        let b = anth(
            r#"{"system":[{"type":"text","text":"a"},{"type":"text","text":"b","cache_control":{}}]}"#,
        );
        assert_ne!(a.probe, b.probe);
    }

    #[test]
    fn the_tools_block_is_part_of_the_prefix() {
        let with = anth(&claude_code("hello", false));
        let without = anth(&claude_code("hello", false).replace(
            r#""tools":[{"name":"bash","input_schema":{"type":"object"}}],"#,
            "",
        ));
        assert_ne!(
            with.probe, without.probe,
            "the provider hashes tools first; a tool change invalidates everything after it"
        );
    }

    // --- which boundaries are anchors -------------------------------------

    /// Probe and store stopped being the same list.
    ///
    /// The provider *writes* only at breakpoints, but it *reads* by walking
    /// backward over positions nobody declared anything at — so there is one
    /// thing to record and a window's worth of places to look for it. The old
    /// code kept the two fixed system breakpoints for both jobs.
    #[test]
    fn every_position_is_a_probe_candidate_and_only_the_tip_is_stored() {
        let anchors = anth(&claude_code("hello", true));
        assert_eq!(
            anchors.probe_len(),
            5,
            "one tool, three system blocks and the marked ask"
        );
        assert_eq!(anchors.store.len(), 1, "the tip, and only the tip");
        assert_eq!(
            anchors.store[0].digest, anchors.probe[0],
            "the tip is the longest prefix, so it is what a probe finds first"
        );
    }

    /// Not dead code: it is what keeps a client that marks only the
    /// conversation tail from being invisible to the table.
    #[test]
    fn a_client_that_marks_only_the_tail_is_still_anchored() {
        let anchors = anth(
            r#"{"system":"plain",
                "messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]}]}"#,
        );
        assert_eq!(
            anchors.probe_len(),
            2,
            "the marked ask, and the system ahead of it"
        );
        assert_eq!(anchors.store.len(), 1);
    }

    // --- positions, which is not the same as messages ----------------------

    /// §4.5's table, as assertions. Anthropic counts a position per content
    /// block and collapses only consecutive runs of `tool_use` and of
    /// `tool_result`, so a per-message walk undercounts — and an undercounted
    /// walk reaches further back than the provider's own window, reporting a
    /// match at a position it has already abandoned.
    #[test]
    fn a_run_of_tool_uses_is_one_position_and_a_mixed_message_is_several() {
        // Three parallel tool calls in one assistant turn: one position, so a
        // turn that makes many of them does not blow the window on its own.
        let run = anth(
            r#"{"system":"s","messages":[
                 {"role":"assistant","content":[{"type":"tool_use","id":"a"},
                                                {"type":"tool_use","id":"b"},
                                                {"type":"tool_use","id":"c"}]},
                 {"role":"user","content":[{"type":"text","text":"go","cache_control":{}}]}]}"#,
        );
        assert_eq!(
            run.probe_len(),
            3,
            "system, the whole tool_use run, the ask"
        );

        // The shape Claude Code actually sends, which §4.5's table misnames:
        // thinking then tool_use, and they do not collapse into each other.
        let mixed = anth(
            r#"{"system":"s","messages":[
                 {"role":"assistant","content":[{"type":"thinking","thinking":"x"},
                                                {"type":"tool_use","id":"a"}]},
                 {"role":"user","content":[{"type":"text","text":"go","cache_control":{}}]}]}"#,
        );
        assert_eq!(mixed.probe_len(), 4, "system, thinking, tool_use, the ask");
    }

    /// A run collapses across the message boundary too, because the provider
    /// counts one flat sequence of content blocks rather than messages.
    #[test]
    fn a_run_collapses_across_messages() {
        let split = anth(
            r#"{"system":"s","messages":[
                 {"role":"user","content":[{"type":"tool_result","id":"a"}]},
                 {"role":"user","content":[{"type":"tool_result","id":"b"},
                                           {"type":"text","text":"go","cache_control":{}}]}]}"#,
        );
        assert_eq!(
            split.probe_len(),
            3,
            "system, both tool_results as one position, the ask"
        );
    }

    /// The window is finite and that is the point: a position further back
    /// than the provider looks must read cold even when an entry is sitting
    /// there, or the table claims a prefix Anthropic has already given up on.
    /// A false warm holds a conversation on an expensive model against a
    /// prefix that is not there.
    #[test]
    fn a_position_past_the_window_is_not_a_candidate() {
        // A long conversation with a single breakpoint at the tip, so there is
        // no earlier breakpoint for the walk to resume from.
        let turns: String = (0..40)
            .map(|i| format!(r#"{{"role":"user","content":"turn {i}"}},"#))
            .collect();
        let body = format!(
            r#"{{"system":"s","messages":[{turns}
                 {{"role":"user","content":[{{"type":"text","text":"now","cache_control":{{}}}}]}}]}}"#
        );
        let anchors = anth(&body);
        assert_eq!(
            anchors.probe_len(),
            WINDOW,
            "the tip and nineteen positions behind it, and no further"
        );

        // The very first position exists and is live, and must not be found.
        let front = anth(r#"{"system":"s"}"#);
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &front, 10_000, 0);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Cold,
            "41 positions back is outside the walk, entry or no entry"
        );
    }

    /// And the resumption rule that keeps the window from being the whole
    /// story: on exhausting one window the provider picks up at the next
    /// explicit breakpoint earlier. Claude Code's fixed system pair is exactly
    /// that, which is why a long conversation still reports its system prefix.
    #[test]
    fn an_earlier_breakpoint_resumes_the_walk_past_the_window() {
        let turns: String = (0..40)
            .map(|i| format!(r#"{{"role":"user","content":"turn {i}"}},"#))
            .collect();
        let body = format!(
            r#"{{"system":[{{"type":"text","text":"fixed","cache_control":{{}}}}],
                 "messages":[{turns}
                   {{"role":"user","content":[{{"type":"text","text":"now","cache_control":{{}}}}]}}]}}"#
        );
        let anchors = anth(&body);
        assert!(
            anchors.probe_len() > WINDOW,
            "the tip's window, then the system breakpoint's own: {}",
            anchors.probe_len()
        );
        // The system prefix is reachable again, so a long-running session can
        // still be told what its shared preamble is worth.
        let system_only = anth(r#"{"system":[{"type":"text","text":"fixed","cache_control":{}}]}"#);
        assert!(
            anchors.probe.contains(&system_only.probe[0]),
            "the walk resumed at the fixed breakpoint"
        );
    }

    #[test]
    fn a_request_with_no_conversation_and_no_markers_anchors_nothing() {
        assert!(anth(r#"{"model":"claude-opus-5"}"#).is_empty());
        assert!(anth("not json").is_empty());
    }

    /// The mistake a corpus replay caught, and the only one that has ever
    /// produced a false "warm" here. A full Anthropic conversation that
    /// declares no breakpoints is not talking to an implicit cache — it is
    /// declining to cache — so treating the absence of markers as "the
    /// provider keeps everything" writes entries for prefixes Anthropic holds
    /// nothing for.
    #[test]
    fn an_unmarked_anthropic_conversation_caches_nothing_rather_than_everything() {
        let anchors = anth(
            r#"{"model":"claude-opus-5","system":"you are helpful",
                "messages":[{"role":"user","content":"one"},
                            {"role":"assistant","content":"two"},
                            {"role":"user","content":"three"}]}"#,
        );
        assert!(anchors.is_empty());

        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 40_000, 0);
        assert!(
            table.is_empty(),
            "nothing was cached, so nothing is recorded"
        );
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Unmarked
        );
    }

    /// An implicit-cache provider holds everything it was sent, so there is
    /// one thing to record and a whole conversation of boundaries to look for
    /// it at — the entry we want was written at whatever length last turn was.
    #[test]
    fn an_unmarked_request_probes_every_boundary_and_records_only_the_tip() {
        let anchors = anchors(
            br#"{"input":[{"role":"user","content":"one"},
                          {"type":"function_call_output","output":"two"},
                          {"role":"user","content":"three"}]}"#,
            Wire::OpenaiResponses,
        );
        assert_eq!(anchors.probe_len(), 3);
        assert_eq!(anchors.store.len(), 1);
        assert_eq!(
            anchors.store[0].digest, anchors.probe[0],
            "the tip is the longest prefix, so it is what a probe finds first"
        );
        assert_eq!(anchors.store[0].ttl_ms, IMPLICIT_TTL_MS);
    }

    /// The point of probing longest-first: the next turn appends to this one,
    /// so what it finds is the prefix this turn left behind.
    #[test]
    fn the_next_turn_finds_what_this_one_stored() {
        let first = anchors(
            br#"{"input":[{"role":"user","content":"one"}]}"#,
            Wire::OpenaiResponses,
        );
        let second = anchors(
            br#"{"input":[{"role":"user","content":"one"},
                          {"type":"function_call_output","output":"two"}]}"#,
            Wire::OpenaiResponses,
        );
        let mut table = ShadowTable::new(64);
        table.observe(
            CacheScope::new(TENANT, "openai", "gpt-5.3"),
            &first,
            12_000,
            0,
        );
        assert_eq!(
            table.probe(
                CacheScope::new(TENANT, "openai", "gpt-5.3"),
                &second,
                MINUTE
            ),
            Warmth::Warm { tokens: 12_000 }
        );
    }

    /// What a stored anchor is worth, from a real turn of each shape.
    ///
    /// Both rows are from the 2026-09-11 spool, both on `/v1/responses`, and
    /// the difference between them is only how the upstream chose to report:
    /// OpenAI splits the prefix into read and written, grok reports the part it
    /// read and says nothing about the rest. The prefix the provider holds is
    /// the same thing in both cases — everything it was sent — so the figure we
    /// record has to be the same function of the two.
    /// A turn from an upstream that accounts for its cache writes.
    fn accounted(read: u64, creation: u64, new: u64) -> crate::record::Usage {
        crate::record::Usage {
            cache_read_tokens: read,
            cache_creation_tokens: creation,
            input_tokens: new,
            reports_cache_writes: true,
            ..Default::default()
        }
    }

    /// A turn from one that reports only what it read.
    fn silent(read: u64, creation: u64, new: u64) -> crate::record::Usage {
        crate::record::Usage {
            reports_cache_writes: false,
            ..accounted(read, creation, new)
        }
    }

    /// Every case here is a real turn from the 2026-09-11 spool, and every
    /// expected value is checked against what the *next* turn of that same
    /// session reported reading back from cache. That is the only independent
    /// witness to what an upstream was holding.
    #[test]
    fn a_silent_upstream_is_holding_everything_it_was_sent() {
        // grok-4.6 on /v1/responses. Recording the two counts alone calls a
        // 33,084-token prefix 128 tokens; the next turn read 33,024 -- 258 x
        // 128, the same prefix rounded down to grok's cache granularity.
        assert_eq!(live_tokens(&silent(128, 0, 32_956)), 33_084);
        // muse-spark-1.3, first turn of a session. Nothing hit yet, so both
        // counts are zero and `observe` drops the entry entirely -- for a
        // prefix the next turn read 32,497 of.
        assert_eq!(live_tokens(&silent(0, 0, 32_539)), 32_539);
        // mimo-v2.5-pro and glm-5.3, both on /v1/messages. The *declared* wire,
        // so an `Anchoring`-keyed rule leaves both of these wrong: the next
        // turns read 28,416 and 27,119 against the 0 and 50 we would record.
        assert_eq!(live_tokens(&silent(0, 0, 28_458)), 28_458);
        assert_eq!(live_tokens(&silent(50, 0, 27_070)), 27_120);
    }

    /// The other half, and the reason this cannot be unconditional. When the
    /// upstream does account for its writes the two counts are already the
    /// whole answer, to the token -- adding `input_tokens` would overstate
    /// every one of these by its three genuinely-new tokens.
    #[test]
    fn an_accounted_upstream_is_worth_exactly_what_it_reported() {
        // gpt-5.6-sol, three consecutive turns. Each recorded value is the next
        // turn's reported read, exactly: 26,903 -> 29,687 -> 44,869.
        assert_eq!(live_tokens(&accounted(26_881, 22, 3)), 26_903);
        assert_eq!(live_tokens(&accounted(26_903, 2_784, 3)), 29_687);
        assert_eq!(live_tokens(&accounted(29_687, 15_182, 3)), 44_869);
        // Anthropic's own shape always carries the write count, so a declared
        // breakpoint's prefix still stops at the breakpoint and the tail after
        // it stays uncounted.
        assert_eq!(live_tokens(&accounted(80_000, 5_000, 1_200)), 85_000);
    }

    // --- the table --------------------------------------------------------

    #[test]
    fn a_prefix_the_provider_built_reads_warm_next_turn() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, 0),
            Warmth::Cold
        );

        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Warm { tokens: 41_928 }
        );
    }

    /// The property a session timer cannot represent at all: routing away
    /// leaves the old model's entry live, so a switch back inside the TTL is
    /// free rather than a rebuild. Both reference routers store the model *on*
    /// a per-conversation pin, which can hold exactly one.
    #[test]
    fn the_model_is_part_of_the_key_so_both_entries_stay_live() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);

        assert_eq!(
            table.probe(scope("claude-sonnet-5"), &anchors, MINUTE),
            Warmth::Cold,
            "the other model has built nothing, so moving there costs a rebuild"
        );
        table.observe(scope("claude-sonnet-5"), &anchors, 41_928, MINUTE);
        assert!(table
            .probe(scope("claude-opus-5"), &anchors, 2 * MINUTE)
            .is_warm());
        assert!(table
            .probe(scope("claude-sonnet-5"), &anchors, 2 * MINUTE)
            .is_warm());
    }

    /// The thirteen false warms, reduced to three lines.
    ///
    /// On the cluster the writer drained in *completion* order while both sides
    /// stamped the request's arrival, so a subagent received at 10s and
    /// answered at 13s was scored before its parent, which arrived at 0 and ran
    /// for 20. The parent then probed with its own earlier timestamp and found
    /// the sibling's entry live — warm on a prefix built by a request that, from
    /// its point of view, had not happened yet.
    ///
    /// An entry is live over an interval, not merely until an expiry. Without
    /// the lower bound the answer depends on the order the table happens to be
    /// written in, which is exactly the property that broke.
    #[test]
    fn a_probe_cannot_find_an_entry_written_after_it() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 13 * MINUTE);

        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, 0),
            Warmth::Cold,
            "the entry did not exist yet at the moment being asked about"
        );
        assert!(
            table
                .probe(scope("claude-opus-5"), &anchors, 14 * MINUTE)
                .is_warm(),
            "and it is plainly live a minute after it was written"
        );
    }

    /// The same order-independence on the writing side. A caller draining in
    /// completion order hands observations over out of sequence, and an older
    /// reading overwriting a newer one would expire the entry early.
    #[test]
    fn an_older_observation_does_not_overwrite_a_newer_one() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);

        table.observe(scope("claude-opus-5"), &anchors, 41_928, 10 * MINUTE);
        // A request that reached the provider earlier, scored afterwards.
        table.observe(scope("claude-opus-5"), &anchors, 30_000, 2 * MINUTE);

        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, 12 * MINUTE),
            Warmth::Warm { tokens: 41_928 },
            "the later reading is the current one, whichever order they arrive in"
        );
    }

    #[test]
    fn an_entry_stops_being_warm_when_the_provider_forgets_it() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);

        assert!(table
            .probe(scope("claude-opus-5"), &anchors, 4 * MINUTE)
            .is_warm());
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, 6 * MINUTE),
            Warmth::Cold,
            "five minutes is the default breakpoint lifetime"
        );
    }

    /// Captured Claude Code traffic marks every breakpoint `1h`, so this is
    /// the common case rather than the exotic one the name suggests.
    #[test]
    fn an_hour_breakpoint_outlives_a_five_minute_one() {
        let anchors = anth(&claude_code("hello", true).replace(
            r#""cache_control":{"type":"ephemeral"}"#,
            r#""cache_control":{"type":"ephemeral","ttl":"1h"}"#,
        ));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);
        assert!(table
            .probe(scope("claude-opus-5"), &anchors, 30 * MINUTE)
            .is_warm());
    }

    /// What a call's new tokens cost to write is decided by the breakpoint they
    /// land under, which is the last one -- not the longest-lived. A body
    /// marking its system prompt for an hour and its last message for five
    /// minutes holds an hour's worth of prefix and writes at five.
    #[test]
    fn the_last_breakpoint_decides_the_write_ttl_not_the_longest() {
        let mixed = anth(&claude_code("hello", true).replacen(
            r#""cache_control":{"type":"ephemeral"}"#,
            r#""cache_control":{"type":"ephemeral","ttl":"1h"}"#,
            1,
        ));
        assert_eq!(
            mixed.longest_ttl_ms(),
            HOUR_TTL_MS,
            "the system block, for the pin"
        );
        assert_eq!(
            mixed.declared_tip_ttl_ms(),
            Some(DEFAULT_TTL_MS),
            "the message, for the write"
        );

        let hour = anth(&claude_code("hello", true).replace(
            r#""cache_control":{"type":"ephemeral"}"#,
            r#""cache_control":{"type":"ephemeral","ttl":"1h"}"#,
        ));
        assert_eq!(hour.declared_tip_ttl_ms(), Some(HOUR_TTL_MS));
    }

    /// A wire with no breakpoints declares no TTL, and says so rather than
    /// passing off the provider's day-long retention as one.
    #[test]
    fn an_implicit_caching_wire_declares_no_write_ttl() {
        let value: serde_json::Value = serde_json::from_str(
            r#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hello"}]}]}"#,
        )
        .unwrap();
        let anchors = anchors_of(&value, Wire::OpenaiResponses);
        assert_eq!(anchors.longest_ttl_ms(), IMPLICIT_TTL_MS);
        assert_eq!(anchors.declared_tip_ttl_ms(), None);
    }

    // --- the count, and which anchor carries it ----------------------------

    /// §5.4: one entry, at the tip, carrying the one figure the response hands
    /// us exactly. `cache_read + cache_creation` is the prefix length through
    /// the *last* breakpoint in the request, so it describes the tip and
    /// nothing else — which is the whole of what changed here. It used to be
    /// written identically to every anchor, where it was an over-count
    /// everywhere it landed.
    #[test]
    fn the_tip_carries_the_count_the_response_reported() {
        let anchors = anth(&claude_code("hello", true));
        let (cache_read, cache_creation) = (48_560, 776);
        let mut table = ShadowTable::new(64);
        table.observe(
            scope("claude-opus-5"),
            &anchors,
            cache_read + cache_creation,
            0,
        );
        assert_eq!(table.len(), 1, "one key, because one anchor is measurable");
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Warm { tokens: 49_336 },
        );
    }

    /// §4.4: the fixed system/tools anchor is never the end of what
    /// `cache_read + cache_creation` measures — that always runs through the
    /// last *message* breakpoint — so on the only requests where it could be
    /// the tip, there is no figure for it and none is invented.
    ///
    /// Writing nothing under-states the prefix, and that is the safe
    /// direction: a false cold costs one rebuild we might have avoided, a
    /// false warm holds a conversation on an expensive model against a prefix
    /// that is not there. It is a real loss of coverage against the old
    /// behaviour, and deliberate — the old figure for that anchor was not a
    /// smaller number than the truth, it was an unrelated one.
    #[test]
    fn a_fixed_tip_is_left_unwritten_rather_than_estimated() {
        // No message breakpoint, so the tip is the marked system block.
        let anchors = anth(&claude_code("hello", false));
        assert!(
            !anchors.probe.is_empty(),
            "there is still somewhere to look"
        );
        assert!(anchors.store.is_empty(), "and nothing measurable to record");

        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);
        assert!(table.is_empty());
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Cold,
            "cold under-states the prefix, which is the direction to be wrong in"
        );
    }

    /// The count is a property of the key, so two writers agree on it by
    /// construction and `WRITE_NEWER`'s remaining job is only to keep an older
    /// reading from expiring an entry early. Before this change they did not
    /// agree: a fresh session's 15k overwrote a long session's 200k the moment
    /// it was a millisecond newer, and the next downgrade was priced against
    /// somebody else's conversation length.
    #[test]
    fn two_sessions_at_one_prefix_agree_on_what_it_is_worth() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 49_336, 0);
        // A second session reaching the same prefix reports the same figure,
        // because the figure is the length of that prefix.
        table.observe(scope("claude-opus-5"), &anchors, 49_336, MINUTE);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, 2 * MINUTE),
            Warmth::Warm { tokens: 49_336 },
        );
    }

    /// Recording a fresh build as worth nothing is precisely backwards: a
    /// build is the most expensive prefix there is, and the one most worth
    /// keeping.
    #[test]
    fn a_cache_write_counts_as_much_as_a_read() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        // The shape of a cold first turn: nothing read, 41,928 built.
        let (cache_read, cache_creation) = (0, 41_928);
        table.observe(
            scope("claude-opus-5"),
            &anchors,
            cache_read + cache_creation,
            0,
        );
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Warm { tokens: 41_928 }
        );
    }

    /// The one error class this design has none of, and the one the timers are
    /// full of. A response that reported no caching at all must not leave an
    /// entry behind claiming otherwise.
    #[test]
    fn a_response_that_cached_nothing_leaves_nothing_behind() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 0, 0);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &anchors, MINUTE),
            Warmth::Cold
        );
        assert!(table.is_empty());
    }

    #[test]
    fn a_request_that_can_neither_read_nor_write_says_so() {
        let table = ShadowTable::new(64);
        assert_eq!(
            table.probe(scope("claude-opus-5"), &Anchors::default(), 0),
            Warmth::Unmarked,
            "different from cold: there is nothing to learn and nothing to lose"
        );
    }

    #[test]
    fn expired_entries_are_swept_rather_than_accumulated() {
        let mut table = ShadowTable::new(64);
        for i in 0..10 {
            // Vary the system prompt: that is what the anchor covers, so this
            // is what makes ten conversations rather than one.
            let body = claude_code("hello", true).replace(
                "You are Claude Code.",
                &format!("You are Claude Code, run {i}."),
            );
            table.observe(scope("claude-opus-5"), &anth(&body), 1_000, 0);
        }
        assert_eq!(table.len(), 10);
        table.sweep(6 * MINUTE);
        assert!(table.is_empty());
    }

    // --- whose cache ------------------------------------------------------

    /// The boundary this key exists to hold. Claude Code's system prompt is
    /// byte-identical for every developer on a client version, and it is
    /// exactly the block the anchor sits on — so without a tenant every
    /// customer of a hosted gateway would read warm off the first one's
    /// entries, on their very first turn, for a cache their workspace holds
    /// nothing in.
    #[test]
    fn one_tenant_never_reads_anothers_cache() {
        let anchors = anth(&claude_code("hello", true));
        let (acme, globex) = (
            CacheScope::new("acme", "anthropic", "claude-opus-5"),
            CacheScope::new("globex", "anthropic", "claude-opus-5"),
        );

        let mut table = ShadowTable::new(64);
        table.observe(acme, &anchors, 41_928, 0);

        assert!(table.probe(acme, &anchors, MINUTE).is_warm());
        assert_eq!(
            table.probe(globex, &anchors, MINUTE),
            Warmth::Cold,
            "identical prefix, different account: nothing of theirs is cached"
        );
    }

    /// And the other direction, which is just as load-bearing: developers on
    /// one team share a workspace, so they share a cache. Partitioning finer
    /// than the credential-owning account throws away most of the saving, and
    /// does it silently — a false cold is indistinguishable from a cold.
    #[test]
    fn developers_inside_one_tenant_share_it() {
        let anchors = anth(&claude_code("hello", true));
        let team = CacheScope::new("acme", "anthropic", "claude-opus-5");

        let mut table = ShadowTable::new(64);
        // One developer's turn...
        table.observe(team, &anchors, 41_928, 0);
        // ...pays for their colleague's.
        assert!(table.probe(team, &anchors, MINUTE).is_warm());
    }

    /// The same model name on two hosts is two different caches. This is why
    /// the key is built from `Resolved` and not from what the client asked
    /// for: `glm-5.2` is a name several providers answer to.
    #[test]
    fn the_same_model_on_two_providers_is_two_caches() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(
            CacheScope::new("acme", "zai", "glm-5.2"),
            &anchors,
            41_928,
            0,
        );
        assert_eq!(
            table.probe(
                CacheScope::new("acme", "openrouter", "glm-5.2"),
                &anchors,
                MINUTE
            ),
            Warmth::Cold
        );
    }

    /// A config edit that re-points `upstream_id` must not leave entries live
    /// against a cache that no longer exists — the false-warm direction, and
    /// the one that fails silently.
    #[test]
    fn renaming_the_upstream_model_invalidates_what_was_recorded_for_the_old_one() {
        let anchors = anth(&claude_code("hello", true));
        let mut table = ShadowTable::new(64);
        table.observe(
            CacheScope::new("acme", "bedrock", "us.anthropic.claude-opus-5"),
            &anchors,
            41_928,
            0,
        );
        assert_eq!(
            table.probe(
                CacheScope::new(
                    "acme",
                    "bedrock",
                    "us.anthropic.claude-opus-5-20260115-v1:0"
                ),
                &anchors,
                MINUTE
            ),
            Warmth::Cold
        );
    }

    /// All three parts are operator- or config-supplied strings, so the
    /// hashing has to frame them.
    #[test]
    fn scope_parts_cannot_run_together() {
        assert_ne!(
            CacheScope::new("a", "bc", "m"),
            CacheScope::new("ab", "c", "m")
        );
    }

    /// Draft traffic's entries are its session's alone: another session's,
    /// and the organization's, are other scopes. And a session is still
    /// inside its organization, so two tenants' sessions of one id are apart.
    #[test]
    fn a_session_partition_is_a_scope_of_its_own() {
        let org = CacheScope::within(Partition::Org("org_a"), "anthropic", "m");
        let run = |org: &'static str, session: &'static str| {
            CacheScope::within(Partition::Session { org, session }, "anthropic", "m")
        };
        assert_eq!(org, CacheScope::new("org_a", "anthropic", "m"));
        assert_ne!(run("org_a", "s1"), org);
        assert_ne!(run("org_a", "s1"), run("org_a", "s2"));
        assert_ne!(run("org_a", "s1"), run("org_b", "s1"));
        assert_eq!(run("org_a", "s1"), run("org_a", "s1"));
        // Framed like the rest: a session cannot borrow the model's bytes.
        assert_ne!(
            CacheScope::within(
                Partition::Session {
                    org: "o",
                    session: "s"
                },
                "p",
                "mx"
            ),
            CacheScope::within(
                Partition::Session {
                    org: "o",
                    session: "xs"
                },
                "p",
                "m"
            ),
        );
    }
}
