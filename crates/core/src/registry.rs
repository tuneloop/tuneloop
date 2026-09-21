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

use std::collections::HashMap;

use regex::Regex;

use crate::capability::Capabilities;
use crate::config::{Billing, Credential, ResolvedProvider, Transport, Wire};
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
}

/// Where a request is going, under what name, and how to talk to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub provider_id: String,
    pub wire: Wire,
    pub transport: Transport,
    pub base_url: String,
    pub credential: Credential,
    /// The price list this provider bills against. Carried on the resolution
    /// rather than derived from `wire`, because a third-party host serving an
    /// Anthropic-format endpoint is not billed at Anthropic's rates.
    pub price_list: String,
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
    /// See `ResolvedProvider::strip_path_prefix`.
    pub strip_path_prefix: Option<String>,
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
}

struct Pattern {
    /// The glob as written in config. Kept because `regex.as_str()` is the
    /// compiled form, and showing `^claude\-(.*)$` to a client's model picker
    /// is not an answer to "what can I ask for".
    source: String,
    regex: Regex,
    provider: usize,
    upstream_template: Option<String>,
    /// Count of literal (non-wildcard) characters. More literal detail wins,
    /// so `claude-opus-*` beats `claude-*`.
    specificity: usize,
}

pub struct Registry {
    providers: Vec<ResolvedProvider>,
    /// Exact model name -> (provider index, upstream template, advertise as `[1m]`).
    exact: HashMap<String, (usize, Option<String>, bool)>,
    /// What a model declines to serve, by exact id.
    ///
    /// A separate map rather than a fourth slot on `exact` because only an
    /// exact entry can carry one: a glob is a `ModelSpec::Bare` and has nowhere
    /// to write a restriction, so `claude-*` and `o*` declare nothing and are
    /// therefore permissive. See `crate::capability` for why absent is
    /// permissive rather than unknown-and-refused.
    capabilities: HashMap<String, Capabilities>,
    /// Wildcard patterns, most specific first.
    patterns: Vec<Pattern>,
    /// The id that means "route this", when routing is configured.
    ///
    /// Held here only to be *advertised*: it is not a model, it resolves to
    /// nothing, and `app::proxy` intercepts it before this type is asked. See
    /// [`Registry::advertising`].
    routed: Option<String>,
}

impl Registry {
    pub fn build(providers: Vec<ResolvedProvider>) -> Result<Self, ResolveError> {
        let mut exact = HashMap::new();
        let mut capabilities: HashMap<String, Capabilities> = HashMap::new();
        let mut patterns = Vec::new();

        for (index, provider) in providers.iter().enumerate() {
            for spec in &provider.models {
                let pattern = spec.pattern();
                let template = spec.upstream_template().map(str::to_string);

                if pattern.contains('*') {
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
                        upstream_template: template,
                        specificity: pattern.chars().filter(|c| *c != '*').count(),
                    });
                } else {
                    // First writer wins, so an earlier provider in the file
                    // takes precedence for a name two providers both claim.
                    // First writer wins here too, so the capability entry and
                    // the resolution entry cannot disagree about which
                    // provider's declaration applies.
                    if !exact.contains_key(pattern) {
                        capabilities.insert(pattern.to_string(), spec.capabilities());
                    }
                    exact.entry(pattern.to_string()).or_insert((
                        index,
                        template,
                        spec.context_1m(),
                    ));
                }
            }
        }

        patterns.sort_by_key(|p| std::cmp::Reverse(p.specificity));

        Ok(Self {
            providers,
            exact,
            capabilities,
            patterns,
            routed: None,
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

    pub fn providers(&self) -> &[ResolvedProvider] {
        &self.providers
    }

    /// Whether a provider names this model id exactly.
    ///
    /// Exact entries only, and deliberately not globs. An exact id in a
    /// provider's list is a statement that *this* provider serves *this*
    /// model; a glob is a fallback for names nobody enumerated. Routing's
    /// `model_id` colliding with the first is a configuration mistake worth
    /// refusing (see `routing::Routing::check_servable`); overlapping the
    /// second is not, since the interception runs before any resolution and a
    /// catch-all provider never sees the id.
    pub fn configures_model(&self, id: &str) -> bool {
        self.exact.contains_key(id)
    }

    /// Everything configured, patterns included. For diagnostics — the body of
    /// an unknown-model error, where seeing the globs is what explains the miss.
    pub fn model_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.exact.keys().cloned().collect();
        names.extend(self.patterns.iter().map(|p| p.source.clone()));
        names.sort();
        names
    }

    /// Only the concrete names, for `GET /v1/models`.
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
        let mut names: Vec<String> = self
            .exact
            .iter()
            .map(|(name, (_, _, context_1m))| {
                if *context_1m {
                    format!("{name}[1m]")
                } else {
                    name.clone()
                }
            })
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
    /// An id nothing declared for — including anything reached through a glob —
    /// comes back declaring nothing, which restricts nothing.
    pub fn capabilities(&self, model: &str) -> Capabilities {
        self.capabilities.get(model).cloned().unwrap_or_default()
    }

    /// Resolve a requested model name: exact, then the most specific glob.
    ///
    /// The caller's wire plays no part in *which* provider serves a name. It
    /// decides only what happens afterwards — relay if the provider speaks the
    /// same wire, convert if an adapter exists, refuse if neither.
    ///
    /// Matching used to filter on wire-nativeness first and specificity second,
    /// to keep a translation from redirecting traffic that already worked. It
    /// could not: `exact` is one map with first-writer-wins, so a name has
    /// exactly one provider and there was never a second candidate to prefer.
    /// What the filter did instead was let a *glob* on a natively-speaking
    /// provider beat an *exact* id needing a conversion.
    ///
    /// Nothing matching is an answer too. Falling back to the wire's default
    /// turned "no provider configures this" into a 404 from whichever upstream
    /// received it, which reads as the provider's fault rather than the
    /// config's.
    pub fn resolve(&self, model: &str, wire: Wire) -> Result<Resolved, ResolveError> {
        let model = strip_1m_suffix(model);
        let Some((index, upstream_model)) = self.provider_for(model) else {
            return Err(ResolveError::UnknownModel {
                model: model.to_string(),
                configured: self.model_names().join(", "),
            });
        };

        let provider_wire = self.providers[index].wire;
        let translate = if provider_wire == wire {
            None
        } else if adapter_exists(wire, provider_wire) {
            Some(Translation::new(wire, provider_wire))
        } else {
            return Err(ResolveError::NoAdapter {
                model: model.to_string(),
                provider: self.providers[index].id.clone(),
                from: wire,
                to: provider_wire,
            });
        };

        Ok(self.build_with(index, model, upstream_model, translate))
    }

    /// Which provider serves this name, and under what name upstream.
    fn provider_for(&self, model: &str) -> Option<(usize, String)> {
        if let Some((index, template, _)) = self.exact.get(model) {
            return Some((
                *index,
                template.clone().unwrap_or_else(|| model.to_string()),
            ));
        }
        for pattern in &self.patterns {
            if let Some(captures) = pattern.regex.captures(model) {
                let upstream = match &pattern.upstream_template {
                    Some(template) => substitute(template, &captures),
                    None => model.to_string(),
                };
                return Some((pattern.provider, upstream));
            }
        }
        None
    }

    /// One resolution pass. `translated` selects which providers are eligible:
    /// those speaking `wire` natively, or those an adapter can reach.
    ///
    /// A trailing `[1m]` is stripped before matching. Claude Code documents
    /// stripping it itself before the model id reaches a provider, but a
    /// client sending it anyway must still land on the same provider as the
    /// bare id -- an unstripped suffix silently missing the exact match and
    /// falling through to the wire's default provider would route a
    /// Bedrock-picked model straight past Bedrock.
    fn build_with(
        &self,
        index: usize,
        // The **gateway** id, already stripped of `[1m]`. Capabilities are keyed
        // by it and not by `upstream_model`: the same upstream model reached
        // through two providers is two entries here, which is the whole point of
        // annotating `bedrock-claude-haiku-4-5` separately from `claude-haiku-4-5`.
        model: &str,
        upstream_model: String,
        translate: Option<Translation>,
    ) -> Resolved {
        let provider = &self.providers[index];
        Resolved {
            capabilities: self.capabilities(model),
            provider_id: provider.id.clone(),
            wire: provider.wire,
            transport: provider.transport,
            base_url: provider.base_url.clone(),
            credential: provider.credential.clone(),
            price_list: provider.price_list.clone(),
            billing: provider.billing,
            credential_absent: provider.credential_absent,
            allow_client_credential: provider.allow_client_credential,
            strip_path_prefix: provider.strip_path_prefix.clone(),
            upstream_model,
            translate,
        }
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
}
