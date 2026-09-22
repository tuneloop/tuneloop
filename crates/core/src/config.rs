//! Provider configuration.
//!
//! Three axes that used to be one. [`Wire`] is a message format — the same type
//! describes what a client speaks and what a provider serves, so translation is
//! simply "they differ". [`Transport`] is how we reach a provider. They were one
//! enum while every upstream spoke the protocol its clients did; Bedrock is the
//! case that separates them — Anthropic in, SigV4-signed InvokeModel out.
//!
//! Secrets are never written in this document, in either direction. A provider
//! carries a [`SealedCredential`] — AES-256-GCM material the control plane
//! sealed under the organization's id — and the only thing that can turn one
//! into a string is an [`Opener`], which this module takes as an argument and
//! never constructs.
//!
//! **The document cannot name an environment variable at all**, and that is a
//! security boundary rather than a format preference. It could until R5, by
//! five `*_env` fields the gateway resolved at boot; a configuration is written
//! by whoever can publish, which under the control plane is any tenant, and a
//! field that resolved against the process environment would hand them whatever
//! this pod holds — the platform's own credential, or another organization's.
//! [`Provider`] denies unknown fields, so naming one now fails the parse rather
//! than being dropped in silence.

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use serde::Deserialize;

use crate::capability::Capabilities;
use crate::catalog::{CatalogEntry, ProviderType};
use crate::registry::Registry;
use crate::sealed::Sealed;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("parsing {path}: {source}")]
    Parse {
        path: String,
        #[source]
        source: serde_yaml::Error,
    },
    /// The same failure as [`ConfigError::Parse`], for a published snapshot.
    ///
    /// Its own variant because the two carry different error types and are read
    /// by different people: a `Parse` is an operator's YAML and names a file, a
    /// `ParseSnapshot` is a document the control plane compiled and names an
    /// organization and a version. Nothing that handles one should silently
    /// handle the other.
    #[error("parsing the published configuration: {source}")]
    ParseSnapshot {
        #[source]
        source: serde_json::Error,
    },
    #[error("no providers configured")]
    NoProviders,
    #[error("duplicate provider id `{0}`")]
    DuplicateProvider(String),
    #[error("provider `{0}` needs a base_url")]
    MissingBaseUrl(String),
    #[error("provider `{0}` needs a wire (or a `type:` that supplies one)")]
    MissingWire(String),
    #[error(
        "provider `{0}` uses the bedrock transport and needs a region (or an explicit base_url)"
    )]
    MissingRegion(String),
    /// The provider asked for a credential and there is none to give it.
    ///
    /// One variant for two eras: `reason` says either that a named environment
    /// variable is unset (the YAML shim, gone in R5) or that a sealed blob
    /// would not open. Both are "this provider cannot be reached", both are
    /// refused at the same place, and a caller that wanted to act on the
    /// difference would be acting on which config format was in use rather
    /// than on anything about the provider.
    #[error("provider `{provider}` has no usable credential: {reason}")]
    CredentialUnavailable { provider: String, reason: String },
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

    // --- catalog (`Config::expand_catalog`) ---------------------------------
    #[error(
        "provider `{provider}` has type `{provider_type}`, which fixes `{field}`; remove it \
         from the document rather than stating it again"
    )]
    CatalogOwnedField {
        provider: String,
        provider_type: &'static str,
        field: &'static str,
    },
    #[error(
        "provider `{provider}` (type `{provider_type}`) names `{model}`, which is not a model \
         this type's catalog serves"
    )]
    UnknownCatalogModel {
        provider: String,
        provider_type: &'static str,
        model: String,
    },
    #[error("the alias `{id}` has no options; every bare name needs at least one")]
    EmptyAlias { id: String },
    #[error("the alias `{id}` names `{model}` as an option, which is a glob; aliases resolve to one model, never a pattern")]
    AliasOptionIsGlob { id: String, model: String },
    #[error(
        "the alias `{id}` names `{model}`, which is not `<provider>/<model>` — every option \
         must be a namespaced id"
    )]
    AliasOptionNotNamespaced { id: String, model: String },
    #[error("the alias `{id}` names `{model}`, but no provider serves that namespaced id")]
    AliasOptionUnresolvable { id: String, model: String },
    #[error(
        "`{id}` is both a top-level alias and a name provider `{provider}` serves directly; \
         pick one — a name reachable two ways can resolve two different places depending on \
         which came first"
    )]
    AliasCollidesWithProviderModel { id: String, provider: String },
    #[error(
        "provider `{provider}`'s model `{model}` (catalog key `{key}` in list `{list}`) has \
         no entry in the price table; add one to data/models.json before publishing"
    )]
    UnpricedModel {
        provider: String,
        model: String,
        list: String,
        key: String,
    },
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
    /// Every format this gateway understands, for the control plane's provider
    /// form. A dropdown built from a list in the other language is a list that
    /// silently misses the next format added here.
    pub const ALL: [Wire; 3] = [
        Wire::AnthropicMessages,
        Wire::OpenaiResponses,
        Wire::OpenaiChatCompletions,
    ];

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

impl Billing {
    pub const ALL: [Billing; 2] = [Billing::Metered, Billing::Subscription];

    /// The serde spelling, for the control plane's provider form.
    pub fn as_str(self) -> &'static str {
        match self {
            Billing::Metered => "metered",
            Billing::Subscription => "subscription",
        }
    }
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
    pub const ALL: [Transport; 2] = [Transport::Http, Transport::Bedrock];

    /// The serde spelling. `Display` delegates here, so the name a form offers
    /// and the name an error prints cannot drift apart.
    pub fn as_str(self) -> &'static str {
        match self {
            Transport::Http => "http",
            Transport::Bedrock => "bedrock",
        }
    }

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
        f.write_str(self.as_str())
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
        /// Which price list and key this model resolves against, overriding the
        /// provider's own default list and this entry's `upstream_id`.
        ///
        /// Checked at publish (`Config::check_prices`) so a typo here is a build
        /// error rather than a silently-absent cost — but **not** read at
        /// request time: every runtime price lookup still keys on the id
        /// actually sent upstream, exactly as `classify::price_key` and
        /// `capture::InFlight::price_key` already do, and neither reads this
        /// field. It exists to *declare and check* a model's price key, most
        /// usefully for a Bedrock entry whose `upstream_id` is a wrapped
        /// inference-profile id — the runtime already recovers the vendor's own
        /// key by unwrapping that id (`pricing::price_for`'s `bedrock` case),
        /// this just checks the same fact at publish instead of at the first
        /// request. A model whose runtime key would genuinely need to diverge
        /// from its dispatched id, outside that already-handled case, is not
        /// yet supported — a follow-up if a catalog entry ever needs it.
        #[serde(default)]
        price: Option<crate::catalog::PriceRef>,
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

    /// This entry's declared price override, if any. See the field doc on
    /// [`ModelSpec::Mapped`]'s `price` for what checks it and what does not.
    pub fn price(&self) -> Option<&crate::catalog::PriceRef> {
        match self {
            ModelSpec::Bare(_) => None,
            ModelSpec::Mapped { price, .. } => price.as_ref(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    /// A curated type from `crate::catalog`, or [`ProviderType::Custom`] — the
    /// default when this is absent, which is every document written before this
    /// field existed. A catalog type fixes `wire`/`transport`/`base_url`/
    /// `billing`/`allow_client_credential`/`strip_path_prefix` (below) from its
    /// catalog row rather than letting this document state them; see
    /// `Config::expand_catalog`, which is where that happens and where setting
    /// one anyway is refused.
    #[serde(default, rename = "type")]
    pub provider_type: ProviderType,
    /// The message format this provider's endpoint speaks.
    ///
    /// Required on a [`ProviderType::Custom`] provider, exactly as today.
    /// Catalog-owned otherwise — see [`Provider::provider_type`] — which is why
    /// this is an `Option` rather than the `Wire` it used to be: the document is
    /// the only thing that can tell "a custom provider forgot to say" and "a
    /// catalog provider correctly said nothing" apart, and both parse the same
    /// way once `wire:` is merely absent.
    #[serde(default)]
    pub wire: Option<Wire>,
    /// How to reach it. Catalog-owned on a typed provider; defaults to plain
    /// HTTPS with a bearer credential on a custom one, same as `Transport`'s own
    /// default did before this became an `Option`.
    #[serde(default)]
    pub transport: Option<Transport>,
    /// Optional for the `bedrock` transport, where it is derived from `region`.
    /// Catalog-owned on a typed provider.
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub region: Option<String>,

    /// The credential, as sealed material rather than the name of a variable
    /// holding it.
    ///
    /// `None` means this provider names no credential, which is a real
    /// configuration and not an omission: an HTTP upstream that wants no
    /// authentication — a local model server — is exactly this. See
    /// [`Provider::wants_credential`] for the one transport where it is not.
    ///
    /// There were five `*_env` fields beside this one until R5, holding the
    /// names of environment variables for the gateway to read at boot. They are
    /// gone, and their absence is what makes a published configuration safe to
    /// accept from a tenant: there is no longer a spelling of this field that
    /// resolves against the process the gateway runs in.
    #[serde(default)]
    pub credential: Option<SealedCredential>,

    /// Forward the caller's own credential instead of substituting ours, when
    /// the caller supplied one.
    ///
    /// This is what lets a developer keep their claude.ai subscription: Claude
    /// Code sends its OAuth token in `Authorization` and our gateway key in a
    /// header of its own, so the subscription pays rather than the org's API
    /// account. Off by default, because turning it on silently moves who is
    /// billed. Catalog-owned on a typed provider, same reasoning as `wire`.
    #[serde(default)]
    pub allow_client_credential: Option<bool>,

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

    /// Serve the rest of this configuration without this provider's
    /// credential, rather than refusing the whole of it.
    ///
    /// For a provider not every organization has an account for -- a personal
    /// subscription, typically. It stays *routable*: requests for its models
    /// reach it and fail with a 403 naming the control-plane action, rather
    /// than falling through to the wire's default provider and being billed
    /// somewhere unexpected. Opt-in, because the same silence would otherwise
    /// hide a typo.
    ///
    /// On an HTTP provider this is also what says a credential is *wanted* --
    /// see [`Provider::wants_credential`]. An unmarked provider carrying none
    /// is a local model server that needs none; this one is an account that
    /// has been switched off.
    #[serde(default)]
    pub optional: bool,

    /// Whether this provider is metered credit or a flat subscription. Decides
    /// whether a recorded cost is money owed or plan consumption. Catalog-owned
    /// on a typed provider, same reasoning as `wire`.
    #[serde(default)]
    pub billing: Option<Billing>,

    /// Which price list this provider bills against, overriding the wire's (or,
    /// on a typed provider, the catalog row's own) default. A third-party host
    /// serving an Anthropic-format endpoint is not billed at Anthropic's rates,
    /// so the list belongs to the provider. Deliberately *not* catalog-owned —
    /// see `Config::expand_catalog` — because a per-model `price:` override
    /// already covers the catalog case and this field is what lets a hand-edited
    /// document override a whole provider's list without repeating a price key
    /// on every model.
    #[serde(default)]
    pub price_list: Option<String>,

    /// A catalog-typed provider's model *selection*: a catalog id chosen bare
    /// (every catalog fact for it) or as a [`ModelSpec::Mapped`] (a catalog id
    /// with specific fields overridden). Empty means "every catalog model" — see
    /// `Config::expand_catalog` — which is what lets the doc's "pick a type, name
    /// a credential" story hold without enumerating a model list by hand.
    ///
    /// On a [`ProviderType::Custom`] provider this is unchanged: each entry *is*
    /// the model, exactly as it always has been.
    #[serde(default)]
    pub models: Vec<ModelSpec>,

    /// Which of this provider's own model entries are bare-indexed directly, in
    /// addition to the `<id>/<model>` form every provider always gets.
    ///
    /// Never present in a document — `Config::expand_catalog` is the only writer,
    /// and every provider starts at [`BareReachability::All`], today's unchanged
    /// behavior. A catalog-typed provider narrows this to the glob entries its
    /// type's bare-namespace claim won (`CatalogEntry::bare_namespace`); its
    /// *exact* catalog names are never in this set; see the doc's §3 and §4 for
    /// why those two are reached by different mechanisms — a generated
    /// `aliases:` entry for a name, this field for a glob.
    #[serde(skip)]
    pub bare_reachable: BareReachability,
}

/// See [`Provider::bare_reachable`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum BareReachability {
    /// Every model entry is bare-indexed. Every provider's starting state, and
    /// a [`ProviderType::Custom`] provider's permanent one.
    #[default]
    All,
    /// Only these patterns (a name or a glob, matched against
    /// [`ModelSpec::pattern`]) are bare-indexed; everything else this provider
    /// names is reachable only namespaced.
    Only(Vec<String>),
}

impl Provider {
    /// Whether a credential is expected here at all.
    ///
    /// The question `credential_absent` turns on: a provider that expects
    /// material and has none is refused with a pointer at the fix, while a
    /// provider that expects none is an upstream needing no auth and must
    /// keep serving.
    pub fn wants_credential(&self) -> bool {
        // Read after `Config::expand_catalog`, which is every caller of this
        // method: `transport` is always `Some` by then. `unwrap_or_default`
        // rather than a panic for the same reason `Transport::default()` is
        // `Http` — the least demanding transport is the safe reading of "we
        // somehow don't know yet", not a crash.
        match self.transport.unwrap_or_default() {
            // Bedrock cannot be called unauthenticated. The credential is a
            // property of the transport rather than of whether this document
            // happened to name one, so an `optional` bedrock provider with an
            // empty credential is unavailable, not credential-free.
            Transport::Bedrock => true,
            // An HTTP provider carrying nothing is either of two things, and
            // `optional` is what distinguishes them. Unmarked, it is the
            // local-model-server case: an upstream that wants no credential,
            // where attaching none is correct and marking it unavailable would
            // take a working upstream out of service. Marked `optional`, it is
            // a provider whose credential *has been taken away* — which is how
            // an organization switches its own account off — and its models
            // must go unavailable rather than be served unauthenticated.
            //
            // Reading `optional` this way is what survived the `*_env` fields.
            // Before R5 the document could say "expects a key, has none" by
            // naming a variable that was unset; with one sealed field it cannot,
            // so the two meanings of an absent credential need something else
            // to tell them apart, and `optional` already meant exactly this.
            Transport::Http => self.optional || self.credential.is_some(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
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
    /// Bare model names, each naming the namespaced id(s) that may serve it.
    ///
    /// This is the *only* way a bare name reaches a catalog-typed provider's
    /// model — see [`Provider::bare_reachable`] — and it is how a name two
    /// providers could otherwise both claim gets one explicit, auditable owner
    /// instead of silent first-writer-wins. `Config::expand_catalog` appends one
    /// entry per bare-namespace claim a catalog type wins, skipping any id
    /// already written here by hand: a hand-written entry always wins, never
    /// silently replaced by a generated one.
    ///
    /// See `docs/provider-types-and-catalog.md` §4. Today's resolution walks the
    /// list and takes the first option only — [`Registry::provider_for`] — a
    /// health-aware walk onto a later option on 429/529/503/unreachable is a
    /// follow-up, not this pass.
    #[serde(default)]
    pub aliases: Vec<Alias>,
}

/// One bare name, and the namespaced ids that may serve it, in preference order.
/// See [`Config::aliases`].
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Alias {
    pub id: String,
    /// Advertise this bare id to `GET /v1/models` with a `[1m]` suffix. See
    /// `ModelSpec::context_1m` — same meaning, same reason it lives beside the
    /// id rather than on the option.
    #[serde(default)]
    pub context_1m: bool,
    /// At least one, checked in `Config::check_models`. Each names a namespaced
    /// id — `<provider-id>/<model-id>` — never a glob: seeing what a bare name
    /// resolves to should not itself require resolving a pattern. The doc calls
    /// this out twice (§4's "Globs are forbidden here" and the Aliases Section's
    /// own validation list); a bare-namespace claim on a *glob* is carried
    /// instead on [`Provider::bare_reachable`], a different mechanism for a
    /// different shape of name.
    pub options: Vec<AliasOption>,
}

/// One option in an [`Alias`]'s fallback chain.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AliasOption {
    /// A namespaced id: `<provider-id>/<model-id>`.
    pub model: String,
}

/// Which model answers classification calls.
///
/// A gateway model id, not a provider and an upstream id: resolving it through
/// the same registry the request path uses means the credential, region,
/// transport and price list are the configured ones rather than a second copy
/// that can drift. Pointing it at a model this gateway does not serve is a
/// config error at load rather than a failure on the first call.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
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

/// A credential as it sits in a config document: sealed, and shaped.
///
/// A payload-carrying enum rather than a flat `{ kind, ciphertext }`, which
/// buys three things. The wrong-credential-kind guards become `match` arms on
/// `(transport, credential)` that the compiler checks for exhaustiveness,
/// instead of a run of `if`s that each have to remember the others. The AWS
/// triple is structurally complete or absent, which deletes the half-set check
/// the environment path needs. And `found` / `expected` stay `&'static str`,
/// so the guards keep their precision and only the strings change — from
/// variable names to kind names.
///
/// `deny_unknown_fields` is not decoration. A typo'd `session_token` would
/// otherwise be dropped in silence and produce a credential that signs without
/// one — the same class of bug as the untagged-`flatten` hazard on
/// [`ModelSpec`], where a misspelled capability degrades the whole entry. The
/// control plane writes this field; a field it writes that this does not
/// recognise is a version skew worth failing on.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SealedCredential {
    ApiKey {
        key: Sealed,
    },
    BedrockBearer {
        token: Sealed,
    },
    Aws {
        access_key: Sealed,
        secret_key: Sealed,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_token: Option<Sealed>,
    },
}

impl SealedCredential {
    /// What this is, for an error message. Named for the operator rather than
    /// for the enum: these appear in `WrongCredentialKind`, which a person
    /// reads while looking at a provider form.
    pub fn kind(&self) -> &'static str {
        match self {
            SealedCredential::ApiKey { .. } => "an API key",
            SealedCredential::BedrockBearer { .. } => "a Bedrock bearer token",
            SealedCredential::Aws { .. } => "an AWS access key",
        }
    }
}

/// Why an opener returned no material.
///
/// The distinction is load-bearing. `Absent` is a credential that was never
/// set, which `optional` and `allow_client_credential` are allowed to tolerate
/// — emptying a secret is how an org account gets switched off. `Failed` is a
/// credential that is there and will not open, which nothing tolerates: a key
/// that does not decrypt is a deployment fault, and degrading past it would
/// route traffic somewhere nobody meant to bill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    Absent,
    Failed(String),
}

/// Turns sealed material into plaintext.
///
/// Injected rather than called directly, and the indirection is load-bearing:
/// the AAD a sealed blob needs is the organization id, and `resolve` has no
/// business knowing one. The closure that answers this is where the master key
/// and the organization meet — see [`snapshot_opener`], which is the only
/// implementation in production. Tests supply their own, which is what keeps
/// every invariant below reachable without a key or a database.
pub type Opener<'a> = &'a dyn Fn(&Sealed) -> Result<String, OpenError>;

/// Opens the sealed material a published configuration carries, under one
/// organization's id.
///
/// The only opener in production, shared by the three things that read a
/// snapshot: the gateway's reconcile, the publishing CLI, and the classify
/// worker. It was a closure in each of them until R6, which for a rule this
/// load-bearing is three chances to relax it in two places and not the third.
///
/// **The AAD is the organization id**, so a credential lifted out of one
/// tenant's snapshot and dropped into another's fails to open rather than
/// billing an account nobody chose.
///
/// This used to have a second arm, refusing a provider that named an
/// environment variable. R5 deleted the fields that could name one: a
/// configuration is written by whoever can publish, which under the control
/// plane is any tenant, and honouring a variable here would have handed them
/// whatever the process environment holds — the platform's own credential, or
/// another organization's. The refusal is now the absence of the field, which
/// is the stronger form of it.
/// An opener that opens nothing, for checking a document rather than serving
/// one.
///
/// Every sealed blob resolves to the same placeholder. That is what makes
/// [`crate::validate::validate`] a pure function of the document: it needs no
/// master key and no organization id, so the endpoint in front of it is
/// stateless in the way `docs/control-plane.md` claims.
///
/// It is not a way around the check it looks like it skips. Whether a blob
/// decrypts is a property of a key, not of a document, and the only party that
/// can answer it holds that key -- the gateway, per organization, with the org
/// id as the AAD. Substituting a placeholder keeps every *structural* guard
/// live: `WrongCredentialKind` reads the variant, not the material, and
/// `credential_absent` turns on whether a credential was named at all.
///
/// **Never usable for serving.** The string it returns is not a credential, and
/// a provider resolved through it would authenticate with the word
/// `unopened-placeholder`. Nothing but validation may call it.
pub fn structural_opener() -> impl Fn(&Sealed) -> Result<String, OpenError> {
    |_sealed| Ok("unopened-placeholder".to_string())
}

pub fn snapshot_opener<'a>(
    key: &'a crate::sealed::ConfigKey,
    org_id: &'a str,
) -> impl Fn(&Sealed) -> Result<String, OpenError> + 'a {
    move |sealed| {
        key.open(sealed, org_id)
            .map_err(|e| OpenError::Failed(e.to_string()))
    }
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
    /// Set when `optional` let the gateway start without a credential this
    /// provider asked for. False on a provider that has its credential, and on
    /// one that never wanted one — those two must stay distinguishable,
    /// because the second is a local model server that needs no auth and has
    /// to keep working.
    ///
    /// A bool rather than the name of the unset variable: under the control
    /// plane there is no variable to name, and the fix is an action in a UI
    /// rather than a `export` and a restart. The 403 says so instead.
    pub credential_absent: bool,
    pub models: Vec<ModelSpec>,
    /// See [`Provider::bare_reachable`].
    pub bare_reachable: BareReachability,
}

/// Bedrock's runtime endpoint is a function of the region.
fn bedrock_base_url(region: &str) -> String {
    format!("https://bedrock-runtime.{region}.amazonaws.com")
}

impl Config {
    /// Parse this document from YAML.
    ///
    /// **Nothing in the production path reads a file.** The gateway and the
    /// classify worker both read published snapshots through
    /// [`Config::from_json`]; `router publish` compiles a *source* document,
    /// which is YAML and is a superset of this one — it may still name
    /// environment variables, which it reads and seals before anything parses
    /// them into a `Provider`. This entry point survives for that compiler's
    /// validation step and for the credential tests below, which are the
    /// best-covered code in the repository and express a provider far more
    /// legibly as six lines of YAML than as a struct literal.
    pub fn from_yaml(text: &str, origin: &str) -> Result<Self, ConfigError> {
        serde_yaml::from_str(text).map_err(|source| ConfigError::Parse {
            path: origin.to_string(),
            source,
        })
    }

    /// A published snapshot, which is this same document as JSON.
    ///
    /// The control plane compiles its normalized rows into exactly the shape
    /// [`Config::from_yaml`] parses -- the same field names and the same
    /// `Provider` / `ModelSpec` / `Routing` / `Classifier` types -- so
    /// `resolve`, `Registry::build`, `check_models` and `Routing::check` are
    /// reused rather than reimplemented against a second document format.
    ///
    /// **That reuse is the whole reason the gateway reads a snapshot instead of
    /// the normalized rows.** A second parser would be a second set of
    /// invariants to keep in step with the first, and the failure mode of
    /// letting them drift is one tenant's configuration meaning something
    /// different depending on which path read it.
    pub fn from_json(value: serde_json::Value) -> Result<Self, ConfigError> {
        serde_json::from_value(value).map_err(|source| ConfigError::ParseSnapshot { source })
    }

    /// Expand every catalog-typed provider, validate, then turn every credential
    /// reference into material through `open`.
    ///
    /// The opener is injected rather than called directly for two reasons that
    /// have not changed since it held an environment lookup. The whole path
    /// stays testable without a master key; and `resolve` stays ignorant of
    /// where material comes from, which is what let this one function serve a
    /// YAML file naming variables and then a control-plane snapshot carrying
    /// sealed blobs without either era knowing about the other. The AAD a
    /// sealed blob needs is the organization id, and this function has no
    /// business knowing one.
    ///
    /// `Config::expand_catalog` runs first, unconditionally — every caller of
    /// `resolve` gets it for free, so there is no code path that reaches the
    /// rest of this function with a catalog-typed provider still carrying
    /// `None` where its type owns the fact. See `docs/provider-types-and-catalog.md`.
    ///
    /// Returns only the providers. [`Config::resolve_with_aliases`] is the same
    /// work plus the expanded `aliases:` list — most callers (every test that
    /// builds a registry just to resolve a model or two, `check_facts` in
    /// `validate.rs`) have no use for it, and this is the form they already
    /// call.
    pub fn resolve(self, open: Opener<'_>) -> Result<Vec<ResolvedProvider>, ConfigError> {
        self.resolve_with_aliases(open)
            .map(|(providers, _)| providers)
    }

    /// [`Config::resolve`], plus the fully expanded `aliases:` — hand-written
    /// entries and whatever `Config::expand_catalog` generated for a
    /// bare-namespace claim, in one list. A caller that builds a [`Registry`]
    /// for real resolution (as opposed to a test that only checks a few
    /// providers came out right) needs this form: [`Registry::with_aliases`]
    /// is what makes a bare catalog name resolve at all, and the generated half
    /// of that list exists only inside the expansion this performs, not on the
    /// document as written.
    pub fn resolve_with_aliases(
        self,
        open: Opener<'_>,
    ) -> Result<(Vec<ResolvedProvider>, Vec<Alias>), ConfigError> {
        let expanded = self.expand_catalog()?;
        let aliases = expanded.aliases.clone();
        if expanded.providers.is_empty() {
            return Err(ConfigError::NoProviders);
        }

        let mut seen_ids = HashSet::new();
        let mut resolved = Vec::with_capacity(expanded.providers.len());

        for provider in expanded.providers {
            if !seen_ids.insert(provider.id.clone()) {
                return Err(ConfigError::DuplicateProvider(provider.id));
            }

            let base_url = resolve_base_url(&provider)?;
            let credential = resolve_credential(&provider, open)?;
            // Distinguished from a provider that never asked for a credential:
            // that one needs no auth and must keep working, so the question is
            // whether anything was *named*, not whether anything was got.
            let credential_absent =
                provider.optional && credential == Credential::None && provider.wants_credential();
            // A catalog-typed provider always has one by now — `expand_catalog`
            // fills it from the type. A custom provider that simply never named
            // one is the one case this is still reachable for, and it is exactly
            // as much a config error as it was before `wire` became an `Option`
            // to let a typed provider omit it.
            let wire = provider
                .wire
                .ok_or_else(|| ConfigError::MissingWire(provider.id.clone()))?;
            let price_list = provider
                .price_list
                .clone()
                .unwrap_or_else(|| wire.price_list().to_string());
            // Catalog data only, deliberately — not every hand-written
            // `Provider`. A custom provider's model ids are the operator's own
            // business and were never checked against a price table before this
            // feature existed; a catalog entry is *this repository's* data, so
            // `data/providers.json` naming a model `data/models.json` cannot
            // price is a mistake here, not a fact worth asking every custom
            // provider's fixture, spool test and local-model-server document to
            // also carry a real price key for.
            if provider.provider_type != ProviderType::Custom {
                check_prices(
                    &provider.id,
                    provider.transport.unwrap_or_default(),
                    &price_list,
                    &provider.models,
                )?;
            }

            resolved.push(ResolvedProvider {
                id: provider.id,
                wire,
                transport: provider.transport.unwrap_or_default(),
                base_url,
                credential,
                allow_client_credential: provider.allow_client_credential.unwrap_or(false),
                strip_path_prefix: provider.strip_path_prefix,
                price_list,
                billing: provider.billing.unwrap_or_default(),
                credential_absent,
                models: provider.models,
                bare_reachable: provider.bare_reachable,
            });
        }

        Ok((resolved, aliases))
    }

    /// Expand every catalog-typed provider into the shape the rest of this
    /// module already knows how to resolve, and assign bare-namespace ownership
    /// across the whole document. See `docs/provider-types-and-catalog.md`.
    ///
    /// A [`ProviderType::Custom`] provider — the default, and every provider in
    /// a document written before this feature existed — is untouched.
    ///
    /// Two passes over `self.providers`, because bare-namespace ownership is a
    /// question about the *whole* document (first claimant by position wins) and
    /// cannot be answered while still looking at one provider at a time. The
    /// first pass fills each catalog-typed provider's fixed fields and model
    /// list and records which bare names/globs it would claim; the second
    /// resolves the claims — writing a generated `aliases:` entry for a name, or
    /// narrowing [`Provider::bare_reachable`] for a glob — now that every
    /// provider's position is known.
    fn expand_catalog(mut self) -> Result<Self, ConfigError> {
        let hand_written: HashSet<String> =
            self.aliases.iter().map(|alias| alias.id.clone()).collect();
        // Name/glob -> the index of the first provider, by position, whose
        // type claims it. `BTreeMap` rather than `HashMap` only so the second
        // pass (and therefore any generated `aliases:` order) is deterministic;
        // "first by position" is already decided by `or_insert` below regardless
        // of which order this map is walked in afterward.
        let mut claims: BTreeMap<String, usize> = BTreeMap::new();

        for index in 0..self.providers.len() {
            let provider_type = self.providers[index].provider_type;
            if provider_type == ProviderType::Custom {
                continue;
            }
            let entry = provider_type.entry().unwrap_or_else(|| {
                unreachable!("{provider_type} is not Custom and every other type has a catalog row")
            });

            reject_catalog_owned_fields(&self.providers[index], provider_type)?;
            let selected = expand_models(&self.providers[index], provider_type, entry)?;

            for name in &entry.bare_namespace {
                if selected.iter().any(|model| model.pattern() == name) {
                    claims.entry(name.clone()).or_insert(index);
                }
            }

            let provider = &mut self.providers[index];
            provider.wire = Some(entry.wire);
            provider.transport = Some(entry.transport);
            provider.base_url = provider.base_url.take().or_else(|| entry.base_url.clone());
            provider.strip_path_prefix = provider
                .strip_path_prefix
                .take()
                .or_else(|| entry.strip_path_prefix.clone());
            provider.allow_client_credential = Some(
                provider
                    .allow_client_credential
                    .unwrap_or(entry.allow_client_credential),
            );
            provider.billing = Some(provider.billing.unwrap_or(entry.billing));
            provider.price_list = provider
                .price_list
                .take()
                .or_else(|| entry.price_list.clone());
            provider.optional = provider.optional || entry.optional;
            provider.models = selected;
            // No bare reachability of its own until the second pass below says
            // otherwise — every name this provider serves is namespaced-only
            // unless a glob it named is also a claim it won.
            provider.bare_reachable = BareReachability::Only(Vec::new());
        }

        for (name, &owner) in &claims {
            if name.contains('*') {
                let BareReachability::Only(globs) = &mut self.providers[owner].bare_reachable
                else {
                    unreachable!("every catalog-typed provider was set to `Only` above")
                };
                globs.push(name.clone());
            } else if !hand_written.contains(name) {
                let provider_id = self.providers[owner].id.clone();
                self.aliases.push(Alias {
                    id: name.clone(),
                    context_1m: false,
                    options: vec![AliasOption {
                        model: format!("{provider_id}/{name}"),
                    }],
                });
            }
        }

        Ok(self)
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
        self.check_aliases(registry)?;
        Ok(())
    }

    /// The hand-written half of `Config::aliases` — the document's own
    /// `aliases:`, before `Config::expand_catalog` added anything to it.
    ///
    /// A generated entry is not re-checked here: it is built from a name a
    /// catalog-typed provider actually selected and that same provider's own
    /// id, so it resolves by construction — checking it would only re-verify
    /// `expand_catalog`'s own arithmetic against the registry it fed. Checking
    /// a hand-written one is the real job, the same reason `check_models`
    /// checks `routing:` rather than trusting whoever wrote it.
    fn check_aliases(&self, registry: &Registry) -> Result<(), ConfigError> {
        for alias in &self.aliases {
            if alias.options.is_empty() {
                return Err(ConfigError::EmptyAlias {
                    id: alias.id.clone(),
                });
            }
            if registry.configures_model(&alias.id) {
                return Err(ConfigError::AliasCollidesWithProviderModel {
                    id: alias.id.clone(),
                    provider: registry
                        .provider_of(&alias.id)
                        .map(|id| id.to_string())
                        .unwrap_or_default(),
                });
            }
            for option in &alias.options {
                if option.model.contains('*') {
                    return Err(ConfigError::AliasOptionIsGlob {
                        id: alias.id.clone(),
                        model: option.model.clone(),
                    });
                }
                if !option.model.contains('/') {
                    return Err(ConfigError::AliasOptionNotNamespaced {
                        id: alias.id.clone(),
                        model: option.model.clone(),
                    });
                }
                if !registry.configures_model(&option.model) {
                    return Err(ConfigError::AliasOptionUnresolvable {
                        id: alias.id.clone(),
                        model: option.model.clone(),
                    });
                }
            }
        }
        Ok(())
    }
}

fn resolve_base_url(provider: &Provider) -> Result<String, ConfigError> {
    // `expand_catalog` has already filled `transport` for a typed provider and
    // left a custom one exactly as written; `unwrap_or_default` reads a still-
    // absent one as `Http`, same as `Transport`'s own default did before this
    // became an `Option` — see `Provider::wire` for why the field had to move.
    let transport = provider.transport.unwrap_or_default();
    let raw = match (&provider.base_url, transport, &provider.region) {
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

fn resolve_credential(provider: &Provider, open: Opener<'_>) -> Result<Credential, ConfigError> {
    match &provider.credential {
        Some(sealed) => sealed_credential(provider, sealed, open),
        None => no_credential(provider),
    }
}

/// Every model a catalog-typed provider names must price, or this refuses
/// rather than let the config publish and have the first request to it come
/// back with a silently-absent cost. "Missing prices are a build error, not a
/// silent zero" — `docs/provider-types-and-catalog.md` §5.
///
/// Catalog-typed providers only, deliberately — see the call site in
/// [`Config::resolve`] for why a [`ProviderType::Custom`] provider's models are
/// not checked here.
///
/// A glob is skipped: it names no model on its own, only a pattern a real
/// request name is captured into at resolve time, so there is nothing to look
/// up until then — same reasoning as
/// `catalog::tests::every_catalog_model_resolves_a_price`.
///
/// Bedrock is checked the way it is actually priced at request time —
/// `classify::price_key` and `capture::InFlight::price_key` both key on the
/// literal string `"bedrock"` rather than this provider's `price_list`,
/// because `pricing::price_for` recognises that key and unwraps the inference-
/// profile id itself. Checking any other way would validate a fact the request
/// path does not act on.
fn check_prices(
    provider_id: &str,
    transport: Transport,
    price_list: &str,
    models: &[ModelSpec],
) -> Result<(), ConfigError> {
    for model in models {
        if model.pattern().contains('*') {
            continue;
        }
        let runtime_key = model.upstream_template().unwrap_or_else(|| model.pattern());
        let (list, key): (&str, &str) = match transport {
            Transport::Bedrock => ("bedrock", runtime_key),
            Transport::Http => (
                model
                    .price()
                    .and_then(|p| p.list.as_deref())
                    .unwrap_or(price_list),
                model
                    .price()
                    .and_then(|p| p.key.as_deref())
                    .unwrap_or(runtime_key),
            ),
        };
        if crate::pricing::price_for(list, key).is_none() {
            return Err(ConfigError::UnpricedModel {
                provider: provider_id.to_string(),
                model: model.pattern().to_string(),
                list: list.to_string(),
                key: key.to_string(),
            });
        }
    }
    Ok(())
}

/// Refuse a catalog-typed provider that also spelled out a field its type
/// fixes. "Only the credential and region remain user-configured" is the doc's
/// own phrasing; this is what enforces it rather than silently overwriting
/// whatever the document said with the catalog's answer, which would make the
/// document lie about what the running provider actually does.
fn reject_catalog_owned_fields(
    provider: &Provider,
    provider_type: ProviderType,
) -> Result<(), ConfigError> {
    let owned: [(&'static str, bool); 6] = [
        ("wire", provider.wire.is_some()),
        ("transport", provider.transport.is_some()),
        ("base_url", provider.base_url.is_some()),
        ("billing", provider.billing.is_some()),
        (
            "allow_client_credential",
            provider.allow_client_credential.is_some(),
        ),
        ("strip_path_prefix", provider.strip_path_prefix.is_some()),
    ];
    for (field, set) in owned {
        if set {
            return Err(ConfigError::CatalogOwnedField {
                provider: provider.id.clone(),
                provider_type: provider_type.as_str(),
                field,
            });
        }
    }
    Ok(())
}

/// A catalog-typed provider's model *selection*, expanded to full
/// [`ModelSpec`]s. Empty `models:` means every catalog model — see
/// [`Provider::models`] — otherwise each entry names a catalog id, bare (every
/// catalog fact) or as a [`ModelSpec::Mapped`] override (catalog facts with
/// specific fields replaced).
fn expand_models(
    provider: &Provider,
    provider_type: ProviderType,
    entry: &CatalogEntry,
) -> Result<Vec<ModelSpec>, ConfigError> {
    if provider.models.is_empty() {
        return Ok(entry.models.iter().map(catalog_model_to_spec).collect());
    }

    provider
        .models
        .iter()
        .map(|requested| {
            let catalog_model = entry
                .models
                .iter()
                .find(|model| model.id == requested.pattern())
                .ok_or_else(|| ConfigError::UnknownCatalogModel {
                    provider: provider.id.clone(),
                    provider_type: provider_type.as_str(),
                    model: requested.pattern().to_string(),
                })?;
            Ok(merge_model(requested, catalog_model))
        })
        .collect()
}

fn catalog_model_to_spec(model: &crate::catalog::CatalogModel) -> ModelSpec {
    ModelSpec::Mapped {
        id: model.id.clone(),
        upstream_id: Some(model.upstream_id.clone()),
        context_1m: model.context_1m,
        capabilities: model.capabilities.clone(),
        price: model.price.clone(),
    }
}

/// Layer a document's override onto a catalog model's defaults. See
/// [`Capabilities::overriding`] for the same rule applied to capability flags.
fn merge_model(requested: &ModelSpec, catalog: &crate::catalog::CatalogModel) -> ModelSpec {
    match requested {
        ModelSpec::Bare(_) => catalog_model_to_spec(catalog),
        ModelSpec::Mapped {
            upstream_id,
            context_1m,
            capabilities,
            price,
            ..
        } => ModelSpec::Mapped {
            id: catalog.id.clone(),
            upstream_id: upstream_id
                .clone()
                .or_else(|| Some(catalog.upstream_id.clone())),
            context_1m: *context_1m || catalog.context_1m,
            capabilities: capabilities.overriding(&catalog.capabilities),
            price: price.clone().or_else(|| catalog.price.clone()),
        },
    }
}

/// One field, shaped by construction.
///
/// Every guard here is a `match` arm rather than a sequence of `if`s, so the
/// compiler carries an exhaustiveness the five `*_env` fields had to assert by
/// hand across two transports. The AWS triple in particular cannot be half-set
/// — there is no arm in which an access key arrives without a secret key, which
/// is what deleted the `has_aws` check the environment path needed.
fn sealed_credential(
    provider: &Provider,
    sealed: &SealedCredential,
    open: Opener<'_>,
) -> Result<Credential, ConfigError> {
    let unseal = |s: &Sealed, leg: &str| -> Result<String, ConfigError> {
        open(s).map_err(|e| ConfigError::CredentialUnavailable {
            provider: provider.id.clone(),
            reason: match e {
                OpenError::Absent => format!("the sealed {leg} is empty"),
                OpenError::Failed(why) => format!("the sealed {leg} would not open: {why}"),
            },
        })
    };
    // See `resolve_base_url`: `expand_catalog` has already filled this for a
    // typed provider, and a custom one keeps `Transport`'s old default.
    let transport = provider.transport.unwrap_or_default();

    match (transport, sealed) {
        (Transport::Bedrock, SealedCredential::BedrockBearer { token }) => {
            Ok(Credential::BedrockBearer(unseal(token, "bearer token")?))
        }
        (
            Transport::Bedrock,
            SealedCredential::Aws {
                access_key,
                secret_key,
                session_token,
            },
        ) => Ok(Credential::Aws {
            access_key: unseal(access_key, "access key")?,
            secret_key: unseal(secret_key, "secret key")?,
            session_token: match session_token {
                Some(t) => Some(unseal(t, "session token")?),
                None => None,
            },
            region: provider
                .region
                .clone()
                .ok_or_else(|| ConfigError::MissingRegion(provider.id.clone()))?,
        }),
        (Transport::Http, SealedCredential::ApiKey { key }) => {
            // Blank is absent. A provider with somewhere to fall back to has
            // its org account switched off by emptying the material rather
            // than by editing the document: the provider stays in the
            // registry, so a request for its models cannot fall through to
            // the wire's default and reach an account nobody chose, and the
            // gateway answers 403 naming the version that took the key away.
            let material = unseal(key, "API key")?;
            if material.trim().is_empty() {
                return blank_or_refuse(provider, "the sealed API key is empty");
            }
            Ok(Credential::ApiKey(material))
        }
        (Transport::Bedrock, other) => Err(ConfigError::WrongCredentialKind {
            provider: provider.id.clone(),
            transport,
            found: other.kind(),
            expected: "a Bedrock bearer token, or an AWS access key",
        }),
        (Transport::Http, other) => Err(ConfigError::WrongCredentialKind {
            provider: provider.id.clone(),
            transport,
            found: other.kind(),
            expected: "an API key",
        }),
    }
}

/// A provider that named no credential at all.
///
/// Tolerated when `optional` says the deployment expects to run without it,
/// which is true for every transport. A bedrock provider could never be
/// "optional but unavailable" while its credential was three separate
/// environment variables, because an absent triple was indistinguishable from a
/// typo in one of them. With one field it is unambiguous, so
/// `ModelFacts.unavailable` can be true for bedrock and routing's decline path
/// sees a case it never did before R1.
fn no_credential(provider: &Provider) -> Result<Credential, ConfigError> {
    if provider.optional || provider.allow_client_credential.unwrap_or(false) {
        return Ok(Credential::None);
    }
    match provider.transport.unwrap_or_default() {
        // An HTTP provider naming nothing is the local-model-server case: an
        // upstream that wants no credential, where attaching none is correct.
        Transport::Http => Ok(Credential::None),
        Transport::Bedrock => Err(ConfigError::WrongCredentialKind {
            provider: provider.id.clone(),
            transport: provider.transport.unwrap_or_default(),
            found: "no credential",
            expected: "a Bedrock bearer token, or an AWS access key",
        }),
    }
}

/// Absent material on a provider that has somewhere to fall back to.
fn blank_or_refuse(provider: &Provider, reason: &str) -> Result<Credential, ConfigError> {
    if provider.allow_client_credential.unwrap_or(false) || provider.optional {
        Ok(Credential::None)
    } else {
        Err(ConfigError::CredentialUnavailable {
            provider: provider.id.clone(),
            reason: reason.to_string(),
        })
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
        let config = Config::from_yaml(&sample(), "test").unwrap();
        assert_eq!(config.classifier, None);
    }

    #[test]
    fn the_classifier_names_a_gateway_model_id() {
        let text = format!(
            "classifier:\n  model: bedrock-claude-haiku-4-5\n{}",
            sample()
        );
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
            &format!(
                "classifier:\n  model: bedrock-claude-haiku-4-5\n{}",
                sample()
            ),
            "test",
        )
        .unwrap();
        assert_eq!(seeded.classifier.unwrap().timeout_ms, 1_200);

        let stated = Config::from_yaml(
            &format!(
                "classifier:\n  model: bedrock-claude-haiku-4-5\n  timeout_ms: 400\n{}",
                sample()
            ),
            "test",
        )
        .unwrap();
        assert_eq!(stated.classifier.unwrap().timeout_ms, 400);
    }

    // ---- A realistic configuration -------------------------------------
    //
    // These tests read `router.config.yaml` and the `router-config` ConfigMap
    // beside it until R5 deleted both. What they were partly doing was drift
    // detection — the repo file against the cluster's hand-maintained copy —
    // and that job is gone with the files: the cluster reads a snapshot the
    // control plane published, and this repository has no opinion about what
    // any organization configures.
    //
    // What survives is the other half, and it is the half that was load-bearing
    // all along: `Config`, `Registry` and `Routing` have to hold a document of
    // this *shape*. The hazards live in the shapes real configuration uses —
    // `ModelSpec`'s untagged enum over a flattened capability map most of all,
    // where a typo'd field silently degrades a whole entry to a bare model name
    // — so the fixture keeps one of each: a bare id, a glob, a mapped id, an
    // entry carrying capability flags, a 1M context entry, two transports, two
    // wires, and two providers on one wire that must not merge.
    //
    // It is deliberately not the whole 533-line file. A fixture nobody can read
    // is a fixture nobody notices going stale.

    /// The document, with real sealed credentials so the credential path is the
    /// production one rather than a stub.
    fn fixture() -> String {
        format!(
            r#"
classifier:
  model: bedrock-claude-haiku-4-5
  timeout_ms: 1200

routing:
  model_id: tuneloop-auto
  default_tier: t3
  horizon_calls: 3
  output_tokens_per_call: 350
  switch_threshold_usd: 0.0
  health_cooldown_ms: 60000
  tiers:
    - id: t1
      options: [{{model: claude-haiku-4-5}}, {{model: bedrock-claude-haiku-4-5}}]
    - id: t3
      options: [{{model: claude-opus-5}}, {{model: bedrock-claude-opus-5}}]
  rules:
    - match: {{harness_prompt: [security_monitor, conversation_title]}}
      tier: t1
    - match: {{task_type: [coding:explore, "writing:*"]}}
      tier: t1

providers:
  # A key that is a switch: set, it is the fallback for callers who bring none;
  # emptied, this provider serves subscription callers only. Deliberately *not*
  # marked `optional`: `allow_client_credential` is what tolerates an absent
  # credential here, and adding the marker as well would mark its models
  # unavailable and route subscription callers away from models they can use.
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    allow_client_credential: true
    credential: {{kind: api_key, key: {api_key}}}
    models:
      - claude-opus-5
      - id: claude-haiku-4-5
        supports_adaptive_thinking: false
        supports_effort: false
        supports_mid_conversation_system: false
        supports_native_structured_output: true
        max_input_tokens: 200000
      - "claude-*"

  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {{kind: bedrock_bearer, token: {bearer}}}
    models:
      - id: bedrock-claude-haiku-4-5
        upstream_id: us.anthropic.claude-haiku-4-5-20251001-v1:0
        supports_adaptive_thinking: false
        supports_effort: false
        supports_mid_conversation_system: false
        supports_native_structured_output: true
        max_input_tokens: 200000
      - id: bedrock-claude-opus-5
        upstream_id: us.anthropic.claude-opus-5
        context_1m: true

  # Two providers, one wire, and they must not merge: one bills us, one bills
  # the caller.
  - id: openai-platform
    wire: openai_responses
    base_url: https://api.openai.com
    credential: {{kind: api_key, key: {api_key}}}
    models:
      - id: openai-platform-gpt-6-astra
        upstream_id: gpt-6-astra

  - id: openai
    wire: openai_responses
    base_url: https://chatgpt.com/backend-api/codex
    allow_client_credential: true
    strip_path_prefix: /v1
    models:
      - id: gpt-6-astra
        upstream_id: gpt-6-astra
"#,
            api_key = sealed("sk-api-key"),
            bearer = sealed("bedrock-bearer-token"),
        )
    }

    fn realistic() -> Config {
        Config::from_yaml(&fixture(), "fixture").expect("the fixture must parse")
    }

    /// The fixture's registry, with every credential opened. The point here is
    /// the model ids, not the material.
    fn registry_for(config: &Config) -> crate::registry::Registry {
        let providers = config
            .clone()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("the fixture must resolve");
        crate::registry::Registry::build(providers)
            .expect("builds")
            .advertising(config.routing.as_ref().map(|r| r.model_id.clone()))
    }

    /// The whole of the startup contract in one assertion: the `routing:`
    /// section parses, its shape holds, and every tier names a model the
    /// gateway can serve **on both wires**.
    ///
    /// A tier model that resolves nowhere used to be found by the first
    /// developer who sent `tuneloop-auto`. It is now found at publish, by this
    /// same function — `router publish` and `reconcile::build` both call
    /// `check_models`, which is why this test is about the check rather than
    /// about any one document.
    #[test]
    fn a_routing_ladder_must_name_models_the_registry_can_serve() {
        let config = realistic();
        let routing = config.routing.clone().expect("a routing section");
        let registry = registry_for(&config);

        config
            .check_models(&registry)
            .expect("the fixture must pass the check a publish runs");

        assert!(
            routing.routes(&routing.model_id),
            "the configured id must route"
        );
        // Nothing to match on and nothing to hold against, which is the one
        // shape that lands on `default_tier` now that the rules are live.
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

    /// Two providers on one wire keep their own transport facts.
    ///
    /// The pair this is written against is the two OpenAI paths — one billing
    /// the org's API account, one forwarding a Codex caller's ChatGPT
    /// subscription — and each field below is one way `Registry::build` could
    /// quietly merge them:
    ///
    /// - `allow_client_credential` on the platform provider would *override*
    ///   the org key rather than back it up (`credential_plan` prefers the
    ///   caller's whenever one arrived), and every Codex caller sends a ChatGPT
    ///   token the platform API rejects for scope.
    /// - `strip_path_prefix` on the platform provider would build
    ///   `api.openai.com/responses`, which does not exist. The `/v1`
    ///   convention is exactly what distinguishes the two.
    /// - a dropped `upstream_id` would ask OpenAI for a model named
    ///   `openai-platform-…`, a name only this gateway has ever used.
    #[test]
    fn two_providers_on_one_wire_keep_their_own_transport_facts() {
        let registry = registry_for(&realistic());

        let platform = registry
            .resolve("openai-platform-gpt-6-astra", Wire::OpenaiResponses)
            .expect("the platform id must resolve");
        assert_eq!(platform.base_url, "https://api.openai.com");
        assert!(
            !platform.allow_client_credential,
            "forwarding wins over the org key rather than standing in for it"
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
    }

    /// The routed id is advertised, and is not a model. Both halves matter: a
    /// client has to be able to see it, and nothing may be able to resolve it
    /// — a synthetic registry entry would make pricing, `Resolved` and the
    /// capture columns all treat a non-model as real.
    #[test]
    fn the_routed_id_is_advertised_without_being_served() {
        let config = realistic();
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

    /// The load-bearing claim of the whole control-plane design: a published
    /// snapshot is *this document*, as JSON.
    ///
    /// Asserted against a document of realistic shape rather than a toy one,
    /// because the hazards are in the shapes real configuration uses —
    /// `ModelSpec`'s untagged enum with a flattened capability map, both
    /// transports, a `routing:` block with tiers and rules. A toy document
    /// would parse through either path and prove nothing.
    ///
    /// If this ever fails, the control plane cannot compile to `Config` and the
    /// gateway needs a second parser — which is the outcome `from_json`'s doc
    /// comment exists to prevent.
    #[test]
    fn the_same_document_read_as_json_is_the_same_configuration() {
        let text = fixture();
        // Through a JSON `Value` rather than through `Config`, so this is the
        // document being re-read and not a struct being copied.
        let as_json: serde_json::Value =
            serde_yaml::from_str(&text).expect("the document must be JSON-expressible");

        let from_yaml = realistic();
        let from_json = Config::from_json(as_json).expect("the same document, as JSON");

        assert_eq!(
            from_json.providers.len(),
            from_yaml.providers.len(),
            "every provider has to survive the format change"
        );
        for (json, yaml) in from_json.providers.iter().zip(from_yaml.providers.iter()) {
            assert_eq!(json.id, yaml.id);
            assert_eq!(json.wire, yaml.wire);
            assert_eq!(json.transport, yaml.transport);
            assert_eq!(
                json.models.len(),
                yaml.models.len(),
                "provider `{}`",
                yaml.id
            );
            // The untagged-flatten hazard, one entry at a time: a capability
            // map that survived YAML and not JSON would leave a model
            // permissive on the path that actually serves traffic.
            for (a, b) in json.models.iter().zip(yaml.models.iter()) {
                assert_eq!(a.pattern(), b.pattern());
                assert_eq!(a.capabilities(), b.capabilities(), "{}", a.pattern());
                assert_eq!(a.context_1m(), b.context_1m(), "{}", a.pattern());
                assert_eq!(a.upstream_template(), b.upstream_template());
            }
            assert_eq!(
                json.credential.is_some(),
                yaml.credential.is_some(),
                "provider `{}`",
                yaml.id
            );
        }

        // The registry is the other real assertion: it is what `check_models`
        // and every resolution run against, and building it exercises the model
        // specs one at a time.
        assert_eq!(
            registry_for(&from_json).advertised_models(),
            registry_for(&from_yaml).advertised_models()
        );

        let json_routing = from_json.routing.expect("the fixture routes");
        let yaml_routing = from_yaml.routing.expect("the fixture routes");
        assert_eq!(json_routing, yaml_routing, "`routing:` derives `PartialEq` so a whole section can be compared rather than the fields somebody remembered");
        assert_eq!(from_json.classifier, from_yaml.classifier);
    }

    /// A capability flag declared on one entry and omitted on its twin.
    ///
    /// **An omission does worse than fail to protect: it attracts the
    /// request.** Absent is permissive, so an entry that omits what its twin
    /// declares reports no unmet demand, and [`crate::routing::Routing::pick`]
    /// sweeps the whole tier for an option that serves *as sent* before it will
    /// spend a remedy on anyone. The honest entry loses that first pass to the
    /// silent one and the field goes upstream verbatim — observed on
    /// 2026-09-17, when a session-title call carrying `output_config.effort`
    /// was diverted off `claude-haiku-4-5` onto Bedrock and came back `Extra
    /// inputs are not permitted`.
    ///
    /// The fixture's twins agree, which is what makes this assertable at all:
    /// two silent entries agree about nothing.
    #[test]
    fn twin_entries_for_one_model_can_be_compared_flag_for_flag() {
        let config = realistic();
        let declared = |model: &str| {
            config
                .providers
                .iter()
                .flat_map(|provider| provider.models.iter())
                .find(|spec| spec.pattern() == model)
                .unwrap_or_else(|| panic!("{model} is not in the fixture"))
                .capabilities()
        };

        let direct = declared("claude-haiku-4-5");
        assert_ne!(
            direct,
            Capabilities::default(),
            "an all-absent entry makes the comparison vacuous rather than passing"
        );
        assert_eq!(
            direct,
            declared("bedrock-claude-haiku-4-5"),
            "one model behind two hosts: every flag is a fact about the model rather than \
             about the route to it, and `pick` prefers whichever entry claims to serve the \
             request as sent — so the laxer one takes the traffic and the upstream 400s it"
        );
    }

    /// The classifier model must resolve through the same registry the request
    /// path uses.
    ///
    /// The failure this prevents is a worker that starts, polls, claims a row
    /// and only then discovers it cannot reach a model. `check_models` covers
    /// `classifier:` as well as `routing:` for exactly that reason, and both
    /// `router publish` and the worker's own build call it.
    #[test]
    fn a_configured_classifier_resolves_to_a_model_the_registry_serves() {
        let config = realistic();
        let classifier = config.classifier.clone().expect("a classifier section");
        let registry = registry_for(&config);
        let resolved = registry
            .resolve(&classifier.model, Wire::AnthropicMessages)
            .unwrap_or_else(|e| panic!("{} does not resolve: {e}", classifier.model));
        assert_eq!(resolved.transport, Transport::Bedrock);
    }

    /// Emptying a provider's credential is how an organization's API account
    /// gets switched off, and it must not fail to load.
    ///
    /// The switch has two positions and both have to work: with material, the
    /// key is the fallback for callers who bring none; without it, the provider
    /// stays in the registry serving subscription callers only, and the gateway
    /// 403s anyone else rather than billing an account nobody chose. The
    /// provider staying in the registry is the load-bearing half — dropping it
    /// would let a request for its models fall through to the wire's default.
    #[test]
    fn a_credential_that_can_be_taken_away_is_a_switch_rather_than_a_boot_failure() {
        let with_key = registry_for(&realistic());
        let resolved = with_key
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .expect("resolves");
        assert!(resolved.allow_client_credential);

        // The same document with the credential removed, which is what the
        // control plane writes when somebody clears the field.
        let emptied = fixture()
            .lines()
            .filter(|line| !line.contains("kind: api_key"))
            .collect::<Vec<_>>()
            .join("\n");
        let config = Config::from_yaml(&emptied, "fixture").expect("parses");
        let providers = config
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("a cleared credential must still resolve");

        let anthropic = providers
            .iter()
            .find(|p| p.id == "anthropic")
            .expect("the provider must stay in the registry");
        assert_eq!(
            anthropic.credential,
            Credential::None,
            "clearing the key must leave nothing that could bill the org account"
        );
        assert!(
            anthropic.allow_client_credential,
            "without this the gateway has no way to accept a subscription caller"
        );
        assert!(
            !anthropic.credential_absent,
            "this provider has somewhere to fall back to, so an absent key is a policy \
             rather than an outage"
        );
    }

    /// A real key, and an opener bound to one organization, for the tests that
    /// are about sealing.
    fn sealing_key() -> crate::sealed::ConfigKey {
        crate::sealed::ConfigKey::from_hex(&"5a".repeat(32), 1).unwrap()
    }

    const TEST_ORG: &str = "org_test";

    /// Two HTTP providers, each with a sealed API key.
    ///
    /// A function rather than a `const`, because sealing needs a key at
    /// runtime. Worth the awkwardness: these fixtures carry material the
    /// production opener actually decrypts, so nothing below is asserting
    /// against a stub of the path it means to test.
    fn sample() -> String {
        format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com/
    credential: {{kind: api_key, key: {a}}}
    models: ["claude-*"]

  - id: zai
    wire: anthropic_messages
    base_url: https://api.z.ai/api/anthropic
    credential: {{kind: api_key, key: {z}}}
    models:
      - id: glm-5.2
        upstream_id: glm-5.2-turbo
"#,
            a = sealed("sk-a"),
            z = sealed("sk-z"),
        )
    }

    /// A bedrock provider with a sealed AWS triple, session token and all.
    fn bedrock_aws() -> String {
        format!(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential:
      kind: aws
      access_key: {access}
      secret_key: {secret}
      session_token: {token}
    models:
      - id: "claude-opus-*"
        upstream_id: "us.anthropic.claude-opus-4-5-v1:0"
"#,
            access = sealed("AKIA-test"),
            secret = sealed("secret-test"),
            token = sealed("token-test"),
        )
    }

    /// An opener that answers anything. For tests about everything except where
    /// credentials come from.
    fn any_credential(_: &Sealed) -> Result<String, OpenError> {
        Ok("test-credential".to_string())
    }

    /// The opener the rest of these use: the production one, bound to a
    /// throwaway key and one organization.
    fn opened() -> impl Fn(&Sealed) -> Result<String, OpenError> {
        snapshot_opener(KEY.get_or_init(sealing_key), TEST_ORG)
    }

    static KEY: std::sync::OnceLock<crate::sealed::ConfigKey> = std::sync::OnceLock::new();

    #[test]
    fn parses_both_model_spec_shapes() {
        let cfg = Config::from_yaml(&sample(), "test").expect("parses");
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
    fn strips_trailing_slash_and_opens_credentials() {
        let providers = Config::from_yaml(&sample(), "test")
            .unwrap()
            .resolve(&opened())
            .expect("resolves");
        assert_eq!(providers[0].base_url, "https://api.anthropic.com");
        assert_eq!(providers[0].credential, Credential::ApiKey("sk-a".into()));
        assert_eq!(providers[1].credential, Credential::ApiKey("sk-z".into()));
    }

    /// Two providers may serve the same wire without ceremony. This once had to
    /// name one of them the default for that wire; with routing done by model
    /// name there is nothing for a default to decide.
    #[test]
    fn two_providers_can_serve_the_same_wire() {
        let yaml = format!(
            r#"
providers:
  - {{id: a, wire: anthropic_messages, base_url: https://a.test}}
  - {{id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     credential: {{kind: bedrock_bearer, token: {token}}}}}
"#,
            token = sealed("bedrock-token"),
        );
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&opened())
            .expect("both serving one wire is fine");
        assert_eq!(providers.len(), 2);
    }

    #[test]
    fn bedrock_derives_its_endpoint_from_the_region() {
        let providers = Config::from_yaml(&bedrock_aws(), "test")
            .unwrap()
            .resolve(&opened())
            .expect("resolves");
        assert_eq!(
            providers[0].base_url,
            "https://bedrock-runtime.us-east-1.amazonaws.com"
        );
        assert_eq!(providers[0].wire, Wire::AnthropicMessages);
        assert!(!providers[0].transport.relays_verbatim());
    }

    /// The endpoint is a function of the region, so a bedrock provider without
    /// one has nowhere to send anything. Refused before the credential is even
    /// looked at, which is why this fixture carries none.
    #[test]
    fn bedrock_without_a_region_says_so() {
        let yaml = "providers:\n  - {id: b, wire: anthropic_messages, transport: bedrock}";
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&any_credential)
            .expect_err("no region");
        assert!(matches!(err, ConfigError::MissingRegion(ref id) if id == "b"));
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
        let yaml = format!(
            r#"
providers:
  - {{id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     credential: {{kind: bedrock_bearer, token: {token}}}}}
"#,
            token = sealed("t"),
        );
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&any_credential)
            .unwrap();
        assert_eq!(providers[0].wire, Wire::AnthropicMessages);
        assert_eq!(providers[0].transport, Transport::Bedrock);
    }

    #[test]
    fn transport_defaults_to_plain_http() {
        let providers = Config::from_yaml(
            "providers:\n  - {id: a, wire: openai_responses, base_url: https://a.test}",
            "test",
        )
        .unwrap()
        .resolve(&any_credential)
        .unwrap();
        assert_eq!(providers[0].transport, Transport::Http);
    }

    #[test]
    fn debug_never_prints_credential_material() {
        let mut providers = Config::from_yaml(&sample(), "test")
            .unwrap()
            .resolve(&opened())
            .unwrap();
        providers.extend(
            Config::from_yaml(&bedrock_aws(), "test")
                .unwrap()
                .resolve(&opened())
                .unwrap(),
        );
        let rendered = format!("{providers:?}");
        for secret in ["sk-a", "sk-z", "AKIA-test", "secret-test", "token-test"] {
            assert!(!rendered.contains(secret), "leaked {secret}: {rendered}");
        }
        assert!(rendered.contains("REDACTED"));
    }

    #[test]
    fn forwarding_a_client_credential_is_off_unless_asked_for() {
        let providers = Config::from_yaml(&sample(), "test")
            .unwrap()
            .resolve(&opened())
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
            .resolve(&any_credential)
            .expect("no credential of our own is fine when the caller brings one");
        assert!(providers[0].allow_client_credential);
        assert_eq!(providers[0].credential, Credential::None);
        assert!(
            !providers[0].credential_absent,
            "this provider never wanted one, so there is nothing absent about it"
        );
    }

    /// A provider whose credential has been taken away, which under the control
    /// plane is a field somebody cleared.
    ///
    /// The gateway must serve the rest of the configuration without it, and its
    /// models must go *unavailable* rather than be served unauthenticated —
    /// `credential_absent` is what carries that, and `optional` is what says a
    /// credential was wanted at all. See [`Provider::wants_credential`] for why
    /// an HTTP provider needs that marker and a bedrock one does not.
    #[test]
    fn an_optional_provider_whose_credential_was_cleared_is_unavailable_not_unauthenticated() {
        let yaml = r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    optional: true
    models: ["deepseek-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&any_credential)
            .expect("an optional provider with no credential must still resolve");
        assert_eq!(providers[0].credential, Credential::None);
        assert!(
            providers[0].credential_absent,
            "configured, routable and unusable -- which is what `optional` means, and \
             what turns into a 403 naming the control plane rather than an upstream 401"
        );
    }

    /// The same document without the marker is a local model server, and it
    /// must keep working.
    ///
    /// This is the pair that makes the polarity legible: one absent credential
    /// means "switched off", the other means "needs none", and nothing else in
    /// the document distinguishes them.
    #[test]
    fn a_provider_that_wants_no_credential_is_not_absent() {
        let yaml = r#"
providers:
  - id: local
    wire: openai_responses
    base_url: http://127.0.0.1:11434
    models: ["llama-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&any_credential)
            .expect("an upstream that wants no credential must keep serving");
        assert_eq!(providers[0].credential, Credential::None);
        assert!(
            !providers[0].credential_absent,
            "a local model server has nothing missing; marking it absent would take a \
             working upstream out of service"
        );
    }

    /// A third-party host serving an Anthropic-format endpoint is not billed at
    /// Anthropic's rates, so which price list applies is a property of the
    /// provider, not of the wire it happens to speak.
    #[test]
    fn a_provider_can_name_its_own_price_list() {
        let yaml = format!(
            r#"
providers:
  - id: opencode-go
    wire: anthropic_messages
    base_url: https://opencode.ai/zen/go
    credential: {{kind: api_key, key: {key}}}
    price_list: opencode-go
    models:
      - id: opencode-go-deepseek-v4.1-flash
        upstream_id: deepseek-v4.1-flash
"#,
            key = sealed("k"),
        );
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&opened())
            .unwrap();
        assert_eq!(providers[0].price_list, "opencode-go");
    }

    /// Unset, the wire's list still answers. That is wrong for a third-party
    /// host and right for every provider configured before this field existed,
    /// so the default has to stay put rather than become an error.
    #[test]
    fn a_provider_without_a_price_list_falls_back_to_its_wire() {
        let providers = Config::from_yaml(&sample(), "test")
            .unwrap()
            .resolve(&opened())
            .unwrap();
        assert!(providers.iter().all(|p| p.price_list == "anthropic"));
    }

    /// A provider that carries a credential *and* accepts the caller's.
    ///
    /// Whether the org key is in play is then a property of the credential
    /// field rather than of the rest of the document, which is what makes
    /// clearing one secret a usable switch. The three tests below are its two
    /// positions and the halfway house.
    fn optional_key(credential: Option<&str>) -> String {
        format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    allow_client_credential: true
    {credential}
    models: ["claude-*"]
"#,
            credential = match credential {
                Some(sealed) => format!("credential: {{kind: api_key, key: {sealed}}}"),
                None => String::new(),
            },
        )
    }

    #[test]
    fn a_key_that_is_present_is_the_fallback_for_callers_who_bring_none() {
        let providers = Config::from_yaml(&optional_key(Some(&sealed("sk-org"))), "test")
            .unwrap()
            .resolve(&opened())
            .unwrap();
        assert_eq!(
            providers[0].credential,
            Credential::ApiKey("sk-org".to_string())
        );
    }

    #[test]
    fn taking_the_key_away_turns_the_provider_subscription_only() {
        // Not a load failure: an absent credential is how the org account is
        // switched off, and the gateway has the caller's own to fall back on.
        let providers = Config::from_yaml(&optional_key(None), "test")
            .unwrap()
            .resolve(&opened())
            .expect("an absent credential is a policy, not a broken configuration");
        assert_eq!(providers[0].credential, Credential::None);
        assert!(
            !providers[0].credential_absent,
            "a provider that accepts the caller's credential is not unavailable without \
             one of its own -- refusing subscription callers is exactly what clearing \
             the key was meant to allow"
        );
    }

    #[test]
    fn a_blank_key_counts_as_taking_it_away() {
        // Sealing an empty string is what a UI that clears a field by saving it
        // blank produces, and it must not resolve to an empty `x-api-key` that
        // only fails at the upstream.
        for blank in ["", "   "] {
            let providers = Config::from_yaml(&optional_key(Some(&sealed(blank))), "test")
                .unwrap()
                .resolve(&opened())
                .expect("a blank key is an absent key");
            assert_eq!(
                providers[0].credential,
                Credential::None,
                "blank value {blank:?} became a credential"
            );
        }
    }

    #[test]
    fn a_bedrock_api_key_is_accepted_and_needs_no_signing_credential() {
        let yaml = format!(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {{kind: bedrock_bearer, token: {token}}}
    models: ["claude-*"]
"#,
            token = sealed("bedrock-api-key"),
        );
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&opened())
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
    fn a_bedrock_bearer_token_never_appears_in_debug() {
        let yaml = format!(
            r#"
providers:
  - {{id: b, wire: anthropic_messages, transport: bedrock, region: us-east-1,
     credential: {{kind: bedrock_bearer, token: {token}}}}}
"#,
            token = sealed("super-secret-bedrock-key"),
        );
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&opened())
            .unwrap();
        let rendered = format!("{providers:?}");
        assert!(!rendered.contains("super-secret-bedrock-key"), "{rendered}");
    }

    // ---- Sealed credentials -------------------------------------------
    //
    // The control-plane spelling of everything the `*_env` tests above
    // assert. The two paths overlap on purpose while YAML survives: these
    // outlive it.

    /// Seal `plaintext` for the test org, so a fixture reads as a credential
    /// rather than as forty characters of hex.
    fn sealed(plaintext: &str) -> String {
        let s = sealing_key().seal(plaintext, TEST_ORG).unwrap();
        format!(
            "{{nonce: \"{}\", ciphertext: \"{}\", key_version: {}}}",
            s.nonce, s.ciphertext, s.key_version
        )
    }

    fn http_with_sealed(kind: &str, body: &str) -> String {
        format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    credential: {{kind: {kind}, {body}}}
    models: ["claude-*"]
"#
        )
    }

    /// The opener every snapshot reader shares, tested where it lives.
    ///
    /// It was three closures -- the gateway's reconcile, the publishing CLI and
    /// the classify worker -- asserting the same two properties in one of the
    /// three places. Both halves are load-bearing: the AAD is what stops a
    /// credential row being lifted between tenants, and `Failed` rather than
    /// `Absent` is what stops `optional` excusing a wrong master key.
    ///
    /// It had a third property until R5 -- it refused a provider that named an
    /// environment variable -- and the deletion of the fields that could name
    /// one is the stronger form of that refusal. There is no longer a document
    /// this function can be handed that would read the process environment.
    #[test]
    fn the_snapshot_opener_refuses_material_it_cannot_authenticate() {
        let key = sealing_key();
        let material = key.seal("secret", TEST_ORG).expect("seals");

        assert_eq!(
            snapshot_opener(&key, TEST_ORG)(&material),
            Ok("secret".to_string())
        );

        let Err(OpenError::Failed(_)) = snapshot_opener(&key, "org_beta")(&material) else {
            panic!(
                "another organization's AAD must not open this, and a credential that will \
                 not open is a deployment fault rather than an absence"
            );
        };
    }

    #[test]
    fn a_sealed_api_key_resolves_to_the_material_it_carries() {
        let yaml = http_with_sealed("api_key", &format!("key: {}", sealed("sk-sealed")));
        let providers = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("resolves");
        assert_eq!(
            providers[0].credential,
            Credential::ApiKey("sk-sealed".into())
        );
        assert!(!providers[0].credential_absent);
    }

    /// The tenancy guarantee the crypto contributes, asserted where it is
    /// actually consumed: one org's config cannot be opened with another org's
    /// AAD, so a snapshot lifted between rows fails to load rather than
    /// quietly billing the wrong account.
    #[test]
    fn a_credential_sealed_for_one_org_does_not_resolve_under_another() {
        let yaml = http_with_sealed("api_key", &format!("key: {}", sealed("sk-sealed")));
        let err = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), "org_someone_else"))
            .expect_err("the AAD is the org id");
        assert!(
            matches!(err, ConfigError::CredentialUnavailable { ref provider, .. }
                if provider == "anthropic"),
            "{err:?}"
        );
    }

    /// The polarity that matters most. `optional` tolerates a credential that
    /// was never set; it must never tolerate one that is set and will not
    /// open, because that is a deployment fault — a wrong master key, a
    /// truncated column — and degrading past it would route traffic to
    /// whichever provider the wire defaults to.
    #[test]
    fn optional_does_not_excuse_a_credential_that_will_not_open() {
        let yaml = format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    optional: true
    credential: {{kind: api_key, key: {}}}
    models: ["claude-*"]
"#,
            sealed("sk-sealed")
        );
        let err = Config::from_yaml(&yaml, "test")
            .unwrap()
            .resolve(&snapshot_opener(
                &crate::sealed::ConfigKey::from_hex(&"cc".repeat(32), 1).unwrap(),
                TEST_ORG,
            ))
            .expect_err("a key that does not decrypt is not a degradation");
        assert!(
            matches!(err, ConfigError::CredentialUnavailable { .. }),
            "{err:?}"
        );
    }

    /// The guards that were a run of `if`s over five fields are now arms over
    /// one, and they keep naming both what was found and what was wanted.
    #[test]
    fn a_sealed_credential_of_the_wrong_kind_is_refused_per_transport() {
        let bedrock_kind_on_http =
            http_with_sealed("bedrock_bearer", &format!("token: {}", sealed("t")));
        let err = Config::from_yaml(&bedrock_kind_on_http, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect_err("http does not sign");
        assert!(
            matches!(err, ConfigError::WrongCredentialKind { found, expected, .. }
                if found == "a Bedrock bearer token" && expected == "an API key"),
            "{err:?}"
        );

        let aws_on_http = http_with_sealed(
            "aws",
            &format!(
                "access_key: {}, secret_key: {}",
                sealed("AKIA"),
                sealed("secret")
            ),
        );
        let err = Config::from_yaml(&aws_on_http, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect_err("http does not sign");
        assert!(
            matches!(err, ConfigError::WrongCredentialKind { found, .. }
                if found == "an AWS access key"),
            "{err:?}"
        );

        let api_key_on_bedrock = format!(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {{kind: api_key, key: {}}}
    models: ["claude-*"]
"#,
            sealed("sk-a")
        );
        let err = Config::from_yaml(&api_key_on_bedrock, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect_err("bedrock takes a bearer token or a signing credential");
        assert!(
            matches!(err, ConfigError::WrongCredentialKind { found, expected, .. }
                if found == "an API key"
                    && expected == "a Bedrock bearer token, or an AWS access key"),
            "{err:?}"
        );
    }

    /// The half-set check the environment path needs has nowhere to fail here:
    /// an `aws` credential that names an access key without a secret key is
    /// not a value this enum can hold, so the config does not parse at all.
    #[test]
    fn a_half_set_aws_credential_is_not_representable() {
        let yaml = format!(
            r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {{kind: aws, access_key: {}}}
    models: ["claude-*"]
"#,
            sealed("AKIA")
        );
        assert!(
            Config::from_yaml(&yaml, "test").is_err(),
            "the enum has no arm with an access key and no secret key"
        );
    }

    #[test]
    fn a_sealed_aws_triple_resolves_with_and_without_a_session_token() {
        let two_legs = format!(
            "access_key: {}, secret_key: {}",
            sealed("AKIA"),
            sealed("secret")
        );
        let yaml = |body: &str| {
            format!(
                r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    credential: {{kind: aws, {body}}}
    models: ["claude-*"]
"#
            )
        };

        let providers = Config::from_yaml(&yaml(&two_legs), "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("resolves");
        assert_eq!(
            providers[0].credential,
            Credential::Aws {
                access_key: "AKIA".into(),
                secret_key: "secret".into(),
                session_token: None,
                region: "us-east-1".into(),
            }
        );

        let three = format!("{two_legs}, session_token: {}", sealed("session"));
        let providers = Config::from_yaml(&yaml(&three), "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("resolves");
        assert!(matches!(
            &providers[0].credential,
            Credential::Aws { session_token: Some(t), .. } if t == "session"
        ));
    }

    /// The `ModelSpec` hazard, closed for credentials.
    ///
    /// A misspelled `session_token` that deserialized to "no session token"
    /// would produce a credential that signs without one and fails upstream,
    /// with nothing in the config to point at. Refused at parse instead.
    #[test]
    fn a_misspelled_sealed_field_is_refused_rather_than_dropped() {
        let good = format!(
            "{{kind: aws, access_key: {}, secret_key: {}, session_token: {}}}",
            sealed("AKIA"),
            sealed("secret"),
            sealed("session")
        );
        serde_yaml::from_str::<SealedCredential>(&good).expect("the spelling it writes");

        let typo = good.replace("session_token:", "sesion_token:");
        assert!(
            serde_yaml::from_str::<SealedCredential>(&typo).is_err(),
            "a field this does not recognise is version skew, not a default"
        );
    }

    /// A document carrying a field this one has no place for is refused rather
    /// than having it dropped.
    ///
    /// `deny_unknown_fields`, and the `*_env` deletion is what made it
    /// necessary. A tenant who published `api_key_env:` would otherwise have it
    /// silently ignored and get a provider with no credential at all — an HTTP
    /// upstream called unauthenticated, for a 401 that says nothing about the
    /// real mistake. The variable is never read either way; what this buys is
    /// that the mistake is *named*.
    ///
    /// It generalizes past credentials, which is the better half: six fixtures
    /// in this repository still carried `default: true` for a field removed
    /// several milestones ago, and four harness scripts still wrote it. Nothing
    /// had noticed, because a dropped key looks exactly like a key nobody set.
    #[test]
    fn a_field_this_document_has_no_place_for_is_refused_rather_than_dropped() {
        let yaml = format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
    credential: {{kind: api_key, key: {}}}
    models: ["claude-*"]
"#,
            sealed("sk-from-the-control-plane")
        );
        let error = Config::from_yaml(&yaml, "test")
            .expect_err("a named variable is not a field of a published provider");
        assert!(
            format!("{error}").contains("api_key_env"),
            "the message has to name the field: {error}"
        );

        // And `routing:` is held to the same rule, where the cost of a dropped
        // key is a tuning field silently reverting to its seed.
        let error = Config::from_yaml(
            "providers: []\nrouting:\n  model_id: a\n  default_tier: t1\n  \
             switch_threshhold_usd: 3.0\n  tiers: []\n",
            "test",
        )
        .expect_err("a misspelled tuning field must not read as unset");
        assert!(
            format!("{error}").contains("switch_threshhold_usd"),
            "{error}"
        );
    }

    /// The generalization R1 introduces, stated as a test because routing has
    /// never seen it.
    ///
    /// While a Bedrock credential was three environment variables, an absent
    /// triple was indistinguishable from a typo in one of them, so `optional`
    /// could not apply and a bedrock provider could never be "configured,
    /// routable, and unusable". With one field it can, which means
    /// `ModelFacts.unavailable` can be true for bedrock for the first time.
    #[test]
    fn an_optional_bedrock_provider_may_have_no_credential_at_all() {
        let yaml = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    optional: true
    models: ["claude-*"]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect("optional says this deployment expects to run without it");
        assert_eq!(providers[0].credential, Credential::None);
        assert!(
            providers[0].credential_absent,
            "routable, and refused with a pointer at the fix"
        );
    }

    /// The other half of that: without `optional`, a bedrock provider with no
    /// credential is still the boot failure it has always been. `optional` is
    /// what separates a deployment that means it from a half-written config.
    #[test]
    fn a_bedrock_provider_without_optional_still_needs_a_credential() {
        let yaml = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-east-1
    models: ["claude-*"]
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&snapshot_opener(&sealing_key(), TEST_ORG))
            .expect_err("nothing said this was deliberate");
        assert!(
            matches!(err, ConfigError::WrongCredentialKind { found, .. }
                if found == "no credential"),
            "{err:?}"
        );
    }

    // ---- Provider types and the model catalog --------------------------
    //
    // docs/provider-types-and-catalog.md. `structural_opener()` throughout:
    // every catalog type in this pass is HTTP with no `allow_client_credential`
    // requirement forcing a real key, and Bedrock's own tests mark themselves
    // `optional` for the same reason -- these are about expansion, not about
    // the credential path already covered above.

    #[test]
    fn a_type_and_nothing_else_expands_to_every_catalog_model() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .expect("a bare type expands");
        let provider = &providers[0];
        assert_eq!(provider.wire, Wire::AnthropicMessages);
        assert_eq!(provider.base_url, "https://api.anthropic.com");
        assert_eq!(provider.billing, Billing::Subscription);
        assert!(provider.allow_client_credential);
        let names: Vec<&str> = provider.models.iter().map(|m| m.pattern()).collect();
        assert_eq!(
            names,
            vec![
                "claude-opus-5",
                "claude-sonnet-5",
                "claude-haiku-4-5",
                "claude-*"
            ],
            "no `models:` means every catalog model, in catalog order"
        );
    }

    #[test]
    fn a_typed_provider_that_also_states_wire_is_refused() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
    wire: openai_responses
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .expect_err("wire belongs to the type");
        match err {
            ConfigError::CatalogOwnedField {
                provider, field, ..
            } => {
                assert_eq!(provider, "anthropic");
                assert_eq!(field, "wire");
            }
            other => panic!("expected CatalogOwnedField, got {other:?}"),
        }
    }

    #[test]
    fn a_typed_providers_model_list_restricts_to_what_it_names() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5]
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .unwrap();
        assert_eq!(providers[0].models.len(), 1);
        assert_eq!(providers[0].models[0].pattern(), "claude-opus-5");
    }

    #[test]
    fn naming_a_model_the_type_does_not_serve_is_refused() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
    models: [gpt-5.2]
"#;
        let err = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .expect_err("gpt-5.2 is not in anthropic-subscription's catalog");
        assert!(
            matches!(&err, ConfigError::UnknownCatalogModel { model, .. } if model == "gpt-5.2"),
            "{err:?}"
        );
    }

    #[test]
    fn a_mapped_override_merges_onto_the_catalog_default_rather_than_replacing_it() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
    models:
      - id: claude-haiku-4-5
        supports_effort: true
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .unwrap();
        let haiku = &providers[0].models[0];
        let caps = haiku.capabilities();
        // Overridden explicitly.
        assert_eq!(caps.supports_effort, Some(true));
        // Left alone: the catalog's own restrictions for this model, not wiped
        // out by writing one field.
        assert_eq!(caps.supports_adaptive_thinking, Some(false));
        assert_eq!(caps.supports_mid_conversation_system, Some(false));
        assert_eq!(caps.max_input_tokens, Some(200_000));
        assert_eq!(haiku.upstream_template(), Some("claude-haiku-4-5"));
    }

    #[test]
    fn the_bare_namespace_goes_to_the_first_provider_by_position() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5]
  - id: anthropic-platform
    type: anthropic-platform
    models: [claude-opus-5]
"#;
        let (providers, aliases) = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve_with_aliases(&structural_opener())
            .unwrap();

        let alias = aliases
            .iter()
            .find(|a| a.id == "claude-opus-5")
            .expect("a generated alias for the winning name");
        assert_eq!(alias.options.len(), 1, "no fallback generated by default");
        assert_eq!(alias.options[0].model, "anthropic/claude-opus-5");

        let registry = Registry::build(providers).unwrap().with_aliases(&aliases);
        // The winner: bare and namespaced both resolve.
        assert!(registry
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .is_ok());
        assert!(registry
            .resolve("anthropic/claude-opus-5", Wire::AnthropicMessages)
            .is_ok());
        // The second provider of the same namespace-claiming type: reachable
        // namespaced, but the bare name is the first provider's alone.
        assert!(registry
            .resolve("anthropic-platform/claude-opus-5", Wire::AnthropicMessages)
            .is_ok());
        let bare = registry
            .resolve("claude-opus-5", Wire::AnthropicMessages)
            .expect("the winner's own resolution");
        assert_eq!(
            bare.provider_id, "anthropic",
            "position order: the first provider by position wins the bare name, \
             never the second"
        );
    }

    #[test]
    fn a_hand_written_alias_is_not_replaced_by_a_generated_one() {
        let yaml = r#"
providers:
  - id: opencode-go
    type: opencode-go
  - id: anthropic
    type: anthropic-subscription
    models: [claude-opus-5]

aliases:
  - id: claude-opus-5
    options:
      - model: opencode-go/glm-5.3
"#;
        let (_, aliases) = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve_with_aliases(&structural_opener())
            .unwrap();
        let matching: Vec<&Alias> = aliases.iter().filter(|a| a.id == "claude-opus-5").collect();
        assert_eq!(matching.len(), 1, "the hand-written entry, not a duplicate");
        assert_eq!(matching[0].options[0].model, "opencode-go/glm-5.3");
    }

    #[test]
    fn a_type_naming_an_unknown_model_id_on_a_bedrock_provider_still_needs_a_region() {
        // Bedrock's own catalog row has no `bare_namespace`, and `region:`
        // stays user-configured -- the one field the doc names alongside the
        // credential.
        let yaml = r#"
providers:
  - id: bedrock
    type: bedrock
    region: us-east-1
    optional: true
"#;
        let providers = Config::from_yaml(yaml, "test")
            .unwrap()
            .resolve(&structural_opener())
            .expect("region is user-configured, not catalog-owned");
        assert_eq!(providers[0].transport, Transport::Bedrock);
        assert_eq!(
            providers[0].base_url,
            "https://bedrock-runtime.us-east-1.amazonaws.com"
        );
        assert!(
            providers[0]
                .models
                .iter()
                .any(|m| m.pattern() == "bedrock-claude-opus-5"),
            "{:?}",
            providers[0].models
        );
    }

    #[test]
    fn every_field_the_catalog_owns_is_refused_the_same_way() {
        for (field, line) in [
            ("transport", "transport: bedrock"),
            ("base_url", "base_url: https://example.com"),
            ("billing", "billing: metered"),
            ("allow_client_credential", "allow_client_credential: true"),
            ("strip_path_prefix", "strip_path_prefix: /v1"),
        ] {
            let yaml = format!(
                "providers:\n  - id: anthropic\n    type: anthropic-subscription\n    {line}\n"
            );
            let err = Config::from_yaml(&yaml, "test")
                .unwrap()
                .resolve(&structural_opener())
                .unwrap_err();
            assert!(
                matches!(&err, ConfigError::CatalogOwnedField { field: f, .. } if *f == field),
                "{field}: {err:?}"
            );
        }
    }
}
