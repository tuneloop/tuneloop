//! Model to provider resolution.
//!
//! This is the single resolution point in the gateway. V0 answers "which
//! upstream serves this model name"; smart routing later answers "which
//! upstream *should* serve this request" from the same seat, which is why
//! callers get a [`Resolved`] rather than reaching into the provider list.
//!
//! Matching is by inbound [`Wire`], not by [`Transport`]: an Anthropic-
//! speaking client can be served by an `anthropic` upstream or a `bedrock` one,
//! and the difference is the forwarder's problem, not the caller's.
//!
//! ## Two shapes of snapshot
//!
//! A snapshot compiled from typed providers (`docs/internal/provider-types-and-catalog.md`)
//! carries an `aliases:` section, and that is what selects the **namespaced**
//! registry: every model is `<provider>/<model>`, a bare name reaches one only
//! through an alias, and there are no globs. A snapshot without one was written
//! before any of that existed and keeps its original meaning -- bare ids,
//! first-writer-wins, and globs -- so no organization's routing changes under
//! it until it republishes.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use regex::Regex;

use crate::capability::Capabilities;
use crate::config::{
    Alias, Billing, Credential, OtherWire, PriceRef, ResolvedProvider, Transport, Wire,
};
use crate::pricing::ModelPrice;
use crate::translate::{adapter_exists, Translation};

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    #[error("no provider configured for model `{model}`; configured: {configured}")]
    UnknownModel { model: String, configured: String },
    #[error(
        "model `{model}` is served by provider `{provider}` over {to}, and nothing converts \
         from {from}"
    )]
    NoAdapter {
        model: String,
        provider: String,
        from: Wire,
        to: Wire,
    },
    #[error("invalid model pattern `{pattern}` on provider `{provider}`: {source}")]
    BadPattern {
        provider: String,
        pattern: String,
        #[source]
        source: regex::Error,
    },
    /// A glob in a namespaced snapshot. Every routable name is enumerated
    /// there, which is also what makes every routable name priceable.
    #[error(
        "provider `{provider}` names the pattern `{pattern}`; a configuration with aliases \
         enumerates every model it serves"
    )]
    GlobNotAllowed { provider: String, pattern: String },
    /// A model that answers decision questions only -- TypeSafe's Jev -- named
    /// for traffic: a tier, an alias, or a request.
    #[error(
        "`{model}` is a decision model: it answers the routing classifier (`classifier.kind: \
         decision`) and serves no requests"
    )]
    DecisionOnly { model: String },
    #[error("provider `{provider}` lists the model `{model}` twice")]
    DuplicateModel { provider: String, model: String },
    #[error("the alias `{alias}` is defined twice")]
    DuplicateAlias { alias: String },
    #[error("the alias `{alias}` contains a `/`, so it could shadow a `provider/model` id")]
    NamespacedAlias { alias: String },
    #[error("the alias `{alias}` has no options, so it can serve nothing")]
    EmptyAlias { alias: String },
    #[error(
        "the alias `{alias}` names `{option}`, which is not a `provider/model` id this \
         configuration serves"
    )]
    UnknownAliasOption { alias: String, option: String },
}

/// What a custom provider adds to a request (docs/internal/custom-providers.md).
/// Empty on every catalog type.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CustomTraits {
    /// See `Provider::auth_header`.
    pub auth_header: Option<String>,
    /// See `Provider::headers`.
    pub headers: BTreeMap<String, String>,
    /// See `ModelSpec::Mapped::body`.
    pub body: Option<serde_json::Map<String, serde_json::Value>>,
    /// See `ModelSpec::Mapped::rates`.
    pub rates: Option<ModelPrice>,
}

/// Where a request is going, under what name, and how to talk to it.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    /// The gateway id that answered: the namespaced `provider/model` when the
    /// request named an alias, and otherwise the name it asked for with any
    /// `[1m]` removed. What a health mark and a capability lookup are keyed on.
    pub gateway_model: String,
    pub provider_id: String,
    /// The wire this request is served over: the caller's, when the model is
    /// served over it, and otherwise the model's own -- or its provider's
    /// default when it names none.
    pub wire: Wire,
    pub transport: Transport,
    pub base_url: String,
    pub credential: Credential,
    /// The price list this provider bills against. Carried on the resolution
    /// rather than derived from `wire`, because a third-party host serving an
    /// Anthropic-format endpoint is not billed at Anthropic's rates.
    pub price_list: String,
    /// The model's explicit price reference, when it has one. Read through
    /// [`Resolved::price_key`], never directly.
    pub price: Option<PriceRef>,
    /// Metered or subscription. Decides whether a recorded cost is an invoice
    /// or plan consumption; see `config::Billing`.
    pub billing: Billing,
    /// Set when `optional` let the gateway start without a credential this
    /// provider asked for. Routing still reaches it; the request is refused
    /// with a pointer at the fix, rather than silently rerouted to whichever
    /// provider the wire defaults to and billed somewhere nobody meant.
    pub credential_absent: bool,
    /// Whether this provider accepts the caller's own credential in place of
    /// ours. See `ResolvedProvider::allow_client_credential`.
    pub allow_client_credential: bool,
    /// Which caller's credential, when it does. See `Provider::provider_type`.
    pub provider_type: Option<crate::catalog::ProviderType>,
    /// See `ResolvedProvider::strip_path_prefix`.
    pub strip_path_prefix: Option<String>,
    /// See `Provider::refused_betas`.
    pub refused_betas: Vec<String>,
    /// See `Provider::bearer_auth`.
    pub bearer_auth: bool,
    /// The model name to send upstream. Equal to the requested name unless a
    /// mapping renamed it — which is how `claude-opus-5` becomes a Bedrock
    /// inference-profile id.
    pub upstream_model: String,
    /// Set when the upstream does not speak the caller's wire and an
    /// adapter stands between them. `None` is the passthrough case, where the
    /// bytes the client sent are the bytes the upstream receives.
    pub translate: Option<Translation>,
    /// What this model declines, carried alongside the route rather than looked
    /// up again downstream.
    ///
    /// Routing reads the same facts through [`Registry::capabilities`] to
    /// *choose* a model; this copy is for the steps after the choice, which
    /// have the resolution and not the registry. Both read the one map, so
    /// there is no second source to drift from — see
    /// [`Capabilities::declines_long_context`], the first caller on this side
    /// of the decision.
    pub capabilities: Capabilities,
    /// What a custom provider adds. Empty for every catalog type.
    pub custom: CustomTraits,
}

impl Resolved {
    /// The price list and the key in it that this model's usage is priced at.
    ///
    /// The one place the rule lives, read by the request path, the classifier
    /// and publish-time validation alike -- so a model publish accepted as
    /// priced is priced by exactly the lookup the gateway then runs.
    ///
    /// An explicit reference wins, its missing half defaulting to the
    /// provider's list and the upstream id.
    ///
    /// Without one, a Bedrock model prices under the literal `bedrock` key
    /// rather than its provider's list: `price_for` uses that key to recognise
    /// an inference-profile id and unwrap it to the vendor and model it charges
    /// for. Handing it the list instead looks up
    /// `us.anthropic.claude-haiku-4-5-20251001-v1:0` in the `anthropic` table,
    /// which holds `claude-haiku-4-5`, and silently finds no price at all. An
    /// explicit key is already the vendor's name, so it takes the list as is.
    pub fn price_key(&self) -> (&str, &str) {
        match &self.price {
            Some(price) => (
                price.list.as_deref().unwrap_or(&self.price_list),
                price.key.as_deref().unwrap_or(&self.upstream_model),
            ),
            None if self.transport == Transport::Bedrock => ("bedrock", &self.upstream_model),
            None => (&self.price_list, &self.upstream_model),
        }
    }

    /// This model's rates: written on the model when it carries its own, and
    /// otherwise the price table's at [`Resolved::price_key`]. `None` is a
    /// model with no price anywhere.
    pub fn rates(&self) -> Option<ModelPrice> {
        self.custom.rates.or_else(|| {
            let (list, key) = self.price_key();
            crate::pricing::price_for(list, key)
        })
    }

    /// Whether this model is a custom provider's, whose gateway reports what
    /// a request cost and which publish may leave unpriced.
    pub fn is_custom(&self) -> bool {
        self.provider_type == Some(crate::catalog::ProviderType::Custom)
    }

    /// Whether this model is reached through Bedrock's InvokeModel. Only Claude
    /// models are; an OpenAI-format one on Bedrock keeps only the signing.
    pub fn invokes_bedrock(&self) -> bool {
        self.transport == Transport::Bedrock && self.wire == Wire::AnthropicMessages
    }
}

/// One exactly-named model, and everything its declaration said about it.
struct Entry {
    provider: usize,
    /// `None` means "send whatever the client asked for, unchanged", which only
    /// a legacy bare id can mean. A namespaced entry always carries one.
    upstream: Option<String>,
    context_1m: bool,
    wire: Wire,
    /// See `ModelSpec::Mapped::other_wires`.
    other_wires: Vec<OtherWire>,
    capabilities: Capabilities,
    price: Option<PriceRef>,
    /// The model's own endpoint, trailing slash removed. See
    /// `ModelSpec::Mapped::base_url`.
    base_url: Option<String>,
    /// See `ModelSpec::Mapped::body`.
    body: Option<serde_json::Map<String, serde_json::Value>>,
    /// See `ModelSpec::Mapped::rates`.
    rates: Option<ModelPrice>,
}

struct Pattern {
    /// The glob as written in config. Kept because `regex.as_str()` is the
    /// compiled form, and showing `^claude\-(.*)$` to a client's model picker
    /// is not an answer to "what can I ask for".
    source: String,
    regex: Regex,
    provider: usize,
    upstream_template: Option<String>,
    wire: Wire,
    /// Count of literal (non-wildcard) characters. More literal detail wins,
    /// so `claude-opus-*` beats `claude-*`.
    specificity: usize,
}

struct AliasEntry {
    options: Vec<String>,
    context_1m: bool,
}

pub struct Registry {
    providers: Vec<ResolvedProvider>,
    /// Exact model name -> what serves it.
    ///
    /// Capabilities live on the entry, so only an exact id can carry one: a
    /// glob is a `ModelSpec::Bare` and has nowhere to write a restriction, so
    /// `claude-*` and `o*` declare nothing and are therefore permissive. See
    /// `crate::capability` for why absent is permissive rather than
    /// unknown-and-refused.
    exact: HashMap<String, Entry>,
    /// Wildcard patterns, most specific first. Always empty when namespaced.
    patterns: Vec<Pattern>,
    /// Bare name -> the namespaced ids it may be served by, in order. Always
    /// empty on a legacy snapshot.
    aliases: HashMap<String, AliasEntry>,
    /// The id that means "route this", when routing is configured.
    ///
    /// Held here only to be *advertised*: it is not a model, it resolves to
    /// nothing, and `app::proxy` intercepts it before this type is asked. See
    /// [`Registry::advertising`].
    routed: Option<String>,
    /// Extra credential header names configured across providers' `auth_header`
    /// fields, lowercased and deduplicated, so capture redacts them too.
    sensitive_headers: Arc<[String]>,
}

impl Registry {
    /// A legacy registry: bare ids, first writer wins, globs allowed. What a
    /// snapshot with no `aliases:` section builds.
    pub fn build(providers: Vec<ResolvedProvider>) -> Result<Self, ResolveError> {
        Self::build_with(providers, None)
    }

    /// The registry a snapshot describes: namespaced when it carries
    /// `aliases:` (even an empty list), legacy otherwise.
    pub fn build_with(
        providers: Vec<ResolvedProvider>,
        aliases: Option<&[Alias]>,
    ) -> Result<Self, ResolveError> {
        let mut exact: HashMap<String, Entry> = HashMap::new();
        let mut patterns = Vec::new();
        let namespaced = aliases.is_some();

        for (index, provider) in providers.iter().enumerate() {
            for spec in &provider.models {
                let pattern = spec.pattern();
                let wire = spec.wire().unwrap_or(provider.wire);

                if pattern.contains('*') {
                    if namespaced {
                        return Err(ResolveError::GlobNotAllowed {
                            provider: provider.id.clone(),
                            pattern: pattern.to_string(),
                        });
                    }
                    let regex =
                        compile_glob(pattern).map_err(|source| ResolveError::BadPattern {
                            provider: provider.id.clone(),
                            pattern: pattern.to_string(),
                            source,
                        })?;
                    patterns.push(Pattern {
                        source: pattern.to_string(),
                        regex,
                        provider: index,
                        upstream_template: spec.upstream_template().map(str::to_string),
                        wire,
                        specificity: pattern.chars().filter(|c| *c != '*').count(),
                    });
                    continue;
                }

                let (key, upstream) = if namespaced {
                    // The upstream name is the model's own id when it names no
                    // other -- never the lookup key, which would send the
                    // `<provider>/` prefix upstream verbatim.
                    (
                        format!("{}/{}", provider.id, pattern),
                        Some(spec.upstream_template().unwrap_or(pattern).to_string()),
                    )
                } else {
                    (
                        pattern.to_string(),
                        spec.upstream_template().map(str::to_string),
                    )
                };
                if exact.contains_key(&key) {
                    if namespaced {
                        return Err(ResolveError::DuplicateModel {
                            provider: provider.id.clone(),
                            model: pattern.to_string(),
                        });
                    }
                    // First writer wins, so an earlier provider in the file
                    // takes precedence for a name two providers both claim.
                    continue;
                }
                exact.insert(
                    key,
                    Entry {
                        provider: index,
                        upstream,
                        context_1m: spec.context_1m(),
                        wire,
                        other_wires: spec.other_wires().to_vec(),
                        capabilities: spec.capabilities(),
                        price: spec.price().cloned(),
                        base_url: spec
                            .base_url()
                            .map(|url| url.trim_end_matches('/').to_string()),
                        body: spec.body().cloned(),
                        rates: spec.rates(),
                    },
                );
            }
        }

        patterns.sort_by_key(|p| std::cmp::Reverse(p.specificity));

        let mut alias_map = HashMap::new();
        for alias in aliases.unwrap_or_default() {
            if alias.id.contains('/') {
                return Err(ResolveError::NamespacedAlias {
                    alias: alias.id.clone(),
                });
            }
            if alias.options.is_empty() {
                return Err(ResolveError::EmptyAlias {
                    alias: alias.id.clone(),
                });
            }
            for option in &alias.options {
                if !exact.contains_key(&option.model) {
                    return Err(ResolveError::UnknownAliasOption {
                        alias: alias.id.clone(),
                        option: option.model.clone(),
                    });
                }
            }
            let entry = AliasEntry {
                options: alias.options.iter().map(|o| o.model.clone()).collect(),
                context_1m: alias.context_1m,
            };
            if alias_map.insert(alias.id.clone(), entry).is_some() {
                return Err(ResolveError::DuplicateAlias {
                    alias: alias.id.clone(),
                });
            }
        }

        let mut sensitive_headers: Vec<String> = providers
            .iter()
            .filter_map(|p| p.auth_header.as_deref())
            .map(|h| h.to_ascii_lowercase())
            .collect();
        sensitive_headers.sort();
        sensitive_headers.dedup();
        let sensitive_headers: Arc<[String]> = sensitive_headers.into();

        Ok(Self {
            providers,
            exact,
            patterns,
            aliases: alias_map,
            routed: None,
            sensitive_headers,
        })
    }

    /// Also advertise the routed id, for a gateway that has routing configured.
    ///
    /// Advertising is the *whole* of what this does. The id must not become a
    /// registry entry: a synthetic model would make pricing, [`Resolved`] and
    /// the capture columns all treat a non-model as real, and the first
    /// symptom would be a bill attributed to a model nobody serves. So it
    /// appears in the one place a client reads to learn what it may ask for,
    /// and nowhere else — [`Registry::resolve`] still refuses it, which is
    /// correct: by the time anything reaches this type the interception in
    /// `app::proxy` has already replaced it with a real model, and a request
    /// arriving here still carrying it is a bug that should be loud.
    pub fn advertising(mut self, routed: Option<String>) -> Self {
        self.routed = routed;
        self
    }

    /// The routed id [`Registry::advertising`] was given, if any.
    pub fn routed_model(&self) -> Option<&str> {
        self.routed.as_deref()
    }

    pub fn providers(&self) -> &[ResolvedProvider] {
        &self.providers
    }

    /// Lowercased, deduplicated `auth_header` names configured on this
    /// registry's providers, for header redaction during capture.
    pub fn sensitive_headers(&self) -> &Arc<[String]> {
        &self.sensitive_headers
    }

    /// Whether a provider names this model id exactly, or an alias does.
    ///
    /// Exact entries only, and deliberately not globs. An exact id in a
    /// provider's list is a statement that *this* provider serves *this*
    /// model; a glob is a fallback for names nobody enumerated. Routing's
    /// `model_id` colliding with the first is a configuration mistake worth
    /// refusing (see `routing::Routing::check_servable`); overlapping the
    /// second is not, since the interception runs before any resolution and a
    /// catch-all provider never sees the id. An alias is a name a client may
    /// send, so colliding with one is the same mistake.
    pub fn configures_model(&self, id: &str) -> bool {
        self.exact.contains_key(id) || self.aliases.contains_key(id)
    }

    /// The namespaced ids a bare alias may be served by, in the order they are
    /// tried. `None` for anything that is not an alias.
    pub fn alias_options(&self, model: &str) -> Option<&[String]> {
        self.aliases
            .get(strip_1m_suffix(model))
            .map(|a| a.options.as_slice())
    }

    /// Everything configured, patterns included. For diagnostics — the body of
    /// an unknown-model error, where seeing the globs is what explains the miss.
    pub fn model_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.exact.keys().cloned().collect();
        names.extend(self.aliases.keys().cloned());
        names.extend(self.patterns.iter().map(|p| p.source.clone()));
        names.sort();
        names
    }

    /// Only the concrete names, for `GET /v1/models`: every exact id and every
    /// alias.
    ///
    /// A glob is a routing rule, not a model. A client reads this list as
    /// "things I may ask for" and will happily send one back verbatim, so
    /// advertising `claude-*` produces a request for a model no provider has.
    ///
    /// An id configured with `context_1m` carries a `[1m]` suffix here so
    /// Claude Code, which can't otherwise verify 1M support behind a gateway,
    /// sizes its context-window accounting correctly; `resolve` strips the
    /// suffix again before matching, so routing is unaffected either way.
    /// The routed id is appended after them, when one is configured — **both
    /// spellings of it**, bare and `[1m]`. They are the only entries here that
    /// no provider serves, and they are last rather than sorted in so the list
    /// still reads as "the models, and then the router".
    ///
    /// The suffix is not a second router with a different policy, and it could
    /// not be: Claude Code strips it before dispatch, so both spellings arrive
    /// as the same id and nothing downstream can tell them apart. What differs
    /// is entirely client-side — the id is the only channel a gateway has into
    /// Claude Code's context accounting, since it reads this endpoint for the
    /// `id` and ignores any window we report beside it.
    ///
    /// So the two ids are two answers to *how much should the client hold back
    /// for*, and the developer picks one. Bare under-claims for a session that
    /// will outgrow t1 and makes it compact earlier than it needs to; `[1m]`
    /// over-claims for a session that stays small. Neither is wrong, because
    /// what makes `[1m]` safe to offer is not the id at all — it is the per-turn
    /// window filter, which refuses to hand any session a model that cannot
    /// hold it. Advertising both without that filter would be a promise we
    /// could not keep.
    pub fn advertised_models(&self) -> Vec<String> {
        let spelled = |name: &String, context_1m: bool| {
            if context_1m {
                format!("{name}[1m]")
            } else {
                name.clone()
            }
        };
        let mut names: Vec<String> = self
            .exact
            .iter()
            // A decision model answers the classifier and nothing a client
            // could send it.
            .filter(|(_, entry)| !entry.capabilities.decision_only())
            .map(|(name, entry)| spelled(name, entry.context_1m))
            .chain(
                self.aliases
                    .iter()
                    .map(|(name, alias)| spelled(name, alias.context_1m)),
            )
            .collect();
        names.sort();
        names.extend(
            self.routed
                .iter()
                .flat_map(|routed| [routed.clone(), format!("{routed}[1m]")]),
        );
        names
    }

    /// What this model declines to serve, as its config declared it.
    ///
    /// An alias answers for its first option, which is what it resolves to
    /// when nothing is down. An id nothing declared for — including anything
    /// reached through a glob — comes back declaring nothing, which restricts
    /// nothing.
    pub fn capabilities(&self, model: &str) -> Capabilities {
        let model = strip_1m_suffix(model);
        let model = self
            .aliases
            .get(model)
            .map_or(model, |alias| alias.options[0].as_str());
        self.exact
            .get(model)
            .map(|entry| entry.capabilities.clone())
            .unwrap_or_default()
    }

    /// Resolve a requested model name: exact, then an alias's first option,
    /// then the most specific glob.
    ///
    /// The caller's wire plays no part in *which* provider serves a name. It
    /// decides only what happens afterwards — relay if the model is served
    /// over the same wire (its own, or one of its `other_wires`), convert to
    /// its own if an adapter exists, refuse if neither.
    ///
    /// Matching used to filter on wire-nativeness first and specificity second,
    /// to keep a translation from redirecting traffic that already worked. It
    /// could not: `exact` is one map with first-writer-wins, so a name has
    /// exactly one provider and there was never a second candidate to prefer.
    /// What the filter did instead was let a *glob* on a natively-speaking
    /// provider beat an *exact* id needing a conversion.
    ///
    /// An alias resolves to its first option here, unconditionally. Walking
    /// past an option that is down is the request path's job, because only it
    /// holds the health memo; it asks [`Registry::alias_options`] and resolves
    /// each namespaced id it settles on.
    ///
    /// Nothing matching is an answer too. Falling back to the wire's default
    /// turned "no provider configures this" into a 404 from whichever upstream
    /// received it, which reads as the provider's fault rather than the
    /// config's.
    ///
    /// A trailing `[1m]` is stripped before matching. Claude Code documents
    /// stripping it itself before the model id reaches a provider, but a
    /// client sending it anyway must still land on the same provider as the
    /// bare id -- an unstripped suffix silently missing the exact match would
    /// route a Bedrock-picked model straight past Bedrock.
    pub fn resolve(&self, model: &str, wire: Wire) -> Result<Resolved, ResolveError> {
        self.resolve_inner(model, Some(wire), false)
    }

    /// The model the classifier names, at its own wire, decision-only models
    /// included: the one caller a decision model is for.
    pub fn resolve_for_classifier(&self, model: &str) -> Result<Resolved, ResolveError> {
        self.resolve_inner(model, None, true)
    }

    fn resolve_inner(
        &self,
        model: &str,
        wire: Option<Wire>,
        decision_only_allowed: bool,
    ) -> Result<Resolved, ResolveError> {
        let model = strip_1m_suffix(model);
        let model = self
            .aliases
            .get(model)
            .map_or(model, |alias| alias.options[0].as_str());

        let found = if let Some(entry) = self.exact.get(model) {
            Some(Found {
                provider: entry.provider,
                upstream: entry.upstream.clone().unwrap_or_else(|| model.to_string()),
                wire: entry.wire,
                other_wires: entry.other_wires.clone(),
                capabilities: entry.capabilities.clone(),
                price: entry.price.clone(),
                base_url: entry.base_url.clone(),
                body: entry.body.clone(),
                rates: entry.rates,
            })
        } else {
            self.patterns.iter().find_map(|pattern| {
                let captures = pattern.regex.captures(model)?;
                Some(Found {
                    provider: pattern.provider,
                    upstream: match &pattern.upstream_template {
                        Some(template) => substitute(template, &captures),
                        None => model.to_string(),
                    },
                    wire: pattern.wire,
                    other_wires: Vec::new(),
                    capabilities: Capabilities::default(),
                    price: None,
                    base_url: None,
                    body: None,
                    rates: None,
                })
            })
        };
        let Some(found) = found else {
            return Err(ResolveError::UnknownModel {
                model: model.to_string(),
                configured: self.model_names().join(", "),
            });
        };

        if found.capabilities.decision_only() && !decision_only_allowed {
            return Err(ResolveError::DecisionOnly {
                model: model.to_string(),
            });
        }
        let wire = wire.unwrap_or(found.wire);
        let provider = &self.providers[found.provider];
        // The caller's wire picks the endpoint when the host serves the model
        // over it, and only the endpoint: who serves the name was settled above.
        let other = found.other_wires.iter().find(|other| other.wire() == wire);
        let served = other.map_or(found.wire, OtherWire::wire);
        // A wire the model is served over besides its own may sit at an
        // address of its own; a translated request is sent in the model's
        // wire, and so to the model's address.
        let own_base_url = match other.and_then(OtherWire::base_url) {
            Some(url) if served != found.wire => Some(url.trim_end_matches('/').to_string()),
            _ => found.base_url,
        };
        let translate = if served == wire {
            None
        } else if adapter_exists(wire, served) {
            Some(Translation::new(wire, served))
        } else {
            return Err(ResolveError::NoAdapter {
                model: model.to_string(),
                provider: provider.id.clone(),
                from: wire,
                to: served,
            });
        };

        Ok(Resolved {
            gateway_model: model.to_string(),
            // Keyed by the **gateway** id, not the upstream one: the same
            // upstream model reached through two providers is two entries,
            // which is the whole point of annotating each separately.
            capabilities: found.capabilities,
            provider_id: provider.id.clone(),
            wire: served,
            transport: provider.transport,
            base_url: model_base_url(provider, served, own_base_url),
            credential: provider.credential.clone(),
            price_list: provider.price_list.clone(),
            price: found.price,
            billing: provider.billing,
            credential_absent: provider.credential_absent,
            allow_client_credential: provider.allow_client_credential,
            provider_type: provider.provider_type,
            strip_path_prefix: provider.strip_path_prefix.clone(),
            refused_betas: provider.refused_betas.clone(),
            bearer_auth: provider.bearer_auth,
            upstream_model: found.upstream,
            translate,
            custom: CustomTraits {
                auth_header: provider.auth_header.clone(),
                headers: provider.headers.clone(),
                body: found.body,
                rates: found.rates,
            },
        })
    }

    /// Every exactly-named model, resolved as an Anthropic-speaking client
    /// would reach it -- for publish-time checks that need what the request
    /// path would compute (the price key, most of all) rather than a second
    /// derivation of it. Sorted by id.
    pub fn exact_models(&self) -> Vec<Resolved> {
        let mut ids: Vec<&String> = self.exact.keys().collect();
        ids.sort();
        ids.into_iter()
            .filter_map(|id| {
                let entry = &self.exact[id];
                // Resolved at the model's own wire so no adapter question
                // arises; this is about the model, not a caller -- and so a
                // decision model is included, priced like any other.
                self.resolve_inner(id, Some(entry.wire), true).ok()
            })
            .collect()
    }
}

/// What a lookup found, before it is joined with its provider.
struct Found {
    provider: usize,
    upstream: String,
    wire: Wire,
    other_wires: Vec<OtherWire>,
    capabilities: Capabilities,
    price: Option<PriceRef>,
    base_url: Option<String>,
    body: Option<serde_json::Map<String, serde_json::Value>>,
    rates: Option<ModelPrice>,
}

/// Where one model is reached: its own endpoint when the snapshot names one,
/// and otherwise its provider's.
///
/// An OpenAI-format model on Bedrock that names none is on `bedrock-runtime`
/// under `/openai`, which is how every snapshot published before models could
/// carry an endpoint spells it. Deciding that here rather than in the relay
/// keeps one answer to "what URL is this model at" for every caller.
fn model_base_url(provider: &ResolvedProvider, wire: Wire, own: Option<String>) -> String {
    match own {
        Some(url) => url,
        None if provider.transport == Transport::Bedrock && wire != Wire::AnthropicMessages => {
            crate::bedrock::openai_base_url(&provider.base_url)
        }
        None => provider.base_url.clone(),
    }
}

/// Strip a trailing `[1m]` (any casing), the marker Claude Code appends to a
/// model id to select its 1M-context variant. It is a client-side hint, not
/// part of any provider's real model name.
pub(crate) fn strip_1m_suffix(model: &str) -> &str {
    model
        .len()
        .checked_sub(4)
        .filter(|&i| model[i..].eq_ignore_ascii_case("[1m]"))
        .map(|i| &model[..i])
        .unwrap_or(model)
}

/// `claude-*` becomes `^claude-(.*)$`. Everything outside the wildcards is
/// escaped, so a model name containing regex metacharacters cannot smuggle a
/// pattern in.
fn compile_glob(pattern: &str) -> Result<Regex, regex::Error> {
    let mut out = String::with_capacity(pattern.len() + 8);
    out.push('^');
    for (i, part) in pattern.split('*').enumerate() {
        if i > 0 {
            out.push_str("(.*)");
        }
        out.push_str(&regex::escape(part));
    }
    out.push('$');
    Regex::new(&out)
}

/// Fill successive `*` in an upstream template from successive captures.
fn substitute(template: &str, captures: &regex::Captures<'_>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut group = 1;
    for (i, part) in template.split('*').enumerate() {
        if i > 0 {
            if let Some(m) = captures.get(group) {
                out.push_str(m.as_str());
            }
            group += 1;
        }
        out.push_str(part);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    /// These fixtures are about model ids, so the opener answers any blob with
    /// the same string and the sealed values below are never meaningful. What
    /// still matters is *whether* a provider carries one: bedrock cannot be
    /// called unauthenticated, so a bedrock fixture without a credential is
    /// refused before it reaches the registry.
    fn registry(yaml: &str) -> Registry {
        let providers = Config::from_yaml(yaml, "test")
            .expect("parses")
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    const TWO_PROVIDERS: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-*"]
  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai/api/anthropic
    models:
      - id: glm-5.2
        upstream_id: glm-5.2-turbo
"#;

    /// One provider, annotated the way the shipped config annotates it: the
    /// small-window model declares its window, the 1M ones stay silent.
    const ONE_LADDER: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models:
      - claude-sonnet-5
      - id: claude-haiku-4-5
        max_input_tokens: 200000
      # Advertised as 1M and silent about its window, which is how every model
      # in the shipped ladder but Haiku is annotated.
      - id: claude-opus-5
        context_1m: true
"#;

    /// The link the header path depends on. `upstream_headers` reads
    /// `Resolved::capabilities`, so if this were keyed on the upstream id — or
    /// on the unstripped request — the removal would compile, pass its own unit
    /// tests, and never fire in production.
    #[test]
    fn a_resolution_carries_the_models_own_capabilities() {
        let r = registry(ONE_LADDER);

        let haiku = r
            .resolve("claude-haiku-4-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(haiku.capabilities.max_input_tokens, Some(200_000));
        assert!(haiku.capabilities.declines_long_context());

        // Absent is unbounded, so the 1M models keep the beta.
        let sonnet = r
            .resolve("claude-sonnet-5", Wire::AnthropicMessages)
            .unwrap();
        assert!(!sonnet.capabilities.declines_long_context());
    }

    /// The suffix is stripped before the capability lookup, not after. A client
    /// that sends `[1m]` anyway must get the same answer as the bare id — which
    /// for a 200K model means the beta still comes off, suffix or no suffix.
    #[test]
    fn the_1m_suffix_does_not_hide_a_models_window() {
        let r = registry(ONE_LADDER);
        let suffixed = r
            .resolve("claude-haiku-4-5[1m]", Wire::AnthropicMessages)
            .unwrap();
        assert!(suffixed.capabilities.declines_long_context());
    }

    /// `context_1m` is advertising and `max_input_tokens` is the routing fact.
    /// A model can carry the first without the second, and only the second is
    /// read here — which is the whole reason this change needed no new field.
    #[test]
    fn context_1m_says_nothing_about_the_window() {
        let r = registry(ONE_LADDER);
        let got = r.resolve("claude-opus-5", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.capabilities.max_input_tokens, None);
        assert!(!got.capabilities.declines_long_context());
    }

    #[test]
    fn exact_match_wins_and_can_rename() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("glm-5.2", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "zai");
        assert_eq!(got.upstream_model, "glm-5.2-turbo");
    }

    #[test]
    fn wildcard_passes_the_requested_name_through_unchanged() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("claude-opus-5", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "anthropic");
        assert_eq!(got.upstream_model, "claude-opus-5");
    }

    #[test]
    fn more_literal_detail_beats_a_broader_glob() {
        let r = registry(
            r#"
providers:
  - id: broad
    wire: anthropic_messages
    base_url: https://broad.test
    models: ["claude-*"]
  - id: narrow
    wire: anthropic_messages
    base_url: https://narrow.test
    models: ["claude-opus-*"]
"#,
        );
        assert_eq!(
            r.resolve("claude-opus-5", Wire::AnthropicMessages)
                .unwrap()
                .provider_id,
            "narrow"
        );
        assert_eq!(
            r.resolve("claude-haiku-4-5", Wire::AnthropicMessages)
                .unwrap()
                .provider_id,
            "broad"
        );
    }

    #[test]
    fn capture_substitution_fills_the_upstream_template() {
        let r = registry(
            r#"
providers:
  - id: proxy
    wire: openai_responses
    base_url: https://proxy.test
    models:
      - id: "fast-*"
        upstream_id: "accounts/tuneloop/models/*-turbo"
"#,
        );
        let got = r.resolve("fast-glm", Wire::OpenaiResponses).unwrap();
        assert_eq!(got.upstream_model, "accounts/tuneloop/models/glm-turbo");
    }

    #[test]
    fn an_openai_client_reaches_an_anthropic_provider_through_the_adapter() {
        // This used to be a refusal, and the refusal was the seam: Codex asking
        // for a model an Anthropic-wire provider serves is the whole point
        // of the conversion.
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("glm-5.2", Wire::OpenaiResponses).unwrap();
        assert_eq!(got.provider_id, "zai");
        assert_eq!(got.upstream_model, "glm-5.2-turbo");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages
            )),
            "the caller must be told the bytes will not pass through untouched"
        );
    }

    /// The shape of the real deployment: one provider per wire, each with
    /// its own family of model names.
    const BOTH_PROTOCOLS: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-haiku-4-5", "claude-*"]
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    models: ["gpt-5.6-sol", "gpt-*"]
"#;

    #[test]
    fn an_exact_name_beats_a_wildcard_that_serves_it_natively() {
        // This asserted the opposite -- that the OpenAI wildcard won because it
        // needs no conversion -- justified as keeping a new adapter from
        // redirecting traffic that already worked. But configuring an exact id
        // on a provider *is* a statement about where that model goes, and
        // honouring a glob over it is the surprise, not the safeguard.
        let r = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["gpt-5.6-sol"]
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    models: ["gpt-*"]
"#,
        );
        let got = r.resolve("gpt-5.6-sol", Wire::OpenaiResponses).unwrap();
        assert_eq!(got.provider_id, "anthropic", "the exact id wins");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages
            ))
        );
    }

    #[test]
    fn codex_reaches_both_families_from_one_wire() {
        // What a Codex client actually sees: its own models untouched, and
        // Claude models reachable through the adapter, chosen by the name in
        // ~/.codex/config.toml alone.
        let r = registry(BOTH_PROTOCOLS);

        let native = r.resolve("gpt-5.6-sol", Wire::OpenaiResponses).unwrap();
        assert_eq!(native.provider_id, "openai");
        assert_eq!(native.translate, None);

        let translated = r
            .resolve("claude-haiku-4-5", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(translated.provider_id, "anthropic");
        assert_eq!(translated.upstream_model, "claude-haiku-4-5");
        assert_eq!(
            translated.translate,
            Some(Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages
            ))
        );
    }

    #[test]
    fn an_anthropic_client_is_unaffected_by_the_adapter() {
        let r = registry(BOTH_PROTOCOLS);
        let got = r
            .resolve("claude-haiku-4-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(got.provider_id, "anthropic");
        assert_eq!(got.translate, None);
    }

    /// The adapter that unlocked the chat-completions-only models: an
    /// Anthropic client now reaches a provider serving that format.
    /// A glob is a fallback; an exact id is a statement. The OpenAI provider
    /// carries `o*` for legacy model names, and that catches every
    /// `opencode-go-*` id. Because OpenAI speaks the caller's wire natively
    /// while the exact match needs a conversion, the native pass reached the
    /// glob first and every OpenCode Go model from a Responses client was sent
    /// to api.openai.com, which 404s a name it has never heard of.
    #[test]
    fn an_exact_id_beats_another_providers_glob_even_when_it_needs_translating() {
        let r = registry(
            r#"
providers:
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    models: ["gpt-*", "o*"]
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    models:
      - id: opencode-go-deepseek-v4.1-flash
        upstream_id: deepseek-v4.1-flash
"#,
        );
        let got = r
            .resolve("opencode-go-deepseek-v4.1-flash", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(got.provider_id, "opencode-go", "the glob must not win");
        assert_eq!(got.upstream_model, "deepseek-v4.1-flash");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages
            ))
        );
    }

    /// The native-first rule still holds where it was meant to: between two
    /// providers that both name a model exactly, the one needing no conversion
    /// wins.
    #[test]
    fn native_still_beats_translated_between_two_exact_matches() {
        let r = registry(
            r#"
providers:
  - id: native
    wire: openai_responses
    base_url: https://a.test
    models: ["shared-model"]
  - id: translated
    wire: anthropic_messages
    base_url: https://b.test
    models: ["shared-model"]
"#,
        );
        let got = r.resolve("shared-model", Wire::OpenaiResponses).unwrap();
        assert_eq!(got.provider_id, "native");
        assert_eq!(got.translate, None);
    }

    const GLOB_AND_EXACT: &str = r#"
providers:
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    models: ["gpt-*", "o*"]
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    models:
      - id: opencode-go-deepseek-v4.1-flash
        upstream_id: deepseek-v4.1-flash
"#;

    /// A glob is a fallback; an exact id is a statement. `o*` on the OpenAI
    /// provider catches every `opencode-go-*` id, and matching used to consider
    /// wire-nativeness before specificity -- so the glob won and every OpenCode
    /// Go model asked for by a Responses client was sent to api.openai.com,
    /// which 404s a name it has never heard of.
    #[test]
    fn an_exact_id_beats_another_providers_glob() {
        let r = registry(GLOB_AND_EXACT);
        let got = r
            .resolve("opencode-go-deepseek-v4.1-flash", Wire::OpenaiResponses)
            .unwrap();
        assert_eq!(got.provider_id, "opencode-go");
        assert_eq!(got.upstream_model, "deepseek-v4.1-flash");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::OpenaiResponses,
                Wire::AnthropicMessages
            ))
        );
    }

    /// Nothing matched is an answer, not a reason to pick a provider. Sending
    /// it to the wire's default meant an upstream that had never heard of the
    /// model replied 404, and the fault read as the provider's.
    #[test]
    fn an_unmatched_model_is_refused_rather_than_sent_to_a_default() {
        let r = registry(GLOB_AND_EXACT);
        let error = r
            .resolve("nothing-configures-this", Wire::OpenaiResponses)
            .unwrap_err();
        assert!(
            matches!(error, ResolveError::UnknownModel { .. }),
            "{error:?}"
        );
    }

    /// A model that resolves to a provider we cannot reach from this wire is
    /// its own answer, and naming the gap is the whole point.
    #[test]
    fn a_model_on_an_unreachable_wire_names_the_gap() {
        let r = registry(
            r#"
providers:
  - id: legacy
    wire: openai_chat_completions
    base_url: https://legacy.test
    models: ["some-model"]
"#,
        );
        let error = r
            .resolve("some-model", Wire::OpenaiChatCompletions)
            .expect("a native match needs no adapter");
        assert_eq!(error.translate, None);

        // Nothing converts *into* chat completions from Anthropic's side here;
        // the adapter runs the other way.
        let r2 = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-opus-5"]
"#,
        );
        let error = r2
            .resolve("claude-opus-5", Wire::OpenaiChatCompletions)
            .unwrap_err();
        assert!(matches!(error, ResolveError::NoAdapter { .. }), "{error:?}");
    }

    #[test]
    fn claude_code_reaches_a_chat_completions_provider_through_the_new_adapter() {
        let r = registry(
            r#"
providers:
  - id: legacy
    wire: openai_chat_completions
    base_url: https://legacy.test
    models: ["some-model"]
"#,
        );
        let got = r.resolve("some-model", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "legacy");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiChatCompletions
            ))
        );
    }

    #[test]
    fn a_conversion_that_does_not_exist_is_still_refused() {
        // The reverse direction has no adapter, because no client we serve
        // speaks chat-completions. A client must not be handed a provider on
        // the strength of a conversion nobody wrote.
        let r = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-opus-5"]
"#,
        );
        let err = r
            .resolve("claude-opus-5", Wire::OpenaiChatCompletions)
            .unwrap_err();
        // Named, not merely unknown: the model is configured, and what is
        // missing is a conversion into the wire its provider speaks.
        assert!(matches!(err, ResolveError::NoAdapter { .. }), "{err:?}");
    }

    #[test]
    fn claude_code_reaches_an_openai_provider_through_the_reverse_adapter() {
        let r = registry(BOTH_PROTOCOLS);
        let got = r.resolve("gpt-5.6-sol", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "openai");
        assert_eq!(
            got.translate,
            Some(Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiResponses
            ))
        );
    }

    #[test]
    fn an_unknown_model_is_refused_rather_than_defaulted() {
        // This used to hand the request to the wire's default provider, which
        // turned "nothing configures this" into a 404 from whichever upstream
        // received it -- the config's fault, reported as the provider's.
        let r = registry(TWO_PROVIDERS);
        let error = r
            .resolve("something-new", Wire::AnthropicMessages)
            .unwrap_err();
        assert!(
            matches!(error, ResolveError::UnknownModel { .. }),
            "{error:?}"
        );
    }

    #[test]
    fn unknown_model_without_a_default_lists_what_is_configured() {
        let r = registry(
            r#"
providers:
  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai
    models: ["glm-5.2"]
"#,
        );
        let err = r
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .unwrap_err();
        assert!(err.to_string().contains("glm-5.2"), "{err}");
    }

    #[test]
    fn glob_escaping_stops_a_model_name_smuggling_a_pattern() {
        let r = registry(
            r#"
providers:
  - id: p
    wire: anthropic_messages
    base_url: https://p.test
    models: ["claude-4.5-*"]
"#,
        );
        // The '.' is a literal, so 'claude-4x5-foo' must not match it.
        assert!(r
            .resolve("claude-4x5-foo", Wire::AnthropicMessages)
            .is_err());
        assert!(r.resolve("claude-4.5-foo", Wire::AnthropicMessages).is_ok());
    }

    #[test]
    fn an_anthropic_client_can_be_routed_to_a_bedrock_upstream() {
        // The whole point of splitting Wire from Transport: one inbound
        // shape, two ways of reaching a provider, chosen per model.
        let r = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-haiku-*"]
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential:
      kind: aws
      access_key: {nonce: "00", ciphertext: "00"}
      secret_key: {nonce: "00", ciphertext: "00"}
    models:
      - id: "claude-opus-*"
        upstream_id: "us.anthropic.claude-opus-4-5-v1:0"
"#,
        );

        let direct = r
            .resolve("claude-haiku-4-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(direct.transport, Transport::Http);
        assert!(direct.transport.relays_verbatim());

        let via_bedrock = r.resolve("claude-opus-5", Wire::AnthropicMessages).unwrap();
        assert_eq!(via_bedrock.transport, Transport::Bedrock);
        assert_eq!(
            via_bedrock.upstream_model,
            "us.anthropic.claude-opus-4-5-v1:0"
        );
        assert!(
            !via_bedrock.transport.relays_verbatim(),
            "the forwarder must know it has to rewrite and transcode"
        );
        assert!(matches!(via_bedrock.credential, Credential::Aws { .. }));
    }

    /// §2 of `docs/internal/provider-types-and-catalog.md`: one host, several wires.
    /// OpenCode Go serves GLM over chat completions and DeepSeek over Messages
    /// from one base URL and one key, so the wire is the model's and the
    /// provider's is only the default for models that name none.
    #[test]
    fn a_model_that_names_its_own_wire_is_served_over_it() {
        let r = registry(
            r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    models:
      - deepseek-v4-pro
      - id: glm-5.3
        wire: openai_chat_completions
"#,
        );
        let glm = r.resolve("glm-5.3", Wire::AnthropicMessages).unwrap();
        assert_eq!(glm.wire, Wire::OpenaiChatCompletions);
        assert_eq!(
            glm.translate,
            Some(Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiChatCompletions
            ))
        );

        let deepseek = r
            .resolve("deepseek-v4-pro", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(deepseek.wire, Wire::AnthropicMessages);
        assert_eq!(deepseek.translate, None);
    }

    /// Fireworks and Meta answer the same model on Messages and on Responses
    /// from one base URL, so the caller's wire picks the endpoint: Claude Code
    /// is relayed to `/v1/messages` and Codex to `/v1/responses`, neither
    /// translated. It picks nothing else -- the provider, its key and its
    /// price are the model's either way.
    #[test]
    fn a_model_served_over_the_callers_wire_is_relayed_over_it() {
        let r = registry(
            r#"
providers:
  - id: meta
    wire: openai_responses
    base_url: https://api.meta.ai
    models:
      - id: muse-wonder-1.0
        other_wires: [anthropic_messages]
"#,
        );
        let claude_code = r
            .resolve("muse-wonder-1.0", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(claude_code.wire, Wire::AnthropicMessages);
        assert_eq!(claude_code.translate, None);
        assert_eq!(claude_code.base_url, "https://api.meta.ai");

        let codex = r.resolve("muse-wonder-1.0", Wire::OpenaiResponses).unwrap();
        assert_eq!(codex.wire, Wire::OpenaiResponses);
        assert_eq!(codex.translate, None);

        // The classifier names no wire of its own, so it gets the model's.
        let classifier = r.resolve_for_classifier("muse-wonder-1.0").unwrap();
        assert_eq!(classifier.wire, Wire::OpenaiResponses);
    }

    /// Moonshot serves Responses at `api.moonshot.ai/v1` and Messages at
    /// `api.moonshot.ai/anthropic` (probed 2026-10-26: `/v1/messages` is a
    /// 404). A caller relayed over the other wire goes to the address named
    /// for it; the model's own wire stays at `base_url`. Each entry of
    /// `other_wires` carries its own address, or none: a wire listed bare is
    /// at the model's, whatever its neighbours name.
    #[test]
    fn each_other_wire_may_be_served_at_an_address_of_its_own() {
        let r = registry(
            r#"
providers:
  - id: moonshot
    wire: openai_responses
    base_url: https://api.moonshot.test
    models:
      - id: kimi-k3
        other_wires:
          - {wire: anthropic_messages, base_url: "https://api.moonshot.test/anthropic/"}
          - openai_chat_completions
"#,
        );
        let chat = r.resolve("kimi-k3", Wire::OpenaiChatCompletions).unwrap();
        assert_eq!(chat.wire, Wire::OpenaiChatCompletions);
        assert_eq!(
            chat.base_url, "https://api.moonshot.test",
            "a bare entry is at the model's address, not its neighbour's"
        );

        let claude_code = r.resolve("kimi-k3", Wire::AnthropicMessages).unwrap();
        assert_eq!(claude_code.wire, Wire::AnthropicMessages);
        assert_eq!(claude_code.translate, None);
        assert_eq!(
            claude_code.base_url, "https://api.moonshot.test/anthropic",
            "the trailing slash is dropped, as for a model's own base_url"
        );

        let codex = r.resolve("kimi-k3", Wire::OpenaiResponses).unwrap();
        assert_eq!(codex.base_url, "https://api.moonshot.test");

        // The classifier names no wire, so it gets the model's own, and its
        // address with it.
        let classifier = r.resolve_for_classifier("kimi-k3").unwrap();
        assert_eq!(classifier.base_url, "https://api.moonshot.test");
    }

    /// A caller whose wire the model is not served over is translated to the
    /// model's own wire, as before -- not to whichever other wire it lists.
    #[test]
    fn a_caller_on_no_served_wire_is_translated_to_the_models_own() {
        let r = registry(
            r#"
providers:
  - id: host
    wire: openai_responses
    base_url: https://host.test
    models:
      - id: m
        other_wires: [openai_chat_completions]
"#,
        );
        let resolved = r.resolve("m", Wire::AnthropicMessages).unwrap();
        assert_eq!(resolved.wire, Wire::OpenaiResponses);
        assert_eq!(
            resolved.translate,
            Some(Translation::new(
                Wire::AnthropicMessages,
                Wire::OpenaiResponses
            ))
        );
    }

    // ---- Namespaced: a snapshot that carries `aliases:` --------------------

    fn namespaced(yaml: &str) -> Registry {
        let config = Config::from_yaml(yaml, "test").expect("parses");
        let aliases = config.aliases.clone();
        let providers = config
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        Registry::build_with(providers, aliases.as_deref()).expect("builds")
    }

    /// Example 2 of the design doc: one model, two hosts, neither renamed.
    const SUBSCRIPTION_AND_BEDROCK: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models:
      - claude-opus-5
      - id: claude-haiku-4-5
        max_input_tokens: 200000
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {kind: bedrock_bearer, token: {nonce: "00", ciphertext: "00"}}
    models:
      - id: claude-opus-5
        upstream_id: us.anthropic.claude-opus-5
        context_1m: true
aliases:
  - id: claude-opus-5
    context_1m: true
    options: [{model: anthropic/claude-opus-5}, {model: bedrock/claude-opus-5}]
  - id: claude-haiku-4-5
    options: [{model: anthropic/claude-haiku-4-5}]
"#;

    #[test]
    fn a_namespaced_id_resolves_exactly_and_sends_the_bare_name_upstream() {
        let r = namespaced(SUBSCRIPTION_AND_BEDROCK);
        let direct = r
            .resolve("anthropic/claude-opus-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(direct.provider_id, "anthropic");
        assert_eq!(
            direct.upstream_model, "claude-opus-5",
            "the `<provider>/` prefix is ours and must never reach the upstream"
        );
        assert_eq!(direct.gateway_model, "anthropic/claude-opus-5");

        let bedrock = r
            .resolve("bedrock/claude-opus-5[1m]", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(bedrock.provider_id, "bedrock");
        assert_eq!(bedrock.upstream_model, "us.anthropic.claude-opus-5");
    }

    #[test]
    fn a_bare_name_reaches_a_model_only_through_its_alias() {
        let r = namespaced(SUBSCRIPTION_AND_BEDROCK);
        let got = r.resolve("claude-opus-5", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.gateway_model, "anthropic/claude-opus-5", "the owner");
        assert_eq!(
            r.alias_options("claude-opus-5[1m]").unwrap(),
            ["anthropic/claude-opus-5", "bedrock/claude-opus-5"]
        );
        // An alias answers capability questions for the option it resolves to.
        assert_eq!(
            r.capabilities("claude-haiku-4-5").max_input_tokens,
            Some(200_000)
        );
    }

    /// A bare id a provider lists is not routable on its own in a namespaced
    /// snapshot: the alias table, not the provider list, decides which
    /// account a bare name bills.
    #[test]
    fn a_bare_name_with_no_alias_is_unknown() {
        let r = namespaced(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
aliases: []
"#,
        );
        let error = r
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .unwrap_err();
        assert!(
            matches!(error, ResolveError::UnknownModel { .. }),
            "{error:?}"
        );
        assert!(r
            .resolve("anthropic/claude-opus-5", Wire::AnthropicMessages)
            .is_ok());
    }

    #[test]
    fn namespaced_ids_and_aliases_are_both_advertised() {
        let r = namespaced(SUBSCRIPTION_AND_BEDROCK);
        assert_eq!(
            r.advertised_models(),
            [
                "anthropic/claude-haiku-4-5",
                "anthropic/claude-opus-5",
                "bedrock/claude-opus-5[1m]",
                "claude-haiku-4-5",
                "claude-opus-5[1m]",
            ]
        );
    }

    fn namespaced_error(yaml: &str) -> ResolveError {
        let config = Config::from_yaml(yaml, "test").expect("parses");
        let aliases = config.aliases.clone();
        let providers = config
            .resolve(&|_| Ok("test-credential".to_string()))
            .expect("resolves");
        match Registry::build_with(providers, aliases.as_deref()) {
            Ok(_) => panic!("expected the registry to refuse this"),
            Err(error) => error,
        }
    }

    const ONE_PROVIDER: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
"#;

    #[test]
    fn a_namespaced_snapshot_has_no_globs() {
        let error = namespaced_error(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: ["claude-*"]
aliases: []
"#,
        );
        assert!(
            matches!(error, ResolveError::GlobNotAllowed { .. }),
            "{error:?}"
        );
    }

    #[test]
    fn an_alias_must_name_namespaced_ids_that_resolve() {
        let bare_option = namespaced_error(&format!(
            "{ONE_PROVIDER}aliases:\n  - id: opus\n    options: [{{model: claude-opus-5}}]\n"
        ));
        assert!(
            matches!(bare_option, ResolveError::UnknownAliasOption { .. }),
            "an alias option is never another alias or a bare id: {bare_option:?}"
        );

        let slashed = namespaced_error(&format!(
            "{ONE_PROVIDER}aliases:\n  - id: a/b\n    options: [{{model: anthropic/claude-opus-5}}]\n"
        ));
        assert!(
            matches!(slashed, ResolveError::NamespacedAlias { .. }),
            "{slashed:?}"
        );

        let empty = namespaced_error(&format!(
            "{ONE_PROVIDER}aliases:\n  - id: opus\n    options: []\n"
        ));
        assert!(
            matches!(empty, ResolveError::EmptyAlias { .. }),
            "{empty:?}"
        );

        let twice = namespaced_error(&format!(
            "{ONE_PROVIDER}aliases:\n  - id: opus\n    options: [{{model: anthropic/claude-opus-5}}]\n  - id: opus\n    options: [{{model: anthropic/claude-opus-5}}]\n"
        ));
        assert!(
            matches!(twice, ResolveError::DuplicateAlias { .. }),
            "{twice:?}"
        );
    }

    /// The publish-time price check reads this, so it must be the request
    /// path's own lookup: a Bedrock model with no explicit reference unwraps
    /// its inference profile, and one with a reference uses it verbatim.
    #[test]
    fn the_price_key_follows_the_explicit_reference_else_the_transport() {
        let r = namespaced(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    price_list: anthropic
    credential: {kind: bedrock_bearer, token: {nonce: "00", ciphertext: "00"}}
    models:
      - id: claude-opus-5
        upstream_id: us.anthropic.claude-opus-5
        price: {key: claude-opus-5}
      - id: claude-haiku-4-5
        upstream_id: us.anthropic.claude-haiku-4-5-20251001-v1:0
aliases: []
"#,
        );
        let opus = r
            .resolve("bedrock/claude-opus-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(
            opus.price_key(),
            ("anthropic", "claude-opus-5"),
            "an explicit key is a vendor name, so its list is the provider's, not `bedrock`"
        );
        let (list, key) = opus.price_key();
        assert!(crate::pricing::price_for(list, key).is_some());
        let haiku = r
            .resolve("bedrock/claude-haiku-4-5", Wire::AnthropicMessages)
            .unwrap();
        assert_eq!(
            haiku.price_key(),
            ("bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0")
        );
        let (list, key) = haiku.price_key();
        assert!(crate::pricing::price_for(list, key).is_some());
    }

    /// The routed id is advertised and is not a model. A client reads this list
    /// to learn what it may ask for, so an id it cannot see is an id nobody
    /// discovers -- and an id that *resolved* would be a synthetic model
    /// entering pricing, `Resolved` and the capture columns as though it were
    /// real.
    #[test]
    fn the_routed_id_is_advertised_and_still_resolves_to_nothing() {
        let plain = registry(TWO_PROVIDERS);
        assert!(
            !plain.advertised_models().contains(&"tuneloop-auto".into()),
            "a gateway with no routing configured advertises no routed id"
        );

        let routing = registry(TWO_PROVIDERS).advertising(Some("tuneloop-auto".into()));
        let advertised = routing.advertised_models();
        assert_eq!(
            advertised.iter().rev().take(2).collect::<Vec<_>>(),
            ["tuneloop-auto[1m]", "tuneloop-auto"],
            "last, so the list reads as the models and then the router: {advertised:?}"
        );
        assert!(
            routing
                .resolve("tuneloop-auto", Wire::AnthropicMessages)
                .is_err(),
            "`app::proxy` replaces it with a real model before this is asked; one that \
             arrives here still carrying it is a bug, and must be loud"
        );
        assert!(
            !routing.configures_model("tuneloop-auto"),
            "advertising it must not make it a provider's model"
        );
    }

    /// §7: both spellings are served, and the suffix is a statement to the
    /// client about its own accounting rather than anything the router acts on
    /// -- Claude Code strips it before dispatch, so both arrive here identical.
    /// Advertising only the bare id left a developer wanting the 1M behaviour
    /// no id to select; advertising only the suffixed one would claim 1M for
    /// sessions that never asked for it.
    #[test]
    fn both_spellings_of_the_routed_id_are_advertised() {
        let routing = registry(TWO_PROVIDERS).advertising(Some("tuneloop-auto".into()));
        let advertised = routing.advertised_models();
        for id in ["tuneloop-auto", "tuneloop-auto[1m]"] {
            assert!(advertised.contains(&id.to_string()), "{id}: {advertised:?}");
            assert!(
                routing.resolve(id, Wire::AnthropicMessages).is_err(),
                "{id} is advertised and is still not a model"
            );
        }
    }

    #[test]
    fn model_names_lists_globs_as_written_not_as_compiled_regexes() {
        let r = registry(TWO_PROVIDERS);
        let names = r.model_names();
        assert!(
            names.contains(&"claude-*".to_string()),
            "a model picker must see the glob, not its compiled form: {names:?}"
        );
        assert!(
            names.iter().all(|n| !n.contains("(.*)")),
            "leaked a compiled regex: {names:?}"
        );
    }

    #[test]
    fn globs_route_but_are_never_advertised() {
        let r = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models:
      - claude-opus-5
      - claude-haiku-4-5
      - "claude-*"
"#,
        );
        assert_eq!(
            r.advertised_models(),
            vec!["claude-haiku-4-5".to_string(), "claude-opus-5".to_string()],
            "a client must never be offered a pattern it would send back verbatim"
        );
        assert!(
            r.model_names().contains(&"claude-*".to_string()),
            "diagnostics still show the pattern"
        );
        // The glob keeps routing names nobody enumerated.
        assert!(r
            .resolve("claude-sonnet-5", Wire::AnthropicMessages)
            .is_ok());
    }

    #[test]
    fn sensitive_headers_collects_and_deduplicates_provider_auth_headers() {
        let r = registry(
            r#"
providers:
  - id: gw1
    wire: openai_responses
    base_url: https://gw1.example
    auth_header: X-LiteLLM-API-Key
    models: [m1]
  - id: gw2
    wire: openai_responses
    base_url: https://gw2.example
    auth_header: Ocp-Apim-Subscription-Key
    models: [m2]
  - id: gw3
    wire: openai_responses
    base_url: https://gw3.example
    auth_header: x-litellm-api-key
    models: [m3]
  - id: standard
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    models: [claude-opus-5]
"#,
        );
        assert_eq!(
            r.sensitive_headers().as_ref(),
            &[
                "ocp-apim-subscription-key".to_string(),
                "x-litellm-api-key".to_string(),
            ]
        );
    }
}
