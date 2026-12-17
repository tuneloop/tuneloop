//! What this lineage was last routed to, and for how long that holds.
//!
//! The pin is the other half of the routing state, and it answers a different
//! question from [`crate::cache`]'s. The cache table asks *what is this
//! provider holding for this content* — a question about bytes, shared across
//! every session that sends them. The pin asks *what did we decide for this
//! conversation* — a question about identity, private to one lineage. They
//! share a Redis and nothing else; see the design document's §3.
//!
//! ```text
//! key    pin:{tenant}:{len‖session_id}:{len‖agent_id}
//! value  v4:{expires_at_ms}:{model}:{context_tokens}:{signals}
//! TTL    the cache TTL this request's prefix was written with
//! ```
//!
//! ## What is stored, and what deliberately is not
//!
//! **`model` is the gateway model id**, not the resolved provider/upstream
//! pair, and it is re-resolved through the registry on every request. The same
//! choice `classifier:` makes in config, for the same reason: a config edit
//! that repoints a provider takes effect, instead of leaving pins aimed at a
//! model nobody serves.
//!
//! **The tier is not stored.** It is `model` looked up in the tier list, so a
//! config edit that orphans a pinned model leaves its rank undefined — and a
//! comparison with nothing to compare is a pin miss, not a guess.
//!
//! ## Why the TTL is derived rather than tuned
//!
//! The pin has to survive *within* a turn, or the model changes mid-tool-loop.
//! It has to survive *across* turns too, or a seam takes the no-pin branch and
//! can downgrade against a warm cache — the one thing the hysteresis exists to
//! prevent. But once the cache is genuinely cold, deciding afresh *is* correct.
//!
//! All three fall out of one rule: **the pin expires exactly when the thing it
//! protects stops mattering.** So its lifetime is the lifetime of the prefix
//! this request left behind — [`pin_ttl_ms`] — and there is no number here for
//! anyone to tune.
//!
//! **That rule is about the prefix's lifetime, not about one write of it**, and
//! the difference is the whole of it. A prefix entry is re-dated by every
//! request that touches the conversation, so a turn that keeps looping keeps
//! its cache warm indefinitely. A pin written once at the seam and left alone
//! does not track that: it expires part-way through a long tool loop while the
//! cache is still hot, and the next continuation takes the no-pin branch and
//! falls to the default tier *mid-turn*. So the pin is refreshed wherever the
//! prefix is — on every request that **inherits** it (see
//! [`crate::turn::Turn::inherits`]), and deliberately not on one that reads a
//! prefix of its own, since that is no evidence about this conversation.
//!
//! A pin therefore expires on a lineage that has genuinely gone quiet, and only
//! then, which is what the rule asks for.
//!
//! ## Why there is no interval, and no compare-and-set
//!
//! [`crate::cache::Entry`] carries `created_at` as well as `expires_at`,
//! because a probe asks about a *specific moment* and the writer drains in
//! completion order: a short subagent could otherwise leave an entry its longer
//! parent read as live. That inversion is **cross-lineage**, and a pin key *is*
//! a lineage — the parent and the subagent have different `agent_id`s and so
//! cannot touch each other's entries at all.
//!
//! Within one lineage requests are serial: an agent's next call waits for the
//! previous answer, so completion order and arrival order agree and the last
//! write is the current one. That is what makes plain last-write-wins correct
//! here where the cache table needed a guard script. It is also the assumption
//! that would quietly break if a harness ever pipelined a lineage, so it is
//! written down rather than relied on silently.

use crate::cache::{Anchors, TableError};
use crate::lineage::Lineage;
use crate::signal::Labels;

/// The decision this lineage is running on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Pin {
    /// The gateway model id — see the module doc on why not the upstream pair.
    pub model: String,
    /// What the ask that produced this decision was labelled: a value per
    /// signal, keyed by the signal's name.
    ///
    /// Empty until something labels a turn. Recorded because it is what a
    /// later decision compares against to tell a `plan → implement` transition
    /// from a continuation of the same work, and a label we did not store is
    /// not recoverable from the turn afterwards. It is also what `/v1/route`
    /// and `x-tuneloop-task-type` serve.
    ///
    /// A map rather than a field per label since signals.md: the moment an
    /// operator can write a third `llm` signal into YAML, a pin with two named
    /// slots cannot carry the answer.
    pub signals: Labels,
    /// How large this conversation was when the provider last answered it, in
    /// tokens — input, cache reads and cache writes together.
    ///
    /// Here for the reason nothing else on the request path can answer the
    /// question: a continuation's own body is the whole conversation, but the
    /// only exact count of it is the one the provider reported for the *last*
    /// turn, and that number arrives in the writer long after the decision it
    /// would inform. So it is carried on the lineage, the same way the model
    /// is, and read back by the next request before its body is parsed.
    ///
    /// `None` until an answer has come back — a first turn, or a lineage whose
    /// provider reported nothing. That is not a conversation of zero tokens,
    /// and the difference matters: absent leaves the request's own byte-count
    /// floor to speak, where `Some(0)` would be a measurement claiming the
    /// conversation is empty.
    ///
    /// **The latest count, not the largest.** A conversation genuinely shrinks
    /// when the harness compacts it, and a running maximum would hold a
    /// lineage on a large model for an hour after the thing that needed it was
    /// summarised away. The one-way part of the ratchet is [`Pin::model`] —
    /// the size is free to fall.
    pub context_tokens: Option<u64>,
    /// The turn this decision was taken for is short of data, and is being
    /// classified again on its continuations (docs/internal/classifier-not-enough-data.md
    /// §3). `None` on every other pin, which is nearly all of them.
    ///
    /// On the pin because the pin is per lineage and shared across replicas:
    /// whichever gateway serves the next continuation sees it.
    pub recheck: Option<RecheckState>,
}

/// An open recheck: which decision it belongs to, and how far it has got.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecheckState {
    /// The request that took the decision -- its capture id. A re-run's labels
    /// land only while the pin still holds this decision, so one that comes
    /// back after the developer has asked something new cannot relabel the new
    /// ask's turn.
    pub turn: String,
    /// The highest attempt that has reported, answered or not. See
    /// [`crate::recheck::Recheck::due`].
    pub attempts: u32,
    /// The last re-run answered every rule-read signal, and no decision has
    /// acted on it yet: the next continuation decides again on
    /// [`Pin::signals`], which now holds those labels.
    pub resolved: bool,
}

impl Pin {
    /// One signal's value, if the deciding turn carried it.
    pub fn label(&self, signal: &str) -> Option<&str> {
        self.signals.get(signal).map(String::as_str)
    }
}

/// Where one lineage's decision is stored.
///
/// A newtype rather than a bare `String` so that a caller cannot pass a cache
/// key, a session id, or an un-prefixed lineage where this belongs — the two
/// tables share a Redis, and the only thing keeping them apart is the prefix
/// built here.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PinKey(String);

impl PinKey {
    /// `pin:{tenant}:{lineage}`, with every variable-length part
    /// length-prefixed — see [`Lineage::key_part`].
    pub fn new(tenant: &str, lineage: &Lineage) -> Self {
        Self(format!(
            "pin:{}:{}:{}",
            tenant.len(),
            tenant,
            lineage.key_part()
        ))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Read and write the routing pin.
///
/// The same shape as [`crate::cache::PrefixTable`] and for the same reason: the
/// gateway runs on Redis so that every pod answers alike, and every test and
/// the replay harness run in memory. A pin that meant something different
/// depending on which backend answered would make a replay unusable as
/// evidence about production.
#[async_trait::async_trait]
pub trait PinTable: Send + Sync {
    /// What this lineage is running on, as of `now_ms`.
    ///
    /// `None` is a pin *miss* — no decision has been taken for this lineage, or
    /// the last one has expired. Distinct from an error, which is the table
    /// failing to answer: a miss falls back to the default tier, an error must
    /// not, because "we don't know" and "there is nothing" price a switch
    /// differently.
    async fn read(&self, key: &PinKey, now_ms: u64) -> Result<Option<Pin>, TableError>;

    /// Record the decision this lineage is now running on.
    ///
    /// `ttl_ms` comes from [`pin_ttl_ms`]; `now_ms` is the moment the decision
    /// was taken.
    async fn write(
        &self,
        key: &PinKey,
        pin: &Pin,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Result<(), TableError>;

    /// [`Self::read`], with what [`Self::replace`] compares against.
    async fn read_stored(&self, key: &PinKey, now_ms: u64) -> Result<Option<Stored>, TableError>;

    /// Write `pin` in place of `expected`, to expire at `expires_at_ms`, only
    /// if the key still holds exactly the value that was read. `Ok(false)`
    /// when anything was written since, or it expired; nothing is written.
    ///
    /// For a write that changes a decision someone else may be changing at the
    /// same moment: a continuation's refresh, and the labels a re-run brings
    /// back (docs/internal/classifier-not-enough-data.md §3). Two gateways' writers can
    /// each read a pin and write it back; with a plain [`Self::write`], the
    /// second undoes the first, whether that first was a sibling's refresh, a
    /// re-run's labels, or the developer's next decision. A decision itself is
    /// still [`Self::write`]: it is the newest thing the lineage asked.
    async fn replace(
        &self,
        key: &PinKey,
        expected: &Stored,
        pin: &Pin,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> Result<bool, TableError>;
}

/// A pin as one read found it, for [`PinTable::replace`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    pub pin: Pin,
    /// When it expires: a write that keeps the pin's lifetime passes it back.
    pub expires_at_ms: u64,
    /// The value exactly as stored, which is what `replace` compares. Two
    /// writes of the same pin at different moments differ here, by expiry.
    value: String,
}

impl Stored {
    /// Read off a stored value, or `None` for anything [`decode`] misses on.
    pub(crate) fn of(value: String, now_ms: u64) -> Option<Self> {
        let (pin, expires_at_ms) = decode_expiring(&value, now_ms)?;
        Some(Self {
            pin,
            expires_at_ms,
            value,
        })
    }

    /// The value `replace` compares against.
    pub(crate) fn value(&self) -> &str {
        &self.value
    }
}

/// How long a decision taken on this request should hold.
///
/// The longest prefix lifetime the request leaves behind, because that is the
/// thing the pin protects: while any of it is live, re-deciding risks moving
/// off a warm cache, and once all of it is cold, deciding afresh is right.
///
/// The floor is for a request that anchors nothing at all
/// ([`Anchors::is_empty`] — a `Warmth::Unmarked`). There is no prefix to
/// protect, but there is still a tool loop to get through, and a pin that
/// expired inside one would change the model mid-turn. Five minutes is the
/// provider's own shortest cache lifetime rather than a number chosen here.
pub fn pin_ttl_ms(anchors: &Anchors) -> u64 {
    anchors.longest_ttl_ms().max(MIN_PIN_TTL_MS)
}

/// The shortest lifetime any provider gives a cached prefix, and so the
/// shortest a pin can sensibly hold.
const MIN_PIN_TTL_MS: u64 = 5 * 60 * 1000;

/// `v4:{expires_at_ms}:{model_len}:{model}:{size}:{n}:{k_len}:{k}:{v_len}:{v}...`
///
/// Every variable-length field is length-prefixed, the same discipline
/// [`crate::cache::CacheScope`] and [`Lineage::key_part`] use, and here it is not
/// a precaution — **`task_type` contains a colon**. The seed values are
/// `coding:plan`, `writing:doc` and so on, and an encoding that split on the
/// last colon once read `bedrock-claude-opus-5:coding` as the model and `plan`
/// as the task type: a pin naming a model nobody serves, which silently became
/// a miss on every continuation of the turn. With the length in front, no field
/// constrains another.
///
/// `{size}` and `{n}` are the exception, and `{expires_at_ms}` is the precedent
/// for it: a decimal number cannot contain the separator, so a length in front
/// of it would guard against nothing. An empty size means absent, which is why
/// it is not simply written as `0` — see [`Pin::context_tokens`]. `{n}` is how
/// many signal pairs follow, in key order.
///
/// # Why the version tag
///
/// v3 ended in a greedy tail — `task_type`, taken whole with no validation — so
/// a build that predates a field does not fail to read a value containing one:
/// it reads the new field *as part of the task type*, and serves it on
/// `/v1/route` and in `x-tuneloop-task-type` for the life of the pin. v4 has no
/// greedy tail at all and consumes the value exactly; anything left over is
/// unreadable.
///
/// The tag is what makes an older build miss on a v4 value instead of
/// misreading it. v3 and v2 require their own tags and do not find them; v1
/// splits on the first colon, tries `"v4".parse::<u64>()` for the expiry, and
/// fails. A new build requires the current tag, so an older value misses here.
/// Both directions land on `PinMissed` and re-decide, which is exactly what this
/// module says an unreadable value must do. Any future field takes a new tag for
/// the same reason.
///
/// # v5: an open recheck
///
/// A pin with an open [`RecheckState`] is written as v5: the v4 value, then
/// `:{turn_len}:{turn}:{attempts}:{0|1}`. Every other pin is still written as
/// v4, so during a rolling deploy the previous build misses only on the turns
/// being rechecked -- a turn short of data on an organization that turned
/// re-runs on -- rather than on every lineage at once. This build reads both.
pub(crate) fn encode(pin: &Pin, expires_at_ms: u64) -> String {
    let size = pin
        .context_tokens
        .map(|n| n.to_string())
        .unwrap_or_default();
    let version = if pin.recheck.is_some() {
        VERSION_RECHECK
    } else {
        VERSION
    };
    let mut value = format!(
        "{version}:{expires_at_ms}:{}:{}:{size}:{}",
        pin.model.len(),
        pin.model,
        pin.signals.len()
    );
    for (name, label) in &pin.signals {
        value.push_str(&format!(":{}:{name}:{}:{label}", name.len(), label.len()));
    }
    if let Some(recheck) = &pin.recheck {
        value.push_str(&format!(
            ":{}:{}:{}:{}",
            recheck.turn.len(),
            recheck.turn,
            recheck.attempts,
            u8::from(recheck.resolved)
        ));
    }
    value
}

/// The encoding's version tag. Deliberately not parseable as a `u64`, so that a
/// build reading this value with the v1 decoder gets a miss rather than a
/// misreading — see [`encode`].
const VERSION: &str = "v4";

/// v4 with an open recheck after the pairs. See [`encode`].
const VERSION_RECHECK: &str = "v5";

/// The inverse, returning `None` for anything this cannot read.
///
/// A value we cannot parse is treated as a **miss**, not as a pin to some
/// default: a stray key in the namespace, or one written by a build that
/// spelled the value differently, must not route a developer's session. That
/// covers a rolling deploy, which is the realistic way two spellings coexist —
/// and see [`encode`] for why that needs a version tag to actually hold.
pub(crate) fn decode(value: &str, now_ms: u64) -> Option<Pin> {
    decode_expiring(value, now_ms).map(|(pin, _)| pin)
}

/// [`decode`], with the expiry the value carries.
fn decode_expiring(value: &str, now_ms: u64) -> Option<(Pin, u64)> {
    let (rechecking, rest) = match value.strip_prefix(VERSION) {
        Some(rest) => (false, rest),
        None => (true, value.strip_prefix(VERSION_RECHECK)?),
    };
    let rest = rest.strip_prefix(':')?;
    let (expires, rest) = rest.split_once(':')?;
    let expires_at_ms = expires.parse::<u64>().ok()?;
    if now_ms >= expires_at_ms {
        return None;
    }

    // A length-prefixed field: `{len}:{field}`, returning it and what is left
    // (which starts at the next separator, or is empty at the end). The length
    // disagreeing with the contents makes the value unreadable rather than
    // nearly right, which is the whole point of writing it down.
    fn take(rest: &str) -> Option<(&str, &str)> {
        let (len, rest) = rest.split_once(':')?;
        let len: usize = len.parse().ok()?;
        if !rest.is_char_boundary(len) {
            return None;
        }
        Some(rest.split_at(len))
    }
    fn sep(rest: &str) -> Option<&str> {
        rest.strip_prefix(':')
    }
    // A decimal field ending at the next separator or at the end.
    fn number(rest: &str) -> (&str, &str) {
        match rest.split_once(':') {
            Some((digits, rest)) => (digits, rest),
            None => (rest, ""),
        }
    }

    let (model, rest) = take(rest)?;
    // The model is the one field a pin cannot be without: a zero-length one
    // names nothing to route to.
    if model.is_empty() {
        return None;
    }
    // The size, absent until an answer has come back. A number we cannot read
    // is the whole value unreadable rather than an absent size: keeping the
    // model and dropping the size would route a continuation on a window check
    // it silently skipped.
    let (size, rest) = number(sep(rest)?);
    let context_tokens = match size {
        "" => None,
        digits => Some(digits.parse::<u64>().ok()?),
    };
    let (count, mut rest) = number(rest);
    let count: usize = count.parse().ok()?;
    // The pairs follow the count's separator; with none, nothing may -- on
    // v4. On v5 the recheck follows it instead.
    if count == 0 && !rechecking && value.ends_with(':') {
        return None;
    }
    let mut signals = Labels::new();
    for index in 0..count {
        if index > 0 {
            rest = sep(rest)?;
        }
        let (name, after) = take(rest)?;
        let (label, after) = take(sep(after)?)?;
        if name.is_empty()
            || signals
                .insert(name.to_string(), label.to_string())
                .is_some()
        {
            return None;
        }
        rest = after;
    }
    let recheck = if rechecking {
        // With no pairs, `rest` is already past the count's separator.
        let after = if count == 0 { rest } else { sep(rest)? };
        let (turn, after) = take(after)?;
        let (attempts, after) = number(sep(after)?);
        let (resolved, after) = number(after);
        if turn.is_empty() || !after.is_empty() {
            return None;
        }
        rest = "";
        Some(RecheckState {
            turn: turn.to_string(),
            attempts: attempts.parse().ok()?,
            resolved: match resolved {
                "0" => false,
                "1" => true,
                _ => return None,
            },
        })
    } else {
        None
    };

    // Consumed exactly. A leftover tail is a value this build does not
    // understand, and v3's greedy tail is the history of what reading one
    // anyway costs.
    if !rest.is_empty() {
        return None;
    }

    Some((
        Pin {
            model: model.to_string(),
            signals,
            context_tokens,
            recheck,
        },
        expires_at_ms,
    ))
}

/// The pins one gateway has written, in memory.
///
/// This is the data structure; [`LocalPins`] is the [`PinTable`] around it. The
/// two are separate for the reason [`crate::cache::ShadowTable`] and
/// [`crate::cache::LocalTable`] are: the replay harness wants the `&mut`
/// structure with no lock and no async runtime around it, and the gateway wants
/// the shared one.
#[derive(Default)]
pub struct PinStore {
    entries: std::collections::HashMap<PinKey, (String, u64)>,
}

impl PinStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn read(&self, key: &PinKey, now_ms: u64) -> Option<Pin> {
        self.entries
            .get(key)
            .and_then(|(value, _)| decode(value, now_ms))
    }

    pub fn write(&mut self, key: &PinKey, pin: &Pin, ttl_ms: u64, now_ms: u64) {
        let expires_at_ms = now_ms.saturating_add(ttl_ms);
        // Expiry is in the value, so nothing here has to sweep on a timer —
        // but an entry nobody reads again would otherwise live forever in a
        // long replay. Dropping the expired ones on write keeps this bounded
        // by live lineages rather than by traffic, which is what Redis's own
        // TTL does for the other backend.
        self.entries.retain(|_, (_, expires)| *expires > now_ms);
        self.entries
            .insert(key.clone(), (encode(pin, expires_at_ms), expires_at_ms));
    }

    pub fn read_stored(&self, key: &PinKey, now_ms: u64) -> Option<Stored> {
        self.entries
            .get(key)
            .and_then(|(value, _)| Stored::of(value.clone(), now_ms))
    }

    /// See [`PinTable::replace`].
    pub fn replace(
        &mut self,
        key: &PinKey,
        expected: &Stored,
        pin: &Pin,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> bool {
        let holds = self
            .entries
            .get(key)
            .is_some_and(|(value, expires)| value == expected.value() && *expires > now_ms);
        if !holds || expires_at_ms <= now_ms {
            return false;
        }
        self.write(key, pin, expires_at_ms - now_ms, now_ms);
        true
    }

    /// How many lineages currently hold a decision. For the replay's report.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// The in-process [`PinTable`]: one pod's own view.
///
/// Correct for a single gateway and for every test, and wrong for a replica set
/// in exactly the way `main.rs` describes for the prefix table — worse here,
/// in fact, because a pin miss on the wrong pod re-decides mid-conversation
/// where a cache miss only misprices one switch. Kept because it is what local
/// development and the replay harness run on.
pub struct LocalPins {
    inner: std::sync::Mutex<PinStore>,
}

impl LocalPins {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(PinStore::new()),
        }
    }

    /// As [`crate::cache::LocalTable::lock`]: a poisoned lock means another
    /// thread panicked mid-update, and a routing table that refuses to answer
    /// is worse than one holding a stale entry.
    fn lock(&self) -> std::sync::MutexGuard<'_, PinStore> {
        self.inner.lock().unwrap_or_else(|held| held.into_inner())
    }
}

impl Default for LocalPins {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl PinTable for LocalPins {
    async fn read(&self, key: &PinKey, now_ms: u64) -> Result<Option<Pin>, TableError> {
        Ok(self.lock().read(key, now_ms))
    }

    async fn write(
        &self,
        key: &PinKey,
        pin: &Pin,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Result<(), TableError> {
        self.lock().write(key, pin, ttl_ms, now_ms);
        Ok(())
    }

    async fn read_stored(&self, key: &PinKey, now_ms: u64) -> Result<Option<Stored>, TableError> {
        Ok(self.lock().read_stored(key, now_ms))
    }

    async fn replace(
        &self,
        key: &PinKey,
        expected: &Stored,
        pin: &Pin,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> Result<bool, TableError> {
        Ok(self
            .lock()
            .replace(key, expected, pin, expires_at_ms, now_ms))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Wire;

    const MINUTE: u64 = 60 * 1000;

    fn key(session: &str, agent: Option<&str>) -> PinKey {
        PinKey::new(
            "self",
            &Lineage {
                session_id: Some(session.to_string()),
                agent_id: agent.map(str::to_string),
            },
        )
    }

    fn pin(model: &str) -> Pin {
        Pin {
            model: model.to_string(),
            ..Default::default()
        }
    }

    fn labelled(model: &str, pairs: &[(&str, &str)], size: Option<u64>) -> Pin {
        Pin {
            model: model.to_string(),
            signals: pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            context_tokens: size,
            recheck: None,
        }
    }

    /// A conditional write lands only over the value it read: once anything
    /// else has written the key, it writes nothing and says so. And it keeps
    /// the expiry it is given, so a write that is not a refresh can leave the
    /// pin's lifetime alone.
    #[tokio::test]
    async fn a_replace_lands_only_over_the_value_it_read() {
        let pins = LocalPins::new();
        let key = key("sess-a", None);
        pins.write(&key, &pin("bedrock-claude-opus-5"), 10 * MINUTE, 0)
            .await
            .unwrap();
        let read = pins.read_stored(&key, 1).await.unwrap().expect("pinned");
        assert_eq!(read.pin, pin("bedrock-claude-opus-5"));
        assert_eq!(read.expires_at_ms, 10 * MINUTE);

        // Another writer gets there first.
        pins.write(&key, &pin("bedrock-claude-haiku-4-5"), 10 * MINUTE, 2)
            .await
            .unwrap();
        let landed = pins
            .replace(
                &key,
                &read,
                &pin("bedrock-claude-sonnet-5"),
                read.expires_at_ms,
                3,
            )
            .await
            .unwrap();
        assert!(!landed);
        assert_eq!(
            pins.read(&key, 4).await.unwrap(),
            Some(pin("bedrock-claude-haiku-4-5")),
            "the other writer's pin stands"
        );

        let again = pins.read_stored(&key, 5).await.unwrap().expect("pinned");
        assert!(pins
            .replace(
                &key,
                &again,
                &pin("bedrock-claude-sonnet-5"),
                again.expires_at_ms,
                6
            )
            .await
            .unwrap());
        let now = pins.read_stored(&key, 7).await.unwrap().expect("pinned");
        assert_eq!(now.pin, pin("bedrock-claude-sonnet-5"));
        assert_eq!(now.expires_at_ms, again.expires_at_ms, "its lifetime kept");

        // Nothing to replace once it has expired.
        assert!(!pins
            .replace(
                &key,
                &now,
                &pin("bedrock-claude-opus-5"),
                20 * MINUTE,
                10 * MINUTE + 2
            )
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_decision_written_here_reads_back_here() {
        let pins = LocalPins::new();
        let key = key("sess-a", None);
        assert_eq!(
            pins.read(&key, 0).await.unwrap(),
            None,
            "nothing decided yet"
        );

        pins.write(&key, &pin("bedrock-claude-opus-5"), 5 * MINUTE, 0)
            .await
            .unwrap();
        assert_eq!(
            pins.read(&key, MINUTE).await.unwrap(),
            Some(pin("bedrock-claude-opus-5"))
        );
    }

    /// The pin is what keeps a turn on one model, so the case that matters is
    /// the one where it stops: a continuation after expiry must read a miss
    /// rather than yesterday's decision.
    #[tokio::test]
    async fn a_decision_stops_holding_once_its_prefix_is_cold() {
        let pins = LocalPins::new();
        let key = key("sess-a", None);
        pins.write(&key, &pin("bedrock-claude-opus-5"), 5 * MINUTE, 0)
            .await
            .unwrap();

        assert!(pins.read(&key, 4 * MINUTE).await.unwrap().is_some());
        assert_eq!(
            pins.read(&key, 6 * MINUTE).await.unwrap(),
            None,
            "the prefix it protected has expired, so deciding afresh is correct"
        );
    }

    /// The whole reason `agent_id` is in the key. The parent and the subagent
    /// are one session and two lineages; if these shared an entry, a spawn
    /// would move the developer's own thread.
    #[tokio::test]
    async fn a_subagent_cannot_reach_its_parents_decision() {
        let pins = LocalPins::new();
        let (parent, child) = (key("sess-a", None), key("sess-a", Some("thread-2")));

        pins.write(&parent, &pin("bedrock-claude-opus-5"), MINUTE, 0)
            .await
            .unwrap();
        pins.write(&child, &pin("bedrock-claude-haiku-4-5"), MINUTE, 0)
            .await
            .unwrap();

        assert_eq!(
            pins.read(&parent, 1).await.unwrap(),
            Some(pin("bedrock-claude-opus-5")),
            "the spawn must not have moved the developer's thread"
        );
        assert_eq!(
            pins.read(&child, 1).await.unwrap(),
            Some(pin("bedrock-claude-haiku-4-5"))
        );
    }

    /// Within a lineage requests are serial, so the last write is the current
    /// decision. This is the property that lets the Redis backend use a plain
    /// `SET` where the cache table needed a guard script.
    #[tokio::test]
    async fn the_last_decision_in_a_lineage_is_the_one_that_holds() {
        let pins = LocalPins::new();
        let key = key("sess-a", None);
        pins.write(&key, &pin("bedrock-claude-opus-5"), 5 * MINUTE, 0)
            .await
            .unwrap();
        pins.write(&key, &pin("bedrock-claude-haiku-4-5"), 5 * MINUTE, MINUTE)
            .await
            .unwrap();
        assert_eq!(
            pins.read(&key, 2 * MINUTE).await.unwrap(),
            Some(pin("bedrock-claude-haiku-4-5"))
        );
    }

    #[tokio::test]
    async fn one_tenant_never_reads_anothers_pin() {
        let pins = LocalPins::new();
        let lineage = Lineage {
            session_id: Some("sess-a".to_string()),
            agent_id: None,
        };
        let (acme, globex) = (
            PinKey::new("acme", &lineage),
            PinKey::new("globex", &lineage),
        );
        pins.write(&acme, &pin("bedrock-claude-opus-5"), MINUTE, 0)
            .await
            .unwrap();
        assert_eq!(pins.read(&globex, 1).await.unwrap(), None);
    }

    // --- the value ---------------------------------------------------------

    #[test]
    fn a_value_round_trips_including_every_label() {
        let pin = labelled(
            "bedrock-claude-opus-5",
            &[
                ("task_type", "coding:plan"),
                ("complexity", "substantial"),
                ("repo", "acme/api"),
            ],
            Some(184_320),
        );
        let encoded = encode(&pin, 1_757_000_300_000);
        assert_eq!(decode(&encoded, 1_757_000_000_000), Some(pin.clone()));
        assert_eq!(pin.label("task_type"), Some("coding:plan"));
    }

    /// A turn short of data carries its recheck on the pin, where every
    /// replica sees it. Only such a pin takes the new tag: one with nothing
    /// open is still exactly what the previous build reads.
    #[test]
    fn an_open_recheck_round_trips_and_only_it_takes_the_new_tag() {
        let mut open = labelled(
            "bedrock-claude-opus-5",
            &[
                ("task_type", "coding:review"),
                ("complexity", "not-enough-data"),
            ],
            Some(1_000),
        );
        assert!(encode(&open, 100).starts_with("v4:"));
        open.recheck = Some(RecheckState {
            turn: "req:with:colons".into(),
            attempts: 2,
            resolved: true,
        });
        let encoded = encode(&open, 100);
        assert!(encoded.starts_with("v5:"), "{encoded}");
        assert_eq!(decode(&encoded, 0), Some(open.clone()));

        let bare = Pin {
            model: "m".into(),
            recheck: Some(RecheckState {
                turn: "r1".into(),
                attempts: 0,
                resolved: false,
            }),
            ..Default::default()
        };
        assert_eq!(decode(&encode(&bare, 100), 0), Some(bare));

        // Consumed exactly, as v4 is: a tail this build does not know, or a
        // recheck under a tag that has none, is a miss.
        assert_eq!(decode(&format!("{encoded}:x"), 0), None);
        assert_eq!(decode(&encoded.replacen("v5", "v4", 1), 0), None);
        let resolved_as_two = format!("{}:2", encoded.strip_suffix(":1").expect("resolved last"));
        assert_eq!(decode(&resolved_as_two, 0), None);
    }

    #[test]
    fn an_absent_label_survives_the_round_trip_as_absent() {
        let encoded = encode(&pin("bedrock-claude-opus-5"), 100);
        assert_eq!(
            decode(&encoded, 0),
            Some(pin("bedrock-claude-opus-5")),
            "no signals means an empty map, not a label spelled \"\""
        );
    }

    /// Any subset of signals round-trips. The classifier answers all of its
    /// signals or none, but header signals are per request, and the encoding
    /// must not decide what is plausible -- a value it mangles is a wrong
    /// decision rather than a miss.
    #[test]
    fn any_subset_of_labels_round_trips() {
        for pairs in [
            &[("task_type", "coding:plan")][..],
            &[("complexity", "trivial")][..],
            &[("repo", "")][..],
            &[("a", "x:y:z"), ("b", "1"), ("c", "é")][..],
        ] {
            let pin = labelled("m", pairs, None);
            assert_eq!(decode(&encode(&pin, 100), 0), Some(pin.clone()), "{pin:?}");
        }
    }

    /// **The rolling-deploy property**, and the reason the value carries a
    /// version tag at all (signals.md §9's S2 exit criterion).
    ///
    /// v3 ended in a greedy tail taken whole with no validation, so a build
    /// that predates a field does not *fail* to read a value containing one --
    /// it reads it as the task type, and serves that on `/v1/route` and in
    /// `x-tuneloop-task-type` for the life of the pin. The version tag turns
    /// that into a miss: v1 splits on the first colon and tries
    /// `"v4".parse::<u64>()` for the expiry, and v2 and v3 require their own
    /// tags and do not find them.
    ///
    /// The previous decoders are reproduced here rather than referenced,
    /// because the thing under test is a build that no longer exists in this
    /// tree. v3 is the one a rolling deploy actually meets; the older two cost
    /// a function each and are the same property.
    #[test]
    fn an_older_decoder_reads_a_miss_rather_than_a_mangled_field() {
        /// `(model, task_type)`, which is all these decoders surfaced.
        type Read = Option<(String, Option<String>)>;

        fn decode_v1(value: &str, now_ms: u64) -> Read {
            let (expires, rest) = value.split_once(':')?;
            if now_ms >= expires.parse::<u64>().ok()? {
                return None;
            }
            let (len, rest) = rest.split_once(':')?;
            let len: usize = len.parse().ok()?;
            if len == 0 || !rest.is_char_boundary(len) {
                return None;
            }
            let (model, rest) = rest.split_at(len);
            let task_type = rest.strip_prefix(':')?;
            Some((
                model.to_string(),
                (!task_type.is_empty()).then(|| task_type.to_string()),
            ))
        }

        fn take(rest: &str) -> Option<(&str, &str)> {
            let (len, rest) = rest.split_once(':')?;
            let len: usize = len.parse().ok()?;
            if !rest.is_char_boundary(len) {
                return None;
            }
            let (field, rest) = rest.split_at(len);
            Some((field, rest.strip_prefix(':')?))
        }

        fn decode_v2(value: &str, now_ms: u64) -> Read {
            let rest = value.strip_prefix("v2")?.strip_prefix(':')?;
            let (expires, rest) = rest.split_once(':')?;
            if now_ms >= expires.parse::<u64>().ok()? {
                return None;
            }
            let (model, rest) = take(rest)?;
            if model.is_empty() {
                return None;
            }
            let (_complexity, task_type) = take(rest)?;
            Some((
                model.to_string(),
                (!task_type.is_empty()).then(|| task_type.to_string()),
            ))
        }

        fn decode_v3(value: &str, now_ms: u64) -> Read {
            let rest = value.strip_prefix("v3")?.strip_prefix(':')?;
            let (expires, rest) = rest.split_once(':')?;
            if now_ms >= expires.parse::<u64>().ok()? {
                return None;
            }
            let (model, rest) = take(rest)?;
            if model.is_empty() {
                return None;
            }
            let (_complexity, rest) = take(rest)?;
            let (size, task_type) = rest.split_once(':')?;
            if !size.is_empty() {
                size.parse::<u64>().ok()?;
            }
            Some((
                model.to_string(),
                (!task_type.is_empty()).then(|| task_type.to_string()),
            ))
        }

        let pin = labelled(
            "bedrock-claude-opus-5",
            &[("task_type", "coding:plan"), ("complexity", "substantial")],
            Some(184_320),
        );
        let encoded = encode(&pin, 100);
        assert_eq!(
            decode_v3(&encoded, 0),
            None,
            "a pod on the previous build must miss, not read the pairs as a task type"
        );
        assert_eq!(decode_v2(&encoded, 0), None, "and one two deploys behind");
        assert_eq!(decode_v1(&encoded, 0), None, "and one three behind");
    }

    /// And the other direction of the same deploy: this build must not read a
    /// value an earlier one wrote, where the fields mean something else.
    #[test]
    fn a_value_from_an_earlier_build_is_a_miss_on_this_one() {
        for earlier in [
            // v1: untagged.
            "100:20:bedrock-claude-opus-5:coding:plan",
            // v2: tagged, and the size is simply not there.
            "v2:100:20:bedrock-claude-opus-5:11:substantial:coding:plan",
            // v3: two named labels and a greedy tail.
            "v3:100:20:bedrock-claude-opus-5:11:substantial:184320:coding:plan",
        ] {
            assert_eq!(
                decode(earlier, 0),
                None,
                "{earlier:?} was written by a build that spelled this differently"
            );
        }
    }

    // --- the recorded size -------------------------------------------------

    /// The size is what a continuation is measured against before its own body
    /// is parsed, so it has to survive the round trip exactly -- a size read
    /// back small is a model that fits on paper and 400s upstream.
    #[test]
    fn a_recorded_size_round_trips() {
        for tokens in [0, 1, 184_320, u64::MAX] {
            let pin = labelled("bedrock-claude-opus-5", &[("t", "x")], Some(tokens));
            assert_eq!(decode(&encode(&pin, 100), 0), Some(pin.clone()), "{tokens}");
        }
    }

    /// A pin written before any answer came back has nothing to record, and
    /// that is not a conversation of zero tokens: `None` leaves the request's
    /// own floor to speak, where `Some(0)` would be a measurement claiming the
    /// conversation is empty.
    #[test]
    fn an_unmeasured_size_survives_the_round_trip_as_absent() {
        let encoded = encode(&pin("bedrock-claude-opus-5"), 100);
        assert_eq!(decode(&encoded, 0).and_then(|p| p.context_tokens), None);
    }

    /// A size we cannot read is the whole value unreadable, for the reason
    /// every other field is: a pin that kept the model and dropped the size
    /// would route a continuation on a window check it silently skipped.
    #[test]
    fn a_size_we_cannot_read_makes_the_whole_value_a_miss() {
        for junk in [
            "v4:100:5:model:notanumber:0",
            "v4:100:5:model:-1:0",
            "v4:100:5:model:1e5:0",
            "v4:100:5:model: 100:0",
            // Larger than a u64, which is not a number this can hold.
            "v4:100:5:model:18446744073709551616:0",
        ] {
            assert_eq!(decode(junk, 0), None, "{junk:?} became a routing decision");
        }
    }

    /// A miss, not a pin to something arbitrary. A rolling deploy is the
    /// realistic way two value spellings coexist, and routing a developer's
    /// session off a value we could not read is the failure this prevents.
    #[test]
    fn a_value_we_cannot_read_is_a_miss_rather_than_a_decision() {
        for junk in [
            "",
            "abc",
            "100",
            "v4",
            "v4:",
            "v4:abc",
            "v4:100",
            "v4:100:",
            "v4:100:0:::0",
            "v4:notanumber:5:model::0",
            // The count missing entirely.
            "v4:100:5:model:",
            "v4:100:5:model:1",
            // A length that disagrees with the contents: nearly right is still
            // unreadable, or the model silently becomes a prefix of itself.
            "v4:100:99:model::0",
            "v4:100:2:model::0",
            // Fewer pairs than the count claims, and more.
            "v4:100:5:model::2:1:a:1:x",
            "v4:100:5:model::1:1:a:1:x:1:b:1:y",
            "v4:100:5:model::0:1:a:1:x",
            // A trailing separator is a field this build does not know.
            "v4:100:5:model::0:",
            "v4:100:5:model::1:1:a:1:x:",
            // The pair lengths are the same discipline.
            "v4:100:5:model::1:9:a:1:x",
            "v4:100:5:model::1:1:a:9:x",
            // A signal named twice, or not named at all.
            "v4:100:5:model::2:1:a:1:x:1:a:1:y",
            "v4:100:5:model::1:0::1:x",
        ] {
            assert_eq!(decode(junk, 0), None, "{junk:?} became a routing decision");
        }
    }

    /// The bug the length prefix exists for. `task_type` is `coding:plan`, so
    /// an encoding that split on the last colon produced the model
    /// `bedrock-claude-opus-5:coding` — a model nobody serves, and so a silent
    /// miss on every continuation of the turn.
    #[test]
    fn a_colon_in_a_label_does_not_eat_the_model_or_the_size() {
        let pin = labelled(
            "bedrock-claude-opus-5",
            &[("task_type", "coding:plan"), ("complexity", "open-ended")],
            Some(184_320),
        );
        let decoded = decode(&encode(&pin, 100), 0).expect("a readable pin");
        assert_eq!(decoded.model, "bedrock-claude-opus-5");
        assert_eq!(decoded.context_tokens, Some(184_320));
        assert_eq!(decoded.label("task_type"), Some("coding:plan"));
    }

    /// And the symmetric case, so the prefix is not just papering over one of
    /// the fields.
    #[test]
    fn a_model_id_containing_a_colon_survives() {
        let pin = labelled("vendor:model-5", &[("t", "other"), ("c", "a:b")], Some(1));
        assert_eq!(decode(&encode(&pin, 100), 0), Some(pin));
    }

    /// A multi-byte field must not be split mid-character. `split_at` on a
    /// non-boundary panics, and a routing table must not be crashable by a
    /// value in it.
    #[test]
    fn a_length_landing_mid_character_is_unreadable_rather_than_a_panic() {
        assert_eq!(decode("v4:100:1:é::0", 0), None);
        assert_eq!(decode("v4:100:2:xy::1:1:é:1:x", 0), None);
        assert_eq!(decode("v4:100:2:xy::1:1:a:1:é", 0), None);
    }

    // --- the derived TTL ---------------------------------------------------

    /// The pin outlives the prefix it protects and no longer. A Claude Code
    /// body marks a 5m breakpoint; an implicit-cache wire holds 24h.
    #[test]
    fn the_ttl_is_the_lifetime_of_what_it_protects() {
        let declared = crate::cache::anchors(
            br#"{"model":"claude-opus-5",
                 "system":[{"type":"text","text":"You are Claude Code.","cache_control":{"type":"ephemeral"}}],
                 "messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}"#,
            Wire::AnthropicMessages,
        );
        assert_eq!(pin_ttl_ms(&declared), 5 * MINUTE);

        let implicit = crate::cache::anchors(
            br#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}]}"#,
            Wire::OpenaiResponses,
        );
        assert_eq!(
            pin_ttl_ms(&implicit),
            24 * 60 * MINUTE,
            "an implicit cache holds everything it was sent, for a day"
        );
    }

    /// An hour breakpoint anywhere in the request sets the pin's lifetime: the
    /// pin has to outlive the longest thing a re-decision could throw away.
    ///
    /// "Anywhere" is the word doing the work, and this test earned it. The
    /// lifetime used to be read off the anchors we *store*; when storing
    /// narrowed to the tip alone, the 1h system breakpoint below stopped being
    /// in that set and the answer silently became 5m — a pin expiring with 55
    /// minutes of live system prompt still cached. See
    /// [`crate::cache::Anchors::longest_ttl_ms`].
    #[test]
    fn the_longest_prefix_sets_it_rather_than_the_first() {
        let mixed = crate::cache::anchors(
            br#"{"model":"claude-opus-5",
                 "system":[{"type":"text","text":"long-lived","cache_control":{"type":"ephemeral","ttl":"1h"}}],
                 "messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}}]}]}"#,
            Wire::AnthropicMessages,
        );
        assert_eq!(pin_ttl_ms(&mixed), 60 * MINUTE);
    }

    /// Nothing anchored means nothing to protect — but there is still a tool
    /// loop to survive, and a pin that expired inside one would change the
    /// model mid-turn.
    #[test]
    fn a_request_that_anchors_nothing_still_holds_for_a_tool_loop() {
        let unmarked = crate::cache::anchors(
            br#"{"model":"claude-opus-5","system":"you are helpful",
                 "messages":[{"role":"user","content":"one"}]}"#,
            Wire::AnthropicMessages,
        );
        assert!(unmarked.is_empty());
        assert_eq!(pin_ttl_ms(&unmarked), 5 * MINUTE);
    }
}
