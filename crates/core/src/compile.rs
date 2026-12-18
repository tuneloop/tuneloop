//! Authored configuration -> the snapshot the gateway serves.
//!
//! `docs/internal/provider-types-and-catalog.md`. A person writes providers by
//! [`ProviderType`]: an instance name, a credential, a region for Bedrock, and
//! which of the type's models to enable. This expands each into the full
//! [`crate::config::Provider`] the gateway has always read, and derives the
//! `aliases:` table that decides which provider a bare model name reaches.
//!
//! **Expansion happens here, at publish, and the snapshot stores its output.**
//! The gateway never reads the catalog. A gateway release that edits
//! `providers.json` therefore changes nothing about an organization until it
//! republishes -- the type is an input to publishing, not a runtime decision.
//!
//! **So does ranking** (docs/internal/tierless-routing.md). Every listed model's output
//! price is read from the price table here and written as
//! `routing.rank_prices`, and the gateway ranks by those numbers alone: a
//! release that changes a price reorders nothing until a republish, and the
//! publish diff shows the new numbers.
//!
//! ## Two kinds of document pass through unchanged
//!
//! A document in which no provider names a `type:` is either one written before
//! types existed or a snapshot this function already produced (its providers are
//! expanded and carry no type). Both are returned as they are -- but for
//! `rank_prices`, which compiling always writes -- which keeps the control plane
//! -- which still writes untyped providers -- publishing, and makes compiling
//! idempotent. Whether such a document is *valid* is [`crate::validate`]'s
//! question, same as ever.
//!
//! What is refused is a mixture: typed and untyped providers in one document
//! would put hand-configured models into a namespaced alias table built from
//! catalog ids, and there is no reading of that which is not a guess.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::catalog::{CatalogModel, EndpointSpec, ProviderType};
use crate::config::{Alias, AliasOption, Billing, PriceRef, Transport};

/// What happens to the bare name of a model two providers both serve.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BareAliasFallback {
    /// The alias has exactly its owner.
    #[default]
    None,
    /// Add the providers whose billing matches the owner's, so a subscription
    /// never falls onto metered credit.
    SameBilling,
    /// Add every other provider with the model enabled.
    Any,
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum CompileError {
    #[error("the configuration is not a mapping with a `providers:` list")]
    NotAConfiguration,
    #[error("providers[{index}] is not a mapping")]
    NotAProvider { index: usize },
    #[error(
        "provider `{provider}` names no `type:`, and {typed} other provider(s) do; every provider \
         names one of: {known}"
    )]
    Untyped {
        provider: String,
        typed: usize,
        known: String,
    },
    #[error("provider `{provider}` has type `{found}`, which is not one of: {known}")]
    UnknownType {
        provider: String,
        found: String,
        known: String,
    },
    #[error(
        "provider `{provider}` is a `{provider_type}`, which fixes `{field}`; remove it from the \
         configuration"
    )]
    FixedByType {
        provider: String,
        provider_type: ProviderType,
        field: String,
    },
    #[error("provider `{provider}`: `{field}` is not a field a typed provider takes")]
    UnknownField { provider: String, field: String },
    #[error("provider `{provider}`: `{field}` {problem}")]
    BadField {
        provider: String,
        field: String,
        problem: String,
    },
    #[error(
        "provider `{provider}` is a `{provider_type}`; only a `bedrock` provider takes a region"
    )]
    RegionNotApplicable {
        provider: String,
        provider_type: ProviderType,
    },
    #[error("provider `{provider}` is a `bedrock` provider and needs a `region:`")]
    MissingRegion { provider: String },
    #[error(
        "provider `{provider}` is a `bedrock` provider in `{region}`, and `{model}` is reached \
         through a cross-region inference profile this gateway has no geography for in that \
         region; use a `us-`, `eu-` or `ap-` region"
    )]
    NoInferenceProfile {
        provider: String,
        region: String,
        model: String,
    },
    #[error(
        "provider `{provider}` is a `{provider_type}`, which is reached at your own resource; \
         give its address as `endpoint:`, like {example}"
    )]
    MissingEndpoint {
        provider: String,
        provider_type: ProviderType,
        example: String,
    },
    #[error(
        "provider `{provider}` is a `{provider_type}`, whose address is fixed; only a provider \
         reached at your own resource takes an `endpoint:`"
    )]
    EndpointNotApplicable {
        provider: String,
        provider_type: ProviderType,
    },
    #[error(
        "provider `{provider}` names `{model}` as `{upstream_id}`, but a `{provider_type}` \
         serves each model under the catalog's own name; list it as `{model}`"
    )]
    UpstreamIdNotApplicable {
        provider: String,
        provider_type: ProviderType,
        model: String,
        upstream_id: String,
    },
    #[error(
        "provider `{provider}` enables `{model}`, which a `{provider_type}` does not serve; it \
         serves: {known}"
    )]
    UnknownModel {
        provider: String,
        provider_type: ProviderType,
        model: String,
        known: String,
    },
    #[error("provider `{provider}` enables `{model}` twice")]
    DuplicateModel { provider: String, model: String },
    #[error("routing.bare_alias_fallback {problem}")]
    BadFallback { problem: String },
    #[error("aliases: {problem}")]
    BadAliases { problem: String },
}

/// How one alias came to be, for the publish view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AliasSource {
    /// Derived from the enabled model lists.
    Generated,
    /// Written under `aliases:`, taken as written.
    HandWritten,
}

/// One row of the alias table a publish reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AliasReport {
    pub id: String,
    pub source: AliasSource,
    /// The namespaced ids, in the order they are tried.
    pub options: Vec<String>,
    /// For a generated alias: the owner's position in `providers:`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_position: Option<usize>,
    /// For a generated alias: the policy that chose the options after the
    /// owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<BareAliasFallback>,
}

impl std::fmt::Display for AliasReport {
    /// `claude-opus-5 → anthropic/claude-opus-5 (owner, position 0),
    /// bedrock/claude-opus-5 (fallback: any)` -- the line the doc's §4 shows.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} → ", self.id)?;
        for (i, option) in self.options.iter().enumerate() {
            if i > 0 {
                f.write_str(", ")?;
            }
            f.write_str(option)?;
            match (&self.source, i, self.owner_position, self.fallback) {
                (AliasSource::HandWritten, 0, _, _) => f.write_str(" (hand-written)")?,
                (AliasSource::Generated, 0, Some(pos), _) if self.options.len() == 1 => {
                    write!(f, " (owner, position {pos}, only option)")?
                }
                (AliasSource::Generated, 0, Some(pos), _) => write!(f, " (owner, position {pos})")?,
                (AliasSource::Generated, _, _, Some(policy)) => {
                    let name = match policy {
                        BareAliasFallback::None => "none",
                        BareAliasFallback::SameBilling => "same_billing",
                        BareAliasFallback::Any => "any",
                    };
                    write!(f, " (fallback: {name})")?
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// A compiled document and what compiling it decided.
#[derive(Debug, Clone, PartialEq)]
pub struct Compiled {
    /// The snapshot: `Config`'s shape, every provider expanded.
    pub document: Value,
    /// Empty when the document passed through unchanged.
    pub aliases: Vec<AliasReport>,
    /// Things that publish but will not do what a person probably expects.
    pub warnings: Vec<String>,
}

/// The fields a typed provider may carry. Everything else on a `Provider` is
/// the type's.
const AUTHORED_FIELDS: [&str; 6] = ["id", "type", "credential", "region", "endpoint", "models"];

/// `Provider` fields the type fixes, named so the refusal can say so rather
/// than calling a familiar field unknown.
const FIXED_FIELDS: [&str; 11] = [
    "wire",
    "transport",
    "base_url",
    "allow_client_credential",
    "provider_type",
    "strip_path_prefix",
    "refused_betas",
    "bearer_auth",
    "optional",
    "billing",
    "price_list",
];

pub fn compile(document: Value) -> Result<Compiled, CompileError> {
    let Value::Object(mut root) = document else {
        return Err(CompileError::NotAConfiguration);
    };
    let Some(Value::Array(providers)) = root.get("providers") else {
        return Err(CompileError::NotAConfiguration);
    };

    let typed = providers.iter().filter(|p| p.get("type").is_some()).count();
    let fallback = take_fallback(&mut root)?;
    drop_defaults(&mut root);
    if typed == 0 {
        if fallback.is_some() {
            return Err(CompileError::BadFallback {
                problem: "only applies to typed providers, and no provider names a `type:`"
                    .to_string(),
            });
        }
        write_rank_prices(&mut root);
        return Ok(Compiled {
            document: Value::Object(root),
            aliases: Vec::new(),
            warnings: Vec::new(),
        });
    }
    let fallback = fallback.unwrap_or_default();

    let providers = match root.get("providers") {
        Some(Value::Array(providers)) => providers.clone(),
        _ => unreachable!("checked above"),
    };
    let mut expanded = Vec::with_capacity(providers.len());
    for (index, provider) in providers.iter().enumerate() {
        let Value::Object(provider) = provider else {
            return Err(CompileError::NotAProvider { index });
        };
        expanded.push(expand(provider, typed)?);
    }

    let hand_written = match root.remove("aliases") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) => {
            serde_json::from_value::<Vec<Alias>>(value).map_err(|e| CompileError::BadAliases {
                problem: e.to_string(),
            })?
        }
    };
    let (aliases, report) = alias_table(&expanded, fallback, hand_written);

    let mut warnings = Vec::new();
    for row in &report {
        let Some(owner) = row.options.first() else {
            continue;
        };
        let provider_id = owner.split('/').next().unwrap_or_default();
        if let Some(provider) = expanded.iter().find(|p| p.id == provider_id) {
            if provider.credential_missing && !provider.forwards_caller {
                warnings.push(format!(
                    "`{}` is owned by `{provider_id}`, which has no credential: the bare name will \
                     be refused while `{owner}` is unavailable",
                    row.id
                ));
            }
        }
    }
    warnings.extend(subscription_only_lists(&root, &expanded));
    let climbs = subscription_first(&mut root, &expanded);
    let subscription_types: Vec<(String, ProviderType)> = expanded
        .iter()
        .filter(|p| p.forwards_caller)
        .map(|p| (p.id.clone(), p.provider_type))
        .collect();

    root.insert(
        "providers".to_string(),
        Value::Array(expanded.into_iter().map(|p| p.document).collect()),
    );
    root.insert(
        "aliases".to_string(),
        serde_json::to_value(aliases).expect("an alias is strings"),
    );
    // Last, because a price is the registry's answer and the registry is built
    // from the finished document: expanded providers and the alias table.
    let ranks = write_rank_prices(&mut root);
    if climbs {
        warnings.extend(lists_without_a_subscription(
            &root,
            &subscription_types,
            &ranks,
        ));
    }
    Ok(Compiled {
        document: Value::Object(root),
        aliases: report,
        warnings,
    })
}

/// `routing.use_subscription_models_first`, resolved and written into the
/// snapshot either way, so a compiled document says what it routes by: absent
/// is only ever a snapshot from before the flag, which routes with it off.
///
/// Unset, it is on exactly when a provider forwards the caller's own
/// subscription. A flat plan the organization holds itself is not that: one
/// shared OpenCode Go plan preferred first for every caller would be drained
/// by the whole organization at once. Returns the resolved value.
fn subscription_first(root: &mut Map<String, Value>, expanded: &[Expanded]) -> bool {
    let Some(Value::Object(routing)) = root.get_mut("routing") else {
        return false;
    };
    let key = "use_subscription_models_first";
    let resolved = match routing.get(key) {
        Some(Value::Bool(set)) => *set,
        // Anything else is the parser's to refuse, with a path, below.
        Some(_) => return false,
        None => expanded.iter().any(|p| p.forwards_caller),
    };
    routing.insert(key.to_string(), json!(resolved));
    resolved
}

/// The lists a routing block names, as `(list, models)`: the default first,
/// then each rule's. Read off the JSON, because compiling runs before anything
/// parses the document into a [`crate::routing::Routing`].
fn lists_of(root: &Map<String, Value>) -> Vec<(crate::routing::List, Vec<&str>)> {
    let Some(routing) = root.get("routing") else {
        return Vec::new();
    };
    fn models(value: Option<&Value>) -> Vec<&str> {
        value
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    }
    let mut lists = vec![(
        crate::routing::List::Default,
        models(routing.get("default")),
    )];
    for (index, rule) in routing
        .get("rules")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        lists.push((
            crate::routing::List::Rule(index),
            models(rule.get("models")),
        ));
    }
    lists
}

/// `routing.rank_prices`, written for every listed model the price table
/// covers and returned: each one's output price per million tokens, from the
/// price list its provider uses -- the same `price_key` that
/// [`crate::config::Config::check_prices`] checks.
///
/// Always written, over anything authored, so a number cannot outlive the
/// table it was read from. A model the table does not cover is left out, and
/// `Routing::check_servable` refuses it by name. A document that does not parse
/// or resolve is left as it is: the validator reports why, with a path.
fn write_rank_prices(root: &mut Map<String, Value>) -> BTreeMap<String, f64> {
    let listed: Vec<String> = lists_of(root)
        .into_iter()
        .flat_map(|(_, models)| models)
        .map(str::to_string)
        .collect();
    if listed.is_empty() {
        return BTreeMap::new();
    }
    let Some(ranks) = rank_prices(&Value::Object(root.clone()), &listed) else {
        return BTreeMap::new();
    };
    if let Some(Value::Object(routing)) = root.get_mut("routing") {
        routing.insert("rank_prices".to_string(), json!(ranks));
    }
    ranks
}

/// The registry this document describes, asked for each listed model's price.
///
/// Built with placeholder credentials ([`crate::config::structural_opener`]),
/// as the validator builds it: a price is a fact about a model, not a key. A
/// model is priced at its own wire, as `check_prices` prices it; one served
/// only by a legacy glob is resolved for a client instead.
fn rank_prices(document: &Value, listed: &[String]) -> Option<BTreeMap<String, f64>> {
    use crate::config::{structural_opener, Config, Wire};
    let config = Config::from_json(document.clone()).ok()?;
    let providers = config.clone().resolve(&structural_opener()).ok()?;
    let registry = config.registry(providers).ok()?;
    let output = |model: &crate::registry::Resolved| model.rates().map(|price| price.output);
    let mut own_wire: BTreeMap<String, Option<f64>> = BTreeMap::new();
    for model in registry.exact_models() {
        own_wire.insert(model.gateway_model.clone(), output(&model));
    }
    Some(
        listed
            .iter()
            .filter_map(|model| {
                let price = match own_wire.get(model) {
                    Some(price) => *price,
                    None => [Wire::AnthropicMessages, Wire::OpenaiResponses]
                        .into_iter()
                        .find_map(|wire| registry.resolve(model, wire).ok())
                        .and_then(|resolved| output(&resolved)),
                };
                Some((model.clone(), price?))
            })
            .collect(),
    )
}

/// Under the flag, lists that send a subscription type's callers somewhere
/// dearer: the list's pick is not of the type and the list names none of it
/// priced at or above the pick, so those callers take the cheapest model of
/// the type that any list names at or above it -- or are served metered, if no
/// list does. A type no list names is left alone: nothing moves for it, and
/// its callers route as they would without the flag.
fn lists_without_a_subscription(
    root: &Map<String, Value>,
    subscriptions: &[(String, ProviderType)],
    ranks: &BTreeMap<String, f64>,
) -> Vec<String> {
    let lists = lists_of(root);
    let type_of = |model: &str| {
        let provider_id = model.split('/').next().unwrap_or_default();
        subscriptions
            .iter()
            .find(|(id, _)| id == provider_id)
            .map(|(_, ty)| *ty)
    };
    let mut types: Vec<ProviderType> = subscriptions.iter().map(|(_, ty)| *ty).collect();
    types.sort();
    types.dedup();

    let mut warnings = Vec::new();
    for ty in types {
        let of_type = |model: &str| type_of(model) == Some(ty);
        if !lists
            .iter()
            .any(|(_, models)| models.iter().any(|m| of_type(m)))
        {
            continue;
        }
        for (list, models) in &lists {
            let Some(pick) = models.first().copied() else {
                continue;
            };
            let Some(floor) = ranks.get(pick).copied() else {
                continue;
            };
            let at_or_above = |model: &str| ranks.get(model).is_some_and(|rank| *rank >= floor);
            if of_type(pick) || models.iter().any(|m| at_or_above(m) && of_type(m)) {
                continue;
            }
            let landing = lists
                .iter()
                .flat_map(|(_, models)| models.iter().copied())
                .filter(|m| of_type(m) && at_or_above(m))
                .min_by(|a, b| ranks[*a].total_cmp(&ranks[*b]));
            let landing = match landing {
                Some(model) => format!("move to `{model}`"),
                None => "are served from its own models, since no list names one".to_string(),
            };
            warnings.push(format!(
                "{list} names no `{}` model priced at or above `{pick}`: with \
                 `use_subscription_models_first`, those callers' turns there {landing}.",
                ty.as_str()
            ));
        }
    }
    warnings
}

/// Lists that only a caller's own subscription can serve.
///
/// Every model forwards the caller's credential and the organization holds
/// none of its own for any of them, so a caller who did not bring the right
/// subscription has nothing to be served from. Routing does not move such a
/// caller to another list: a list with nothing servable falls back to its
/// head, and the head refuses.
fn subscription_only_lists(root: &Map<String, Value>, expanded: &[Expanded]) -> Vec<String> {
    let needs_the_callers = |model: &str| {
        let provider_id = model.split('/').next().unwrap_or_default();
        expanded
            .iter()
            .any(|p| p.id == provider_id && p.forwards_caller && p.credential_missing)
    };
    lists_of(root)
        .into_iter()
        .filter(|(_, models)| !models.is_empty() && models.iter().all(|m| needs_the_callers(m)))
        .map(|(list, models)| {
            format!(
                "{list} is served only from callers' own subscriptions ({}), and this \
                 organization holds no credential for them: a caller without one is refused \
                 there. Add a model on the organization's own account.",
                models
                    .iter()
                    .map(|m| format!("`{m}`"))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })
        .collect()
}

/// Remove what says only "the default": a `signals:` block equal to the seed,
/// and a classifier template equal to the one this gateway ships.
///
/// The control plane writes every organization's signals as rows and compiles
/// them all, because the rows are what a person edits. But a document that
/// spells out the seed means exactly what one that omits it means, and a
/// snapshot that grew a `signals:` block on every organization's next publish
/// would be a diff nobody made (signals.md §11: a configuration published
/// before and after the migration compiles to the same document). So the seed
/// is recognised here, where it is defined, rather than copied into
/// TypeScript to be compared against there.
fn drop_defaults(root: &mut Map<String, Value>) {
    let is_seed = root
        .get("signals")
        .and_then(|v| serde_json::from_value::<crate::signal::Signals>(v.clone()).ok())
        .is_some_and(|signals| signals == crate::signal::Signals::seed());
    if is_seed {
        root.remove("signals");
    }
    if let Some(Value::Object(classifier)) = root.get_mut("classifier") {
        for (field, default) in [
            ("system_prompt", crate::classify::DEFAULT_SYSTEM_TEMPLATE),
            ("user_template", crate::classify::DEFAULT_USER_TEMPLATE),
        ] {
            if classifier.get(field).and_then(Value::as_str) == Some(default) {
                classifier.remove(field);
            }
        }
    }
}

/// `routing.bare_alias_fallback`, removed from the document: it is an input to
/// alias generation and `Routing` has no such field. A `routing:` section
/// holding nothing else goes with it -- the key exists to configure aliases,
/// and leaving an empty `routing:` would read as auto-routing half set up.
fn take_fallback(root: &mut Map<String, Value>) -> Result<Option<BareAliasFallback>, CompileError> {
    let Some(Value::Object(routing)) = root.get_mut("routing") else {
        return Ok(None);
    };
    let Some(value) = routing.remove("bare_alias_fallback") else {
        return Ok(None);
    };
    if routing.is_empty() {
        root.remove("routing");
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| CompileError::BadFallback {
            problem: format!("must be one of none, same_billing, any: {e}"),
        })
}

/// One provider, expanded, with what alias generation needs beside it.
struct Expanded {
    id: String,
    provider_type: ProviderType,
    /// Whether the type forwards the caller's own credential. See
    /// `TypeSpec::allow_client_credential`.
    forwards_caller: bool,
    billing: Billing,
    /// Catalog ids, in the order enabled. Empty for a custom provider, whose
    /// models are no catalog's and so own no bare alias.
    models: Vec<CatalogModel>,
    credential_missing: bool,
    document: Value,
}

fn known_types() -> String {
    ProviderType::ALL
        .iter()
        .chain([&ProviderType::Custom])
        .map(|t| t.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

fn expand(provider: &Map<String, Value>, typed: usize) -> Result<Expanded, CompileError> {
    let named_id = provider.get("id").and_then(Value::as_str);
    let label = named_id.unwrap_or("<unnamed>").to_string();

    if provider.get("type").and_then(Value::as_str) == Some(ProviderType::Custom.as_str()) {
        return expand_custom(provider);
    }
    let provider_type = match provider.get("type") {
        None => {
            return Err(CompileError::Untyped {
                provider: label,
                typed,
                known: known_types(),
            })
        }
        Some(value) => {
            let found = value.as_str().unwrap_or_default();
            ProviderType::parse(found).ok_or_else(|| CompileError::UnknownType {
                provider: label.clone(),
                found: value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_string),
                known: known_types(),
            })?
        }
    };
    // The instance name defaults to the type's, which is the common case of
    // one account per type.
    let id = named_id.unwrap_or(provider_type.as_str()).to_string();

    for field in provider.keys() {
        if FIXED_FIELDS.contains(&field.as_str()) {
            return Err(CompileError::FixedByType {
                provider: id,
                provider_type,
                field: field.clone(),
            });
        }
        if !AUTHORED_FIELDS.contains(&field.as_str()) {
            return Err(CompileError::UnknownField {
                provider: id,
                field: field.clone(),
            });
        }
    }
    let bad = |field: &str, problem: &str| CompileError::BadField {
        provider: id.clone(),
        field: field.to_string(),
        problem: problem.to_string(),
    };
    if provider.get("id").is_some() && named_id.is_none() {
        return Err(bad("id", "must be a string"));
    }
    if id.contains('/') {
        return Err(bad(
            "id",
            "must not contain `/`: it is the `<provider>/` half of every model id this serves",
        ));
    }

    let spec = provider_type.spec();
    let region = match provider.get("region") {
        None | Some(Value::Null) => None,
        Some(Value::String(region)) if crate::bedrock::is_region(region) => Some(region.clone()),
        Some(Value::String(_)) => {
            return Err(bad(
                "region",
                "must be an AWS region name, like `us-east-1`: it becomes the host the \
                 credential is sent to",
            ))
        }
        Some(_) => return Err(bad("region", "must be a string")),
    };
    match (spec.transport, &region) {
        (Transport::Bedrock, None) => return Err(CompileError::MissingRegion { provider: id }),
        (Transport::Http, Some(_)) => {
            return Err(CompileError::RegionNotApplicable {
                provider: id,
                provider_type,
            })
        }
        _ => {}
    }

    let endpoint = match (&spec.endpoint, provider.get("endpoint")) {
        (None, None | Some(Value::Null)) => None,
        (None, Some(_)) => {
            return Err(CompileError::EndpointNotApplicable {
                provider: id,
                provider_type,
            })
        }
        (Some(endpoint), None | Some(Value::Null)) => {
            return Err(CompileError::MissingEndpoint {
                provider: id,
                provider_type,
                example: endpoint.example.clone(),
            })
        }
        (Some(endpoint), Some(Value::String(raw))) => {
            Some(check_endpoint(raw, endpoint).map_err(|problem| bad("endpoint", &problem))?)
        }
        (Some(_), Some(_)) => return Err(bad("endpoint", "must be a string")),
    };

    // Each entry is a catalog id, `{id, upstream_id}` on a type whose upstream
    // names are the customer's, or a user-added model carrying its own `rates`.
    let mut models: Vec<CatalogModel> = Vec::new();
    let mut model_documents: Vec<Value> = Vec::new();
    let entries = match provider.get("models") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(models)) => models.clone(),
        Some(_) => return Err(bad("models", "must be a list of catalog model ids")),
    };
    const ADDED_MODEL_FIELDS: [&str; 5] = ["id", "upstream_id", "wire", "context_1m", "rates"];
    for entry in &entries {
        if let Value::Object(fields) = entry {
            let is_catalog_ref = fields.keys().all(|k| k == "id" || k == "upstream_id");
            if !is_catalog_ref {
                if !spec.serves_traffic() {
                    return Err(bad(
                        "models",
                        &format!(
                            "a `{provider_type}` provider answers decision calls only and cannot \
                             serve added models"
                        ),
                    ));
                }
                for field in fields.keys() {
                    if !ADDED_MODEL_FIELDS.contains(&field.as_str()) {
                        return Err(bad(
                            "models",
                            &format!(
                                "`{field}` is not a field an added model takes; it takes {}",
                                ADDED_MODEL_FIELDS.join(", ")
                            ),
                        ));
                    }
                }
                let name = |field: &str| -> Result<Option<String>, CompileError> {
                    match fields.get(field) {
                        None | Some(Value::Null) => Ok(None),
                        Some(Value::String(raw)) => {
                            let trimmed = raw.trim();
                            if trimmed.is_empty()
                                || trimmed.chars().any(char::is_whitespace)
                                || (field == "id" && trimmed.contains('*'))
                            {
                                Err(bad(
                                    "models",
                                    &format!(
                                        "a model's `{field}` must be an exact name with no spaces"
                                    ),
                                ))
                            } else {
                                Ok(Some(trimmed.to_string()))
                            }
                        }
                        Some(_) => Err(bad(
                            "models",
                            &format!("a model's `{field}` must be a name with no spaces"),
                        )),
                    }
                };
                let Some(model) = name("id")? else {
                    return Err(bad("models", "every model needs an `id`"));
                };
                if models.iter().any(|m| m.id == model) {
                    return Err(CompileError::DuplicateModel {
                        provider: id,
                        model,
                    });
                }
                let upstream_id = name("upstream_id")?.unwrap_or_else(|| model.clone());
                let rates = match fields.get("rates") {
                    None | Some(Value::Null) => {
                        return Err(bad(
                            "models",
                            &format!(
                                "`{model}` needs `rates` (per-million-token `input` and `output` \
                                 in USD)"
                            ),
                        ))
                    }
                    Some(raw) => parse_rates(raw).map_err(|problem| {
                        bad("models", &format!("`{model}`'s `rates` {problem}"))
                    })?,
                };
                let selectable = spec.selectable_wires();
                let chosen_wire = match fields.get("wire") {
                    None | Some(Value::Null) => spec.wire,
                    Some(_) if selectable.is_empty() => {
                        return Err(bad(
                            "models",
                            &format!(
                                "a `{provider_type}` provider fixes each model's wire to `{}`; \
                                 omit `wire`",
                                spec.wire
                            ),
                        ))
                    }
                    Some(raw) => {
                        let allowed = selectable
                            .iter()
                            .map(|w| w.as_str())
                            .collect::<Vec<_>>()
                            .join(", ");
                        let parsed: crate::config::Wire = serde_json::from_value(raw.clone())
                            .map_err(|_| {
                                bad(
                                    "models",
                                    &format!("`{model}`'s `wire` must be one of {allowed}"),
                                )
                            })?;
                        if !selectable.contains(&parsed) {
                            return Err(bad(
                                "models",
                                &format!("`{model}`'s `wire` must be one of {allowed}"),
                            ));
                        }
                        parsed
                    }
                };
                let context_1m = match fields.get("context_1m") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(flag)) => *flag,
                    Some(_) => {
                        return Err(bad(
                            "models",
                            &format!("`{model}`'s `context_1m` must be true or false"),
                        ))
                    }
                };
                let (base_url, other_wires) = if provider_type == ProviderType::AzureFoundry
                    && chosen_wire == crate::config::Wire::AnthropicMessages
                {
                    (
                        endpoint.as_ref().map(|ep| format!("{ep}/anthropic")),
                        Vec::new(),
                    )
                } else if selectable.is_empty() {
                    (None, spec.other_wires_for(chosen_wire))
                } else {
                    (None, Vec::new())
                };
                let added = CatalogModel {
                    id: model.clone(),
                    upstream_id,
                    wire: (chosen_wire != spec.wire).then_some(chosen_wire),
                    other_wires,
                    base_url,
                    context_1m,
                    capabilities: spec.added_model_capabilities(provider_type, &model, chosen_wire),
                    price: None,
                };
                let mut doc = model_document(&added);
                if let Value::Object(map) = &mut doc {
                    map.insert("rates".into(), rates);
                }
                models.push(added);
                model_documents.push(doc);
                continue;
            }
        }

        let (model, upstream_id) = match entry {
            Value::String(model) => (model.clone(), None),
            Value::Object(fields) => {
                let model = fields.get("id").and_then(Value::as_str);
                let upstream = fields.get("upstream_id").and_then(Value::as_str);
                let known = fields.keys().all(|k| k == "id" || k == "upstream_id");
                match (model, known) {
                    (Some(model), true) => (model.to_string(), upstream.map(str::to_string)),
                    _ => {
                        return Err(bad(
                            "models",
                            "entries are a catalog model id, `{id, upstream_id}`, or an added \
                             model with `rates`",
                        ))
                    }
                }
            }
            _ => return Err(bad("models", "must be a list of catalog model ids")),
        };
        if models.iter().any(|m| m.id == model) {
            return Err(CompileError::DuplicateModel {
                provider: id,
                model,
            });
        }
        let mut found = spec
            .model(&model)
            .ok_or_else(|| CompileError::UnknownModel {
                provider: id.clone(),
                provider_type,
                model: model.clone(),
                known: spec.model_ids().collect::<Vec<_>>().join(", "),
            })?;
        match upstream_id {
            None => {}
            Some(upstream) if !spec.custom_upstream_ids => {
                return Err(CompileError::UpstreamIdNotApplicable {
                    provider: id,
                    provider_type,
                    model,
                    upstream_id: upstream,
                })
            }
            Some(upstream) => {
                let upstream = upstream.trim();
                if upstream.is_empty() || upstream.chars().any(char::is_whitespace) {
                    return Err(bad(
                        "models",
                        &format!("`{model}`'s upstream_id must be a name with no spaces"),
                    ));
                }
                // Priced as the catalog model, whatever the account calls it:
                // a deployment name is not a key in any price list.
                if found.price.is_none() {
                    found.price = Some(PriceRef {
                        list: None,
                        key: Some(found.upstream_id.clone()),
                    });
                }
                found.upstream_id = upstream.to_string();
            }
        }
        if let Some(region) = &region {
            found.upstream_id = match in_geography(&found.upstream_id, region) {
                Some(upstream) => upstream,
                None => {
                    return Err(CompileError::NoInferenceProfile {
                        provider: id,
                        region: region.clone(),
                        model,
                    })
                }
            };
        }
        if let Some(endpoint) = &endpoint {
            found.base_url = found
                .base_url
                .map(|url| url.replace("{endpoint}", endpoint));
        }
        model_documents.push(model_document(&found));
        models.push(found);
    }

    let credential = provider.get("credential").filter(|c| !c.is_null()).cloned();
    let credential_missing = credential.is_none();

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    // Not `type`: that key is what marks an *authored* provider, and a
    // snapshot compiled again has to pass through unchanged.
    out.insert("provider_type".into(), json!(provider_type.as_str()));
    out.insert("wire".into(), json!(spec.wire.as_str()));
    if spec.transport != Transport::Http {
        out.insert("transport".into(), json!(spec.transport.as_str()));
    }
    if let Some(base_url) = &spec.base_url {
        let base_url = match &endpoint {
            Some(endpoint) => base_url.replace("{endpoint}", endpoint),
            None => base_url.clone(),
        };
        out.insert("base_url".into(), json!(base_url));
    }
    if let Some(region) = region {
        out.insert("region".into(), json!(region));
    }
    if let Some(credential) = credential {
        out.insert("credential".into(), credential);
    }
    if spec.allow_client_credential {
        out.insert("allow_client_credential".into(), json!(true));
    }
    if let Some(prefix) = &spec.strip_path_prefix {
        out.insert("strip_path_prefix".into(), json!(prefix));
    }
    if !spec.refused_betas.is_empty() {
        out.insert("refused_betas".into(), json!(spec.refused_betas));
    }
    if spec.bearer_auth {
        out.insert("bearer_auth".into(), json!(true));
    }
    // A typed provider always wants its credential, so one published without
    // it is an account switched off rather than a local model server that
    // needs none: `optional` is what tells `Provider::wants_credential` so,
    // and its models then answer 403 naming the fix instead of going upstream
    // unauthenticated. Not on a type that forwards the caller's own
    // credential, where the absence is the ordinary subscription setup and
    // marking it would route subscription callers away.
    if spec.optional || (credential_missing && !spec.allow_client_credential) {
        out.insert("optional".into(), json!(true));
    }
    if spec.billing != Billing::Metered {
        out.insert("billing".into(), json!(spec.billing.as_str()));
    }
    out.insert("price_list".into(), json!(spec.price_list));
    out.insert("models".into(), Value::Array(model_documents));

    Ok(Expanded {
        id,
        provider_type,
        forwards_caller: spec.allow_client_credential,
        billing: spec.billing,
        models,
        credential_missing,
        document: Value::Object(out),
    })
}

/// The fields a custom provider takes (docs/internal/custom-providers.md).
const CUSTOM_FIELDS: [&str; 8] = [
    "id",
    "type",
    "base_url",
    "credential",
    "auth_header",
    "headers",
    "wires",
    "models",
];

/// The fields of one custom model, when written as a mapping.
const CUSTOM_MODEL_FIELDS: [&str; 6] =
    ["id", "upstream_id", "wires", "context_1m", "body", "rates"];

/// Headers a custom provider may not fix: the credential's, which belong
/// sealed in `credential`, and the ones that frame the request itself.
const UNFIXABLE_HEADERS: [&str; 9] = [
    "authorization",
    "x-api-key",
    "api-key",
    "host",
    "content-length",
    "content-type",
    "transfer-encoding",
    "connection",
    "x-tuneloop-key",
];

/// Body fields a custom model may not set: the gateway writes `model` (the
/// upstream id), and whether to stream is the client's.
const UNSETTABLE_BODY_FIELDS: [&str; 2] = ["model", "stream"];

/// A custom provider, as the snapshot carries it.
///
/// Everything a catalog type would fix is the author's here: the address, the
/// wires each model is served on, the model names. What it never carries is a
/// capability: a custom model declares nothing, so no remedy reshapes its
/// requests and what its gateway refuses, it refuses.
fn expand_custom(provider: &Map<String, Value>) -> Result<Expanded, CompileError> {
    let provider_type = ProviderType::Custom;
    let id = match provider.get("id") {
        None | Some(Value::Null) => provider_type.as_str().to_string(),
        Some(Value::String(id)) => id.clone(),
        Some(_) => {
            return Err(CompileError::BadField {
                provider: "<unnamed>".into(),
                field: "id".into(),
                problem: "must be a string".into(),
            })
        }
    };
    let bad = |field: &str, problem: &str| CompileError::BadField {
        provider: id.clone(),
        field: field.to_string(),
        problem: problem.to_string(),
    };
    if id.contains('/') {
        return Err(bad(
            "id",
            "must not contain `/`: it is the `<provider>/` half of every model id this serves",
        ));
    }
    for field in provider.keys() {
        if !CUSTOM_FIELDS.contains(&field.as_str()) {
            return Err(CompileError::UnknownField {
                provider: id,
                field: field.clone(),
            });
        }
    }

    let base_url = match provider.get("base_url") {
        Some(Value::String(raw)) => {
            check_base_url(raw).map_err(|problem| bad("base_url", &problem))?
        }
        None | Some(Value::Null) => {
            return Err(bad(
                "base_url",
                "is required: the address of the gateway, like https://openrouter.ai/api",
            ))
        }
        Some(_) => return Err(bad("base_url", "must be a string")),
    };

    let auth_header = match provider.get("auth_header") {
        None | Some(Value::Null) => None,
        Some(Value::String(name)) => {
            let name = name.trim().to_ascii_lowercase();
            if !is_header_name(&name) {
                return Err(bad("auth_header", "must be a header name"));
            }
            Some(name)
        }
        Some(_) => return Err(bad("auth_header", "must be a header name")),
    };

    let mut headers = Map::new();
    match provider.get("headers") {
        None | Some(Value::Null) => {}
        Some(Value::Object(written)) => {
            for (name, value) in written {
                let lower = name.trim().to_ascii_lowercase();
                if !is_header_name(&lower) {
                    return Err(bad("headers", &format!("`{name}` is not a header name")));
                }
                if UNFIXABLE_HEADERS.contains(&lower.as_str())
                    || auth_header.as_deref() == Some(&lower)
                {
                    return Err(bad(
                        "headers",
                        &format!(
                            "may not set `{name}`: a key goes in `credential`, and the request's \
                             own framing is the gateway's"
                        ),
                    ));
                }
                let Some(value) = value.as_str().filter(|v| is_header_value(v)) else {
                    return Err(bad(
                        "headers",
                        &format!("`{name}` must be a string of printable characters"),
                    ));
                };
                headers.insert(lower, json!(value));
            }
        }
        Some(_) => {
            return Err(bad(
                "headers",
                "must be a mapping of header names to values",
            ))
        }
    }

    let wires = match provider.get("wires") {
        Some(value) => parse_wires(value).map_err(|problem| bad("wires", &problem))?,
        None => {
            return Err(bad(
                "wires",
                "is required: the formats the gateway serves its models over, like \
                 [anthropic_messages, openai_responses]",
            ))
        }
    };

    let entries = match provider.get("models") {
        Some(Value::Array(entries)) if !entries.is_empty() => entries,
        _ => return Err(bad("models", "must list at least one model")),
    };
    let mut ids: Vec<String> = Vec::new();
    let mut models = Vec::with_capacity(entries.len());
    for entry in entries {
        let fields = match entry {
            Value::String(model) => {
                let mut fields = Map::new();
                fields.insert("id".into(), json!(model));
                fields
            }
            Value::Object(fields) => fields.clone(),
            _ => {
                return Err(bad(
                    "models",
                    "entries are a model name, or a mapping with an `id`",
                ))
            }
        };
        for field in fields.keys() {
            if !CUSTOM_MODEL_FIELDS.contains(&field.as_str()) {
                return Err(bad(
                    "models",
                    &format!(
                        "`{field}` is not a field a model takes; it takes {}",
                        CUSTOM_MODEL_FIELDS.join(", ")
                    ),
                ));
            }
        }
        let name = |field: &str| -> Result<Option<String>, CompileError> {
            match fields.get(field) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(name))
                    if !name.trim().is_empty() && !name.chars().any(char::is_whitespace) =>
                {
                    Ok(Some(name.clone()))
                }
                Some(_) => Err(bad(
                    "models",
                    &format!("a model's `{field}` must be a name with no spaces"),
                )),
            }
        };
        let Some(model) = name("id")? else {
            return Err(bad("models", "every model needs an `id`"));
        };
        if ids.contains(&model) {
            return Err(CompileError::DuplicateModel {
                provider: id,
                model,
            });
        }
        ids.push(model.clone());
        let upstream_id = name("upstream_id")?.unwrap_or_else(|| model.clone());
        let own = match fields.get("wires") {
            None | Some(Value::Null) => wires.clone(),
            Some(value) => parse_wires(value)
                .map_err(|problem| bad("models", &format!("`{model}`'s `wires` {problem}")))?,
        };

        let mut out = Map::new();
        out.insert("id".into(), json!(model));
        out.insert("upstream_id".into(), json!(upstream_id));
        if own[0] != wires[0] {
            out.insert("wire".into(), json!(own[0].as_str()));
        }
        if own.len() > 1 {
            let others: Vec<&str> = own[1..].iter().map(|wire| wire.as_str()).collect();
            out.insert("other_wires".into(), json!(others));
        }
        match fields.get("context_1m") {
            None | Some(Value::Null) | Some(Value::Bool(false)) => {}
            Some(Value::Bool(true)) => {
                out.insert("context_1m".into(), json!(true));
            }
            Some(_) => {
                return Err(bad(
                    "models",
                    &format!("`{model}`'s `context_1m` must be true or false"),
                ))
            }
        }
        match fields.get("body") {
            None | Some(Value::Null) => {}
            Some(Value::Object(body)) => {
                if let Some(field) = body
                    .keys()
                    .find(|field| UNSETTABLE_BODY_FIELDS.contains(&field.as_str()))
                {
                    return Err(bad(
                        "models",
                        &format!(
                            "`{model}`'s `body` may not set `{field}`: the gateway sends the \
                             model as its `upstream_id`, and the client decides whether to stream"
                        ),
                    ));
                }
                if !body.is_empty() {
                    out.insert("body".into(), Value::Object(body.clone()));
                }
            }
            Some(_) => {
                return Err(bad(
                    "models",
                    &format!("`{model}`'s `body` must be a mapping of top-level request fields"),
                ))
            }
        }
        match fields.get("rates") {
            None | Some(Value::Null) => {}
            Some(rates) => {
                let rates = parse_rates(rates)
                    .map_err(|problem| bad("models", &format!("`{model}`'s `rates` {problem}")))?;
                out.insert("rates".into(), rates);
            }
        }
        models.push(Value::Object(out));
    }

    let credential = provider.get("credential").filter(|c| !c.is_null()).cloned();
    let credential_missing = credential.is_none();

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("provider_type".into(), json!(provider_type.as_str()));
    out.insert("wire".into(), json!(wires[0].as_str()));
    out.insert("base_url".into(), json!(base_url));
    // Without a credential the gateway is asked unauthenticated, which a local
    // LiteLLM with no master key expects. Not `optional`: nothing here wants a
    // key the author left out.
    if let Some(credential) = credential {
        out.insert("credential".into(), credential);
    }
    match &auth_header {
        // Both LiteLLM and OpenRouter take a bearer key on every wire, and
        // LiteLLM reads an `Authorization` without `Bearer ` as no key at all.
        None => {
            out.insert("bearer_auth".into(), json!(true));
        }
        Some(name) => {
            out.insert("auth_header".into(), json!(name));
        }
    }
    if !headers.is_empty() {
        out.insert("headers".into(), Value::Object(headers));
    }
    // A list no price table has, so an unpriced model is unpriced rather than
    // priced by whatever list its wire would default to under a name that
    // happens to match.
    out.insert("price_list".into(), json!(CUSTOM_PRICE_LIST));
    out.insert("models".into(), Value::Array(models));

    Ok(Expanded {
        id,
        provider_type,
        forwards_caller: false,
        billing: Billing::Metered,
        models: Vec::new(),
        credential_missing,
        document: Value::Object(out),
    })
}

/// The price list a custom provider names: none in `models.json`.
const CUSTOM_PRICE_LIST: &str = "custom";

/// A custom gateway's address: `http(s)://host[:port][/path]`, trailing slash
/// removed. A path is the gateway's own root (OpenRouter's `/api`); a query,
/// a fragment or credentials in the address are refused, since each request's
/// path is appended to it.
fn check_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "must be an http:// or https:// address".to_string())?;
    let host = rest.split('/').next().unwrap_or_default();
    if host.is_empty() {
        return Err("must name a host".to_string());
    }
    if rest.contains(['?', '#', '@']) || rest.chars().any(char::is_whitespace) {
        return Err(
            "must be the gateway's address alone, with no query, fragment or credentials"
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

/// A non-empty list of distinct wires, the first the models' own.
fn parse_wires(value: &Value) -> Result<Vec<crate::config::Wire>, String> {
    let problem = "must list at least one of anthropic_messages, openai_responses, \
                   openai_chat_completions, each once";
    let list: Vec<crate::config::Wire> =
        serde_json::from_value(value.clone()).map_err(|_| problem.to_string())?;
    let distinct = list
        .iter()
        .enumerate()
        .all(|(i, wire)| !list[..i].contains(wire));
    if list.is_empty() || !distinct || list.contains(&crate::config::Wire::GeminiGenerateContent) {
        return Err(problem.to_string());
    }
    Ok(list)
}

/// Per-million-token USD rates as written, completed into the snapshot's
/// five. `input` and `output` are required; a cache rate left out is charged
/// as input, which is what a host that does not discount its cache bills, and
/// a one-hour write as a five-minute one.
fn parse_rates(value: &Value) -> Result<Value, String> {
    let Value::Object(rates) = value else {
        return Err("must be a mapping of per-million-token rates in USD".to_string());
    };
    const KNOWN: [&str; 5] = [
        "input",
        "output",
        "cache_read",
        "cache_write_5m",
        "cache_write_1h",
    ];
    if let Some(field) = rates.keys().find(|k| !KNOWN.contains(&k.as_str())) {
        return Err(format!("has `{field}`; rates are {}", KNOWN.join(", ")));
    }
    let rate = |field: &str| -> Result<Option<f64>, String> {
        match rates.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => value
                .as_f64()
                .filter(|rate| rate.is_finite() && *rate >= 0.0)
                .map(Some)
                .ok_or_else(|| format!("`{field}` must be a number of USD, zero or more")),
        }
    };
    let (Some(input), Some(output)) = (rate("input")?, rate("output")?) else {
        return Err("needs `input` and `output`".to_string());
    };
    let cache_write_5m = rate("cache_write_5m")?.unwrap_or(input);
    Ok(json!({
        "input": input,
        "output": output,
        "cache_read": rate("cache_read")?.unwrap_or(input),
        "cache_write_5m": cache_write_5m,
        "cache_write_1h": rate("cache_write_1h")?.unwrap_or(cache_write_5m),
    }))
}

/// RFC 9110's `token`: what a header name may be spelled with.
fn is_header_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Visible ASCII, spaces and tabs: a value no header line can be split on.
fn is_header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b == b'\t' || (b' '..=b'~').contains(&b))
}

/// A catalog model as a `ModelSpec::Mapped` entry. `upstream_id` is always
/// written, so the snapshot says what goes on the wire without the reader
/// knowing the default.
fn model_document(model: &CatalogModel) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), json!(model.id));
    out.insert("upstream_id".into(), json!(model.upstream_id));
    if let Some(wire) = model.wire {
        out.insert("wire".into(), json!(wire.as_str()));
    }
    if !model.other_wires.is_empty() {
        // A bare wire stays a string, so a host with one address writes what
        // it always did.
        let wires: Vec<Value> = model
            .other_wires
            .iter()
            .map(|other| match other.base_url() {
                None => json!(other.wire().as_str()),
                Some(base_url) => json!({"wire": other.wire().as_str(), "base_url": base_url}),
            })
            .collect();
        out.insert("other_wires".into(), json!(wires));
    }
    if let Some(base_url) = &model.base_url {
        out.insert("base_url".into(), json!(base_url));
    }
    if model.context_1m {
        out.insert("context_1m".into(), json!(true));
    }
    if let Some(price) = &model.price {
        out.insert(
            "price".into(),
            serde_json::to_value(price).expect("a price reference is strings"),
        );
    }
    if let Value::Object(capabilities) =
        serde_json::to_value(&model.capabilities).expect("capabilities serialize")
    {
        out.extend(capabilities);
    }
    Value::Object(out)
}

/// §4: one alias per catalog id enabled anywhere, owned by the first provider
/// with it enabled; then the hand-written ones, each replacing a generated
/// alias of the same id wholesale or adding a name no catalog uses.
fn alias_table(
    providers: &[Expanded],
    fallback: BareAliasFallback,
    hand_written: Vec<Alias>,
) -> (Vec<Alias>, Vec<AliasReport>) {
    // Catalog id -> positions of the providers enabling it, in position order.
    // Ids are kept in first-enabled order so the table reads like the
    // providers list does.
    let mut order: Vec<&str> = Vec::new();
    let mut servers: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (position, provider) in providers.iter().enumerate() {
        // A decision model gets no alias: nothing a client sends can reach it.
        // Nor can an id containing `/`, which `Registry` refuses as an alias
        // because it could shadow a `<provider>/<model>` id.
        for model in provider
            .models
            .iter()
            .filter(|model| !model.capabilities.decision_only() && !model.id.contains('/'))
        {
            let entry = servers.entry(model.id.as_str()).or_default();
            if entry.is_empty() {
                order.push(model.id.as_str());
            }
            entry.push(position);
        }
    }

    let mut hand: BTreeMap<String, Alias> = hand_written
        .iter()
        .map(|alias| (alias.id.clone(), alias.clone()))
        .collect();
    let mut aliases = Vec::new();
    let mut report = Vec::new();

    for id in order {
        if let Some(alias) = hand.remove(id) {
            report.push(hand_report(&alias));
            aliases.push(alias);
            continue;
        }
        let positions = &servers[id];
        let owner = positions[0];
        let chosen: Vec<usize> = positions
            .iter()
            .copied()
            .filter(|&p| {
                p == owner
                    || match fallback {
                        BareAliasFallback::None => false,
                        BareAliasFallback::SameBilling => {
                            providers[p].billing == providers[owner].billing
                        }
                        BareAliasFallback::Any => true,
                    }
            })
            .collect();
        let options: Vec<String> = chosen
            .iter()
            .map(|&p| format!("{}/{id}", providers[p].id))
            .collect();
        let context_1m = providers[owner]
            .models
            .iter()
            .any(|m| m.id == id && m.context_1m);
        report.push(AliasReport {
            id: id.to_string(),
            source: AliasSource::Generated,
            options: options.clone(),
            owner_position: Some(owner),
            fallback: Some(fallback),
        });
        aliases.push(Alias {
            id: id.to_string(),
            context_1m,
            options: options
                .into_iter()
                .map(|model| AliasOption { model })
                .collect(),
        });
    }

    // Names no catalog id generated, in the order written. Validity -- a `/`
    // in the id, an option that resolves nowhere -- is the registry's to
    // refuse, where the same rules hold for a snapshot however it was made.
    for alias in hand_written {
        if let Some(alias) = hand.remove(&alias.id) {
            report.push(hand_report(&alias));
            aliases.push(alias);
        }
    }
    (aliases, report)
}

/// An `endpoint:` as the origin it names, or why it is not one.
///
/// Trailing slashes are forgiven; a path is not, because the paths are the
/// type's to append -- a resource URL pasted with `/openai/v1/chat/completions`
/// on the end would otherwise become a base that every model's own path is
/// appended to again.
fn check_endpoint(raw: &str, spec: &EndpointSpec) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return Err(format!(
            "must be an https:// address, like {}",
            spec.example
        ));
    };
    if rest.contains(['/', '?', '#', '@']) {
        return Err(format!(
            "must be the resource's address alone, with no path, like {}",
            spec.example
        ));
    }
    let host = rest.to_ascii_lowercase();
    let host_only = host.split(':').next().unwrap_or(&host);
    let allowed = spec.hosts.iter().any(|suffix| {
        host_only
            .strip_suffix(suffix.as_str())
            .is_some_and(|name| !name.is_empty() && !name.contains('.'))
    });
    if !allowed {
        return Err(format!(
            "must be an address on {}, like {}",
            spec.hosts.join(" or "),
            spec.example
        ));
    }
    Ok(format!("https://{host}"))
}

/// A catalog upstream id moved into `region`'s geography.
///
/// The catalog spells Bedrock's cross-region inference profiles for the US
/// (`us.anthropic.claude-opus-5`), and a profile is only invocable from a
/// region in its own geography: the same request from `eu-west-1` must name
/// `eu.anthropic.claude-opus-5`. An id with no such prefix -- a `global.`
/// profile, or MiniMax's in-region id -- is the same everywhere and passes
/// through.
/// `None` when the id needs a geography this region has none for.
pub(crate) fn in_geography(upstream: &str, region: &str) -> Option<String> {
    let Some(rest) = upstream.strip_prefix("us.") else {
        return Some(upstream.to_string());
    };
    crate::bedrock::inference_profile_geography(region).map(|geo| format!("{geo}.{rest}"))
}

fn hand_report(alias: &Alias) -> AliasReport {
    AliasReport {
        id: alias.id.clone(),
        source: AliasSource::HandWritten,
        options: alias.options.iter().map(|o| o.model.clone()).collect(),
        owner_position: None,
        fallback: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::registry::Registry;
    use crate::Wire;

    fn compiled(yaml: &str) -> Compiled {
        let document: Value = serde_yaml::from_str(yaml).expect("yaml");
        compile(document).expect("compiles")
    }

    fn refused(yaml: &str) -> CompileError {
        let document: Value = serde_yaml::from_str(yaml).expect("yaml");
        compile(document).expect_err("refused")
    }

    fn registry(compiled: &Compiled) -> Registry {
        let config = Config::from_json(compiled.document.clone()).expect("the output parses");
        let aliases = config.aliases.clone();
        let providers = config
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        Registry::build_with(providers, aliases.as_deref()).expect("builds")
    }

    fn options(compiled: &Compiled, id: &str) -> Vec<String> {
        compiled
            .aliases
            .iter()
            .find(|a| a.id == id)
            .unwrap_or_else(|| panic!("no alias `{id}`: {:?}", compiled.aliases))
            .options
            .clone()
    }

    const KEY: &str = "{kind: api_key, key: {nonce: '00', ciphertext: '00'}}";
    const BEARER: &str = "{kind: bedrock_bearer, token: {nonce: '00', ciphertext: '00'}}";

    /// Example 1: one subscription, three models.
    /// A document spelling out the seed and the default prompts means what
    /// one omitting them means, and compiles to the same snapshot -- which is
    /// what keeps every organization's next publish after the signals
    /// migration from being a diff nobody made.
    #[test]
    fn the_seed_and_the_default_prompts_compile_away() {
        let seed = serde_json::to_value(crate::signal::Signals::seed()).unwrap();
        let spelled = compile(json!({
            "providers": [],
            "signals": seed,
            "classifier": {
                "model": "m",
                "system_prompt": crate::classify::DEFAULT_SYSTEM_TEMPLATE,
                "user_template": crate::classify::DEFAULT_USER_TEMPLATE,
            },
        }))
        .unwrap();
        assert_eq!(
            spelled.document,
            json!({ "providers": [], "classifier": { "model": "m" } })
        );

        // An edit survives, however small.
        let mut edited = crate::signal::Signals::seed();
        edited.0[0].values.pop();
        let kept = compile(json!({
            "providers": [],
            "signals": edited,
            "classifier": { "model": "m", "user_template": "{{conversation}}" },
        }))
        .unwrap();
        assert!(kept.document.get("signals").is_some());
        assert_eq!(
            kept.document["classifier"]["user_template"],
            "{{conversation}}"
        );
    }

    #[test]
    fn a_type_expands_to_the_provider_it_fixes() {
        let out = compiled(&format!(
            "providers:\n  - type: anthropic-subscription\n    credential: {KEY}\n    models: [claude-opus-5, claude-haiku-4-5]\n"
        ));
        let provider = &out.document["providers"][0];
        assert_eq!(
            provider["id"], "anthropic-subscription",
            "the id defaults to the type"
        );
        assert_eq!(provider["wire"], "anthropic_messages");
        assert_eq!(provider["base_url"], "https://api.anthropic.com");
        assert_eq!(provider["allow_client_credential"], true);
        assert_eq!(provider["billing"], "subscription");
        assert_eq!(provider["price_list"], "anthropic");
        assert_eq!(provider["models"][1]["id"], "claude-haiku-4-5");
        assert_eq!(provider["models"][1]["max_input_tokens"], 200_000);
        assert_eq!(provider["models"][1]["supports_effort"], false);

        let r = registry(&out);
        let got = r.resolve("claude-opus-5", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.gateway_model, "anthropic-subscription/claude-opus-5");
        assert!(r
            .resolve(
                "anthropic-subscription/claude-haiku-4-5",
                Wire::AnthropicMessages
            )
            .is_ok());
        assert!(
            r.resolve("claude-sonnet-5", Wire::AnthropicMessages)
                .is_err(),
            "a model the catalog offers and nobody enabled is not routable"
        );
    }

    #[test]
    fn a_models_own_wire_reaches_the_snapshot() {
        let out = compiled(&format!(
            "providers:\n  - type: opencode-go\n    credential: {KEY}\n    models: [deepseek-v4-pro, glm-5.3]\n"
        ));
        let r = registry(&out);
        assert_eq!(
            r.resolve("opencode-go/glm-5.3", Wire::AnthropicMessages)
                .unwrap()
                .wire,
            Wire::OpenaiChatCompletions
        );
        assert_eq!(
            r.resolve("opencode-go/deepseek-v4-pro", Wire::AnthropicMessages)
                .unwrap()
                .wire,
            Wire::AnthropicMessages
        );
    }

    #[test]
    fn a_models_other_wires_reach_the_snapshot() {
        let out = compiled(&format!(
            "providers:\n  - type: meta\n    credential: {KEY}\n    models: [muse-wonder-1.0]\n"
        ));
        let r = registry(&out);
        let claude_code = r
            .resolve("meta/muse-wonder-1.0", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(claude_code.wire, Wire::AnthropicMessages);
        assert_eq!(claude_code.translate, None);
        let codex = r
            .resolve("meta/muse-wonder-1.0", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(codex.wire, Wire::OpenaiResponses);
        assert!(
            claude_code.bearer_auth,
            "Meta's Messages endpoint takes a bearer"
        );
    }

    /// Moonshot answers Messages at `/anthropic` and Responses under `/v1` on
    /// one host, so the snapshot carries the second address and each caller
    /// lands on its own: Claude Code at `/anthropic/v1/messages`, Codex at
    /// `/v1/responses`, with no prefix stripped from either path.
    #[test]
    fn a_models_other_wires_address_reaches_the_snapshot() {
        let out = compiled(&format!(
            "providers:\n  - type: moonshot\n    credential: {KEY}\n    models: [kimi-k3.1-pro]\n"
        ));
        let r = registry(&out);
        let claude_code = r
            .resolve("moonshot/kimi-k3.1-pro", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(claude_code.wire, Wire::AnthropicMessages);
        assert_eq!(claude_code.translate, None);
        assert_eq!(claude_code.base_url, "https://api.moonshot.ai/anthropic");
        let codex = r
            .resolve("moonshot/kimi-k3.1-pro", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(codex.translate, None);
        assert_eq!(codex.base_url, "https://api.moonshot.ai");
        assert_eq!(codex.strip_path_prefix, None);
        assert!(!codex.bearer_auth);
    }

    const SUB_AND_BEDROCK: &str = "providers:
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5, claude-sonnet-5]
  - id: bedrock
    type: bedrock
    region: us-east-1
    credential: BEARER
    models: [claude-opus-5]
";

    fn sub_and_bedrock(fallback: Option<&str>) -> Compiled {
        let mut yaml = SUB_AND_BEDROCK.replace("BEARER", BEARER);
        if let Some(policy) = fallback {
            yaml = format!("routing:\n  bare_alias_fallback: {policy}\n{yaml}");
        }
        compiled(&yaml)
    }

    /// Example 2, all three policies. The owner is the first provider by
    /// position; `same_billing` will not fall from a subscription onto
    /// metered credit; `any` will.
    #[test]
    fn the_fallback_policy_decides_what_follows_the_owner() {
        for (policy, opus) in [
            (None, vec!["anthropic/claude-opus-5"]),
            (Some("none"), vec!["anthropic/claude-opus-5"]),
            (Some("same_billing"), vec!["anthropic/claude-opus-5"]),
            (
                Some("any"),
                vec!["anthropic/claude-opus-5", "bedrock/claude-opus-5"],
            ),
        ] {
            let out = sub_and_bedrock(policy);
            assert_eq!(options(&out, "claude-opus-5"), opus, "{policy:?}");
            assert_eq!(
                options(&out, "claude-sonnet-5"),
                ["anthropic/claude-sonnet-5"],
                "one provider has it enabled, whatever the policy"
            );
            assert!(
                out.document.get("routing").is_none(),
                "a routing section that only configured aliases is gone: {}",
                out.document
            );
            assert!(
                registry(&out)
                    .resolve("bedrock/claude-opus-5", Wire::AnthropicMessages)
                    .is_ok(),
                "reachable by name either way"
            );
        }
    }

    /// Example 3: two instances of one type both bill as subscriptions, and
    /// swapping them swaps the owner.
    #[test]
    fn two_instances_of_a_type_are_ordered_by_position() {
        let yaml = |first: &str, second: &str| {
            format!(
                "routing:\n  bare_alias_fallback: same_billing\nproviders:\n  - id: {first}\n    type: anthropic-subscription\n    models: [claude-opus-5]\n  - id: {second}\n    type: anthropic-subscription\n    models: [claude-opus-5]\n"
            )
        };
        assert_eq!(
            options(
                &compiled(&yaml("anthropic", "anthropic-team")),
                "claude-opus-5"
            ),
            ["anthropic/claude-opus-5", "anthropic-team/claude-opus-5"]
        );
        assert_eq!(
            options(
                &compiled(&yaml("anthropic-team", "anthropic")),
                "claude-opus-5"
            ),
            ["anthropic-team/claude-opus-5", "anthropic/claude-opus-5"]
        );
    }

    /// Only enabled models count: the enabled list, not the catalog, decides
    /// which account a bare name can bill.
    #[test]
    fn a_model_nobody_enabled_is_never_an_option() {
        let out = compiled(&format!(
            "routing:\n  bare_alias_fallback: any\nproviders:\n  - id: anthropic\n    type: anthropic-platform\n    credential: {KEY}\n    models: [claude-sonnet-5]\n  - id: bedrock\n    type: bedrock\n    region: us-east-1\n    credential: {BEARER}\n    models: [claude-opus-5]\n"
        ));
        assert_eq!(
            options(&out, "claude-sonnet-5"),
            ["anthropic/claude-sonnet-5"]
        );
        assert_eq!(options(&out, "claude-opus-5"), ["bedrock/claude-opus-5"]);
    }

    #[test]
    fn a_hand_written_alias_replaces_the_generated_one_wholesale() {
        let out = compiled(&format!(
            "routing:\n  bare_alias_fallback: any\n{}aliases:\n  - id: claude-opus-5\n    options: [{{model: bedrock/claude-opus-5}}]\n  - id: glm\n    options: [{{model: bedrock/claude-opus-5}}]\n",
            SUB_AND_BEDROCK.replace("BEARER", BEARER)
        ));
        assert_eq!(options(&out, "claude-opus-5"), ["bedrock/claude-opus-5"]);
        let row = out
            .aliases
            .iter()
            .find(|a| a.id == "claude-opus-5")
            .unwrap();
        assert_eq!(row.source, AliasSource::HandWritten);
        assert_eq!(
            options(&out, "glm"),
            ["bedrock/claude-opus-5"],
            "a name no catalog uses"
        );
        assert_eq!(
            out.document["aliases"].as_array().unwrap().len(),
            3,
            "claude-opus-5, claude-sonnet-5, glm -- no duplicate: {}",
            out.document["aliases"]
        );
    }

    #[test]
    fn the_report_reads_like_the_doc() {
        let out = sub_and_bedrock(Some("any"));
        let lines: Vec<String> = out.aliases.iter().map(ToString::to_string).collect();
        assert_eq!(
            lines,
            [
                "claude-opus-5 → anthropic/claude-opus-5 (owner, position 0), bedrock/claude-opus-5 (fallback: any)",
                "claude-sonnet-5 → anthropic/claude-sonnet-5 (owner, position 0, only option)",
            ]
        );
    }

    /// The alias carries the owner's `context_1m`, so the bare name is
    /// advertised the way the model it resolves to is.
    #[test]
    fn a_generated_alias_advertises_its_owners_window() {
        let r = registry(&sub_and_bedrock(None));
        let advertised = r.advertised_models();
        assert!(
            advertised.contains(&"claude-opus-5[1m]".to_string()),
            "{advertised:?}"
        );
    }

    #[test]
    fn an_owner_without_a_credential_is_warned_about_unless_callers_bring_their_own() {
        let out = compiled(
            "providers:\n  - type: anthropic-platform\n    models: [claude-opus-5]\n  - type: anthropic-subscription\n    models: [claude-sonnet-5]\n",
        );
        assert_eq!(out.warnings.len(), 1, "{:?}", out.warnings);
        assert!(
            out.warnings[0].contains("`claude-opus-5`"),
            "{:?}",
            out.warnings
        );
        // Switched off rather than unauthenticated.
        assert_eq!(out.document["providers"][0]["optional"], true);
        assert!(out.document["providers"][1].get("optional").is_none());
    }

    /// Compiling a snapshot this already produced changes nothing, and neither
    /// does compiling one written before types existed.
    #[test]
    fn an_untyped_document_passes_through_unchanged() {
        let first = sub_and_bedrock(Some("any"));
        let again = compile(first.document.clone()).unwrap();
        assert_eq!(again.document, first.document);
        assert!(again.aliases.is_empty());

        let legacy: Value = serde_yaml::from_str(
            "providers:\n  - id: a\n    wire: anthropic_messages\n    base_url: https://a.test\n    models: ['claude-*']\n",
        )
        .unwrap();
        assert_eq!(compile(legacy.clone()).unwrap().document, legacy);
    }

    #[test]
    fn typed_and_untyped_providers_do_not_mix() {
        let error = refused(
            "providers:\n  - type: anthropic-platform\n    models: []\n  - id: local\n    wire: anthropic_messages\n    base_url: http://localhost\n",
        );
        assert!(
            matches!(error, CompileError::Untyped { ref provider, .. } if provider == "local"),
            "{error}"
        );
    }

    #[test]
    fn what_a_type_fixes_cannot_be_restated() {
        let error = refused(
            "providers:\n  - type: anthropic-platform\n    base_url: https://elsewhere.test\n",
        );
        assert!(
            matches!(error, CompileError::FixedByType { ref field, .. } if field == "base_url"),
            "{error}"
        );
        let error = refused("providers:\n  - type: anthropic-platform\n    colour: blue\n");
        assert!(
            matches!(error, CompileError::UnknownField { .. }),
            "{error}"
        );
        let error = refused(
            "providers:\n  - type: anthropic-subscription\n    provider_type: openai-subscription\n",
        );
        assert!(
            matches!(error, CompileError::FixedByType { ref field, .. } if field == "provider_type"),
            "{error}"
        );
    }

    /// The type reaches the snapshot, because whose credential a provider is
    /// sent turns on it and the snapshot is all the gateway reads.
    #[test]
    fn a_compiled_provider_names_its_type() {
        let out = compiled(&format!(
            "providers:\n  - type: openai-subscription\n    models: [gpt-6-sol]\n  - id: org\n    type: anthropic-platform\n    credential: {KEY}\n    models: [claude-opus-5]\n"
        ));
        assert_eq!(
            out.document["providers"][0]["provider_type"],
            "openai-subscription"
        );
        assert_eq!(
            out.document["providers"][1]["provider_type"], "anthropic-platform",
            "named however the instance is"
        );
        let config = Config::from_json(out.document).expect("the output parses");
        assert_eq!(
            config.providers[0].provider_type,
            Some(ProviderType::OpenaiSubscription)
        );
    }

    /// Lists over one subscription and one metered account, with the
    /// subscription in the default only.
    fn subscription_ladder(flag: &str) -> String {
        format!(
            "providers:\n  - type: anthropic-subscription\n    models: [claude-opus-5-5]\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [claude-haiku-4-5, claude-opus-5-5]\nrouting:\n  model_id: tuneloop-auto\n  default: [anthropic-platform/claude-opus-5-5, anthropic-subscription/claude-opus-5-5]\n{flag}  rules:\n    - match: {{task_type: [coding:explore]}}\n      models: [anthropic-platform/claude-haiku-4-5]\n"
        )
    }

    /// The output price a model ranks by, from the shipped table.
    fn output(list: &str, key: &str) -> Value {
        json!(
            crate::pricing::price_for(list, key)
                .expect("the table prices it")
                .output
        )
    }

    /// docs/internal/tierless-routing.md: a model's rank is its output price, from the
    /// price list its provider uses -- the lookup `Config::check_prices`
    /// makes -- frozen into the snapshot so the gateway never ranks by the
    /// table in its own binary.
    #[test]
    fn compiling_writes_each_listed_models_output_price_as_its_rank() {
        let out = compiled(&subscription_ladder(""));
        let ranks = &out.document["routing"]["rank_prices"];
        assert_eq!(
            ranks["anthropic-platform/claude-haiku-4-5"],
            output("anthropic", "claude-haiku-4-5")
        );
        assert_eq!(
            ranks["anthropic-platform/claude-opus-5-5"],
            output("anthropic", "claude-opus-5-5")
        );
        assert_eq!(
            ranks["anthropic-subscription/claude-opus-5-5"],
            output("anthropic", "claude-opus-5-5")
        );
        assert_eq!(
            ranks.as_object().map(Map::len),
            Some(3),
            "listed models only: {ranks}"
        );

        let config = Config::from_json(out.document).expect("the output parses");
        config
            .routing
            .expect("routes")
            .check()
            .expect("every listed model is ranked");
    }

    /// Written by compiling and never authored: a number in the source is
    /// replaced, so one from an earlier publish cannot outlive the table it
    /// was read from.
    #[test]
    fn an_authored_rank_price_is_replaced() {
        let authored = subscription_ladder("").replace(
            "  rules:\n",
            "  rank_prices: {anthropic-platform/claude-haiku-4-5: 999}\n  rules:\n",
        );
        let ranks = &compiled(&authored).document["routing"]["rank_prices"];
        assert_eq!(
            ranks["anthropic-platform/claude-haiku-4-5"],
            output("anthropic", "claude-haiku-4-5")
        );
    }

    /// A document with no typed provider is ranked too, through the price
    /// list each of its providers names: it passes through unchanged except
    /// for the one field compiling owns.
    #[test]
    fn an_untyped_document_is_ranked_through_its_own_price_lists() {
        let legacy: Value = serde_yaml::from_str(
            "providers:\n  - id: a\n    wire: anthropic_messages\n    base_url: https://a.test\n    models: [claude-haiku-4-5, claude-opus-5]\nrouting:\n  model_id: tuneloop-auto\n  default: [claude-opus-5]\n  rules:\n    - match: {task_type: [coding:explore]}\n      models: [claude-haiku-4-5]\n",
        )
        .unwrap();
        let out = compile(legacy.clone()).unwrap().document;
        assert_eq!(
            out["routing"]["rank_prices"],
            json!({
                "claude-haiku-4-5": output("anthropic", "claude-haiku-4-5"),
                "claude-opus-5": output("anthropic", "claude-opus-5"),
            })
        );
        let mut without = out.clone();
        without["routing"]
            .as_object_mut()
            .unwrap()
            .remove("rank_prices");
        assert_eq!(without, legacy);
    }

    /// Written either way, so a snapshot says what it routes by: absent is
    /// only ever a snapshot from before the flag. Unset, it is on exactly
    /// when a provider forwards the caller's own subscription.
    #[test]
    fn subscription_first_defaults_on_with_a_subscription_provider() {
        let flag =
            |out: &Compiled| out.document["routing"]["use_subscription_models_first"].clone();

        assert_eq!(flag(&compiled(&subscription_ladder(""))), true);
        assert_eq!(
            flag(&compiled(&subscription_ladder(
                "  use_subscription_models_first: false\n"
            ))),
            false,
            "an explicit choice stands"
        );

        let metered_only = compiled(&format!(
            "providers:\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [claude-haiku-4-5]\nrouting:\n  model_id: tuneloop-auto\n  default: [anthropic-platform/claude-haiku-4-5]\n"
        ));
        assert_eq!(flag(&metered_only), false);

        let config = Config::from_json(compiled(&subscription_ladder("")).document)
            .expect("the output parses");
        assert!(config.routing.unwrap().use_subscription_models_first);
    }

    /// With the flag on, a list whose pick is not on a subscription type moves
    /// that type's callers to the cheapest model of the type that any list
    /// names at or above it -- which the operator should know, because it is a
    /// dearer model.
    #[test]
    fn a_list_without_a_subscription_model_is_warned_about_under_the_flag() {
        let out = compiled(&subscription_ladder(""));
        let climbs: Vec<_> = out
            .warnings
            .iter()
            .filter(|w| w.contains("use_subscription_models_first"))
            .collect();
        assert_eq!(climbs.len(), 1, "{:?}", out.warnings);
        assert!(climbs[0].contains("rule 0"), "{}", climbs[0]);
        assert!(
            climbs[0].contains("`anthropic-subscription`"),
            "{}",
            climbs[0]
        );
        assert!(
            climbs[0].contains("`anthropic-subscription/claude-opus-5-5`"),
            "names where they move to: {}",
            climbs[0]
        );

        let off = compiled(&subscription_ladder(
            "  use_subscription_models_first: false\n",
        ));
        assert!(
            !off.warnings
                .iter()
                .any(|w| w.contains("use_subscription_models_first")),
            "{:?}",
            off.warnings
        );
    }

    /// Prod's t4 on 2026-10-19: one model, a subscription the organization
    /// holds no key for. A caller without that subscription is refused there,
    /// because a list with nothing servable falls back to its head rather than
    /// to another list. The default has a model on the organization's own key.
    #[test]
    fn a_list_only_a_callers_own_subscription_can_serve_is_warned_about() {
        let out = compiled(&format!(
            "providers:\n  - type: anthropic-subscription\n    models: [claude-opus-5-5, claude-fable-5-1]\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [claude-fable-5-1]\nrouting:\n  model_id: tuneloop-auto\n  default: [anthropic-subscription/claude-fable-5-1, anthropic-platform/claude-fable-5-1]\n  rules:\n    - match: {{task_type: [coding:plan]}}\n      models: [anthropic-subscription/claude-opus-5-5]\n"
        ));
        assert_eq!(out.warnings.len(), 1, "{:?}", out.warnings);
        let warning = &out.warnings[0];
        assert!(warning.contains("rule 0"), "{warning}");
        assert!(warning.contains("anthropic-subscription"), "{warning}");
    }

    #[test]
    fn an_unknown_type_or_model_is_refused_by_name() {
        let error = refused("providers:\n  - type: anthropic-api\n");
        assert!(matches!(error, CompileError::UnknownType { .. }), "{error}");
        assert!(
            error.to_string().contains("opencode-go"),
            "names the known types: {error}"
        );

        let error = refused("providers:\n  - type: bedrock\n    region: us-east-1\n    models: [bedrock-claude-opus-5]\n");
        assert!(
            matches!(error, CompileError::UnknownModel { .. }),
            "{error}"
        );

        let error = refused("providers:\n  - type: anthropic-platform\n    models: [claude-opus-5, claude-opus-5]\n");
        assert!(
            matches!(error, CompileError::DuplicateModel { .. }),
            "{error}"
        );
    }

    /// The instance name is the `<provider>/` half of every model id it
    /// serves, so a `/` in it would make `a/b/m` mean two things.
    #[test]
    fn an_instance_name_cannot_contain_a_slash() {
        let error = refused("providers:\n  - id: team/a\n    type: anthropic-platform\n");
        assert!(
            matches!(error, CompileError::BadField { ref field, .. } if field == "id"),
            "{error}"
        );
    }

    #[test]
    fn a_region_belongs_to_bedrock_alone() {
        assert!(matches!(
            refused("providers:\n  - type: bedrock\n    models: []\n"),
            CompileError::MissingRegion { .. }
        ));
        assert!(matches!(
            refused("providers:\n  - type: anthropic-platform\n    region: us-east-1\n"),
            CompileError::RegionNotApplicable { .. }
        ));
    }

    /// A US inference profile is not invocable from Europe: the same catalog
    /// model names `eu.` there, and still prices as the model it is.
    #[test]
    fn a_bedrock_profile_moves_into_the_regions_geography() {
        for (region, expected) in [
            ("us-west-2", "us.anthropic.claude-opus-5"),
            ("eu-west-1", "eu.anthropic.claude-opus-5"),
            ("ap-northeast-1", "apac.anthropic.claude-opus-5"),
        ] {
            let out = compiled(&format!(
                "providers:\n  - type: bedrock\n    region: {region}\n    credential: {BEARER}\n    models: [claude-opus-5, gpt-5.4]\n"
            ));
            let r = registry(&out);
            let opus = r
                .resolve("bedrock/claude-opus-5", Wire::AnthropicMessages)
                .unwrap();
            assert_eq!(opus.upstream_model, expected, "{region}");
            let (list, key) = opus.price_key();
            assert!(
                crate::pricing::price_for(list, key).is_some(),
                "{region}: {list}/{key}"
            );
            let gpt = r.resolve("bedrock/gpt-5.4", Wire::OpenaiResponses).unwrap();
            assert!(gpt.upstream_model.ends_with(".openai.gpt-5.4"), "{region}");
        }
    }

    /// Publish refuses a region that is not an AWS region name, whichever
    /// models the provider serves: a provider of only `global.` models never
    /// reaches the geography check, and its region still becomes the host.
    #[test]
    fn a_region_is_refused_unless_it_is_an_aws_region_name() {
        for region in ["evil.com/", "us-east-1.evil.com", "us-east-1#", "US-EAST-1"] {
            let error = refused(&format!(
                "providers:\n  - type: bedrock\n    region: '{region}'\n    credential: {BEARER}\n    models: [kimi-k3]\n"
            ));
            assert!(
                matches!(error, CompileError::BadField { ref field, .. } if field == "region"),
                "{region}: {error}"
            );
        }
    }

    #[test]
    fn a_region_with_no_geography_is_refused_for_a_profile_model() {
        let error = refused(&format!(
            "providers:\n  - type: bedrock\n    region: sa-east-1\n    credential: {BEARER}\n    models: [claude-opus-5]\n"
        ));
        assert!(
            matches!(error, CompileError::NoInferenceProfile { ref model, .. } if model == "claude-opus-5"),
            "{error}"
        );
    }

    /// One Foundry resource, three paths: Claude under `/anthropic`, GPT and
    /// the rest under `/openai`. A deployment named by the customer reaches
    /// the wire and is still priced as the model it is.
    #[test]
    fn an_azure_resource_serves_each_model_at_its_own_path_under_its_own_name() {
        let out = compiled(&format!(
            "providers:\n  - id: azure\n    type: azure-foundry\n    endpoint: https://acme.services.ai.azure.com/\n    credential: {KEY}\n    models: [claude-opus-5, gpt-5-mini, {{id: deepseek-v4-flash, upstream_id: DeepSeek-V4-Flash-0731}}]\n"
        ));
        let r = registry(&out);
        let claude = r
            .resolve("azure/claude-opus-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(
            claude.base_url,
            "https://acme.services.ai.azure.com/anthropic"
        );
        assert_eq!(claude.wire, Wire::AnthropicMessages);
        let gpt = r
            .resolve("azure/gpt-5-mini", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(gpt.base_url, "https://acme.services.ai.azure.com/openai");
        let deepseek = r
            .resolve("azure/deepseek-v4-flash", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(deepseek.upstream_model, "DeepSeek-V4-Flash-0731");
        assert_eq!(deepseek.wire, Wire::OpenaiChatCompletions);
        for model in [&claude, &gpt, &deepseek] {
            let (list, key) = model.price_key();
            assert!(
                crate::pricing::price_for(list, key).is_some(),
                "{list}/{key}"
            );
        }
        assert!(matches!(
            refused("providers:\n  - type: azure-foundry\n    models: [gpt-5-mini]\n"),
            CompileError::MissingEndpoint { .. }
        ));
    }

    /// Every Bedrock model that is not Claude is on `bedrock-runtime` under
    /// `/openai`, in the provider's own region, whatever its name: the open
    /// models on Responses as `global.` profiles that no region moves, and
    /// MiniMax, which has no Responses and no profile, on chat completions
    /// under its in-region id.
    #[test]
    fn a_bedrock_model_is_at_the_host_and_name_that_serve_it() {
        let out = compiled(&format!(
            "providers:\n  - type: bedrock\n    region: eu-west-1\n    credential: {BEARER}\n    models: [glm-5.3, kimi-k3, grok-4.7, amazon-ergo-1.0, minimax-m2.5]\n"
        ));
        let r = registry(&out);
        let runtime = "https://bedrock-runtime.eu-west-1.amazonaws.com/openai";
        for (model, upstream, wire) in [
            ("glm-5.3", "global.zai.glm-5.3", Wire::OpenaiResponses),
            (
                "kimi-k3",
                "global.moonshotai.kimi-k3",
                Wire::OpenaiResponses,
            ),
            ("grok-4.7", "global.xai.grok-4.7", Wire::OpenaiResponses),
            (
                "amazon-ergo-1.0",
                "global.amazon.ergo-1.0",
                Wire::OpenaiResponses,
            ),
            (
                "minimax-m2.5",
                "minimax.minimax-m2.5",
                Wire::OpenaiChatCompletions,
            ),
        ] {
            let resolved = r
                .resolve(&format!("bedrock/{model}"), Wire::AnthropicMessages)
                .unwrap();
            assert_eq!(resolved.base_url, runtime, "{model}");
            assert_eq!(resolved.upstream_model, upstream, "{model}");
            assert_eq!(resolved.wire, wire, "{model}");
            let (list, key) = resolved.price_key();
            assert!(
                crate::pricing::price_for(list, key).is_some(),
                "{model}: {list}/{key}"
            );
        }
    }

    /// Only a type reached at the customer's own resource takes an address,
    /// and only a type whose models the customer names takes a name for one.
    #[test]
    fn an_endpoint_and_an_upstream_id_belong_to_the_types_that_take_them() {
        let error = refused(
            "providers:\n  - type: anthropic-platform\n    endpoint: https://x.services.ai.azure.com\n",
        );
        assert!(
            matches!(error, CompileError::EndpointNotApplicable { .. }),
            "{error}"
        );
        let error = refused(
            "providers:\n  - type: anthropic-platform\n    models: [{id: claude-opus-5, upstream_id: mine}]\n",
        );
        assert!(
            matches!(error, CompileError::UpstreamIdNotApplicable { .. }),
            "{error}"
        );
    }

    #[test]
    fn an_endpoint_is_an_origin_on_an_allowed_host() {
        let spec = EndpointSpec {
            hosts: vec![".services.ai.azure.com".to_string()],
            example: "https://NAME.services.ai.azure.com".to_string(),
        };
        assert_eq!(
            check_endpoint("https://Acme.services.ai.azure.com/", &spec).unwrap(),
            "https://acme.services.ai.azure.com"
        );
        for bad in [
            "http://acme.services.ai.azure.com",
            "https://acme.services.ai.azure.com/openai/v1/chat/completions",
            "https://evil.example.com",
            "https://services.ai.azure.com",
            "https://a.b.services.ai.azure.com",
            "https://acme.services.ai.azure.com.evil.com",
            "https://user@acme.services.ai.azure.com",
        ] {
            assert!(check_endpoint(bad, &spec).is_err(), "{bad} was accepted");
        }
    }

    #[test]
    fn a_fallback_policy_is_one_of_three_and_needs_typed_providers() {
        assert!(matches!(
            refused("routing:\n  bare_alias_fallback: sometimes\nproviders:\n  - type: anthropic-platform\n"),
            CompileError::BadFallback { .. }
        ));
        assert!(matches!(
            refused("routing:\n  bare_alias_fallback: any\nproviders:\n  - id: a\n    wire: anthropic_messages\n    base_url: https://a.test\n"),
            CompileError::BadFallback { .. }
        ));
    }

    /// §6: every catalog entry resolves to a price. Enabling every model of
    /// every type and asking the registry is the check publish runs, so this is
    /// the whole catalog passing it.
    #[test]
    fn every_catalog_model_is_priced() {
        let providers: Vec<String> = ProviderType::ALL
            .iter()
            .map(|ty| {
                let region = if ty.spec().transport == Transport::Bedrock {
                    "\n    region: us-east-1"
                } else {
                    ""
                };
                let credential = if ty.spec().transport == Transport::Bedrock {
                    BEARER
                } else {
                    KEY
                };
                let endpoint = match &ty.spec().endpoint {
                    Some(endpoint) => format!(
                        "\n    endpoint: {}",
                        endpoint.example.replace("NAME", "test")
                    ),
                    None => String::new(),
                };
                format!(
                    "  - type: {ty}{region}{endpoint}\n    credential: {credential}\n    models: [{}]",
                    ty.spec().model_ids().collect::<Vec<_>>().join(", ")
                )
            })
            .collect();
        let out = compiled(&format!("providers:\n{}\n", providers.join("\n")));
        let r = registry(&out);
        let models = r.exact_models();
        assert_eq!(
            models.len(),
            ProviderType::ALL
                .iter()
                .map(|t| t.spec().model_ids().count())
                .sum::<usize>()
        );
        for model in models {
            let (list, key) = model.price_key();
            assert!(
                crate::pricing::price_for(list, key).is_some(),
                "{} has no price at {list}/{key}",
                model.gateway_model
            );
        }
    }

    const LITELLM: &str = "
providers:
  - id: litellm
    type: custom
    base_url: http://host.docker.internal:4000/
    credential: {kind: api_key, key: {nonce: '00', ciphertext: '00'}}
    headers: {X-LiteLLM-Include-Cost-In-Streaming-Usage: 'true'}
    wires: [anthropic_messages, openai_responses]
    models:
      - claude-opus-4-7
      - id: opus-bedrock
        upstream_id: bedrock/us.anthropic.claude-opus-4-7
        context_1m: true
        body: {disable_fallbacks: true}
        rates: {input: 5, output: 25, cache_read: 0.5}
      - id: glm
        upstream_id: z-ai/glm-5.3
        wires: [openai_chat_completions]
";

    /// docs/internal/custom-providers.md: the author's address, wires and names, a
    /// bearer key, and nothing the catalog would have declared.
    #[test]
    fn a_custom_provider_compiles_to_what_its_author_wrote() {
        let compiled = compiled(LITELLM);
        assert_eq!(
            compiled.document["providers"][0],
            json!({
                "id": "litellm",
                "provider_type": "custom",
                "wire": "anthropic_messages",
                "base_url": "http://host.docker.internal:4000",
                "credential": {"kind": "api_key", "key": {"nonce": "00", "ciphertext": "00"}},
                "bearer_auth": true,
                "headers": {"x-litellm-include-cost-in-streaming-usage": "true"},
                "price_list": "custom",
                "models": [
                    {
                        "id": "claude-opus-4-7",
                        "upstream_id": "claude-opus-4-7",
                        "other_wires": ["openai_responses"],
                    },
                    {
                        "id": "opus-bedrock",
                        "upstream_id": "bedrock/us.anthropic.claude-opus-4-7",
                        "other_wires": ["openai_responses"],
                        "context_1m": true,
                        "body": {"disable_fallbacks": true},
                        "rates": {
                            "input": 5.0, "output": 25.0, "cache_read": 0.5,
                            "cache_write_5m": 5.0, "cache_write_1h": 5.0,
                        },
                    },
                    {
                        "id": "glm",
                        "upstream_id": "z-ai/glm-5.3",
                        "wire": "openai_chat_completions",
                    },
                ],
            })
        );
        assert!(
            compiled.aliases.is_empty(),
            "a custom model is no catalog's, so its name is reached only namespaced: {:?}",
            compiled.aliases
        );
    }

    /// A gateway serving a model on the caller's wire is relayed on it: a
    /// Claude Code turn and a Codex turn each reach the endpoint of their own.
    #[test]
    fn a_custom_model_is_served_on_each_wire_it_lists_untranslated() {
        let registry = registry(&compiled(LITELLM));
        let messages = registry
            .resolve("litellm/opus-bedrock", Wire::AnthropicMessages)
            .unwrap();
        let responses = registry
            .resolve("litellm/opus-bedrock", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(
            (messages.wire, messages.translate),
            (Wire::AnthropicMessages, None)
        );
        assert_eq!(
            (responses.wire, responses.translate),
            (Wire::OpenaiResponses, None)
        );
        assert_eq!(
            responses.upstream_model,
            "bedrock/us.anthropic.claude-opus-4-7"
        );
        assert_eq!(responses.base_url, "http://host.docker.internal:4000");
        assert!(responses.is_custom());
        assert_eq!(
            responses.custom.body,
            Some(
                json!({"disable_fallbacks": true})
                    .as_object()
                    .unwrap()
                    .clone()
            )
        );
        assert_eq!(responses.rates().map(|r| r.output), Some(25.0));
        assert_eq!(
            responses.capabilities,
            crate::capability::Capabilities::default(),
            "declares nothing"
        );

        let glm = registry
            .resolve("litellm/glm", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(glm.wire, Wire::OpenaiChatCompletions);
        assert!(
            glm.translate.is_some(),
            "a wire it does not list is ours to translate"
        );
    }

    /// No rates and no price table entry: it publishes, since its gateway
    /// reports each request's cost, and a same-named list price is not taken
    /// for it.
    #[test]
    fn an_unpriced_custom_model_publishes_unpriced() {
        let compiled = compiled(LITELLM);
        let registry = registry(&compiled);
        let config = Config::from_json(compiled.document.clone()).unwrap();
        config.check_prices(&registry).expect("publishes");
        let opus = registry
            .resolve("litellm/claude-opus-4-7", Wire::AnthropicMessages)
            .unwrap();
        assert!(
            crate::pricing::price_for("anthropic", "claude-opus-4-7").is_some(),
            "the premise: a list does price this name"
        );
        assert_eq!(opus.rates(), None);
    }

    #[test]
    fn a_custom_provider_names_its_gateway_and_its_wires() {
        let without = |field: &str| {
            let mut document: Value = serde_yaml::from_str(LITELLM).unwrap();
            document["providers"][0]
                .as_object_mut()
                .unwrap()
                .remove(field);
            compile(document).expect_err("refused").to_string()
        };
        assert!(without("base_url").contains("`base_url` is required"));
        assert!(without("wires").contains("`wires` is required"));
        assert!(without("models").contains("at least one model"));
    }

    #[test]
    fn a_custom_provider_refuses_what_is_not_its_to_set() {
        let with = |provider_yaml: &str| {
            refused(&format!(
                "providers:\n  - id: g\n    type: custom\n    base_url: https://g.example\n    \
                 wires: [anthropic_messages]\n{provider_yaml}"
            ))
            .to_string()
        };
        let key_in_headers = with("    headers: {Authorization: 'Bearer sk-1'}\n    models: [m]\n");
        assert!(key_in_headers.contains("`credential`"), "{key_in_headers}");
        let model_in_body = with("    models: [{id: m, body: {model: other}}]\n");
        assert!(
            model_in_body.contains("may not set `model`"),
            "{model_in_body}"
        );
        let capability = with("    models: [{id: m, supports_effort: false}]\n");
        assert!(
            capability.contains("`supports_effort` is not a field"),
            "{capability}"
        );
        let region = with("    region: us-east-1\n    models: [m]\n");
        assert!(region.contains("`region` is not a field"), "{region}");
        let query = refused(
            "providers:\n  - {id: g, type: custom, base_url: 'https://g.example/?k=1', \
             wires: [anthropic_messages], models: [m]}",
        );
        assert!(query.to_string().contains("no query"), "{query}");
        let rates = with("    models: [{id: m, rates: {input: 1}}]\n");
        assert!(rates.contains("needs `input` and `output`"), "{rates}");
    }

    /// A key sent in a header of its own replaces the bearer one.
    #[test]
    fn a_custom_provider_may_send_its_key_in_a_header_of_its_own() {
        let compiled = compiled(
            "providers:\n  - {id: g, type: custom, base_url: https://g.example, \
             auth_header: Ocp-Apim-Subscription-Key, wires: [openai_responses], models: [m]}",
        );
        let provider = &compiled.document["providers"][0];
        assert_eq!(provider["auth_header"], json!("ocp-apim-subscription-key"));
        assert!(provider.get("bearer_auth").is_none());
    }

    #[test]
    fn gemini_type_serves_native_genai_via_other_wires_and_keeps_chat_for_others() {
        let out = compiled(&format!(
            "providers:\n  - id: gemini\n    type: gemini\n    credential: {KEY}\n    models: [gemini-4-carbon]\n"
        ));
        let r = registry(&out);

        let agy = r
            .resolve(
                "gemini/gemini-4-carbon",
                crate::config::Wire::GeminiGenerateContent,
            )
            .expect("native gemini wire resolves");
        assert_eq!(agy.wire, crate::config::Wire::GeminiGenerateContent);
        assert_eq!(agy.translate, None);
        assert_eq!(agy.base_url, "https://generativelanguage.googleapis.com");

        let claude = r
            .resolve(
                "gemini/gemini-4-carbon",
                crate::config::Wire::AnthropicMessages,
            )
            .expect("anthropic caller resolves via chat completions");
        assert_eq!(claude.wire, crate::config::Wire::OpenaiChatCompletions);
        assert!(claude.translate.is_some());
        assert_eq!(
            claude.base_url,
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
    }

    #[test]
    fn an_added_model_on_a_catalog_provider_inherits_its_host_generates_an_alias_and_ranks() {
        let out = compiled(&format!(
            "providers:
  - id: gemini
    type: gemini
    credential: {KEY}
    models:
      - gemini-4-carbon
      - id: gemini-4.5-preview
        rates: {{input: 1.5, output: 12.0}}
        context_1m: true
  - id: bedrock
    type: bedrock
    region: us-east-1
    credential: {BEARER}
    models:
      - id: open-preview
        upstream_id: global.vendor.open-preview-v1:0
        wire: openai_responses
        rates: {{input: 0.4, output: 1.6}}
  - id: azure
    type: azure-foundry
    endpoint: https://acme.services.ai.azure.com
    credential: {KEY}
    models:
      - id: claude-sonnet-preview
        upstream_id: sonnet-preview-deploy
        wire: anthropic_messages
        rates: {{input: 3.0, output: 15.0}}
  - id: together
    type: together
    credential: {KEY}
    models:
      - id: zai-org/GLM-5.9
        rates: {{input: 0.8, output: 3.2}}
routing:
  model_id: auto
  default: [gemini/gemini-4.5-preview, bedrock/open-preview, azure/claude-sonnet-preview]
  rules: []
"
        ));

        let r = registry(&out);
        let config = Config::from_json(out.document.clone()).unwrap();
        config.check_prices(&r).expect("added models are priced");

        // Gemini added model gets native Gemini wire + host mid-conversation system default + bare alias.
        let agy = r
            .resolve(
                "gemini-4.5-preview",
                crate::config::Wire::GeminiGenerateContent,
            )
            .expect("bare alias resolves for added model");
        assert_eq!(agy.gateway_model, "gemini/gemini-4.5-preview");
        assert_eq!(agy.wire, crate::config::Wire::GeminiGenerateContent);
        assert_eq!(agy.translate, None);
        assert_eq!(
            agy.capabilities.supports_mid_conversation_system,
            Some(false)
        );
        assert_eq!(agy.rates().map(|p| p.output), Some(12.0));

        // Bedrock added Responses model does not use InvokeModel and inherits supports_hosted_search: false.
        let br = r
            .resolve("bedrock/open-preview", crate::config::Wire::OpenaiResponses)
            .unwrap();
        assert!(!br.invokes_bedrock());
        assert_eq!(br.upstream_model, "global.vendor.open-preview-v1:0");
        assert_eq!(br.capabilities.supports_hosted_search, Some(false));

        // Azure added Claude model routes to {endpoint}/anthropic.
        let az = r
            .resolve(
                "azure/claude-sonnet-preview",
                crate::config::Wire::AnthropicMessages,
            )
            .unwrap();
        assert_eq!(az.base_url, "https://acme.services.ai.azure.com/anthropic");
        assert_eq!(az.upstream_model, "sonnet-preview-deploy");

        // An added model whose id itself contains `/` is served under `<provider>/<id>` without generating an invalid bare alias.
        let tg = r
            .resolve(
                "together/zai-org/GLM-5.9",
                crate::config::Wire::OpenaiChatCompletions,
            )
            .unwrap();
        assert_eq!(tg.upstream_model, "zai-org/GLM-5.9");
        assert!(out.aliases.iter().all(|a| !a.id.contains('/')));

        // Rank prices written from snapshot rates.
        assert_eq!(
            out.document["routing"]["rank_prices"]["gemini/gemini-4.5-preview"],
            json!(12.0)
        );
    }

    #[test]
    fn an_added_model_keeps_compiling_if_a_later_release_adds_its_id_to_the_catalog() {
        let out = compiled(&format!(
            "providers:
  - id: anthropic
    type: anthropic-platform
    credential: {KEY}
    models:
      - id: claude-opus-5
        rates: {{input: 9.0, output: 45.0}}
"
        ));
        let r = registry(&out);
        let opus = r
            .resolve("claude-opus-5", crate::config::Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(opus.rates().map(|p| p.output), Some(45.0));
    }

    #[test]
    fn an_added_model_on_a_catalog_provider_validates_its_fields_and_host() {
        let missing_rates = refused(&format!(
            "providers:\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [{{id: claude-next, context_1m: true}}]\n"
        ));
        assert!(
            missing_rates.to_string().contains("rates"),
            "{missing_rates}"
        );

        let fixed_wire = refused(&format!(
            "providers:\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [{{id: claude-next, wire: openai_responses, rates: {{input: 1, output: 5}}}}]\n"
        ));
        assert!(fixed_wire.to_string().contains("wire"), "{fixed_wire}");

        let decision_only = refused(&format!(
            "providers:\n  - type: typesafe\n    credential: {KEY}\n    models: [{{id: jev-2, rates: {{input: 0.1, output: 0.1}}}}]\n"
        ));
        assert!(
            decision_only.to_string().contains("typesafe"),
            "{decision_only}"
        );

        let capability = refused(&format!(
            "providers:\n  - type: anthropic-platform\n    credential: {KEY}\n    models: [{{id: claude-next, supports_effort: false, rates: {{input: 1, output: 5}}}}]\n"
        ));
        assert!(
            capability.to_string().contains("supports_effort"),
            "{capability}"
        );
    }

    #[test]
    fn an_added_model_inherits_shared_model_capabilities_before_host_defaults() {
        let out = compiled(&format!(
            "providers:
  - id: bedrock
    type: bedrock
    region: us-east-1
    credential: {BEARER}
    models:
      - id: gpt-6.2-sol
        upstream_id: global.openai.gpt-6-2-sol-v1:0
        wire: openai_responses
        rates: {{input: 2.0, output: 10.0, cache_read: 0.1}}
  - id: azure
    type: azure-foundry
    endpoint: https://acme.services.ai.azure.com
    credential: {KEY}
    models:
      - id: glm-5.3
        upstream_id: glm-53-deploy
        rates: {{input: 1.4, output: 4.4, cache_read: 0.26}}
"
        ));
        let r = registry(&out);

        let sol = r
            .resolve("bedrock/gpt-6.2-sol", crate::config::Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(
            sol.capabilities.reasoning_effort_levels,
            Some(vec![
                crate::translate::Effort::Low,
                crate::translate::Effort::Medium,
                crate::translate::Effort::High,
                crate::translate::Effort::XHigh,
                crate::translate::Effort::Max,
            ])
        );
        assert_eq!(sol.capabilities.supports_hosted_search, Some(false));
        assert!(
            !out.document["providers"][0]["models"][0]["context_1m"]
                .as_bool()
                .unwrap_or(false),
            "1M context remains controlled by the added model's own field"
        );

        let glm = r
            .resolve("azure/glm-5.3", crate::config::Wire::OpenaiChatCompletions)
            .unwrap();
        assert_eq!(glm.capabilities.supports_vision, Some(false));
    }
}
