//! Validating a candidate configuration, as a pure function of the document.
//!
//! This is the authority `docs/control-plane.md` calls for. The control plane
//! compiles normalized rows into a snapshot and asks *this* whether it is
//! acceptable, rather than reimplementing the rules in TypeScript — because the
//! rules are not small (a model may appear in at most one tier; overlapping
//! rules must be comparable; `effort:` on a tier option parses only to be
//! refused) and because two implementations of them would eventually disagree
//! about what one tenant's configuration means.
//!
//! **It runs exactly the sequence the gateway runs**, which is the whole point:
//!
//! ```text
//! Config::from_json -> resolve(opener) -> Registry::build -> advertising -> check_models
//! ```
//!
//! Anything the gateway would refuse at load, this refuses at publish, where
//! the person who wrote it is still watching.
//!
//! ## What it deliberately does not check
//!
//! **Whether a sealed credential opens.** The opener here substitutes a
//! placeholder for every blob ([`crate::config::structural_opener`]), so this
//! function needs neither a master key nor an organization id and is stateless
//! in the way the endpoint in front of it claims to be. That is not a shortcut
//! around a check: whether a blob decrypts is a property of a *key*, not of a
//! document, and the only party that can answer it is the one holding the key
//! — which is the gateway, per organization, with the org id as the AAD. It
//! answers by moving the org to `Broken` and saying so in `/healthz`.
//!
//! The gap that leaves is real and worth naming: a control plane that seals
//! under the wrong key publishes a snapshot this accepts and the gateway then
//! refuses. `TBD.md` carries it. The control plane can close it on its own side
//! by opening what it just sealed, which is C2's business.
//!
//! ## One error, not all of them
//!
//! `Routing::check` and friends return `Result`, so they stop at the first
//! problem. [`validate`] therefore reports **at most one** error, and the list
//! is a list because the contract should not have to change when that improves.
//! Collecting every problem would mean reimplementing the checks to accumulate
//! rather than return, which is the drift this module exists to prevent.

use serde::Serialize;

use crate::config::{self, Config};
use crate::registry::{Registry, ResolveError};
use crate::routing::RoutingError;

/// The verdict on one candidate document.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ValidationReport {
    pub ok: bool,
    /// At most one entry today — see the module note.
    pub errors: Vec<ValidationError>,
}

impl ValidationReport {
    fn accepted() -> Self {
        Self {
            ok: true,
            errors: Vec::new(),
        }
    }

    fn refused(error: ValidationError) -> Self {
        Self {
            ok: false,
            errors: vec![error],
        }
    }
}

/// One refusal, tagged so a form can attach it to the field it is about.
///
/// Every variant carries `message`, which is the `Display` text of the error it
/// came from. That is not redundancy with the structured fields: several of
/// these messages are the only place the *reason* is written down —
/// [`RoutingError::EffortUnsupported`] explains that effort is part of the cache
/// key and applying it at a turn seam misses on every continuation, which is
/// not recoverable from a tier id and a string. The fields are what a form
/// binds to; the message is what a person reads.
///
/// The variant names and fields track the Rust enums rather than the sketch in
/// `docs/control-plane.md`, which wrote `tiers: ["t2","t3"]` where
/// [`RoutingError::ModelInTwoTiers`] carries `first` and `second`. Following
/// the code is what keeps this endpoint from becoming a second vocabulary to
/// maintain.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind")]
pub enum ValidationError {
    /// The document is not a `Config` at all. `path` is the field that failed,
    /// as a dotted/indexed path — `providers[2].api_key_env` — which is the
    /// difference between a usable error and a shrug when eight providers are
    /// configured.
    Parse {
        path: String,
        message: String,
    },

    NoProviders {
        message: String,
    },
    DuplicateProvider {
        provider: String,
        message: String,
    },
    MissingBaseUrl {
        provider: String,
        message: String,
    },
    MissingRegion {
        provider: String,
        message: String,
    },
    CredentialUnavailable {
        provider: String,
        reason: String,
        message: String,
    },
    WrongCredentialKind {
        provider: String,
        transport: String,
        found: String,
        expected: String,
        message: String,
    },

    /// From `Registry::build` — a model pattern that is not a valid glob.
    BadPattern {
        provider: String,
        pattern: String,
        message: String,
    },
    /// A model named somewhere (a tier, the classifier) that no provider serves.
    UnknownModel {
        model: String,
        message: String,
    },
    /// Served, but not in a format the caller would be speaking.
    NoAdapter {
        model: String,
        provider: String,
        from: String,
        to: String,
        message: String,
    },
    ClassifierUnresolvable {
        model: String,
        reason: String,
        message: String,
    },

    NoTiers {
        message: String,
    },
    DuplicateTier {
        tier: String,
        message: String,
    },
    EmptyTier {
        tier: String,
        message: String,
    },
    EffortUnsupported {
        tier: String,
        effort: String,
        message: String,
    },
    UnknownDefaultTier {
        tier: String,
        message: String,
    },
    UnknownRuleTier {
        rule: usize,
        tier: String,
        message: String,
    },
    UnknownTaskType {
        rule: usize,
        name: String,
        message: String,
    },
    UnknownHarnessPrompt {
        rule: usize,
        name: String,
        message: String,
    },
    UnknownComplexity {
        rule: usize,
        name: String,
        message: String,
    },
    EmptyMatch {
        rule: usize,
        message: String,
    },
    UnmatchableMatch {
        rule: usize,
        message: String,
    },
    AmbiguousRules {
        first: usize,
        second: usize,
        overlap: usize,
        message: String,
    },
    ModelIdIsAProviderModel {
        model: String,
        message: String,
    },
    ModelInTwoTiers {
        model: String,
        first: String,
        second: String,
        message: String,
    },
    DuplicateTierOption {
        tier: String,
        model: String,
        message: String,
    },
    UnservableTierModel {
        tier: String,
        model: String,
        wire: String,
        reason: String,
        message: String,
    },
}

/// Check a candidate snapshot.
///
/// Takes the document by value because `Config::from_json` does; the caller is
/// an HTTP handler that has just deserialized a body and has no further use for
/// it.
pub fn validate(document: serde_json::Value) -> ValidationReport {
    // `serde_path_to_error` wraps the deserializer so a failure says *where*.
    // Without it the message is `unknown field `api_key_env`` with nothing to
    // say which of eight providers carries it -- and that field in particular
    // is the one R5 made a refusal rather than a silent drop, so its error is
    // the one most likely to be read by somebody confused.
    let mut track = serde_path_to_error::Track::new();
    let deserializer = serde_path_to_error::Deserializer::new(document.clone(), &mut track);
    let config: Config = match serde::Deserialize::deserialize(deserializer) {
        Ok(config) => config,
        Err(source) => {
            return ValidationReport::refused(ValidationError::Parse {
                path: track.path().to_string(),
                message: source.to_string(),
            })
        }
    };

    let routing_model_id = config.routing.as_ref().map(|r| r.model_id.clone());
    let providers = match config.clone().resolve(&config::structural_opener()) {
        Ok(providers) => providers,
        Err(err) => return ValidationReport::refused(from_config_error(err)),
    };

    let registry = match Registry::build(providers) {
        Ok(registry) => registry.advertising(routing_model_id),
        Err(err) => return ValidationReport::refused(from_resolve_error(err)),
    };

    match config.check_models(&registry) {
        Ok(()) => ValidationReport::accepted(),
        Err(err) => ValidationReport::refused(from_config_error(err)),
    }
}

fn from_config_error(err: config::ConfigError) -> ValidationError {
    let message = err.to_string();
    use config::ConfigError as E;
    match err {
        E::Parse { source, .. } => ValidationError::Parse {
            path: String::new(),
            message: source.to_string(),
        },
        E::ParseSnapshot { source } => ValidationError::Parse {
            path: String::new(),
            message: source.to_string(),
        },
        E::NoProviders => ValidationError::NoProviders { message },
        E::DuplicateProvider(provider) => ValidationError::DuplicateProvider { provider, message },
        E::MissingBaseUrl(provider) => ValidationError::MissingBaseUrl { provider, message },
        E::MissingRegion(provider) => ValidationError::MissingRegion { provider, message },
        E::CredentialUnavailable { provider, reason } => ValidationError::CredentialUnavailable {
            provider,
            reason,
            message,
        },
        E::WrongCredentialKind {
            provider,
            transport,
            found,
            expected,
        } => ValidationError::WrongCredentialKind {
            provider,
            transport: transport.to_string(),
            found: found.to_string(),
            expected: expected.to_string(),
            message,
        },
        E::ClassifierUnresolvable { model, source } => ValidationError::ClassifierUnresolvable {
            model,
            reason: source.to_string(),
            message,
        },
        E::Routing(source) => from_routing_error(*source),
    }
}

fn from_resolve_error(err: ResolveError) -> ValidationError {
    let message = err.to_string();
    match err {
        ResolveError::UnknownModel { model, .. } => {
            ValidationError::UnknownModel { model, message }
        }
        ResolveError::NoAdapter {
            model,
            provider,
            from,
            to,
        } => ValidationError::NoAdapter {
            model,
            provider,
            from: from.to_string(),
            to: to.to_string(),
            message,
        },
        ResolveError::BadPattern {
            provider, pattern, ..
        } => ValidationError::BadPattern {
            provider,
            pattern,
            message,
        },
    }
}

fn from_routing_error(err: RoutingError) -> ValidationError {
    let message = err.to_string();
    use RoutingError as E;
    match err {
        E::NoTiers => ValidationError::NoTiers { message },
        E::DuplicateTier(tier) => ValidationError::DuplicateTier { tier, message },
        E::EmptyTier(tier) => ValidationError::EmptyTier { tier, message },
        E::EffortUnsupported { tier, effort } => ValidationError::EffortUnsupported {
            tier,
            effort,
            message,
        },
        E::UnknownDefaultTier(tier) => ValidationError::UnknownDefaultTier { tier, message },
        E::UnknownRuleTier { index, tier } => ValidationError::UnknownRuleTier {
            rule: index,
            tier,
            message,
        },
        E::UnknownTaskType { index, name, .. } => ValidationError::UnknownTaskType {
            rule: index,
            name,
            message,
        },
        E::UnknownHarnessPrompt { index, name, .. } => ValidationError::UnknownHarnessPrompt {
            rule: index,
            name,
            message,
        },
        E::UnknownComplexity { index, name, .. } => ValidationError::UnknownComplexity {
            rule: index,
            name,
            message,
        },
        E::EmptyMatch { index } => ValidationError::EmptyMatch {
            rule: index,
            message,
        },
        E::UnmatchableMatch { index } => ValidationError::UnmatchableMatch {
            rule: index,
            message,
        },
        E::AmbiguousRules {
            first,
            second,
            overlap,
        } => ValidationError::AmbiguousRules {
            first,
            second,
            overlap,
            message,
        },
        E::ModelIdIsAProviderModel(model) => {
            ValidationError::ModelIdIsAProviderModel { model, message }
        }
        E::ModelInTwoTiers {
            model,
            first,
            second,
        } => ValidationError::ModelInTwoTiers {
            model,
            first,
            second,
            message,
        },
        E::DuplicateTierOption { tier, model } => ValidationError::DuplicateTierOption {
            tier,
            model,
            message,
        },
        E::UnservableTierModel {
            tier,
            model,
            wire,
            source,
        } => ValidationError::UnservableTierModel {
            tier,
            model,
            wire: wire.to_string(),
            reason: source.to_string(),
            message,
        },
    }
}

/// Every closed set the editing UI has to offer exactly.
///
/// `TaskType`, `Complexity` and `HarnessPrompt` are Rust enums that rule
/// validation is written against, so a form offering a name this binary does
/// not know produces a configuration that looks configured and routes nothing —
/// which is precisely what `UnknownTaskType` exists to refuse. Serving them from
/// here means the form can only offer what the validator accepts.
///
/// The provider-shaped sets are here for the same reason and are cheaper: a
/// `wire` dropdown built from a hardcoded list in TypeScript is a list that
/// silently misses the next format this gateway learns to speak.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Vocabulary {
    pub task_type: Vec<&'static str>,
    pub complexity: Vec<&'static str>,
    pub harness_prompt: Vec<&'static str>,
    pub wire: Vec<&'static str>,
    pub transport: Vec<&'static str>,
    pub billing: Vec<&'static str>,
    /// The `kind` tag on a `SealedCredential`, which decides which fields a
    /// provider form asks for.
    pub credential_kind: Vec<&'static str>,
    /// The rungs a model's `reasoning_effort_levels` may name.
    pub reasoning_effort: Vec<&'static str>,
}

pub fn vocabulary() -> Vocabulary {
    Vocabulary {
        task_type: crate::classify::TaskType::ALL
            .iter()
            .map(|t| t.as_str())
            .collect(),
        complexity: crate::classify::Complexity::ALL
            .iter()
            .map(|c| c.as_str())
            .collect(),
        harness_prompt: crate::turn::HarnessPrompt::ALL
            .iter()
            .map(|p| p.as_str())
            .collect(),
        wire: config::Wire::ALL.iter().map(|w| w.as_str()).collect(),
        transport: config::Transport::ALL.iter().map(|t| t.as_str()).collect(),
        billing: config::Billing::ALL.iter().map(|b| b.as_str()).collect(),
        // Deliberately literal, and the one list here that is: these are serde
        // tag values on `SealedCredential`, whose variants carry different
        // *fields* -- an AWS triple is three inputs and an API key is one -- so
        // a form cannot render them from a name alone anyway. A test below
        // asserts each one still deserializes.
        credential_kind: vec!["api_key", "bedrock_bearer", "aws"],
        reasoning_effort: crate::translate::Effort::ALL
            .iter()
            .map(|e| e.as_str())
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /// A document that validates, as the base every refusal below perturbs.
    ///
    /// The provider carries no credential on purpose: an unmarked HTTP provider
    /// with none is a local model server needing no authentication, which is a
    /// valid configuration and keeps these tests free of sealed material they
    /// have nothing to say about. Credential *kinds* are still exercised --
    /// `wrong_credential_kind_names_both_sides` below -- because that guard
    /// reads the variant and never the material.
    fn base() -> Value {
        json!({
            "providers": [{
                "id": "anthropic",
                "wire": "anthropic_messages",
                "base_url": "https://api.anthropic.com",
                "models": [
                    "claude-opus-5",
                    { "id": "claude-haiku-4-5", "supports_effort": false },
                ],
            }],
            "routing": {
                "model_id": "tuneloop-auto",
                "default_tier": "t3",
                "tiers": [
                    { "id": "t1", "options": [{ "model": "claude-haiku-4-5" }] },
                    { "id": "t3", "options": [{ "model": "claude-opus-5" }] },
                ],
                "rules": [],
            },
        })
    }

    /// Edit the base document through a closure, which reads better than
    /// rebuilding the whole literal for a one-field change.
    fn with(edit: impl FnOnce(&mut Value)) -> Value {
        let mut document = base();
        edit(&mut document);
        document
    }

    fn routing(document: &mut Value) -> &mut Value {
        document
            .get_mut("routing")
            .expect("the base document routes")
    }

    fn refusal(document: Value) -> ValidationError {
        let report = validate(document);
        assert!(!report.ok, "expected a refusal, got {report:?}");
        assert_eq!(
            report.errors.len(),
            1,
            "one error at a time -- see the module note"
        );
        report.errors.into_iter().next().expect("checked above")
    }

    #[test]
    fn the_base_document_is_accepted() {
        assert_eq!(
            validate(base()),
            ValidationReport {
                ok: true,
                errors: vec![]
            }
        );
    }

    // ---- the document itself -------------------------------------------

    #[test]
    fn a_field_the_gateway_removed_is_refused_with_the_path_that_carries_it() {
        // `api_key_env` is the field R5 deleted, and the reason it is a refusal
        // rather than a silent drop: honouring it would hand a tenant whatever
        // the gateway pod's environment holds. The path is what makes the error
        // usable when eight providers are configured.
        let document = with(|d| {
            d["providers"][0]["api_key_env"] = json!("ANTHROPIC_API_KEY");
        });
        match refusal(document) {
            ValidationError::Parse { path, message } => {
                // Down to the field, not just the provider. This is the whole
                // reason `serde_path_to_error` is a dependency.
                assert_eq!(path, "providers[0].api_key_env");
                assert!(message.contains("api_key_env"), "{message}");
            }
            other => panic!("expected a parse refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_document_with_no_providers_is_refused() {
        let document = with(|d| d["providers"] = json!([]));
        assert!(matches!(
            refusal(document),
            ValidationError::NoProviders { .. }
        ));
    }

    #[test]
    fn two_providers_may_not_share_an_id() {
        let document = with(|d| {
            let twin = d["providers"][0].clone();
            d["providers"].as_array_mut().expect("a list").push(twin);
        });
        match refusal(document) {
            ValidationError::DuplicateProvider { provider, .. } => {
                assert_eq!(provider, "anthropic")
            }
            other => panic!("expected DuplicateProvider, got {other:?}"),
        }
    }

    #[test]
    fn an_http_provider_needs_a_base_url() {
        let document = with(|d| {
            d["providers"][0]
                .as_object_mut()
                .expect("a mapping")
                .remove("base_url");
        });
        match refusal(document) {
            ValidationError::MissingBaseUrl { provider, .. } => assert_eq!(provider, "anthropic"),
            other => panic!("expected MissingBaseUrl, got {other:?}"),
        }
    }

    #[test]
    fn a_bedrock_provider_needs_a_region_when_it_names_no_url() {
        let document = with(|d| {
            let provider = d["providers"][0].as_object_mut().expect("a mapping");
            provider.remove("base_url");
            provider.insert("transport".into(), json!("bedrock"));
            provider.insert(
                "credential".into(),
                json!({ "kind": "bedrock_bearer", "token": sealed() }),
            );
        });
        match refusal(document) {
            ValidationError::MissingRegion { provider, .. } => assert_eq!(provider, "anthropic"),
            other => panic!("expected MissingRegion, got {other:?}"),
        }
    }

    /// A syntactically valid sealed blob. It is never opened here -- the
    /// validator substitutes a placeholder for every one -- so the bytes only
    /// have to parse as `Sealed`.
    fn sealed() -> Value {
        json!({
            "nonce": "101112131415161718191a1b",
            "ciphertext": "00112233445566778899aabbccddeeff00112233",
            "key_version": 1,
        })
    }

    #[test]
    fn wrong_credential_kind_names_both_sides() {
        // The guard reads the credential's *variant*, not its material, which
        // is why the validator can check it without a master key.
        let document = with(|d| {
            let provider = d["providers"][0].as_object_mut().expect("a mapping");
            provider.remove("base_url");
            provider.insert("transport".into(), json!("bedrock"));
            provider.insert("region".into(), json!("us-east-1"));
            provider.insert(
                "credential".into(),
                json!({ "kind": "api_key", "key": sealed() }),
            );
        });
        match refusal(document) {
            ValidationError::WrongCredentialKind {
                provider,
                transport,
                found,
                expected,
                ..
            } => {
                assert_eq!(provider, "anthropic");
                assert_eq!(transport, "bedrock");
                assert_eq!(found, "an API key");
                assert!(expected.contains("Bedrock"), "{expected}");
            }
            other => panic!("expected WrongCredentialKind, got {other:?}"),
        }
    }

    #[test]
    fn a_classifier_model_nobody_serves_is_refused() {
        let document = with(|d| {
            d["classifier"] = json!({ "model": "gpt-nothing" });
        });
        match refusal(document) {
            ValidationError::ClassifierUnresolvable { model, reason, .. } => {
                assert_eq!(model, "gpt-nothing");
                assert!(!reason.is_empty());
            }
            other => panic!("expected ClassifierUnresolvable, got {other:?}"),
        }
    }

    // ---- the tier ladder ------------------------------------------------

    #[test]
    fn routing_with_no_tiers_is_refused() {
        let document = with(|d| routing(d)["tiers"] = json!([]));
        assert!(matches!(refusal(document), ValidationError::NoTiers { .. }));
    }

    #[test]
    fn two_tiers_may_not_share_an_id() {
        let document = with(|d| {
            routing(d)["tiers"] = json!([
                { "id": "t1", "options": [{ "model": "claude-haiku-4-5" }] },
                { "id": "t1", "options": [{ "model": "claude-opus-5" }] },
            ]);
            routing(d)["default_tier"] = json!("t1");
        });
        match refusal(document) {
            ValidationError::DuplicateTier { tier, .. } => assert_eq!(tier, "t1"),
            other => panic!("expected DuplicateTier, got {other:?}"),
        }
    }

    #[test]
    fn a_tier_with_no_options_is_refused() {
        let document = with(|d| routing(d)["tiers"][0]["options"] = json!([]));
        match refusal(document) {
            ValidationError::EmptyTier { tier, .. } => assert_eq!(tier, "t1"),
            other => panic!("expected EmptyTier, got {other:?}"),
        }
    }

    #[test]
    fn effort_on_a_tier_option_is_refused_and_says_why() {
        let document = with(|d| routing(d)["tiers"][0]["options"][0]["effort"] = json!("high"));
        match refusal(document) {
            ValidationError::EffortUnsupported {
                tier,
                effort,
                message,
            } => {
                assert_eq!(tier, "t1");
                assert_eq!(effort, "high");
                // The prose is the reason this carries `message` at all: that
                // effort is part of the cache key is not recoverable from a
                // tier id and the word "high".
                assert!(message.contains("cache"), "{message}");
            }
            other => panic!("expected EffortUnsupported, got {other:?}"),
        }
    }

    #[test]
    fn a_default_tier_that_is_not_a_tier_is_refused() {
        let document = with(|d| routing(d)["default_tier"] = json!("t9"));
        match refusal(document) {
            ValidationError::UnknownDefaultTier { tier, .. } => assert_eq!(tier, "t9"),
            other => panic!("expected UnknownDefaultTier, got {other:?}"),
        }
    }

    #[test]
    fn a_model_may_appear_in_at_most_one_tier() {
        let document = with(|d| {
            routing(d)["tiers"][0]["options"] = json!([{ "model": "claude-opus-5" }]);
        });
        match refusal(document) {
            ValidationError::ModelInTwoTiers {
                model,
                first,
                second,
                ..
            } => {
                assert_eq!(model, "claude-opus-5");
                assert_eq!(first, "t1");
                assert_eq!(second, "t3");
            }
            other => panic!("expected ModelInTwoTiers, got {other:?}"),
        }
    }

    #[test]
    fn a_tier_may_not_list_one_model_twice() {
        let document = with(|d| {
            routing(d)["tiers"][0]["options"] =
                json!([{ "model": "claude-haiku-4-5" }, { "model": "claude-haiku-4-5" }]);
        });
        match refusal(document) {
            ValidationError::DuplicateTierOption { tier, model, .. } => {
                assert_eq!(tier, "t1");
                assert_eq!(model, "claude-haiku-4-5");
            }
            other => panic!("expected DuplicateTierOption, got {other:?}"),
        }
    }

    #[test]
    fn the_routed_id_may_not_also_be_a_provider_model() {
        let document = with(|d| {
            d["providers"][0]["models"]
                .as_array_mut()
                .expect("a list")
                .push(json!("tuneloop-auto"));
        });
        match refusal(document) {
            ValidationError::ModelIdIsAProviderModel { model, .. } => {
                assert_eq!(model, "tuneloop-auto")
            }
            other => panic!("expected ModelIdIsAProviderModel, got {other:?}"),
        }
    }

    #[test]
    fn a_tier_naming_a_model_nobody_serves_is_refused() {
        let document = with(|d| {
            routing(d)["tiers"][0]["options"] = json!([{ "model": "glm-5.3" }]);
        });
        match refusal(document) {
            ValidationError::UnservableTierModel {
                tier, model, wire, ..
            } => {
                assert_eq!(tier, "t1");
                assert_eq!(model, "glm-5.3");
                assert_eq!(wire, "anthropic_messages");
            }
            other => panic!("expected UnservableTierModel, got {other:?}"),
        }
    }

    // ---- rules -----------------------------------------------------------

    fn rule(matches: Value, tier: &str) -> Value {
        json!({ "match": matches, "tier": tier })
    }

    #[test]
    fn a_rule_naming_a_tier_that_is_not_configured_is_refused() {
        let document = with(|d| {
            routing(d)["rules"] = json!([rule(json!({ "task_type": ["coding:plan"] }), "t9")]);
        });
        match refusal(document) {
            ValidationError::UnknownRuleTier { rule, tier, .. } => {
                assert_eq!(rule, 0);
                assert_eq!(tier, "t9");
            }
            other => panic!("expected UnknownRuleTier, got {other:?}"),
        }
    }

    #[test]
    fn a_label_the_classifier_never_emits_is_refused_on_every_dimension() {
        // Named, because the tuple of a dimension, a bad label and the
        // extractor for its variant is unreadable inline.
        type Extract = fn(&ValidationError) -> Option<(usize, String)>;
        let cases: [(&str, &str, Extract); 3] = [
            ("task_type", "coding:refactor", |e| match e {
                ValidationError::UnknownTaskType { rule, name, .. } => Some((*rule, name.clone())),
                _ => None,
            }),
            ("complexity", "gnarly", |e| match e {
                ValidationError::UnknownComplexity { rule, name, .. } => {
                    Some((*rule, name.clone()))
                }
                _ => None,
            }),
            ("harness_prompt", "spinner-caption", |e| match e {
                ValidationError::UnknownHarnessPrompt { rule, name, .. } => {
                    Some((*rule, name.clone()))
                }
                _ => None,
            }),
        ];
        for (dimension, name, extract) in cases {
            let document = with(|d| {
                routing(d)["rules"] = json!([rule(json!({ dimension: [name] }), "t1")]);
            });
            let error = refusal(document);
            let got = extract(&error)
                .unwrap_or_else(|| panic!("wrong variant for {dimension}: {error:?}"));
            assert_eq!(got, (0, name.to_string()), "{dimension}");
        }
    }

    #[test]
    fn a_rule_that_matches_on_nothing_is_refused() {
        let document = with(|d| routing(d)["rules"] = json!([rule(json!({}), "t1")]));
        match refusal(document) {
            ValidationError::EmptyMatch { rule, .. } => assert_eq!(rule, 0),
            other => panic!("expected EmptyMatch, got {other:?}"),
        }
    }

    #[test]
    fn a_rule_describing_a_turn_that_cannot_exist_is_refused() {
        // A harness turn is never classified and a classified turn carries no
        // harness prompt, so naming both covers nothing -- while every name in
        // it is real, which is what makes it read as configured.
        let document = with(|d| {
            routing(d)["rules"] = json!([rule(
                json!({
                    "task_type": ["coding:plan"],
                    // Underscores, not hyphens, unlike every `task_type`.
                    // That inconsistency is exactly what the vocabulary
                    // endpoint exists to stop a form guessing at.
                    "harness_prompt": ["security_monitor"],
                }),
                "t1",
            )]);
        });
        match refusal(document) {
            ValidationError::UnmatchableMatch { rule, .. } => assert_eq!(rule, 0),
            other => panic!("expected UnmatchableMatch, got {other:?}"),
        }
    }

    #[test]
    fn two_rules_that_overlap_without_one_being_narrower_are_refused() {
        // A turn classified `coding:implement` at `routine` complexity satisfies
        // both, and neither covers the other, so the narrowest-wins rule has
        // nothing to arbitrate with.
        let document = with(|d| {
            routing(d)["rules"] = json!([
                rule(json!({ "task_type": ["coding:implement"] }), "t1"),
                rule(json!({ "complexity": ["routine"] }), "t3"),
            ]);
        });
        match refusal(document) {
            ValidationError::AmbiguousRules {
                first,
                second,
                overlap,
                ..
            } => {
                assert_eq!((first, second), (0, 1));
                assert!(overlap > 0);
            }
            other => panic!("expected AmbiguousRules, got {other:?}"),
        }
    }

    #[test]
    fn overlapping_rules_are_fine_when_one_is_strictly_narrower() {
        let document = with(|d| {
            routing(d)["rules"] = json!([
                rule(json!({ "task_type": ["coding:implement"] }), "t3"),
                rule(
                    json!({ "task_type": ["coding:implement"], "complexity": ["trivial"] }),
                    "t1",
                ),
            ]);
        });
        assert!(validate(document).ok);
    }

    // ---- the TypeScript compiler's own output ----------------------------

    /// The other half of the contract, and the one this module exists for.
    ///
    /// Every case in `data/compiled-snapshots.json` is a document the
    /// **TypeScript compiler** produced from normalized rows, carrying the
    /// verdict this validator must return. The tests above check that each
    /// invariant fires; this checks that the thing actually being published
    /// reaches them. A compiler that wrote `supports_effort: null` where the
    /// field should be omitted, or a mapped model entry where a bare string was
    /// meant, passes every test on the other side and fails here.
    ///
    /// Regenerate with `pnpm emit-snapshots` in `control-plane/`; a test there
    /// fails if the checked-in copy has drifted from what the compiler would
    /// write today, so neither side can move without the other noticing.
    #[test]
    fn the_typescript_compilers_snapshots_get_the_verdicts_they_claim() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../data/compiled-snapshots.json"))
                .expect("the fixture parses");
        let cases = fixture["cases"].as_array().expect("a list of cases");
        assert!(cases.len() >= 20, "the fixture lost cases: {}", cases.len());

        for case in cases {
            let name = case["name"].as_str().expect("a name");
            let expected = case["expect"].as_str().expect("a verdict");
            let note = case["note"].as_str().unwrap_or("");
            let report = validate(case["compiled"].clone());

            if expected == "ok" {
                assert!(
                    report.ok,
                    "case `{name}` should be accepted ({note}), got {:?}",
                    report.errors
                );
                check_facts(name, note, case);
                continue;
            }

            assert!(!report.ok, "case `{name}` should be refused ({note})");
            let kind = serde_json::to_value(&report.errors[0]).expect("an error serializes")
                ["kind"]
                .as_str()
                .expect("a kind")
                .to_string();
            assert_eq!(kind, expected, "case `{name}` ({note})");
        }
    }

    /// What the parsed document must still *say*, beyond being acceptable.
    ///
    /// The verdict alone is not enough, and that was established by breaking
    /// it: renaming `upstream_id` to `upstreamId` in the TypeScript compiler
    /// left all 24 cases passing, with every Bedrock model silently losing its
    /// inference-profile id. `ModelSpec`'s mapped arm carries a
    /// `#[serde(flatten)]` capability map, and serde cannot combine `flatten`
    /// with `deny_unknown_fields` -- so an unrecognised key is absorbed rather
    /// than refused, and the entry stays valid while meaning something else.
    ///
    /// The `facts` in the fixture are derived by the TypeScript side from the
    /// **rows**, not from the document it compiled. So they agree only if the
    /// compiler wrote the names this parser reads.
    fn check_facts(name: &str, note: &str, case: &serde_json::Value) {
        let Some(facts) = case["facts"].as_array() else {
            panic!("case `{name}` carries no facts to check");
        };
        let config = Config::from_json(case["compiled"].clone())
            .unwrap_or_else(|e| panic!("case `{name}` does not parse: {e}"));
        assert_eq!(
            config.providers.len(),
            facts.len(),
            "case `{name}`: provider count ({note})"
        );

        for (provider, expected) in config.providers.iter().zip(facts) {
            assert_eq!(
                provider.id,
                expected["id"].as_str().unwrap(),
                "case `{name}`"
            );
            let models = expected["models"].as_array().expect("a model list");
            assert_eq!(
                provider.models.len(),
                models.len(),
                "case `{name}`, provider `{}`: model count",
                provider.id
            );

            for (spec, want) in provider.models.iter().zip(models) {
                let where_ = format!("case `{name}`, provider `{}`", provider.id);
                assert_eq!(spec.pattern(), want["id"].as_str().unwrap(), "{where_}: id");
                assert_eq!(
                    spec.upstream_template(),
                    want["upstream"].as_str(),
                    "{where_}, model `{}`: upstream id",
                    spec.pattern()
                );
                assert_eq!(
                    spec.context_1m(),
                    want["context1m"].as_bool().unwrap(),
                    "{where_}, model `{}`: 1M window",
                    spec.pattern()
                );

                let caps = spec.capabilities();
                let flags: [(&str, Option<bool>); 4] = [
                    ("supportsEffort", caps.supports_effort),
                    ("supportsAdaptiveThinking", caps.supports_adaptive_thinking),
                    (
                        "supportsNativeStructuredOutput",
                        caps.supports_native_structured_output,
                    ),
                    (
                        "supportsMidConversationSystem",
                        caps.supports_mid_conversation_system,
                    ),
                ];
                for (field, got) in flags {
                    assert_eq!(
                        got,
                        want[field].as_bool(),
                        "{where_}, model `{}`: {field}",
                        spec.pattern()
                    );
                }
                assert_eq!(
                    caps.max_input_tokens,
                    want["maxInputTokens"].as_u64(),
                    "{where_}, model `{}`: max_input_tokens",
                    spec.pattern()
                );
                let efforts: Option<Vec<String>> = caps
                    .reasoning_effort_levels
                    .as_ref()
                    .map(|levels| levels.iter().map(|e| e.as_str().to_string()).collect());
                let wanted: Option<Vec<String>> =
                    want["reasoningEffortLevels"].as_array().map(|a| {
                        a.iter()
                            .map(|v| v.as_str().expect("a rung").to_string())
                            .collect()
                    });
                assert_eq!(
                    efforts,
                    wanted,
                    "{where_}, model `{}`: reasoning_effort_levels",
                    spec.pattern()
                );
            }
        }
    }

    /// Every refusal the fixture claims to cover is a distinct one.
    ///
    /// Without this a fixture could quietly collapse -- three cases all
    /// producing `NoProviders` because a helper changed -- and still pass the
    /// test above, while covering one invariant instead of three.
    #[test]
    fn the_snapshot_fixture_covers_distinct_refusals() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../data/compiled-snapshots.json")).unwrap();
        let mut kinds: Vec<&str> = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["expect"].as_str())
            .filter(|k| *k != "ok")
            .collect();
        let refusals = kinds.len();
        kinds.sort_unstable();
        kinds.dedup();
        assert_eq!(
            kinds.len(),
            refusals,
            "two cases claim the same refusal: {kinds:?}"
        );
        // The ~15 `docs/control-plane.md` asks for, with room to have missed
        // one rather than an exact count nobody can justify.
        assert!(refusals >= 15, "only {refusals} invariants are covered");
    }

    // ---- the vocabulary --------------------------------------------------

    #[test]
    fn the_vocabulary_offers_exactly_what_the_validator_accepts() {
        let vocabulary = vocabulary();
        assert_eq!(vocabulary.task_type.len(), 10);
        assert_eq!(vocabulary.complexity.len(), 4);
        assert_eq!(vocabulary.harness_prompt.len(), 7);

        // The real assertion: every name it offers survives rule validation.
        // A form that offers a label this binary does not know produces a
        // configuration that reads as configured and routes nothing.
        for (dimension, names) in [
            ("task_type", &vocabulary.task_type),
            ("complexity", &vocabulary.complexity),
            ("harness_prompt", &vocabulary.harness_prompt),
        ] {
            for name in names.iter() {
                let document = with(|d| {
                    routing(d)["rules"] = json!([rule(json!({ dimension: [name] }), "t1")]);
                });
                let report = validate(document);
                assert!(report.ok, "{dimension} `{name}` was refused: {report:?}");
            }
        }
    }

    #[test]
    fn every_wire_transport_and_billing_name_deserializes() {
        let vocabulary = vocabulary();
        for wire in &vocabulary.wire {
            serde_json::from_value::<config::Wire>(json!(wire))
                .unwrap_or_else(|e| panic!("wire `{wire}`: {e}"));
        }
        for transport in &vocabulary.transport {
            serde_json::from_value::<config::Transport>(json!(transport))
                .unwrap_or_else(|e| panic!("transport `{transport}`: {e}"));
        }
        for billing in &vocabulary.billing {
            serde_json::from_value::<config::Billing>(json!(billing))
                .unwrap_or_else(|e| panic!("billing `{billing}`: {e}"));
        }
        for effort in &vocabulary.reasoning_effort {
            // `as_str` and `from_label` are two hand-written matches over the
            // same enum, which is exactly where a new rung gets added to one
            // and not the other.
            assert!(
                crate::translate::Effort::from_label(effort).is_some(),
                "effort `{effort}` is offered but `from_label` does not know it"
            );
            serde_json::from_value::<crate::translate::Effort>(json!(effort))
                .unwrap_or_else(|e| panic!("effort `{effort}`: {e}"));
        }
        for kind in &vocabulary.credential_kind {
            // Enough of a payload for each variant to parse; the point is that
            // the tag is one this binary knows.
            let payload = match *kind {
                "api_key" => json!({ "kind": kind, "key": sealed() }),
                "bedrock_bearer" => json!({ "kind": kind, "token": sealed() }),
                _ => json!({ "kind": kind, "access_key": sealed(), "secret_key": sealed() }),
            };
            serde_json::from_value::<config::SealedCredential>(payload)
                .unwrap_or_else(|e| panic!("credential kind `{kind}`: {e}"));
        }
    }

    #[test]
    fn a_refusal_serializes_with_its_kind_and_its_fields() {
        // The wire contract the control plane binds to.
        let document = with(|d| routing(d)["default_tier"] = json!("t9"));
        let report = validate(document);
        let json = serde_json::to_value(&report).expect("a report serializes");
        assert_eq!(json["ok"], json!(false));
        assert_eq!(json["errors"][0]["kind"], json!("UnknownDefaultTier"));
        assert_eq!(json["errors"][0]["tier"], json!("t9"));
        assert!(json["errors"][0]["message"].is_string());
    }
}
