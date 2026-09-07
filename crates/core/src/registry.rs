//! Model to provider resolution.
//!
//! This is the single resolution point in the gateway. V0 answers "which
//! upstream serves this model name"; smart routing later answers "which
//! upstream *should* serve this request" from the same seat, which is why
//! callers get a [`Resolved`] rather than reaching into the provider list.
//!
//! Matching is by inbound [`Protocol`], not by [`Upstream`]: an Anthropic-
//! speaking client can be served by an `anthropic` upstream or a `bedrock` one,
//! and the difference is the forwarder's problem, not the caller's.

use std::collections::HashMap;

use regex::Regex;

use crate::config::{Credential, Protocol, ResolvedProvider, Upstream};

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    #[error("no provider configured for model `{model}`; configured: {configured}")]
    UnknownModel { model: String, configured: String },
    #[error("no default provider configured for protocol {0}")]
    NoDefault(Protocol),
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
    pub upstream: Upstream,
    pub base_url: String,
    pub credential: Credential,
    /// Whether this provider accepts the caller's own credential in place of
    /// ours. See `ResolvedProvider::allow_client_credential`.
    pub allow_client_credential: bool,
    /// The model name to send upstream. Equal to the requested name unless a
    /// mapping renamed it — which is how `claude-opus-5` becomes a Bedrock
    /// inference-profile id.
    pub upstream_model: String,
    /// True when the model was not matched and the protocol default answered.
    pub via_default: bool,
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
    /// Exact model name -> (provider index, upstream template).
    exact: HashMap<String, (usize, Option<String>)>,
    /// Wildcard patterns, most specific first.
    patterns: Vec<Pattern>,
    defaults: HashMap<Protocol, usize>,
}

impl Registry {
    pub fn build(providers: Vec<ResolvedProvider>) -> Result<Self, ResolveError> {
        let mut exact = HashMap::new();
        let mut patterns = Vec::new();
        let mut defaults = HashMap::new();

        for (index, provider) in providers.iter().enumerate() {
            if provider.default {
                defaults.insert(provider.protocol(), index);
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
                        .or_insert((index, template));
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
    pub fn advertised_models(&self) -> Vec<String> {
        let mut names: Vec<String> = self.exact.keys().cloned().collect();
        names.sort();
        names
    }

    /// Resolve a requested model name. Order: exact, then wildcard by
    /// specificity, then the protocol's default provider.
    pub fn resolve(&self, model: &str, protocol: Protocol) -> Result<Resolved, ResolveError> {
        if let Some((index, template)) = self.exact.get(model) {
            if self.providers[*index].protocol() == protocol {
                return Ok(self.build_resolved(
                    *index,
                    template.clone().unwrap_or_else(|| model.to_string()),
                    false,
                ));
            }
        }

        for pattern in &self.patterns {
            if self.providers[pattern.provider].protocol() != protocol {
                continue;
            }
            if let Some(captures) = pattern.regex.captures(model) {
                let upstream = match &pattern.upstream_template {
                    Some(template) => substitute(template, &captures),
                    None => model.to_string(),
                };
                return Ok(self.build_resolved(pattern.provider, upstream, false));
            }
        }

        match self.defaults.get(&protocol) {
            Some(index) => Ok(self.build_resolved(*index, model.to_string(), true)),
            None => Err(ResolveError::UnknownModel {
                model: model.to_string(),
                configured: self.model_names().join(", "),
            }),
        }
    }

    /// The provider that answers unmatched routes on a protocol, used by the
    /// catch-all where there is no model name to route on.
    pub fn default_for(&self, protocol: Protocol) -> Result<Resolved, ResolveError> {
        match self.defaults.get(&protocol) {
            Some(index) => Ok(self.build_resolved(*index, String::new(), true)),
            None => Err(ResolveError::NoDefault(protocol)),
        }
    }

    fn build_resolved(&self, index: usize, upstream_model: String, via_default: bool) -> Resolved {
        let provider = &self.providers[index];
        Resolved {
            provider_id: provider.id.clone(),
            upstream: provider.upstream,
            base_url: provider.base_url.clone(),
            credential: provider.credential.clone(),
            allow_client_credential: provider.allow_client_credential,
            upstream_model,
            via_default,
        }
    }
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
    upstream: anthropic
    base_url: https://api.anthropic.com
    api_key_env: K
    default: true
    models: ["claude-*"]
  - id: zai
    upstream: anthropic
    base_url: https://api.z.ai/api/anthropic
    api_key_env: K
    models:
      - id: glm-5.2
        upstream_id: glm-5.2-turbo
"#;

    #[test]
    fn exact_match_wins_and_can_rename() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("glm-5.2", Protocol::Anthropic).unwrap();
        assert_eq!(got.provider_id, "zai");
        assert_eq!(got.upstream_model, "glm-5.2-turbo");
        assert!(!got.via_default);
    }

    #[test]
    fn wildcard_passes_the_requested_name_through_unchanged() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("claude-opus-5", Protocol::Anthropic).unwrap();
        assert_eq!(got.provider_id, "anthropic");
        assert_eq!(got.upstream_model, "claude-opus-5");
    }

    #[test]
    fn more_literal_detail_beats_a_broader_glob() {
        let r = registry(
            r#"
providers:
  - id: broad
    upstream: anthropic
    base_url: https://broad.test
    models: ["claude-*"]
  - id: narrow
    upstream: anthropic
    base_url: https://narrow.test
    models: ["claude-opus-*"]
"#,
        );
        assert_eq!(
            r.resolve("claude-opus-5", Protocol::Anthropic)
                .unwrap()
                .provider_id,
            "narrow"
        );
        assert_eq!(
            r.resolve("claude-haiku-4-5", Protocol::Anthropic)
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
    upstream: openai
    base_url: https://proxy.test
    models:
      - id: "fast-*"
        upstream_id: "accounts/tuneloop/models/*-turbo"
"#,
        );
        let got = r.resolve("fast-glm", Protocol::Openai).unwrap();
        assert_eq!(got.upstream_model, "accounts/tuneloop/models/glm-turbo");
    }

    #[test]
    fn protocol_mismatch_does_not_match_an_openai_model_to_an_anthropic_provider() {
        let r = registry(TWO_PROVIDERS);
        let err = r.resolve("glm-5.2", Protocol::Openai).unwrap_err();
        assert!(matches!(err, ResolveError::UnknownModel { .. }));
    }

    #[test]
    fn unknown_model_falls_through_to_the_protocol_default() {
        let r = registry(TWO_PROVIDERS);
        let got = r.resolve("something-new", Protocol::Anthropic).unwrap();
        assert_eq!(got.provider_id, "anthropic");
        assert!(got.via_default);
    }

    #[test]
    fn unknown_model_without_a_default_lists_what_is_configured() {
        let r = registry(
            r#"
providers:
  - id: zai
    upstream: anthropic
    base_url: https://api.z.ai
    models: ["glm-5.2"]
"#,
        );
        let err = r.resolve("claude-opus-5", Protocol::Anthropic).unwrap_err();
        assert!(err.to_string().contains("glm-5.2"), "{err}");
    }

    #[test]
    fn glob_escaping_stops_a_model_name_smuggling_a_pattern() {
        let r = registry(
            r#"
providers:
  - id: p
    upstream: anthropic
    base_url: https://p.test
    models: ["claude-4.5-*"]
"#,
        );
        // The '.' is a literal, so 'claude-4x5-foo' must not match it.
        assert!(r.resolve("claude-4x5-foo", Protocol::Anthropic).is_err());
        assert!(r.resolve("claude-4.5-foo", Protocol::Anthropic).is_ok());
    }

    #[test]
    fn an_anthropic_client_can_be_routed_to_a_bedrock_upstream() {
        // The whole point of splitting Protocol from Upstream: one inbound
        // shape, two ways of reaching a provider, chosen per model.
        let r = registry(
            r#"
providers:
  - id: anthropic
    upstream: anthropic
    base_url: https://api.anthropic.com
    api_key_env: K
    default: true
    models: ["claude-haiku-*"]
  - id: bedrock
    upstream: bedrock
    region: us-east-1
    access_key_env: A
    secret_key_env: S
    models:
      - id: "claude-opus-*"
        upstream_id: "us.anthropic.claude-opus-4-5-v1:0"
"#,
        );

        let direct = r.resolve("claude-haiku-4-5", Protocol::Anthropic).unwrap();
        assert_eq!(direct.upstream, Upstream::Anthropic);
        assert!(direct.upstream.relays_verbatim());

        let via_bedrock = r.resolve("claude-opus-5", Protocol::Anthropic).unwrap();
        assert_eq!(via_bedrock.upstream, Upstream::Bedrock);
        assert_eq!(
            via_bedrock.upstream_model,
            "us.anthropic.claude-opus-4-5-v1:0"
        );
        assert!(
            !via_bedrock.upstream.relays_verbatim(),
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
    upstream: anthropic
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
        assert!(r.resolve("claude-sonnet-5", Protocol::Anthropic).is_ok());
    }
}
