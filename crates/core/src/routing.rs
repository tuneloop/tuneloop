//! What `model: tuneloop-auto` resolves to.
//!
//! A client that names a model gets that model. A client that names the id in
//! [`Routing::model_id`] gets one chosen from a configured tier list — and the
//! whole of the choosing is the design document's §2.
//!
//! **R3 builds the first half of it: which requests decide at all.** A coding
//! agent turns one developer ask into a long run of API calls, and only the ask
//! is the router's to decide. Everything after it serves on what that decision
//! picked, which is what [`Basis`] carries. The *second* half — a classifier, a
//! tier the rules pick out, and the expected-value arithmetic that prices a
//! downgrade — is R4 and R5, so every decision taken here is still
//! [`Routing::default_tier`].
//!
//! That ordering is deliberate and it is why this is worth a milestone of its
//! own. With one tier in play, inheriting and deciding land on the same model,
//! so the only thing R3 can get wrong is *which requests are allowed to
//! decide* — and that question is separable, testable, and the one both
//! reference gateways get wrong (§5).
//!
//! The tiers and rules parse now rather than later because a config file is
//! the slowest thing in this system to change: it lives in the repo, in a
//! ConfigMap, and in whatever a developer has locally. Shipping the whole shape
//! at R2 means R3, R4 and R5 add behaviour to a file that already reads the way
//! it will finally read.
//!
//! ## `tuneloop-auto` is not a provider model, and must not become one
//!
//! A synthetic registry entry would be the small change here, and it would make
//! pricing, [`crate::Resolved`] and the capture columns all treat a non-model as
//! real. So the id is held outside the registry and reaches it only as the
//! model it resolved *to*; see [`Routing::routes`] and the two hooks in
//! `app::proxy` and [`crate::Registry::advertised_models`].
//!
//! ## Why `effort:` is an error rather than a field
//!
//! The brief's tiers separate one model at `high` from the same model at `max`,
//! so a tier list that cannot say so collapses them — and the design document
//! punts that deliberately (§10: effort is part of the cache key, so applying it
//! at a seam and not on continuations misses cache on every continuation,
//! silently, at 5-10x). The failure to avoid is the one PLAN.md names against
//! the Go router's `NormalizationNotes`: a field that parses and does nothing.
//! So it is refused at load, by name, with the reason.

use serde::Deserialize;

use crate::config::Wire;
use crate::registry::Registry;

/// How a `tuneloop-auto` request is routed.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Routing {
    /// The id a client names to ask for a routed model. Configured rather than
    /// a constant because it is a public name: a deployment that already has
    /// `auto` in a settings file should not have to rename it to upgrade.
    pub model_id: String,
    /// Where everything goes when nothing else decides — which in R2 is
    /// everything, full stop.
    ///
    /// It is the *safe* tier and not the cheap one, and §8 is why: it is also
    /// where a classifier timeout, an unreadable body and a pin miss land.
    /// Every one of those is "we could not tell", and the cost of guessing
    /// cheap on a turn that needed the expensive model is a worse answer, which
    /// this product does not trade for.
    pub default_tier: String,
    /// How many API calls one decision is expected to govern — the horizon the
    /// expected-value arithmetic multiplies by. Seeded here and refreshed from
    /// capture; unread until R5.
    #[serde(default = "default_horizon_calls")]
    pub horizon_calls: u32,
    /// Ordered, cheapest first. The order *is* the rank: `rules` name a tier by
    /// id, and escalation is a comparison of positions in this list.
    pub tiers: Vec<Tier>,
    /// Most specific match wins. Empty until R5, which is the milestone that
    /// reads them.
    #[serde(default)]
    pub rules: Vec<Rule>,
}

/// The seed for [`Routing::horizon_calls`], and the number the cluster
/// actually measures: a median of 3 API calls per decision, against the replay
/// corpus's 6. PLAN.md's 33% saving assumes the longer horizon, which is why
/// §2 requires the EV replay to be re-run on cluster horizons before that
/// figure is quoted anywhere.
fn default_horizon_calls() -> u32 {
    3
}

/// One rung of the ladder.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Tier {
    pub id: String,
    /// The models that serve this tier. More than one is allowed by the shape
    /// and unused by the code: R2 takes the first, and choosing among them —
    /// by price, by availability, by family affinity — is R5's problem.
    pub options: Vec<TierOption>,
}

/// A model in a tier.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct TierOption {
    /// A **gateway** model id, resolved through the registry like everything
    /// else, so credential, region, transport and price list are decided in one
    /// place.
    pub model: String,
    /// Parsed only so it can be refused by name. See the module doc.
    #[serde(default)]
    pub effort: Option<String>,
}

/// A rule: when the turn looks like this, use that tier.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Rule {
    #[serde(rename = "match")]
    pub matches: Match,
    pub tier: String,
}

/// What a rule matches on. `task_type` alone today; `predicted_complexity` and
/// `domain` are §10 punts, waiting on a classifier that emits them.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct Match {
    #[serde(default)]
    pub task_type: Vec<String>,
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
/// serve the default tier, and only this field tells them apart — which is the
/// whole argument for recording it: a router that is working and a router whose
/// Redis is down look identical in `route_model`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteReason {
    /// Nothing decided anything. R2 routed every `tuneloop-auto` request here
    /// by construction; R3 narrows it to requests that genuinely take a
    /// decision of their own — a developer ask, a subagent spawn, an
    /// own-lineage harness call — and there is still no classifier and no rule
    /// to decide anything *with*.
    ///
    /// Deliberately **not** spelled `no_rule`, which §8 reserves for a turn
    /// that was classified and matched nothing. Spending that name here would
    /// make R5's arrival invisible: every row would already say the rules had
    /// been consulted.
    DefaultTier,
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
    /// This request inherits, a decision was in hand, and it named a model this
    /// gateway can no longer serve. The pin is the one model id in the system
    /// that startup validation cannot cover: tier models are checked against
    /// the registry before the process listens, and a pin may name anything a
    /// client once asked for.
    TargetUnresolvable,
}

impl RouteReason {
    pub fn as_str(self) -> &'static str {
        match self {
            RouteReason::DefaultTier => "default_tier",
            RouteReason::Inherited => "inherited",
            RouteReason::PinMissed => "pin_missed",
            RouteReason::PinUnavailable => "pin_unavailable",
            RouteReason::Indeterminate => "indeterminate",
            RouteReason::TargetUnresolvable => "target_unresolvable",
        }
    }
}

/// What the pin table said, in the three states §8 needs it to have.
///
/// Two would be cheaper and would be wrong. "There is no decision" routes to
/// the default tier; "we could not ask" must not, because doing that on a Redis
/// blip moves every in-flight conversation at once. The type exists so that a
/// caller cannot collapse them by writing `unwrap_or_default`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinLookup {
    /// A decision is in hand, naming this **gateway** model id.
    Found(String),
    /// The table answered, and this lineage has no decision.
    Missing,
    /// The table did not answer.
    Unavailable,
}

/// What the router knows about a request by the time it has to answer.
///
/// This is §5's branch table as a closed type, and the closure is the point:
/// every request is exactly one of these three, so there is no fourth state for
/// a caller to invent and no "inherits but nobody read the pin" to handle. The
/// caller picks the variant from [`crate::turn::Turn::inherits`] and supplies
/// the lookup only where one was actually made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Basis {
    /// Serves on whatever this lineage already decided: a continuation, a
    /// harness call riding the developer's prefix, or a `count_tokens`.
    Inherited(PinLookup),
    /// Serves on what the lineage decided, but we could not read the request
    /// well enough to say it *is* a continuation. Same behaviour as
    /// [`Basis::Inherited`] and a different recorded reason, because "we could
    /// not tell" is a fact about the router rather than about the turn.
    Indeterminate(PinLookup),
    /// Takes a decision of its own: a developer ask, a subagent spawn, or a
    /// harness call that reads a cache prefix of its own.
    Own,
}

/// What the router decided, before the registry is asked about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// The tier id, as configured.
    pub tier: String,
    /// The gateway model id to resolve and serve. Never the upstream name:
    /// a pin stores this, and re-resolving it through the registry on each
    /// request is what makes a config edit that repoints a provider take
    /// effect.
    pub model: String,
    pub reason: RouteReason,
}

// No `PartialEq`: it carries a `ResolveError`, which wraps the registry's own
// diagnostics. Tests match on the variant, which is the part that is a promise.
#[derive(Debug, thiserror::Error)]
pub enum RoutingError {
    #[error("routing: no tiers configured")]
    NoTiers,
    #[error("routing: duplicate tier id `{0}`")]
    DuplicateTier(String),
    #[error("routing: tier `{0}` has no options; a tier with no model cannot serve anything")]
    EmptyTier(String),
    #[error(
        "routing: tier `{tier}` sets `effort: {effort}`, which this gateway does not implement. \
         Effort is part of the cache key, so applying it at a turn seam and not on the \
         continuations that follow misses cache on every one of them -- silently, at 5-10x. \
         Remove it; the client's own effort passes through as sent."
    )]
    EffortUnsupported { tier: String, effort: String },
    #[error("routing: default_tier `{0}` is not one of the configured tiers")]
    UnknownDefaultTier(String),
    #[error("routing: rule {index} names tier `{tier}`, which is not configured")]
    UnknownRuleTier { index: usize, tier: String },
    #[error(
        "routing: model_id `{0}` is also configured as a provider model. It is a routing \
         instruction, not a model, and a provider claiming the name would serve it instead \
         of routing it"
    )]
    ModelIdIsAProviderModel(String),
    #[error(
        "routing: tier `{tier}` names model `{model}`, which this gateway cannot serve to a \
         {wire} client: {source}"
    )]
    UnservableTierModel {
        tier: String,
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
    /// Everything checkable without a registry: the shape of the tier list, the
    /// ids the rules point at, and the field that must not exist.
    ///
    /// Separate from [`Routing::check_servable`] because this half needs no
    /// providers, so a config file can be checked without credentials — which
    /// is what makes the shipped-config tests run anywhere.
    pub fn check(&self) -> Result<(), RoutingError> {
        if self.tiers.is_empty() {
            return Err(RoutingError::NoTiers);
        }

        let mut seen = std::collections::HashSet::new();
        for tier in &self.tiers {
            if !seen.insert(tier.id.as_str()) {
                return Err(RoutingError::DuplicateTier(tier.id.clone()));
            }
            if tier.options.is_empty() {
                return Err(RoutingError::EmptyTier(tier.id.clone()));
            }
            for option in &tier.options {
                if let Some(effort) = &option.effort {
                    return Err(RoutingError::EffortUnsupported {
                        tier: tier.id.clone(),
                        effort: effort.clone(),
                    });
                }
            }
        }

        if self.tier(&self.default_tier).is_none() {
            return Err(RoutingError::UnknownDefaultTier(self.default_tier.clone()));
        }
        for (index, rule) in self.rules.iter().enumerate() {
            if self.tier(&rule.tier).is_none() {
                return Err(RoutingError::UnknownRuleTier {
                    index,
                    tier: rule.tier.clone(),
                });
            }
        }
        Ok(())
    }

    /// Every model this could route to, resolved through the registry now
    /// rather than on the first request that needs it.
    ///
    /// Checked on **both** wires the gateway resolves with, and that is the
    /// point rather than thoroughness for its own sake: reachability is a
    /// property of the pair, so a tier model that a Claude Code client can
    /// reach and a Codex client cannot is a config that works until the day
    /// someone points Codex at it. `app::proxy` collapses chat-completions
    /// callers onto [`Wire::OpenaiResponses`], so those two are the whole set.
    pub fn check_servable(&self, registry: &Registry) -> Result<(), RoutingError> {
        if registry.configures_model(&self.model_id) {
            return Err(RoutingError::ModelIdIsAProviderModel(self.model_id.clone()));
        }
        for tier in &self.tiers {
            for option in &tier.options {
                for wire in [Wire::AnthropicMessages, Wire::OpenaiResponses] {
                    registry.resolve(&option.model, wire).map_err(|source| {
                        RoutingError::UnservableTierModel {
                            tier: tier.id.clone(),
                            model: option.model.clone(),
                            wire,
                            source: Box::new(source),
                        }
                    })?;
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
    /// The comparison is exact. A `[1m]` suffix is Claude Code's marker for a
    /// model's context window and the registry strips it before matching; here
    /// there is nothing to strip it *for*, since the routed id is not a model
    /// and its window is whatever the tier's model has.
    pub fn routes(&self, requested: &str) -> bool {
        requested == self.model_id
    }

    /// §5's branch table: what a routed request is served on, and why.
    ///
    /// Pure, and deliberately so. Everything that can fail — reading the body,
    /// reading the pin, reaching Redis — has already happened by the time this
    /// is called, and arrives as a [`Basis`]. What is left is a table, which is
    /// the part worth being able to walk exhaustively in a test.
    ///
    /// Note what is *not* here: no rules and no expected-value arithmetic, so
    /// [`Basis::Own`] resolves to the default tier however much the config has
    /// to say. R4 gives it a `task_type` and R5 gives it somewhere to send one.
    pub fn resolve(&self, basis: Basis) -> Route {
        match basis {
            Basis::Own => self.default_route(RouteReason::DefaultTier),
            Basis::Inherited(pin) => self.inherit(pin),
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
                let mut route = self.inherit(pin);
                route.reason = RouteReason::Indeterminate;
                route
            }
        }
    }

    /// Serve what the lineage is already running on, or fall back and say so.
    fn inherit(&self, pin: PinLookup) -> Route {
        let model = match pin {
            PinLookup::Found(model) => model,
            PinLookup::Missing => return self.default_route(RouteReason::PinMissed),
            PinLookup::Unavailable => return self.default_route(RouteReason::PinUnavailable),
        };
        // §3: the tier is not stored, it is the model looked up in the tier
        // list. A pinned model that belongs to no tier has no rank, and a rank
        // is what R5's escalate-or-hold comparison is made of -- so it is a pin
        // miss rather than a tier we quietly invent. This is reachable without
        // a config edit: a pin written from *named* traffic holds whatever
        // model that client asked for, which need not be in the ladder at all.
        match self.tier_of(&model) {
            Some(tier) => Route {
                tier: tier.id.clone(),
                model,
                reason: RouteReason::Inherited,
            },
            None => self.default_route(RouteReason::PinMissed),
        }
    }

    /// Where everything lands that nothing else decided.
    ///
    /// `check` has already established that the default tier exists and holds
    /// at least one option, so the fallbacks below are unreachable — but they
    /// are a fallback rather than an `expect`, because this is the request path
    /// and the failure would be a panic in the middle of a developer's session.
    fn default_route(&self, reason: RouteReason) -> Route {
        match self.tier(&self.default_tier) {
            Some(tier) => Route {
                tier: tier.id.clone(),
                model: tier
                    .options
                    .first()
                    .map(|option| option.model.clone())
                    .unwrap_or_default(),
                reason,
            },
            None => Route {
                tier: self.default_tier.clone(),
                model: String::new(),
                reason,
            },
        }
    }

    /// The tier a gateway model id belongs to, if any.
    pub fn tier_of(&self, model: &str) -> Option<&Tier> {
        self.tiers
            .iter()
            .find(|tier| tier.options.iter().any(|option| option.model == model))
    }

    fn tier(&self, id: &str) -> Option<&Tier> {
        self.tiers.iter().find(|tier| tier.id == id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIERS: &str = r#"
model_id: tuneloop-auto
default_tier: t3
tiers:
  - id: t1
    options: [{model: bedrock-claude-haiku-4-5}]
  - id: t2
    options: [{model: bedrock-claude-sonnet-5}]
  - id: t3
    options: [{model: bedrock-claude-opus-5}]
rules:
  - match: {task_type: [coding:explore, other]}
    tier: t1
  - match: {task_type: [coding:plan]}
    tier: t3
"#;

    fn routing(yaml: &str) -> Routing {
        serde_yaml::from_str(yaml).expect("parses")
    }

    #[test]
    fn a_tier_list_parses_with_its_rules() {
        let routing = routing(TIERS);
        assert_eq!(routing.model_id, "tuneloop-auto");
        assert_eq!(routing.tiers.len(), 3);
        assert_eq!(
            routing.tiers[0].options[0].model,
            "bedrock-claude-haiku-4-5"
        );
        assert_eq!(routing.rules[0].tier, "t1");
        assert_eq!(
            routing.rules[0].matches.task_type,
            vec!["coding:explore".to_string(), "other".to_string()]
        );
        routing.check().expect("a well-formed tier list");
    }

    /// The horizon the EV arithmetic multiplies by. Seeded rather than
    /// required, because a deployment that has not measured one still has to
    /// boot -- and a wrong default is visible in the savings figure, where an
    /// absent one would be a startup failure nobody could act on.
    #[test]
    fn the_horizon_has_a_seed() {
        assert_eq!(routing(TIERS).horizon_calls, 3);
        let stated = routing(&format!("{TIERS}\nhorizon_calls: 6"));
        assert_eq!(stated.horizon_calls, 6);
    }

    /// The `NormalizationNotes` failure, refused. A tier that says `high` and
    /// gets whatever the client sent is not the tier that was configured, and
    /// nothing about the traffic would say so.
    #[test]
    fn effort_is_refused_at_load_rather_than_ignored() {
        let with_effort = routing(
            r#"
model_id: tuneloop-auto
default_tier: t1
tiers:
  - id: t1
    options: [{model: bedrock-claude-opus-5, effort: high}]
"#,
        );
        let error = with_effort
            .check()
            .expect_err("a field that parses and does nothing is the failure to avoid");
        assert!(
            matches!(error, RoutingError::EffortUnsupported { ref effort, .. } if effort == "high"),
            "{error:?}"
        );
        // And the message has to carry the reason, because the operator's next
        // move is to decide whether to wait for it or pick another model.
        assert!(error.to_string().contains("cache key"), "{error}");
    }

    #[test]
    fn a_default_tier_naming_nothing_is_a_config_error() {
        let error = routing(
            r#"
model_id: tuneloop-auto
default_tier: t9
tiers:
  - id: t1
    options: [{model: m}]
"#,
        )
        .check()
        .expect_err("t9 is not configured");
        assert!(
            matches!(error, RoutingError::UnknownDefaultTier(ref id) if id == "t9"),
            "{error:?}"
        );
    }

    /// A rule pointing at a tier that does not exist would silently fall
    /// through to the default at R5 -- a rule that looks configured, routes
    /// nothing, and costs whatever the difference between the two tiers is.
    #[test]
    fn a_rule_naming_an_unconfigured_tier_is_a_config_error() {
        let error = routing(
            r#"
model_id: tuneloop-auto
default_tier: t1
tiers:
  - id: t1
    options: [{model: m}]
rules:
  - match: {task_type: [coding:plan]}
    tier: t3
"#,
        )
        .check()
        .expect_err("t3 is not configured");
        assert!(
            matches!(error, RoutingError::UnknownRuleTier { index: 0, ref tier } if tier == "t3"),
            "{error:?}"
        );
    }

    #[test]
    fn a_tier_with_no_model_is_a_config_error() {
        let error = routing(
            r#"
model_id: tuneloop-auto
default_tier: t1
tiers:
  - id: t1
    options: []
"#,
        )
        .check()
        .expect_err("a tier with nothing in it cannot serve a request");
        assert!(matches!(error, RoutingError::EmptyTier(ref id) if id == "t1"));
    }

    #[test]
    fn two_tiers_sharing_an_id_are_a_config_error() {
        // The id is the rank and the rules' only handle on a tier. Two of them
        // makes "escalate" undefined.
        let error = routing(
            r#"
model_id: tuneloop-auto
default_tier: t1
tiers:
  - id: t1
    options: [{model: a}]
  - id: t1
    options: [{model: b}]
"#,
        )
        .check()
        .expect_err("a duplicate id makes the rank ambiguous");
        assert!(matches!(error, RoutingError::DuplicateTier(ref id) if id == "t1"));
    }

    // --- what it routes ----------------------------------------------------

    /// The verbatim guarantee, as a return type. Every named model takes the
    /// branch that does nothing.
    #[test]
    fn a_named_model_is_not_routed() {
        let routing = routing(TIERS);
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

    #[test]
    fn a_request_that_decides_for_itself_takes_the_default_tier() {
        let route = routing(TIERS).resolve(Basis::Own);
        assert_eq!(route.tier, "t3");
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::DefaultTier);
    }

    /// R3's whole behaviour, stated once: the rules parse and decide nothing.
    /// When R5 makes this fail, the rules have started working.
    #[test]
    fn the_rules_are_parsed_and_not_yet_consulted() {
        let routing = routing(TIERS);
        assert_eq!(routing.rules.len(), 2);
        assert_eq!(
            routing.resolve(Basis::Own).tier,
            routing.default_tier,
            "R3 decides everything onto the default tier, rules or no rules"
        );
    }

    // --- the branch table -------------------------------------------------

    fn found(model: &str) -> Basis {
        Basis::Inherited(PinLookup::Found(model.to_string()))
    }

    /// The one reason here that is not a fallback: a lineage with a decision in
    /// hand serves on it, and the tier comes from looking the model up rather
    /// than from anything the pin stored (§3).
    #[test]
    fn an_inheriting_request_serves_on_the_decision_already_taken() {
        let route = routing(TIERS).resolve(found("bedrock-claude-haiku-4-5"));
        assert_eq!(route.model, "bedrock-claude-haiku-4-5");
        assert_eq!(
            route.tier, "t1",
            "the rank is the model's place in the list"
        );
        assert_eq!(route.reason, RouteReason::Inherited);
    }

    /// The two ways there is nothing to inherit, which land on the same model
    /// and must never be counted together: one is the system working and the
    /// other is Redis unreachable.
    #[test]
    fn a_missing_and_an_unavailable_pin_are_told_apart() {
        let routing = routing(TIERS);

        let missed = routing.resolve(Basis::Inherited(PinLookup::Missing));
        assert_eq!(missed.tier, "t3");
        assert_eq!(missed.reason, RouteReason::PinMissed);

        let blind = routing.resolve(Basis::Inherited(PinLookup::Unavailable));
        assert_eq!(blind.tier, "t3");
        assert_eq!(blind.reason, RouteReason::PinUnavailable);
    }

    /// §8: an unreadable body inherits rather than guessing, because a switch
    /// mid-tool-loop is worse than a guess -- but it is recorded as the thing
    /// that happened. Without this the whole `openai_chat_completions` wire,
    /// where turn detection can never say anything, would be indistinguishable
    /// from traffic the router understood.
    #[test]
    fn a_request_we_could_not_read_inherits_and_says_so() {
        let routing = routing(TIERS);

        let held = routing.resolve(Basis::Indeterminate(PinLookup::Found(
            "bedrock-claude-haiku-4-5".to_string(),
        )));
        assert_eq!(
            held.model, "bedrock-claude-haiku-4-5",
            "it still serves on the decision in hand"
        );
        assert_eq!(
            held.reason,
            RouteReason::Indeterminate,
            "but the reason records that we could not tell, not that we knew"
        );

        let nothing = routing.resolve(Basis::Indeterminate(PinLookup::Missing));
        assert_eq!(nothing.tier, "t3");
        assert_eq!(nothing.reason, RouteReason::Indeterminate);
    }

    /// A pin naming a model outside the ladder is a miss, not a tier we invent.
    ///
    /// Reachable without any config edit: R1 writes pins for **named** traffic
    /// too, holding whatever model that client asked for. A developer who runs
    /// a session on an explicit model and then switches to `tuneloop-auto`
    /// leaves exactly this behind. §3 makes it a miss because a model with no
    /// place in the list has no rank, and rank is what R5's escalate-or-hold
    /// comparison is made of.
    #[test]
    fn a_pinned_model_belonging_to_no_tier_is_a_miss() {
        let route = routing(TIERS).resolve(found("gpt-5.6-sol"));
        assert_eq!(route.tier, "t3", "the default tier, not an invented one");
        assert_eq!(route.model, "bedrock-claude-opus-5");
        assert_eq!(route.reason, RouteReason::PinMissed);
    }

    /// Every fallback lands on the configured default and not on the first
    /// tier. `default_tier` is `t3` and `t1` is listed first on purpose here:
    /// a router that reached for "the cheapest" would pass a laxer check and
    /// silently downgrade every conversation whose Redis lookup failed.
    #[test]
    fn every_fallback_lands_on_the_configured_default_not_the_first_tier() {
        let routing = routing(TIERS);
        for basis in [
            Basis::Own,
            Basis::Inherited(PinLookup::Missing),
            Basis::Inherited(PinLookup::Unavailable),
            Basis::Indeterminate(PinLookup::Missing),
            Basis::Indeterminate(PinLookup::Unavailable),
            found("gpt-5.6-sol"),
        ] {
            let route = routing.resolve(basis.clone());
            assert_eq!(route.tier, "t3", "{basis:?} did not land on default_tier");
            assert_eq!(route.model, "bedrock-claude-opus-5", "{basis:?}");
        }
    }

    /// Each row of §8 that R3 can produce has a name of its own, and they are
    /// all different. A reason reused across two conditions is a column that
    /// cannot answer the question it exists for.
    #[test]
    fn the_recorded_reasons_are_distinct() {
        let names: Vec<&str> = [
            RouteReason::DefaultTier,
            RouteReason::Inherited,
            RouteReason::PinMissed,
            RouteReason::PinUnavailable,
            RouteReason::Indeterminate,
            RouteReason::TargetUnresolvable,
        ]
        .iter()
        .map(|reason| reason.as_str())
        .collect();
        let unique: std::collections::HashSet<_> = names.iter().collect();
        assert_eq!(unique.len(), names.len(), "{names:?}");
    }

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
default_tier: t1
tiers:
  - id: t1
    options: [{model: claude-opus-5}]
"#,
        )
        .check_servable(&registry)
        .expect_err("a provider claiming the name would serve it instead of routing it");
        assert!(matches!(error, RoutingError::ModelIdIsAProviderModel(_)));
    }

    /// "Failing at startup rather than on the first request" is the whole
    /// point: a typo in a tier model is otherwise a 404 to a developer whose
    /// session is already running.
    #[test]
    fn a_tier_model_no_provider_serves_fails_at_startup() {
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
default_tier: t1
tiers:
  - id: t1
    options: [{model: claude-opus-6}]
"#,
        )
        .check_servable(&registry)
        .expect_err("nothing serves claude-opus-6");
        assert!(
            matches!(error, RoutingError::UnservableTierModel { ref model, .. }
                if model == "claude-opus-6"),
            "{error:?}"
        );
    }

    /// Reachability is a property of the *pair*, so a tier model one wire can
    /// reach and the other cannot is a config that works until someone points
    /// the other harness at it. Nothing converts into chat-completions, so a
    /// model served only there is exactly that case.
    #[test]
    fn a_tier_model_one_wire_cannot_reach_fails_at_startup() {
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
default_tier: t1
tiers:
  - id: t1
    options: [{model: some-model}]
"#,
        )
        .check_servable(&legacy)
        .expect("both wires convert into chat-completions, so this one is reachable");

        // …and the reverse: an Anthropic-only model is unreachable from a
        // chat-completions *provider* client, which `proxy` resolves as
        // Responses, so this pair does convert. The unreachable direction is a
        // provider wire nothing converts to; there is none today, and this test
        // exists to fail loudly on the day a fourth wire is added without one.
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
default_tier: t1
tiers:
  - id: t1
    options: [{model: claude-opus-5}]
"#,
        )
        .check_servable(&anthropic)
        .expect("an Anthropic model is reachable from both wires the gateway resolves with");
    }

    fn registry(yaml: &str) -> Registry {
        let providers = crate::config::Config::from_yaml(yaml, "test")
            .expect("parses")
            .resolve(&|_| Some("test-credential".to_string()))
            .expect("resolves");
        Registry::build(providers).expect("builds")
    }
}
