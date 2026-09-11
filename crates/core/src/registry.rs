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

use crate::config::{Billing, Credential, ResolvedProvider, Transport, Wire};
use crate::translate::{adapter_exists, Translation};

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    #[error("no provider configured for model `{model}`; configured: {configured}")]
    UnknownModel { model: String, configured: String },
    #[error("no default provider configured for wire {0}")]
    NoDefault(Wire),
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
    /// The credential variable this provider asked for and did not get, when
    /// `optional` let the gateway boot anyway. Routing still reaches it; the
    /// request is refused with this named, rather than silently rerouted.
    pub missing_credential_env: Option<String>,
    /// Whether this provider accepts the caller's own credential in place of
    /// ours. See `ResolvedProvider::allow_client_credential`.
    pub allow_client_credential: bool,
    /// The model name to send upstream. Equal to the requested name unless a
    /// mapping renamed it — which is how `claude-opus-5` becomes a Bedrock
    /// inference-profile id.
    pub upstream_model: String,
    /// True when the model was not matched and the wire default answered.
    pub via_default: bool,
    /// Set when the upstream does not speak the caller's wire and an
    /// adapter stands between them. `None` is the passthrough case, where the
    /// bytes the client sent are the bytes the upstream receives.
    pub translate: Option<Translation>,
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
    /// Wildcard patterns, most specific first.
    patterns: Vec<Pattern>,
    defaults: HashMap<Wire, usize>,
}

impl Registry {
    pub fn build(providers: Vec<ResolvedProvider>) -> Result<Self, ResolveError> {
        let mut exact = HashMap::new();
        let mut patterns = Vec::new();
        let mut defaults = HashMap::new();

        for (index, provider) in providers.iter().enumerate() {
            if provider.default {
                defaults.insert(provider.wire, index);
            }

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
                    exact
                        .entry(pattern.to_string())
                        .or_insert((index, template, spec.context_1m()));
                }
            }
        }

        patterns.sort_by_key(|p| std::cmp::Reverse(p.specificity));

        Ok(Self {
            providers,
            exact,
            patterns,
            defaults,
        })
    }

    pub fn providers(&self) -> &[ResolvedProvider] {
        &self.providers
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
        names
    }

    /// Resolve a requested model name. Order: exact, then wildcard by
    /// specificity, then the wire's default provider.
    ///
    /// Each of those is tried first against providers that speak the caller's
    /// wire natively, and only then against providers an adapter can reach.
    /// Native always wins, so adding a translation can never quietly redirect
    /// traffic that already worked — a Codex request for `gpt-5.6-sol` keeps
    /// going to OpenAI even once Anthropic is reachable by translation.
    pub fn resolve(&self, model: &str, wire: Wire) -> Result<Resolved, ResolveError> {
        for translated in [false, true] {
            if let Some(resolved) = self.match_model(model, wire, translated) {
                return Ok(resolved);
            }
        }

        match self.defaults.get(&wire) {
            Some(index) => Ok(self.build_resolved(*index, model.to_string(), true)),
            None => Err(ResolveError::UnknownModel {
                model: model.to_string(),
                configured: self.model_names().join(", "),
            }),
        }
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
    fn match_model(&self, model: &str, wire: Wire, translated: bool) -> Option<Resolved> {
        let model = strip_1m_suffix(model);
        let eligible = |index: usize| {
            let provider_wire = self.providers[index].wire;
            if translated {
                (provider_wire != wire && adapter_exists(wire, provider_wire))
                    .then_some(Some(Translation::new(wire, provider_wire)))
            } else {
                (provider_wire == wire).then_some(None)
            }
        };

        if let Some((index, template, _)) = self.exact.get(model) {
            if let Some(translate) = eligible(*index) {
                return Some(self.build_with(
                    *index,
                    template.clone().unwrap_or_else(|| model.to_string()),
                    false,
                    translate,
                ));
            }
        }

        for pattern in &self.patterns {
            let Some(translate) = eligible(pattern.provider) else {
                continue;
            };
            if let Some(captures) = pattern.regex.captures(model) {
                let upstream = match &pattern.upstream_template {
                    Some(template) => substitute(template, &captures),
                    None => model.to_string(),
                };
                return Some(self.build_with(pattern.provider, upstream, false, translate));
            }
        }

        None
    }

    /// The provider that answers unmatched routes on a wire, used by the
    /// catch-all where there is no model name to route on.
    pub fn default_for(&self, wire: Wire) -> Result<Resolved, ResolveError> {
        match self.defaults.get(&wire) {
            Some(index) => Ok(self.build_resolved(*index, String::new(), true)),
            None => Err(ResolveError::NoDefault(wire)),
        }
    }

    fn build_resolved(&self, index: usize, upstream_model: String, via_default: bool) -> Resolved {
        self.build_with(index, upstream_model, via_default, None)
    }

    fn build_with(
        &self,
        index: usize,
        upstream_model: String,
        via_default: bool,
        translate: Option<Translation>,
    ) -> Resolved {
        let provider = &self.providers[index];
        Resolved {
            provider_id: provider.id.clone(),
            wire: provider.wire,
            transport: provider.transport,
            base_url: provider.base_url.clone(),
            credential: provider.credential.clone(),
            price_list: provider.price_list.clone(),
            billing: provider.billing,
            missing_credential_env: provider.missing_credential_env.clone(),
            allow_client_credential: provider.allow_client_credential,
            upstream_model,
            via_default,
            translate,
        }
    }
}

/// Strip a trailing `[1m]` (any casing), the marker Claude Code appends to a
/// model id to select its 1M-context variant. It is a client-side hint, not
/// part of any provider's real model name.
fn strip_1m_suffix(model: &str) -> &str {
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

    fn registry(yaml: &str) -> Registry {
        let providers = Config::from_yaml(yaml, "test")
            .expect("parses")
            .resolve(&|_| Some("test-credential".to_string()))
            .expect("resolves");
        Registry::build(providers).expect("builds")
    }

    const TWO_PROVIDERS: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: K
    default: true
    models: ["claude-*"]
  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai/api/anthropic
    api_key_env: K
    models:
      - id: glm-5.2
        upstream_id: glm-5.2-turbo
"#;

    #[test]
    fn exact_match_wins_and_can_rename() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("glm-5.2", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "zai");
        assert_eq!(got.upstream_model, "glm-5.2-turbo");
        assert!(!got.via_default);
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
    api_key_env: K
    models: ["claude-haiku-4-5", "claude-*"]
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    api_key_env: K
    models: ["gpt-5.6-sol", "gpt-*"]
"#;

    #[test]
    fn a_native_provider_wins_over_a_translated_one() {
        // Adding a conversion must not quietly redirect traffic that already
        // worked: an exact name on an Anthropic provider is reachable by
        // translation, but the OpenAI wildcard serves this natively and the
        // native pass runs first.
        let r = registry(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: K
    models: ["gpt-5.6-sol"]
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    api_key_env: K
    models: ["gpt-*"]
"#,
        );
        let got = r.resolve("gpt-5.6-sol", Wire::OpenaiResponses).unwrap();
        assert_eq!(got.provider_id, "openai");
        assert_eq!(got.translate, None, "no adapter should stand in the way");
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
    #[test]
    fn claude_code_reaches_a_chat_completions_provider_through_the_new_adapter() {
        let r = registry(
            r#"
providers:
  - id: legacy
    wire: openai_chat_completions
    base_url: https://legacy.test
    api_key_env: K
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
    api_key_env: K
    models: ["claude-opus-5"]
"#,
        );
        let err = r
            .resolve("claude-opus-5", Wire::OpenaiChatCompletions)
            .unwrap_err();
        assert!(matches!(err, ResolveError::UnknownModel { .. }));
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
    fn unknown_model_falls_through_to_the_wire_default() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("something-new", Wire::AnthropicMessages).unwrap();
        assert_eq!(got.provider_id, "anthropic");
        assert!(got.via_default);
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
    api_key_env: K
    default: true
    models: ["claude-haiku-*"]
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    access_key_env: A
    secret_key_env: S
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
    api_key_env: K
    default: true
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
