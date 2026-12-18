//! Validating a candidate configuration, as a pure function of the document.
//!
//! This is the authority `docs/internal/control-plane.md` calls for. The control plane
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
//! refuses. The control plane can close it on its own side by opening what it
//! just sealed, which is C2's business.
//!
//! ## One error, not all of them
//!
//! `Routing::check` and friends return `Result`, so they stop at the first
//! problem. [`validate`] therefore reports **at most one** error, and the list
//! is a list because the contract should not have to change when that improves.
//! Collecting every problem would mean reimplementing the checks to accumulate
//! rather than return, which is the drift this module exists to prevent.

use std::fmt;

use serde::Serialize;

use crate::compile::{self, AliasReport, CompileError, Compiled};
use crate::config::{self, Config};
use crate::registry::ResolveError;
use crate::routing::RoutingError;

/// The verdict on one candidate document.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ValidationReport {
    pub ok: bool,
    /// At most one entry today — see the module note.
    pub errors: Vec<ValidationError>,
    /// The snapshot to store, when the document is accepted: typed providers
    /// expanded and the alias table derived (`crate::compile`). A document
    /// with no typed providers comes back as it was sent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compiled: Option<serde_json::Value>,
    /// The alias table compiling produced, one row per bare name, for the
    /// publish view. Empty for a document with no typed providers.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<AliasReport>,
    /// Accepted, and probably not what was meant -- a bare name owned by a
    /// provider with no credential, most of all.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

impl ValidationReport {
    fn accepted(compiled: Compiled) -> Self {
        Self {
            ok: true,
            errors: Vec::new(),
            compiled: Some(compiled.document),
            aliases: compiled.aliases,
            warnings: compiled.warnings,
        }
    }

    fn refused(error: ValidationError) -> Self {
        Self {
            ok: false,
            errors: vec![error],
            compiled: None,
            aliases: Vec::new(),
            warnings: Vec::new(),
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
/// `docs/internal/control-plane.md`, which wrote `tiers: ["t2","t3"]` where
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
    /// A provider with no `type:` beside providers that have one.
    Untyped {
        provider: String,
        message: String,
    },
    UnknownType {
        provider: String,
        found: String,
        message: String,
    },
    /// A typed provider restating something its type fixes.
    FixedByType {
        provider: String,
        field: String,
        message: String,
    },
    UnknownProviderField {
        provider: String,
        field: String,
        message: String,
    },
    BadProviderField {
        provider: String,
        field: String,
        message: String,
    },
    RegionNotApplicable {
        provider: String,
        message: String,
    },
    /// A type reached at the customer's own resource, with none named.
    MissingEndpoint {
        provider: String,
        message: String,
    },
    EndpointNotApplicable {
        provider: String,
        message: String,
    },
    /// A model the provider's type does not serve.
    UnknownCatalogModel {
        provider: String,
        model: String,
        message: String,
    },
    BadAliasFallback {
        message: String,
    },
    BadAliases {
        message: String,
    },
    /// A listed model naming an alias rather than a `provider/model` id.
    ListNamesAlias {
        rule: Option<usize>,
        model: String,
        message: String,
    },
    /// A routable model with no rate in the price table.
    MissingPrice {
        provider: String,
        model: String,
        list: String,
        key: String,
        message: String,
    },
    /// A glob in a namespaced configuration, where every model is enumerated.
    GlobNotAllowed {
        provider: String,
        pattern: String,
        message: String,
    },
    DuplicateModel {
        provider: String,
        model: String,
        message: String,
    },
    DuplicateAlias {
        alias: String,
        message: String,
    },
    NamespacedAlias {
        alias: String,
        message: String,
    },
    EmptyAlias {
        alias: String,
        message: String,
    },
    UnknownAliasOption {
        alias: String,
        option: String,
        message: String,
    },
    /// A model named somewhere (a tier, the classifier) that no provider serves.
    UnknownModel {
        model: String,
        message: String,
    },
    /// A decision-only model named where traffic would reach it: a tier, an
    /// alias, or an `llm` classifier.
    DecisionModel {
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

    /// Something about the `signals:` list itself -- a name, a value, a bound,
    /// or an `llm` signal with no classifier to answer it. `signal` is the one
    /// it is about, or null for a bound on the list as a whole.
    InvalidSignal {
        signal: Option<String>,
        message: String,
    },
    /// A classifier prompt template with a placeholder missing, doubled or
    /// unknown. `field` is `classifier.system_prompt` or
    /// `classifier.user_template`.
    InvalidTemplate {
        field: String,
        message: String,
    },

    /// A list with no model in it. `rule` is the rule's index, or null for
    /// `default` -- the same reading every `rule` field below has when it is
    /// optional.
    EmptyList {
        rule: Option<usize>,
        message: String,
    },
    /// A listed model with no entry in `rank_prices`. Compiling writes one for
    /// every listed model the price table covers, so this is a model the
    /// table does not.
    MissingRankPrice {
        model: String,
        message: String,
    },
    UnknownSignal {
        rule: usize,
        name: String,
        message: String,
    },
    UnknownSignalValue {
        rule: usize,
        signal: String,
        name: String,
        message: String,
    },
    UnknownHarnessPrompt {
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
        overlap: String,
        message: String,
    },
    ModelIdIsAProviderModel {
        model: String,
        message: String,
    },
    DuplicateListModel {
        rule: Option<usize>,
        model: String,
        message: String,
    },
    UnservableListModel {
        rule: Option<usize>,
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
    // Typed providers are expanded first, so everything below judges the
    // document the gateway will actually load -- and the report hands that
    // document back, because it, not what was authored, is what gets stored.
    let compiled = match compile::compile(document) {
        Ok(compiled) => compiled,
        Err(err) => return ValidationReport::refused(from_compile_error(err)),
    };
    let document = compiled.document.clone();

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

    let providers = match config.clone().resolve(&config::structural_opener()) {
        Ok(providers) => providers,
        Err(err) => return ValidationReport::refused(from_config_error(err)),
    };

    let registry = match config.registry(providers) {
        Ok(registry) => registry,
        Err(err) => return ValidationReport::refused(from_resolve_error(err)),
    };

    match config
        .check_models(&registry)
        .and_then(|()| config.check_prices(&registry))
    {
        Ok(()) => ValidationReport::accepted(compiled),
        Err(err) => ValidationReport::refused(from_config_error(err)),
    }
}

fn from_compile_error(err: CompileError) -> ValidationError {
    let message = err.to_string();
    use CompileError as E;
    match err {
        E::NotAConfiguration => ValidationError::Parse {
            path: String::new(),
            message,
        },
        E::NotAProvider { index } => ValidationError::Parse {
            path: format!("providers[{index}]"),
            message,
        },
        E::Untyped { provider, .. } => ValidationError::Untyped { provider, message },
        E::UnknownType {
            provider, found, ..
        } => ValidationError::UnknownType {
            provider,
            found,
            message,
        },
        E::FixedByType {
            provider, field, ..
        } => ValidationError::FixedByType {
            provider,
            field,
            message,
        },
        E::UnknownField { provider, field } => ValidationError::UnknownProviderField {
            provider,
            field,
            message,
        },
        E::BadField {
            provider, field, ..
        } => ValidationError::BadProviderField {
            provider,
            field,
            message,
        },
        E::RegionNotApplicable { provider, .. } => {
            ValidationError::RegionNotApplicable { provider, message }
        }
        E::MissingRegion { provider } => ValidationError::MissingRegion { provider, message },
        E::NoInferenceProfile { provider, .. } => ValidationError::BadProviderField {
            provider,
            field: "region".to_string(),
            message,
        },
        E::MissingEndpoint { provider, .. } => {
            ValidationError::MissingEndpoint { provider, message }
        }
        E::EndpointNotApplicable { provider, .. } => {
            ValidationError::EndpointNotApplicable { provider, message }
        }
        E::UpstreamIdNotApplicable { provider, .. } => ValidationError::BadProviderField {
            provider,
            field: "models".to_string(),
            message,
        },
        E::UnknownModel {
            provider, model, ..
        } => ValidationError::UnknownCatalogModel {
            provider,
            model,
            message,
        },
        E::DuplicateModel { provider, model } => ValidationError::DuplicateModel {
            provider,
            model,
            message,
        },
        E::BadFallback { .. } => ValidationError::BadAliasFallback { message },
        E::BadAliases { .. } => ValidationError::BadAliases { message },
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
        E::BadRegion { provider, .. } => ValidationError::BadProviderField {
            provider,
            field: "region".to_string(),
            message,
        },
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
        E::ClassifierUnreachable { model, source } => ValidationError::ClassifierUnresolvable {
            model,
            reason: source.to_string(),
            message,
        },
        E::Routing(source) => from_routing_error(*source),
        E::Template(source) => ValidationError::InvalidTemplate {
            field: source.field().to_string(),
            message,
        },
        E::Signal(source) => ValidationError::InvalidSignal {
            signal: source.signal().map(str::to_string),
            message,
        },
        E::MissingPrice {
            provider,
            model,
            list,
            key,
        } => ValidationError::MissingPrice {
            provider,
            model,
            list,
            key,
            message,
        },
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
        ResolveError::GlobNotAllowed { provider, pattern } => ValidationError::GlobNotAllowed {
            provider,
            pattern,
            message,
        },
        ResolveError::DuplicateModel { provider, model } => ValidationError::DuplicateModel {
            provider,
            model,
            message,
        },
        ResolveError::DuplicateAlias { alias } => {
            ValidationError::DuplicateAlias { alias, message }
        }
        ResolveError::NamespacedAlias { alias } => {
            ValidationError::NamespacedAlias { alias, message }
        }
        ResolveError::EmptyAlias { alias } => ValidationError::EmptyAlias { alias, message },
        ResolveError::DecisionOnly { model } => ValidationError::DecisionModel { model, message },
        ResolveError::UnknownAliasOption { alias, option } => ValidationError::UnknownAliasOption {
            alias,
            option,
            message,
        },
    }
}

fn from_routing_error(err: RoutingError) -> ValidationError {
    let message = err.to_string();
    use RoutingError as E;
    match err {
        E::EmptyList(list) => ValidationError::EmptyList {
            rule: rule_of(list),
            message,
        },
        E::MissingRankPrice { model } => ValidationError::MissingRankPrice { model, message },
        E::UnknownSignal { index, name, .. } => ValidationError::UnknownSignal {
            rule: index,
            name,
            message,
        },
        E::UnknownSignalValue {
            index,
            signal,
            name,
            ..
        } => ValidationError::UnknownSignalValue {
            rule: index,
            signal,
            name,
            message,
        },
        E::UnknownHarnessPrompt { index, name, .. } => ValidationError::UnknownHarnessPrompt {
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
        E::ListNamesAlias { list, model, .. } => ValidationError::ListNamesAlias {
            rule: rule_of(list),
            model,
            message,
        },
        E::DuplicateListModel { list, model } => ValidationError::DuplicateListModel {
            rule: rule_of(list),
            model,
            message,
        },
        E::UnservableListModel {
            list,
            model,
            wire,
            source,
        } => ValidationError::UnservableListModel {
            rule: rule_of(list),
            model,
            wire: wire.to_string(),
            reason: source.to_string(),
            message,
        },
    }
}

/// A list as a form names it: the rule's index, or null for `default`.
fn rule_of(list: crate::routing::List) -> Option<usize> {
    match list {
        crate::routing::List::Default => None,
        crate::routing::List::Rule(index) => Some(index),
    }
}

/// Every closed set the editing UI has to offer exactly.
///
/// **The gateway is the authority on closed *platform* sets, and only those.**
/// `harness_prompt` is one: turn detection derives it from the request's shape
/// and a rule naming a kind this binary never reports routes nothing. So is
/// every provider-shaped set, and `method`. Serving them from here means the
/// form can only offer what the validator accepts, and a `wire` dropdown built
/// from a hardcoded list in TypeScript cannot silently miss the next format
/// this gateway learns to speak.
///
/// **The organization is the authority on its own signals** (signals.md §11).
/// `task_type` and `complexity` used to be served here because they were Rust
/// enums; they are now rows an organization edits, so the rules editor's chips
/// come from the draft, and the validator checks a rule against the document's
/// own `signals:` at publish. Serving the seed here as though it were the
/// vocabulary would be a closed set that is not closed.
///
/// `classifier_defaults` is not a vocabulary in that sense but belongs with it:
/// it is what a blank prompt field means, shown so a person can see what they
/// are editing away from and revert to it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Vocabulary {
    pub harness_prompt: Vec<&'static str>,
    /// Where a signal's value comes from: `llm` or `header`.
    pub method: Vec<&'static str>,
    /// The answer every `llm` signal has besides the organization's own values
    /// ([`crate::signal::NOT_ENOUGH_DATA`]). The platform's rather than the
    /// organization's, so it is served here: the rules editor offers it on
    /// every `llm` signal, and the signals page lists it as reserved.
    pub reserved_signal_value: &'static str,
    pub classifier_defaults: ClassifierDefaults,
    pub wire: Vec<&'static str>,
    pub transport: Vec<&'static str>,
    pub billing: Vec<&'static str>,
    /// The `kind` tag on a `SealedCredential`, which decides which fields a
    /// provider form asks for.
    pub credential_kind: Vec<&'static str>,
    /// `classifier.kind`: `llm` or `decision`.
    pub classifier_kind: Vec<&'static str>,
    /// The rungs a model's `reasoning_effort_levels` may name.
    pub reasoning_effort: Vec<&'static str>,
    /// Every provider type, with the models each serves -- the type picker
    /// and its model checkboxes. See `crate::catalog`.
    pub provider_type: Vec<ProviderTypeEntry>,
}

/// The templates a blank `classifier.system_prompt` / `user_template` mean.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClassifierDefaults {
    pub system_prompt: &'static str,
    pub user_template: &'static str,
}

/// One provider type as the provider form offers it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProviderTypeEntry {
    pub id: &'static str,
    pub transport: &'static str,
    pub billing: &'static str,
    /// Whether the type forwards the caller's own credential, so an instance
    /// with no credential of its own is the ordinary setup rather than an
    /// account switched off. The form says which, beside the credential.
    pub allow_client_credential: bool,
    /// Set on a type reached at the customer's own resource: the form asks
    /// for its address, and this is what a valid one looks like.
    pub endpoint_example: Option<&'static str>,
    /// Whether the form offers a per-model upstream name -- an Azure
    /// deployment name -- beside each enabled model.
    pub custom_upstream_ids: bool,
    /// Catalog model ids, in catalog order.
    pub models: Vec<&'static str>,
    /// The ones a `kind: decision` classifier can name: they have a decision
    /// API.
    pub decision_models: Vec<&'static str>,
    /// The ones that serve no traffic at all, so are offered nowhere but as a
    /// decision classifier.
    pub decision_only_models: Vec<&'static str>,
    /// Whether this type can serve user-added traffic models (false on
    /// decision-only types like `typesafe`).
    pub allows_added_models: bool,
    /// When non-empty, the wire options a user-added model on this type may
    /// choose between (first is the default). Empty when the type fixes one
    /// primary wire for all models.
    pub selectable_wires: Vec<&'static str>,
    /// Catalog `id -> upstream_id` mapping for matching user-added models
    /// against built-in entries.
    pub model_upstreams: std::collections::BTreeMap<&'static str, &'static str>,
}

pub fn vocabulary() -> Vocabulary {
    Vocabulary {
        method: crate::signal::Method::ALL
            .iter()
            .map(|m| m.as_str())
            .collect(),
        reserved_signal_value: crate::signal::NOT_ENOUGH_DATA,
        classifier_defaults: ClassifierDefaults {
            system_prompt: crate::classify::DEFAULT_SYSTEM_TEMPLATE,
            user_template: crate::classify::DEFAULT_USER_TEMPLATE,
        },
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
        classifier_kind: crate::classify::ClassifierKind::ALL
            .iter()
            .map(|k| k.as_str())
            .collect(),
        reasoning_effort: crate::translate::Effort::ALL
            .iter()
            .map(|e| e.as_str())
            .collect(),
        provider_type: crate::catalog::ProviderType::ALL
            .iter()
            .map(|ty| {
                let spec = ty.spec();
                ProviderTypeEntry {
                    id: ty.as_str(),
                    transport: spec.transport.as_str(),
                    billing: spec.billing.as_str(),
                    allow_client_credential: spec.allow_client_credential,
                    endpoint_example: spec.endpoint.as_ref().map(|e| e.example.as_str()),
                    custom_upstream_ids: spec.custom_upstream_ids,
                    models: spec.model_ids().collect(),
                    decision_models: spec
                        .model_ids()
                        .filter(|id| {
                            spec.model(id)
                                .is_some_and(|m| m.capabilities.decisions.is_some())
                        })
                        .collect(),
                    decision_only_models: spec
                        .model_ids()
                        .filter(|id| {
                            spec.model(id)
                                .is_some_and(|m| m.capabilities.decision_only())
                        })
                        .collect(),
                    allows_added_models: spec.serves_traffic(),
                    selectable_wires: spec
                        .selectable_wires()
                        .into_iter()
                        .map(|w| w.as_str())
                        .collect(),
                    model_upstreams: spec.model_upstreams(),
                }
            })
            .collect(),
    }
}

/// Where a YAML document stopped making sense.
///
/// Carried separately from the message because a paste box can put a caret on
/// a line and cannot parse one out of prose. serde_yaml counts from 1, and so
/// does every editor a person would have the same file open in.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceLocation {
    pub line: usize,
    pub column: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceError {
    pub message: String,
    /// Absent for a failure the parser could not place, which is rare but real
    /// -- a document that is valid YAML and not a mapping, for instance.
    pub location: Option<SourceLocation>,
}

/// The largest source document this will look at.
///
/// A bound rather than a policy: the configuration this replaced was 533 lines,
/// and a megabyte is far past anything a person pastes while leaving no useful
/// document refused. Without it an accidental paste of something enormous is
/// parsed before anything gets to object.
pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;

/// YAML source to the JSON document the rest of this module speaks.
///
/// **This is the only YAML parser in the system**, and that is the reason it is
/// here rather than in the control plane. The same text has to mean the same
/// thing whether it arrives through `router publish --config` or through a
/// paste box in a browser, and two parsers in two languages agreeing about
/// duplicate keys, about `no` as a boolean, and about octal-looking strings is
/// a thing to be verified rather than assumed. So the control plane sends the
/// source here and gets a document back.
///
/// Deliberately generic: `serde_json::Value`, not [`crate::Config`]. Parsing
/// into `Config` would drop exactly what the caller needs to complain about --
/// `ModelSpec` is `#[serde(untagged)]` with a flattened capability map, so a
/// misspelled capability is *absorbed* rather than refused, which is the
/// hazard the control plane's typed columns exist to kill. Handing back the
/// document as written lets the strict schema on the other side refuse a key
/// nothing will read.
pub fn parse_source(text: &str) -> Result<serde_json::Value, SourceError> {
    if text.len() > MAX_SOURCE_BYTES {
        return Err(SourceError {
            message: format!(
                "the document is {} bytes; the limit is {MAX_SOURCE_BYTES}",
                text.len()
            ),
            location: None,
        });
    }
    serde_yaml::from_str::<StrictValue>(text)
        .map(|strict| strict.0)
        .map_err(|error| SourceError {
            message: error.to_string(),
            location: error.location().map(|at| SourceLocation {
                line: at.line(),
                column: at.column(),
            }),
        })
}

/// A `serde_json::Value` that refuses a mapping key written twice.
///
/// Deserializing straight into `serde_json::Value` does not: a `Map` insert
/// overwrites, so `base_url:` given twice silently keeps the second and the
/// document means something its author did not write. Nothing downstream can
/// notice -- by the time the control plane's schema sees the document, one of
/// the two is already gone.
///
/// The typed path does refuse it, which is the asymmetry this closes. serde's
/// derived `Deserialize` errors with "duplicate field `id`", so
/// `router publish --config` has always caught a repeated key on a `Provider`
/// while the generic parse behind the paste box would have accepted it. Two
/// entry points, one file, different answers -- exactly what having a single
/// parser was supposed to prevent.
struct StrictValue(serde_json::Value);

impl<'de> serde::Deserialize<'de> for StrictValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictValueVisitor).map(Self)
    }
}

struct StrictValueVisitor;

impl<'de> serde::de::Visitor<'de> for StrictValueVisitor {
    type Value = serde_json::Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any YAML value")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(serde_json::Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(serde_json::Value::from(v))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(serde_json::Value::from(v))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
        Ok(serde_json::Value::from(v))
    }
    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(serde_json::Value::String(v.to_string()))
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }
    fn visit_some<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(StrictValueVisitor)
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut out = Vec::new();
        while let Some(StrictValue(item)) = seq.next_element()? {
            out.push(item);
        }
        Ok(serde_json::Value::Array(out))
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        use serde::de::Error;
        let mut out = serde_json::Map::new();
        // The key is taken as a string because that is what every key in this
        // document format is. A YAML mapping may be keyed by anything, and a
        // configuration keyed by a list is not a configuration this can
        // usefully accept -- so it is refused here rather than stringified
        // into something that looks deliberate.
        while let Some(key) = map.next_key::<String>()? {
            let StrictValue(value) = map.next_value()?;
            if out.contains_key(&key) {
                return Err(A::Error::custom(format!("duplicate key `{key}`")));
            }
            out.insert(key, value);
        }
        Ok(serde_json::Value::Object(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /// What `parse_source` promises, pinned -- because the promise is that one
    /// parser decides, and a test is the only thing that makes "one parser"
    /// mean anything to the side that does not run it.
    mod source {
        use super::*;

        #[test]
        fn parses_the_document_shape_the_configuration_file_had() {
            let document = parse_source(
                "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    models:\n      - claude-opus-5\n      - id: claude-haiku-4-5\n        supports_effort: false\n        max_input_tokens: 200000\n",
            )
            .expect("valid YAML");
            let models = &document["providers"][0]["models"];
            // A bare string and a mapping in one list: the untagged `ModelSpec`
            // shape, surviving as JSON rather than being normalised to one of
            // the two.
            assert_eq!(models[0], json!("claude-opus-5"));
            assert_eq!(models[1]["supports_effort"], json!(false));
            assert_eq!(models[1]["max_input_tokens"], json!(200_000));
        }

        /// The divergence that would otherwise be argued about rather than
        /// checked. YAML 1.1 reads `no` as false; this reads it as a string,
        /// and so does the schema on the other side.
        #[test]
        fn only_true_and_false_are_booleans() {
            let document = parse_source("a: no\nb: off\nc: yes\nd: true\n").expect("valid YAML");
            assert_eq!(document["a"], json!("no"));
            assert_eq!(document["b"], json!("off"));
            assert_eq!(document["c"], json!("yes"));
            assert_eq!(document["d"], json!(true));
        }

        /// A key written twice is a document whose author believed something
        /// that is not true about it. Silently keeping the last one is how a
        /// provider ends up with a `base_url` nobody meant.
        #[test]
        fn a_duplicate_key_is_refused() {
            let error = parse_source("id: one\nid: two\n").expect_err("a duplicate key");
            assert!(
                error.message.contains("duplicate"),
                "the message should say what is wrong: {}",
                error.message
            );
        }

        /// The paste box puts a caret here, so it has to be there.
        #[test]
        fn a_syntax_error_carries_a_line() {
            let error = parse_source("providers:\n  - id: anthropic\n   wire: oops\n")
                .expect_err("bad indentation");
            let at = error.location.expect("a location");
            assert!(at.line >= 2, "expected a line in the document, got {at:?}");
        }

        /// The document this feature exists for.
        ///
        /// `data/legacy-config.yaml` is the configuration this repository
        /// shipped until R5 deleted it, kept whole. A person migrating has this
        /// file, and both ways in have to read it: `router publish --config`
        /// does, and the control plane's paste box does. So it is parsed here
        /// rather than only described, and the two facts the import path
        /// depends on are asserted rather than assumed -- that it parses at
        /// all, and that the `*_env` fields are still in it to be stripped.
        #[test]
        fn the_example_configuration_parses_and_still_names_its_credentials() {
            let document = parse_source(include_str!("../data/legacy-config.yaml"))
                .expect("the checked-in example parses");
            let providers = document["providers"]
                .as_array()
                .expect("the example has providers");
            assert!(providers.len() >= 5, "the example got smaller than it was");

            let named: Vec<&str> = providers
                .iter()
                .filter(|p| {
                    p.as_object()
                        .is_some_and(|o| o.keys().any(|k| k.ends_with("_env")))
                })
                .filter_map(|p| p["id"].as_str())
                .collect();
            assert!(
                named.contains(&"anthropic") && named.contains(&"bedrock"),
                "the example must keep the `*_env` fields the import path strips, got {named:?}"
            );

            // The shapes the mapping has to handle, all present in one file:
            // a bare name, a glob, and a mapping carrying capabilities.
            let anthropic = providers.iter().find(|p| p["id"] == "anthropic").unwrap();
            let models = anthropic["models"].as_array().unwrap();
            assert!(models.iter().any(|m| m.as_str() == Some("claude-opus-5")));
            assert!(models.iter().any(|m| m.as_str() == Some("claude-*")));
            assert!(models
                .iter()
                .any(|m| m.get("supports_effort").is_some_and(|v| v == false)));

            assert!(document["routing"]["default"].is_array());
            assert!(document["classifier"]["model"].is_string());
        }

        /// The typed example is what a person copies, so it has to publish.
        /// `router publish` seals each `*_env` into a `credential:`; this does
        /// the same with placeholder material and then runs the validator,
        /// which compiles it exactly as a publish would.
        #[test]
        fn the_typed_example_configuration_validates() {
            let mut document = parse_source(include_str!("../data/example-config.yaml"))
                .expect("the checked-in example parses");
            for provider in document["providers"].as_array_mut().unwrap() {
                let provider = provider.as_object_mut().unwrap();
                let sealed = json!({ "nonce": "00", "ciphertext": "00" });
                if provider.remove("api_key_env").is_some() {
                    provider.insert(
                        "credential".into(),
                        json!({ "kind": "api_key", "key": sealed }),
                    );
                } else if provider.remove("bearer_token_env").is_some() {
                    provider.insert(
                        "credential".into(),
                        json!({ "kind": "bedrock_bearer", "token": sealed }),
                    );
                }
            }
            let report = validate(document);
            assert!(report.ok, "{:?}", report.errors);
            assert!(report.warnings.is_empty(), "{:?}", report.warnings);

            let options = |id: &str| -> Vec<String> {
                report
                    .aliases
                    .iter()
                    .find(|a| a.id == id)
                    .unwrap_or_else(|| panic!("no alias {id}"))
                    .options
                    .clone()
            };
            // `same_billing`: the subscription owns the bare Claude names and
            // does not fall onto metered Bedrock; two subscriptions serving
            // one model do fall onto each other.
            assert_eq!(options("claude-opus-5"), ["anthropic/claude-opus-5"]);
            assert_eq!(
                options("gpt-5.6-luna"),
                ["openai/gpt-5.6-luna", "opencode-go/gpt-5.6-luna"]
            );
            assert_eq!(options("gpt-5.5"), ["openai/gpt-5.5"]);
        }

        #[test]
        fn an_enormous_document_is_refused_before_it_is_parsed() {
            let huge = "a: 1\n".repeat(MAX_SOURCE_BYTES);
            let error = parse_source(&huge).expect_err("over the limit");
            assert!(error.message.contains("limit"), "{}", error.message);
            assert!(error.location.is_none());
        }
    }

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
                "default": ["claude-opus-5"],
                "rules": [rule(json!({ "task_type": ["coding:explore"] }), "claude-haiku-4-5")],
            },
        })
    }

    /// [`base`], as compiling answers with it: the document as sent, plus
    /// the rank of each listed model, read from the provider's price list.
    fn base_compiled() -> Value {
        let output = |model| {
            crate::pricing::price_for("anthropic", model)
                .expect("the table prices it")
                .output
        };
        let mut compiled = base();
        compiled["routing"]["rank_prices"] = json!({
            "claude-haiku-4-5": output("claude-haiku-4-5"),
            "claude-opus-5": output("claude-opus-5"),
        });
        compiled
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
                errors: vec![],
                // Untyped, so it comes back as sent, with no alias table --
                // and ranked, which is the one field compiling always writes.
                compiled: Some(base_compiled()),
                aliases: vec![],
                warnings: vec![],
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

    // ---- the lists ---------------------------------------------------------

    /// `rule` names the list: a rule's index, or null for `default`.
    #[test]
    fn an_empty_list_is_refused_naming_which() {
        let document = with(|d| routing(d)["default"] = json!([]));
        match refusal(document) {
            ValidationError::EmptyList { rule, .. } => assert_eq!(rule, None),
            other => panic!("expected EmptyList, got {other:?}"),
        }

        let document = with(|d| routing(d)["rules"][0]["models"] = json!([]));
        match refusal(document) {
            ValidationError::EmptyList { rule, .. } => assert_eq!(rule, Some(0)),
            other => panic!("expected EmptyList, got {other:?}"),
        }
    }

    /// A list entry is a bare model id, so `effort:` has nowhere to go and an
    /// object is refused as the document not parsing, with its path.
    #[test]
    fn a_list_entry_carrying_effort_is_refused_where_it_stands() {
        let document = with(|d| {
            routing(d)["rules"][0]["models"][0] =
                json!({ "model": "claude-haiku-4-5", "effort": "high" });
        });
        match refusal(document) {
            ValidationError::Parse { path, .. } => {
                assert!(path.starts_with("routing.rules[0]"), "{path}")
            }
            other => panic!("expected Parse, got {other:?}"),
        }
    }

    /// Published tiered snapshots stop loading; a person pasting one is told
    /// which field the gateway no longer reads.
    #[test]
    fn the_tiered_shape_is_refused_naming_its_field() {
        let document = with(|d| {
            routing(d)["default_tier"] = json!("t3");
        });
        match refusal(document) {
            ValidationError::Parse { message, .. } => {
                assert!(message.contains("default_tier"), "{message}")
            }
            other => panic!("expected Parse, got {other:?}"),
        }
    }

    /// What `ModelInTwoTiers` used to refuse: rank is price now, and a model
    /// has one wherever it is listed.
    #[test]
    fn a_model_may_appear_in_several_lists() {
        let document = with(|d| {
            routing(d)["default"] = json!(["claude-opus-5", "claude-haiku-4-5"]);
        });
        let report = validate(document);
        assert!(report.ok, "{report:?}");
    }

    #[test]
    fn a_list_may_not_name_one_model_twice() {
        let document = with(|d| {
            routing(d)["rules"][0]["models"] = json!(["claude-haiku-4-5", "claude-haiku-4-5"]);
        });
        match refusal(document) {
            ValidationError::DuplicateListModel { rule, model, .. } => {
                assert_eq!(rule, Some(0));
                assert_eq!(model, "claude-haiku-4-5");
            }
            other => panic!("expected DuplicateListModel, got {other:?}"),
        }
    }

    /// The compiler ranks every listed model the price table covers, so a
    /// listed model it cannot rank is one the table has no rate for -- refused
    /// at publish, naming it, rather than loaded with no place in the order.
    #[test]
    fn a_listed_model_the_price_table_does_not_cover_is_refused() {
        let document = with(|d| {
            d["providers"][0]["models"]
                .as_array_mut()
                .expect("a list")
                .push(json!("nonesuch-9"));
            routing(d)["rules"][0]["models"] = json!(["nonesuch-9"]);
        });
        match refusal(document) {
            ValidationError::MissingRankPrice { model, message } => {
                assert_eq!(model, "nonesuch-9");
                assert!(message.contains("price table"), "{message}");
            }
            other => panic!("expected MissingRankPrice, got {other:?}"),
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
    fn a_list_naming_a_model_nobody_serves_is_refused() {
        let document = with(|d| {
            routing(d)["rules"][0]["models"] = json!(["glm-5.3"]);
        });
        match refusal(document) {
            ValidationError::UnservableListModel {
                rule, model, wire, ..
            } => {
                assert_eq!(rule, Some(0));
                assert_eq!(model, "glm-5.3");
                assert_eq!(wire, "anthropic_messages");
            }
            other => panic!("expected UnservableListModel, got {other:?}"),
        }
    }

    // ---- rules -----------------------------------------------------------

    fn rule(matches: Value, model: &str) -> Value {
        json!({ "match": matches, "models": [model] })
    }

    #[test]
    fn a_label_the_classifier_never_emits_is_refused_on_every_dimension() {
        // Named, because the tuple of a dimension, a bad label and the
        // extractor for its variant is unreadable inline.
        type Extract = fn(&ValidationError) -> Option<(usize, String)>;
        let cases: [(&str, &str, Extract); 3] = [
            ("task_type", "coding:refactor", |e| match e {
                ValidationError::UnknownSignalValue { rule, name, .. } => {
                    Some((*rule, name.clone()))
                }
                _ => None,
            }),
            ("complexity", "gnarly", |e| match e {
                ValidationError::UnknownSignalValue { rule, name, .. } => {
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
                routing(d)["rules"] =
                    json!([rule(json!({ dimension: [name] }), "claude-haiku-4-5")]);
            });
            let error = refusal(document);
            let got = extract(&error)
                .unwrap_or_else(|| panic!("wrong variant for {dimension}: {error:?}"));
            assert_eq!(got, (0, name.to_string()), "{dimension}");
        }
    }

    #[test]
    fn a_rule_that_matches_on_nothing_is_refused() {
        let document = with(|d| routing(d)["rules"] = json!([rule(json!({}), "claude-haiku-4-5")]));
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
                "claude-haiku-4-5",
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
                rule(
                    json!({ "task_type": ["coding:implement"] }),
                    "claude-haiku-4-5"
                ),
                rule(json!({ "complexity": ["routine"] }), "claude-opus-5"),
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
                assert_eq!(overlap, "task_type, complexity");
            }
            other => panic!("expected AmbiguousRules, got {other:?}"),
        }
    }

    #[test]
    fn overlapping_rules_are_fine_when_one_is_strictly_narrower() {
        let document = with(|d| {
            routing(d)["rules"] = json!([
                rule(
                    json!({ "task_type": ["coding:implement"] }),
                    "claude-opus-5"
                ),
                rule(
                    json!({ "task_type": ["coding:implement"], "complexity": ["trivial"] }),
                    "claude-haiku-4-5",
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
                check_facts(name, note, case, &report);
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

    /// What the expanded snapshot must still *say*, beyond being acceptable.
    ///
    /// The verdict alone is not enough, and that was established by breaking
    /// it: renaming `upstream_id` to `upstreamId` in the TypeScript compiler,
    /// back when it wrote model entries itself, left every case passing with
    /// every Bedrock model silently losing its inference-profile id.
    ///
    /// The control plane now writes typed providers, which refuse unknown
    /// fields, so the checks here are what can still come out valid and wrong:
    /// provider order (which decides every bare name's owner), which models are
    /// enabled, a hand-written alias's options -- all derived by the TypeScript
    /// side from its **rows** -- and that each expanded model says what the
    /// catalog says, which only this side can know.
    fn check_facts(name: &str, note: &str, case: &serde_json::Value, report: &ValidationReport) {
        let facts = &case["facts"];
        let Some(provider_facts) = facts["providers"].as_array() else {
            panic!("case `{name}` carries no facts to check");
        };
        let snapshot = report
            .compiled
            .clone()
            .unwrap_or_else(|| panic!("case `{name}` was accepted with no snapshot"));
        let config = Config::from_json(snapshot)
            .unwrap_or_else(|e| panic!("case `{name}`'s snapshot does not parse: {e}"));
        assert_eq!(
            config.providers.len(),
            provider_facts.len(),
            "case `{name}`: provider count ({note})"
        );

        for (provider, expected) in config.providers.iter().zip(provider_facts) {
            let where_ = format!("case `{name}`, provider `{}`", provider.id);
            assert_eq!(provider.id, expected["id"].as_str().unwrap(), "{where_}");
            let spec = crate::catalog::ProviderType::parse(expected["type"].as_str().unwrap())
                .unwrap_or_else(|| panic!("{where_}: an accepted case names an unknown type"))
                .spec();
            let models: Vec<&str> = expected["models"]
                .as_array()
                .expect("a model list")
                .iter()
                .map(|m| m.as_str().unwrap())
                .collect();
            let enabled: Vec<&str> = provider.models.iter().map(|m| m.pattern()).collect();
            assert_eq!(enabled, models, "{where_}: enabled models");

            for model in &provider.models {
                let catalog = spec.model(model.pattern()).expect("checked above");
                // The account's own name where the rows gave one; otherwise the
                // catalog's, moved into the provider's geography on Bedrock.
                let expected = match expected["upstream_ids"][model.pattern()].as_str() {
                    Some(own) => own.to_string(),
                    None => match &provider.region {
                        Some(region) => crate::compile::in_geography(&catalog.upstream_id, region)
                            .expect("an accepted case has a geography"),
                        None => catalog.upstream_id.clone(),
                    },
                };
                assert_eq!(
                    model.upstream_template(),
                    Some(expected.as_str()),
                    "{where_}, model `{}`: upstream id",
                    model.pattern()
                );
                assert_eq!(
                    model.context_1m(),
                    catalog.context_1m,
                    "{where_}, model `{}`: 1M window",
                    model.pattern()
                );
                assert_eq!(
                    model.capabilities(),
                    catalog.capabilities,
                    "{where_}, model `{}`: capabilities",
                    model.pattern()
                );
            }
        }

        for expected in facts["aliases"].as_array().expect("an alias list") {
            let id = expected["id"].as_str().unwrap();
            let alias = config
                .aliases
                .iter()
                .flatten()
                .find(|a| a.id == id)
                .unwrap_or_else(|| panic!("case `{name}`: alias `{id}` is missing"));
            let options: Vec<&str> = alias.options.iter().map(|o| o.model.as_str()).collect();
            let wanted: Vec<&str> = expected["options"]
                .as_array()
                .unwrap()
                .iter()
                .map(|o| o.as_str().unwrap())
                .collect();
            assert_eq!(options, wanted, "case `{name}`: alias `{id}`'s options");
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
        // The ~15 `docs/internal/control-plane.md` asks for, with room to have missed
        // one rather than an exact count nobody can justify.
        assert!(refusals >= 15, "only {refusals} invariants are covered");
    }

    // ---- the vocabulary --------------------------------------------------

    #[test]
    fn the_vocabulary_offers_exactly_what_the_validator_accepts() {
        let vocabulary = vocabulary();
        assert_eq!(vocabulary.harness_prompt.len(), 11);
        assert_eq!(vocabulary.method, ["llm", "header"]);
        // Every method it offers is one a signal can be written with.
        for method in &vocabulary.method {
            let document = with(|d| {
                d["signals"] = json!([{ "name": "probe", "method": method, "values":
                    if *method == "llm" { json!([{ "name": "x" }]) } else { json!([]) } }]);
                d["classifier"] = json!({ "model": "bedrock-claude-haiku-4-5" });
            });
            let report = validate(document);
            assert!(
                !matches!(report.errors.first(), Some(ValidationError::Parse { .. })),
                "method `{method}` did not parse: {report:?}"
            );
        }
        // Every type the picker offers, with every model it offers, compiles.
        for ty in &vocabulary.provider_type {
            let mut provider = json!({ "type": ty.id, "models": ty.models });
            if ty.transport == "bedrock" {
                provider["region"] = json!("us-east-1");
            }
            if let Some(example) = ty.endpoint_example {
                provider["endpoint"] = json!(example.replace("NAME", "test"));
            }
            let report = validate(json!({ "providers": [provider] }));
            assert!(report.ok, "type `{}` was refused: {report:?}", ty.id);
        }

        // The reserved answer, which the rules editor offers on every `llm`
        // signal beside the organization's own values: a rule naming it on a
        // seed signal publishes.
        assert_eq!(vocabulary.reserved_signal_value, "not-enough-data");
        let document = with(|d| {
            routing(d)["rules"] = json!([rule(
                json!({ "complexity": [vocabulary.reserved_signal_value] }),
                "claude-haiku-4-5"
            )]);
        });
        let report = validate(document);
        assert!(report.ok, "the reserved value was refused: {report:?}");

        // The real assertion: every name it offers survives rule validation.
        // A form that offers a label this binary does not know produces a
        // configuration that reads as configured and routes nothing.
        for (dimension, names) in [("harness_prompt", &vocabulary.harness_prompt)] {
            for name in names.iter() {
                let document = with(|d| {
                    routing(d)["rules"] =
                        json!([rule(json!({ dimension: [name] }), "claude-haiku-4-5")]);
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
    fn vocabulary_exposes_added_model_metadata_per_type() {
        let vocabulary = vocabulary();
        let entry = |id: &str| {
            vocabulary
                .provider_type
                .iter()
                .find(|t| t.id == id)
                .unwrap_or_else(|| panic!("missing {id}"))
        };
        assert!(!entry("typesafe").allows_added_models);
        assert!(entry("anthropic-platform").allows_added_models);
        assert!(entry("anthropic-platform").selectable_wires.is_empty());
        assert_eq!(
            entry("bedrock").selectable_wires,
            vec![
                "anthropic_messages",
                "openai_responses",
                "openai_chat_completions"
            ]
        );
        assert_eq!(
            entry("bedrock")
                .model_upstreams
                .get("claude-opus-5")
                .copied(),
            Some("us.anthropic.claude-opus-5")
        );
        assert_eq!(
            entry("fireworks")
                .model_upstreams
                .get("qwen3.8-max")
                .copied(),
            Some("accounts/fireworks/models/qwen3p8-max")
        );
    }

    // ---- typed providers (docs/internal/provider-types-and-catalog.md) --------------

    fn typed() -> Value {
        json!({
            "routing": {
                "bare_alias_fallback": "any",
                "model_id": "tuneloop-auto",
                "default": ["anthropic/claude-opus-5", "bedrock/claude-opus-5"],
                "rules": [
                    { "match": { "task_type": ["coding:explore"] }, "models": ["anthropic/claude-haiku-4-5"] },
                ],
            },
            "providers": [
                {
                    "id": "anthropic",
                    "type": "anthropic-subscription",
                    "models": ["claude-opus-5", "claude-haiku-4-5"],
                },
                {
                    "id": "bedrock",
                    "type": "bedrock",
                    "region": "us-east-1",
                    "credential": sealed_bearer(),
                    "models": ["claude-opus-5"],
                },
            ],
        })
    }

    /// A classifier on a subscription has no credential to call with -- the
    /// provider forwards each caller's -- and is refused at publish, where it
    /// was refused only when the gateway built it.
    #[test]
    fn a_classifier_on_a_forwarding_provider_is_refused() {
        let mut doc = typed();
        doc["classifier"] = json!({ "model": "anthropic/claude-haiku-4-5" });
        match refusal(doc) {
            ValidationError::ClassifierUnresolvable { reason, .. } => {
                assert!(reason.contains("forwards each caller"), "{reason}")
            }
            other => panic!("expected ClassifierUnresolvable, got {other:?}"),
        }
    }

    /// A decision classifier needs a model with a decision API, and a
    /// decision-only model can be nothing but a decision classifier.
    #[test]
    fn decision_models_answer_the_classifier_and_nothing_else() {
        let mut doc = typed();
        doc["providers"].as_array_mut().unwrap().push(json!({
            "id": "typesafe", "type": "typesafe",
            "credential": sealed_api_key(), "models": ["jev-1.13"],
        }));
        doc["classifier"] = json!({ "kind": "decision", "model": "typesafe/jev-1.13" });
        let report = validate(doc.clone());
        assert!(report.ok, "{report:?}");
        assert!(
            !report.aliases.iter().any(|a| a.id == "jev-1.13"),
            "a decision model gets no alias"
        );

        doc["classifier"] = json!({ "kind": "llm", "model": "typesafe/jev-1.13" });
        assert!(matches!(
            refusal(doc.clone()),
            ValidationError::ClassifierUnresolvable { .. }
        ));

        doc["classifier"] = json!({ "kind": "decision", "model": "bedrock/claude-opus-5" });
        assert!(matches!(
            refusal(doc.clone()),
            ValidationError::ClassifierUnresolvable { .. }
        ));

        doc["classifier"] = json!({ "kind": "decision", "model": "typesafe/jev-1.13" });
        doc["routing"]["rules"][0]["models"] = json!(["typesafe/jev-1.13"]);
        let report = validate(doc);
        assert!(!report.ok, "a decision model in a list: {report:?}");
    }

    /// Jev is served by TypeSafe directly, and an OpenRouter type serving only
    /// Jev was one model behind a second key for nothing. OpenRouter comes back,
    /// if it does, as a provider of its whole catalog.
    #[test]
    fn openrouter_is_not_a_provider_type() {
        let mut doc = typed();
        doc["providers"].as_array_mut().unwrap().push(json!({
            "id": "openrouter", "type": "openrouter",
            "credential": sealed_api_key(), "models": ["jev-1.13"],
        }));
        assert!(
            matches!(refusal(doc), ValidationError::UnknownType { .. }),
            "openrouter compiled"
        );
    }

    /// An organization that adds values to `task_type` and routes on them
    /// publishes. It did not: the validator deserialized the document itself
    /// and never handed `signals:` to `routing:`, so every rule was checked
    /// against the seed and `strategy` was refused as a label the classifier
    /// never emits -- on the one path a person's edits have to pass.
    #[test]
    fn a_rule_on_a_value_the_organization_added_publishes() {
        let mut doc = typed();
        let mut seed = serde_json::to_value(crate::signal::Signals::seed()).unwrap();
        for v in ["strategy", "model_training"] {
            seed[0]["values"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name": v, "description": ""}));
        }
        doc["signals"] = seed;
        // On the provider with a credential of its own: a subscription forwards
        // each caller's, and the classifier has no caller.
        doc["classifier"] = json!({ "model": "bedrock/claude-opus-5" });
        doc["routing"]["rules"] = json!([
            { "match": { "task_type": ["strategy"] }, "models": ["anthropic/claude-opus-5"] },
            { "match": { "task_type": ["model_training"] }, "models": ["anthropic/claude-haiku-4-5"] },
        ]);
        let report = validate(doc.clone());
        assert!(report.ok, "{report:?}");

        // ...and the edited list is what is checked, not merely accepted: a
        // value neither list has is still refused, naming the edited values.
        doc["routing"]["rules"] = json!([{ "match": { "task_type": ["knitting"] }, "models": ["anthropic/claude-opus-5"] }]);
        match refusal(doc) {
            ValidationError::UnknownSignalValue { message, .. } => {
                assert!(message.contains("strategy"), "{message}")
            }
            other => panic!("expected UnknownSignalValue, got {other:?}"),
        }
    }

    /// `not-enough-data` is the platform's answer on every `llm` signal: a
    /// rule may name it on a signal that never lists it, and a signal that
    /// lists it is refused, naming the signal.
    #[test]
    fn not_enough_data_is_matchable_and_not_definable() {
        let mut doc = typed();
        doc["classifier"] = json!({ "model": "bedrock/claude-opus-5" });
        doc["routing"]["rules"] = json!([{ "match": { "complexity": ["not-enough-data"] }, "models": ["anthropic/claude-opus-5"] }]);
        let report = validate(doc.clone());
        assert!(report.ok, "{report:?}");

        let mut seed = serde_json::to_value(crate::signal::Signals::seed()).unwrap();
        seed[1]["values"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name": "not-enough-data", "description": ""}));
        doc["signals"] = seed;
        match refusal(doc) {
            ValidationError::InvalidSignal { signal, message } => {
                assert_eq!(signal.as_deref(), Some("complexity"));
                assert!(message.contains("reserved"), "{message}");
            }
            other => panic!("expected InvalidSignal, got {other:?}"),
        }
    }

    fn sealed_bearer() -> Value {
        json!({ "kind": "bedrock_bearer", "token": { "nonce": "00", "ciphertext": "00" } })
    }

    fn sealed_api_key() -> Value {
        json!({ "kind": "api_key", "key": { "nonce": "00", "ciphertext": "00" } })
    }

    /// Publish answers with the document to store: expanded, with the alias
    /// table the compiler derived, and the table itself for a person to read.
    #[test]
    fn a_typed_document_is_accepted_and_answered_with_its_compiled_form() {
        let report = validate(typed());
        assert!(report.ok, "{report:?}");
        let compiled = report.compiled.expect("an accepted document is compiled");
        assert_eq!(compiled["providers"][1]["transport"], json!("bedrock"));
        assert!(compiled["routing"].get("bare_alias_fallback").is_none());
        assert_eq!(
            compiled["aliases"][0],
            json!({
                "id": "claude-opus-5",
                "context_1m": true,
                "options": [
                    { "model": "anthropic/claude-opus-5" },
                    { "model": "bedrock/claude-opus-5" },
                ],
            })
        );
        assert_eq!(report.aliases.len(), 2);
        // What was stored is what the gateway will load.
        assert!(
            validate(compiled).ok,
            "a compiled document validates as it is"
        );
    }

    /// A list is already a fallback chain; nesting an alias's inside it would
    /// make the order a request is tried in depend on two tables.
    #[test]
    fn a_list_names_namespaced_ids_not_aliases() {
        let mut document = typed();
        document["routing"]["rules"][0]["models"][0] = json!("claude-haiku-4-5");
        match refusal(document) {
            ValidationError::ListNamesAlias { rule, model, .. } => {
                assert_eq!((rule, model.as_str()), (Some(0), "claude-haiku-4-5"))
            }
            other => panic!("{other:?}"),
        }
    }

    /// The typed example of what compiling ranks by: each namespaced model at
    /// its own provider's price list, so the subscription and Bedrock Opus
    /// rank alike.
    #[test]
    fn a_typed_document_is_ranked_by_namespaced_id() {
        let report = validate(typed());
        assert!(report.ok, "{report:?}");
        let ranks = &report.compiled.expect("compiled")["routing"]["rank_prices"];
        assert_eq!(
            ranks["anthropic/claude-opus-5"],
            ranks["bedrock/claude-opus-5"]
        );
        assert!(
            ranks["anthropic/claude-haiku-4-5"].as_f64()
                < ranks["anthropic/claude-opus-5"].as_f64(),
            "{ranks}"
        );
    }

    /// §6: a missing price is a publish error, not a silent zero. Shown on a
    /// hand-compiled namespaced snapshot, since the catalog itself is held to
    /// being fully priced by a test of its own.
    #[test]
    fn a_namespaced_model_with_no_price_is_refused() {
        let document = json!({
            "providers": [{
                "id": "local",
                "wire": "anthropic_messages",
                "base_url": "https://local.test",
                "models": [{ "id": "nonesuch-9", "upstream_id": "nonesuch-9" }],
            }],
            "aliases": [],
        });
        match refusal(document) {
            ValidationError::MissingPrice {
                model, list, key, ..
            } => assert_eq!(
                (model.as_str(), list.as_str(), key.as_str()),
                ("local/nonesuch-9", "anthropic", "nonesuch-9")
            ),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_compile_refusal_names_its_provider_and_field() {
        let mut document = typed();
        document["providers"][0]["wire"] = json!("openai_responses");
        match refusal(document) {
            ValidationError::FixedByType {
                provider, field, ..
            } => assert_eq!((provider.as_str(), field.as_str()), ("anthropic", "wire")),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_alias_owned_by_a_provider_with_no_credential_is_a_warning_not_a_refusal() {
        let mut document = typed();
        document["providers"][1]
            .as_object_mut()
            .unwrap()
            .remove("credential");
        document.as_object_mut().unwrap().remove("routing");
        // Bedrock now owns `claude-opus-5`. A subscription owner would not be
        // warned about: its callers bring their own credential.
        document["providers"][0]["models"] = json!(["claude-haiku-4-5"]);
        let report = validate(document);
        assert!(report.ok, "{report:?}");
        assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    }

    #[test]
    fn a_refusal_serializes_with_its_kind_and_its_fields() {
        // The wire contract the control plane binds to.
        let document = with(|d| routing(d)["default"] = json!([]));
        let report = validate(document);
        let json = serde_json::to_value(&report).expect("a report serializes");
        assert_eq!(json["ok"], json!(false));
        assert_eq!(json["errors"][0]["kind"], json!("EmptyList"));
        assert_eq!(
            json["errors"][0]["rule"],
            json!(null),
            "null names the default list"
        );
        assert!(json["errors"][0]["message"].is_string());
    }

    /// docs/internal/custom-providers.md: a custom provider publishes, and its models
    /// route once they carry rates, as a study's draft needs them to.
    #[test]
    fn a_custom_provider_publishes_and_its_priced_models_route() {
        let custom = |rates: Value| {
            json!({
                "providers": [{
                    "id": "openrouter",
                    "type": "custom",
                    "base_url": "https://openrouter.ai/api",
                    "wires": ["anthropic_messages", "openai_responses"],
                    "models": [
                        {"id": "anthropic/claude-opus-5.5", "rates": rates},
                        "moonshotai/kimi-k3",
                    ],
                }],
                "routing": {
                    "model_id": "tuneloop-auto",
                    "default": ["openrouter/anthropic/claude-opus-5.5"],
                    "rules": [],
                },
            })
        };
        let report = validate(custom(json!({"input": 5, "output": 25})));
        assert!(report.ok, "{:?}", report.errors);
        let compiled = report.compiled.expect("a snapshot");
        assert_eq!(
            compiled["routing"]["rank_prices"],
            json!({"openrouter/anthropic/claude-opus-5.5": 25.0})
        );

        let mut unranked = custom(json!({"input": 5, "output": 25}));
        unranked["routing"]["default"] = json!(["openrouter/moonshotai/kimi-k3"]);
        let refused = format!("{:?}", refusal(unranked));
        assert!(refused.contains("`rates`"), "{refused}");
    }
}
