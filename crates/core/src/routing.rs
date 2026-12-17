//! What `model: tuneloop-auto` resolves to.
//!
//! A client that names a model gets that model. A client that names the id in
//! [`Routing::model_id`] gets one chosen from the configured model lists — and
//! the whole of the choosing is the design document's §2.
//!
//! **There is no tier ladder** (docs/internal/tierless-routing.md). Each rule names an
//! ordered list of models, [`Routing::default`] is the list for everything
//! nothing else decides, and a model's rank is its output price, frozen into
//! the snapshot at publish as [`Routing::rank_prices`].
//!
//! **R3 built the first half of it: which requests decide at all.** A coding
//! agent turns one developer ask into a long run of API calls, and only the ask
//! is the router's to decide. Everything after it serves on what that decision
//! picked, which is what [`Basis`] carries.
//!
//! That ordering is deliberate and it is why it was worth a milestone of its
//! own. With one tier in play, inheriting and deciding land on the same model,
//! so the only thing R3 could get wrong is *which requests are allowed to
//! decide* — and that question is separable, testable, and the one both
//! reference gateways get wrong (§5).
//!
//! **R4 adds what a deciding request knows about itself**, which is
//! [`Classification`]: a `task_type` from a blocking classifier call, or one of
//! §8's two fall-throughs when that call does not answer. The label is recorded
//! and deliberately not spent — every decision here is still
//! [`Routing::default_tier`], because the rules that would read it and the
//! expected-value arithmetic that prices a downgrade are R5. A `task_type`
//! populated beside a `route_reason` of `default_tier` is what that looks like
//! on a row, and it is how R5's arrival stays visible.
//!
//! ## `tuneloop-auto` is not a provider model, and must not become one
//!
//! A synthetic registry entry would be the small change here, and it would make
//! pricing, [`crate::Resolved`] and the capture columns all treat a non-model as
//! real. So the id is held outside the registry and reaches it only as the
//! model it resolved *to*; see [`Routing::routes`] and the two hooks in
//! `app::proxy` and [`crate::Registry::advertised_models`].
//!
//! ## Why a list entry cannot carry `effort:`
//!
//! The brief separates one model at `high` from the same model at `max`, so a
//! list that cannot say so collapses them — and the design document punts that
//! deliberately (§10: effort is part of the cache key, so applying it at a seam
//! and not on continuations misses cache on every continuation, silently, at
//! 5-10x). The failure to avoid is the one docs/internal/v0-plan.md names against the Go
//! router's `NormalizationNotes`: a field that parses and does nothing. A list
//! entry is a bare model id, so there is nowhere to write one, and an object
//! entry fails to parse.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;

use crate::cache::Warmth;
use crate::capability::{Capabilities, Demands};
use crate::config::Wire;
use crate::pricing::{CacheTtl, ModelPrice, Rates};
use crate::registry::Registry;
use crate::signal::{Labels, Signal, Signals};
use crate::turn::HarnessPrompt;

/// How a `tuneloop-auto` request is routed.
// No `Eq`: `switch_threshold_usd` is a threshold in dollars, and a float has no
// total equality worth deriving. `PartialEq` is what the config tests compare.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Routing {
    /// The id a client names to ask for a routed model. Configured rather than
    /// a constant because it is a public name: a deployment that already has
    /// `auto` in a settings file should not have to rename it to upgrade.
    pub model_id: String,
    /// The models everything goes to when nothing else decides, as an ordered
    /// fallback list: an unmatched label, no label, a classifier fall-through
    /// with nothing to hold, and a request the chosen model cannot serve.
    ///
    /// It is the *safe* choice and not the cheap one, and §8 is why: it is also
    /// where a classifier timeout, an unreadable body and a pin miss land.
    /// Every one of those is "we could not tell", and the cost of guessing
    /// cheap on a turn that needed the expensive model is a worse answer, which
    /// this product does not trade for.
    pub default: Vec<String>,
    /// How many API calls one decision is expected to govern — the horizon the
    /// expected-value arithmetic multiplies by. Seeded here and refreshed from
    /// capture.
    ///
    /// **API calls, not user turns**, and getting that wrong once inverted
    /// docs/internal/v0-plan.md's entire conclusion: counted in user turns the same
    /// horizon reads a median of 0, and an EV that multiplies by zero never
    /// moves.
    #[serde(default = "default_horizon_calls")]
    pub horizon_calls: u32,
    /// What one call in that horizon is expected to *emit*.
    ///
    /// §2's formula prices output on both sides of the comparison, so the
    /// difference between staying and switching is mostly
    /// `Σ outᵢ · (pin$ − fresh$)` — the largest term in a downgrade and the
    /// reason a downgrade is worth taking at all. The design document writes
    /// `Σᵢ outᵢ` and never says where it comes from; this is that number, and
    /// it is seeded the same way [`Routing::horizon_calls`] is.
    ///
    /// The seed is the **mean** rather than the median of captured output
    /// tokens, and the two differ a lot here (346 against 164 over 406 priced
    /// rows): the arithmetic sums over a horizon, and a sum of draws converges
    /// on the mean. A median would systematically under-price both sides.
    #[serde(default = "default_output_tokens_per_call")]
    pub output_tokens_per_call: u64,
    /// How much cheaper switching has to be before it is worth switching, in
    /// US dollars over the whole horizon.
    ///
    /// §2 writes `move when stay − switch > threshold` and leaves the value
    /// open. Zero is the neutral reading — move whenever the arithmetic says
    /// it is cheaper at all — and it is the default because any other number
    /// would be one this gateway invented rather than measured. Raise it to
    /// damp churn once there is a churn rate to look at.
    #[serde(default)]
    pub switch_threshold_usd: f64,
    /// How long an option stays avoided once something marked it down, in
    /// milliseconds.
    ///
    /// A static configured value rather than one derived from the upstream's
    /// own rate-limit headers, and that is a decision rather than laziness:
    /// only one provider sends `anthropic-ratelimit-*` at all, and the incident
    /// this whole feature is built for — auto-routing.md §13's fourteen Bedrock
    /// 503s — carries no such header. A mechanism that works for one provider
    /// and silently does nothing for the rest is worse than a number an
    /// operator can read.
    #[serde(default = "default_health_cooldown_ms")]
    pub health_cooldown_ms: u64,
    /// Serve a caller from their own subscription before anything metered.
    ///
    /// One rule: among the models any list names that can serve the request
    /// and are priced at or above the list's pick, the cheapest on the caller's
    /// subscription serves. Going up never lowers quality, and the subscription
    /// costs the organization nothing. Once the subscription is out, the lists
    /// serve their other models again. See [`ModelFacts::callers_subscription`],
    /// which says per request whose subscription a model is.
    ///
    /// **Absent is off**, so a snapshot published before this existed routes
    /// as it did. The compiler writes it, on by default for a configuration
    /// with a subscription provider, at the next publish.
    #[serde(default)]
    pub use_subscription_models_first: bool,
    /// Every listed model's rank: its output price in US dollars per million
    /// tokens, from the price list its provider uses.
    ///
    /// **Written by [`crate::compile::compile`] at publish and never
    /// authored.** The gateway ranks by these numbers and never by the price
    /// table in its own binary, so a release that changes a price reorders
    /// nothing until the organization republishes, and the publish diff shows
    /// the new numbers. That is what config order used to buy: a vendor's
    /// price change cannot silently reorder routing nobody edited.
    ///
    /// Defaulted so a document without it parses and [`Routing::check`] can
    /// refuse it by name, naming the model.
    #[serde(default)]
    pub rank_prices: BTreeMap<String, f64>,
    /// **The narrowest matching rule wins**, in file order only to break a tie
    /// that cannot happen — §7's "most specific match wins", meant literally.
    ///
    /// R5 defined the phrase as *first match in file order*, and the definition
    /// was honest about why it could get away with that: the two dimensions
    /// were **disjoint in practice**. A harness turn has no `task_type` (§6 —
    /// it is never classified) and a classified turn has no `harness_prompt`,
    /// so no request could satisfy a rule on one dimension and a different rule
    /// on the other, and a specificity ordering would have had nothing to
    /// arbitrate.
    ///
    /// R6's `complexity` ends that. It is present on **every** classified turn,
    /// alongside `task_type` rather than instead of it, so
    /// `{task_type: [coding:implement]}` and `{complexity: [open-ended]}` are
    /// two rules one turn genuinely satisfies. File order would answer that by
    /// whichever the operator happened to type first, which is not an answer.
    ///
    /// So specificity is a **subset test** (signals.md §6). It used to be a
    /// count of turn-shapes, which a `header` signal breaks: its value set is
    /// not declared, so there is nothing to count. What `by_rules` needs was
    /// never the count but that matching rules form a chain under coverage, and
    /// coverage compares per dimension — see [`Footprint`]. Two things make
    /// "narrowest" meaningful, and [`Routing::check`] enforces both at load:
    /// rules whose coverage overlaps must be **comparable** (one a strict
    /// subset of the other, or both naming the same list), and a rule that
    /// covers nothing at all is refused. Given comparability, the narrowest
    /// match is unique and file order never decides anything.
    #[serde(default)]
    pub rules: Vec<Rule>,
    /// The dimensions `rules` may name, and — for `llm` ones — the values each
    /// may take. Not part of the `routing:` block: `signals:` is top-level,
    /// because a `header` signal has nothing to do with a classifier, and the
    /// config load hands it over before [`Routing::check`] runs. Until then it
    /// is the seed, which is what a document with no `signals:` block means.
    #[serde(skip)]
    pub signals: Signals,
}

/// The seed for [`Routing::horizon_calls`], and the number the cluster
/// actually measures: a median of 3 API calls per decision, against the replay
/// corpus's 6. docs/internal/v0-plan.md's 33% saving assumes the longer horizon, which
/// is why §2 requires the EV replay to be re-run on cluster horizons before
/// that figure is quoted anywhere.
fn default_horizon_calls() -> u32 {
    3
}

/// The seed for [`Routing::output_tokens_per_call`]: the mean output tokens on
/// 406 priced rows of captured traffic. Measured rather than chosen, and
/// refreshed from capture the same way the horizon is.
fn default_output_tokens_per_call() -> u64 {
    350
}

fn default_health_cooldown_ms() -> u64 {
    crate::constants::DEFAULT_HEALTH_COOLDOWN_MS
}

/// A rule: when the turn looks like this, use these models.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    #[serde(rename = "match")]
    pub matches: Match,
    /// An ordered fallback list of **gateway** model ids, each resolved through
    /// the registry like everything else, so credential, region, transport and
    /// price list are decided in one place. The first that is up and can serve
    /// the request does ([`pick_among`]).
    ///
    /// A model may appear in any number of lists: its rank is its price
    /// ([`Routing::rank_prices`]), not where it is listed.
    pub models: Vec<String>,
}

/// Which list a route was drawn from: a rule's, or [`Routing::default`].
///
/// What a route remembers in place of a tier, so that [`Routing::divert`] can
/// pick again within it after an attempt is refused. An index rather than the
/// models themselves because the routing it indexes is the one the route came
/// from: the gateway diverts under the same snapshot it decided under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum List {
    Default,
    /// `rules[i].models`.
    Rule(usize),
}

impl std::fmt::Display for List {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            List::Default => f.write_str("`default`"),
            List::Rule(index) => write!(f, "rule {index}'s `models`"),
        }
    }
}

/// Whether a configured pattern covers a label.
///
/// An exact name, or a trailing-`*` prefix: `writing:*` is every writing label
/// there is. For an `llm` signal that is a convenience over a list the
/// organization owns; for a `header` signal it is the only way to name a family
/// of values that has no list at all — `acme/*` for every repository under an
/// org (signals.md §6).
///
/// A bare `*` is refused at load for the same reason an empty `match:` is.
fn covers(pattern: &str, label: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => label.starts_with(prefix),
        None => pattern == label,
    }
}

/// What a rule matches on.
///
/// Every dimension was added as **a match dimension rather than a second
/// mechanism**, and signals.md generalizes the dimension rather than breaking
/// that: `harness_prompt` is still its own field, derived by the gateway from
/// the request's shape, and everything else is a signal the organization
/// defined, keyed by its name. A parallel `harness:` block would have given an
/// operator a second place to look and a precedence question to answer; one
/// more key on the thing that already means "when the turn looks like this,
/// use that tier" does not.
///
/// Stated dimensions are ANDed and an unstated one is "don't care".
/// `harness_prompt` describes a turn that is never classified and carries no
/// client headers worth routing on, so a rule naming it alongside any signal
/// covers nothing and is refused at load. See [`Routing::rules`] for how two
/// rules that both match are ordered.
//
// No `deny_unknown_fields`: serde cannot combine it with `flatten`, and it is
// not needed -- every key that is not `harness_prompt` lands in `signals`, and
// `Routing::check` refuses a name no signal defines, by name.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct Match {
    /// Names from [`HarnessPrompt::ALL`], or a trailing-`*` prefix of one.
    /// Validated at load.
    #[serde(default)]
    pub harness_prompt: Vec<String>,
    /// Signal name to patterns. For an `llm` signal each pattern must cover a
    /// declared value; for a `header` signal any pattern is accepted.
    #[serde(flatten)]
    pub signals: BTreeMap<String, Vec<String>>,
}

impl Match {
    /// Whether this rule reads on a turn described by these labels.
    ///
    /// A dimension the rule does not state matches anything; a dimension it
    /// states has to be present *and* covered. That second half is the part
    /// worth being careful about: a `Match` on `harness_prompt` must not fire
    /// for a classified developer ask merely because the ask has no harness
    /// kind to disagree with, and a `Match` on a header signal must not fire
    /// for a turn that did not send the header.
    fn reads(&self, labels: Option<&Labels>, prompt: Option<HarnessPrompt>) -> bool {
        let prompt_ok = self.harness_prompt.is_empty()
            || prompt.is_some_and(|p| self.harness_prompt.iter().any(|q| covers(q, p.as_str())));
        let signals_ok = self.signals.iter().all(|(name, patterns)| {
            labels
                .and_then(|labels| labels.get(name))
                .is_some_and(|value| patterns.iter().any(|p| covers(p, value)))
        });
        prompt_ok && signals_ok
    }

    fn is_empty(&self) -> bool {
        self.harness_prompt.is_empty() && self.signals.values().all(Vec::is_empty)
    }

    /// Every dimension this rule states, for naming them in an error.
    fn dimensions(&self) -> Vec<&str> {
        let mut named: Vec<&str> = Vec::new();
        if !self.harness_prompt.is_empty() {
            named.push("harness_prompt");
        }
        named.extend(
            self.signals
                .iter()
                .filter(|(_, patterns)| !patterns.is_empty())
                .map(|(name, _)| name.as_str()),
        );
        named
    }

    /// The turns this rule covers, as something two rules can be compared by.
    ///
    /// The universe splits in two and the halves share nothing: a harness turn
    /// carries a [`HarnessPrompt`] and no signals, and a classified turn
    /// carries signals and no harness kind. A rule stating neither is refused
    /// before this is asked, and one stating both covers nothing.
    fn footprint<'a>(&'a self, signals: &'a Signals) -> Footprint<'a> {
        let stated_signal = self.signals.values().any(|p| !p.is_empty());
        if !self.harness_prompt.is_empty() {
            if stated_signal {
                return Footprint::Nothing;
            }
            return Footprint::Harness(
                HarnessPrompt::ALL
                    .iter()
                    .map(|p| p.as_str())
                    .filter(|p| self.harness_prompt.iter().any(|q| covers(q, p)))
                    .collect(),
            );
        }
        Footprint::Classified(
            signals
                .iter()
                .map(|signal| {
                    let stated = self
                        .signals
                        .get(&signal.name)
                        .map(Vec::as_slice)
                        .unwrap_or_default();
                    (signal.name.as_str(), Coverage::of(signal, stated))
                })
                .collect(),
        )
    }
}

/// What one rule covers, for comparing it with another. signals.md §6.
///
/// `A ⊆ B` iff, on every dimension, A's covered set is inside B's. The
/// comparison is per dimension and it is an AND, so mixing a declared signal
/// and a header one in one rule costs nothing: the first is compared by
/// expansion and the second symbolically.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Footprint<'a> {
    /// Names both `harness_prompt` and a signal: a turn that does not exist.
    Nothing,
    /// The harness kinds covered.
    Harness(BTreeSet<&'a str>),
    /// One entry per signal the organization defines, stated or not.
    Classified(BTreeMap<&'a str, Coverage<'a>>),
}

/// One dimension's covered set.
///
/// **How it is computed depends on whether the values are declared**, and that
/// is the part worth being exact about rather than reaching for one mechanism.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Coverage<'a> {
    /// An `llm` signal: patterns expanded against the declared values, so
    /// comparison is ordinary set algebra. Unstated means every value, and
    /// that really is every classified turn — a labelled turn carries every
    /// `llm` signal.
    Values(BTreeSet<&'a str>),
    /// A `header` signal the rule does not state. Covers every value *and* the
    /// turn that sent no header at all, which no stated pattern list covers.
    Anything,
    /// A `header` signal the rule states. There is no set to expand against, so
    /// the patterns themselves are compared.
    Patterns(&'a [String]),
}

impl<'a> Coverage<'a> {
    fn of(signal: &'a Signal, stated: &'a [String]) -> Self {
        if signal.is_declared() {
            Coverage::Values(
                signal
                    .answers()
                    .filter(|v| stated.is_empty() || stated.iter().any(|p| covers(p, v)))
                    .collect(),
            )
        } else if stated.is_empty() {
            Coverage::Anything
        } else {
            Coverage::Patterns(stated)
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            Coverage::Values(values) => values.is_empty(),
            Coverage::Anything => false,
            Coverage::Patterns(patterns) => patterns.is_empty(),
        }
    }

    fn is_subset(&self, other: &Coverage) -> bool {
        match (self, other) {
            (_, Coverage::Anything) => true,
            (Coverage::Anything, _) => false,
            (Coverage::Values(a), Coverage::Values(b)) => a.is_subset(b),
            (Coverage::Patterns(p), Coverage::Patterns(q)) => {
                p.iter().all(|p| pattern_within(p, q))
            }
            // One dimension is one signal, and a signal has one method.
            _ => false,
        }
    }

    fn intersects(&self, other: &Coverage) -> bool {
        match (self, other) {
            (Coverage::Anything, c) | (c, Coverage::Anything) => !c.is_empty(),
            (Coverage::Values(a), Coverage::Values(b)) => !a.is_disjoint(b),
            (Coverage::Patterns(p), Coverage::Patterns(q)) => {
                p.iter().any(|p| q.iter().any(|q| patterns_meet(p, q)))
            }
            _ => false,
        }
    }
}

/// Whether everything `pattern` covers is covered by some member of `within`.
///
/// An exact name is covered if any pattern covers it. A glob `p*` is covered
/// only by a glob `q*` with `q` a prefix of `p`: its language is infinite, so
/// no finite list of exact names reaches it, and a union of globs covers it
/// only if one of them does (the string `p` itself must be covered, which
/// takes a `q*` with `q` a prefix of `p`, and that one covers all of `p*`).
fn pattern_within(pattern: &str, within: &[String]) -> bool {
    match pattern.strip_suffix('*') {
        None => within.iter().any(|q| covers(q, pattern)),
        Some(p) => within
            .iter()
            .any(|q| q.strip_suffix('*').is_some_and(|q| p.starts_with(q))),
    }
}

/// Whether two patterns cover a value in common.
fn patterns_meet(a: &str, b: &str) -> bool {
    match (a.strip_suffix('*'), b.strip_suffix('*')) {
        (None, None) => a == b,
        (Some(p), None) => b.starts_with(p),
        (None, Some(q)) => a.starts_with(q),
        (Some(p), Some(q)) => p.starts_with(q) || q.starts_with(p),
    }
}

impl Footprint<'_> {
    fn is_empty(&self) -> bool {
        match self {
            Footprint::Nothing => true,
            Footprint::Harness(prompts) => prompts.is_empty(),
            Footprint::Classified(dimensions) => dimensions.values().any(Coverage::is_empty),
        }
    }

    fn is_subset(&self, other: &Footprint) -> bool {
        match (self, other) {
            (Footprint::Nothing, _) => true,
            (Footprint::Harness(a), Footprint::Harness(b)) => a.is_subset(b),
            (Footprint::Classified(a), Footprint::Classified(b)) => a
                .iter()
                .all(|(name, coverage)| b.get(name).is_some_and(|c| coverage.is_subset(c))),
            _ => false,
        }
    }

    fn intersects(&self, other: &Footprint) -> bool {
        match (self, other) {
            (Footprint::Harness(a), Footprint::Harness(b)) => !a.is_disjoint(b),
            (Footprint::Classified(a), Footprint::Classified(b)) => a
                .iter()
                .all(|(name, coverage)| b.get(name).is_some_and(|c| coverage.intersects(c))),
            _ => false,
        }
    }
}

/// Why a request is being served by the model it is being served by.
///
/// One value in R2 and a table of them in §8, which is the reason it is a type
/// rather than a string literal at the one call site: every later milestone
/// adds branches here, and a reason that is not recorded makes a routing
/// decision that failed indistinguishable from one that worked.
///
/// Note how many of §8's rows land on the *same model* by different routes. At
/// R3 `default_tier`, `pin_missed`, `pin_unavailable` and `indeterminate` all
/// serve the default, and only this field tells them apart — which is the
/// whole argument for recording it: a router that is working and a router whose
/// Redis is down look identical in `route_model`.
///
/// **The stored strings outlived the tiers** they were named for:
/// `default_tier`, `tier_incapable` and `fell_back_in_tier` are what old rows
/// hold, and renaming them would make every reader accept both. Only the
/// variants were renamed (docs/internal/tierless-routing.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteReason {
    /// `default_tier`: a decision taken with no label to match on at all, so
    /// it took [`Routing::default`].
    ///
    /// Nothing decided anything. R2 routed every `tuneloop-auto` request here
    /// by construction; R3 narrows it to requests that genuinely take a
    /// decision of their own — a developer ask, a subagent spawn, an
    /// own-lineage harness call — and there is still no classifier and no rule
    /// to decide anything *with*.
    ///
    /// **Narrowed at R5** to what §8 always meant by it: a decision taken with
    /// no label to match on at all. That is a gateway with no `classifier:`
    /// section, or one whose classifier is not wired to this turn — not a turn
    /// that was labelled and found no rule, which is [`RouteReason::NoRule`].
    ///
    /// R3 and R4 both held that distinction back deliberately so that R5's
    /// arrival would be visible on the row. It is: a `task_type` beside a
    /// `route_reason` of `default_tier` said the rules were not yet live, and
    /// when that combination disappeared, they were.
    DefaultList,
    /// A rule matched and this is a model from its list.
    ///
    /// The second row in §8's table that is not a failure, and R5 adds it for
    /// the same reason R3 added [`RouteReason::Inherited`]: without it the
    /// column cannot tell a router whose rules are working from one that fell
    /// through to a default that happens to be the same. On the shipped config
    /// Opus is both the default and where `coding:plan` lands, so those two are
    /// the same *model* and must not be the same reason.
    RuleMatched,
    /// Classified — or named by the harness — and no rule matched.
    ///
    /// **Its target is the default list**, arbitrated like a matched rule's:
    /// escalate to it always, downgrade to it only where the EV says so. An
    /// organization that writes rules for a few labels means "everything else"
    /// by its default. Where the default is the dearest model an `other` turn
    /// escalates; name `other` in a rule to keep it cheap.
    ///
    /// Held back through R3 and R4 on purpose (see [`RouteReason::DefaultList`])
    /// and spent here. `harness_thread` is the kind §7 deliberately leaves
    /// without a rule — and it is the one case that does *not* hold, because a
    /// harness call reads no pin at all: it does not share the developer's
    /// cache, so their model is not evidence about it, and §7 wants a
    /// compaction turn on the safe default rather than on whatever the
    /// developer happens to be doing.
    NoRule,
    /// Served on the decision this lineage was already running on. The happy
    /// path of §5's `inherit`, and the only reason here that is not a fallback.
    Inherited,
    /// This request inherits, and the table answered that there is nothing to
    /// inherit — no decision taken for this lineage, or the last one expired.
    PinMissed,
    /// This request inherits, and the pin table did not answer.
    ///
    /// Distinct from [`RouteReason::PinMissed`] because the two are different
    /// facts about the router rather than different facts about the request: a
    /// miss is the system working, and this is Redis being unreachable. They
    /// serve the same model and must never be counted together.
    PinUnavailable,
    /// We could not tell what this request was, so it inherits rather than
    /// guessing — §5, a switch mid-tool-loop is worse than a guess. Covers an
    /// unparseable body and the whole `openai_chat_completions` wire, where
    /// turn detection has never had a captured shape to read.
    Indeterminate,
    /// The request named no session and no `header` rule matched it, so it
    /// takes the default ([`Basis::Anonymous`]). Not `pin_missed`: there
    /// was no pin to miss, and counting these as misses would charge the
    /// router for a client that never said which conversation it was.
    NoSession,
    /// This request inherits, a decision was in hand, and it named a model this
    /// gateway can no longer serve. The pin is the one model id in the system
    /// that startup validation cannot cover: listed models are checked against
    /// the registry before the process listens, and a pin may name anything a
    /// client once asked for.
    TargetUnresolvable,
    /// This request was the router's to decide and the classifier did not
    /// answer within its deadline, so it holds what the lineage was already
    /// running on rather than deciding blind.
    ///
    /// **The fall-through is an inherit, not the default**, and §8 is
    /// deliberate about that: unknown must default to *hold*. The default
    /// arrives only when there was nothing to hold — which is recorded here
    /// rather than as [`RouteReason::PinMissed`] for the same reason
    /// [`RouteReason::Indeterminate`] wins over it. "How often did the
    /// classifier run out of time" is answerable nowhere else in this column,
    /// while "was there a decision in hand" is exactly `pin_hit`, recorded
    /// beside it and not lossy.
    ClassifierTimeout,
    /// No rule reads an `llm` signal, so the blocking classifier call was not
    /// made, and the request carried no header label either: nothing to
    /// match on, so it holds. A header label that no rule names is
    /// [`RouteReason::NoRule`], as it is with no classifier at all.
    ///
    /// signals.md §8. A header signal is known before the classifier would be
    /// asked, so an organization whose rules read only headers never waits for
    /// one on the request path -- the turn stays on the queue for `router
    /// classify`, because a skipped turn leaves `classifier_status` null. A
    /// reason of its own because §8's whole argument is that a fall-through
    /// without one makes a working router and a broken one look identical:
    /// this is neither `default_tier` (a classifier exists, and the turn can
    /// be labelled afterwards) nor `classifier_timeout` (nothing was waited
    /// for).
    ClassifierSkipped,
    /// The same fall-through, because the classifier answered with something
    /// unusable rather than late: an upstream error, a response with no tool
    /// call, a label outside the enum, or a body the extractor could not read
    /// as a conversation.
    ///
    /// Separate from [`RouteReason::ClassifierTimeout`] because the two are
    /// different facts about the system and call for different fixes — a
    /// deadline to move against a budget, versus a prompt or a provider to
    /// look at. `classifier_status` on the same row narrows it further.
    ClassifierError,
    /// A downgrade the arithmetic could not price, because the prefix table did
    /// not answer and §2's `read₀ + write₀` is exactly what it would have said.
    ///
    /// §8: an unavailable probe is treated as **warm**, never cold, because
    /// cold is the branch that says moving is free — and failing to the
    /// expensive direction on a Redis blip is the mistake this design spent
    /// three measurements finding. Note what still gets through: an
    /// *escalation*, which §2 never cost-gates.
    WarmthUnavailable,
    /// The target model resolves and its provider is missing the credential it
    /// asked for, so it cannot actually be served. Hold on the incumbent.
    ///
    /// Distinct from [`RouteReason::TargetUnresolvable`], which is a model no
    /// provider serves at all. Both are §8 rows and both hold; they differ in
    /// what an operator has to go and fix.
    TargetUnavailable,
    /// `tier_incapable`: every model in the list this request would otherwise
    /// have taken declines something it carries, so it took
    /// [`Routing::default`] instead.
    ///
    /// A third way for a list to be unusable, alongside the two above, and the
    /// only one that is a fact about the *request* rather than about the
    /// gateway's configuration: the same list serves the next turn perfectly
    /// well if that turn asks for less. It exists because the alternative is
    /// invisible — before this, a request the target could not serve was routed
    /// there anyway and came back a 400 that no column distinguished from a
    /// provider having a bad afternoon.
    ///
    /// **Both the list a rule named and the list a continuation runs under.**
    /// The first comes from [`Routing::route_to`] and is a fresh decision; the
    /// second from [`Routing::divert`] and is a continuation whose lineage
    /// outgrew what it was running on — a conversation past the pinned model's
    /// window is the case that produces it. That move is recorded here whether
    /// it lands in the continuation's own list or in the default, because a
    /// continuation's list is its labels' and need not hold the model it
    /// outgrew. The row reads the same because the fact is the same, and
    /// `predicted_model` names the model moved off whenever there was one.
    ///
    /// Takes the default rather than holding, because §8 makes that the *safe*
    /// list rather than the cheap one, and a request we know the cheap list
    /// refuses is exactly what it is for.
    ListIncapable,
    /// `fell_back_in_tier`: a model in the route's list could not be served,
    /// and a later model in the same list served instead.
    ///
    /// §3.1 is the whole reason this variant exists. auto-routing.md §8 holds
    /// that a routing decision failing silently is worse than one failing
    /// loudly, because the symptom is a bill rather than an error — and a
    /// fallback is by construction a silent substitution. So it is never silent
    /// in the data: this reason says an option was stepped over, and
    /// `predicted_model` beside it names which one.
    ///
    /// **Says nothing about *why* the model could not be served.** A cooldown
    /// after a 429, a missing credential, an id no provider resolves: all three
    /// land here, because from the row's point of view they are the same event
    /// — the list answered with something other than its first choice. What
    /// separates them is `error_kind` on the attempt that failed, which is a
    /// row of its own once R7 records refusals.
    ///
    /// It replaces only the reasons that say *which list*
    /// ([`RouteReason::yields_to_fallback`]), never the ones that say what went
    /// wrong with the router.
    FellBackInList,
    /// The list the rules chose had no model on the caller's own subscription
    /// priced at or above its pick, so the turn took the cheapest that any
    /// other list names ([`Routing::use_subscription_models_first`]).
    /// `predicted_model` is what the rules' list would have served.
    SubscriptionFirst,
    /// Classified, and a signal some rule reads came back `not-enough-data`
    /// with no rule naming it: the ask pointed at something whose contents
    /// decide the label, and they were not in the conversation yet. Its target
    /// is the default, arbitrated exactly like [`RouteReason::NoRule`]'s.
    ///
    /// A reason of its own so these turns can be counted apart from the
    /// labels an organization simply wrote no rule for: they are the turns a
    /// re-run on a later continuation exists to settle
    /// (docs/internal/classifier-not-enough-data.md).
    NotEnoughData,
}

impl RouteReason {
    /// Whether a within-list fallback may take this reason's place on the row.
    ///
    /// The column holds one value and a fallback is not always the scarcer
    /// fact. `rule_matched` yields because the rule that chose the list is
    /// recoverable from the row's labels and the config, so nothing is lost.
    /// `pin_unavailable` does not yield, because "Redis was down" is
    /// answerable nowhere else — and a fallback is still legible there from
    /// `predicted_model`, which those reasons otherwise never set.
    fn yields_to_fallback(self) -> bool {
        matches!(
            self,
            RouteReason::DefaultList
                | RouteReason::RuleMatched
                | RouteReason::NoRule
                | RouteReason::NotEnoughData
                | RouteReason::NoSession
                | RouteReason::ClassifierSkipped
                | RouteReason::Inherited
                | RouteReason::SubscriptionFirst
        )
    }

    pub fn as_str(self) -> &'static str {
        match self {
            RouteReason::DefaultList => "default_tier",
            RouteReason::RuleMatched => "rule_matched",
            RouteReason::NoRule => "no_rule",
            RouteReason::Inherited => "inherited",
            RouteReason::PinMissed => "pin_missed",
            RouteReason::PinUnavailable => "pin_unavailable",
            RouteReason::Indeterminate => "indeterminate",
            RouteReason::NoSession => "no_session",
            RouteReason::TargetUnresolvable => "target_unresolvable",
            RouteReason::ClassifierTimeout => "classifier_timeout",
            RouteReason::ClassifierSkipped => "classifier_skipped",
            RouteReason::ClassifierError => "classifier_error",
            RouteReason::WarmthUnavailable => "warmth_unavailable",
            RouteReason::TargetUnavailable => "target_unavailable",
            RouteReason::ListIncapable => "tier_incapable",
            RouteReason::FellBackInList => "fell_back_in_tier",
            RouteReason::SubscriptionFirst => "subscription_first",
            RouteReason::NotEnoughData => "not_enough_data",
        }
    }

    /// Every reason, so that "are they all distinct" is a test rather than a
    /// hope and a report can enumerate the column.
    pub const ALL: [RouteReason; 18] = [
        RouteReason::DefaultList,
        RouteReason::RuleMatched,
        RouteReason::NoRule,
        RouteReason::NotEnoughData,
        RouteReason::Inherited,
        RouteReason::PinMissed,
        RouteReason::PinUnavailable,
        RouteReason::Indeterminate,
        RouteReason::NoSession,
        RouteReason::TargetUnresolvable,
        RouteReason::TargetUnavailable,
        RouteReason::ClassifierTimeout,
        RouteReason::ClassifierSkipped,
        RouteReason::ClassifierError,
        RouteReason::WarmthUnavailable,
        RouteReason::ListIncapable,
        RouteReason::FellBackInList,
        RouteReason::SubscriptionFirst,
    ];
}

/// What the pin table said, in the three states §8 needs it to have.
///
/// Two would be cheaper and would be wrong. "There is no decision" routes to
/// the default; "we could not ask" must not, because doing that on a Redis
/// blip moves every in-flight conversation at once. The type exists so that a
/// caller cannot collapse them by writing `unwrap_or_default`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinLookup {
    /// A decision is in hand.
    Found {
        /// The **gateway** model id it was taken for.
        model: String,
        /// What the deciding turn was labelled ([`crate::pin::Pin::signals`]).
        ///
        /// A continuation's list is what the rules name for these, run again
        /// rather than stored: so a pinned model that is down falls back within
        /// the list the lineage's work calls for, whichever list the model was
        /// first chosen from.
        signals: Labels,
    },
    /// The table answered, and this lineage has no decision.
    Missing,
    /// The table did not answer.
    Unavailable,
}

/// What the router knows about a request by the time it has to answer.
///
/// This is §5's branch table as a closed type, and the closure is the point:
/// every request is exactly one of these four, so there is no fifth state for
/// a caller to invent and no "inherits but nobody read the pin" to handle.
///
/// **R5 splits what R2–R4 called `Own` in two**, because §2's table gives the
/// two halves different work rather than different parameters. An own-lineage
/// harness call *routes by rules* — a string match on what the harness told
/// us, with no classifier call, no pin read and no arithmetic. A developer ask
/// or a subagent spawn *decides* — the whole of §2, incumbent and warmth
/// included. Collapsing them would have meant passing a pin and a probe that
/// one of the two never makes, which is exactly the "no fifth state to invent"
/// property this type exists for.
#[derive(Debug, Clone, PartialEq)]
pub enum Basis {
    /// Serves on whatever this lineage already decided: a continuation, a
    /// harness call riding the developer's prefix, or a `count_tokens`.
    Inherited(PinLookup),
    /// Serves on what the lineage decided, but we could not read the request
    /// well enough to say it *is* a continuation. Same behaviour as
    /// [`Basis::Inherited`] and a different recorded reason, because "we could
    /// not tell" is a fact about the router rather than about the turn.
    Indeterminate(PinLookup),
    /// A harness call that reads a cache prefix of its own: routed by rules on
    /// the kind the harness named, and pinning nothing.
    ///
    /// It gets no `task_type` and wants none — §6's queue predicate and §3's
    /// pin value agree that a decision stored under nobody's own key has
    /// nowhere to put a label. Its list is deterministic from the kind, which
    /// is a string match rather than a Haiku call, and on captured traffic
    /// these outnumber real asks four to one.
    Harness(HarnessPrompt),
    /// A developer ask or a subagent spawn: the only turns that take a decision
    /// and store it under a key of their own.
    Decides {
        /// What the classifier managed to say about it.
        classification: Classification,
        /// The `header` signals the request carried, read before the
        /// classifier would be asked. Beside `classification` rather than in
        /// it, because they are there whatever the classifier did -- which is
        /// what lets an organization with no classifier route on them at all.
        headers: Labels,
        /// What this lineage is already running on, and what leaving it would
        /// cost. §2's `current` and `warmth` in one value, because a warmth
        /// with no incumbent is not a state this design has.
        incumbent: Incumbent,
    },
    /// Any call but a harness's from a request that names no session.
    ///
    /// There is no lineage to hold a decision under, so nothing is inherited
    /// and nothing is classified: a classified choice would govern one call,
    /// and every call after it would land somewhere else. What does give the
    /// whole session one answer is a rule on its `header` signals, which the
    /// client sends on every call alike -- so those rules route it, and the
    /// default takes what they leave.
    Anonymous {
        /// The `header` signals the request carried.
        headers: Labels,
    },
}

/// What the classifier said about a request that decides for itself.
///
/// Two of these four are not classifications at all but fall-throughs, and §8
/// makes both an *inherit*: a decision we could not take is a decision not to
/// move. **R5 took the [`PinLookup`] back off them**, which R4 had folded in —
/// every deciding request now reads the pin, because §2's downgrade branch
/// prices staying against switching and "staying" is the pin. A value carried
/// on two of four variants and needed by all four belongs beside them, not
/// inside them.
///
/// The classifier runs on exactly the turns that [`crate::turn::Turn::pins`],
/// which is why the label has somewhere to live: §3's pin value carries it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Classification {
    /// The classifier answered, and from R5 the rules read this: a value per
    /// signal, keyed by the name the organization gave it.
    ///
    /// Every `llm` signal, never some: the schema requires all of them and
    /// [`crate::classify::Question::labels_of`] refuses a half-read answer.
    /// Header signals ride in the same map once they are read, which is why a
    /// rule on one is compared exactly like a rule on the other.
    Labelled(Labels),
    /// Nothing was asked: a gateway with no `classifier:` section, or any
    /// deployment still on R3's behaviour. **No label to match on at all**,
    /// which is what [`RouteReason::DefaultList`] now means and what separates
    /// it from [`RouteReason::NoRule`].
    NotAttempted,
    /// A classifier is configured and was not asked, because no rule reads an
    /// `llm` signal (signals.md §8). The rules still run on the header signals
    /// in [`Basis::Decides::headers`], exactly as under
    /// [`Classification::NotAttempted`]; only a turn with none at all is
    /// [`RouteReason::ClassifierSkipped`].
    Skipped,
    /// It ran and did not answer in time. Hold.
    TimedOut,
    /// It ran and gave back nothing usable. Hold.
    Failed,
}

/// What this lineage is already running on, and what leaving it would cost.
///
/// The two halves are one type because they are only ever useful together:
/// warmth is a question about the *incumbent's* prefix, so there is no such
/// thing as a warmth reading with nothing to hold against. Keeping them apart
/// would make `(None, Warm)` representable, and that pair has no meaning.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Incumbent {
    /// Nothing to hold against: no decision for this lineage, the last one
    /// expired, or the pin table did not answer.
    ///
    /// §2 applies the target in all three cases — there is no incumbent to
    /// price staying on — and `pin_hit`, recorded beside the route, is what
    /// tells a real miss from a Redis blip. That column is not lossy, so this
    /// one does not have to repeat it.
    None,
    /// A decision is in hand, on this **gateway** model id.
    Running {
        model: String,
        /// What the prefix table said about that model's cache for this
        /// conversation.
        warmth: Probe,
    },
}

/// The prefix table's answer, or the fact that it did not give one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    Known(Warmth),
    /// §8: **treat as warm**, never cold. `Cold` is the branch that says moving
    /// is free, so reading a Redis blip as cold buys a full prefix rebuild the
    /// router priced at zero — the expensive direction, and the error class
    /// this whole table exists to have none of.
    Unavailable,
}

/// What only the registry and the price table can say about a candidate model.
///
/// Supplied by the caller rather than looked up here, and that is deliberate:
/// §2's arithmetic is a function of five rates and nothing else, so threading a
/// `Registry`, a wire and a transport through [`Routing::resolve`] would make
/// the one table worth walking exhaustively in a test need a provider config to
/// walk it. `app::proxy` holds all three already.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelFacts {
    /// The five per-million rates, or `None` when no price list covers this
    /// model. A downgrade that cannot be priced is one that cannot be
    /// justified, so it holds.
    pub price: Option<ModelPrice>,
    /// The provider resolves and is missing the credential it asked for, so
    /// the model cannot actually be served (§8, `target_unavailable`).
    pub unavailable: bool,
    /// Something recently failed on this model in a way worth avoiding, and the
    /// cooldown has not lapsed. See [`crate::health`].
    ///
    /// Its own field rather than folded into `unavailable`, because the two are
    /// different facts with different right answers: this one is a guess that
    /// expires and the other is a configuration an operator has to go and fix.
    /// Collapsing them would make a rate limit look like a missing credential
    /// in the only column that could tell them apart.
    pub down: bool,
    /// The TTL this request's cache writes would carry if this model served
    /// it, which prices both the rebuild and every token a call appends.
    ///
    /// A fact about the *pair*, not the model: the client's own breakpoint
    /// where the body reaches a Messages upstream as sent, and five minutes
    /// where the gateway converted it (`translate::mark_anthropic_cache_points`
    /// writes breakpoints that name no TTL). The gateway knows both halves;
    /// see `app::write_ttl`.
    pub write_ttl: CacheTtl,
    /// Served on the caller's own subscription: this request carries their
    /// credential and this model's provider is sent it. Per request, like
    /// `down`, because it depends on who is asking.
    ///
    /// The one place a price list is silent about whose money it is. See the
    /// equal-rank branch of [`Routing::arbitrate`].
    pub callers_subscription: bool,
}

/// How [`Routing::resolve`] asks about a model it is thinking of routing to.
///
/// `None` from [`Models::look_up`] means *nothing in the registry serves this
/// id* — §8's `target_unresolvable`.
pub trait Models {
    fn look_up(&self, gateway_model: &str) -> Option<ModelFacts>;

    /// What this model declines to serve.
    ///
    /// Separate from [`ModelFacts`] rather than a field on it, because that type
    /// is `Copy` and [`Capabilities`] holds a list. Defaulted to "declares
    /// nothing", which is the permissive answer and therefore the same
    /// behaviour every caller had before capabilities existed — see
    /// [`crate::capability`] for why absent is permissive.
    fn capabilities(&self, gateway_model: &str) -> Capabilities {
        let _ = gateway_model;
        Capabilities::default()
    }

    /// What this model *already* holds, in its own cache scope.
    ///
    /// §3: warmth is a question about a model, not about a conversation, so a
    /// model we routed away from still reads warm inside its TTL. That credit
    /// is what [`Routing::expected_value`] subtracts from the rebuild.
    ///
    /// **The polarity is the opposite of the incumbent's**, and deliberately so.
    /// On the incumbent an unknown reads *warm* ([`Probe::Unavailable`]), since
    /// cold is the branch that says moving is free. On a target, warm is the
    /// branch that makes moving look cheap, so an unknown reads *cold* — zero
    /// credit. Both rules land on *hold*, which is the bias the whole ladder
    /// has; they only look contradictory written side by side.
    ///
    /// Defaulted to cold for the same reason [`Models::capabilities`] is
    /// defaulted: cold is both the conservative answer and the behaviour every
    /// caller had before a target was ever probed.
    fn warmth(&self, gateway_model: &str) -> Probe {
        let _ = gateway_model;
        Probe::Known(Warmth::Cold)
    }
}

impl<F: Fn(&str) -> Option<ModelFacts>> Models for F {
    fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
        self(gateway_model)
    }
}

/// §2's arithmetic, both sides kept rather than reduced to a boolean.
///
/// The two numbers are what a savings report subtracts and what a disagreement
/// is argued from, so collapsing them to "move" at the point of computation
/// would throw away the only evidence that the decision was right.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ev {
    /// What the horizon costs on the incumbent, reading a prefix that is
    /// already built.
    pub stay_usd: f64,
    /// What it costs on the target, paying to build that prefix once first.
    pub switch_usd: f64,
}

impl Ev {
    /// `move when stay − switch > threshold`.
    pub fn favours_switching(self, threshold_usd: f64) -> bool {
        self.stay_usd - self.switch_usd > threshold_usd
    }

    /// What the move is worth over the horizon. Negative means switching costs
    /// more than staying.
    pub fn saving_usd(self) -> f64 {
        self.stay_usd - self.switch_usd
    }
}

/// What the router decided, before the registry is asked about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// The list this route was drawn from, and the one [`Routing::divert`]
    /// picks again within when `model` cannot serve.
    pub list: List,
    /// The gateway model id to resolve and serve. Never the upstream name:
    /// a pin stores this, and re-resolving it through the registry on each
    /// request is what makes a config edit that repoints a provider take
    /// effect.
    pub model: String,
    pub reason: RouteReason,
    /// What the **rules** named, before the escalate-or-hold comparison had its
    /// say. `None` on a request that took no decision of its own.
    ///
    /// This is §12's `predicted_model`, and R5 needs it for a reason that is
    /// not obvious: a hold records [`RouteReason::Inherited`], which is exactly
    /// what a continuation records. Without this column an EV hold and an
    /// ordinary mid-turn call are the same row, and "how often did the
    /// arithmetic decide not to move, and what did that cost" — R6's whole
    /// question — has no answer. Where it differs from `model`, something held.
    pub predicted: Option<String>,
    /// The credit §2's arithmetic gave the target for a prefix it **already
    /// held**, after the clamp — the number that actually moved the money.
    ///
    /// `None` wherever the arithmetic did not run: no incumbent, a cold one, an
    /// escalation, the same model, a price it could not find. `Some(0)` is the
    /// arithmetic running against a target that held nothing, which is how every
    /// downgrade priced before targets were probed at all, and it is worth
    /// telling apart from *not asked*.
    ///
    /// The post-clamp figure rather than the raw probe, deliberately: the two
    /// differ exactly when the target's entry describes a longer prefix than the
    /// incumbent's, and recording the raw one would leave the clamp — the thing
    /// standing between the formula and a manufactured saving — invisible.
    pub target_prefix_tokens: Option<u64>,
}

// No `PartialEq`: it carries a `ResolveError`, which wraps the registry's own
// diagnostics. Tests match on the variant, which is the part that is a promise.
#[derive(Debug, thiserror::Error)]
pub enum RoutingError {
    #[error("routing: {0} names no models; a list with no model cannot serve anything")]
    EmptyList(List),
    #[error(
        "routing: `{model}` has no rank price. `rank_prices` is written at publish from each \
         listed model's output price, and the router ranks by it; republish, and if it is still \
         missing, the price table has no rate for this model. A custom provider's model is \
         ranked only by the `rates` written on it"
    )]
    MissingRankPrice { model: String },
    #[error(
        "routing: rule {index} matches on `{name}`, which is not a signal this configuration \
         defines. A rule on a dimension nothing fills routes nothing and looks configured. \
         Defined: {known}"
    )]
    UnknownSignal {
        index: usize,
        name: String,
        known: String,
    },
    #[error(
        "routing: rule {index} matches on {signal} `{name}`, which the classifier never \
         emits. A name that matches nothing routes nothing and looks configured. Known: {known}"
    )]
    UnknownSignalValue {
        index: usize,
        signal: String,
        name: String,
        known: String,
    },
    #[error(
        "routing: rule {index} matches on harness_prompt `{name}`, which turn detection never \
         reports. A name that matches nothing routes nothing and looks configured. Known: {known}"
    )]
    UnknownHarnessPrompt {
        index: usize,
        name: String,
        known: String,
    },
    #[error(
        "routing: rule {index} matches on nothing, so it would match every request and shadow \
         every rule after it. `default` is where a request with nothing to match on \
         belongs; a second catch-all is a second place to look."
    )]
    EmptyMatch { index: usize },
    #[error(
        "routing: rule {index} states a harness_prompt alongside a signal, so it describes a \
         turn that does not exist -- a harness turn is never classified and carries no signal, \
         and a classified turn carries no harness prompt. Every name in it is real, which is why it \
         reads as configured while matching nothing. Split it into two rules."
    )]
    UnmatchableMatch { index: usize },
    #[error(
        "routing: rules {first} and {second} overlap on {overlap} but neither is strictly \
         narrower than the other, and they name different lists. The narrowest matching rule \
         wins, so a turn in the overlap has no answer. Either make one a strict subset of the \
         other, or split the overlap into its own rule."
    )]
    AmbiguousRules {
        first: usize,
        second: usize,
        /// The dimensions the two rules intersect on. A count of turn-shapes
        /// was the old field, and a count over a header signal's infinite
        /// value set is not a number -- the dimensions are the more useful
        /// thing to be told anyway.
        overlap: String,
    },
    #[error(
        "routing: model_id `{0}` is also configured as a provider model. It is a routing \
         instruction, not a model, and a provider claiming the name would serve it instead \
         of routing it"
    )]
    ModelIdIsAProviderModel(String),
    #[error(
        "routing: {list} names `{model}`, which is an alias. A list is already a fallback \
         chain, so it names `provider/model` ids -- one of: {options}"
    )]
    ListNamesAlias {
        list: List,
        model: String,
        options: String,
    },
    #[error(
        "routing: {list} lists model `{model}` twice. The second entry can never be reached: \
         whatever made the first unservable makes this one unservable too, so a typo here \
         silently shortens the fallback list"
    )]
    DuplicateListModel { list: List, model: String },
    #[error(
        "routing: {list} names model `{model}`, which this gateway cannot serve to a {wire} \
         client: {source}"
    )]
    UnservableListModel {
        list: List,
        model: String,
        wire: Wire,
        // Boxed: unboxed it makes this enum, and every `ConfigError` that
        // wraps one, large enough for clippy to object -- for a variant built
        // once, at startup, on the way to exiting.
        #[source]
        source: Box<crate::registry::ResolveError>,
    },
}

impl Routing {
    /// Everything checkable without a registry: the shape of the lists and the
    /// names the rules match on. Each listed model's rank is checked beside
    /// its servability ([`Routing::check_servable`]).
    ///
    /// Separate from [`Routing::check_servable`] because this half needs no
    /// providers, so a config file can be checked without credentials — which
    /// is what makes the shipped-config tests run anywhere.
    pub fn check(&self) -> Result<(), RoutingError> {
        for (list, models) in self.lists() {
            if models.is_empty() {
                return Err(RoutingError::EmptyList(list));
            }
            let mut seen = std::collections::HashSet::new();
            for model in models {
                if !seen.insert(model.as_str()) {
                    return Err(RoutingError::DuplicateListModel {
                        list,
                        model: model.clone(),
                    });
                }
            }
        }

        for (index, rule) in self.rules.iter().enumerate() {
            // §7: the names are validated at load, like `effort:` and for the
            // same reason. `security_moniter` would otherwise parse, match
            // nothing, route nothing and look configured -- and the cost of
            // that is silent, because the traffic simply lands on the default
            // tier as if no rule had been written.
            if rule.matches.is_empty() {
                return Err(RoutingError::EmptyMatch { index });
            }
            for name in &rule.matches.harness_prompt {
                if name == "*" {
                    return Err(RoutingError::EmptyMatch { index });
                }
                if !HarnessPrompt::ALL.iter().any(|p| covers(name, p.as_str())) {
                    return Err(RoutingError::UnknownHarnessPrompt {
                        index,
                        name: name.clone(),
                        known: names(HarnessPrompt::ALL.iter().map(|p| p.as_str())),
                    });
                }
            }
            for (signal_name, patterns) in &rule.matches.signals {
                let Some(signal) = self.signals.get(signal_name) else {
                    return Err(RoutingError::UnknownSignal {
                        index,
                        name: signal_name.clone(),
                        known: names(self.signals.names()),
                    });
                };
                for name in patterns {
                    if name == "*" {
                        return Err(RoutingError::EmptyMatch { index });
                    }
                    // A pattern on a declared signal is checked by asking
                    // whether it covers anything the classifier can actually
                    // emit, which is the same question for an exact name and
                    // for a glob -- and the same failure either way: a rule
                    // that looks configured, matches nothing and routes
                    // nothing. A header signal declares nothing to ask.
                    if signal.is_declared() && !signal.answers().any(|v| covers(name, v)) {
                        return Err(RoutingError::UnknownSignalValue {
                            index,
                            signal: signal_name.clone(),
                            name: name.clone(),
                            known: names(signal.answers()),
                        });
                    }
                }
            }
            // A rule whose names are all real but whose combination describes
            // no turn there is. `{harness_prompt: [...], task_type: [...]}` is
            // the way to write one: a harness turn is never classified, so
            // nothing carries both. Every name in it validates, which is
            // exactly why it needs its own check -- the failure is otherwise a
            // rule that reads as configured and can never fire.
            if rule.matches.footprint(&self.signals).is_empty() {
                return Err(RoutingError::UnmatchableMatch { index });
            }
        }
        self.check_comparable()?;
        Ok(())
    }

    /// Two rules may overlap only if one is strictly narrower than the other.
    ///
    /// This is what makes [`Routing::by_rules`]'s "narrowest wins" a definition
    /// rather than a tie-break. Where one rule's coverage is a strict subset of
    /// another's, "more specific" means something and the narrower one is the
    /// answer. Where the two merely *intersect* -- `{task_type: [coding:plan]}`
    /// and `{complexity: [trivial]}`, which collide on exactly one turn-shape
    /// and each cover three the other does not -- neither is more specific, and
    /// any rule for picking between them would be this file inventing a
    /// preference the operator did not express.
    ///
    /// So it is refused at load, naming both rules. Overlap is fine when both
    /// name the same list -- the same models in the same order -- because then
    /// the ambiguity has no consequence: the turn routes the same way whichever
    /// rule is said to have won. The same models in another order is a
    /// different fallback, and so a different answer.
    fn check_comparable(&self) -> Result<(), RoutingError> {
        let footprints: Vec<Footprint> = self
            .rules
            .iter()
            .map(|r| r.matches.footprint(&self.signals))
            .collect();
        for first in 0..self.rules.len() {
            for second in (first + 1)..self.rules.len() {
                if self.rules[first].models == self.rules[second].models {
                    continue;
                }
                let (a, b) = (&footprints[first], &footprints[second]);
                let (a_in_b, b_in_a) = (a.is_subset(b), b.is_subset(a));
                // *Strictly* nested. Equal coverage passes both subset tests,
                // and then neither rule is narrower and file order would decide
                // -- two spellings of one rule sent to two lists, which is
                // exactly the ambiguity this check exists to refuse.
                if !a.intersects(b) || a_in_b != b_in_a {
                    continue;
                }
                let mut overlap = self.rules[first].matches.dimensions();
                for dimension in self.rules[second].matches.dimensions() {
                    if !overlap.contains(&dimension) {
                        overlap.push(dimension);
                    }
                }
                return Err(RoutingError::AmbiguousRules {
                    first,
                    second,
                    overlap: overlap.join(", "),
                });
            }
        }
        Ok(())
    }

    /// Whether any rule reads an `llm` signal -- and so whether a deciding
    /// turn has to wait for the classifier at all (signals.md §8).
    ///
    /// Checkable at publish, and the check is on names: a rule stating an
    /// `llm` signal needs its answer on the request path; a rule on header
    /// signals or `harness_prompt` alone does not.
    pub fn reads_llm_signal(&self) -> bool {
        self.rules.iter().any(|rule| {
            rule.matches.signals.iter().any(|(name, patterns)| {
                !patterns.is_empty() && self.signals.get(name).is_some_and(Signal::is_declared)
            })
        })
    }

    /// Whether a signal some rule reads came back
    /// [`crate::signal::NOT_ENOUGH_DATA`]: the turn a re-run exists for.
    ///
    /// Only a rule-read signal counts, the same test [`Routing::reads_llm_signal`]
    /// makes for skipping the classifier: a signal nothing routes on decides
    /// nothing whether it is known or not, so not knowing it is no reason to
    /// ask again. A rule that *names* the answer does not settle it. It says
    /// where such a turn runs until the contents arrive, and the label it
    /// would have had is still unknown.
    pub fn lacks_data(&self, labels: &Labels) -> bool {
        self.rule_read_llm_signals().any(|signal| {
            labels.get(signal).map(String::as_str) == Some(crate::signal::NOT_ENOUGH_DATA)
        })
    }

    /// The `llm` signals at least one rule states, by name.
    fn rule_read_llm_signals(&self) -> impl Iterator<Item = &str> {
        self.signals.llm().map(|s| s.name.as_str()).filter(|name| {
            self.rules.iter().any(|rule| {
                rule.matches
                    .signals
                    .get(*name)
                    .is_some_and(|patterns| !patterns.is_empty())
            })
        })
    }

    /// Every model this could route to, resolved through the registry now
    /// rather than on the first request that needs it.
    ///
    /// Checked on **both** wires the gateway resolves with, and that is the
    /// point rather than thoroughness for its own sake: reachability is a
    /// property of the pair, so a listed model that a Claude Code client can
    /// reach and a Codex client cannot is a config that works until the day
    /// someone points Codex at it. `app::proxy` collapses chat-completions
    /// callers onto [`Wire::OpenaiResponses`], so those two are the whole set.
    ///
    /// A model in several lists is checked once, and named against the first.
    ///
    /// **And every one is ranked** ([`Routing::rank_prices`]): load refuses a
    /// listed model with no rank, which has no place in any comparison
    /// `arbitrate` makes. Checked here, after the model resolves, so a model
    /// nothing serves is refused for that rather than for having no price --
    /// compiling ranks only what a provider serves.
    pub fn check_servable(&self, registry: &Registry) -> Result<(), RoutingError> {
        if registry.configures_model(&self.model_id) {
            return Err(RoutingError::ModelIdIsAProviderModel(self.model_id.clone()));
        }
        let mut checked = BTreeSet::new();
        for (list, models) in self.lists() {
            for model in models {
                if !checked.insert(model.as_str()) {
                    continue;
                }
                if let Some(options) = registry.alias_options(model) {
                    return Err(RoutingError::ListNamesAlias {
                        list,
                        model: model.clone(),
                        options: options.join(", "),
                    });
                }
                for wire in [Wire::AnthropicMessages, Wire::OpenaiResponses] {
                    registry.resolve(model, wire).map_err(|source| {
                        RoutingError::UnservableListModel {
                            list,
                            model: model.clone(),
                            wire,
                            source: Box::new(source),
                        }
                    })?;
                }
                if !self.rank_prices.contains_key(model) {
                    return Err(RoutingError::MissingRankPrice {
                        model: model.clone(),
                    });
                }
            }
        }
        Ok(())
    }

    /// Whether this request is the router's to answer at all.
    ///
    /// `false` for every named model, which is the verbatim-relay guarantee
    /// expressed as a return type: a client that named a model takes a branch
    /// that does nothing at all — no parse, no pin read, no decision.
    ///
    /// A `[1m]` suffix is stripped first, the same way [`crate::registry`] does
    /// it and for the same reason written down there: Claude Code documents
    /// stripping the marker itself, and a client that sends it anyway must land
    /// where the bare id does. Defensive rather than required — without it a
    /// literal `tuneloop-auto[1m]` misses here, falls through as a named model,
    /// resolves against no provider, and 404s.
    ///
    /// **The suffix is not a model restriction**, and could not be: both
    /// spellings arrive identical, so the router never learns which one was
    /// asked for. What makes the id's promise true is the per-turn window
    /// filter, which runs on every routed request either way.
    pub fn routes(&self, requested: &str) -> bool {
        crate::registry::strip_1m_suffix(requested) == self.model_id
    }

    /// §5's branch table and §2's decision: what a routed request is served on,
    /// and why.
    ///
    /// Pure, and deliberately so. Everything that can fail — reading the body,
    /// reading the pin, probing the prefix table, reaching the registry — has
    /// already happened by the time this is called and arrives as a [`Basis`]
    /// or an answer from `models`. What is left is a table and some
    /// arithmetic, which is the part worth being able to walk exhaustively in
    /// a test.
    pub fn resolve(&self, basis: Basis, models: &dyn Models, demands: &Demands) -> Route {
        let route = self.decide_route(basis, models, demands);
        // Last, and on every branch. Most of the table holds rather than
        // chooses -- a pin, an EV hold, a classifier fall-through -- so a
        // fallback wired only into list selection would leave every
        // continuation to discover the failure itself, which is most of the
        // traffic in a tool loop and the case §3.2 says the memo is *for*.
        self.divert(route, models, demands)
    }

    fn decide_route(&self, basis: Basis, models: &dyn Models, demands: &Demands) -> Route {
        match basis {
            // Routed by rules on the kind the harness named, and pinning
            // nothing. No incumbent is read for it and none is wanted: it does
            // not share the developer's cache, so there is nothing of theirs
            // for it to hold or to break.
            Basis::Harness(prompt) => {
                let (target, _) = self.by_rules(None, Some(prompt), models, demands);
                self.applied(target, models, None, demands)
            }
            Basis::Decides {
                classification,
                headers,
                incumbent,
            } => self.decide(classification, headers, incumbent, models, demands),
            // No lineage, so no incumbent, no classifier and no arithmetic:
            // a rule on the request's own headers, or the default.
            Basis::Anonymous { headers } => {
                let labels = (!headers.is_empty()).then_some(headers);
                match self.by_rules(labels.as_ref(), None, models, demands) {
                    (target, true) => self.applied(target, models, None, demands),
                    (_, false) => self.default_route(RouteReason::NoSession, models, demands),
                }
            }
            Basis::Inherited(pin) => self.inherit(pin, models, demands),
            Basis::Indeterminate(pin) => {
                // Two of §8's rows apply at once here — "body unparseable" and,
                // where there was nothing to inherit, "pin absent" — and this
                // is the one place they are ranked.
                //
                // `indeterminate` wins, and the reason is which question the
                // column is the only answer to. "How much traffic can we not
                // read" is answerable *nowhere else*, and the whole
                // `openai_chat_completions` wire lives in it. "Was there a
                // decision in hand" is answered exactly by `pin_hit`, which is
                // recorded beside this and is not lossy. So the row keeps the
                // fact that has no other home.
                self.held(pin, RouteReason::Indeterminate, models, demands)
            }
        }
    }

    /// §2's `decide`, in §2's order — and the order is the part an earlier
    /// draft of the design had backwards.
    ///
    /// **The arithmetic cannot run before the classification**, because it
    /// prices staying against switching *to a target*, and the target comes
    /// from the rules, which read the classification. So: label, then rules,
    /// then the escalate-or-hold comparison, then — on a downgrade alone — the
    /// money.
    fn decide(
        &self,
        classification: Classification,
        headers: Labels,
        incumbent: Incumbent,
        models: &dyn Models,
        demands: &Demands,
    ) -> Route {
        let skipped = classification == Classification::Skipped;
        let labels = match classification {
            Classification::Labelled(mut labels) => {
                labels.extend(headers);
                Some(labels)
            }
            // Nothing was asked, or nothing needed asking: the rules read what
            // the request carried, which may be nothing at all.
            Classification::NotAttempted | Classification::Skipped => {
                (!headers.is_empty()).then_some(headers)
            }
            // §8's fall-throughs: hold rather than deciding blind. Unknown
            // must default to hold, which is the same rule that makes an
            // unavailable probe read warm. A classifier that is down would
            // otherwise send every fresh ask to the default at once.
            //
            // The hold's list is what the rules name for the labels this turn
            // does carry -- its headers, which are what its pin will store --
            // so a held model that cannot serve falls back where this
            // lineage's continuations will.
            Classification::TimedOut | Classification::Failed => {
                let reason = if classification == Classification::TimedOut {
                    RouteReason::ClassifierTimeout
                } else {
                    RouteReason::ClassifierError
                };
                let headers = (!headers.is_empty()).then_some(headers);
                let list = self.list_for(headers.as_ref(), None);
                return self.hold_or_default(incumbent, reason, list, models, demands);
            }
        };

        let (mut target, matched) = self.by_rules(labels.as_ref(), None, models, demands);
        // The default for a label no rule names, as for any unmatched label --
        // recorded apart when the label was a rule-read signal's
        // `not-enough-data`. Only where the rules' own answer was `no_rule`: a
        // fallback within the default keeps the reason that says so.
        if !matched
            && target.reason == RouteReason::NoRule
            && labels
                .as_ref()
                .is_some_and(|labels| self.lacks_data(labels))
        {
            target.reason = RouteReason::NotEnoughData;
        }
        if !matched && labels.is_none() {
            // **Nothing was labelled, so nothing is asking us to move** -- §8's
            // rule that unknown defaults to hold. A labelled turn that no rule
            // names is different, and goes on below: its target is the
            // default, arbitrated like any other, so it escalates to it and
            // downgrades to it only where the arithmetic says so. That holds
            // for a header label on a turn whose classifier was skipped, too:
            // the skip means no rule asked the classifier anything, not that
            // the label the turn did carry is unknown.
            //
            // An unmatched label is one the organization wrote no rule for --
            // `coding:implement` under rules naming only explore, email and
            // plan -- and the default is what an operator means by
            // "everything else". Where the default is the dearest model an
            // `other` turn escalates, so name `other` in a rule to keep it cheap.
            let reason = if skipped {
                RouteReason::ClassifierSkipped
            } else {
                target.reason
            };
            let mut held = self.hold_or_default(incumbent, reason, target.list, models, demands);
            // The counterfactual still records where the rules came out, so
            // `predicted_model != route_model` keeps meaning "something held
            // this" whether the something was the arithmetic or the absence of
            // a rule.
            held.predicted = target.predicted;
            return held;
        }
        self.arbitrate(target, incumbent, models, demands)
    }

    /// The rules, narrowest match wins. See [`Routing::rules`] for what that
    /// means and why file order stopped being an answer.
    ///
    /// A fold that takes a later match only when it is inside the one in hand,
    /// so if `check` were ever to let an incomparable pair through, the
    /// behaviour degrades to R5's file order rather than to something
    /// arbitrary. That is a safety net on the request path, not a second rule
    /// an operator has to know — `check` refuses the config that would reach
    /// it. Given `check`, rules of different lists that both match are nested,
    /// so the fold ends on the narrowest.
    fn rule_for(&self, labels: Option<&Labels>, prompt: Option<HarnessPrompt>) -> Option<usize> {
        self.rules
            .iter()
            .enumerate()
            .filter(|(_, rule)| rule.matches.reads(labels, prompt))
            .map(|(index, rule)| (index, rule.matches.footprint(&self.signals)))
            .reduce(|best, next| {
                if next.1.is_subset(&best.1) {
                    next
                } else {
                    best
                }
            })
            .map(|(index, _)| index)
    }

    /// The list the rules name for these labels: the narrowest matching rule's,
    /// or [`Routing::default`].
    pub fn list_for(&self, labels: Option<&Labels>, prompt: Option<HarnessPrompt>) -> List {
        self.rule_for(labels, prompt)
            .map_or(List::Default, List::Rule)
    }

    /// The rules, narrowest match wins ([`Routing::rule_for`]), and the route
    /// the chosen list gives.
    ///
    /// Returns **whether a rule matched** alongside the route, rather than
    /// leaving the caller to read that back off `reason == rule_matched`, which
    /// is what it used to do. A within-list fallback overwrites the reason, so
    /// the old test quietly became "no rule matched" for every request that
    /// stepped over a rate-limited model — sending it to `hold_or_default` and
    /// undoing the rule that had in fact matched. The two facts are separate
    /// and are now returned separately.
    fn by_rules(
        &self,
        labels: Option<&Labels>,
        prompt: Option<HarnessPrompt>,
        models: &dyn Models,
        demands: &Demands,
    ) -> (Route, bool) {
        if let Some(index) = self.rule_for(labels, prompt) {
            return (
                self.route_to(List::Rule(index), RouteReason::RuleMatched, models, demands),
                true,
            );
        }
        // Nothing matched, and *which* nothing decides the name. A turn that
        // arrived with something to match on and found no rule is `no_rule`;
        // one that arrived with nothing is `default_tier`. R3 and R4 held that
        // distinction back so R5's arrival would be visible on the row.
        let had_something_to_match_on = labels.is_some() || prompt.is_some();
        let mut route = self.default_route(
            if had_something_to_match_on {
                RouteReason::NoRule
            } else {
                RouteReason::DefaultList
            },
            models,
            demands,
        );
        // The rules *were* consulted and the default is what they came to, so
        // this is a prediction like any other -- and it has to be recorded as
        // one, or a lineage held against the default would look like a request
        // that never decided.
        //
        // `get_or_insert` rather than an assignment, because `default_route`
        // sets this when it stepped over a model that could not be served, and
        // that answer is the more specific one: what the rules came to is the
        // default, and which of its models was skipped is recoverable nowhere
        // else.
        route.predicted.get_or_insert_with(|| route.model.clone());
        (route, false)
    }

    /// §2's escalate-or-hold, and the expected-value arithmetic on the one
    /// branch that needs it.
    ///
    /// ```text
    /// if pin is absent                                -> apply(target)   # nothing to hold against
    /// if warmth is Cold or Unmarked                   -> apply(target)   # a move is free
    /// if target is the model already running          -> hold            # nothing to move
    /// if price(target) > price(current)               -> apply(target)   # escalate, never cost-gated
    /// if price(target) == price(current)
    ///    and target is the caller's subscription
    ///    and current is not                           -> apply(target)   # back from a metered fallback
    /// otherwise                                       -> apply(target) iff EV is positive
    /// ```
    ///
    /// `price` is [`Routing::rank`]: the output price frozen at publish, of
    /// the model the target's list *picked* rather than of its head -- a rule
    /// whose first model is down is ranked by the fallback that serves.
    ///
    /// **Equal rank goes to the arithmetic** rather than holding by rule. Two
    /// equally priced models on a warm cache hold, because switching rebuilds
    /// the prefix and saves nothing; two with equal output price and different
    /// input or cache rates get a real comparison.
    ///
    /// The EV is priced against **what the target already holds**
    /// ([`Models::warmth`]), not against an empty cache.
    fn arbitrate(
        &self,
        target: Route,
        incumbent: Incumbent,
        models: &dyn Models,
        demands: &Demands,
    ) -> Route {
        let Incumbent::Running { model, warmth } = incumbent else {
            return self.applied(target, models, None, demands);
        };
        // The flag parks sessions on climbed subscription models. Once the
        // caller's subscription is out, the warm cache this would hold is on a
        // model that cannot serve, so there is nothing to hold and the target
        // applies, as it would against a cold one. Holding would divert the
        // session to its list's metered pick: a dearer model, in money.
        if self.use_subscription_models_first
            && on_subscription(models, &model)
            && !is_servable(models, &model)
        {
            return self.applied(target, models, None, demands);
        }
        // §3's orphan rule, one level up from `inherit`: a pinned model no list
        // names has no rank, and rank is what every comparison below is made
        // of. Nothing to hold against, so the target applies.
        let Some(current_rank) = self.rank(&model) else {
            return self.applied(target, models, None, demands);
        };
        let hold = Route {
            // The target's list, which is what the rules name now: a held
            // model that cannot serve falls back within it, as this lineage's
            // continuations will.
            list: target.list,
            model: model.clone(),
            reason: RouteReason::Inherited,
            // What we would have moved to, carried onto the row that did not
            // move. This is the only trace an EV hold leaves.
            predicted: target.predicted.clone(),
            // Filled in below, on the one branch that reaches the arithmetic.
            // Every earlier return is a hold that was never priced.
            target_prefix_tokens: None,
        };
        let Some(target_rank) = self.rank(&target.model) else {
            return hold;
        };

        // A move is free when there is no live prefix to rebuild. Nothing below
        // this point needs a price, which is also why the probe is the *first*
        // thing §2 does with an incumbent.
        let tokens = match warmth {
            Probe::Known(Warmth::Cold | Warmth::Unmarked) => {
                return self.applied(target, models, Some(hold), demands);
            }
            Probe::Known(Warmth::Warm { tokens }) => Some(tokens),
            // Treated as warm -- see `Probe::Unavailable`. Note that this does
            // not short-circuit to a hold: the escalation branch below is next,
            // and §2 never cost-gates an escalation.
            Probe::Unavailable => None,
        };

        // The rules named what is already running. Not a question for the
        // arithmetic, which would price a model against itself, and not one
        // for the probe either: a Redis blip does not make staying put a
        // `warmth_unavailable` hold.
        if target.model == model {
            return hold;
        }
        // **Escalation is never cost-gated.** That is the product's quality
        // claim, and it is the one branch that does not care what the cache is
        // worth or whether we could find out.
        if target_rank > current_rank {
            return self.applied(target, models, Some(hold), demands);
        }
        // The session is on a metered fallback and the pick is the caller's
        // own subscription again, at the same price. A window 429 moved it here
        // and the pin followed, so without this it pays per call for the rest
        // of its life once the window resets. The rebuild lands on the
        // subscription; staying is what costs money -- and list prices, which
        // are all the arithmetic sees, cannot say so.
        if target_rank == current_rank
            && on_subscription(models, &target.model)
            && !on_subscription(models, &model)
        {
            return self.applied(target, models, Some(hold), demands);
        }

        // A downgrade or an equal rank against a warm cache: the branches EV
        // governs.
        let Some(tokens) = tokens else {
            // §8: the probe did not answer, and `read₀ + write₀` is exactly
            // what it would have said. Hold, and name which of the two it was
            // -- `inherited` here would make a Redis outage look like ordinary
            // hysteresis.
            return Route {
                reason: RouteReason::WarmthUnavailable,
                ..hold
            };
        };
        let rates = |facts: ModelFacts| facts.price.map(|price| price.rates(facts.write_ttl));
        let (Some(from), Some(to)) = (
            models.look_up(&model).and_then(rates),
            models.look_up(&target.model).and_then(rates),
        ) else {
            // A move that cannot be priced is one that cannot be justified.
            // Escalation already went through above, so refusing here costs
            // quality nothing.
            return hold;
        };
        // §3: the target may already hold a prefix of its own -- a switch-back
        // inside the old model's TTL, or a sibling lineage that warmed the
        // shared scope. An unknown reads cold here; see `Models::warmth` for why
        // that is the opposite of the incumbent's rule and still the same bias.
        let held = match models.warmth(&target.model) {
            Probe::Known(warmth) => warmth.tokens(),
            Probe::Unavailable => 0,
        };
        let mut route = if self
            .expected_value(from, to, tokens, held)
            .favours_switching(self.switch_threshold_usd)
        {
            self.applied(target, models, Some(hold), demands)
        } else {
            hold
        };
        // Recorded on both outcomes, because the interesting row is the one that
        // still held: `Some(0)` beside an `inherited` says the arithmetic ran
        // and found nothing to credit, which is a different fact from never
        // having asked. The same clamp `expected_value` applies -- the recorded
        // number has to be the one that entered the formula, not the raw probe.
        route.target_prefix_tokens = Some(held.min(tokens));
        route
    }

    /// §2's arithmetic, over `H` calls that each append `g` tokens:
    ///
    /// ```text
    /// held   = min(target_prefix_tokens, prefix_tokens)
    /// build  = prefix_tokens - held
    /// stay   = Σᵢ₌₀ (prefix + i·g) · pin.read               + H · g · pin.write   + H · out · pin.output
    /// switch = build · fresh.write + held · fresh.read
    ///        + Σᵢ₌₁ (prefix + i·g) · fresh.read             + H · g · fresh.write + H · out · fresh.output
    /// ```
    ///
    /// `write` is [`ModelPrice::write_at`] the TTL the request would carry to
    /// that model ([`ModelFacts::write_ttl`]): its cache-write rate, or its
    /// input rate on a host that bills no cache creation -- whose `0.0` write
    /// rate otherwise priced every rebuild onto it at nothing.
    ///
    /// `g` is what each call appends to the prompt, and it is set to
    /// `output_tokens_per_call`: the previous call's output coming back as
    /// input. That is a floor -- tool results ride along too, and on the
    /// cluster the whole of it measured about 2.7x the output -- but every
    /// appended token is written on whichever model serves it, and the cheaper
    /// model is the one with the cheaper write, so the floor errs toward
    /// holding. Without the term at all, a model whose writes cost 3x the
    /// target's was charged nothing for them.
    ///
    /// `prefix_tokens` is `read₀ + write₀` — `Warmth::Warm { tokens }`, an
    /// observation of what the provider actually reported rather than an
    /// estimate, which replayed against the next turn's usage lands within a
    /// median 0%.
    ///
    /// `target_prefix_tokens` is the same observation taken in the *target's*
    /// scope: §3's point that warmth belongs to a model rather than to a
    /// conversation, so a model we routed away from still reads warm inside its
    /// TTL. `0` is a cold target, and prices exactly as this did before a target
    /// was ever probed.
    ///
    /// **The TTL is the request's, not a constant.** It was priced at five
    /// minutes on the strength of the replay corpus, where 2,589 of 2,651
    /// breakpoints declared no TTL. On the cluster it follows the credential:
    /// Claude Code on a subscription writes 70-100% of its cache at the hour
    /// rate, on an API key 0-25%. At Anthropic's 2x against 1.25x input, a
    /// five-minute price under-stated a subscription rebuild onto Claude by
    /// 1.6x -- toward switching.
    pub fn expected_value(
        &self,
        incumbent: Rates,
        target: Rates,
        prefix_tokens: u64,
        target_prefix_tokens: u64,
    ) -> Ev {
        let calls = self.horizon_calls.max(1) as f64;
        let prefix = prefix_tokens as f64;
        let output = (self.output_tokens_per_call as f64) * calls;
        let per_million = |tokens: f64, rate: f64| tokens * rate / 1_000_000.0;

        // What each call appends to the prompt: the previous call's output
        // coming back as input, plus whatever tool results ride with it.
        // `output_tokens_per_call` is the floor of that -- it counts the output
        // and none of the tool results -- and the floor is the side to err on,
        // because every appended token is written on whichever model serves it
        // and the cheaper model is the one with the cheaper write. On the
        // cluster the whole of it measured about 2.7x the output alone.
        let appended = self.output_tokens_per_call as f64;
        // Call i reads the prefix plus the i calls' worth appended before it.
        let grown = appended * calls * (calls - 1.0) / 2.0;

        let stay = per_million(prefix * calls + grown, incumbent.read)
            + per_million(appended * calls, incumbent.write)
            + per_million(output, incumbent.output);

        // Only the *first* call differs: it splits into what the target already
        // holds and what it has to build. From call 1 the target holds the whole
        // prefix either way, so the read term below is untouched.
        //
        // The clamp is load-bearing, not defensive. `Warm { tokens }` counts the
        // prefix that key's digest covers, and the two probes walk back to
        // breakpoints chosen independently in two different scopes -- so the
        // target's entry can legitimately describe a longer prefix than the
        // incumbent's. Unclamped, `build` goes negative and the formula
        // manufactures a saving out of arithmetic.
        let held = target_prefix_tokens.min(prefix_tokens) as f64;
        let build = prefix - held;

        let switch = per_million(build, target.write)
            + per_million(held, target.read)
            + per_million(prefix * (calls - 1.0) + grown, target.read)
            + per_million(appended * calls, target.write)
            + per_million(output, target.output);

        Ev {
            stay_usd: stay,
            switch_usd: switch,
        }
    }

    /// Apply the target, unless the registry says it cannot actually be served.
    ///
    /// §8's two target rows both **hold on the incumbent** rather than 404ing a
    /// developer whose conversation is already running. Where there is no
    /// incumbent to hold on, the default is the fallback — its models are among
    /// the ones `check_servable` proved before the process listened.
    fn applied(
        &self,
        target: Route,
        models: &dyn Models,
        hold: Option<Route>,
        demands: &Demands,
    ) -> Route {
        let reason = match models.look_up(&target.model) {
            Some(facts) if !facts.unavailable => return target,
            Some(_) => RouteReason::TargetUnavailable,
            None => RouteReason::TargetUnresolvable,
        };
        match hold {
            Some(hold) => Route { reason, ..hold },
            None => self.default_route(reason, models, demands),
        }
    }

    /// Hold on the incumbent, or take the default where there is none —
    /// keeping the caller's reason either way.
    ///
    /// The two classifier fall-throughs share this shape: a request that was
    /// entitled to a decision, could not take one, and holds. The reason stays
    /// theirs rather than becoming `pin_missed`, because "how often did the
    /// classifier run out of time" is answerable nowhere else in this column,
    /// while "was there a decision in hand" is exactly `pin_hit`.
    ///
    /// `list` is where the hold falls back to if the held model cannot serve.
    fn hold_or_default(
        &self,
        incumbent: Incumbent,
        reason: RouteReason,
        list: List,
        models: &dyn Models,
        demands: &Demands,
    ) -> Route {
        match incumbent {
            // §3's orphan rule again: no rank, so nothing to hold.
            Incumbent::Running { model, .. } if self.rank(&model).is_some() => Route {
                list,
                model,
                reason,
                // No rules were consulted -- the classifier is why we are
                // here -- so there is no prediction to record.
                predicted: None,
                target_prefix_tokens: None,
            },
            _ => self.default_route(reason, models, demands),
        }
    }

    /// Serve what the lineage was already running on, and record *why* we are
    /// not deciding rather than that we inherited.
    ///
    /// The two callers — an unreadable body, and a `count_tokens` that could
    /// not be read — share one shape: a request that was entitled to a
    /// decision, could not take one, and holds. Each keeps its own reason
    /// because each is the only column that can answer for it.
    fn held(
        &self,
        pin: PinLookup,
        reason: RouteReason,
        models: &dyn Models,
        demands: &Demands,
    ) -> Route {
        let mut route = self.inherit(pin, models, demands);
        route.reason = reason;
        route
    }

    /// Serve what the lineage is already running on, or fall back and say so.
    ///
    /// The route's list is what the rules name for the labels the pin stored,
    /// run again now rather than stored: if the pinned model is down, the
    /// continuation falls back within the list its lineage's work calls for.
    /// Where an EV hold kept the model under a different rule, that means the
    /// continuation moves to what the rules name now -- the cache it was held
    /// for is lost either way.
    fn inherit(&self, pin: PinLookup, models: &dyn Models, demands: &Demands) -> Route {
        let (model, signals) = match pin {
            PinLookup::Found { model, signals } => (model, signals),
            PinLookup::Missing => {
                return self.default_route(RouteReason::PinMissed, models, demands)
            }
            PinLookup::Unavailable => {
                return self.default_route(RouteReason::PinUnavailable, models, demands)
            }
        };
        // §3: a pinned model that no list names has no rank, and a rank is
        // what R5's escalate-or-hold comparison is made of -- so it is a pin
        // miss rather than a rank we quietly invent. This is reachable without
        // a config edit: a pin written from *named* traffic holds whatever
        // model that client asked for, which need not be listed at all.
        if self.rank(&model).is_none() {
            return self.default_route(RouteReason::PinMissed, models, demands);
        }
        let labels = (!signals.is_empty()).then_some(&signals);
        Route {
            list: self.list_for(labels, None),
            model,
            reason: RouteReason::Inherited,
            predicted: None,
            target_prefix_tokens: None,
        }
    }

    /// Where everything lands that nothing else decided.
    ///
    /// Prefer a model that serves the request, and fall back to the first
    /// regardless. **This is the terminus and must not recurse** — there is no
    /// safer list to escalate to from the safe one, so a request the default
    /// also declines is sent anyway and allowed to fail upstream. Being refused
    /// by the provider is a worse outcome than being served, and a better one
    /// than a gateway with no model to name.
    ///
    /// Predicts nothing unless a model was stepped over or the subscription
    /// moved it: a request that took no decision of its own names no target.
    fn default_route(&self, reason: RouteReason, models: &dyn Models, demands: &Demands) -> Route {
        self.serve(List::Default, reason, models, demands)
            .unwrap_or_else(|| Route {
                list: List::Default,
                // `check` refuses an empty default, so this is never the empty
                // string -- but this is the request path, and a panic here
                // would be in the middle of a developer's session.
                model: self.default.first().cloned().unwrap_or_default(),
                reason,
                predicted: None,
                target_prefix_tokens: None,
            })
    }

    /// Every model any list names, once each: the default's first, then each
    /// rule's in order.
    ///
    /// The set a target can be drawn from, and therefore the set worth asking
    /// [`Models::warmth`] about before the rules have picked one — the target
    /// is not known until the classifier and the rules have both run, and by
    /// then there is nothing left to overlap the probe with.
    pub fn candidates(&self) -> impl Iterator<Item = &str> {
        let mut seen = BTreeSet::new();
        self.lists()
            .flat_map(|(_, models)| models)
            .map(String::as_str)
            .filter(move |model| seen.insert(*model))
    }

    /// Every list, the default first, beside the handle a route keeps for it.
    pub fn lists(&self) -> impl Iterator<Item = (List, &[String])> {
        std::iter::once((List::Default, self.default.as_slice())).chain(
            self.rules
                .iter()
                .enumerate()
                .map(|(index, rule)| (List::Rule(index), rule.models.as_slice())),
        )
    }

    /// The models in one list. Empty for a rule index this routing does not
    /// have, which only a route from another snapshot could carry.
    pub fn list(&self, list: List) -> &[String] {
        match list {
            List::Default => &self.default,
            List::Rule(index) => self.rules.get(index).map_or(&[], |rule| &rule.models),
        }
    }

    /// A model's rank: its output price in US dollars per million tokens, as
    /// frozen at publish ([`Routing::rank_prices`]). `None` for a model no
    /// list names, which is what makes a pin on one an orphan.
    ///
    /// Equal prices are equal rank, and nothing breaks the tie: the
    /// arithmetic decides between them ([`Routing::arbitrate`]).
    pub fn rank(&self, model: &str) -> Option<f64> {
        if !self.candidates().any(|listed| listed == model) {
            return None;
        }
        self.rank_prices.get(model).copied()
    }

    /// Where a model's rank sits among the distinct rank prices the lists
    /// name, cheapest first, and how many there are -- what `/v1/route`
    /// colours a statusline by.
    pub fn rank_position(&self, model: &str) -> Option<(usize, usize)> {
        let rank = self.rank(model)?;
        let mut prices: Vec<f64> = self
            .candidates()
            .filter_map(|listed| self.rank_prices.get(listed).copied())
            .collect();
        prices.sort_by(f64::total_cmp);
        prices.dedup();
        let position = prices.iter().position(|price| *price == rank)?;
        Some((position, prices.len()))
    }

    /// The model in this list that serves this request, in list order. See
    /// [`pick_among`], which a bare alias's walk shares.
    ///
    /// `None` means every model declined something this request carries — not
    /// that the list is empty, which `check` refuses at load.
    fn pick(&self, list: List, models: &dyn Models, demands: &Demands) -> Option<String> {
        let options: Vec<&str> = self.list(list).iter().map(String::as_str).collect();
        pick_among(&options, models, demands, false).map(|pick| pick.model)
    }

    /// [`Routing::use_subscription_models_first`]: the cheapest model on the
    /// caller's own subscription that can serve this request and is priced at
    /// or above `pick`, the model the list picked by order.
    ///
    /// `Within` looks in `list` alone, and `Anywhere` in every list, `list`'s
    /// own models first among equal prices. `None` when the flag is off, when
    /// `pick` is already a subscription serving, or when there is none -- the
    /// caller has no subscription, or it is out.
    ///
    /// **A subscription model priced below the pick is never preferred.** Tiers
    /// made that impossible, because a tier held one price; a list may mix
    /// prices, and going down a price is not this flag's to decide.
    fn subscription_for(
        &self,
        list: List,
        pick: &str,
        reach: Reach,
        models: &dyn Models,
        demands: &Demands,
    ) -> Option<String> {
        if !self.use_subscription_models_first || serves_subscription(models, pick) {
            return None;
        }
        let floor = self.rank(pick)?;
        let own = self.list(list).iter().map(String::as_str);
        let everywhere = match reach {
            Reach::Within => None,
            Reach::Anywhere => Some(self.candidates()),
        };
        own.chain(everywhere.into_iter().flatten())
            .filter(|model| {
                serves_subscription(models, model)
                    && models.capabilities(model).plan(demands).is_some()
            })
            .filter_map(|model| Some((model, self.rank(model)?)))
            .filter(|(_, rank)| *rank >= floor)
            // `min_by` keeps the first of equal minima, so among equal prices
            // the list's own models win, in their order.
            .min_by(|(_, a), (_, b)| a.total_cmp(b))
            .map(|(model, _)| model.to_string())
    }

    /// Move a decided route off a model that cannot serve it, to one that can.
    ///
    /// The paths that reach here without having chosen — a pin, an expected-value
    /// hold, a classifier fall-through — never consult [`Routing::pick`], because
    /// their whole job is to keep serving what is already running. That is where
    /// §3.2's saving is actually collected: a continuation whose model is in
    /// cooldown moves at decision time rather than spending a round trip to be
    /// told what the memo already knew, and R9's retry would land it on this
    /// same model anyway.
    ///
    /// Two callers, one rule. [`Routing::resolve`] calls it *before* dispatch,
    /// on what the memo already knows; the gateway calls it *after* an attempt
    /// refused, having just written what it learned into the same memo. Both ask
    /// the identical question — is this model servable, and does its list
    /// offer one that is — so a retry can never land back on the model that just
    /// answered 429, and neither caller needs its own notion of "down".
    ///
    /// It stays a pure function of the memo for that reason: the gateway marks
    /// the failure first and then asks, rather than passing "and also avoid this
    /// one" as an argument that the decision-time path would have no meaning for.
    ///
    /// # Two kinds of "cannot serve", and two distances to move
    ///
    /// **Unservable** is a fact about the upstream — down, uncredentialed,
    /// unresolvable — and another model in the route's list answers it, because
    /// the list is a statement about what a turn is worth and nothing about the
    /// upstream changes that. A route the subscription moved to another list's
    /// model ([`RouteReason::SubscriptionFirst`]) still keeps its own list, so a
    /// refused climb comes back to what the rules named rather than to the
    /// climbed-to model's company. It does not climb again: a climb would
    /// overwrite reasons a fallback must not ([`RouteReason::yields_to_fallback`]).
    ///
    /// **Incapable** is a fact about the request: [`Capabilities::plan`] finds
    /// no remedy, which today means a schema the model will not emit, an image
    /// it cannot see, or a conversation its window cannot hold. Then the list
    /// itself may have nothing to offer, and this leaves it for the default —
    /// the same escalation [`Routing::route_to`] already performs, arrived at
    /// from the branches that hold rather than choose. Those are most of the
    /// traffic in a tool loop, and before this a continuation whose pinned
    /// model stopped fitting was sent anyway and discovered it as a 400.
    ///
    /// The default rather than a dearer list, because price order is not the
    /// window order and §8 makes the default the *safe* list.
    /// [`Routing::default_route`] is the terminus and does not recurse, so a
    /// turn nothing can serve is still sent.
    pub fn divert(&self, route: Route, models: &dyn Models, demands: &Demands) -> Route {
        let capable = models.capabilities(&route.model).plan(demands).is_some();
        if capable && is_servable(models, &route.model) {
            return route;
        }
        let pick = self.pick(route.list, models, demands).map(|pick| {
            self.subscription_for(route.list, &pick, Reach::Within, models, demands)
                .unwrap_or(pick)
        });
        // The two holds that exist because their target cannot be served. A
        // hold keeps its target's list, so for these a pick that cannot serve
        // either is the declined target, and moving onto it would undo the
        // hold.
        let held_off_its_target = matches!(
            route.reason,
            RouteReason::TargetUnavailable | RouteReason::TargetUnresolvable
        );
        match pick {
            // Onto any other model, even one believed down: a list wholly in
            // cooldown still answers with its head, and after a refusal that
            // is R9's one more try. Not for the two holds above, unless the
            // held model cannot hold the request at all -- that is about the
            // request, and any model that can hold it is better.
            Some(pick)
                if pick != route.model
                    && (!held_off_its_target || !capable || is_servable(models, &pick)) =>
            {
                let Route {
                    list,
                    model,
                    reason,
                    ..
                } = route;
                let serving = Route {
                    list,
                    model: pick,
                    reason,
                    // Overwritten below, and on the one path that carried
                    // something here -- an EV hold, whose `predicted` is the
                    // target it declined to move to -- being overwritten is
                    // right: a counterfactual naming the declined target would
                    // read as the model we stepped over, which it is not.
                    predicted: None,
                    target_prefix_tokens: None,
                };
                if capable {
                    fell_back(serving, model)
                } else {
                    // The request outgrew the model, which is not a fallback:
                    // nothing upstream failed. The row says so whichever list
                    // the move stayed in -- a continuation's list is its
                    // labels', which need not be the list the model came from.
                    outgrew(serving, model)
                }
            }
            // Nothing in this list serves the request at all -- and that is
            // always about capability, never about health: `pick_among`'s last
            // pass drops the servability requirement, so a list believed
            // entirely down still answers with something. A whole list in
            // cooldown therefore comes out of this exactly as it did, and only
            // a request the list genuinely cannot hold leaves it.
            None => {
                let escalated = self.default_route(RouteReason::ListIncapable, models, demands);
                if escalated.model == route.model {
                    // The safe list answered with the model we were already on,
                    // which is the terminus: send it and let it fail upstream.
                    // The reason still changes, because "we knew this would not
                    // fit" is the fact worth having on the row.
                    return escalated;
                }
                fell_back(escalated, route.model)
            }
            // Nothing better here, so serve what was decided and let it fail
            // upstream. A list with one model is the common case and must come
            // out of this untouched.
            _ => route,
        }
    }

    /// What the rules' list serves, or the default where nothing in it can
    /// serve this request.
    ///
    /// Records the model as the prediction: the rules chose it, so it is what
    /// `predicted_model` names unless something stepped over a model or
    /// climbed past it.
    fn route_to(
        &self,
        list: List,
        reason: RouteReason,
        models: &dyn Models,
        demands: &Demands,
    ) -> Route {
        let Some(mut route) = self.serve(list, reason, models, demands) else {
            // Nothing here serves this request. §8 makes the default the safe
            // list rather than the cheap one, and a request we know this list
            // refuses is exactly what a safe list is for.
            return self.default_route(RouteReason::ListIncapable, models, demands);
        };
        route.predicted.get_or_insert_with(|| route.model.clone());
        route
    }

    /// The model a list serves this request on, with subscription-first
    /// applied, or `None` when nothing in it can serve the request.
    ///
    /// The list's pick by order, stepped past any model that cannot be served
    /// and reported so ([`fell_back`]); then the subscription's say, which
    /// keeps the route in its list when the model it takes is listed there
    /// and records [`RouteReason::SubscriptionFirst`] when it is not.
    fn serve(
        &self,
        list: List,
        reason: RouteReason,
        models: &dyn Models,
        demands: &Demands,
    ) -> Option<Route> {
        let pick = self.pick(list, models, demands)?;
        let model = match self.subscription_for(list, &pick, Reach::Anywhere, models, demands) {
            Some(climbed) if !self.list(list).contains(&climbed) => {
                return Some(Route {
                    list,
                    model: climbed,
                    reason: RouteReason::SubscriptionFirst,
                    // What the rules' own list would have served.
                    predicted: Some(pick),
                    target_prefix_tokens: None,
                });
            }
            Some(within) => within,
            None => pick,
        };
        let route = Route {
            list,
            model,
            reason,
            predicted: None,
            target_prefix_tokens: None,
        };
        // Only a step-over for *servability* is reported: one taken for
        // capability is a fact about the request rather than about the
        // upstream, and calling it a fallback would put a reliability event on
        // the row every time a client asked for a schema.
        Some(match self.list(list).first() {
            Some(head) if *head != route.model && !is_servable(models, head) => {
                let head = head.clone();
                fell_back(route, head)
            }
            _ => route,
        })
    }
}

/// How far [`Routing::subscription_for`] looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reach {
    /// The route's own list.
    Within,
    /// Every list.
    Anywhere,
}

/// What a list answered with, and what it had to step over to answer.
pub struct Pick {
    pub model: String,
    /// The option ahead of it that cannot be served right now, or `None` when
    /// this is the list's own first choice. See [`pick_among`] for why a
    /// step-over taken for *capability* is not reported here.
    pub stepped_over: Option<String>,
}

/// Whether the memo and the configuration both let this model serve now.
fn is_servable(models: &dyn Models, model: &str) -> bool {
    models
        .look_up(model)
        .is_some_and(|facts| !facts.unavailable && !facts.down)
}

/// Whether this model is on the caller's own subscription, for this request.
fn on_subscription(models: &dyn Models, model: &str) -> bool {
    models
        .look_up(model)
        .is_some_and(|facts| facts.callers_subscription)
}

/// On the caller's subscription *and* able to serve now. `pick_among` answers
/// with an exhausted model when nothing in a list is up, and that is not a
/// subscription serving.
fn serves_subscription(models: &dyn Models, model: &str) -> bool {
    on_subscription(models, model) && is_servable(models, model)
}

/// The option in an ordered list that serves this request, and what it
/// stepped over to get there -- a rule's models, or a bare alias's
/// (`docs/internal/provider-types-and-catalog.md` §4, whose walk is this one).
///
/// **Filtering only ever removes**, which is what lets this land without
/// settling the question `options` has been waiting on: choosing *among*
/// several still needs the family concept §10 holds back, and this does not
/// choose. One survivor needs no choice; several keep the existing "take the
/// first", so a list whose options all serve behaves exactly as it did.
///
/// **Eligible** means serves the request as sent or after the remedies we are
/// willing to apply. The two are not ranked against each other: a remedy is
/// by construction a difference we know how to close, and list order is the
/// operator's preference. Otherwise a model is passed over for a difference we
/// can reconcile -- a dearer model for it, or a sibling the operator ranked
/// below it.
///
/// Among the eligible options that are up, `prefer_subscription` takes one on
/// the caller's own subscription first
/// ([`Routing::use_subscription_models_first`]); then list order decides.
///
/// The last pass drops the servability requirement entirely, and that is
/// deliberate: the memo is a guess, and a guess that every option is down
/// must not be able to refuse to serve. When nothing is believed up, this
/// answers exactly what it answered before health existed, and the retry
/// deals with what actually happens.
pub fn pick_among(
    options: &[&str],
    models: &dyn Models,
    demands: &Demands,
    prefer_subscription: bool,
) -> Option<Pick> {
    let eligible = |option: &&&str| models.capabilities(option).plan(demands).is_some();
    let up = |option: &&&str| is_servable(models, option);

    let chosen = options
        .iter()
        .find(|option| {
            prefer_subscription && on_subscription(models, option) && up(option) && eligible(option)
        })
        .or_else(|| options.iter().find(|option| up(option) && eligible(option)))
        .or_else(|| options.iter().find(&eligible))?;

    // What the list would have answered with had everything been up. Only a
    // step-over for *servability* is reported: one taken for capability is a
    // fact about the request rather than about the upstream, and calling it a
    // fallback would put a reliability event on the row every time a client
    // asked for a schema.
    let head = options.first()?;
    let stepped_over = (chosen != head && !is_servable(models, head)).then(|| head.to_string());
    Some(Pick {
        model: chosen.to_string(),
        stepped_over,
    })
}

/// Record that `route.model` is serving in place of `instead_of`.
///
/// §3.1's two obligations discharged in the one place they can be discharged
/// together, so they cannot drift: `predicted_model` names what should have
/// served, and the reason says that something stepped over it. A fallback is a
/// silent substitution by construction; this is what makes it loud in the data.
fn fell_back(route: Route, instead_of: String) -> Route {
    Route {
        reason: if route.reason.yields_to_fallback() {
            RouteReason::FellBackInList
        } else {
            route.reason
        },
        predicted: Some(instead_of),
        target_prefix_tokens: None,
        ..route
    }
}

/// Record that `route.model` is serving in place of `instead_of`, which could
/// not hold the request -- [`fell_back`]'s two obligations, under the reason
/// that says the request moved rather than an upstream failing.
fn outgrew(route: Route, instead_of: String) -> Route {
    Route {
        reason: if route.reason.yields_to_fallback() {
            RouteReason::ListIncapable
        } else {
            route.reason
        },
        predicted: Some(instead_of),
        target_prefix_tokens: None,
        ..route
    }
}

/// The known names, for an error message whose next reader has to pick one.
fn names<'a>(all: impl Iterator<Item = &'a str>) -> String {
    all.collect::<Vec<_>>().join(", ")
}

/// A [`Models`] that says every id resolves, every one is servable, and none
/// has a price.
///
/// For callers that ask *where* a turn lands rather than what it costs — the
/// shipped-config test, and the branch-table tests that never reach the
/// arithmetic. A downgrade always holds under it, which is the same answer
/// [`Routing::arbitrate`] gives anything it cannot price.
pub fn unpriced(_gateway_model: &str) -> Option<ModelFacts> {
    Some(ModelFacts {
        price: None,
        unavailable: false,
        down: false,
        write_ttl: CacheTtl::FiveMinutes,
        callers_subscription: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::translate::Effort;

    /// A request that asks for nothing unusual, which is what every test here
    /// predates capabilities by assuming. Named rather than inlined so the
    /// handful that *do* care read differently from the ones that do not.
    fn nothing() -> Demands {
        Demands::default()
    }

    /// A [`Models`] where one named model declares a restriction and every
    /// other declares nothing.
    struct Declares {
        model: &'static str,
        capabilities: Capabilities,
    }

    impl Models for Declares {
        fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
            unpriced(gateway_model)
        }

        fn capabilities(&self, gateway_model: &str) -> Capabilities {
            if gateway_model == self.model {
                self.capabilities.clone()
            } else {
                Capabilities::default()
            }
        }
    }

    /// Refuses a mid-conversation system message and nothing else.
    fn refuses_system(model: &'static str) -> Declares {
        Declares {
            model,
            capabilities: Capabilities {
                supports_mid_conversation_system: Some(false),
                ..Capabilities::default()
            },
        }
    }

    /// The shape 15 of the 21 captured failures carry.
    fn carries_system() -> Demands {
        Demands {
            mid_conversation_system: true,
            ..Demands::default()
        }
    }

    // --- capability filtering ----------------------------------------------

    #[test]
    fn a_list_whose_only_model_cannot_be_remedied_falls_to_the_default() {
        // Structured output is the gap with no remedy -- the schema *is* the
        // request and there is no smaller version of it to send -- so this is
        // the case that still costs a dearer model. Before capabilities it routed to
        // haiku and came back a 400 no column distinguished from a provider
        // having a bad afternoon.
        let refuses_schema = Declares {
            model: "bedrock-claude-haiku-4-5",
            capabilities: Capabilities {
                supports_native_structured_output: Some(false),
                ..Capabilities::default()
            },
        };
        let route = routing(LISTS).resolve(
            asked("other", Incumbent::None),
            &refuses_schema,
            &Demands {
                structured_output: true,
                ..Demands::default()
            },
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::ListIncapable);
    }

    #[test]
    fn a_refusal_we_can_reshape_keeps_the_cheaper_model() {
        // The whole point of remedies. haiku refuses a mid-conversation system
        // message and we know how to convert one, so the request stays on it
        // instead of paying for Opus over a difference we can reconcile.
        let route = routing(LISTS).resolve(
            asked("other", Incumbent::None),
            &refuses_system("bedrock-claude-haiku-4-5"),
            &carries_system(),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    #[test]
    fn the_same_list_still_serves_a_request_that_asks_for_less() {
        // The point of the reason being about the *request*: nothing is wrong
        // with the list, and the next turn lands on it as usual.
        let route = routing(LISTS).resolve(
            asked("other", Incumbent::None),
            &refuses_system("bedrock-claude-haiku-4-5"),
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    #[test]
    fn a_later_option_serves_only_when_the_first_cannot_be_remedied() {
        // Filtering removes; it does not reorder. A remedy keeps the first
        // option eligible, so it keeps its place even beside one that would
        // serve the request as sent: list order is the operator's preference,
        // and a remedy is by construction a difference we know how to close.
        const TWO: &str = r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {picky: 1, obliging: 1, bedrock-claude-opus-5: 75}
rules:
  - match: {task_type: [other]}
    models: [picky, obliging]
"#;
        let remediable = routing(TWO).resolve(
            asked("other", Incumbent::None),
            &refuses_system("picky"),
            &carries_system(),
        );
        assert_eq!(remediable.list, List::Rule(0));
        assert_eq!(remediable.model, "picky");

        // A system turn between a tool call and its result has no remedy, so
        // the first option is gone and the second is reached.
        let unremediable = routing(TWO).resolve(
            asked("other", Incumbent::None),
            &refuses_system("picky"),
            &Demands {
                system_splits_a_tool_pair: true,
                ..carries_system()
            },
        );
        assert_eq!(unremediable.list, List::Rule(0));
        assert_eq!(unremediable.model, "obliging");
        assert_eq!(unremediable.reason, RouteReason::RuleMatched);
    }

    #[test]
    fn a_model_declaring_nothing_is_never_filtered() {
        // The permissive default, at the routing layer rather than the unit
        // one: an un-annotated gateway routes exactly as it did before.
        let route = routing(LISTS).resolve(
            asked("other", Incumbent::None),
            &unpriced,
            &Demands {
                adaptive_thinking: true,
                effort: Some(Effort::Max),
                structured_output: true,
                mid_conversation_system: true,
                ..Demands::default()
            },
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    #[test]
    fn the_default_refusing_is_served_anyway_rather_than_looping() {
        // The terminus. There is no safer list to escalate to from the safe
        // one, so the request goes and is allowed to fail upstream -- a worse
        // outcome than being served, a better one than a gateway with no model
        // to name. A gap with no remedy, so the plan rule's Opus cannot take
        // it and neither can the default's.
        let route = routing(LISTS).resolve(
            asked("coding:plan", Incumbent::None),
            &refuses_system("bedrock-claude-opus-5"),
            &Demands {
                system_splits_a_tool_pair: true,
                ..carries_system()
            },
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::ListIncapable);
    }

    // --- health ------------------------------------------------------------

    /// Two models in every list, which is the shape this milestone exists for.
    /// The default has two so that a fallback *within* the default is reachable
    /// without a rule.
    const PAIRS: &str = r#"
model_id: tuneloop-auto
default: [t2-first, t2-second]
rank_prices: {t1-first: 1, t1-second: 1, t2-first: 10, t2-second: 10}
rules:
  - match: {task_type: [coding:explore]}
    models: [t1-first, t1-second]
"#;

    /// A [`Models`] where the named models are in cooldown, and every other id
    /// resolves, is credentialed and is up.
    struct Memo(&'static [&'static str]);

    impl Models for Memo {
        fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
            Some(ModelFacts {
                price: None,
                unavailable: false,
                down: self.0.contains(&gateway_model),
                write_ttl: CacheTtl::FiveMinutes,
                callers_subscription: false,
            })
        }
    }

    /// A [`Models`] where the `subscribed` models are on the caller's own
    /// subscription, the `down` ones are in cooldown, and every other id is
    /// metered and up.
    struct Subscribed {
        subscribed: &'static [&'static str],
        down: &'static [&'static str],
    }

    impl Models for Subscribed {
        fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
            Some(ModelFacts {
                price: None,
                unavailable: false,
                down: self.down.contains(&gateway_model),
                write_ttl: CacheTtl::FiveMinutes,
                callers_subscription: self.subscribed.contains(&gateway_model),
            })
        }
    }

    /// A window 429 moved the session off its subscription to the metered
    /// sibling, and the pin followed. Once the window resets, the next
    /// decision into that list goes back, warm cache or not: staying costs
    /// money on every call, and the rebuild lands on the subscription.
    #[test]
    fn a_session_returns_to_the_callers_subscription_once_it_serves_again() {
        let route = routing(PAIRS).resolve(
            asked("coding:explore", warm("t1-second", 50_000)),
            &Subscribed {
                subscribed: &["t1-first"],
                down: &[],
            },
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "t1-first");
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// Everything else at equal rank goes to the arithmetic, and these models
    /// carry no price for it to work with: a move nothing can price holds.
    #[test]
    fn an_equal_rank_the_arithmetic_cannot_price_holds() {
        let table = [
            (&[][..], &[][..], "metered beside metered"),
            (
                &["t1-first"][..],
                &["t1-first"][..],
                "the window has not reset",
            ),
            (
                &["t1-second"][..],
                &[][..],
                "already on the subscription, beside a metered head",
            ),
        ];
        for (subscribed, down, why) in table {
            let route = routing(PAIRS).resolve(
                asked("coding:explore", warm("t1-second", 50_000)),
                &Subscribed { subscribed, down },
                &nothing(),
            );
            assert_eq!(route.model, "t1-second", "{why}");
            assert_eq!(route.reason, RouteReason::Inherited, "{why}");
        }
    }

    /// **Equal rank goes to the arithmetic** rather than holding by rule. Two
    /// models with one output price and different input and cache rates get a
    /// real comparison: one pair, one 100k prefix, and only the horizon
    /// changes. A tier ladder held both of these.
    #[test]
    fn an_equal_rank_with_cheaper_input_moves_where_the_arithmetic_says() {
        const EQUAL: &str = r#"
model_id: tuneloop-auto
default: [dear-input]
rank_prices: {dear-input: 15, cheap-input: 15}
rules:
  - match: {task_type: [coding:explore]}
    models: [cheap-input]
"#;
        let facts = |price| {
            Some(ModelFacts {
                price: Some(price),
                unavailable: false,
                down: false,
                write_ttl: CacheTtl::FiveMinutes,
                callers_subscription: false,
            })
        };
        let models = |model: &str| match model {
            "dear-input" => facts(price(3.0, 15.0)),
            "cheap-input" => facts(price(0.5, 15.0)),
            _ => None,
        };
        let on_dear = || asked("coding:explore", warm("dear-input", 100_000));

        let held =
            routing(&format!("{EQUAL}\nhorizon_calls: 1")).resolve(on_dear(), &models, &nothing());
        assert_eq!(
            held.model, "dear-input",
            "one call does not pay the rebuild"
        );
        assert_eq!(held.reason, RouteReason::Inherited);
        assert_eq!(held.target_prefix_tokens, Some(0), "the arithmetic ran");

        let moved =
            routing(&format!("{EQUAL}\nhorizon_calls: 20")).resolve(on_dear(), &models, &nothing());
        assert_eq!(moved.model, "cheap-input", "twenty calls do");
        assert_eq!(moved.reason, RouteReason::RuleMatched);
    }

    /// ...and two equally priced models on a warm cache hold, because the
    /// switch rebuilds the prefix and saves nothing -- while a cold one moves
    /// for free.
    #[test]
    fn equal_prices_hold_on_a_warm_cache_and_move_on_a_cold_one() {
        const TWINS: &str = r#"
model_id: tuneloop-auto
default: [anthropic-opus]
rank_prices: {anthropic-opus: 75, bedrock-opus: 75}
rules:
  - match: {task_type: [coding:plan]}
    models: [bedrock-opus]
"#;
        let models = |_: &str| {
            Some(ModelFacts {
                price: Some(price(15.0, 75.0)),
                unavailable: false,
                down: false,
                write_ttl: CacheTtl::FiveMinutes,
                callers_subscription: false,
            })
        };
        let routing = routing(TWINS);
        let warm_hold = routing.resolve(
            asked("coding:plan", warm("anthropic-opus", 100_000)),
            &models,
            &nothing(),
        );
        assert_eq!(warm_hold.model, "anthropic-opus");
        assert_eq!(warm_hold.reason, RouteReason::Inherited);

        let cold_move = routing.resolve(
            asked(
                "coding:plan",
                running("anthropic-opus", Probe::Known(Warmth::Cold)),
            ),
            &models,
            &nothing(),
        );
        assert_eq!(cold_move.model, "bedrock-opus");
        assert_eq!(cold_move.reason, RouteReason::RuleMatched);
    }

    /// A target's rank is the rank of the model its list *picks*, not of the
    /// list's head. The explore rule's head is Opus and it is down, so the
    /// rule serves Haiku -- and from Sonnet that is a downgrade, which an
    /// unpriced pair cannot justify. Ranked by its head it would have been an
    /// escalation, taken without asking.
    #[test]
    fn a_targets_rank_is_the_model_its_list_picks() {
        const HEADED: &str = r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-sonnet-5: 15, bedrock-claude-opus-5: 75}
rules:
  - match: {task_type: [coding:explore]}
    models: [bedrock-claude-opus-5, bedrock-claude-haiku-4-5]
  - match: {task_type: [coding:implement]}
    models: [bedrock-claude-sonnet-5]
"#;
        let route = routing(HEADED).resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &Memo(&["bedrock-claude-opus-5"]),
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-sonnet-5");
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(
            route.predicted.as_deref(),
            Some("bedrock-claude-opus-5"),
            "the step-over is what the rules came to"
        );
    }

    // --- use_subscription_models_first --------------------------------------

    /// A subscription option in the upper two tiers and none in the cheapest,
    /// each after a metered head.
    const SUBSCRIBED: &str = r#"
model_id: tuneloop-auto
default: [top, top-sub]
rank_prices: {cheap: 1, mid: 10, mid-sub: 10, top: 100, top-sub: 100}
use_subscription_models_first: true
rules:
  - match: {task_type: [coding:explore]}
    models: [cheap]
  - match: {task_type: [coding:implement]}
    models: [mid, mid-sub]
  - match: {task_type: [coding:plan]}
    models: [top, top-sub]
"#;

    /// Both subscription options up.
    const BOTH_UP: Subscribed = Subscribed {
        subscribed: &["mid-sub", "top-sub"],
        down: &[],
    };

    fn fresh(task: &str, models: &dyn Models) -> Route {
        routing(SUBSCRIBED).resolve(asked(task, Incumbent::None), models, &nothing())
    }

    #[test]
    fn a_lists_subscription_model_is_taken_ahead_of_its_head() {
        let route = fresh("coding:implement", &BOTH_UP);
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.model, "mid-sub");
        assert_eq!(route.reason, RouteReason::RuleMatched);

        // The default too: a turn no rule names lands there.
        let route = fresh("coding:review", &BOTH_UP);
        assert_eq!(route.model, "top-sub");
    }

    #[test]
    fn without_the_flag_list_order_decides() {
        let unflagged = SUBSCRIBED.replace("use_subscription_models_first: true\n", "");
        let route = routing(&unflagged).resolve(
            asked("coding:implement", Incumbent::None),
            &BOTH_UP,
            &nothing(),
        );
        assert_eq!(route.model, "mid");
        let route = routing(&unflagged).resolve(
            asked("coding:explore", Incumbent::None),
            &BOTH_UP,
            &nothing(),
        );
        assert_eq!(route.model, "cheap", "and nothing climbs");
    }

    /// Going up never lowers quality, and the subscription costs the
    /// organization nothing, so a list with no subscription model takes the
    /// cheapest one any list names at or above its pick.
    #[test]
    fn a_list_without_a_subscription_model_climbs_to_the_cheapest_above_it() {
        let route = fresh("coding:explore", &BOTH_UP);
        assert_eq!(route.model, "mid-sub", "not top-sub, which is dearer");
        assert_eq!(route.reason, RouteReason::SubscriptionFirst);
        assert_eq!(
            route.predicted.as_deref(),
            Some("cheap"),
            "what the rules' own list would have served"
        );
        assert_eq!(
            route.list,
            List::Rule(0),
            "the route keeps the rules' list, which is where a refusal comes back to"
        );
    }

    /// **The one change from tiers.** A tier held one price, so a subscription
    /// option in it was never cheaper than its head. A list can mix prices,
    /// and a subscription model priced below the pick is not preferred: going
    /// down a price is the rules' decision, not this flag's.
    #[test]
    fn a_subscription_model_priced_below_the_pick_is_not_preferred() {
        let mixed = routing(
            r#"
model_id: tuneloop-auto
default: [opus, sonnet-sub]
use_subscription_models_first: true
rank_prices: {opus: 75, sonnet-sub: 15}
"#,
        );
        let route = mixed.resolve(
            decides(Classification::NotAttempted, Incumbent::None),
            &Subscribed {
                subscribed: &["sonnet-sub"],
                down: &[],
            },
            &nothing(),
        );
        assert_eq!(route.model, "opus");
        assert_eq!(route.reason, RouteReason::DefaultList);
    }

    /// One rule across every list: the cheapest subscription model at or
    /// above the pick, wherever it is listed -- not the list's own dearer one
    /// first, which is what a preference within a tier and a climb above it
    /// would have answered.
    #[test]
    fn the_cheapest_subscription_model_at_or_above_the_pick_serves_from_any_list() {
        let lists = routing(
            r#"
model_id: tuneloop-auto
default: [opus-sub]
use_subscription_models_first: true
rank_prices: {sonnet: 15, sonnet-sub: 15, opus-sub: 75}
rules:
  - match: {task_type: [coding:implement]}
    models: [sonnet, opus-sub]
  - match: {task_type: [coding:review]}
    models: [sonnet-sub]
"#,
        );
        let route = lists.resolve(
            asked("coding:implement", Incumbent::None),
            &Subscribed {
                subscribed: &["sonnet-sub", "opus-sub"],
                down: &[],
            },
            &nothing(),
        );
        assert_eq!(route.model, "sonnet-sub");
        assert_eq!(route.reason, RouteReason::SubscriptionFirst);
        assert_eq!(route.predicted.as_deref(), Some("sonnet"));
    }

    #[test]
    fn a_caller_without_a_subscription_routes_as_the_rules_say() {
        let none = Subscribed {
            subscribed: &[],
            down: &[],
        };
        assert_eq!(fresh("coding:explore", &none).model, "cheap");
        assert_eq!(fresh("coding:implement", &none).model, "mid");
    }

    /// Once the subscription is out, the lists serve their other models again.
    #[test]
    fn an_exhausted_subscription_opens_the_lists_again() {
        let out = Subscribed {
            subscribed: &["mid-sub", "top-sub"],
            down: &["mid-sub", "top-sub"],
        };
        let route = fresh("coding:explore", &out);
        assert_eq!(route.model, "cheap");
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert_eq!(fresh("coding:implement", &out).model, "mid");
    }

    /// The gateway's retry after a refusal. A climb was taken for the
    /// subscription alone, so when the subscription refuses, what serves is
    /// the rules' own list -- not the climbed-to model's metered company,
    /// which would be a dearer model paid for in money.
    #[test]
    fn a_refused_climb_falls_back_to_the_rules_list() {
        let route = fresh("coding:explore", &BOTH_UP);
        assert_eq!(route.model, "mid-sub");

        let refused = Subscribed {
            subscribed: &["mid-sub", "top-sub"],
            down: &["mid-sub"],
        };
        let next = routing(SUBSCRIBED).divert(route, &refused, &nothing());
        assert_eq!(next.list, List::Rule(0));
        assert_eq!(next.model, "cheap");
        assert_eq!(next.reason, RouteReason::FellBackInList);
        assert_eq!(next.predicted.as_deref(), Some("mid-sub"));
    }

    /// A session parked on a climbed model when its subscription runs out. Its
    /// warm cache is on a model that can no longer serve, so there is nothing
    /// to hold: the rules' target applies, rather than the hold the arithmetic
    /// would otherwise reach and the metered model it would then be diverted
    /// to.
    #[test]
    fn an_exhausted_subscription_incumbent_holds_nothing() {
        let out = Subscribed {
            subscribed: &["mid-sub", "top-sub"],
            down: &["mid-sub", "top-sub"],
        };
        let route = routing(SUBSCRIBED).resolve(
            asked("coding:explore", warm("top-sub", 80_000)),
            &out,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "cheap");
    }

    /// A list whose only model is the caller's subscription, exhausted, still
    /// answers with it (`pick_among`'s last pass serves something rather than
    /// nothing). That is not a subscription serving, so the climb goes on to
    /// one that is.
    #[test]
    fn an_exhausted_subscription_pick_still_climbs_to_one_that_serves() {
        const LADDER: &str = r#"
model_id: tuneloop-auto
default: [b-sub]
rank_prices: {a-sub: 1, b-sub: 10}
use_subscription_models_first: true
rules:
  - match: {task_type: [coding:explore]}
    models: [a-sub]
"#;
        let route = routing(LADDER).resolve(
            asked("coding:explore", Incumbent::None),
            &Subscribed {
                subscribed: &["a-sub", "b-sub"],
                down: &["a-sub"],
            },
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "b-sub");
        assert_eq!(route.reason, RouteReason::SubscriptionFirst);
    }

    /// A subscription option is still subject to what the request needs: one
    /// that cannot be remedied is passed over like any other. Its tier then
    /// has no usable subscription option for this request, so the turn climbs
    /// to one that can serve it, and stays metered where none can.
    #[test]
    fn a_subscription_option_that_cannot_serve_the_request_is_passed_over() {
        struct Unfit(&'static [&'static str]);
        impl Models for Unfit {
            fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
                BOTH_UP.look_up(gateway_model)
            }
            fn capabilities(&self, gateway_model: &str) -> Capabilities {
                if self.0.contains(&gateway_model) {
                    Capabilities {
                        supports_native_structured_output: Some(false),
                        ..Capabilities::default()
                    }
                } else {
                    Capabilities::default()
                }
            }
        }
        let schema = Demands {
            structured_output: true,
            ..Demands::default()
        };
        let resolve = |models: &dyn Models| {
            routing(SUBSCRIBED).resolve(asked("coding:implement", Incumbent::None), models, &schema)
        };

        let route = resolve(&Unfit(&["mid-sub"]));
        assert_eq!(route.model, "top-sub");
        assert_eq!(route.reason, RouteReason::SubscriptionFirst);
        assert_eq!(route.predicted.as_deref(), Some("mid"));

        let route = resolve(&Unfit(&["mid-sub", "top-sub"]));
        assert_eq!(route.model, "mid");
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// §7's table: (first healthy / first down / both down), with no incumbent.
    #[test]
    fn a_fresh_ask_walks_past_an_option_in_cooldown() {
        let table = [
            (
                &[][..],
                "t1-first",
                RouteReason::RuleMatched,
                "t1-first",
                "nothing down takes the head, exactly as before the memo existed",
            ),
            (
                &["t1-first"][..],
                "t1-second",
                RouteReason::FellBackInList,
                "t1-first",
                "§3.1: the substitution is silent in the response and must not \
                 be silent in the data",
            ),
            (
                &["t1-first", "t1-second"][..],
                "t1-first",
                RouteReason::RuleMatched,
                "t1-first",
                "out of answers, so send it anyway: the memo is a guess, and a \
                 guess that a whole list is down must not be able to refuse to \
                 serve",
            ),
        ];
        for (down, model, reason, predicted, why) in table {
            let route = routing(PAIRS).resolve(
                asked("coding:explore", Incumbent::None),
                &Memo(down),
                &nothing(),
            );
            assert_eq!(route.list, List::Rule(0), "{down:?}: {why}");
            assert_eq!(route.model, model, "{down:?}: {why}");
            assert_eq!(route.reason, reason, "{down:?}: {why}");
            assert_eq!(
                route.predicted.as_deref(),
                Some(predicted),
                "{down:?}: {why}"
            );
        }
    }

    /// The same table with an incumbent, which takes a different branch
    /// entirely: `arbitrate` holds what is running and never consults `pick`,
    /// so a fallback built only into list selection would miss every
    /// continuation — which is most of the traffic in a tool loop.
    #[test]
    fn a_hold_moves_off_a_model_in_cooldown() {
        let table = [
            (&[][..], "t1-first", RouteReason::Inherited),
            (&["t1-first"][..], "t1-second", RouteReason::FellBackInList),
            (
                &["t1-first", "t1-second"][..],
                "t1-first",
                RouteReason::Inherited,
            ),
        ];
        for (down, model, reason) in table {
            let route = routing(PAIRS).resolve(
                asked("coding:explore", warm("t1-first", 40_000)),
                &Memo(down),
                &nothing(),
            );
            assert_eq!(route.list, List::Rule(0), "{down:?}");
            assert_eq!(route.model, model, "{down:?}");
            assert_eq!(route.reason, reason, "{down:?}");
        }
    }

    /// §3.2, and the reason the memo matters more than the retry: without this
    /// the continuation spends a round trip discovering what we already know,
    /// and R9 lands it here anyway — one wasted trip per request, for the whole
    /// cooldown.
    #[test]
    fn a_continuation_moves_off_a_pinned_model_in_cooldown() {
        let route = routing(PAIRS).resolve(
            pinned("t1-first", "coding:explore"),
            &Memo(&["t1-first"]),
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "t1-second");
        assert_eq!(route.reason, RouteReason::FellBackInList);
        assert_eq!(
            route.predicted.as_deref(),
            Some("t1-first"),
            "the pin is what would have served, so it is what `predicted_model` \
             has to name"
        );
    }

    /// R9's last hop. After a refusal the gateway asks `divert` again, with the
    /// model that refused already marked down. With the rest of the list in
    /// cooldown too, the list's head still gets one try: its cooldown may be
    /// stale, and one more call is not a walk. Only that refusal reaches the
    /// client. `scripts/routing-check.py` asserts the same shape on the wire.
    #[test]
    fn a_refusal_with_its_whole_list_down_hops_once_onto_the_head() {
        let refused = Route {
            list: List::Rule(0),
            model: "t1-second".to_string(),
            reason: RouteReason::FellBackInList,
            predicted: Some("t1-first".to_string()),
            target_prefix_tokens: None,
        };
        let next = routing(PAIRS).divert(refused, &Memo(&["t1-first", "t1-second"]), &nothing());
        assert_eq!(next.model, "t1-first");
        assert_eq!(next.list, List::Rule(0));
        assert_eq!(next.reason, RouteReason::FellBackInList);
        assert_eq!(next.predicted.as_deref(), Some("t1-second"));
    }

    #[test]
    fn a_continuation_on_a_healthy_pin_is_untouched() {
        let route = routing(PAIRS).resolve(
            pinned("t1-first", "coding:explore"),
            &Memo(&["t1-second"]),
            &nothing(),
        );
        assert_eq!(route.model, "t1-first");
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(route.predicted, None);
    }

    /// **A continuation's list comes from the rules**, run again on the labels
    /// its pin stored, not from the list the model happens to sit in. An EV
    /// hold kept this lineage on Opus through an explore turn, so its pin
    /// says `coding:explore` and names Opus; with Opus down, it falls back to
    /// what the rules name for exploring now. A tier would have taken Opus's
    /// sibling.
    #[test]
    fn a_continuation_falls_back_within_the_list_its_labels_name() {
        let routing = routing(
            r#"
model_id: tuneloop-auto
default: [opus, bedrock-opus]
rank_prices: {haiku: 5, opus: 75, bedrock-opus: 75}
rules:
  - match: {task_type: [coding:explore]}
    models: [haiku]
"#,
        );
        let route = routing.resolve(
            pinned("opus", "coding:explore"),
            &Memo(&["opus"]),
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "haiku");
        assert_eq!(route.reason, RouteReason::FellBackInList);
        assert_eq!(route.predicted.as_deref(), Some("opus"));

        // A pin that stored no labels has no rule to name its list, so the
        // default is where it falls back.
        let route = routing.resolve(found("opus"), &Memo(&["opus"]), &nothing());
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-opus");
        assert_eq!(route.reason, RouteReason::FellBackInList);
    }

    /// A hold keeps the target's list: the rules' answer now, which is what
    /// this lineage's continuations will fall back within too. The arithmetic
    /// holds Sonnet against Haiku; Sonnet then turns out to be down, and the
    /// hold falls back to Haiku rather than to a sibling of Sonnet's.
    #[test]
    fn a_held_model_that_cannot_serve_falls_back_within_the_targets_list() {
        struct DownPriced(&'static str);
        impl Models for DownPriced {
            fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
                priced(gateway_model).map(|facts| ModelFacts {
                    down: gateway_model == self.0,
                    ..facts
                })
            }
        }
        let routing = routing(&format!("{LISTS}\nhorizon_calls: 1"));
        let route = routing.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &DownPriced("bedrock-claude-sonnet-5"),
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::FellBackInList);
        assert_eq!(route.predicted.as_deref(), Some("bedrock-claude-sonnet-5"));
    }

    // --- context windows ---------------------------------------------------

    /// A `Models` where the named model has a window and everything else is
    /// unbounded — §5's polarity, at the routing layer.
    fn holds(model: &'static str, tokens: u64) -> Declares {
        Declares {
            model,
            capabilities: Capabilities {
                max_input_tokens: Some(tokens),
                ..Capabilities::default()
            },
        }
    }

    fn sized(tokens: u64) -> Demands {
        Demands {
            context_tokens: tokens,
            ..Demands::default()
        }
    }

    /// The decide path already escalates, and §6 says so: `pick` finds nothing
    /// in the rule's list and `route_to` goes to the default. Asserted here so
    /// that the inherit path below is visibly the *same* answer rather than a
    /// second mechanism that happens to agree.
    #[test]
    fn a_fresh_ask_too_large_for_its_list_lands_on_the_default() {
        let route = routing(LISTS).resolve(
            asked("other", Incumbent::None),
            &holds("bedrock-claude-haiku-4-5", 200_000),
            &sized(400_000),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::ListIncapable);
    }

    /// **The new routing behaviour.** A continuation holds what the lineage is
    /// running on and never consults `pick`, so before this a turn that grew
    /// past its pinned model's window was sent anyway and came back a 400.
    ///
    /// The target is the default rather than the next price up, for the reason
    /// §6 gives: the window order is not the price order — Sonnet is 200K too
    /// unless it is flagged — so a hop one price up can land on another model
    /// that does not fit. The safe default is also the large-window one.
    #[test]
    fn a_continuation_whose_model_stopped_fitting_moves_up() {
        let route = routing(LISTS).resolve(
            pinned("bedrock-claude-haiku-4-5", "coding:explore"),
            &holds("bedrock-claude-haiku-4-5", 200_000),
            &sized(400_000),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(
            route.reason,
            RouteReason::ListIncapable,
            "the same reason the decide path records, because it is the same \
             fact about the request"
        );
        assert_eq!(
            route.predicted.as_deref(),
            Some("bedrock-claude-haiku-4-5"),
            "§3.1: the move rebuilds a prompt cache, so it must not be silent \
             in the data"
        );
    }

    /// The same crossing on a pin that stored no labels, whose list is the
    /// default -- so the move lands on a model of the list it is already in.
    /// It is still the request that outgrew the model, not an upstream that
    /// failed, and the row says `tier_incapable` rather than a fallback: that
    /// reason is how window crossings are counted.
    #[test]
    fn a_continuation_that_outgrows_its_model_says_so_whichever_list_it_is_in() {
        let route = routing(LISTS).resolve(
            found("bedrock-claude-haiku-4-5"),
            &holds("bedrock-claude-haiku-4-5", 200_000),
            &sized(400_000),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::ListIncapable);
        assert_eq!(route.predicted.as_deref(), Some("bedrock-claude-haiku-4-5"));

        // ...and within a rule's own list too: the request moved, not the
        // upstream.
        let roomy = routing(
            r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, haiku-1m: 5, bedrock-claude-opus-5: 75}
rules:
  - match: {task_type: [coding:explore]}
    models: [bedrock-claude-haiku-4-5, haiku-1m]
"#,
        );
        let route = roomy.resolve(
            pinned("bedrock-claude-haiku-4-5", "coding:explore"),
            &holds("bedrock-claude-haiku-4-5", 200_000),
            &sized(400_000),
        );
        assert_eq!(route.model, "haiku-1m");
        assert_eq!(route.reason, RouteReason::ListIncapable);
    }

    /// And the case that must not move, which is most of the traffic: a
    /// continuation that still fits is untouched, and `[1m]` does not change
    /// that (§7 — the suffix is not a model restriction).
    #[test]
    fn a_continuation_that_still_fits_is_untouched() {
        let route = routing(LISTS).resolve(
            pinned("bedrock-claude-haiku-4-5", "coding:explore"),
            &holds("bedrock-claude-haiku-4-5", 200_000),
            &sized(40_000),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(route.predicted, None);
    }

    /// §9's first property: a lineage that crosses the boundary moves **once**
    /// and stays moved. Oscillating at the boundary rebuilds the prompt cache
    /// every turn — measured at 39,233 tokens written against a warm 38.8K
    /// read — which is the failure the references shipped.
    ///
    /// The loop is the lineage: each turn inherits what the last one routed to,
    /// which is what the shadow's pin refresh does for real.
    #[test]
    fn a_lineage_that_crosses_the_boundary_moves_once_and_stays_moved() {
        let routing = routing(LISTS);
        let models = holds("bedrock-claude-haiku-4-5", 200_000);
        let mut pinned = "bedrock-claude-haiku-4-5".to_string();
        let mut moves = 0;

        // The last turn is a compaction: the conversation genuinely shrinks
        // back under the window, and the lineage must *not* drop back down.
        // That is what makes this a ratchet rather than a per-turn comparison.
        for tokens in [40_000, 150_000, 195_000, 260_000, 300_000, 40_000] {
            let route = routing.resolve(
                Basis::Inherited(PinLookup::Found {
                    model: pinned.clone(),
                    // The labels a pin keeps across the move: a refresh
                    // rewrites the model and leaves what the ask was.
                    signals: task("coding:explore"),
                }),
                &models,
                &sized(tokens),
            );
            if route.model != pinned {
                moves += 1;
                pinned = route.model.clone();
            }
        }

        assert_eq!(moves, 1, "one crossing, one move");
        assert_eq!(
            pinned, "bedrock-claude-opus-5",
            "and a compaction does not undo it -- the pin holds the model, so \
             the ratchet is one-way even though the size is not"
        );
    }

    /// The terminus, for the window case. §6 records that a gateway-side 413
    /// would be more useful than a raw upstream 400 and keeps it out of scope;
    /// what must not happen is this recursing, since `default_route` is where
    /// escalation stops.
    #[test]
    fn a_turn_too_large_for_the_default_is_sent_anyway() {
        let route = routing(LISTS).resolve(
            found("bedrock-claude-opus-5"),
            &holds("bedrock-claude-opus-5", 200_000),
            &sized(400_000),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(
            route.reason,
            RouteReason::ListIncapable,
            "it is sent anyway, but the row says we knew it would not fit -- \
             otherwise the 400 is indistinguishable from a bad afternoon"
        );
        assert_eq!(
            route.predicted, None,
            "nothing was stepped over: there was nowhere to move to"
        );
    }

    /// §7: Claude Code strips the suffix before dispatch, so this is defensive
    /// — it matters for a client that does not strip. Without it a literal
    /// `tuneloop-auto[1m]` misses `routes`, falls through as a named model,
    /// resolves against no provider, and 404s.
    #[test]
    fn the_1m_suffix_still_reaches_the_router() {
        let routing = routing(LISTS);
        for requested in ["tuneloop-auto", "tuneloop-auto[1m]", "tuneloop-auto[1M]"] {
            assert!(routing.routes(requested), "{requested}");
        }
        for named in ["bedrock-claude-opus-5", "tuneloop-auto-x", "[1m]"] {
            assert!(!routing.routes(named), "{named}");
        }
    }

    /// §9's second property. The suffix is a client-side accounting hint and
    /// the router never learns which spelling was asked for, so a turn that
    /// fits has to route identically either way — which is the cheapest way to
    /// stop `[1m]` quietly becoming a model restriction it cannot be.
    #[test]
    fn a_turn_that_fits_routes_the_same_with_or_without_the_suffix() {
        let routing = routing(LISTS);
        let models = holds("bedrock-claude-haiku-4-5", 200_000);
        let route = |requested: &str| {
            assert!(routing.routes(requested));
            routing.resolve(asked("other", Incumbent::None), &models, &sized(40_000))
        };
        let bare = route("tuneloop-auto");
        assert_eq!(bare.model, "bedrock-claude-haiku-4-5", "haiku is eligible");
        assert_eq!(route("tuneloop-auto[1m]"), bare);
    }

    /// The reason column holds one value, and which one survives is a real
    /// choice. `pin_unavailable` is the scarcer fact — that a fallback happened
    /// is still legible from `predicted_model`, while "Redis was down" is
    /// answerable nowhere else in the row.
    #[test]
    fn a_fallback_does_not_overwrite_what_went_wrong_with_the_router() {
        let route = routing(PAIRS).resolve(
            Basis::Inherited(PinLookup::Unavailable),
            &Memo(&["t2-first"]),
            &nothing(),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.model, "t2-second");
        assert_eq!(route.reason, RouteReason::PinUnavailable);
        assert_eq!(route.predicted.as_deref(), Some("t2-first"));
    }

    /// §3.11: the list is where `target_unavailable` gets a second chance.
    /// Before this a missing credential went straight to the default — which
    /// on the shipped config is the dearest model, so the gateway paid for a
    /// variable the operator forgot to set.
    #[test]
    fn a_missing_credential_takes_the_sibling_rather_than_a_dearer_model() {
        struct NoCredential;
        impl Models for NoCredential {
            fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
                Some(ModelFacts {
                    price: None,
                    unavailable: gateway_model == "t1-first",
                    down: false,
                    write_ttl: CacheTtl::FiveMinutes,
                    callers_subscription: false,
                })
            }
        }
        let route = routing(PAIRS).resolve(
            asked("coding:explore", Incumbent::None),
            &NoCredential,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.model, "t1-second");
        assert_eq!(route.reason, RouteReason::FellBackInList);
        assert_eq!(route.predicted.as_deref(), Some("t1-first"));
    }

    /// Health is transient and a missing credential is not, so they must not
    /// collapse into one field — an operator has something to go and fix in
    /// exactly one of the two cases.
    #[test]
    fn being_in_cooldown_is_not_the_same_fact_as_being_unavailable() {
        let facts = ModelFacts {
            price: None,
            unavailable: false,
            down: true,
            write_ttl: CacheTtl::FiveMinutes,
            callers_subscription: false,
        };
        assert!(facts.down && !facts.unavailable);
    }

    /// Filtering removes; it does not reorder. A step-over for *capability* is
    /// a fact about the request rather than about the upstream, so it keeps
    /// saying `tier_incapable`'s story and does not claim a fallback happened.
    /// (The stored strings outlived the tiers; see [`RouteReason`].)
    #[test]
    fn a_capability_step_over_is_not_reported_as_a_fallback() {
        // A gap with no remedy: a remediable one would keep `t1-first`.
        let route = routing(PAIRS).resolve(
            asked("coding:explore", Incumbent::None),
            &refuses_system("t1-first"),
            &Demands {
                system_splits_a_tool_pair: true,
                ..carries_system()
            },
        );
        assert_eq!(route.model, "t1-second");
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert_eq!(route.predicted.as_deref(), Some("t1-second"));
    }

    /// The cooldown is configured rather than derived. §3: only one provider
    /// sends `anthropic-ratelimit-*` at all, and the §13 incident this feature
    /// is built for — fourteen Bedrock 503s — carries no such header.
    #[test]
    fn the_cooldown_is_seeded_and_configurable() {
        assert_eq!(
            routing(PAIRS).health_cooldown_ms,
            crate::constants::DEFAULT_HEALTH_COOLDOWN_MS
        );
        assert_eq!(
            routing(&format!("{PAIRS}\nhealth_cooldown_ms: 5000")).health_cooldown_ms,
            5_000
        );
    }

    // --- lists and rank -----------------------------------------------------

    /// What `ModelInTwoTiers` used to refuse. A tier's position was its rank,
    /// so a model in two tiers had two ranks; a model's rank is its price now,
    /// and it has one wherever it is listed.
    #[test]
    fn a_model_may_appear_in_any_number_of_lists() {
        let routing = routing(
            r#"
model_id: tuneloop-auto
default: [opus, sonnet]
rank_prices: {haiku: 5, sonnet: 15, opus: 75}
rules:
  - match: {task_type: [coding:explore]}
    models: [haiku, sonnet]
  - match: {task_type: [coding:implement]}
    models: [sonnet, opus]
"#,
        );
        assert_eq!(routing.rank("sonnet"), Some(15.0));
        assert_eq!(
            routing.candidates().collect::<Vec<_>>(),
            ["opus", "sonnet", "haiku"],
            "every listed model once, the default's first"
        );
    }

    /// A typo that silently shortens the fallback list: the second entry can
    /// never be reached, because whatever made the first unservable makes this
    /// one unservable too.
    #[test]
    fn a_model_listed_twice_in_one_list_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [same, same]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::DuplicateListModel { list: List::Default, ref model }
                    if model == "same"
            ),
            "{error:?}"
        );

        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rules:
  - match: {task_type: [coding:plan]}
    models: [same, other, same]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::DuplicateListModel { list: List::Rule(0), ref model }
                    if model == "same"
            ),
            "{error:?}"
        );
        assert!(error.to_string().contains("rule 0"), "{error}");
    }

    /// Nothing to serve from is refused by name, wherever the list is.
    #[test]
    fn a_list_with_no_models_is_a_config_error() {
        let error = check_error("model_id: tuneloop-auto\ndefault: []\n");
        assert!(
            matches!(error, RoutingError::EmptyList(List::Default)),
            "{error:?}"
        );
        assert!(error.to_string().contains("`default`"), "{error}");

        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rules:
  - match: {task_type: [coding:plan]}
    models: []
"#,
        );
        assert!(
            matches!(error, RoutingError::EmptyList(List::Rule(0))),
            "{error:?}"
        );
    }

    /// The compiler writes a rank for every listed model, so a document
    /// without one was not compiled, or names a model the price table does
    /// not cover. Either way the router has nothing to compare it by.
    #[test]
    fn a_listed_model_without_a_rank_price_is_refused_at_load() {
        let registry = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5, claude-haiku-4-5]
"#,
        );
        let unranked: Routing = serde_yaml::from_str(
            r#"
model_id: tuneloop-auto
default: [claude-opus-5]
rank_prices: {claude-opus-5: 75}
rules:
  - match: {task_type: [coding:explore]}
    models: [claude-haiku-4-5]
"#,
        )
        .expect("parses");
        unranked.check().expect("the shape is fine");
        let error = unranked
            .check_servable(&registry)
            .expect_err("haiku has no rank");
        assert!(
            matches!(error, RoutingError::MissingRankPrice { ref model } if model == "claude-haiku-4-5"),
            "{error:?}"
        );
        assert!(error.to_string().contains("republish"), "{error}");

        // A model nothing serves is refused for that, not for its price: the
        // compiler ranks only what a provider serves.
        let unserved: Routing =
            serde_yaml::from_str("model_id: tuneloop-auto\ndefault: [claude-opus-6]\n")
                .expect("parses");
        assert!(matches!(
            unserved.check_servable(&registry),
            Err(RoutingError::UnservableListModel { .. })
        ));
    }

    /// Published tiered snapshots stop loading, by design: every organization
    /// republishes (docs/internal/tierless-routing.md).
    #[test]
    fn the_tiered_shape_no_longer_parses() {
        let tiered = serde_yaml::from_str::<Routing>(
            r#"
model_id: tuneloop-auto
default_tier: t1
tiers:
  - id: t1
    options: [{model: m}]
"#,
        );
        let error = tiered
            .expect_err("refused rather than half-read")
            .to_string();
        assert!(error.contains("default_tier"), "{error}");

        let rule = serde_yaml::from_str::<Routing>(
            "model_id: a\ndefault: [m]\nrules:\n  - match: {task_type: [coding:plan]}\n    tier: t1\n",
        );
        assert!(rule.is_err(), "a rule naming a tier is not a rule");
    }

    /// The gateway ranks by the number the snapshot carries, never by its own
    /// price table and never by where a model is listed. Here the numbers
    /// invert the real prices, and the router follows the numbers: a turn
    /// from Opus to the model ranked above it is an escalation, taken against
    /// a warm cache with nothing priced.
    #[test]
    fn rank_is_the_frozen_price_not_the_binarys_table() {
        let inverted = routing(
            r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 100, bedrock-claude-opus-5: 1}
rules:
  - match: {task_type: [coding:explore]}
    models: [bedrock-claude-haiku-4-5]
"#,
        );
        let route = inverted.resolve(
            asked("coding:explore", warm("bedrock-claude-opus-5", 100_000)),
            &unpriced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// A stray number for a model no list names gives it no rank: a pin on it
    /// is still an orphan.
    #[test]
    fn a_rank_price_for_an_unlisted_model_ranks_nothing() {
        let routing = routing(
            "model_id: tuneloop-auto\ndefault: [opus]\nrank_prices: {opus: 75, stray: 1}\n",
        );
        assert_eq!(routing.rank("stray"), None);
        let route = routing.resolve(found("stray"), &unpriced, &nothing());
        assert_eq!(route.model, "opus");
        assert_eq!(route.reason, RouteReason::PinMissed);
    }

    /// What `/v1/route` reports: a position among the distinct prices the
    /// lists name, cheapest first. Two models at one price share a position.
    #[test]
    fn a_rank_position_counts_distinct_prices_cheapest_first() {
        let routing = routing(
            r#"
model_id: tuneloop-auto
default: [opus, bedrock-opus]
rank_prices: {haiku: 5, opus: 75, bedrock-opus: 75, sonnet: 15}
rules:
  - match: {task_type: [coding:explore]}
    models: [haiku, sonnet]
"#,
        );
        assert_eq!(routing.rank_position("haiku"), Some((0, 3)));
        assert_eq!(routing.rank_position("sonnet"), Some((1, 3)));
        assert_eq!(routing.rank_position("opus"), Some((2, 3)));
        assert_eq!(routing.rank_position("bedrock-opus"), Some((2, 3)));
        assert_eq!(routing.rank_position("gpt-5.6-sol"), None);
    }

    const LISTS: &str = r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-sonnet-5: 15, bedrock-claude-opus-5: 75}
rules:
  - match: {harness_prompt: [security_monitor, conversation_title]}
    models: [bedrock-claude-haiku-4-5]
  - match: {task_type: [coding:explore, other]}
    models: [bedrock-claude-haiku-4-5]
  - match: {task_type: [coding:implement]}
    models: [bedrock-claude-sonnet-5]
  - match: {task_type: [coding:plan]}
    models: [bedrock-claude-opus-5]
"#;

    fn routing(yaml: &str) -> Routing {
        let routing: Routing = serde_yaml::from_str(yaml).expect("parses");
        routing.check().expect("a well-formed routing block");
        // What `check_servable` holds a real document to, which these
        // registry-free fixtures would otherwise skip.
        for model in routing.candidates() {
            assert!(routing.rank(model).is_some(), "the fixture ranks {model}");
        }
        routing
    }

    // --- prices ------------------------------------------------------------

    /// Anthropic's shape, rounded: cache read is a tenth of input, a 5-minute
    /// write is 1.25x it, and each rung is roughly 5x the one below.
    fn price(input: f64, output: f64) -> ModelPrice {
        ModelPrice {
            input,
            output,
            cache_write_5m: input * 1.25,
            cache_write_1h: input * 2.0,
            cache_read: input * 0.1,
        }
    }

    /// [`price`] at the five-minute TTL, in the shape [`Routing::expected_value`]
    /// takes.
    fn rates(input: f64, output: f64) -> Rates {
        price(input, output).rates(CacheTtl::FiveMinutes)
    }

    fn priced(model: &str) -> Option<ModelFacts> {
        let price = match model {
            "bedrock-claude-haiku-4-5" => price(1.0, 5.0),
            "bedrock-claude-sonnet-5" => price(3.0, 15.0),
            "bedrock-claude-opus-5" => price(15.0, 75.0),
            _ => return None,
        };
        Some(ModelFacts {
            price: Some(price),
            unavailable: false,
            down: false,
            write_ttl: CacheTtl::FiveMinutes,
            callers_subscription: false,
        })
    }

    // --- shapes ------------------------------------------------------------

    fn decides(classification: Classification, incumbent: Incumbent) -> Basis {
        Basis::Decides {
            classification,
            headers: Default::default(),
            incumbent,
        }
    }

    fn asked(task: &str, incumbent: Incumbent) -> Basis {
        asked_at(task, "routine", incumbent)
    }

    /// The same, when the test is about complexity rather than merely carrying
    /// it. `asked` fixes `routine` because most of these tests predate the
    /// field and are about the arithmetic past `by_rules`, which never reads it.
    fn asked_at(task: &str, complexity: &str, incumbent: Incumbent) -> Basis {
        decides(
            Classification::Labelled(Labels::from([
                ("task_type".to_string(), task.to_string()),
                ("complexity".to_string(), complexity.to_string()),
            ])),
            incumbent,
        )
    }

    fn warm(model: &str, tokens: u64) -> Incumbent {
        Incumbent::Running {
            model: model.to_string(),
            warmth: Probe::Known(Warmth::Warm { tokens }),
        }
    }

    fn running(model: &str, warmth: Probe) -> Incumbent {
        Incumbent::Running {
            model: model.to_string(),
            warmth,
        }
    }

    /// The labels a deciding turn on this task would have stored on its pin.
    fn task(task: &str) -> Labels {
        Labels::from([
            ("task_type".to_string(), task.to_string()),
            ("complexity".to_string(), "routine".to_string()),
        ])
    }

    /// A continuation on a pin that stored no labels.
    fn found(model: &str) -> Basis {
        Basis::Inherited(PinLookup::Found {
            model: model.to_string(),
            signals: Labels::new(),
        })
    }

    /// A continuation on a pin whose decision was labelled `task`.
    fn pinned(model: &str, labelled: &str) -> Basis {
        Basis::Inherited(PinLookup::Found {
            model: model.to_string(),
            signals: task(labelled),
        })
    }

    /// A [`Models`] that prices like `priced` and reports one model as already
    /// holding a prefix in its own scope. Every other model reads cold, which
    /// is the trait's default and what `priced` alone says.
    struct Holds {
        model: &'static str,
        warmth: Probe,
    }

    impl Models for Holds {
        fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
            priced(gateway_model)
        }

        fn warmth(&self, gateway_model: &str) -> Probe {
            if gateway_model == self.model {
                self.warmth
            } else {
                Probe::Known(Warmth::Cold)
            }
        }
    }

    fn holding(model: &'static str, warmth: Probe) -> Holds {
        Holds { model, warmth }
    }

    // --- config ------------------------------------------------------------

    #[test]
    fn a_routing_block_parses_with_its_rules() {
        let routing = routing(LISTS);
        assert_eq!(routing.model_id, "tuneloop-auto");
        assert_eq!(routing.default, ["bedrock-claude-opus-5"]);
        assert_eq!(routing.rules[0].models, ["bedrock-claude-haiku-4-5"]);
        assert_eq!(routing.rank_prices["bedrock-claude-sonnet-5"], 15.0);
        assert_eq!(
            routing.rules[0].matches.harness_prompt,
            vec![
                "security_monitor".to_string(),
                "conversation_title".to_string()
            ]
        );
        assert_eq!(
            routing.rules[1].matches.signals["task_type"],
            vec!["coding:explore".to_string(), "other".to_string()]
        );
    }

    /// The three numbers §2's arithmetic multiplies by. Seeded rather than
    /// required, because a deployment that has not measured one still has to
    /// boot -- and a wrong seed is visible in the savings figure, where an
    /// absent one would be a startup failure nobody could act on.
    #[test]
    fn the_arithmetics_inputs_are_seeded() {
        let seeded = routing(LISTS);
        assert_eq!(seeded.horizon_calls, 3);
        assert_eq!(seeded.output_tokens_per_call, 350);
        assert_eq!(
            seeded.switch_threshold_usd, 0.0,
            "zero is the neutral reading of §2's `> threshold`; anything else \
             would be a number this gateway invented"
        );

        let stated = routing(&format!(
            "{LISTS}\nhorizon_calls: 6\noutput_tokens_per_call: 900\nswitch_threshold_usd: 0.02"
        ));
        assert_eq!(stated.horizon_calls, 6);
        assert_eq!(stated.output_tokens_per_call, 900);
        assert_eq!(stated.switch_threshold_usd, 0.02);
    }

    /// The `NormalizationNotes` failure, made unwritable. A list entry that
    /// says `high` and gets whatever the client sent is not the model that was
    /// configured, and nothing about the traffic would say so -- so an entry
    /// is a bare model id, and an object fails to parse rather than load.
    #[test]
    fn a_list_entry_carrying_effort_fails_to_parse() {
        let with_effort = serde_yaml::from_str::<Routing>(
            r#"
model_id: tuneloop-auto
default: [{model: bedrock-claude-opus-5, effort: high}]
"#,
        );
        assert!(with_effort.is_err(), "{with_effort:?}");
    }

    fn check_error(yaml: &str) -> RoutingError {
        serde_yaml::from_str::<Routing>(yaml)
            .expect("parses")
            .check()
            .expect_err("should not have checked out")
    }

    /// §7's named failure, by name. `security_moniter` parses as YAML, matches
    /// nothing, routes nothing and looks configured -- and the traffic it was
    /// written for lands on the default tier exactly as if the rule were
    /// absent, which on the shipped config is Opus.
    #[test]
    fn a_misspelled_harness_prompt_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {harness_prompt: [security_moniter]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnknownHarnessPrompt { index: 0, ref name, .. }
                if name == "security_moniter"),
            "{error:?}"
        );
        // The operator's next move is to pick a real one, so the message has
        // to say what the real ones are.
        assert!(error.to_string().contains("security_monitor"), "{error}");
    }

    #[test]
    fn an_unknown_task_type_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {task_type: [coding:refactor]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnknownSignalValue { index: 0, ref signal, ref name, .. }
                if signal == "task_type" && name == "coding:refactor"),
            "{error:?}"
        );
        assert!(error.to_string().contains("coding:implement"), "{error}");
    }

    /// A rule matching on nothing matches *everything*, so it would shadow
    /// every rule below it and quietly become a second default tier.
    #[test]
    fn a_rule_that_matches_on_nothing_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [dear]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {}
    models: [cheap]
"#,
        );
        assert!(
            matches!(error, RoutingError::EmptyMatch { index: 0 }),
            "{error:?}"
        );
    }

    #[test]
    fn a_rule_naming_an_unknown_complexity_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {complexity: [moderate]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnknownSignalValue { index: 0, ref signal, ref name, .. }
                if signal == "complexity" && name == "moderate"),
            "{error:?}"
        );
        assert!(error.to_string().contains("substantial"), "{error}");
    }

    /// The dead rule. Every name in it is real, so nothing else catches it —
    /// and it reads as configured while covering no turn there is, because a
    /// harness turn is never classified and a classified turn has no harness
    /// prompt.
    #[test]
    fn a_rule_mixing_a_harness_prompt_with_a_label_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {harness_prompt: [conversation_title], task_type: [coding:plan]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnmatchableMatch { index: 0 }),
            "{error:?}"
        );
    }

    /// The question complexity made real. `{task_type: [coding:plan]}` and
    /// `{complexity: [open-ended]}` are both satisfied by an open-ended plan,
    /// and neither is narrower — so "narrowest wins" has no answer and the
    /// config is refused rather than decided by whichever was typed first.
    #[test]
    fn two_rules_that_merely_overlap_are_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [cheap]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: [coding:plan]}
    models: [cheap]
  - match: {complexity: [open-ended]}
    models: [dear]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::AmbiguousRules {
                    first: 0,
                    second: 1,
                    ref overlap,
                } if overlap == "task_type, complexity"
            ),
            "{error:?}"
        );
    }

    /// Two spellings of one coverage, sent to two lists. Each is a subset of the
    /// other, so a subset test alone accepts the pair -- and then the breadths
    /// tie and file order decides, which is the one thing it must never do.
    #[test]
    fn two_rules_of_equal_coverage_naming_different_lists_are_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [cheap]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: ["writing:*"]}
    models: [cheap]
  - match: {task_type: [writing:doc, writing:email, writing:summary]}
    models: [dear]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::AmbiguousRules {
                    first: 0,
                    second: 1,
                    ..
                }
            ),
            "{error:?}"
        );
    }

    /// ...and the same pair is fine when both send the turn to the same place.
    /// The ambiguity is only a problem where it has a consequence.
    #[test]
    fn overlapping_rules_naming_one_list_are_allowed() {
        routing(
            r#"
model_id: tuneloop-auto
default: [cheap]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: [coding:plan]}
    models: [dear]
  - match: {complexity: [open-ended]}
    models: [dear]
"#,
        );
    }

    /// The same list means the same models *in the same order*: a different
    /// order is a different fallback, so a turn in the overlap would have two
    /// answers the moment the head is down.
    #[test]
    fn overlapping_rules_naming_the_same_models_in_another_order_are_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [cheap]
rules:
  - match: {task_type: [coding:plan]}
    models: [dear, other]
  - match: {complexity: [open-ended]}
    models: [other, dear]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::AmbiguousRules {
                    first: 0,
                    second: 1,
                    ..
                }
            ),
            "{error:?}"
        );
    }

    /// Nesting is what specificity *is*, so it must not be what
    /// `check_comparable` refuses. The narrower rule here covers one shape of
    /// the wider one's four.
    #[test]
    fn a_rule_nested_inside_another_is_allowed() {
        routing(
            r#"
model_id: tuneloop-auto
default: [cheap]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: [coding:plan]}
    models: [cheap]
  - match: {task_type: [coding:plan], complexity: [open-ended]}
    models: [dear]
"#,
        );
    }

    fn matching(pairs: &[(&str, &[&str])]) -> Match {
        let mut m = Match::default();
        for (name, patterns) in pairs {
            let patterns = patterns.iter().map(|p| p.to_string()).collect();
            if *name == "harness_prompt" {
                m.harness_prompt = patterns;
            } else {
                m.signals.insert(name.to_string(), patterns);
            }
        }
        m
    }

    /// The seed plus a `repo` header signal, whose values are not declared.
    fn with_repo() -> Signals {
        let mut signals = Signals::seed();
        signals.0.push(Signal {
            name: "repo".into(),
            method: crate::signal::Method::Header,
            description: String::new(),
            values: Vec::new(),
        });
        signals
    }

    /// signals.md §6: on a declared signal a glob is expanded, so two
    /// spellings of one set are the same set.
    #[test]
    fn declared_values_compare_by_expansion() {
        let signals = Signals::seed();
        let glob = matching(&[("task_type", &["writing:*"])]);
        let listed = matching(&[(
            "task_type",
            &["writing:doc", "writing:email", "writing:summary"],
        )]);
        let (a, b) = (glob.footprint(&signals), listed.footprint(&signals));
        assert!(a.is_subset(&b) && b.is_subset(&a), "equal by expansion");

        let narrower = matching(&[("task_type", &["writing:*"]), ("complexity", &["trivial"])]);
        let n = narrower.footprint(&signals);
        assert!(n.is_subset(&a) && !a.is_subset(&n));
    }

    /// ...and on a header signal, where there is no set to expand against,
    /// the patterns themselves are compared.
    #[test]
    fn header_patterns_compare_symbolically() {
        let signals = with_repo();
        let repo = |patterns: &[&str]| matching(&[("repo", patterns)]);
        let sub = |a: &Match, b: &Match| a.footprint(&signals).is_subset(&b.footprint(&signals));
        let meet = |a: &Match, b: &Match| a.footprint(&signals).intersects(&b.footprint(&signals));

        // An exact name inside a glob.
        assert!(sub(&repo(&["acme/api"]), &repo(&["acme/*"])));
        assert!(!sub(&repo(&["acme/*"]), &repo(&["acme/api"])));
        // A glob inside a shorter glob, and never inside a list of names --
        // its language is infinite.
        assert!(sub(&repo(&["acme/infra-*"]), &repo(&["acme/*"])));
        assert!(!sub(&repo(&["acme/*"]), &repo(&["acme/api", "acme/web"])));
        // Disjoint families do not meet; nested ones do.
        assert!(!meet(&repo(&["acme/*"]), &repo(&["globex/*"])));
        assert!(meet(&repo(&["acme/*"]), &repo(&["acme/api"])));
        // Two spellings of one language are equal.
        let (a, b) = (repo(&["acme/*"]), repo(&["acme/*", "acme/api"]));
        assert!(sub(&a, &b) && sub(&b, &a));

        // Not stating a header signal covers the turn that sent no header,
        // which no stated list does -- so stating it is always narrower.
        let unstated = matching(&[("task_type", &["coding:plan"])]);
        let stated = matching(&[("task_type", &["coding:plan"]), ("repo", &["acme/*"])]);
        assert!(sub(&stated, &unstated) && !sub(&unstated, &stated));
    }

    /// Mixing is free: a rule naming `task_type` and `repo` is compared by
    /// expansion on the first and symbolically on the second, and the two
    /// overlap without nesting.
    #[test]
    fn a_header_rule_and_a_label_rule_that_merely_overlap_are_a_config_error() {
        let mut routing: Routing = serde_yaml::from_str(
            r#"
model_id: tuneloop-auto
default: [cheap]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {repo: ["acme/infra"]}
    models: [dear]
  - match: {complexity: [trivial]}
    models: [cheap]
"#,
        )
        .expect("parses");
        routing.signals = with_repo();
        let error = routing.check().expect_err("neither is narrower");
        assert!(
            matches!(error, RoutingError::AmbiguousRules { ref overlap, .. }
                if overlap == "repo, complexity"),
            "{error:?}"
        );

        // Nested, it is fine, and the narrower one wins in either order.
        routing.rules[1].matches = matching(&[("repo", &["acme/*"])]);
        routing.rules[1].models = vec!["cheap".into()];
        routing.check().expect("nested");
        let labels = Labels::from([
            ("task_type".to_string(), "coding:plan".to_string()),
            ("complexity".to_string(), "trivial".to_string()),
            ("repo".to_string(), "acme/infra".to_string()),
        ]);
        let (route, matched) = routing.by_rules(Some(&labels), None, &unpriced, &nothing());
        assert!(matched);
        assert_eq!(route.model, "dear");
        routing.rules.reverse();
        let (route, _) = routing.by_rules(Some(&labels), None, &unpriced, &nothing());
        assert_eq!(route.model, "dear");
    }

    /// A routing document on `repo` alone, with the seed plus that header.
    fn by_repo() -> Routing {
        let mut routing: Routing = serde_yaml::from_str(
            r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-opus-5: 75}
rules:
  - match: {repo: ["acme/docs-*"]}
    models: [bedrock-claude-haiku-4-5]
"#,
        )
        .expect("parses");
        routing.signals = with_repo();
        routing.check().expect("valid");
        routing
    }

    fn sent_repo(repo: &str) -> Labels {
        Labels::from([("repo".to_string(), repo.to_string())])
    }

    /// signals.md §8's precondition: whether any rule needs the classifier's
    /// answer is a question about names, checkable at publish.
    #[test]
    fn only_a_rule_on_an_llm_signal_needs_the_classifier() {
        assert!(!by_repo().reads_llm_signal());
        assert!(routing(LISTS).reads_llm_signal());
        let mut harness_only = routing(LISTS);
        harness_only.rules.truncate(1);
        assert!(
            !harness_only.reads_llm_signal(),
            "a harness_prompt rule is a string match on the request, not a classification"
        );
    }

    /// A header rule fires on a turn the classifier was never asked about --
    /// skipped, or with no classifier configured at all.
    #[test]
    fn a_header_rule_routes_a_turn_nothing_classified() {
        let routing = by_repo();
        for classification in [Classification::Skipped, Classification::NotAttempted] {
            let route = routing.resolve(
                Basis::Decides {
                    classification: classification.clone(),
                    headers: sent_repo("acme/docs-site"),
                    incumbent: Incumbent::None,
                },
                &priced,
                &nothing(),
            );
            assert_eq!(route.list, List::Rule(0), "{classification:?}");
            assert_eq!(route.reason, RouteReason::RuleMatched, "{classification:?}");
        }
    }

    /// A header label that no rule names takes the default like any
    /// other label, whether the classifier was skipped or there is none: what
    /// was skipped is a question no rule asked, and the label the turn did
    /// carry is the one the organization wrote no rule for. Both are recorded
    /// as `no_rule`, and both escalate here, from Haiku to the default's Opus.
    #[test]
    fn a_header_label_no_rule_names_takes_the_default_whether_or_not_the_classifier_was_skipped() {
        let routing = by_repo();
        for classification in [Classification::Skipped, Classification::NotAttempted] {
            let route = routing.resolve(
                Basis::Decides {
                    classification: classification.clone(),
                    headers: sent_repo("acme/api"),
                    incumbent: warm("bedrock-claude-haiku-4-5", 100_000),
                },
                &priced,
                &nothing(),
            );
            assert_eq!(route.list, List::Default, "{classification:?}");
            assert_eq!(route.reason, RouteReason::NoRule, "{classification:?}");
        }
    }

    /// Skipped with nothing at all to match on: its own reason, distinct from
    /// `default_tier` and `classifier_timeout`, and it holds like any other
    /// turn that carried no label.
    #[test]
    fn a_skipped_turn_with_no_label_says_so_and_holds() {
        let routing = by_repo();
        let held = routing.resolve(
            Basis::Decides {
                classification: Classification::Skipped,
                headers: Labels::new(),
                incumbent: warm("bedrock-claude-haiku-4-5", 100_000),
            },
            &priced,
            &nothing(),
        );
        assert_eq!(held.reason, RouteReason::ClassifierSkipped);
        assert_eq!(
            held.model, "bedrock-claude-haiku-4-5",
            "held, not escalated"
        );

        let fresh = routing.resolve(
            Basis::Decides {
                classification: Classification::Skipped,
                headers: Labels::new(),
                incumbent: Incumbent::None,
            },
            &priced,
            &nothing(),
        );
        assert_eq!(fresh.reason, RouteReason::ClassifierSkipped);
        assert_eq!(fresh.list, List::Default);
    }

    /// A request that names no session is routed by its header rules alone.
    /// The client sends them on every call, so each call of the session gets
    /// the same answer, where a classified choice would have governed one.
    #[test]
    fn a_request_naming_no_session_routes_on_its_header_rules() {
        let route = by_repo().resolve(
            Basis::Anonymous {
                headers: sent_repo("acme/docs-site"),
            },
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// With no header rule to match -- a header no rule names, none sent, or
    /// rules that read only the classifier's labels -- it takes the default,
    /// and the row says why.
    #[test]
    fn a_request_naming_no_session_that_no_header_rule_matches_takes_the_default() {
        for (routing, headers) in [
            (by_repo(), sent_repo("acme/api")),
            (by_repo(), Labels::new()),
            (routing(LISTS), Labels::new()),
        ] {
            let route = routing.resolve(
                Basis::Anonymous {
                    headers: headers.clone(),
                },
                &priced,
                &nothing(),
            );
            assert_eq!(route.list, List::Default, "{headers:?}");
            assert_eq!(route.reason, RouteReason::NoSession, "{headers:?}");
        }
        assert_eq!(RouteReason::NoSession.as_str(), "no_session");
    }

    /// Headers and the classifier's answer are one set of labels to the rules.
    #[test]
    fn header_labels_join_the_classifiers() {
        let mut routing = by_repo();
        routing.rules.push(Rule {
            matches: matching(&[("repo", &["acme/docs-*"]), ("task_type", &["coding:plan"])]),
            models: vec!["bedrock-claude-opus-5".into()],
        });
        routing.check().expect("nested");
        let mut labels = Labels::from([
            ("task_type".to_string(), "coding:plan".to_string()),
            ("complexity".to_string(), "routine".to_string()),
        ]);
        let route = routing.resolve(
            Basis::Decides {
                classification: Classification::Labelled(labels.clone()),
                headers: sent_repo("acme/docs-site"),
                incumbent: Incumbent::None,
            },
            &priced,
            &nothing(),
        );
        assert_eq!(
            route.list,
            List::Rule(1),
            "the narrower rule reads both sources"
        );
        labels.insert("task_type".into(), "coding:debug".into());
        let route = routing.resolve(
            Basis::Decides {
                classification: Classification::Labelled(labels),
                headers: sent_repo("acme/docs-site"),
                incumbent: Incumbent::None,
            },
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(0));
    }

    /// A dimension no signal defines is refused by name, the way a misspelled
    /// value is.
    #[test]
    fn a_rule_on_an_undefined_signal_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {repo: [acme/api]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnknownSignal { index: 0, ref name, .. } if name == "repo"),
            "{error:?}"
        );
        assert!(error.to_string().contains("task_type"), "{error}");
    }

    /// File order decides nothing. The same two rules, written in both orders,
    /// send the same turn to the same list -- which is the property R5's
    /// first-match rule could not give once two dimensions could describe one
    /// turn.
    #[test]
    fn the_narrowest_rule_wins_whichever_order_it_is_written_in() {
        const NARROW: &str =
            "  - match: {task_type: [coding:plan], complexity: [open-ended]}\n    models: [bedrock-claude-opus-5]\n";
        const WIDE: &str =
            "  - match: {task_type: [coding:plan]}\n    models: [bedrock-claude-haiku-4-5]\n";
        const HEAD: &str = r#"
model_id: tuneloop-auto
default: [bedrock-claude-sonnet-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-sonnet-5: 15, bedrock-claude-opus-5: 75}
rules:
"#;

        for rules in [format!("{NARROW}{WIDE}"), format!("{WIDE}{NARROW}")] {
            let routing = routing(&format!("{HEAD}{rules}"));
            let route = routing.resolve(
                asked_at("coding:plan", "open-ended", Incumbent::None),
                &priced,
                &nothing(),
            );
            assert_eq!(
                route.model, "bedrock-claude-opus-5",
                "in this order:\n{rules}"
            );

            // ...and a turn the narrow rule does not describe still lands on
            // the wide one, so "narrowest wins" has not become "narrowest
            // only".
            let route = routing.resolve(
                asked_at("coding:plan", "trivial", Incumbent::None),
                &priced,
                &nothing(),
            );
            assert_eq!(
                route.model, "bedrock-claude-haiku-4-5",
                "in this order:\n{rules}"
            );
        }
    }

    // --- what it routes ----------------------------------------------------

    /// The verbatim guarantee, as a return type. Every named model takes the
    /// branch that does nothing.
    #[test]
    fn a_named_model_is_not_routed() {
        let routing = routing(LISTS);
        for named in [
            "claude-opus-5",
            "bedrock-claude-opus-5",
            "gpt-5.6-sol",
            "tuneloop-auto-ish",
            "TUNELOOP-AUTO",
            "",
        ] {
            assert!(!routing.routes(named), "{named} was routed");
        }
        assert!(routing.routes("tuneloop-auto"));
    }

    // --- the rules ---------------------------------------------------------

    /// R5, stated once. R4's version of this test asserted the opposite and
    /// said *"when R5 makes this fail, the rules have started working"*.
    #[test]
    fn a_classified_turn_takes_the_list_its_rule_names() {
        let routing = routing(LISTS);
        for (task, list, model) in [
            ("coding:explore", List::Rule(1), "bedrock-claude-haiku-4-5"),
            ("coding:implement", List::Rule(2), "bedrock-claude-sonnet-5"),
            ("coding:plan", List::Rule(3), "bedrock-claude-opus-5"),
        ] {
            let route = routing.resolve(asked(task, Incumbent::None), &priced, &nothing());
            assert_eq!(route.list, list, "{task:?}");
            assert_eq!(route.model, model, "{task:?}");
            assert_eq!(route.reason, RouteReason::RuleMatched, "{task:?}");
        }
    }

    /// `no_rule`, spent at last. R3 and R4 both held the name back so that R5's
    /// arrival would be visible on the row, and this is what arriving looks
    /// like: a turn that was labelled, consulted the rules, and matched none.
    #[test]
    fn a_classified_turn_matching_no_rule_says_no_rule() {
        let routing = routing(LISTS);
        // `coding:debug` is in no rule in LISTS.
        let route = routing.resolve(asked("coding:debug", Incumbent::None), &priced, &nothing());
        assert_eq!(route.list, List::Default, "the default is the safe list");
        assert_eq!(
            route.reason,
            RouteReason::NoRule,
            "classified and matched nothing is not the same fact as never labelled"
        );
    }

    /// **A label with no rule goes to the default**, as an escalation
    /// like any other: an organization that wrote rules for explore, email
    /// and plan means "everything else" by its default.
    #[test]
    fn a_label_with_no_rule_takes_the_default() {
        let routing = routing(LISTS);
        // `coding:debug` is in no rule in LISTS, and the lineage is on Haiku,
        // priced below the default's Opus, so this is an escalation.
        let route = routing.resolve(
            asked("coding:debug", warm("bedrock-claude-haiku-4-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::NoRule);

        // With no label at all it still holds -- unknown defaults to hold, so
        // a gateway with no classifier does not drag a running conversation
        // to the default.
        let unlabelled = routing.resolve(
            decides(
                Classification::NotAttempted,
                warm("bedrock-claude-haiku-4-5", 100_000),
            ),
            &priced,
            &nothing(),
        );
        assert_eq!(unlabelled.model, "bedrock-claude-haiku-4-5");
        assert_eq!(unlabelled.reason, RouteReason::DefaultList);
    }

    /// A rule-read signal the classifier could not answer from the ask goes
    /// where any unmatched label goes, and the row says which of the two it
    /// was: these turns are the ones a re-run exists for.
    #[test]
    fn a_turn_short_of_data_takes_the_default_and_says_so() {
        use crate::signal::NOT_ENOUGH_DATA;
        let routing = routing(LISTS);
        let route = routing.resolve(asked(NOT_ENOUGH_DATA, Incumbent::None), &priced, &nothing());
        assert_eq!(route.list, List::Default, "the default is the safe list");
        assert_eq!(route.reason, RouteReason::NotEnoughData);
        assert_eq!(route.reason.as_str(), "not_enough_data");

        // No rule in LISTS reads `complexity`, so not knowing it decides
        // nothing: the turn is an ordinary unmatched label, or a matched one.
        let unread = routing.resolve(
            asked_at("coding:debug", NOT_ENOUGH_DATA, Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(unread.reason, RouteReason::NoRule);
        let matched = routing.resolve(
            asked_at("coding:plan", NOT_ENOUGH_DATA, Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(matched.reason, RouteReason::RuleMatched);

        let labels = |task: &str, complexity: &str| {
            Labels::from([
                ("task_type".to_string(), task.to_string()),
                ("complexity".to_string(), complexity.to_string()),
            ])
        };
        assert!(routing.lacks_data(&labels(NOT_ENOUGH_DATA, "routine")));
        assert!(!routing.lacks_data(&labels("coding:debug", NOT_ENOUGH_DATA)));
        assert!(!routing.lacks_data(&labels("coding:debug", "routine")));
    }

    /// A rule may name it, like any value the classifier can answer -- and an
    /// unstated signal covers it too, so a rule on it overlaps every rule that
    /// leaves that signal open.
    #[test]
    fn a_rule_may_name_not_enough_data() {
        let named = routing(
            r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-sonnet-5: 15, bedrock-claude-opus-5: 75}
rules:
  - match: {complexity: [trivial]}
    models: [bedrock-claude-haiku-4-5]
  - match: {complexity: [not-enough-data]}
    models: [bedrock-claude-sonnet-5]
"#,
        );
        let route = named.resolve(
            asked_at("coding:review", "not-enough-data", Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.reason, RouteReason::RuleMatched);
        assert!(
            named.lacks_data(&Labels::from([(
                "complexity".to_string(),
                "not-enough-data".to_string()
            )])),
            "a rule naming it says where the turn runs meanwhile, not what it is"
        );

        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [bedrock-claude-opus-5]
rank_prices: {bedrock-claude-haiku-4-5: 5, bedrock-claude-opus-5: 75}
rules:
  - match: {task_type: [coding:review]}
    models: [bedrock-claude-haiku-4-5]
  - match: {complexity: [not-enough-data]}
    models: [bedrock-claude-opus-5]
"#,
        );
        assert!(
            matches!(error, RoutingError::AmbiguousRules { .. }),
            "a review short of data is covered by both: {error:?}"
        );
    }

    /// The other half: where the default is not the dearest model, a label
    /// with no rule is a **downgrade** for a lineage above the default, and it
    /// takes one only where the arithmetic does. Same pair of models, same
    /// prefix, and only the horizon changes, as for a matched rule.
    #[test]
    fn a_label_with_no_rule_downgrades_to_the_default_only_where_the_ev_says_so() {
        let middle = LISTS.replace(
            "default: [bedrock-claude-opus-5]",
            "default: [bedrock-claude-sonnet-5]",
        );
        // `coding:debug` is in no rule, and the lineage is on Opus, priced
        // above the default's Sonnet.
        let on_opus = || asked("coding:debug", warm("bedrock-claude-opus-5", 100_000));

        let short = routing(&format!("{middle}\nhorizon_calls: 1"));
        let held = short.resolve(on_opus(), &priced, &nothing());
        assert_eq!(
            held.model, "bedrock-claude-opus-5",
            "one call does not pay back a 100k rebuild"
        );
        assert_eq!(held.reason, RouteReason::Inherited);
        assert_eq!(
            held.predicted.as_deref(),
            Some("bedrock-claude-sonnet-5"),
            "the counterfactual still says where the rules came out"
        );

        let long = routing(&format!("{middle}\nhorizon_calls: 20"));
        let moved = long.resolve(on_opus(), &priced, &nothing());
        assert_eq!(moved.model, "bedrock-claude-sonnet-5", "twenty calls do");
        assert_eq!(moved.reason, RouteReason::NoRule);
    }

    /// `writing:*` is every writing label there is and every one there will be.
    /// The alternative is a list that has to be edited whenever the
    /// classifier's enum grows, where the failure of not editing it is silent:
    /// an unlisted label matches no rule and lands on the default.
    #[test]
    fn a_glob_covers_a_whole_family_of_labels() {
        let routing = routing(
            r#"
model_id: tuneloop-auto
default: [dear]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: ["writing:*"]}
    models: [cheap]
"#,
        );
        for task in ["writing:doc", "writing:email", "writing:summary"] {
            let route = routing.resolve(asked(task, Incumbent::None), &unpriced, &nothing());
            assert_eq!(route.list, List::Rule(0), "{task:?}");
        }
        // …and it stops at the prefix. `coding:*` labels and `other` are not
        // writing, and a glob that leaked past its family would be worse than
        // no glob at all.
        for task in ["coding:plan", "other"] {
            let route = routing.resolve(asked(task, Incumbent::None), &unpriced, &nothing());
            assert_eq!(
                route.list,
                List::Default,
                "{task:?} was caught by writing:*"
            );
        }
    }

    /// A glob is validated by the same question an exact name is: does it cover
    /// anything the classifier can actually emit? A `writeing:*` routes nothing
    /// and looks configured, which is the failure the whole check exists for.
    #[test]
    fn a_glob_that_covers_nothing_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [m]
rank_prices: {m: 1}
rules:
  - match: {task_type: ["writeing:*"]}
    models: [m]
"#,
        );
        assert!(
            matches!(error, RoutingError::UnknownSignalValue { ref name, .. } if name == "writeing:*"),
            "{error:?}"
        );
    }

    /// A bare `*` matches everything, so it is the empty `match:` wearing a
    /// character -- it would shadow every rule below it and become a second
    /// default.
    #[test]
    fn a_bare_star_is_refused_like_an_empty_match() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [dear]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: ["*"]}
    models: [cheap]
"#,
        );
        assert!(
            matches!(error, RoutingError::EmptyMatch { index: 0 }),
            "{error:?}"
        );
    }

    /// …and the other half of that distinction, which is the whole of what §8
    /// says `default_tier` (the reason) now means: a decision taken with **no label to match
    /// on at all**. A gateway with no `classifier:` section is the live case.
    #[test]
    fn a_decision_with_no_label_at_all_says_default_tier() {
        let route = routing(LISTS).resolve(
            decides(Classification::NotAttempted, Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.reason, RouteReason::DefaultList);
    }

    /// §7's largest single thing R5 has to get right: 34% of captured requests
    /// are own-lineage harness calls, they get no `task_type` by design, and
    /// without a rule of their own they would land on the default — Opus —
    /// for the one class `turn.rs` says belongs on the cheapest model always.
    #[test]
    fn an_own_lineage_harness_call_is_routed_by_the_kind_the_harness_named() {
        let routing = routing(LISTS);
        for prompt in [
            HarnessPrompt::SecurityMonitor,
            HarnessPrompt::ConversationTitle,
        ] {
            let route = routing.resolve(Basis::Harness(prompt), &priced, &nothing());
            assert_eq!(route.list, List::Rule(0), "{prompt:?}");
            assert_eq!(route.model, "bedrock-claude-haiku-4-5", "{prompt:?}");
            assert_eq!(route.reason, RouteReason::RuleMatched, "{prompt:?}");
        }
    }

    /// §7 leaves `harness_thread` without a rule **on purpose**, and this pins
    /// that it is a decision rather than an omission: a compaction turn writes
    /// the summary the rest of the session runs on, so guessing cheap there is
    /// exactly where it is expensive. The default is the *safe* list.
    #[test]
    fn a_harness_thread_falls_through_to_the_safe_default() {
        let route = routing(LISTS).resolve(
            Basis::Harness(HarnessPrompt::HarnessThread),
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(
            route.reason,
            RouteReason::NoRule,
            "the harness named a kind, so this is `no_rule` rather than `default_tier`"
        );
    }

    /// The two dimensions are disjoint in practice, which is the entire reason
    /// first-match-in-file-order is enough. This is that claim as a test: a
    /// rule reading on one dimension must not fire for a turn carrying the
    /// other, or the file order would start arbitrating real collisions.
    #[test]
    fn the_two_match_dimensions_do_not_read_each_others_turns() {
        let routing = routing(LISTS);

        // LISTS' first rule is a `harness_prompt` rule naming Haiku. A
        // classified developer ask has no harness kind, so it must fall past it
        // -- if an absent dimension counted as a match, every ask would take it.
        let ask = routing.resolve(asked("coding:plan", Incumbent::None), &priced, &nothing());
        assert_eq!(
            ask.list,
            List::Rule(3),
            "a harness rule fired for a developer ask; file order is now arbitrating"
        );

        // And the reverse: `security_monitor` must not be caught by a
        // `task_type` rule merely because it carries no task type.
        let monitor = routing.resolve(
            Basis::Harness(HarnessPrompt::SecurityMonitor),
            &priced,
            &nothing(),
        );
        assert_eq!(monitor.list, List::Rule(0));
    }

    /// R5 defined "most specific match wins" as first match in file order, and
    /// this test used to pin that: one rule written twice, to two lists, and
    /// the first won. Narrowest-wins replaced the definition and this is what
    /// it says about the same file -- neither rule is narrower, so there is no
    /// answer, and the config is refused rather than decided by typing order.
    #[test]
    fn the_same_rule_written_twice_to_two_lists_is_a_config_error() {
        let error = check_error(
            r#"
model_id: tuneloop-auto
default: [dear]
rank_prices: {cheap: 1, dear: 10}
rules:
  - match: {task_type: [coding:plan]}
    models: [cheap]
  - match: {task_type: [coding:plan]}
    models: [dear]
"#,
        );
        assert!(
            matches!(
                error,
                RoutingError::AmbiguousRules {
                    first: 0,
                    second: 1,
                    ..
                }
            ),
            "{error:?}"
        );
    }

    // --- escalate, hold, and the arithmetic --------------------------------

    /// **Escalation is never cost-gated.** §2 calls that the product's quality
    /// claim, and it is the one branch that does not care what the cache is
    /// worth: a warm 200k-token prefix on Haiku does not keep a `coding:plan`
    /// turn off Opus.
    #[test]
    fn an_escalation_is_never_cost_gated() {
        let routing = routing(LISTS);
        let route = routing.resolve(
            asked("coding:plan", warm("bedrock-claude-haiku-4-5", 200_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(3));
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// The rule names the model the lineage is already on, so there is nothing
    /// to do — and doing nothing has to be recorded as serving the lineage's
    /// decision rather than as a fresh one.
    #[test]
    fn a_target_that_is_the_running_model_holds() {
        let routing = routing(LISTS);
        let route = routing.resolve(
            asked("coding:implement", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-sonnet-5");
        assert_eq!(route.reason, RouteReason::Inherited);
        assert_eq!(
            route.target_prefix_tokens, None,
            "nothing to price a model against itself for"
        );

        // ...and staying put is not a `warmth_unavailable` hold because Redis
        // did not answer: there was no move for the probe to price.
        let blind = routing.resolve(
            asked(
                "coding:implement",
                running("bedrock-claude-sonnet-5", Probe::Unavailable),
            ),
            &priced,
            &nothing(),
        );
        assert_eq!(blind.reason, RouteReason::Inherited);
    }

    /// §2 checks warmth *before* rank, and this is why: with nothing live to
    /// rebuild, a move is free and the arithmetic has nothing to weigh. Both
    /// non-warm readings take it, and `Unmarked` is not the same as `Cold` —
    /// it is a request that can neither read nor write the cache at all.
    #[test]
    fn a_cold_or_unmarked_incumbent_makes_the_move_free() {
        let routing = routing(LISTS);
        for warmth in [Probe::Known(Warmth::Cold), Probe::Known(Warmth::Unmarked)] {
            let route = routing.resolve(
                asked("coding:explore", running("bedrock-claude-opus-5", warmth)),
                // Deliberately unpriced: if this branch consulted the
                // arithmetic it would have to hold, and the assertion below
                // would fail.
                &unpriced,
                &nothing(),
            );
            assert_eq!(route.list, List::Rule(1), "{warmth:?}");
            assert_eq!(route.reason, RouteReason::RuleMatched, "{warmth:?}");
        }
    }

    /// The downgrade branch, both ways, on one pair of models and one prefix —
    /// **only the horizon changes**.
    ///
    /// That is §2's sharpest claim made testable: *"the horizon is API calls,
    /// not user turns, and getting that wrong once inverted docs/internal/v0-plan.md's
    /// entire conclusion."* Over one call the 100k-token rebuild is not worth
    /// it; over twenty it plainly is, and nothing else about the turn is
    /// different.
    #[test]
    fn the_horizon_decides_whether_a_downgrade_is_worth_it() {
        let short = routing(&format!("{LISTS}\nhorizon_calls: 1"));
        let held = short.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(
            held.model, "bedrock-claude-sonnet-5",
            "one call does not pay back a 100k rebuild"
        );
        assert_eq!(held.reason, RouteReason::Inherited);

        let long = routing(&format!("{LISTS}\nhorizon_calls: 20"));
        let moved = long.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(moved.model, "bedrock-claude-haiku-4-5", "twenty calls do");
        assert_eq!(moved.reason, RouteReason::RuleMatched);
    }

    /// The threshold is the knob §2 names, and it has to actually damp.
    #[test]
    fn a_threshold_above_the_saving_holds() {
        let base = format!("{LISTS}\nhorizon_calls: 20");
        let ev = routing(&base).expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 100_000, 0);
        assert!(ev.saving_usd() > 0.0, "{ev:?}");

        let damped = routing(&format!(
            "{base}\nswitch_threshold_usd: {}",
            ev.saving_usd() + 1.0
        ));
        let route = damped.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-sonnet-5");
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// §8: an unavailable probe is treated as **warm**, never cold — failing to
    /// the expensive direction on a Redis blip is the mistake this design spent
    /// three measurements finding. It gets its own reason because `inherited`
    /// would make an outage look like ordinary hysteresis.
    #[test]
    fn a_probe_that_did_not_answer_holds_and_says_so() {
        let route = routing(LISTS).resolve(
            asked(
                "coding:explore",
                running("bedrock-claude-opus-5", Probe::Unavailable),
            ),
            &priced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::WarmthUnavailable);
    }

    /// …and it still does not gate an escalation. §2's two rules meet here and
    /// the quality claim wins: a developer asking for a plan gets Opus whether
    /// or not Redis is answering.
    #[test]
    fn a_probe_that_did_not_answer_still_lets_an_escalation_through() {
        let route = routing(LISTS).resolve(
            asked(
                "coding:plan",
                running("bedrock-claude-haiku-4-5", Probe::Unavailable),
            ),
            &priced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(3));
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// A downgrade nothing can price cannot be justified, so it holds. Note
    /// which way this fails safe: the escalation test above passes under the
    /// same lookup.
    #[test]
    fn a_downgrade_that_cannot_be_priced_holds() {
        let route = routing(LISTS).resolve(
            asked("coding:explore", warm("bedrock-claude-opus-5", 100_000)),
            &unpriced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// With nothing to hold against there is no comparison to make, and §2
    /// applies the target — no probe, no arithmetic. Both ways of having no
    /// incumbent land here, and `pin_hit` beside the row is what tells a real
    /// miss from a Redis blip.
    #[test]
    fn a_decision_with_no_incumbent_just_applies_the_rule() {
        let route = routing(LISTS).resolve(
            asked("coding:explore", Incumbent::None),
            &unpriced,
            &nothing(),
        );
        assert_eq!(route.list, List::Rule(1));
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// §3's orphan rule, one level up from `inherit`. A pinned model no list
    /// names has no rank, and rank is what every comparison is
    /// made of — reachable without a config edit, because a pin written from
    /// *named* traffic holds whatever model that client asked for.
    #[test]
    fn an_incumbent_no_list_names_has_no_rank_to_compare() {
        let route = routing(LISTS).resolve(
            asked("coding:explore", warm("gpt-5.6-sol", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(
            route.list,
            List::Rule(1),
            "nothing to hold against, so the rule applies"
        );
        assert_eq!(route.reason, RouteReason::RuleMatched);
    }

    /// `predicted_model`, which is the only trace a hold leaves.
    ///
    /// **This test exists because a mutation got past the rest of the suite.**
    /// Dropping the target from a hold -- `predicted: None` where the rules had
    /// named something -- broke no unit test at all and was caught only by
    /// `scripts/routing-check.py`. A column whose whole purpose is to be read
    /// after the fact is exactly the kind that rots unwatched, so the three
    /// states it has are pinned here rather than end-to-end.
    #[test]
    fn the_prediction_is_recorded_whether_or_not_it_was_applied() {
        let short = routing(&format!("{LISTS}\nhorizon_calls: 1"));
        let routing = routing(LISTS);

        // Applied: the rules chose and the choice stuck, so the two agree.
        let moved = routing.resolve(asked("coding:plan", Incumbent::None), &priced, &nothing());
        assert_eq!(moved.predicted.as_deref(), Some("bedrock-claude-opus-5"));
        assert_eq!(moved.predicted.as_deref(), Some(moved.model.as_str()));

        // Held on the model already running: served the incumbent, and the row still says what
        // the rules had named. Here they happen to agree; the case below is the
        // one that matters.
        let equal = routing.resolve(
            asked("coding:implement", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(equal.reason, RouteReason::Inherited);
        assert_eq!(equal.predicted.as_deref(), Some("bedrock-claude-sonnet-5"));

        // Held by the arithmetic: served Sonnet, would have moved to Haiku, and
        // `route_reason` says `inherited` exactly as a continuation would. This
        // field is the only thing that tells them apart.
        let held = short.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &priced,
            &nothing(),
        );
        assert_eq!(held.model, "bedrock-claude-sonnet-5");
        assert_eq!(held.reason, RouteReason::Inherited);
        assert_eq!(
            held.predicted.as_deref(),
            Some("bedrock-claude-haiku-4-5"),
            "a hold that does not record its target is a hold nobody can price later"
        );

        // …and a request that took no decision of its own predicts nothing, so
        // "was the router consulted" stays answerable from this column alone.
        for basis in [
            found("bedrock-claude-haiku-4-5"),
            Basis::Inherited(PinLookup::Missing),
            Basis::Indeterminate(PinLookup::Missing),
            decides(
                Classification::TimedOut,
                warm("bedrock-claude-haiku-4-5", 100),
            ),
        ] {
            assert_eq!(
                routing
                    .resolve(basis.clone(), &priced, &nothing())
                    .predicted,
                None,
                "{basis:?} consulted no rule and must predict nothing"
            );
        }
    }

    // --- §8's target rows --------------------------------------------------

    /// A listed model the registry cannot serve holds on the incumbent rather
    /// than 404ing a conversation already in flight. `check_servable` makes
    /// this near-unreachable at startup; a config edit under a running process
    /// is what leaves it.
    #[test]
    fn a_target_that_will_not_resolve_holds_on_the_incumbent() {
        let nothing_resolves = |_: &str| None;
        let route = routing(LISTS).resolve(
            asked("coding:plan", warm("bedrock-claude-haiku-4-5", 50_000)),
            &nothing_resolves,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::TargetUnresolvable);
    }

    /// It resolves and its provider is missing the credential it asked for.
    /// Same hold, different reason, because the two call for different fixes.
    #[test]
    fn a_target_missing_its_credential_holds_on_the_incumbent() {
        let no_credential = |_: &str| {
            Some(ModelFacts {
                price: Some(price(1.0, 5.0)),
                unavailable: true,
                down: false,
                write_ttl: CacheTtl::FiveMinutes,
                callers_subscription: false,
            })
        };
        let route = routing(LISTS).resolve(
            asked("coding:plan", warm("bedrock-claude-haiku-4-5", 50_000)),
            &no_credential,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.reason, RouteReason::TargetUnavailable);
    }

    /// …and with nothing to hold on, the default. Its models are among the
    /// ones `check_servable` proved before the process listened.
    #[test]
    fn an_unservable_target_with_no_incumbent_takes_the_default() {
        let nothing_resolves = |_: &str| None;
        let route = routing(LISTS).resolve(
            asked("coding:explore", Incumbent::None),
            &nothing_resolves,
            &nothing(),
        );
        assert_eq!(route.list, List::Default);
        assert_eq!(route.reason, RouteReason::TargetUnresolvable);
    }

    // --- the branch table --------------------------------------------------

    /// The one reason here that is not a fallback: a lineage with a decision in
    /// hand serves on it, and its list is what the rules name for the labels
    /// the pin stored -- run again, not stored.
    #[test]
    fn an_inheriting_request_serves_on_the_decision_already_taken() {
        let route = routing(LISTS).resolve(
            pinned("bedrock-claude-haiku-4-5", "coding:explore"),
            &unpriced,
            &nothing(),
        );
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(route.list, List::Rule(1), "the explore rule's list");
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// The two ways there is nothing to inherit, which land on the same model
    /// and must never be counted together: one is the system working and the
    /// other is Redis unreachable.
    #[test]
    fn a_missing_and_an_unavailable_pin_are_told_apart() {
        let routing = routing(LISTS);

        let missed = routing.resolve(Basis::Inherited(PinLookup::Missing), &unpriced, &nothing());
        assert_eq!(missed.list, List::Default);
        assert_eq!(missed.reason, RouteReason::PinMissed);

        let blind = routing.resolve(
            Basis::Inherited(PinLookup::Unavailable),
            &unpriced,
            &nothing(),
        );
        assert_eq!(blind.list, List::Default);
        assert_eq!(blind.reason, RouteReason::PinUnavailable);
    }

    /// §8: an unreadable body inherits rather than guessing, because a switch
    /// mid-tool-loop is worse than a guess -- but it is recorded as the thing
    /// that happened. Without this the whole `openai_chat_completions` wire,
    /// where turn detection can never say anything, would be indistinguishable
    /// from traffic the router understood.
    #[test]
    fn a_request_we_could_not_read_inherits_and_says_so() {
        let routing = routing(LISTS);

        let held = routing.resolve(
            Basis::Indeterminate(PinLookup::Found {
                model: "bedrock-claude-haiku-4-5".to_string(),
                signals: Labels::new(),
            }),
            &unpriced,
            &nothing(),
        );
        assert_eq!(held.model, "bedrock-claude-haiku-4-5");
        assert_eq!(held.reason, RouteReason::Indeterminate);

        let nothing = routing.resolve(
            Basis::Indeterminate(PinLookup::Missing),
            &unpriced,
            &nothing(),
        );
        assert_eq!(nothing.list, List::Default);
        assert_eq!(nothing.reason, RouteReason::Indeterminate);
    }

    /// §8's two fall-throughs. A turn entitled to a decision that could not get
    /// one **holds** rather than deciding blind, because unknown must default
    /// to hold — the same rule that makes an unavailable probe read warm. The
    /// alternative is not merely wrong on one request: a classifier that is
    /// down sends every fresh ask to the default tier at once.
    #[test]
    fn a_classifier_that_does_not_answer_holds_rather_than_deciding_blind() {
        let routing = routing(LISTS);

        for (classification, expected) in [
            (Classification::TimedOut, RouteReason::ClassifierTimeout),
            (Classification::Failed, RouteReason::ClassifierError),
        ] {
            let route = routing.resolve(
                decides(
                    classification.clone(),
                    warm("bedrock-claude-haiku-4-5", 100_000),
                ),
                &priced,
                &nothing(),
            );
            assert_eq!(
                route.model, "bedrock-claude-haiku-4-5",
                "{classification:?} must hold what the lineage was running on"
            );
            assert_eq!(
                route.list,
                List::Default,
                "no label names a rule, so a hold falls back within the default"
            );
            assert_eq!(route.reason, expected);
        }
    }

    /// …and only where there was something to hold. With no pin the
    /// fall-through lands on the default, and the reason stays the
    /// classifier's rather than becoming `pin_missed`: that the classifier
    /// failed has no other column, and that there was no decision in hand is
    /// exactly `pin_hit`.
    #[test]
    fn a_classifier_fall_through_with_no_pin_takes_the_default_and_still_says_why() {
        let routing = routing(LISTS);

        let timed_out = routing.resolve(
            decides(Classification::TimedOut, Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(timed_out.list, List::Default);
        assert_eq!(timed_out.model, "bedrock-claude-opus-5");
        assert_eq!(timed_out.reason, RouteReason::ClassifierTimeout);

        let blind = routing.resolve(
            decides(Classification::Failed, Incumbent::None),
            &priced,
            &nothing(),
        );
        assert_eq!(blind.list, List::Default);
        assert_eq!(blind.reason, RouteReason::ClassifierError);
    }

    /// A pin naming a model no list names is a miss, not a rank we invent.
    #[test]
    fn a_pinned_model_no_list_names_is_a_miss() {
        let route = routing(LISTS).resolve(found("gpt-5.6-sol"), &unpriced, &nothing());
        assert_eq!(
            route.list,
            List::Default,
            "the default, not an invented rank"
        );
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::PinMissed);
    }

    /// Every fallback lands on the configured default and not on the cheapest
    /// model. The default is Opus and Haiku's rules come first on purpose here:
    /// a router that reached for "the cheapest" would pass a laxer check and
    /// silently downgrade every conversation whose Redis lookup failed.
    #[test]
    fn every_fallback_lands_on_the_configured_default_not_the_cheapest() {
        let routing = routing(LISTS);
        for basis in [
            decides(Classification::NotAttempted, Incumbent::None),
            decides(Classification::TimedOut, Incumbent::None),
            decides(Classification::Failed, Incumbent::None),
            asked("coding:debug", Incumbent::None),
            Basis::Harness(HarnessPrompt::HarnessThread),
            Basis::Inherited(PinLookup::Missing),
            Basis::Inherited(PinLookup::Unavailable),
            Basis::Indeterminate(PinLookup::Missing),
            Basis::Indeterminate(PinLookup::Unavailable),
            found("gpt-5.6-sol"),
        ] {
            let route = routing.resolve(basis.clone(), &unpriced, &nothing());
            assert_eq!(
                route.list,
                List::Default,
                "{basis:?} did not land on the default"
            );
            assert_eq!(route.model, "bedrock-claude-opus-5", "{basis:?}");
        }
    }

    /// Each row of §8 has a name of its own and they are all different. A
    /// reason reused across two conditions is a column that cannot answer the
    /// question it exists for.
    #[test]
    fn the_recorded_reasons_are_distinct() {
        let names: Vec<&str> = RouteReason::ALL.iter().map(|r| r.as_str()).collect();
        let unique: std::collections::HashSet<_> = names.iter().collect();
        assert_eq!(unique.len(), names.len(), "{names:?}");
    }

    // --- the arithmetic itself ---------------------------------------------

    /// §2's formula, checked against arithmetic done by hand rather than
    /// against itself. Sonnet → Haiku, a 100k warm prefix, three calls of 350
    /// output tokens each -- and each call appending 350 tokens to the prompt,
    /// the output coming back as the next call's input.
    #[test]
    fn the_expected_value_is_the_formula_in_the_design() {
        let routing = routing(LISTS);
        let ev = routing.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 100_000, 0);

        // The prompt grows 350 a call, so the three calls read 100k, 100.35k
        // and 100.7k: 1,050 more than three flat reads.
        //
        // stay: those reads at Sonnet's 0.30/M, the 3 x 350 appended tokens
        // written at its 3.75/M, and 1,050 output at 15/M
        let stay = 301_050.0 * 0.30 / 1e6 + 1_050.0 * 3.75 / 1e6 + 1_050.0 * 15.0 / 1e6;
        // switch: build 100k once at Haiku's 1.25/M, read the grown prefix on
        // the two calls after it at 0.10/M, write the appended tokens at its
        // 1.25/M, then 1,050 output at 5/M
        let switch = 100_000.0 * 1.25 / 1e6
            + 201_050.0 * 0.10 / 1e6
            + 1_050.0 * 1.25 / 1e6
            + 1_050.0 * 5.0 / 1e6;

        assert!((ev.stay_usd - stay).abs() < 1e-12, "{ev:?} vs {stay}");
        assert!((ev.switch_usd - switch).abs() < 1e-12, "{ev:?} vs {switch}");
        assert!((ev.saving_usd() - (stay - switch)).abs() < 1e-12);
    }

    /// A host that bills no cache writes still bills the prefix. Fireworks
    /// publishes no cache-creation rate and its catalog row says `0.0`, which is
    /// right for `cost_of`: its usage carries no creation counter, the uncached
    /// prefix arrives as plain input and is billed at the input rate. A rebuild
    /// is priced *before* any usage exists, so reading that `0.0` literally
    /// priced re-sending a 100k prefix at nothing -- and made every downgrade to
    /// such a host look free, in the expensive direction.
    #[test]
    fn a_host_with_no_cache_write_rate_rebuilds_at_its_input_rate() {
        let routing = routing(LISTS);
        let no_write_rate = ModelPrice {
            cache_write_5m: 0.0,
            cache_write_1h: 0.0,
            ..price(1.0, 5.0)
        };
        let ev = routing.expected_value(
            rates(3.0, 15.0),
            no_write_rate.rates(CacheTtl::FiveMinutes),
            100_000,
            0,
        );

        // build 100k once at the 1.00/M input rate, not at 0.00; read the grown
        // prefix twice at 0.10/M; the 1,050 appended tokens are uncached input
        // too, at 1.00/M; then 1,050 output at 5/M
        let switch = 100_000.0 * 1.0 / 1e6
            + 201_050.0 * 0.10 / 1e6
            + 1_050.0 * 1.0 / 1e6
            + 1_050.0 * 5.0 / 1e6;
        assert!((ev.switch_usd - switch).abs() < 1e-12, "{ev:?} vs {switch}");
    }

    /// The prefix is the thing that makes a switch expensive, so a bigger one
    /// has to push the arithmetic toward staying. This is the monotonicity the
    /// whole hysteresis argument rests on.
    #[test]
    fn a_bigger_prefix_favours_staying() {
        let routing = routing(&format!("{LISTS}\nhorizon_calls: 2"));
        let small = routing.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 1_000, 0);
        let large = routing.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 10_000_000, 0);
        assert!(
            small.saving_usd() > 0.0,
            "a small prefix is cheap to rebuild"
        );
        assert!(large.saving_usd() < 0.0, "a huge one is not: {large:?}");
    }

    /// A horizon of zero would make every switch free, which is the inversion
    /// §2 warns about when the horizon is counted in user turns instead of API
    /// calls. Clamped, so a misconfigured zero cannot silently unlock the
    /// cheapest tier for everything.
    #[test]
    fn a_horizon_of_zero_is_clamped_rather_than_multiplying_everything_out() {
        let zero = routing(&format!("{LISTS}\nhorizon_calls: 0"));
        let ev = zero.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 100_000, 0);
        assert_eq!(
            ev,
            routing(&format!("{LISTS}\nhorizon_calls: 1")).expected_value(
                rates(3.0, 15.0),
                rates(1.0, 5.0),
                100_000,
                0
            )
        );
        assert!(
            ev.saving_usd() < 0.0,
            "one call cannot pay back a 100k rebuild"
        );
    }

    /// The TTL the request carries prices both the rebuild and the appended
    /// tokens, and on Anthropic's list the hour costs 1.6x the five minutes.
    ///
    /// One pair of models, one prefix, **only the TTL changes**. Sonnet → Haiku
    /// at 20k tokens: at five-minute rates the rebuild pays back inside the
    /// horizon and the turn moves; at hour rates -- what Claude Code asks for
    /// on a subscription -- it does not, and the lineage holds.
    #[test]
    fn a_request_asking_for_the_hour_is_priced_at_the_hour_rate() {
        struct Ttl(CacheTtl);
        impl Models for Ttl {
            fn look_up(&self, gateway_model: &str) -> Option<ModelFacts> {
                priced(gateway_model).map(|facts| ModelFacts {
                    write_ttl: self.0,
                    ..facts
                })
            }
        }
        let routing = routing(LISTS);
        let basis = || asked("coding:explore", warm("bedrock-claude-sonnet-5", 20_000));

        let five = routing.resolve(basis(), &Ttl(CacheTtl::FiveMinutes), &nothing());
        assert_eq!(
            five.model, "bedrock-claude-haiku-4-5",
            "cheap enough to rebuild"
        );
        assert_eq!(five.reason, RouteReason::RuleMatched);

        let hour = routing.resolve(basis(), &Ttl(CacheTtl::OneHour), &nothing());
        assert_eq!(hour.model, "bedrock-claude-sonnet-5", "not at 2x input");
        assert_eq!(hour.reason, RouteReason::Inherited);
    }

    // --- what the target already holds -------------------------------------

    /// §3's unexploited consequence: *"routing away leaves the old model's
    /// entry live, so a switch-back inside its TTL reads warm."* The rebuild we
    /// priced is one the target will not pay.
    ///
    /// One call, one pair of models, one prefix — **only the target's own
    /// warmth changes**. Cold, the 100k rebuild does not pay back over a single
    /// call and the lineage holds on Sonnet. Warm, there is nothing to rebuild
    /// and the same turn moves.
    #[test]
    fn a_target_that_already_holds_the_prefix_is_not_charged_to_rebuild_it() {
        let routing = routing(&format!("{LISTS}\nhorizon_calls: 1"));
        let basis = || asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000));

        let cold = routing.resolve(
            basis(),
            &holding("bedrock-claude-haiku-4-5", Probe::Known(Warmth::Cold)),
            &nothing(),
        );
        assert_eq!(
            cold.model, "bedrock-claude-sonnet-5",
            "one call does not pay back a 100k rebuild"
        );
        assert_eq!(cold.reason, RouteReason::Inherited);

        let warm_target = routing.resolve(
            basis(),
            &holding(
                "bedrock-claude-haiku-4-5",
                Probe::Known(Warmth::Warm { tokens: 100_000 }),
            ),
            &nothing(),
        );
        assert_eq!(
            warm_target.model, "bedrock-claude-haiku-4-5",
            "there is no rebuild to pay back"
        );
        assert_eq!(warm_target.reason, RouteReason::RuleMatched);
    }

    /// The clamp, which is load-bearing rather than defensive. `Warm { tokens }`
    /// counts the prefix *that key's digest covers*, and the two probes walk
    /// back to breakpoints chosen independently in two different scopes — so
    /// the target's entry can legitimately describe a longer prefix than the
    /// incumbent's. Unclamped, the build term goes negative and the formula
    /// manufactures a saving out of arithmetic, in the expensive direction.
    #[test]
    fn a_target_holding_more_than_the_incumbent_is_clamped_not_credited_twice() {
        let routing = routing(&format!("{LISTS}\nhorizon_calls: 3"));
        let all = routing.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 100_000, 100_000);
        let more = routing.expected_value(rates(3.0, 15.0), rates(1.0, 5.0), 100_000, 10_000_000);

        assert_eq!(more, all, "credit past the prefix is not credit");

        // The whole prefix held: read it (and what the calls append) three
        // times at Haiku's 0.10/M, write no rebuild at all -- only the 1,050
        // appended tokens, at 1.25/M -- plus 1,050 output at 5/M. Nothing
        // negative anywhere.
        let switch = 301_050.0 * 0.10 / 1e6 + 1_050.0 * 1.25 / 1e6 + 1_050.0 * 5.0 / 1e6;
        assert!(
            (all.switch_usd - switch).abs() < 1e-12,
            "{all:?} vs {switch}"
        );
    }

    /// The polarity trap. An unknown on the *incumbent* reads warm; an unknown
    /// on the *target* must read cold, because warm is the branch that makes
    /// moving look cheap. Both land on hold, and that is the point — a Redis
    /// blip must never be the reason a rebuild got priced at zero.
    #[test]
    fn an_unavailable_probe_on_the_target_prices_as_cold() {
        let routing = routing(&format!("{LISTS}\nhorizon_calls: 1"));
        let route = routing.resolve(
            asked("coding:explore", warm("bedrock-claude-sonnet-5", 100_000)),
            &holding("bedrock-claude-haiku-4-5", Probe::Unavailable),
            &nothing(),
        );
        assert_eq!(
            route.model, "bedrock-claude-sonnet-5",
            "an unanswered target probe is not a free rebuild"
        );
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    // --- the registry ------------------------------------------------------

    /// The id a client sends is a *routing instruction*. A provider that also
    /// claims the name would win the resolution and serve it, which is the
    /// synthetic-model failure arriving by another door.
    #[test]
    fn the_routed_id_may_not_also_be_a_provider_model() {
        let registry = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [tuneloop-auto, claude-opus-5]
"#,
        );
        let error = routing(
            r#"
model_id: tuneloop-auto
default: [claude-opus-5]
rank_prices: {claude-opus-5: 75}
"#,
        )
        .check_servable(&registry)
        .expect_err("a provider claiming the name would serve it instead of routing it");
        assert!(matches!(error, RoutingError::ModelIdIsAProviderModel(_)));
    }

    /// "Failing at startup rather than on the first request" is the whole
    /// point: a typo in a listed model is otherwise a 404 to a developer whose
    /// session is already running.
    #[test]
    fn a_listed_model_no_provider_serves_fails_at_startup() {
        let registry = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
"#,
        );
        let error = routing(
            r#"
model_id: tuneloop-auto
default: [claude-opus-6]
rank_prices: {claude-opus-6: 1}
"#,
        )
        .check_servable(&registry)
        .expect_err("nothing serves claude-opus-6");
        assert!(
            matches!(error, RoutingError::UnservableListModel { ref model, .. }
                if model == "claude-opus-6"),
            "{error:?}"
        );
    }

    /// Reachability is a property of the *pair*, so a listed model one wire can
    /// reach and the other cannot is a config that works until someone points
    /// the other harness at it.
    #[test]
    fn a_listed_model_one_wire_cannot_reach_fails_at_startup() {
        let legacy = registry(
            r#"
providers:
  - id: legacy
    wire: openai_chat_completions
    base_url: https://legacy.test
    models: [some-model]
"#,
        );
        routing(
            r#"
model_id: tuneloop-auto
default: [some-model]
rank_prices: {some-model: 1}
"#,
        )
        .check_servable(&legacy)
        .expect("both wires convert into chat-completions, so this one is reachable");

        let anthropic = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
"#,
        );
        routing(
            r#"
model_id: tuneloop-auto
default: [claude-opus-5]
rank_prices: {claude-opus-5: 75}
"#,
        )
        .check_servable(&anthropic)
        .expect("an Anthropic model is reachable from both wires the gateway resolves with");
    }

    fn registry(yaml: &str) -> Registry {
        let providers = crate::config::Config::from_yaml(yaml, "test")
            .expect("parses")
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        Registry::build(providers).expect("builds")
    }
}
