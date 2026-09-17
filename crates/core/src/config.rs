//! Provider configuration.
//!
//! Three axes that used to be one. [`Wire`] is a message format — the same type
//! describes what a client speaks and what a provider serves, so translation is
//! simply "they differ". [`Transport`] is how we reach a provider. They were one
//! enum while every upstream spoke the protocol its clients did; Bedrock is the
//! case that separates them — Anthropic in, SigV4-signed InvokeModel out.
//!
//! Secrets are never written in the file, only named: `*_env` fields hold the
//! name of an environment variable, resolved once at load time.

use std::collections::HashSet;
use std::fmt;
use std::path::Path;

use serde::Deserialize;

use crate::capability::Capabilities;
use crate::registry::Registry;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("reading {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("parsing {path}: {source}")]
    Parse {
        path: String,
        #[source]
        source: serde_yaml::Error,
    },
    #[error("no providers configured")]
    NoProviders,
    #[error("duplicate provider id `{0}`")]
    DuplicateProvider(String),
    #[error("provider `{0}` needs a base_url")]
    MissingBaseUrl(String),
    #[error(
        "provider `{0}` uses the bedrock transport and needs a region (or an explicit base_url)"
    )]
    MissingRegion(String),
    #[error("provider `{provider}` names ${var}, which is not set")]
    MissingEnv { provider: String, var: String },
    #[error(
        "provider `{provider}` uses the {transport} transport but configures {found} credentials; expected {expected}"
    )]
    WrongCredentialKind {
        provider: String,
        transport: Transport,
        found: &'static str,
        expected: &'static str,
    },
    // Both of these are boxed. They carry another error enum with several
    // `String` fields, and unboxed they push every `Result<_, ConfigError>` in
    // this module past the size clippy warns about -- for two variants that can
    // only be constructed once, at startup, on the way to exiting.
    #[error("the `classifier:` model `{model}` is not one this gateway serves: {source}")]
    ClassifierUnresolvable {
        model: String,
        #[source]
        source: Box<crate::registry::ResolveError>,
    },
    #[error(transparent)]
    Routing(#[from] Box<crate::routing::RoutingError>),
}

/// A message-API wire format.
///
/// The same type describes what a client speaks and what a provider serves,
/// which is what makes the translation rule readable: convert when the two
/// differ. Named by API rather than by vendor, because a vendor is not a format
/// — z.ai and Moonshot both expose `anthropic_messages` endpoints, and OpenAI
/// serves two different formats of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Wire {
    /// Anthropic's Messages API: `/v1/messages`, and the hosts that speak it.
    AnthropicMessages,
    /// OpenAI's Responses API: `/v1/responses`. What Codex sends.
    OpenaiResponses,
    /// OpenAI's older chat-completions API. Recorded and relayed, but no
    /// conversion to or from it exists — Codex dropped support for it in
    /// v0.153.4, so nothing we serve needs one yet.
    OpenaiChatCompletions,
}

impl Wire {
    /// Which vendor's price list a provider serving this format bills against.
    ///
    /// A stand-in, and known to be wrong for third-party hosts: z.ai serving
    /// `anthropic_messages` is not billed at Anthropic's rates. It holds for
    /// every provider configured today, and the honest fix is a per-provider
    /// override, which waits until one of those is actually priced.
    pub fn price_list(self) -> &'static str {
        match self {
            Wire::AnthropicMessages => "anthropic",
            Wire::OpenaiResponses | Wire::OpenaiChatCompletions => "openai",
        }
    }

    /// The shape a captured request body is in, from the route that served it.
    ///
    /// Read from the path rather than from the recorded `inbound_protocol`,
    /// which has drifted: rows written by older builds say `anthropic` and
    /// `openai` where newer ones say `anthropic_messages` and
    /// `openai_responses`, so a reader that trusted it would have to know every
    /// spelling every build ever used. The path has been stable since M0.
    ///
    /// `None` for the catch-all, where we forwarded something without knowing
    /// its shape and still do not.
    pub fn of_path(path: &str) -> Option<Wire> {
        match path.split('?').next().unwrap_or(path).trim_end_matches('/') {
            // `count_tokens` carries the same body shape as the call it prices.
            "/v1/messages" | "/v1/messages/count_tokens" => Some(Wire::AnthropicMessages),
            "/v1/responses" => Some(Wire::OpenaiResponses),
            "/v1/chat/completions" => Some(Wire::OpenaiChatCompletions),
            _ => None,
        }
    }

    /// The name recorded on a capture and shown in errors.
    pub fn as_str(self) -> &'static str {
        match self {
            Wire::AnthropicMessages => "anthropic_messages",
            Wire::OpenaiResponses => "openai_responses",
            Wire::OpenaiChatCompletions => "openai_chat_completions",
        }
    }
}

impl fmt::Display for Wire {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// How a provider charges, which decides what a dollar figure on a request is.
///
/// Metered credit makes the figure an invoice. A subscription makes it
/// consumption against a plan already paid for -- still a real number, because
/// the plan's limits are denominated in dollars and burn at published per-model
/// rates, but not money owed. Summing the two together yields neither.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Billing {
    /// Pay per token. Every provider configured before this field existed.
    #[default]
    Metered,
    /// A flat recurring fee. Per-request cost is notional.
    Subscription,
}

/// How the gateway reaches a provider, independent of what format it speaks.
///
/// Split from [`Wire`] because the two are genuinely independent: Bedrock is an
/// envelope — SigV4, model and stream in the URL, binary frames back — around a
/// body that is otherwise ordinary Anthropic Messages. Fusing them would make
/// "OpenAI format over Bedrock" inexpressible.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    /// Plain HTTPS with a bearer credential. Almost everything.
    #[default]
    Http,
    /// Bedrock InvokeModel: SigV4, model and stream in the URL, and an
    /// AWS event stream on the way back rather than SSE.
    Bedrock,
}

impl Transport {
    /// Whether request and response bytes pass through untouched.
    ///
    /// False for Bedrock, and unavoidably so: SigV4 signs a hash of the body,
    /// so the body must be final before signing, and the response arrives as
    /// binary event-stream frames that an Anthropic client cannot read. The
    /// latency budget is therefore stated per transport, not once for the
    /// gateway.
    pub fn relays_verbatim(self) -> bool {
        match self {
            Transport::Http => true,
            Transport::Bedrock => false,
        }
    }
}

impl fmt::Display for Transport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Transport::Http => "http",
            Transport::Bedrock => "bedrock",
        })
    }
}

/// A model entry: either a bare name or glob (`claude-*`), or a mapping that
/// renames the model on its way upstream. The rename is what carries a
/// friendly name onto a Bedrock inference-profile id.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ModelSpec {
    Bare(String),
    Mapped {
        id: String,
        #[serde(default)]
        upstream_id: Option<String>,
        /// Advertise this model to `GET /v1/models` with a `[1m]` suffix.
        ///
        /// Claude Code sizes its local context-window accounting from the
        /// model id alone. Behind a gateway it can't verify 1M support even
        /// for a model that runs with a 1M window by default -- see
        /// "Sonnet 5 context window" in the model-config docs -- so an id it
        /// doesn't otherwise recognize (any `bedrock-*` alias here) is held
        /// to 200K unless the id itself carries `[1m]`. Only set this on a
        /// model that actually has a native 1M context window upstream.
        #[serde(default)]
        context_1m: bool,
        /// What this model declines to serve. See [`crate::capability`] for the
        /// polarity: absent is permissive, and only an explicit `false`
        /// restricts, so a model entry without these behaves as it always did.
        ///
        /// Flattened rather than nested under a `capabilities:` key so the file
        /// reads as one fact per line, the way `context_1m` above already does.
        #[serde(flatten, default)]
        capabilities: Capabilities,
    },
}

impl ModelSpec {
    pub fn pattern(&self) -> &str {
        match self {
            ModelSpec::Bare(s) => s,
            ModelSpec::Mapped { id, .. } => id,
        }
    }

    /// The upstream name template. `None` means "send whatever the client
    /// asked for, unchanged".
    pub fn upstream_template(&self) -> Option<&str> {
        match self {
            ModelSpec::Bare(_) => None,
            ModelSpec::Mapped { upstream_id, .. } => upstream_id.as_deref(),
        }
    }

    /// Whether `GET /v1/models` should advertise this id with a `[1m]` suffix.
    pub fn context_1m(&self) -> bool {
        match self {
            ModelSpec::Bare(_) => false,
            ModelSpec::Mapped { context_1m, .. } => *context_1m,
        }
    }

    /// What this model declines to serve.
    ///
    /// A bare entry — a plain name, and every glob — has nowhere to write a
    /// restriction and therefore declares none. That is a real gap rather than
    /// an oversight: `claude-*` and `o*` stay permissive, so a model reached
    /// only through a glob is never filtered. Giving one a restriction means
    /// naming it explicitly.
    pub fn capabilities(&self) -> Capabilities {
        match self {
            ModelSpec::Bare(_) => Capabilities::default(),
            ModelSpec::Mapped { capabilities, .. } => capabilities.clone(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Provider {
    pub id: String,
    /// The message format this provider's endpoint speaks.
    pub wire: Wire,
    /// How to reach it. Defaults to plain HTTPS with a bearer credential.
    #[serde(default)]
    pub transport: Transport,
    /// Optional for the `bedrock` transport, where it is derived from `region`.
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub region: Option<String>,

    // Bearer-style credential, for anthropic and openai upstreams.
    #[serde(default)]
    pub api_key_env: Option<String>,

    // SigV4 credential, for bedrock.
    #[serde(default)]
    pub access_key_env: Option<String>,
    #[serde(default)]
    pub secret_key_env: Option<String>,
    #[serde(default)]
    pub session_token_env: Option<String>,

    /// A Bedrock API key, which is a bearer token rather than a SigV4
    /// credential. Simpler and preferred when available: no signing, no
    /// canonical request, nothing to get subtly wrong.
    #[serde(default)]
    pub bearer_token_env: Option<String>,

    /// Forward the caller's own credential instead of substituting ours, when
    /// the caller supplied one.
    ///
    /// This is what lets a developer keep their claude.ai subscription: Claude
    /// Code sends its OAuth token in `Authorization` and our gateway key in a
    /// header of its own, so the subscription pays rather than the org's API
    /// account. Off by default, because turning it on silently moves who is
    /// billed.
    #[serde(default)]
    pub allow_client_credential: bool,

    /// Removed from the client's inbound path before it is joined to
    /// `base_url`, when present.
    ///
    /// The gateway's own routes are fixed to the shape the wire's usual client
    /// speaks -- Codex always arrives on `/v1/responses`, because that is what
    /// `wire_api = "responses"` sends regardless of which upstream answers it.
    /// Most providers share that `/v1` convention, so the client's literal
    /// path is also the upstream's. A provider that does not -- the ChatGPT
    /// backend serves `/backend-api/codex/responses`, with no `/v1` -- needs
    /// that segment stripped, or it is joined onto `base_url` as a path
    /// component the upstream has never heard of and 404s.
    #[serde(default)]
    pub strip_path_prefix: Option<String>,

    /// Start without this provider's credential rather than refusing to boot.
    ///
    /// For a provider not everyone running this gateway has an account for --
    /// a personal subscription, typically. It stays *routable*: requests for
    /// its models reach it and fail with a 403 naming the unset variable,
    /// rather than falling through to the wire's default provider and being
    /// billed somewhere unexpected. Opt-in, because the same silence would
    /// otherwise hide a typo in a variable name.
    #[serde(default)]
    pub optional: bool,

    /// Whether this provider is metered credit or a flat subscription. Decides
    /// whether a recorded cost is money owed or plan consumption.
    #[serde(default)]
    pub billing: Billing,

    /// Which price list this provider bills against, overriding the wire's
    /// default. A third-party host serving an Anthropic-format endpoint is not
    /// billed at Anthropic's rates, so the list belongs to the provider.
    #[serde(default)]
    pub price_list: Option<String>,

    #[serde(default)]
    pub models: Vec<ModelSpec>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    pub providers: Vec<Provider>,
    /// Absent on a gateway that does no classification, which is every
    /// deployment until one opts in. The gateway itself never reads this — the
    /// classifier runs as a separate worker — but it lives here so the model
    /// is named once, beside the providers whose credentials reach it.
    #[serde(default)]
    pub classifier: Option<Classifier>,
    /// Absent on a gateway that routes nothing, which is every deployment
    /// until one opts in: with no `routing:` section there is no id that means
    /// "choose for me", and every request is served the model it names.
    ///
    /// Validated in [`Config::check_models`] rather than at first use, because
    /// a tier naming a model nobody serves should stop the process rather than
    /// 404 a developer whose session is already running.
    #[serde(default)]
    pub routing: Option<crate::routing::Routing>,
}

/// Which model answers classification calls.
///
/// A gateway model id, not a provider and an upstream id: resolving it through
/// the same registry the request path uses means the credential, region,
/// transport and price list are the configured ones rather than a second copy
/// that can drift. Pointing it at a model this gateway does not serve is a
/// config error at load rather than a failure on the first call.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Classifier {
    pub model: String,
    /// How long the request path waits for a label before giving up and
    /// holding what the lineage was already running on (§8).
    ///
    /// Read only by the gateway; the offline worker has its own, far looser
    /// bound, because a queue row that takes three seconds costs nobody a
    /// pause. Here the call sits in front of a developer's first token, so the
    /// deadline is the promise and the classification is the best effort.
    #[serde(default = "default_classifier_timeout_ms")]
    pub timeout_ms: u64,
}

/// The top of §4's 700–1200ms budget for a Haiku classification, which is the
/// figure the design reasons about and the launch post quotes against.
///
/// Deliberately the budget's ceiling rather than a margin over the measured
/// p90 of 981ms. The two say different things: a deadline set from the
/// observed distribution drifts with it and quietly absorbs a regression,
/// while a deadline set at the budget is a statement that a classification
/// slower than the design assumed is not worth a developer's wait. When this
/// starts firing, the number to change is the model or the prompt, and the
/// fall-through rate is what says so.
fn default_classifier_timeout_ms() -> u64 {
    1_200
}

/// A resolved credential. `Debug` prints placeholders, never material.
#[derive(Clone, PartialEq, Eq)]
pub enum Credential {
    None,
    ApiKey(String),
    /// A Bedrock API key. Sent as `Authorization: Bearer`, no signing.
    BedrockBearer(String),
    Aws {
        access_key: String,
        secret_key: String,
        session_token: Option<String>,
        region: String,
    },
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Credential::None => f.write_str("None"),
            Credential::ApiKey(_) => f.write_str("ApiKey([REDACTED])"),
            Credential::BedrockBearer(_) => f.write_str("BedrockBearer([REDACTED])"),
            Credential::Aws {
                region,
                session_token,
                ..
            } => f
                .debug_struct("Aws")
                .field("access_key", &"[REDACTED]")
                .field("secret_key", &"[REDACTED]")
                .field(
                    "session_token",
                    &session_token.as_ref().map(|_| "[REDACTED]"),
                )
                .field("region", region)
                .finish(),
        }
    }
}

/// A provider with its credential resolved.
#[derive(Debug, Clone)]
pub struct ResolvedProvider {
    pub id: String,
    pub wire: Wire,
    pub transport: Transport,
    /// Trailing slash removed, so joining a path is unambiguous.
    pub base_url: String,
    pub credential: Credential,
    pub allow_client_credential: bool,
    /// See `Provider::strip_path_prefix`.
    pub strip_path_prefix: Option<String>,
    /// Resolved: the provider's own list if it named one, else the wire's.
    pub price_list: String,
    pub billing: Billing,
    /// Set when `optional` let the gateway boot without a credential this
    /// provider asked for: the variable that was unset. `None` on a provider
    /// that has its credential, and on one that never wanted one.
    pub missing_credential_env: Option<String>,
    pub models: Vec<ModelSpec>,
}

/// Bedrock's runtime endpoint is a function of the region.
fn bedrock_base_url(region: &str) -> String {
    format!("https://bedrock-runtime.{region}.amazonaws.com")
}

impl Config {
    pub fn from_yaml(text: &str, origin: &str) -> Result<Self, ConfigError> {
        serde_yaml::from_str(text).map_err(|source| ConfigError::Parse {
            path: origin.to_string(),
            source,
        })
    }

    pub fn load(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let path = path.as_ref();
        let display = path.display().to_string();
        let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: display.clone(),
            source,
        })?;
        Self::from_yaml(&text, &display)
    }

    /// Validate, then resolve every `*_env` through `env_lookup`.
    ///
    /// The lookup is injected rather than read from `std::env` directly so the
    /// whole path is testable without touching process environment.
    pub fn resolve(
        self,
        env_lookup: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Vec<ResolvedProvider>, ConfigError> {
        if self.providers.is_empty() {
            return Err(ConfigError::NoProviders);
        }

        let mut seen_ids = HashSet::new();
        let mut resolved = Vec::with_capacity(self.providers.len());

        for provider in self.providers {
            if !seen_ids.insert(provider.id.clone()) {
                return Err(ConfigError::DuplicateProvider(provider.id));
            }

            let base_url = resolve_base_url(&provider)?;
            let credential = resolve_credential(&provider, env_lookup)?;
            // Distinguished from a provider that never asked for a credential:
            // that one needs no auth and must keep working.
            let missing_credential_env = match (&credential, &provider.api_key_env) {
                (Credential::None, Some(var)) if provider.optional => Some(var.clone()),
                _ => None,
            };

            resolved.push(ResolvedProvider {
                id: provider.id,
                wire: provider.wire,
                transport: provider.transport,
                base_url,
                credential,
                allow_client_credential: provider.allow_client_credential,
                strip_path_prefix: provider.strip_path_prefix,
                price_list: provider
                    .price_list
                    .unwrap_or_else(|| provider.wire.price_list().to_string()),
                billing: provider.billing,
                missing_credential_env,
                models: provider.models,
            });
        }

        Ok(resolved)
    }

    /// Every model id this config names, checked against the registry that
    /// would have to serve it.
    ///
    /// Called once at startup, after [`Config::resolve`] has produced the
    /// providers and [`Registry::build`] has turned them into a registry —
    /// which is the earliest a model id can be checked at all, and the reason
    /// this is a second pass rather than part of `resolve`.
    ///
    /// It covers `classifier:` as well as `routing:`. The classifier was
    /// checked ad hoc at the top of the worker's own `main`, which meant the
    /// gateway never checked it and a second consumer would have had to
    /// remember to. One function, both sections, called from both binaries:
    /// the failure this prevents is a model that resolves nowhere being
    /// discovered by the first request that needs it.
    pub fn check_models(&self, registry: &Registry) -> Result<(), ConfigError> {
        if let Some(classifier) = &self.classifier {
            registry
                .resolve(&classifier.model, Wire::AnthropicMessages)
                .map_err(|source| ConfigError::ClassifierUnresolvable {
                    model: classifier.model.clone(),
                    source: Box::new(source),
                })?;
        }
        if let Some(routing) = &self.routing {
            routing.check().map_err(Box::new)?;
            routing.check_servable(registry).map_err(Box::new)?;
        }
        Ok(())
    }
}

fn resolve_base_url(provider: &Provider) -> Result<String, ConfigError> {
    let raw = match (&provider.base_url, provider.transport, &provider.region) {
        (Some(url), _, _) => url.clone(),
        (None, Transport::Bedrock, Some(region)) => bedrock_base_url(region),
        (None, Transport::Bedrock, None) => {
            return Err(ConfigError::MissingRegion(provider.id.clone()))
        }
        (None, _, _) => return Err(ConfigError::MissingBaseUrl(provider.id.clone())),
    };

    let trimmed = raw.trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err(ConfigError::MissingBaseUrl(provider.id.clone()));
    }
    Ok(trimmed)
}

fn resolve_credential(
    provider: &Provider,
    env_lookup: &dyn Fn(&str) -> Option<String>,
) -> Result<Credential, ConfigError> {
    let get = |var: &str| -> Result<String, ConfigError> {
        env_lookup(var).ok_or_else(|| ConfigError::MissingEnv {
            provider: provider.id.clone(),
            var: var.to_string(),
        })
    };

    let has_aws = provider.access_key_env.is_some() || provider.secret_key_env.is_some();

    match provider.transport {
        Transport::Bedrock => {
            if provider.api_key_env.is_some() {
                return Err(ConfigError::WrongCredentialKind {
                    provider: provider.id.clone(),
                    transport: provider.transport,
                    found: "api_key_env",
                    expected: "bearer_token_env, or access_key_env and secret_key_env",
                });
            }

            // A Bedrock API key wins when present: it needs no signing, so
            // there is nothing to get wrong.
            if let Some(var) = &provider.bearer_token_env {
                return Ok(Credential::BedrockBearer(get(var)?));
            }

            let region = provider
                .region
                .clone()
                .ok_or_else(|| ConfigError::MissingRegion(provider.id.clone()))?;
            let (Some(access_var), Some(secret_var)) =
                (&provider.access_key_env, &provider.secret_key_env)
            else {
                return Err(ConfigError::WrongCredentialKind {
                    provider: provider.id.clone(),
                    transport: provider.transport,
                    found: "an incomplete AWS credential",
                    expected: "bearer_token_env, or access_key_env and secret_key_env",
                });
            };
            let session_token = match &provider.session_token_env {
                Some(var) => Some(get(var)?),
                None => None,
            };
            Ok(Credential::Aws {
                access_key: get(access_var)?,
                secret_key: get(secret_var)?,
                session_token,
                region,
            })
        }
        Transport::Http => {
            if provider.bearer_token_env.is_some() {
                return Err(ConfigError::WrongCredentialKind {
                    provider: provider.id.clone(),
                    transport: provider.transport,
                    found: "bearer_token_env",
                    expected: "api_key_env",
                });
            }
            if has_aws {
                return Err(ConfigError::WrongCredentialKind {
                    provider: provider.id.clone(),
                    transport: provider.transport,
                    found: "AWS credentials",
                    expected: "api_key_env",
                });
            }
            // A named var that is unset or blank is not automatically an
            // error. A provider that accepts client credentials has somewhere
            // to fall back to, so an absent key is how the org account gets
            // switched off — by emptying a secret, not by editing this file —
            // and the gateway then refuses callers who bring nothing of their
            // own. A provider without that fallback has nothing to degrade to,
            // so a missing key stays the loud boot failure it has always been.
            match &provider.api_key_env {
                Some(var) => match env_lookup(var).filter(|key| !key.trim().is_empty()) {
                    Some(key) => Ok(Credential::ApiKey(key)),
                    None if provider.allow_client_credential || provider.optional => {
                        Ok(Credential::None)
                    }
                    None => Err(ConfigError::MissingEnv {
                        provider: provider.id.clone(),
                        var: var.to_string(),
                    }),
                },
                None => Ok(Credential::None),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::translate::Effort;

    #[test]
    fn a_config_with_no_classifier_still_loads() {
        // Every deployment before this feature has no such section, and the
        // gateway does not need one to serve traffic.
        let config = Config::from_yaml(SAMPLE, "test").unwrap();
        assert_eq!(config.classifier, None);
    }

    #[test]
    fn the_classifier_names_a_gateway_model_id() {
        let text = format!("classifier:\n  model: bedrock-claude-haiku-4-5\n{SAMPLE}");
        let config = Config::from_yaml(&text, "test").unwrap();
        assert_eq!(
            config.classifier,
            Some(Classifier {
                model: "bedrock-claude-haiku-4-5".into(),
                timeout_ms: 1_200,
            })
        );
    }

    /// The deadline is seeded rather than required, for the same reason the
    /// horizon is: a config written before this field existed still has to
    /// boot, and a gateway that refused one would turn a new field into a
    /// deployment incident. A wrong seed is visible in the fall-through rate;
    /// an absent one would be a startup failure nobody could act on.
    #[test]
    fn the_classifier_deadline_has_a_seed_and_can_be_stated() {
        let seeded = Config::from_yaml(
            &format!("classifier:\n  model: bedrock-claude-haiku-4-5\n{SAMPLE}"),
            "test",
        )
        .unwrap();
        assert_eq!(seeded.classifier.unwrap().timeout_ms, 1_200);

        let stated = Config::from_yaml(
            &format!("classifier:\n  model: bedrock-claude-haiku-4-5\n  timeout_ms: 400\n{SAMPLE}"),
            "test",
        )
        .unwrap();
        assert_eq!(stated.classifier.unwrap().timeout_ms, 400);
    }

    /// Parses `deploy/k8s/gateway.yaml`'s `router-config` ConfigMap into the
    /// same [`Config`] the gateway loads at boot, so the two files can be
    /// compared structurally instead of by grepping for substrings.
    ///
    /// The manifest is a multi-document stream -- the ConfigMap, the
    /// Deployment, the Service -- so this walks every document rather than
    /// assuming the ConfigMap is first.
    fn cluster_config() -> Config {
        let manifest = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../deploy/k8s/gateway.yaml"
        ))
        .unwrap();
        for doc in serde_yaml::Deserializer::from_str(&manifest) {
            let value = serde_yaml::Value::deserialize(doc).unwrap();
            if value.get("kind").and_then(|k| k.as_str()) != Some("ConfigMap") {
                continue;
            }
            if value["metadata"]["name"].as_str() != Some("router-config") {
                continue;
            }
            let text = value["data"]["router.config.yaml"]
                .as_str()
                .expect("the router-config ConfigMap has a router.config.yaml key")
                .to_string();
            return Config::from_yaml(&text, "deploy/k8s/gateway.yaml").unwrap();
        }
        panic!("deploy/k8s/gateway.yaml has no ConfigMap named router-config");
    }

    /// The ConfigMap in `deploy/k8s/gateway.yaml` is a hand-maintained copy of
    /// `router.config.yaml`, so the two drift unless both are edited. This
    /// caught exactly that once: the `classifier:` section was added to the
    /// repo file and the cluster's copy did not have it, which would have
    /// started a worker that fails on its first line with "no `classifier:`
    /// section".
    ///
    /// Compared structurally (`Classifier` derives `PartialEq`) rather than by
    /// a substring `contains` check on the model name. A substring check only
    /// catches drift in the one string it names -- it would pass unchanged if
    /// `timeout_ms` diverged, the same way the old version of
    /// `the_cluster_configmap_carries_the_same_routing_section` kept passing
    /// while `rules:` and the EV tuning fields drifted underneath it.
    /// The strongest form of the same check: the ConfigMap's copy and the repo
    /// file are the *same text*, not merely the same in the sections someone
    /// remembered to compare.
    ///
    /// The section-by-section tests below predate this and are kept, because
    /// when they fail they say which section moved. This one says only "they
    /// differ", and catches everything they do not -- the `providers:` list
    /// among them, which is where a model's declared capabilities live. A wrong
    /// one there is not cosmetic: `supports_native_structured_output` has no
    /// remedy, so a stale copy would route a structured-output request up a tier
    /// on the cluster while every test here passed.
    #[test]
    fn the_cluster_configmap_is_the_repo_file_verbatim() {
        let manifest = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../deploy/k8s/gateway.yaml"
        ))
        .unwrap();
        let embedded = serde_yaml::Deserializer::from_str(&manifest)
            .filter_map(|doc| serde_yaml::Value::deserialize(doc).ok())
            .find(|value| value["metadata"]["name"].as_str() == Some("router-config"))
            .and_then(|value| {
                value["data"]["router.config.yaml"]
                    .as_str()
                    .map(str::to_string)
            })
            .expect("a router-config ConfigMap carrying router.config.yaml");

        assert_eq!(
            embedded.trim_end(),
            std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../router.config.yaml"
            ))
            .unwrap()
            .trim_end(),
            "deploy/k8s/gateway.yaml's embedded copy has drifted from router.config.yaml -- \
             re-embed the repo file, indented four spaces, under `router.config.yaml: |`"
        );
    }

    #[test]
    fn the_cluster_configmap_names_the_same_classifier_model() {
        let cluster = cluster_config().classifier;
        let repo = shipped().classifier;
        assert_eq!(
            cluster, repo,
            "deploy/k8s/gateway.yaml's `classifier:` section does not match \
             router.config.yaml -- hand-copy the repo file's classifier section into the \
             ConfigMap"
        );
    }

    /// The shipped config, checked the way the gateway checks it at boot.
    ///
    /// This is the whole of R2's startup contract in one assertion: the
    /// `routing:` section parses, its shape holds, and every tier names a model
    /// this gateway can actually serve on both wires. A tier model that
    /// resolves nowhere would otherwise be found by the first developer who
    /// sends `tuneloop-auto`.
    #[test]
    fn the_shipped_config_routes_to_models_the_registry_can_serve() {
        let config = shipped();
        let routing = config.routing.clone().expect("a routing section");
        let registry = registry_for(&config);

        config
            .check_models(&registry)
            .expect("the shipped config must pass the check the gateway runs at boot");

        assert!(
            routing.routes(&routing.model_id),
            "the configured id must route"
        );
        // Nothing to match on and nothing to hold against, which is the one
        // shape that still lands on `default_tier` now that the rules are live.
        let route = routing.resolve(
            crate::routing::Basis::Decides {
                classification: crate::routing::Classification::NotAttempted,
                incumbent: crate::routing::Incumbent::None,
            },
            &crate::routing::unpriced,
            &crate::capability::Demands::default(),
        );
        assert_eq!(route.tier, routing.default_tier);
        registry
            .resolve(&route.model, Wire::AnthropicMessages)
            .unwrap_or_else(|e| panic!("{} does not resolve: {e}", route.model));
    }

    /// The two OpenAI providers stay apart: one bills us, one bills the caller.
    ///
    /// Three separate edits could quietly merge them again, and each one costs
    /// money or breaks a path rather than failing to boot:
    ///
    /// - `allow_client_credential` on the platform provider would *override*
    ///   the org key rather than back it up (`credential_plan` prefers the
    ///   caller's whenever one arrived), and every Codex caller now sends a
    ///   ChatGPT token the platform API rejects for scope.
    /// - `strip_path_prefix` on the platform provider would build
    ///   `api.openai.com/responses`, which does not exist. The `/v1` convention
    ///   is exactly what distinguishes it from the ChatGPT backend.
    /// - dropping an `upstream_id` would ask OpenAI for a model named
    ///   `openai-platform-gpt-…`, a name only this gateway has ever used.
    #[test]
    fn the_shipped_config_keeps_the_two_openai_paths_apart() {
        let registry = registry_for(&shipped());

        let platform = registry
            .resolve("openai-platform-gpt-6-astra", Wire::OpenaiResponses)
            .expect("the platform id must resolve");
        assert_eq!(platform.base_url, "https://api.openai.com");
        assert!(
            !platform.allow_client_credential,
            "the platform provider must never see the caller's credential: \
             forwarding wins over the org key rather than standing in for it"
        );
        assert_eq!(
            platform.strip_path_prefix, None,
            "the platform API serves `/v1/responses`; stripping would 404 it"
        );
        assert_eq!(
            platform.upstream_model, "gpt-6-astra",
            "the `openai-platform-` prefix is ours alone and must not reach OpenAI"
        );

        let subscription = registry
            .resolve("gpt-6-astra", Wire::OpenaiResponses)
            .expect("the bare id must resolve");
        assert_eq!(
            subscription.base_url,
            "https://chatgpt.com/backend-api/codex"
        );
        assert!(subscription.allow_client_credential);
        assert_eq!(
            subscription.strip_path_prefix.as_deref(),
            Some("/v1"),
            "Codex sends `/v1/responses`; the ChatGPT backend serves `/responses`"
        );
        assert_eq!(subscription.upstream_model, "gpt-6-astra");
    }

    /// The routed id is advertised, and is not a model. Both halves matter: a
    /// client has to be able to see it, and nothing may be able to resolve it
    /// -- a synthetic registry entry would make pricing, `Resolved` and the
    /// capture columns all treat a non-model as real.
    #[test]
    fn the_shipped_config_advertises_the_routed_id_without_serving_it() {
        let config = shipped();
        let routing = config.routing.clone().expect("a routing section");
        let registry = registry_for(&config);

        assert!(
            registry.advertised_models().contains(&routing.model_id),
            "a client reads this list to learn what it may ask for"
        );
        assert!(
            registry
                .resolve(&routing.model_id, Wire::AnthropicMessages)
                .is_err(),
            "it is a routing instruction, not a model: `proxy` intercepts it \
             before the registry is ever asked"
        );
    }

    /// The same drift this file already guards for `classifier:`, for the
    /// section a developer's session actually routes on. A cluster copy without
    /// `routing:` serves `tuneloop-auto` as an unknown model -- a 404 per
    /// request, to a client that was working a minute earlier.
    ///
    /// **This used to check `model_id`, `default_tier` and the tier model
    /// names by `contains`, and nothing else.** `routing:` derives
    /// `PartialEq` specifically so a config test could compare the whole
    /// section (see its doc comment) -- the substring version never did, and
    /// the gap was real: `rules:` (the `security_monitor`/`conversation_title`
    /// harness rule) and the EV tuning fields (`output_tokens_per_call`,
    /// `switch_threshold_usd`) drifted out of the cluster's copy for three
    /// milestones, and this test kept passing every time because none of the
    /// changes touched a string it looked for.
    #[test]
    fn the_cluster_configmap_carries_the_same_routing_section() {
        let cluster = cluster_config().routing.expect("a routing section");
        let repo = shipped().routing.expect("a routing section");
        assert_eq!(
            cluster, repo,
            "deploy/k8s/gateway.yaml's `routing:` section does not match router.config.yaml \
             -- hand-copy the repo file's routing section into the ConfigMap"
        );
    }

    /// The two `claude-haiku-4-5` entries must declare the same restrictions.
    ///
    /// They are one model behind two hosts, and every flag it carries is a fact
    /// about the model rather than about the route to it: Haiku 4.5 predates
    /// `effort`, adaptive thinking and mid-conversation `role: system` alike,
    /// and reaching it over Bedrock changes none of that. The newer models take
    /// all three on either host, which is why this holds the twins to each other
    /// rather than sweeping the transport.
    ///
    /// **An omission does worse than fail to protect: it attracts the
    /// request.** Absent is permissive, so a twin that omits what the direct
    /// entry declares reports no unmet demand, and
    /// [`crate::routing::Routing::pick`] sweeps the whole tier for an option
    /// that serves *as sent* before it will spend a remedy on anyone. The
    /// honest entry loses that first pass to the silent one and the field goes
    /// upstream verbatim — observed on 2026-09-17, when a session-title call
    /// carrying `output_config.effort` was diverted off `claude-haiku-4-5` onto
    /// Bedrock and came back `Extra inputs are not permitted`.
    ///
    /// Equality rather than a list of flags, so a restriction added to one side
    /// later has to be answered on the other.
    #[test]
    fn the_two_haiku_entries_declare_the_same_restrictions() {
        let config = shipped();
        let declared = |model: &str| {
            config
                .providers
                .iter()
                .flat_map(|provider| provider.models.iter())
                .find(|spec| spec.pattern() == model)
                .unwrap_or_else(|| panic!("{model} is not in the shipped config"))
                .capabilities()
        };

        let direct = declared("claude-haiku-4-5");
        assert_ne!(
            direct,
            Capabilities::default(),
            "the direct entry is the reference this holds the twin to -- an all-absent one \
             makes the assertion below vacuous rather than passing, because absent is \
             permissive and two silent entries agree about nothing"
        );
        assert_eq!(
            direct,
            declared("bedrock-claude-haiku-4-5"),
            "the two `claude-haiku-4-5` entries disagree about what the model will do. They \
             are one model behind two hosts, and `pick` prefers whichever of them claims to \
             serve the request as sent -- so the laxer entry takes the traffic and the \
             upstream 400s it"
        );
    }

    fn shipped() -> Config {
        Config::load(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../router.config.yaml"
        ))
        .expect("the shipped config must parse")
    }

    /// The shipped config's registry, with every credential satisfied. The
    /// point here is the model ids, not the secrets.
    fn registry_for(config: &Config) -> crate::registry::Registry {
        let providers = config
            .clone()
            .resolve(&|name| Some(format!("test-{name}")))
            .expect("the shipped config must resolve");
        crate::registry::Registry::build(providers)
            .expect("builds")
            .advertising(config.routing.as_ref().map(|r| r.model_id.clone()))
    }

    #[test]
    fn the_shipped_config_names_a_model_the_registry_can_resolve() {
        // The failure this prevents is a classifier that starts, polls, claims
        // a row and only then discovers it cannot reach a model.
        let text = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../router.config.yaml"
        ))
        .unwrap();
        let config = Config::from_yaml(&text, "router.config.yaml").unwrap();
        let classifier = config.classifier.clone().expect("a classifier section");
        let providers = config
            .resolve(&|name| Some(format!("test-{name}")))
            .unwrap();
        let registry = crate::registry::Registry::build(providers).unwrap();
        let resolved = registry
            .resolve(&classifier.model, Wire::AnthropicMessages)
            .unwrap_or_else(|e| panic!("{} does not resolve: {e}", classifier.model));
        assert_eq!(resolved.transport, Transport::Bedrock);
    }

    const SAMPLE: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com/
    api_key_env: ANTHROPIC_API_KEY
    default: true
    models: ["claude-*"]

  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai/api/anthropic
    api_key_env: ZAI_API_KEY
    models:
      - id: glm-5.2
        upstream_id: glm-5.2-turbo
"#;

    const BEDROCK: &str = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    access_key_env: AWS_ACCESS_KEY_ID
    secret_key_env: AWS_SECRET_ACCESS_KEY
    models:
      - id: "claude-opus-*"
        upstream_id: "us.anthropic.claude-opus-4-5-v1:0"
"#;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, v)| v.to_string())
        }
    }

    fn aws_env() -> Vec<(&'static str, &'static str)> {
        vec![
            ("AWS_ACCESS_KEY_ID", "AKIA-test"),
            ("AWS_SECRET_ACCESS_KEY", "secret-test"),
            ("AWS_SESSION_TOKEN", "token-test"),
        ]
    }

    #[test]
    fn parses_both_model_spec_shapes() {
        let cfg = Config::from_yaml(SAMPLE, "test").expect("parses");
        assert_eq!(cfg.providers.len(), 2);
        assert_eq!(cfg.providers[0].models[0].pattern(), "claude-*");
        assert_eq!(cfg.providers[0].models[0].upstream_template(), None);
        assert_eq!(
            cfg.providers[1].models[0].upstream_template(),
            Some("glm-5.2-turbo")
        );
    }

    #[test]
    fn capability_flags_survive_the_untagged_flatten() {
        // `ModelSpec` is an untagged enum and `Capabilities` is flattened into
        // its mapped arm. Both of those use serde's buffering deserializer, and
        // the combination is quietly fragile -- a mapped entry that fails to
        // deserialize does not error, it falls through to `Bare` and the flags
        // vanish. So this asserts the fields arrive rather than trusting it.
        let yaml = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
    models:
      - id: claude-haiku-4-5
        supports_adaptive_thinking: false
        supports_effort: false
        supports_native_structured_output: true
        supports_mid_conversation_system: false
        reasoning_effort_levels: [none, low, medium, high]
      - id: bedrock-claude-opus-5
        upstream_id: us.anthropic.claude-opus-5
        context_1m: true
      - claude-opus-5
"#;
        let cfg = Config::from_yaml(yaml, "test").expect("parses");
        let models = &cfg.providers[0].models;

        let haiku = models[0].capabilities();
        assert_eq!(models[0].pattern(), "claude-haiku-4-5");
        assert_eq!(haiku.supports_adaptive_thinking, Some(false));
        assert_eq!(haiku.supports_effort, Some(false));
        assert_eq!(haiku.supports_native_structured_output, Some(true));
        assert_eq!(haiku.supports_mid_conversation_system, Some(false));
        assert_eq!(
            haiku.reasoning_effort_levels,
            Some(vec![
                Effort::None,
                Effort::Low,
                Effort::Medium,
                Effort::High
            ])
        );

        // A mapped entry that declares no capabilities still parses, still
        // carries its other fields, and restricts nothing.
        assert!(models[1].context_1m());
        assert_eq!(
            models[1].upstream_template(),
            Some("us.anthropic.claude-opus-5")
        );
        assert_eq!(models[1].capabilities(), Capabilities::default());

        // And a bare entry has nowhere to put one.
        assert_eq!(models[2].capabilities(), Capabilities::default());
    }

    #[test]
    fn strips_trailing_slash_and_resolves_keys() {
        let providers = Config::from_yaml(SAMPLE, "test")
            .unwrap()
            .resolve(&env(&[
                ("ANTHROPIC_API_KEY", "sk-a"),
                ("ZAI_API_KEY", "sk-z"),
            ]))
            .expect("resolves");
        assert_eq!(providers[0].base_url, "https://api.anthropic.com");
        assert_eq!(providers[0].credential, Credential::ApiKey("sk-a".into()));
    }

    #[test]
    fn missing_env_var_names_the_provider_and_the_variable() {
        let err = Config::from_yaml(SAMPLE, "test")
            .unwrap()
            .resolve(&env(&[("ANTHROPIC_API_KEY", "sk-a")]))
            .expect_err("ZAI_API_KEY is unset");
        assert!(matches!(
            err,
            ConfigError::MissingEnv { ref provider, ref var }
                if provider == "zai" && var == "ZAI_API_KEY"
        ));
    }

    /// Two providers may now serve the same wire without ceremony. This
    /// previously had to name one of them the default for that wire; with
    /// routing done by model name there is nothing for a default to decide.
    #[test]
    fn two_providers_can_serve_the_same_wire() {
        let yaml = r#"
providers:
  - {id: a, wire: anthropic_messages, base_url: https://a.test}
  - {id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     access_key_env: AWS_ACCESS_KEY_ID, secret_key_env: AWS_SECRET_ACCESS_KEY}
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&aws_env()))
            .expect("both serving one wire is fine");
        assert_eq!(providers.len(), 2);
    }

    #[test]
    fn bedrock_derives_its_endpoint_from_the_region() {
        let providers = Config::from_yaml(BEDROCK, "test")
            .unwrap()
            .resolve(&env(&aws_env()))
            .expect("resolves");
        assert_eq!(
            providers[0].base_url,
            "https://bedrock-runtime.us-east-1.amazonaws.com"
        );
        assert_eq!(providers[0].wire, Wire::AnthropicMessages);
        assert!(!providers[0].transport.relays_verbatim());
    }

    #[test]
    fn bedrock_without_a_region_says_so() {
        let yaml = r#"
providers:
  - {id: b, wire: anthropic_messages, transport: bedrock, access_key_env: AWS_ACCESS_KEY_ID,
     secret_key_env: AWS_SECRET_ACCESS_KEY}
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&aws_env()))
            .expect_err("no region");
        assert!(matches!(err, ConfigError::MissingRegion(ref id) if id == "b"));
    }

    #[test]
    fn a_bearer_key_on_a_bedrock_upstream_is_a_configuration_error() {
        let yaml = r#"
providers:
  - {id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1, api_key_env: ANTHROPIC_API_KEY}
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[("ANTHROPIC_API_KEY", "sk-a")]))
            .expect_err("wrong credential kind");
        assert!(matches!(err, ConfigError::WrongCredentialKind { .. }));
    }

    #[test]
    fn aws_keys_on_an_anthropic_upstream_are_a_configuration_error() {
        let yaml = r#"
providers:
  - {id: a, wire: anthropic_messages, base_url: https://a.test,
     access_key_env: AWS_ACCESS_KEY_ID, secret_key_env: AWS_SECRET_ACCESS_KEY}
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&aws_env()))
            .expect_err("wrong credential kind");
        assert!(matches!(err, ConfigError::WrongCredentialKind { .. }));
    }

    #[test]
    fn session_token_is_optional_and_carried_when_present() {
        let yaml = r#"
providers:
  - {id: b, wire: anthropic_messages, transport: bedrock, region: eu-west-1,
     access_key_env: AWS_ACCESS_KEY_ID, secret_key_env: AWS_SECRET_ACCESS_KEY,
     session_token_env: AWS_SESSION_TOKEN}
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&aws_env()))
            .expect("resolves");
        match &providers[0].credential {
            Credential::Aws {
                session_token,
                region,
                ..
            } => {
                assert_eq!(session_token.as_deref(), Some("token-test"));
                assert_eq!(region, "eu-west-1");
            }
            other => panic!("expected AWS credential, got {other:?}"),
        }
    }

    #[test]
    fn only_the_bedrock_transport_rewrites_bytes() {
        assert!(Transport::Http.relays_verbatim());
        assert!(!Transport::Bedrock.relays_verbatim());
    }

    #[test]
    fn a_transport_does_not_imply_a_wire_format() {
        // The point of the split: Bedrock is an envelope around a body that is
        // otherwise ordinary Anthropic Messages, and saying so is what leaves
        // room for the OpenAI format over the same transport.
        let providers = Config::from_yaml(
            r#"
providers:
  - {id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     bearer_token_env: T}
"#,
            "test",
        )
        .unwrap()
        .resolve(&|_: &str| Some("token".to_string()))
        .unwrap();
        assert_eq!(providers[0].wire, Wire::AnthropicMessages);
        assert_eq!(providers[0].transport, Transport::Bedrock);
    }

    #[test]
    fn transport_defaults_to_plain_http() {
        let providers = Config::from_yaml(
            "providers:\n  - {id: a, wire: openai_responses, base_url: https://a.test, api_key_env: K}",
            "test",
        )
        .unwrap()
        .resolve(&|_: &str| Some("k".to_string()))
        .unwrap();
        assert_eq!(providers[0].transport, Transport::Http);
    }

    #[test]
    fn debug_never_prints_credential_material() {
        let mut providers = Config::from_yaml(SAMPLE, "test")
            .unwrap()
            .resolve(&env(&[
                ("ANTHROPIC_API_KEY", "sk-secret"),
                ("ZAI_API_KEY", "z"),
            ]))
            .unwrap();
        providers.extend(
            Config::from_yaml(BEDROCK, "test")
                .unwrap()
                .resolve(&env(&aws_env()))
                .unwrap(),
        );
        let rendered = format!("{providers:?}");
        for secret in ["sk-secret", "AKIA-test", "secret-test", "token-test"] {
            assert!(!rendered.contains(secret), "leaked {secret}: {rendered}");
        }
        assert!(rendered.contains("REDACTED"));
    }

    #[test]
    fn forwarding_a_client_credential_is_off_unless_asked_for() {
        let providers = Config::from_yaml(SAMPLE, "test")
            .unwrap()
            .resolve(&env(&[("ANTHROPIC_API_KEY", "k"), ("ZAI_API_KEY", "z")]))
            .unwrap();
        assert!(
            providers.iter().all(|p| !p.allow_client_credential),
            "turning this on silently moves who is billed, so it must be explicit"
        );
    }

    #[test]
    fn a_provider_can_opt_into_forwarding_and_needs_no_key_of_its_own() {
        // The subscription case: the caller brings the credential, so the
        // gateway holds none for this provider at all.
        let yaml = r#"
providers:
  - id: anthropic-subscription
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    allow_client_credential: true
    models: ["claude-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[]))
            .expect("no credential of our own is fine when the caller brings one");
        assert!(providers[0].allow_client_credential);
        assert_eq!(providers[0].credential, Credential::None);
    }

    /// A provider nobody on this gateway has a subscription for should not stop
    /// the gateway serving the ones they do. Opt-in, because the same silence
    /// otherwise hides a typo in a variable name.
    #[test]
    fn an_optional_provider_survives_a_missing_key_rather_than_failing_to_boot() {
        let yaml = r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    api_key_env: OPENCODE_GO_API_KEY
    optional: true
    models: ["deepseek-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[]))
            .expect("an optional provider with no key must still boot");
        assert_eq!(providers[0].credential, Credential::None);
    }

    /// Without the opt-in, nothing changes: a key named and not set is still the
    /// loud failure, because a provider you meant to configure going quiet is
    /// worse than a gateway that will not start.
    #[test]
    fn a_provider_that_is_not_optional_still_fails_to_boot_without_its_key() {
        let yaml = r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    api_key_env: OPENCODE_GO_API_KEY
    models: ["deepseek-*"]
"#;
        let error = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[]))
            .expect_err("a required key that is missing must fail at boot");
        assert!(matches!(error, ConfigError::MissingEnv { .. }), "{error:?}");
    }

    /// A third-party host serving an Anthropic-format endpoint is not billed at
    /// Anthropic's rates, so which price list applies is a property of the
    /// provider, not of the wire it happens to speak.
    #[test]
    fn a_provider_can_name_its_own_price_list() {
        let yaml = r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    api_key_env: OPENCODE_GO_API_KEY
    price_list: opencode-go
    models:
      - id: opencode-go-deepseek-v4.1-flash
        upstream_id: deepseek-v4.1-flash
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[("OPENCODE_GO_API_KEY", "k")]))
            .unwrap();
        assert_eq!(providers[0].price_list, "opencode-go");
    }

    /// Unset, the wire's list still answers. That is wrong for a third-party
    /// host and right for every provider configured before this field existed,
    /// so the default has to stay put rather than become an error.
    #[test]
    fn a_provider_without_a_price_list_falls_back_to_its_wire() {
        let providers = Config::from_yaml(SAMPLE, "test")
            .unwrap()
            .resolve(&env(&[("ANTHROPIC_API_KEY", "k"), ("ZAI_API_KEY", "z")]))
            .unwrap();
        assert!(providers.iter().all(|p| p.price_list == "anthropic"));
    }

    /// A provider that names a key var *and* accepts client credentials.
    /// Whether the org key is in play is then a property of the environment,
    /// so the switch is the secret rather than an edit to this file.
    const OPTIONAL_KEY: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
    allow_client_credential: true
    models: ["claude-*"]
"#;

    #[test]
    fn a_key_that_is_present_is_the_fallback_for_callers_who_bring_none() {
        let providers = Config::from_yaml(OPTIONAL_KEY, "test")
            .unwrap()
            .resolve(&env(&[("ANTHROPIC_API_KEY", "sk-org")]))
            .unwrap();
        assert_eq!(
            providers[0].credential,
            Credential::ApiKey("sk-org".to_string())
        );
    }

    #[test]
    fn taking_the_key_away_turns_the_provider_subscription_only() {
        // Not a boot failure: an absent key is how the org account is
        // switched off, and the gateway has the caller's own credential to
        // fall back on.
        let providers = Config::from_yaml(OPTIONAL_KEY, "test")
            .unwrap()
            .resolve(&env(&[]))
            .expect("an absent key is a policy, not a broken config");
        assert_eq!(providers[0].credential, Credential::None);
    }

    #[test]
    fn a_blank_key_counts_as_taking_it_away() {
        // Emptying a secret is the obvious way to do this, and it must not
        // resolve to an empty `x-api-key` that only fails at the upstream.
        for blank in ["", "   "] {
            let providers = Config::from_yaml(OPTIONAL_KEY, "test")
                .unwrap()
                .resolve(&env(&[("ANTHROPIC_API_KEY", blank)]))
                .expect("a blank key is an absent key");
            assert_eq!(
                providers[0].credential,
                Credential::None,
                "blank value {blank:?} became a credential"
            );
        }
    }

    #[test]
    fn a_provider_with_no_subscription_fallback_still_demands_its_key() {
        // The loud failure has to survive for everyone else: with no client
        // credential to fall back on, a missing key would mean unauthenticated
        // requests going upstream.
        let yaml = r#"
providers:
  - id: openai
    wire: openai_responses
    base_url: https://api.openai.com
    api_key_env: OPENAI_API_KEY
    models: ["gpt-*"]
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[]))
            .expect_err("nothing to degrade to, so this must still refuse to boot");
        assert!(matches!(err, ConfigError::MissingEnv { .. }), "{err:?}");
    }

    #[test]
    fn a_bedrock_api_key_is_accepted_and_needs_no_signing_credential() {
        let yaml = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    bearer_token_env: AWS_BEARER_TOKEN_BEDROCK
    models: ["claude-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[("AWS_BEARER_TOKEN_BEDROCK", "bedrock-api-key")]))
            .expect("a bearer token is a complete bedrock credential");
        assert_eq!(
            providers[0].credential,
            Credential::BedrockBearer("bedrock-api-key".into())
        );
        assert_eq!(
            providers[0].base_url, "https://bedrock-runtime.us-east-1.amazonaws.com",
            "the region still picks the endpoint"
        );
    }

    #[test]
    fn a_bearer_token_wins_over_signing_credentials() {
        let yaml = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    bearer_token_env: AWS_BEARER_TOKEN_BEDROCK
    access_key_env: AWS_ACCESS_KEY_ID
    secret_key_env: AWS_SECRET_ACCESS_KEY
"#;
        let mut pairs = aws_env();
        pairs.push(("AWS_BEARER_TOKEN_BEDROCK", "bedrock-api-key"));
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&pairs))
            .unwrap();
        assert!(matches!(
            providers[0].credential,
            Credential::BedrockBearer(_)
        ));
    }

    #[test]
    fn a_bearer_token_on_a_non_bedrock_upstream_is_a_configuration_error() {
        let yaml = r#"
providers:
  - {id: a, wire: anthropic_messages, base_url: https://a.test,
     bearer_token_env: AWS_BEARER_TOKEN_BEDROCK}
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[("AWS_BEARER_TOKEN_BEDROCK", "x")]))
            .expect_err("wrong credential kind");
        assert!(matches!(err, ConfigError::WrongCredentialKind { .. }));
    }

    #[test]
    fn a_bedrock_bearer_token_never_appears_in_debug() {
        let yaml = r#"
providers:
  - {id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     bearer_token_env: AWS_BEARER_TOKEN_BEDROCK}
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&env(&[(
                "AWS_BEARER_TOKEN_BEDROCK",
                "super-secret-bedrock-key",
            )]))
            .unwrap();
        let rendered = format!("{providers:?}");
        assert!(!rendered.contains("super-secret-bedrock-key"), "{rendered}");
    }

    /// The config we actually ship, resolved the way the gateway resolves it.
    ///
    /// The switch is `ANTHROPIC_API_KEY` rather than an edit to the YAML, so
    /// what this pins is that the shipped file is wired to respond to it in
    /// both directions. Nothing else in the suite opens the real config.
    #[test]
    fn the_shipped_config_makes_the_anthropic_key_a_switch() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../router.config.yaml");
        // No OpenCode key here on purpose: that provider is `optional`, so the
        // shipped config must resolve without it. Anyone without a Go
        // subscription still gets a gateway that starts.
        let rest = [
            ("AWS_BEARER_TOKEN_BEDROCK", "bedrock-token"),
            ("OPENAI_API_KEY", "sk-openai"),
        ];
        let anthropic = |pairs: &[(&str, &str)]| {
            Config::load(path)
                .expect("the shipped config must parse")
                .resolve(&env(pairs))
                .expect("the shipped config must resolve")
                .into_iter()
                .find(|p| p.id == "anthropic")
                .expect("the anthropic provider")
        };

        let with_key = anthropic(&[rest[0], rest[1], ("ANTHROPIC_API_KEY", "sk-org")]);
        assert_eq!(
            with_key.credential,
            Credential::ApiKey("sk-org".to_string()),
            "a key that is set must still be the fallback"
        );

        // Absent, not empty-string: resolving has to succeed rather than fail
        // to boot, which is what makes clearing the secret a usable switch.
        let without_key = anthropic(&rest);
        assert_eq!(
            without_key.credential,
            Credential::None,
            "clearing the key must leave nothing that could bill the org account"
        );
        assert!(
            without_key.allow_client_credential,
            "without this the gateway has no way to accept a subscription caller"
        );
    }
}
