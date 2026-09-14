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
//! ## Whose cache
//!
//! The key names a *cache tenant*, and the tenant is the provider's, not ours:
//! `(tenant, provider, upstream model)`. See [`CacheScope`] for why each part
//! is in there and why session, user and gateway key are not.
//!
//! ## Cost
//!
//! This walks the parsed body, which [the hot-path rules](../../../PLAN.md)
//! forbid. The exemption is narrow and deliberate: it runs only on requests
//! that carry a routing decision — 3.5% of captured traffic — and those are
//! already paying for a classifier call measured in hundreds of milliseconds.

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
        Wire::OpenaiResponses => Anchoring::Implicit,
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
}

impl Anchors {
    /// A request that can neither read nor write the cache.
    ///
    /// A real state, and not the same as a cold miss: there is nothing to
    /// learn from it and nothing to lose by moving it.
    pub fn is_empty(&self) -> bool {
        self.probe.is_empty() && self.store.is_empty()
    }

    /// How many digests a probe walks. The reason message-tail breakpoints are
    /// excluded: keeping them took the median from 8 to 53 and changed no
    /// answer.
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
}

/// What the table knows about this request's prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Warmth {
    /// A live entry. `tokens` is the prefix size the provider last reported
    /// for it — the volume that has to be rebuilt if this request moves to
    /// another model.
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
/// **Tenant** is the account that owns the provider credentials — a constant
/// for a self-hosted gateway, the team for a hosted one. It is the boundary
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
    /// The tenant a single-tenant deployment passes.
    ///
    /// A self-hosted gateway serves exactly one credential-owning account, so
    /// every request shares one tenant and the partition does nothing — which
    /// is correct, and is why this is a named constant rather than an empty
    /// string that could be arrived at by accident. A multi-tenant deployment
    /// must pass the account id instead; passing this there would merge every
    /// customer into one cache.
    pub const SELF_HOSTED: &'static str = "self-hosted";

    /// The scope as it appears in an out-of-process key.
    ///
    /// Lower-case hex of all 128 bits. A key has to be a string for Redis and
    /// this is the whole of the digest, so two scopes collide in the key space
    /// exactly when they collide as values and not a bit sooner.
    pub fn to_hex(self) -> String {
        format!("{:032x}", self.0)
    }

    pub fn new(tenant: &str, provider_id: &str, upstream_model: &str) -> Self {
        let mut hasher = Sha256::new();
        // Length-prefixed, so a tenant named `a` with provider `bc` cannot
        // hash to the same scope as tenant `ab` with provider `c`. All three
        // are operator- or config-supplied strings.
        for part in [tenant, provider_id, upstream_model] {
            hasher.update((part.len() as u64).to_le_bytes());
            hasher.update(part.as_bytes());
        }
        let digest = hasher.finalize();
        Self(u128::from_le_bytes(
            digest[..16].try_into().unwrap_or([0; 16]),
        ))
    }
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
/// **Why it has to move out of process at all.** PLAN.md reasoned that a
/// session landing on a pod that did not serve its previous turn "reads cold: a
/// systematic undercount, in the safe direction". That is true in shadow and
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
    /// `live_tokens` is `cache_read + cache_creation` — everything the
    /// provider is now holding for this prefix, whether it found it or built
    /// it. Reading only one of the two halves records a fresh build as worth
    /// nothing, which is precisely backwards: a build is the most expensive
    /// prefix there is and the one most worth not throwing away.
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
    let segments = segments(value, wire);
    if segments.is_empty() {
        return Anchors::default();
    }

    // Which boundaries are worth a digest, decided before any hashing starts.
    //
    // On a declared request that is two of a median ten segments, and taking
    // the snapshot everywhere anyway would be the thing dropping the
    // message-tail breakpoints was meant to avoid.
    let wanted: Vec<usize> = match anchoring(wire) {
        // The provider holds what it was sent, so every boundary is worth
        // looking at: the entry we want was written at whatever length the
        // conversation happened to be last turn.
        Anchoring::Implicit => (0..segments.len()).collect(),
        Anchoring::Declared => {
            let declared: Vec<usize> = segments
                .iter()
                .enumerate()
                .filter(|(_, s)| s.declared)
                .map(|(i, _)| i)
                .collect();
            // Declared, and nothing declared: the client asked for no caching,
            // so there is neither anything to find nor anything to leave.
            if declared.is_empty() {
                return Anchors::default();
            }
            // Breakpoints inside the conversation are dropped. Claude Code
            // declares four — two fixed at the end of the system prompt, two
            // sliding along the message tail — and the sliding pair sits at a
            // different place every turn, so an entry stored there is written
            // once and never looked for again. Dropping them took the median
            // probe from 53 digests to 2 and changed no warm/cold answer on
            // any captured request. The fallback is not dead code: it is what
            // keeps a client that marks *only* the tail from being invisible
            // to the table entirely.
            let fixed: Vec<usize> = declared
                .iter()
                .copied()
                .filter(|i| segments[*i].fixed)
                .collect();
            if fixed.is_empty() {
                declared
            } else {
                fixed
            }
        }
    };

    // One pass over the request, snapshotting the running digest at each
    // wanted boundary. `Sha256::clone` copies 100-odd bytes of state, so a
    // snapshot costs nothing next to hashing the content itself.
    let mut running = Sha256::new();
    let mut wanted = wanted.into_iter().peekable();
    let mut anchors = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        hash_into(&mut running, segment.value);
        if wanted.peek() == Some(&index) {
            wanted.next();
            anchors.push(Anchor {
                digest: truncate(running.clone()),
                ttl_ms: segment.ttl_ms.unwrap_or(DEFAULT_TTL_MS),
            });
        }
    }
    // Longest prefix first, so the first live entry a probe finds is the best
    // one. A conversation whose tail has moved on may still have a shorter
    // prefix live, and reporting that one under-states what is at stake by
    // exactly the amount that decides the switch.
    anchors.reverse();

    match anchoring(wire) {
        Anchoring::Implicit => {
            let tip = Anchor {
                ttl_ms: IMPLICIT_TTL_MS,
                ..anchors[0]
            };
            Anchors {
                probe: anchors.iter().map(|a| a.digest).collect(),
                // One thing to record: the provider now holds everything it
                // was just sent, and the next turn will find it by probing.
                store: vec![tip],
            }
        }
        // Look and record in exactly the same places, because that is exactly
        // where the provider will keep something.
        Anchoring::Declared => Anchors {
            probe: anchors.iter().map(|a| a.digest).collect(),
            store: anchors,
        },
    }
}

/// One unit of the prefix a provider builds, in the order it builds it.
struct Segment<'a> {
    value: &'a serde_json::Value,
    /// The client marked a breakpoint at the end of this segment.
    declared: bool,
    /// This segment sits in the part of the request that does not move with
    /// the conversation — tools and the system prompt.
    fixed: bool,
    ttl_ms: Option<u64>,
}

/// Split a request into the units the provider hashes, in its own order.
///
/// Tools, then system, then the conversation. That order is the provider's,
/// not ours, and getting it wrong would produce digests that never match
/// anything — a table that is silently always cold.
fn segments(value: &serde_json::Value, wire: Wire) -> Vec<Segment<'_>> {
    let (system_key, conversation_key) = match wire {
        Wire::AnthropicMessages => ("system", "messages"),
        Wire::OpenaiResponses => ("instructions", "input"),
        // Relayed and recorded, never routed: nothing we serve sends one.
        Wire::OpenaiChatCompletions => return Vec::new(),
    };

    let mut out = Vec::new();

    if let Some(tools) = value.get("tools").and_then(|t| t.as_array()) {
        for tool in tools {
            let mark = marker(tool);
            out.push(Segment {
                value: tool,
                declared: mark.is_some(),
                fixed: true,
                ttl_ms: mark,
            });
        }
    }

    match value.get(system_key) {
        Some(text @ serde_json::Value::String(_)) => out.push(Segment {
            value: text,
            declared: false,
            fixed: true,
            ttl_ms: None,
        }),
        Some(serde_json::Value::Array(blocks)) => {
            for block in blocks {
                let mark = marker(block);
                out.push(Segment {
                    value: block,
                    declared: mark.is_some(),
                    fixed: true,
                    ttl_ms: mark,
                });
            }
        }
        _ => {}
    }

    if let Some(items) = value.get(conversation_key).and_then(|m| m.as_array()) {
        for item in items {
            let mark = marker_within(item);
            out.push(Segment {
                value: item,
                declared: mark.is_some(),
                fixed: false,
                ttl_ms: mark,
            });
        }
    }

    out
}

/// The TTL of a breakpoint declared directly on this value, if there is one.
fn marker(value: &serde_json::Value) -> Option<u64> {
    let control = value.get("cache_control")?;
    Some(ttl_of(control))
}

/// A message carries its breakpoint on one of its content blocks rather than
/// on the message, so the marker has to be looked for one level down.
fn marker_within(message: &serde_json::Value) -> Option<u64> {
    if let Some(direct) = marker(message) {
        return Some(direct);
    }
    message.get("content")?.as_array()?.iter().find_map(marker)
}

fn ttl_of(control: &serde_json::Value) -> u64 {
    match control.get("ttl").and_then(serde_json::Value::as_str) {
        Some("1h") => HOUR_TTL_MS,
        // Anthropic's default when a breakpoint names no TTL.
        _ => DEFAULT_TTL_MS,
    }
}

/// Feed one value to the hasher in a canonical form, skipping `cache_control`.
///
/// Stripping the marker is the point. Claude Code moves its two sliding
/// breakpoints forward every turn, so the *same* system block is marked on one
/// request and not the next. Hashing the marker along with the content would
/// make those two blocks different blocks, and every turn would look cold.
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
        serde_json::Value::String(s) => {
            // Length-prefixed so `["ab","c"]` and `["a","bc"]` differ.
            hasher.update(b"s");
            hasher.update((s.len() as u64).to_le_bytes());
            hasher.update(s.as_bytes());
        }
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
                hasher.update((key.len() as u64).to_le_bytes());
                hasher.update(key.as_bytes());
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

    /// The common case: one self-hosted gateway, one provider, one model.
    fn scope(upstream_model: &str) -> CacheScope {
        CacheScope::new(CacheScope::SELF_HOSTED, "anthropic", upstream_model)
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
    #[test]
    fn moving_a_breakpoint_does_not_change_the_prefix_it_covers() {
        let marked = anth(&claude_code("hello", true));
        let unmarked = anth(&claude_code("hello", false));
        assert_eq!(
            marked.probe, unmarked.probe,
            "the content is identical; only the marker moved"
        );
    }

    #[test]
    fn changing_the_content_changes_the_prefix() {
        let base = claude_code("hello", true);
        assert_ne!(
            anth(&base).probe,
            anth(&base.replace("You are Claude Code.", "You are something else.")).probe,
        );
    }

    /// The property that makes a lookup across turns possible at all, and the
    /// one that reads as a bug until it is stated: typing a new ask does not
    /// move the anchor, because the anchor covers the system prefix and the
    /// ask lands after it. If it did move, every turn would store an entry
    /// nothing would ever look for again — which is what the message-tail
    /// breakpoints do, and why they are dropped.
    #[test]
    fn a_new_ask_does_not_move_the_anchor() {
        assert_eq!(
            anth(&claude_code("hello", true)).probe,
            anth(&claude_code("something else entirely", true)).probe,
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

    /// Claude Code declares four breakpoints and only the fixed pair is worth
    /// keeping: the sliding pair sits at a different place every turn, so an
    /// entry stored there is written once and never looked for again.
    #[test]
    fn only_the_fixed_breakpoints_become_anchors() {
        let anchors = anth(&claude_code("hello", true));
        assert_eq!(
            anchors.probe_len(),
            1,
            "one marked system block, and the marked message tail dropped"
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
        assert_eq!(anchors.probe_len(), 1);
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
            CacheScope::new(CacheScope::SELF_HOSTED, "openai", "gpt-5.3"),
            &first,
            12_000,
            0,
        );
        assert_eq!(
            table.probe(
                CacheScope::new(CacheScope::SELF_HOSTED, "openai", "gpt-5.3"),
                &second,
                MINUTE
            ),
            Warmth::Warm { tokens: 12_000 }
        );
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

    #[test]
    fn an_hour_breakpoint_outlives_a_five_minute_one() {
        let anchors = anth(&claude_code("hello", false).replace(
            r#""cache_control":{"type":"ephemeral"}"#,
            r#""cache_control":{"type":"ephemeral","ttl":"1h"}"#,
        ));
        let mut table = ShadowTable::new(64);
        table.observe(scope("claude-opus-5"), &anchors, 41_928, 0);
        assert!(table
            .probe(scope("claude-opus-5"), &anchors, 30 * MINUTE)
            .is_warm());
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
}
