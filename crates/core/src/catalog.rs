//! The provider-type catalog: `docs/provider-types-and-catalog.md` §1.
//!
//! A provider used to be ten-odd fields spelled out by hand -- `wire`,
//! `transport`, `base_url`, `billing`, `price_list`, and a model list with
//! capability flags copied onto every entry. A [`ProviderType`] fixes all of
//! them, and `data/providers.json` holds what each type serves. What is left
//! for a person is a credential, a region for Bedrock, an instance name, and
//! which of the type's models to enable.
//!
//! **Model ids here are canonical, shared across types.** Bedrock's Opus is
//! `claude-opus-5` with the host's own name in `upstream_id`, not
//! `bedrock-claude-opus-5`. That is what lets the compiler see that two
//! providers serve the same model, and it is why capabilities are declared once
//! per model rather than once per provider: two entries for one model cannot
//! disagree about what it refuses if there is only one declaration.
//!
//! This module only *describes* the types. Turning an authored provider into a
//! [`crate::config::Provider`] is [`crate::compile`]'s job, because generating
//! aliases needs to see every provider at once.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;

use crate::capability::Capabilities;
use crate::config::{Billing, PriceRef, Transport, Wire};

const CATALOG_JSON: &str = include_str!("../data/providers.json");

/// A curated provider type. Every provider in an authored configuration names
/// one; a host this does not list is a new variant and a catalog entry, never
/// a hand-configured provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize)]
pub enum ProviderType {
    #[serde(rename = "anthropic-subscription")]
    AnthropicSubscription,
    #[serde(rename = "anthropic-platform")]
    AnthropicPlatform,
    #[serde(rename = "openai-subscription")]
    OpenaiSubscription,
    #[serde(rename = "openai-platform")]
    OpenaiPlatform,
    #[serde(rename = "opencode-go")]
    OpenCodeGo,
    #[serde(rename = "bedrock")]
    Bedrock,
    #[serde(rename = "fireworks")]
    Fireworks,
    #[serde(rename = "together")]
    Together,
    #[serde(rename = "gemini")]
    Gemini,
    #[serde(rename = "azure-foundry")]
    AzureFoundry,
    #[serde(rename = "typesafe")]
    Typesafe,
    #[serde(rename = "meta")]
    Meta,
}

impl ProviderType {
    /// Every type, for the control plane's type picker.
    pub const ALL: [ProviderType; 12] = [
        ProviderType::AnthropicSubscription,
        ProviderType::AnthropicPlatform,
        ProviderType::OpenaiSubscription,
        ProviderType::OpenaiPlatform,
        ProviderType::OpenCodeGo,
        ProviderType::Bedrock,
        ProviderType::Fireworks,
        ProviderType::Together,
        ProviderType::Gemini,
        ProviderType::AzureFoundry,
        ProviderType::Typesafe,
        ProviderType::Meta,
    ];

    /// The spelling in a document, and this type's key in `providers.json`.
    /// One method for both, and a test walks [`ProviderType::ALL`] through
    /// serde to hold the two together.
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderType::AnthropicSubscription => "anthropic-subscription",
            ProviderType::AnthropicPlatform => "anthropic-platform",
            ProviderType::OpenaiSubscription => "openai-subscription",
            ProviderType::OpenaiPlatform => "openai-platform",
            ProviderType::OpenCodeGo => "opencode-go",
            ProviderType::Bedrock => "bedrock",
            ProviderType::Fireworks => "fireworks",
            ProviderType::Together => "together",
            ProviderType::Gemini => "gemini",
            ProviderType::AzureFoundry => "azure-foundry",
            ProviderType::Typesafe => "typesafe",
            ProviderType::Meta => "meta",
        }
    }

    pub fn parse(name: &str) -> Option<ProviderType> {
        Self::ALL.into_iter().find(|t| t.as_str() == name)
    }

    /// What this type fixes. Every variant has an entry; a test holds that.
    pub fn spec(self) -> &'static TypeSpec {
        catalog()
            .types
            .get(self.as_str())
            .unwrap_or_else(|| panic!("providers.json has no entry for `{self}`"))
    }
}

impl std::fmt::Display for ProviderType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    #[serde(rename = "_comment", default)]
    _comment: String,
    /// Declarations shared by every type serving a model, keyed by its
    /// canonical id.
    models: BTreeMap<String, SharedModel>,
    types: BTreeMap<String, TypeSpec>,
}

/// What a model is, independent of who hosts it.
#[derive(Debug, Default, Deserialize)]
struct SharedModel {
    #[serde(default)]
    context_1m: Option<bool>,
    #[serde(flatten)]
    capabilities: Capabilities,
}

/// Everything one provider type fixes for every instance of it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TypeSpec {
    /// The default for a model that names no wire of its own.
    pub wire: Wire,
    /// Formats this host also serves each of its models over, at the same
    /// address and on the same key. See `ModelSpec::Mapped::other_wires`.
    #[serde(default)]
    other_wires: Vec<Wire>,
    #[serde(default)]
    pub transport: Transport,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub strip_path_prefix: Option<String>,
    /// `anthropic-beta` values this host refuses the whole request for. See
    /// `Provider::refused_betas`.
    #[serde(default)]
    pub refused_betas: Vec<String>,
    /// See `Provider::bearer_auth`.
    #[serde(default)]
    pub bearer_auth: bool,
    #[serde(default)]
    pub allow_client_credential: bool,
    pub billing: Billing,
    pub price_list: String,
    /// Whether an instance may publish with no credential and serve its
    /// models as unavailable, rather than refuse.
    #[serde(default)]
    pub optional: bool,
    /// Set on a type whose host is the customer's own resource rather than a
    /// fixed address: an instance must then name its `endpoint`, and
    /// `base_url` here is a template over it. See [`EndpointSpec`].
    #[serde(default)]
    pub endpoint: Option<EndpointSpec>,
    /// Whether an instance may name its own upstream id per model.
    ///
    /// For a host where the upstream name is one the customer chose: an Azure
    /// deployment is named by whoever created it, so `gpt-5.4` may be deployed
    /// as `gpt54-prod`. The catalog still says what the model *is*; the
    /// instance only says what its account calls it.
    #[serde(default)]
    pub custom_upstream_ids: bool,
    models: Vec<TypeModel>,
}

/// What an instance's `endpoint` must look like.
///
/// An `https://` origin -- no path, no query -- on one of `hosts`. The host
/// allowlist is what keeps a tenant-written field from pointing the gateway's
/// credentials at an address of the tenant's choosing: a typed provider only
/// ever reaches the vendor its type names.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndpointSpec {
    /// Host suffixes, each starting with `.`.
    pub hosts: Vec<String>,
    /// What the form shows, and what a refusal quotes.
    pub example: String,
}

/// One model as a type serves it: the host's name for it, and anything about it
/// that differs on this host.
#[derive(Debug, Deserialize)]
struct TypeModel {
    id: String,
    #[serde(default)]
    upstream_id: Option<String>,
    #[serde(default)]
    wire: Option<Wire>,
    /// In place of the type's `other_wires`, for a model the host does not
    /// serve over all of them. An empty list opts out.
    #[serde(default)]
    other_wires: Option<Vec<Wire>>,
    /// Where this model is served when not at the type's `base_url`, as a
    /// template over `{endpoint}`.
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    context_1m: Option<bool>,
    #[serde(default)]
    price: Option<PriceRef>,
    /// Overrides onto the shared declaration, field by field.
    #[serde(flatten)]
    capabilities: Capabilities,
}

/// A catalog model with the shared declaration and the type's overrides
/// merged, and every default filled in.
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogModel {
    pub id: String,
    pub upstream_id: String,
    /// `Some` only when it differs from the type's default wire.
    pub wire: Option<Wire>,
    /// The other formats it is served over, its own never among them.
    pub other_wires: Vec<Wire>,
    /// A template over `{endpoint}`; `None` is the type's.
    pub base_url: Option<String>,
    pub context_1m: bool,
    pub capabilities: Capabilities,
    /// As declared, if declared; `None` is {list: the type's, key: upstream id}.
    pub price: Option<PriceRef>,
}

impl TypeSpec {
    /// The ids this type serves, in catalog order.
    pub fn model_ids(&self) -> impl Iterator<Item = &str> {
        self.models.iter().map(|m| m.id.as_str())
    }

    /// The catalog id this type sends upstream as `upstream_id`, if any: how an
    /// untyped provider's hand-renamed entry (`bedrock-claude-opus-5` with
    /// `upstream_id: us.anthropic.claude-opus-5`) is recognised.
    pub fn model_by_upstream(&self, upstream_id: &str) -> Option<&str> {
        self.models
            .iter()
            .find(|m| m.upstream_id.as_deref().unwrap_or(&m.id) == upstream_id)
            .map(|m| m.id.as_str())
    }

    /// One of this type's models, merged, or `None` if it serves no such id.
    pub fn model(&self, id: &str) -> Option<CatalogModel> {
        let own = self.models.iter().find(|m| m.id == id)?;
        let shared = catalog().models.get(id);
        let base = shared.map(|s| s.capabilities.clone()).unwrap_or_default();
        let wire = own.wire.unwrap_or(self.wire);
        Some(CatalogModel {
            id: own.id.clone(),
            upstream_id: own.upstream_id.clone().unwrap_or_else(|| own.id.clone()),
            wire: own.wire.filter(|wire| *wire != self.wire),
            other_wires: own
                .other_wires
                .as_ref()
                .unwrap_or(&self.other_wires)
                .iter()
                .copied()
                .filter(|other| *other != wire)
                .collect(),
            base_url: own.base_url.clone(),
            context_1m: own
                .context_1m
                .or_else(|| shared.and_then(|s| s.context_1m))
                .unwrap_or(false),
            capabilities: base.overlaid(&own.capabilities),
            price: own.price.clone(),
        })
    }
}

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        // A malformed catalog is a build defect, not a runtime condition: the
        // file is compiled in, and a test parses it.
        serde_json::from_str(CATALOG_JSON).expect("data/providers.json parses")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::translate::Effort;
    use serde_json::Value;

    #[test]
    fn every_type_round_trips_through_serde_and_has_a_catalog_entry() {
        for ty in ProviderType::ALL {
            let parsed: ProviderType =
                serde_json::from_value(Value::String(ty.as_str().into())).unwrap();
            assert_eq!(parsed, ty);
            assert_eq!(ProviderType::parse(ty.as_str()), Some(ty));
            assert!(ty.spec().model_ids().count() > 0, "{ty} serves nothing");
        }
        assert_eq!(
            catalog().types.len(),
            ProviderType::ALL.len(),
            "an entry in providers.json that no variant names is unreachable"
        );
    }

    /// §5: two providers serving one model get one declaration. Haiku's
    /// restrictions are written once, under `models`, and every type that
    /// serves it inherits them.
    #[test]
    fn a_shared_declaration_reaches_every_type_serving_the_model() {
        for ty in [ProviderType::AnthropicSubscription, ProviderType::Bedrock] {
            let haiku = ty.spec().model("claude-haiku-4-5").unwrap();
            assert_eq!(haiku.capabilities.max_input_tokens, Some(200_000), "{ty}");
            assert_eq!(haiku.capabilities.supports_effort, Some(false), "{ty}");
        }
    }

    /// Qwen's chat template renders a `system` message only at the start
    /// (Fireworks, captured 2026-09-23: "jinja template rendering failed.
    /// System message must be at the beginning."), and Claude Code puts one
    /// mid-conversation on the turn that loads deferred tools. The template is
    /// the model's, not the host's, so it is declared once and both hosts
    /// inherit it -- OpenCode Go's 400 on the same bodies carried no message
    /// at all, but every one of them had the same mid-conversation `system`.
    #[test]
    fn qwen_declines_a_mid_conversation_system_on_every_host() {
        for ty in [ProviderType::OpenCodeGo, ProviderType::Fireworks] {
            let qwen = ty.spec().model("qwen3.8-max").unwrap();
            assert_eq!(
                qwen.capabilities.supports_mid_conversation_system,
                Some(false),
                "{ty}"
            );
        }
    }

    /// Gemini's OpenAI-compatible endpoint keeps only the *last* `system`
    /// message, wherever it sits, and drops every other one without an error:
    /// `[sysA, sysB, user]` and `[sysA, user, sysB]` count exactly the prompt
    /// tokens of `[sysB, user]`. Measured on all six models, 2026-10-14. Claude
    /// Code's harness appends a `<total_tokens>` note as a mid-conversation
    /// `system` every turn, so that note became the system instruction in place
    /// of Claude Code's own prompt -- and since the system instruction heads
    /// the prompt, every change in the count missed the whole cache. The
    /// endpoint's behaviour rather than one model's, so every model the type
    /// serves declines it, and a model added later fails here until measured.
    #[test]
    fn gemini_declines_a_mid_conversation_system_on_every_model() {
        let gemini = ProviderType::Gemini.spec();
        let ids: Vec<&str> = gemini.model_ids().collect();
        assert!(!ids.is_empty());
        for id in ids {
            let model = gemini.model(id).unwrap();
            assert_eq!(
                model.capabilities.supports_mid_conversation_system,
                Some(false),
                "{id}"
            );
        }
    }

    /// The per-type override is field by field: Bedrock's refusal of native
    /// structured output on Opus adds a restriction without erasing the shared
    /// `context_1m`.
    #[test]
    fn a_type_override_replaces_only_the_fields_it_states() {
        let direct = ProviderType::AnthropicPlatform
            .spec()
            .model("claude-opus-5")
            .unwrap();
        let bedrock = ProviderType::Bedrock.spec().model("claude-opus-5").unwrap();
        assert_eq!(direct.capabilities.supports_native_structured_output, None);
        assert_eq!(
            bedrock.capabilities.supports_native_structured_output,
            Some(false)
        );
        assert!(direct.context_1m && bedrock.context_1m);
        assert_eq!(bedrock.upstream_id, "us.anthropic.claude-opus-5");
        assert_eq!(direct.upstream_id, "claude-opus-5", "defaults to the id");
    }

    #[test]
    fn a_models_wire_is_recorded_only_where_it_differs_from_the_types() {
        let go = ProviderType::OpenCodeGo.spec();
        assert_eq!(go.model("deepseek-v4-pro").unwrap().wire, None);
        assert_eq!(
            go.model("glm-5.3").unwrap().wire,
            Some(Wire::OpenaiChatCompletions)
        );
        assert_eq!(
            go.model("gpt-5.6-luna").unwrap().wire,
            Some(Wire::OpenaiResponses)
        );
    }

    /// Both hosts answer every model on Messages as well as Responses, at the
    /// same address: their own docs point Claude Code straight at it. OpenCode
    /// Go serves each model over one format and 500s on the others.
    #[test]
    fn fireworks_and_meta_serve_each_model_over_messages_too() {
        for ty in [ProviderType::Fireworks, ProviderType::Meta] {
            let spec = ty.spec();
            for id in spec.model_ids() {
                assert_eq!(
                    spec.model(id).unwrap().other_wires,
                    [Wire::AnthropicMessages],
                    "{ty}/{id}"
                );
            }
        }
        let go = ProviderType::OpenCodeGo.spec();
        for id in go.model_ids() {
            assert!(
                go.model(id).unwrap().other_wires.is_empty(),
                "opencode-go/{id}"
            );
        }
    }

    /// A type's other wires reach each of its models, less the model's own;
    /// a model that names a list of its own -- an empty one, to opt out --
    /// gets that list instead.
    #[test]
    fn a_model_opts_out_of_its_types_other_wires_by_naming_its_own() {
        let spec: TypeSpec = serde_json::from_value(serde_json::json!({
            "wire": "openai_responses",
            "other_wires": ["anthropic_messages", "openai_chat_completions"],
            "billing": "metered",
            "price_list": "openai",
            "models": [
                {"id": "everywhere"},
                {"id": "responses-only", "other_wires": []},
                {"id": "chat-native", "wire": "openai_chat_completions"},
            ],
        }))
        .unwrap();
        assert_eq!(
            spec.model("everywhere").unwrap().other_wires,
            [Wire::AnthropicMessages, Wire::OpenaiChatCompletions]
        );
        assert!(spec.model("responses-only").unwrap().other_wires.is_empty());
        assert_eq!(
            spec.model("chat-native").unwrap().other_wires,
            [Wire::AnthropicMessages]
        );
    }

    /// A model's own URL is where its own wire is answered -- Azure serves
    /// Claude under `/anthropic` and everything else under `/openai` -- and
    /// nothing carries an address for any other.
    #[test]
    fn a_model_with_its_own_url_is_served_over_its_own_wire_alone() {
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            for id in spec.model_ids() {
                let model = spec.model(id).unwrap();
                assert!(
                    model.base_url.is_none() || model.other_wires.is_empty(),
                    "{ty}/{id} names its own URL and other wires"
                );
            }
        }
    }

    /// Bedrock runs no hosted search on any wire (2026-10-19, through the
    /// gateway): InvokeModel refuses Claude's server tool -- "tool type
    /// 'web_search_20250305' is not supported for this model", Haiku 4.5, and
    /// Anthropic's docs say so of Bedrock as a whole -- and runtime's /openai
    /// refuses Responses' for every model it serves: "Tool type 'web_search' is
    /// not supported" from Kimi K3 and both Groks, "web search is not
    /// supported for this request" from GPT. GLM 5.3 answers this account
    /// only with a 403, and is declared with the siblings it shares a host
    /// with. Declined, the tool is dropped and the model answers unsearched.
    #[test]
    fn bedrock_runs_no_hosted_search() {
        let bedrock = ProviderType::Bedrock.spec();
        for id in bedrock.model_ids() {
            assert_eq!(
                bedrock
                    .model(id)
                    .unwrap()
                    .capabilities
                    .supports_hosted_search,
                Some(false),
                "bedrock/{id}"
            );
        }
    }

    #[test]
    fn bedrock_serves_openai_models_over_responses_at_openai_prices() {
        let bedrock = ProviderType::Bedrock.spec();
        assert_eq!(bedrock.model("claude-opus-5").unwrap().wire, None);
        let gpt = bedrock.model("gpt-5.4").unwrap();
        assert_eq!(gpt.upstream_id, "us.openai.gpt-5.4");
        assert_eq!(gpt.wire, Some(Wire::OpenaiResponses));
        let price = gpt.price.unwrap();
        let (list, key) = (price.list.unwrap(), price.key.unwrap());
        assert!(crate::pricing::price_for(&list, &key).is_some());
    }

    /// Meta's Muse models take every rung but `none`, and `max` above `xhigh`
    /// -- a vocabulary neither OpenAI's nor Anthropic's, so it is written down
    /// rather than left to either default.
    /// A Claude model gets the client's thinking as the client wrote it, on
    /// every host: nothing is restated, and the body is not even parsed for
    /// it. A legacy budget the Claude 5 models refuse is the client's 400 to
    /// see, since restating it as an effort is the budget-as-ask
    /// normalization R12 rejected. A `block_binding` is the client's to send:
    /// one that rewrites its system prompt asks for it (opencode does, by
    /// model id), and one that does not, such as Claude Code, pays nothing for
    /// a field it does not need. The one restatement left is Haiku 4.5's,
    /// which refuses adaptive thinking outright.
    #[test]
    fn a_claude_model_gets_the_clients_thinking_as_sent() {
        let budget = serde_json::json!({
            "thinking": {"type": "enabled", "budget_tokens": 8192},
            "messages": [{"role": "user", "content": "hi"}],
        });
        let adaptive = serde_json::json!({
            "thinking": {"type": "adaptive"},
            "messages": [{"role": "user", "content": "hi"}],
        });
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            for own in &spec.models {
                if !own.id.starts_with("claude-") {
                    continue;
                }
                let model = spec.model(&own.id).unwrap();
                let caps = &model.capabilities;
                let mut bodies = vec![&budget];
                if caps.supports_adaptive_thinking != Some(false) {
                    bodies.push(&adaptive);
                }
                for body in bodies {
                    let bytes = serde_json::to_vec(body).unwrap();
                    assert!(
                        !caps.may_need_remedy(&bytes),
                        "{ty}/{} would parse {body}",
                        model.id
                    );
                    let plan = caps.plan(&crate::capability::Demands::of(body));
                    assert!(
                        plan.is_some_and(|plan| plan.is_empty()),
                        "{ty}/{} would rewrite {body}",
                        model.id
                    );
                }
            }
        }
    }

    /// Measured on each host's Messages endpoint, 2026-10-19, with Claude
    /// Code 2.1.303's WebSearch request (`max_uses: 8`): Meta runs the search
    /// without the cap and 400s with it ("web_search field `max_uses` is not
    /// supported"), on both models. Fireworks runs it as sent, Muse Spark Open
    /// included -- the same weights family on another host is another answer.
    #[test]
    fn meta_takes_web_search_without_its_cap() {
        let meta = ProviderType::Meta.spec();
        for id in meta.model_ids() {
            let caps = meta.model(id).unwrap().capabilities;
            assert_eq!(caps.supports_web_search_max_uses, Some(false), "meta/{id}");
            assert_eq!(caps.supports_hosted_search, None, "meta/{id} searches");
        }
        let fireworks = ProviderType::Fireworks.spec();
        for id in fireworks.model_ids() {
            assert_eq!(
                fireworks
                    .model(id)
                    .unwrap()
                    .capabilities
                    .supports_web_search_max_uses,
                None,
                "fireworks/{id}"
            );
        }
    }

    /// A translated request now carries a search across as the target wire's
    /// own, so a host that cannot run one answers it with a 400 where it used
    /// to answer without searching. Two hosts on that path are not measured
    /// yet -- no Azure credential to test with, and OpenCode Go's traffic is
    /// kept to what a change needs -- so they decline search until they are
    /// (2026-10-19). Azure's Claude models are left as Anthropic documents
    /// them: Foundry on Azure runs `web_search_20250305`.
    #[test]
    fn hosts_not_yet_measured_for_search_decline_it() {
        let azure = ProviderType::AzureFoundry.spec();
        for id in azure.model_ids() {
            let model = azure.model(id).unwrap();
            let expected = (model.wire == Some(Wire::OpenaiResponses)).then_some(false);
            assert_eq!(
                model.capabilities.supports_hosted_search, expected,
                "azure-foundry/{id}"
            );
        }
        let go = ProviderType::OpenCodeGo.spec();
        for id in go.model_ids() {
            assert_eq!(
                go.model(id).unwrap().capabilities.supports_hosted_search,
                Some(false),
                "opencode-go/{id}"
            );
        }
    }

    /// GLM 5.3 thinks on every request on Fireworks. Both models refuse `none`
    /// on both wires -- "GLM-5.3 is a thinking-only model; disabling thinking
    /// (reasoning_effort='none') is not supported." -- and take `minimal` on
    /// Responses and `low` to `max` on Messages (2026-10-19). Declared on
    /// Fireworks' entries, the host measured.
    #[test]
    fn fireworks_glm_takes_every_rung_but_none() {
        let fireworks = ProviderType::Fireworks.spec();
        for id in ["glm-5.3", "glm-5.3-flash"] {
            assert_eq!(
                fireworks
                    .model(id)
                    .unwrap()
                    .capabilities
                    .reasoning_effort_levels
                    .as_deref(),
                Some(
                    &[
                        Effort::Minimal,
                        Effort::Low,
                        Effort::Medium,
                        Effort::High,
                        Effort::XHigh,
                        Effort::Max
                    ][..]
                ),
                "fireworks/{id}"
            );
        }
    }

    /// Muse Spark Open on Fireworks' Messages endpoint ignores a
    /// mid-conversation `system` ("reply only in Portuguese" answered in
    /// English, 2 of 2, 2026-10-19) and follows the same words as a
    /// `<system-reminder>` user turn, which is the remedy's shape. Every other
    /// Fireworks and Meta model followed it as sent, Qwen 3.8 Max included,
    /// which keeps its shared declaration: its chat template refuses the turn
    /// elsewhere, and the remedy costs nothing here.
    #[test]
    fn muse_spark_open_takes_a_system_note_as_a_user_turn() {
        let fireworks = ProviderType::Fireworks.spec();
        let muse = fireworks.model("muse-spark-open").unwrap();
        assert_eq!(
            muse.capabilities.supports_mid_conversation_system,
            Some(false)
        );
        for id in ["deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash", "kimi-k3"] {
            assert_eq!(
                fireworks
                    .model(id)
                    .unwrap()
                    .capabilities
                    .supports_mid_conversation_system,
                None,
                "fireworks/{id}"
            );
        }
    }

    #[test]
    fn meta_serves_muse_over_responses_on_six_rungs() {
        let meta = ProviderType::parse("meta").expect("a type");
        let spec = meta.spec();
        assert_eq!(spec.wire, Wire::OpenaiResponses);
        assert_eq!(spec.base_url.as_deref(), Some("https://api.meta.ai"));
        assert_eq!(spec.billing, Billing::Metered);
        for id in ["muse-wonder-1.0", "muse-spark-1.3"] {
            let muse = spec.model(id).unwrap();
            assert!(muse.context_1m, "{id}");
            assert_eq!(
                muse.capabilities.reasoning_effort_levels.as_deref(),
                Some(
                    &[
                        Effort::Minimal,
                        Effort::Low,
                        Effort::Medium,
                        Effort::High,
                        Effort::XHigh,
                        Effort::Max
                    ][..]
                ),
                "{id}"
            );
        }
    }

    /// Muse Spark Open is Meta's open-weights release (816B-A42B). It keeps
    /// its own id rather than serving as `muse-spark-1.3` on a second host:
    /// nothing published says they are the same weights, and a shared id
    /// would let a fallback swap one for the other unannounced.
    ///
    /// Its card lists `low` to `xhigh` and says any other rung errors, but
    /// Fireworks measured otherwise (2026-10-15, one `pong` per rung on
    /// Responses): `minimal` and `max` answer 200, and only `none` is refused
    /// -- "Muse Spark is a reasoning model; disabling thinking
    /// (reasoning_effort='none') is not supported." That is the host's
    /// answer, not the card's, so it is declared on Fireworks' entry.
    #[test]
    fn fireworks_serves_muse_spark_open_on_every_rung_but_none() {
        let fireworks = ProviderType::Fireworks.spec();
        let muse = fireworks.model("muse-spark-open").unwrap();
        assert_eq!(
            muse.upstream_id,
            "accounts/fireworks/models/muse-spark-open"
        );
        assert_eq!(muse.wire, None);
        assert!(muse.context_1m);
        assert_eq!(
            muse.capabilities.reasoning_effort_levels.as_deref(),
            Some(
                &[
                    Effort::Minimal,
                    Effort::Low,
                    Effort::Medium,
                    Effort::High,
                    Effort::XHigh,
                    Effort::Max
                ][..]
            )
        );
        assert!(!crate::catalog::catalog()
            .models
            .contains_key("muse-spark-open"));
        let price = crate::pricing::price_for("fireworks", "muse-spark-open").unwrap();
        assert_eq!(
            (price.input, price.cache_read, price.output),
            (1.25, 0.15, 4.25)
        );
    }

    /// DeepSeek V4.1 Flash 1017 is, in Fireworks' words, "a minor update to
    /// DeepSeek-V4.1-Flash" (Hugging Face `deepseek-ai/DeepSeek-V4.1-Flash-1017`).
    /// Fireworks still serves the original, so this keeps its own id beside
    /// `deepseek-v4.1-flash`: a shared id would let a fallback swap one
    /// checkpoint for the other unannounced.
    ///
    /// Nothing is declared from measurement. Measured on Fireworks' Responses
    /// wire on 2026-10-19: every rung from `none` to `max` answers 200,
    /// `text.format` comes back schema-valid, and a mid-conversation `system`
    /// is read (prompt tokens add up, and a secret word given in one comes
    /// back). Served over Messages too, it keeps its own reasoning, as every
    /// Fireworks model does.
    ///
    /// The price is checked in the raw file, not through `price_for`: without
    /// its own row the id prefix-matches `deepseek-v4.1-flash` and is priced
    /// at that rate. The two rates are equal today, so that would go unnoticed
    /// until either one changed.
    #[test]
    fn fireworks_serves_deepseek_v4_1_flash_1017_under_its_own_id() {
        let fireworks = ProviderType::Fireworks.spec();
        let flash = fireworks.model("deepseek-v4.1-flash-1017").unwrap();
        assert_eq!(
            flash.upstream_id,
            "accounts/fireworks/models/deepseek-v4p1-flash-1017"
        );
        assert_eq!(flash.wire, None);
        assert!(flash.context_1m);
        assert_eq!(
            flash.capabilities,
            Capabilities {
                verifies_thinking_signatures: Some(false),
                ..Capabilities::default()
            }
        );
        assert_eq!(
            fireworks.model("deepseek-v4.1-flash").unwrap().upstream_id,
            "accounts/fireworks/models/deepseek-v4p1-flash"
        );

        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = &prices["fireworks"][flash.price.unwrap().key.unwrap()];
        assert_eq!(
            (
                row["input"].as_f64(),
                row["cache_read"].as_f64(),
                row["output"].as_f64()
            ),
            (Some(0.3), Some(0.006), Some(1.2))
        );
    }

    /// `Capabilities` is flattened into each entry, and a flatten cannot deny
    /// unknown fields -- so a misspelled capability here would parse, declare
    /// nothing, and fail open. This walks the raw file instead. The known keys
    /// are checked against the struct too, by showing each one changes what
    /// deserializes, so the list cannot go stale in the permissive direction.
    #[test]
    fn every_key_in_the_catalog_is_one_something_reads() {
        const CAPABILITY_KEYS: [(&str, &str); 11] = [
            ("supports_adaptive_thinking", "false"),
            ("supports_hosted_search", "false"),
            ("supports_web_search_max_uses", "false"),
            ("supports_effort", "false"),
            ("supports_native_structured_output", "false"),
            ("supports_mid_conversation_system", "false"),
            ("reasoning_effort_levels", "[\"low\"]"),
            ("max_input_tokens", "1"),
            ("decisions", "\"openai\""),
            ("serves_traffic", "false"),
            ("verifies_thinking_signatures", "false"),
        ];
        for (key, value) in CAPABILITY_KEYS {
            let parsed: Capabilities =
                serde_json::from_str(&format!("{{\"{key}\": {value}}}")).unwrap();
            assert_ne!(
                parsed,
                Capabilities::default(),
                "`{key}` is not a capability"
            );
        }
        let capability = |k: &str| CAPABILITY_KEYS.iter().any(|(c, _)| *c == k);

        let raw: Value = serde_json::from_str(CATALOG_JSON).unwrap();
        for (id, model) in raw["models"].as_object().unwrap() {
            for key in model.as_object().unwrap().keys() {
                assert!(
                    key == "context_1m" || capability(key),
                    "models.{id}.{key} is read by nothing"
                );
            }
        }
        for (ty, spec) in raw["types"].as_object().unwrap() {
            for model in spec["models"].as_array().unwrap() {
                for key in model.as_object().unwrap().keys() {
                    assert!(
                        [
                            "id",
                            "upstream_id",
                            "wire",
                            "other_wires",
                            "base_url",
                            "context_1m",
                            "price"
                        ]
                        .contains(&key.as_str())
                            || capability(key),
                        "types.{ty}: {key} on {} is read by nothing",
                        model["id"]
                    );
                }
            }
        }
    }

    /// A shared declaration for a model no type serves is dead weight that
    /// reads like a fact.
    #[test]
    fn every_shared_declaration_is_for_a_model_some_type_serves() {
        for id in catalog().models.keys() {
            assert!(
                ProviderType::ALL
                    .iter()
                    .any(|ty| ty.spec().model(id).is_some()),
                "models.{id} is declared and served by no type"
            );
        }
    }

    /// Anthropic verifies every thinking-block signature, and the strip is what
    /// keeps a conversation that passed through another model from 400ing on
    /// Claude. Every other model served over Anthropic's wire says it does
    /// not, and keeps its own reasoning: OpenCode Go's doc says replayed
    /// history is safe there, and every Fireworks and Meta model took a
    /// thinking block signed empty, by the gateway and in Anthropic's shape
    /// alike (Messages, 2026-10-19). No Claude model anywhere says so.
    #[test]
    fn every_model_but_claude_on_anthropics_wire_keeps_its_own_reasoning() {
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            for id in spec.model_ids() {
                let model = spec.model(id).unwrap();
                let declared = model.capabilities.verifies_thinking_signatures;
                if id.starts_with("claude-") {
                    assert_ne!(declared, Some(false), "{ty}/{id}");
                } else if model.wire.unwrap_or(spec.wire) == Wire::AnthropicMessages
                    || model.other_wires.contains(&Wire::AnthropicMessages)
                {
                    assert_eq!(declared, Some(false), "{ty}/{id}");
                }
            }
        }
    }

    /// A model's own URL is filled in from `{endpoint}` and nothing else, and
    /// only on a type whose instances give one, where publish has checked it
    /// against the type's hosts. A placeholder the compiler does not fill
    /// would reach the snapshot as written; one filled from an unchecked field
    /// would let a tenant choose where the sealed credential goes.
    #[test]
    fn a_models_url_is_a_template_over_a_checked_endpoint_alone() {
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            for model in &spec.models {
                let Some(url) = &model.base_url else {
                    continue;
                };
                let rest = url.strip_prefix("{endpoint}").unwrap_or(url);
                assert!(
                    !rest.contains('{'),
                    "{ty}: {}'s base_url `{url}` has a placeholder only `{{endpoint}}` may be",
                    model.id
                );
                assert!(
                    !url.starts_with("{endpoint}") || spec.endpoint.is_some(),
                    "{ty}: {}'s base_url names an endpoint the type does not take",
                    model.id
                );
            }
        }
    }

    #[test]
    fn a_type_lists_each_model_once() {
        for ty in ProviderType::ALL {
            let mut seen = std::collections::HashSet::new();
            for id in ty.spec().model_ids() {
                assert!(seen.insert(id), "{ty} lists {id} twice");
            }
        }
    }
}
