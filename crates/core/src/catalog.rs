//! The provider-type catalog: `docs/internal/provider-types-and-catalog.md` §1.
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
use crate::config::{Billing, OtherWire, PriceRef, Transport, Wire};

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
    #[serde(rename = "moonshot")]
    Moonshot,
    #[serde(rename = "deepseek")]
    DeepSeek,
    #[serde(rename = "zai")]
    Zai,
    /// A gateway of the customer's own -- a LiteLLM proxy, an OpenRouter
    /// account -- whose address, key and model names are all theirs
    /// (docs/internal/custom-providers.md).
    ///
    /// Not a catalog type: it has no entry in `providers.json`, is not in
    /// [`ProviderType::ALL`], and [`ProviderType::parse`] does not return it.
    /// `compile` recognises its spelling before looking a type up, and builds
    /// it from what the author wrote. Its models declare no capabilities, so
    /// nothing reshapes their requests.
    #[serde(rename = "custom")]
    Custom,
}

impl ProviderType {
    /// Every catalog type, for the control plane's type picker.
    pub const ALL: [ProviderType; 15] = [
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
        ProviderType::Moonshot,
        ProviderType::DeepSeek,
        ProviderType::Zai,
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
            ProviderType::Moonshot => "moonshot",
            ProviderType::DeepSeek => "deepseek",
            ProviderType::Zai => "zai",
            ProviderType::Custom => "custom",
        }
    }

    /// A catalog type by its spelling. Never [`ProviderType::Custom`], which
    /// has no catalog entry to look up.
    pub fn parse(name: &str) -> Option<ProviderType> {
        Self::ALL.into_iter().find(|t| t.as_str() == name)
    }

    /// What this type fixes. Every catalog variant has an entry; a test holds
    /// that. Panics on [`ProviderType::Custom`], which fixes nothing.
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
pub struct TypeSpec {
    /// The default for a model that names no wire of its own.
    pub wire: Wire,
    /// Formats this host also serves each of its models over, on the same key,
    /// each at `base_url` unless the entry names its own. See
    /// `ModelSpec::Mapped::other_wires`.
    #[serde(default)]
    other_wires: Vec<OtherWire>,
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
    /// Capabilities shared by every model this host serves, user-added ones
    /// included (e.g. Gemini's mid-conversation system behaviour, Bedrock's
    /// refusal of hosted search, non-Anthropic Messages hosts not verifying
    /// Anthropic thinking signatures).
    #[serde(flatten)]
    pub capabilities: Capabilities,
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
    other_wires: Option<Vec<OtherWire>>,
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
    /// The other formats it is served over, its own never among them, each
    /// with its address if that is not the type's `base_url`.
    pub other_wires: Vec<OtherWire>,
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

    /// Every catalog model's id and the upstream id this type sends for it.
    pub fn model_upstreams(&self) -> BTreeMap<&str, &str> {
        self.models
            .iter()
            .map(|m| (m.id.as_str(), m.upstream_id.as_deref().unwrap_or(&m.id)))
            .collect()
    }

    /// Whether this type serves chat/generation traffic at all (false on a
    /// decision-only type like `typesafe`, which has no chat endpoint).
    pub fn serves_traffic(&self) -> bool {
        self.models
            .iter()
            .any(|m| !self.capabilities.overlaid(&m.capabilities).decision_only())
    }

    /// The formats a user-added model on this type may choose between, starting
    /// with the type's default wire, or empty when every model on this type
    /// takes the same primary wire.
    pub fn selectable_wires(&self) -> Vec<Wire> {
        let mut distinct = vec![self.wire];
        for candidate in [
            Wire::AnthropicMessages,
            Wire::OpenaiResponses,
            Wire::OpenaiChatCompletions,
        ] {
            if !distinct.contains(&candidate)
                && self
                    .models
                    .iter()
                    .any(|m| m.wire.unwrap_or(self.wire) == candidate)
            {
                distinct.push(candidate);
            }
        }
        if distinct.len() > 1 {
            distinct
        } else {
            Vec::new()
        }
    }

    /// The other formats this host also serves a model on when its primary wire
    /// is `wire` (`other_wires`, excluding `wire`).
    pub fn other_wires_for(&self, wire: Wire) -> Vec<OtherWire> {
        self.other_wires
            .iter()
            .filter(|other| other.wire() != wire)
            .cloned()
            .collect()
    }

    /// Host-level capabilities inherited by a user-added model on `ty` served
    /// over `wire`.
    pub fn host_capabilities(&self, ty: ProviderType, wire: Wire) -> Capabilities {
        let mut caps = self.capabilities.clone();
        match (ty, wire) {
            (ProviderType::OpenCodeGo, Wire::AnthropicMessages) => {
                caps.verifies_thinking_signatures = Some(false);
            }
            (ProviderType::AzureFoundry, Wire::OpenaiResponses) => {
                caps.supports_hosted_search = Some(false);
            }
            _ => {}
        }
        caps
    }

    /// Capabilities inherited by a user-added model `id` on `ty` over `wire`:
    /// any shared per-model capability facts in `providers.json` (`models[id]`),
    /// overlaid with the host's defaults.
    pub fn added_model_capabilities(&self, ty: ProviderType, id: &str, wire: Wire) -> Capabilities {
        let shared = catalog()
            .models
            .get(id)
            .map(|s| s.capabilities.clone())
            .unwrap_or_default();
        shared.overlaid(&self.host_capabilities(ty, wire))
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
                .filter(|other| other.wire() != wire)
                .cloned()
                .collect(),
            base_url: own.base_url.clone(),
            context_1m: own
                .context_1m
                .or_else(|| shared.and_then(|s| s.context_1m))
                .unwrap_or(false),
            capabilities: base
                .overlaid(&self.capabilities)
                .overlaid(&own.capabilities),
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

    /// Which wires a model is also served over, without where.
    fn other_wires_of(model: &CatalogModel) -> Vec<Wire> {
        model.other_wires.iter().map(OtherWire::wire).collect()
    }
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

    /// A compiled snapshot names `custom`, so the gateway reads it; nothing
    /// looks it up in the catalog, which has no entry for it.
    #[test]
    fn custom_reads_from_a_snapshot_and_is_no_catalog_type() {
        let parsed: ProviderType = serde_json::from_value(Value::String("custom".into())).unwrap();
        assert_eq!(parsed, ProviderType::Custom);
        assert_eq!(parsed.as_str(), "custom");
        assert_eq!(ProviderType::parse("custom"), None);
        assert!(!ProviderType::ALL.contains(&ProviderType::Custom));
        assert!(!catalog().types.contains_key("custom"));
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

    /// Gemini 4 Carbon and Hydrogen, measured directly on the OpenAI-compatible
    /// endpoint, 2026-11-12. `models.get` gives both a 1,048,576-token window.
    ///
    /// - `reasoning_effort_levels`: Carbon takes `none`, `low`, `medium` and
    ///   `high`; Hydrogen those and `xhigh`. `minimal` 400s on both ("Thinking
    ///   level MINIMAL is not supported for this model"), `xhigh` on Carbon,
    ///   and `max` is outside the endpoint's own enum. Both still report
    ///   thought tokens at `none`, as `gemini-3.8-flash` does.
    /// - `supports_mid_conversation_system: false`: `[A, B, u]` and
    ///   `[A, u, B]` counted exactly the prompt tokens of `[B, u]`, as on the
    ///   other models (`gemini_declines_a_mid_conversation_system_on_every_model`).
    /// - Nothing to declare: a solid blue PNG was read as "Blue", and a strict
    ///   `json_schema` came back schema-valid, on both.
    #[test]
    fn gemini_serves_carbon_and_hydrogen_on_their_own_ladders() {
        let gemini = ProviderType::Gemini.spec();
        let ladders = [
            (
                "gemini-4-carbon",
                vec![Effort::None, Effort::Low, Effort::Medium, Effort::High],
            ),
            (
                "gemini-4-hydrogen",
                vec![
                    Effort::None,
                    Effort::Low,
                    Effort::Medium,
                    Effort::High,
                    Effort::XHigh,
                ],
            ),
        ];
        for (id, ladder) in ladders {
            let model = gemini
                .model(id)
                .unwrap_or_else(|| panic!("gemini serves {id}"));
            assert_eq!(model.upstream_id, id);
            assert!(model.context_1m, "{id}");
            assert_eq!(
                model.capabilities,
                Capabilities {
                    reasoning_effort_levels: Some(ladder),
                    supports_mid_conversation_system: Some(false),
                    ..Capabilities::default()
                },
                "{id}"
            );
            assert_eq!(model.price, None, "{id} is priced under its own id");
        }
    }

    /// Gemini 4 Neon, measured directly on the OpenAI-compatible endpoint,
    /// 2026-11-18. `models.get` gives a 1,048,576-token window.
    ///
    /// - `reasoning_effort_levels`: `none`, `low`, `medium`, `high` and
    ///   `xhigh`, Hydrogen's ladder. `minimal` 400s ("Thinking level MINIMAL is
    ///   not supported for this model"), and `max` is outside the endpoint's
    ///   enum. It still reports thought tokens at `none`, as the others do.
    /// - `supports_mid_conversation_system: false`: `[A, B, u]` and
    ///   `[A, u, B]` counted exactly the prompt tokens of `[B, u]`.
    /// - Nothing to declare: a solid blue PNG was read as "Blue", and a strict
    ///   `json_schema` came back schema-valid.
    ///
    /// Priced at the rate supplied that day, which aistudio.google.com/docs/pricing
    /// gives flat across the whole window.
    #[test]
    fn gemini_serves_neon_on_hydrogens_ladder_at_its_own_rate() {
        let model = ProviderType::Gemini
            .spec()
            .model("gemini-4-neon")
            .expect("gemini serves gemini-4-neon");
        assert_eq!(model.upstream_id, "gemini-4-neon");
        assert!(model.context_1m);
        assert_eq!(
            model.capabilities,
            Capabilities {
                reasoning_effort_levels: Some(vec![
                    Effort::None,
                    Effort::Low,
                    Effort::Medium,
                    Effort::High,
                    Effort::XHigh,
                ]),
                supports_mid_conversation_system: Some(false),
                ..Capabilities::default()
            }
        );
        assert_eq!(model.price, None, "priced under its own id");

        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = &prices["gemini"]["gemini-4-neon"];
        let rates: Vec<Option<f64>> = [
            "input",
            "output",
            "cache_read",
            "cache_write_5m",
            "cache_write_1h",
        ]
        .iter()
        .map(|field| row[*field].as_f64())
        .collect();
        assert_eq!(
            rates,
            [Some(3.0), Some(15.0), Some(0.15), Some(0.0), Some(0.0)]
        );
    }

    /// Claude Fable 5.2 on each type that serves Fable 5.1, under the same
    /// upstream id shape (`us.` on Bedrock), and declared as 5.1 is there. On
    /// Anthropic's own two that is nothing: the model page
    /// (platform.claude.com/docs/en/models/fable-5-2/overview, read
    /// 2026-11-12) gives the same surface -- 1M context, adaptive thinking
    /// always on, text and image input.
    ///
    /// On Bedrock it was measured over InvokeModel, 2026-11-12, and declares
    /// only what every Bedrock model does (`bedrock_runs_no_hosted_search`).
    /// `output_config.format` was followed
    /// (`bedrock_serves_native_structured_output_on_every_claude_model`), and
    /// a mid-conversation `system` was read: the secret word came back.
    #[test]
    fn fable_5_2_is_served_wherever_fable_5_1_is_and_declared_the_same() {
        for ty in [
            ProviderType::AnthropicSubscription,
            ProviderType::AnthropicPlatform,
            ProviderType::Bedrock,
        ] {
            let spec = ty.spec();
            let previous = spec.model("claude-fable-5-1").unwrap();
            let fable = spec
                .model("claude-fable-5-2")
                .unwrap_or_else(|| panic!("{ty} serves claude-fable-5-2"));
            assert_eq!(
                fable.upstream_id,
                previous.upstream_id.replace("5-1", "5-2"),
                "{ty}"
            );
            assert!(fable.context_1m, "{ty}");
            assert_eq!(fable.price, None, "{ty}");
            assert_eq!(fable.capabilities, previous.capabilities, "{ty}");
        }
    }

    /// Fable 5.1's and 5.2's rates from their model pages, read 2026-11-12, and
    /// from the raw file. Both ids extend `claude-fable-5`, so without a row of
    /// its own each would be priced at Fable 5's: $10/$50 for 5.2, and for 5.1
    /// the right input and output but Fable 5's $1.00 cache read. Both read
    /// cache at 2.5% of input, not the table's usual 10%.
    #[test]
    fn fable_5_1_and_5_2_are_priced_from_rows_of_their_own() {
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = |id: &str| -> Vec<Option<f64>> {
            [
                "input",
                "output",
                "cache_read",
                "cache_write_5m",
                "cache_write_1h",
            ]
            .iter()
            .map(|field| prices["anthropic"][id][*field].as_f64())
            .collect()
        };
        assert_eq!(
            row("claude-fable-5-2"),
            [Some(8.0), Some(40.0), Some(0.2), Some(10.0), Some(16.0)]
        );
        assert_eq!(
            row("claude-fable-5-1"),
            [Some(10.0), Some(50.0), Some(0.25), Some(12.5), Some(20.0)]
        );
    }

    /// Every Claude model on Bedrock takes `output_config.format` over
    /// InvokeModel. Measured 2026-11-12 on Fable 5.2 and 5.1, Opus 5.5 and 5,
    /// Sonnet 5.5 and 5, and Haiku 5.5: each answered a strict schema with
    /// exactly its JSON, and counted about 211 more prompt tokens than the
    /// same prompt without it. The `false` they carried came from AWS's list
    /// of structured-output models, which stopped at Opus 4.6, and was never
    /// measured. A wrong `false` is not inert: structured output has no
    /// remedy, so routing passes the model over for every such request.
    #[test]
    fn bedrock_serves_native_structured_output_on_every_claude_model() {
        let bedrock = ProviderType::Bedrock.spec();
        let claude: Vec<&str> = bedrock
            .model_ids()
            .filter(|id| id.starts_with("claude-"))
            .collect();
        assert!(claude.contains(&"claude-haiku-5-5"));
        for id in claude {
            assert_ne!(
                bedrock
                    .model(id)
                    .unwrap()
                    .capabilities
                    .supports_native_structured_output,
                Some(false),
                "bedrock/{id}"
            );
        }
    }

    /// The per-type override is field by field: Bedrock's refusal of hosted
    /// search on Opus adds a restriction without erasing the shared
    /// `context_1m`.
    #[test]
    fn a_type_override_replaces_only_the_fields_it_states() {
        let direct = ProviderType::AnthropicPlatform
            .spec()
            .model("claude-opus-5")
            .unwrap();
        let bedrock = ProviderType::Bedrock.spec().model("claude-opus-5").unwrap();
        assert_eq!(direct.capabilities.supports_hosted_search, None);
        assert_eq!(bedrock.capabilities.supports_hosted_search, Some(false));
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
                let model = spec.model(id).unwrap();
                assert_eq!(
                    model.other_wires,
                    [OtherWire::Bare(Wire::AnthropicMessages)],
                    "{ty}/{id}: at the same address, so bare"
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
            other_wires_of(&spec.model("everywhere").unwrap()),
            [Wire::AnthropicMessages, Wire::OpenaiChatCompletions]
        );
        assert!(spec.model("responses-only").unwrap().other_wires.is_empty());
        assert_eq!(
            other_wires_of(&spec.model("chat-native").unwrap()),
            [Wire::AnthropicMessages]
        );
    }

    /// An entry carries its own address and nothing else's: one wire at a
    /// different prefix does not move its neighbour, and a model that names a
    /// list of its own brings that list's addresses with it.
    #[test]
    fn each_other_wire_keeps_its_own_address() {
        let spec: TypeSpec = serde_json::from_value(serde_json::json!({
            "wire": "openai_responses",
            "base_url": "https://host.test",
            "other_wires": [
                {"wire": "anthropic_messages", "base_url": "https://host.test/anthropic"},
                "openai_chat_completions"
            ],
            "billing": "metered",
            "price_list": "x",
            "models": [
                {"id": "everywhere"},
                {"id": "messages-elsewhere-only", "other_wires": [
                    {"wire": "anthropic_messages", "base_url": "https://other.test"}
                ]},
                {"id": "responses-only", "other_wires": []},
            ],
        }))
        .unwrap();
        let address = |model: &CatalogModel, wire: Wire| {
            model
                .other_wires
                .iter()
                .find(|other| other.wire() == wire)
                .map(|other| other.base_url().map(str::to_string))
        };
        let everywhere = spec.model("everywhere").unwrap();
        assert_eq!(
            address(&everywhere, Wire::AnthropicMessages),
            Some(Some("https://host.test/anthropic".to_string()))
        );
        assert_eq!(
            address(&everywhere, Wire::OpenaiChatCompletions),
            Some(None),
            "listed bare, so at the model's address"
        );
        let own = spec.model("messages-elsewhere-only").unwrap();
        assert_eq!(
            address(&own, Wire::AnthropicMessages),
            Some(Some("https://other.test".to_string()))
        );
        assert_eq!(address(&own, Wire::OpenaiChatCompletions), None);
        assert!(spec.model("responses-only").unwrap().other_wires.is_empty());
    }

    /// A model's own URL is where its own wire is answered -- Azure serves
    /// Claude under `/anthropic` and everything else under `/openai` -- so a
    /// model with one lists no other wires. A host that answers another wire
    /// elsewhere says so on that wire's entry in `other_wires` instead.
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
    /// Amazon Ergo 1.0 (2026-12-03) does run `web_search`, but only with
    /// `external_web_access: false`, which a translated search does not send
    /// (`bedrock_serves_amazon_ergo_over_responses_from_low_to_max`).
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

    /// Amazon Ergo 1.0, per its model card
    /// (docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html,
    /// read 2026-12-03): a 1M window, text in and out, on runtime's `/openai`
    /// as US and global profiles only, no in-region id. Runtime serves it
    /// Responses and chat completions; `/openai/v1/messages` answers 200
    /// `UnknownOperationException`, as a made-up path does.
    ///
    /// Measured over Responses, directly, `global.amazon.ergo-1.0` from
    /// us-east-1, 2026-12-03:
    ///
    /// - `reasoning_effort_levels`: `low` through `max` were taken; `none` and
    ///   `minimal` 400'd ("Supported values are: 'low', 'medium', 'high',
    ///   'xhigh', and 'max'"). The refusal names the model, so the ladder is
    ///   declared on the model.
    /// - `supports_vision: false`: a solid blue PNG 400'd, "does not support
    ///   image input". Text-only is the model's, on every host.
    /// - `supports_hosted_search: false`. Ergo runs Bedrock's `web_search`
    ///   (four `web_search_call`s and a cited answer), but only with
    ///   `external_web_access: false`. The plain `{"type": "web_search"}` that
    ///   Claude Code's search becomes in translation 403'd twice, "You don't
    ///   have access to the model". Declined, the tool is dropped and the turn
    ///   goes on, as on every Bedrock model (`bedrock_runs_no_hosted_search`).
    /// - Nothing to declare: `text.format` was followed (schema-valid JSON,
    ///   121 prompt tokens against 74 without it); a mid-conversation `system`
    ///   was read (the secret word came back, and `[A,u,B]` counted the same
    ///   468 tokens as `[A,B,u]`).
    /// - The cache holds across turns on Claude Code's shape (large
    ///   `instructions`, a `system` note every turn, a tool round trip): each
    ///   turn read the previous turn's whole prompt but four tokens, and
    ///   writes come back as `input_tokens_details.cache_write_tokens`.
    #[test]
    fn bedrock_serves_amazon_ergo_over_responses_from_low_to_max() {
        let ergo = ProviderType::Bedrock
            .spec()
            .model("amazon-ergo-1.0")
            .expect("bedrock serves amazon-ergo-1.0");
        assert_eq!(ergo.upstream_id, "global.amazon.ergo-1.0");
        assert_eq!(ergo.wire, Some(Wire::OpenaiResponses));
        assert!(ergo.other_wires.is_empty());
        assert!(ergo.context_1m);
        assert_eq!(
            ergo.capabilities,
            Capabilities {
                reasoning_effort_levels: Some(vec![
                    Effort::Low,
                    Effort::Medium,
                    Effort::High,
                    Effort::XHigh,
                    Effort::Max,
                ]),
                supports_vision: Some(false),
                supports_hosted_search: Some(false),
                ..Capabilities::default()
            }
        );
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

    /// DeepSeek V4.1 Flash 1214 is, in Fireworks' words, "an upgraded release
    /// building on DeepSeek-V4.1-Flash and DeepSeek-V4.1-Flash-1017" (Hugging
    /// Face `deepseek-ai/DeepSeek-V4.1-Flash-1214`, created on Fireworks
    /// 2026-12-14, 1,048,576-token window). Fireworks still serves both older
    /// checkpoints, so each keeps its own id.
    ///
    /// Nothing is declared from measurement. Measured on both of Fireworks'
    /// wires on 2026-12-15, directly: every rung from `none` to `max` answers
    /// 200; adaptive thinking, `output_config.effort` alone and with it, and
    /// `thinking: disabled` are all taken; `text.format` and
    /// `output_config.format` both come back schema-valid; a mid-conversation
    /// `system` is read (prompt tokens add up: 354, 164, 486 or 490, and a
    /// secret word comes back); a solid-colour image is named on both wires,
    /// in a `tool_result` too; thinking blocks signed `""` and with junk are
    /// read. Search is left as for every Fireworks model: Responses calls it
    /// and the account is not enabled, and Messages answered 400 "not
    /// supported on this endpoint" to Claude Code's own request, for the 1017
    /// and GLM 5.3 just the same.
    ///
    /// Half the 1017's rate, as Fireworks lists it (supplied 2026-12-15). The
    /// price is checked in the raw file, not through `price_for`: without its
    /// own row the id prefix-matches `deepseek-v4.1-flash` and is priced at
    /// twice its rate.
    #[test]
    fn fireworks_serves_deepseek_v4_1_flash_1214_under_its_own_id() {
        let fireworks = ProviderType::Fireworks.spec();
        let flash = fireworks.model("deepseek-v4.1-flash-1214").unwrap();
        assert_eq!(
            flash.upstream_id,
            "accounts/fireworks/models/deepseek-v4p1-flash-1214"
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
            fireworks
                .model("deepseek-v4.1-flash-1017")
                .unwrap()
                .upstream_id,
            "accounts/fireworks/models/deepseek-v4p1-flash-1017"
        );

        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = &prices["fireworks"][flash.price.unwrap().key.unwrap()];
        assert_eq!(
            (
                row["input"].as_f64(),
                row["cache_read"].as_f64(),
                row["output"].as_f64()
            ),
            (Some(0.15), Some(0.003), Some(0.6))
        );
    }

    /// Moonshot serves Kimi K3 and K3.1 Pro over Responses and over Messages
    /// from one host and one key, but at two prefixes (probed 2026-10-26,
    /// unauthenticated: `/v1/responses` and `/anthropic/v1/messages` answer
    /// 401, `/v1/messages` 404s). So the type's address is the bare host,
    /// which `/v1/responses` joins as the client sends it, and the Messages
    /// address is named beside it; `strip_path_prefix` would take `/v1` off
    /// the Messages path too.
    ///
    /// Both models have a 1M window and take `low`, `high` and `max`, as
    /// Moonshot documents them. The rates are Moonshot's, supplied 2026-10-26.
    ///
    /// Measured on both models, 2026-10-26, directly and through a gateway:
    ///
    /// - Declared: `verifies_thinking_signatures: false`. A thinking block
    ///   signed `""` and one signed with junk were both read, and the
    ///   conversation went on (Messages).
    /// - Nothing to declare: `thinking: adaptive` and `output_config.effort`
    ///   alone and together, `output_config.format` alone and with effort,
    ///   Anthropic's `web_search` server tool with and without `max_uses` and
    ///   with Claude Code's `User-Agent` (all Messages, 200); `text.format`
    ///   (Responses, 200); a `system` message before and after the first user
    ///   turn, both read (Responses); `low`, `high` and `max` on both wires.
    ///   Rungs outside those three were not sent: the gateway clamps to the
    ///   declared ones.
    #[test]
    fn moonshot_serves_kimi_over_responses_and_messages_at_two_addresses() {
        let moonshot = ProviderType::Moonshot.spec();
        assert_eq!(moonshot.wire, Wire::OpenaiResponses);
        assert_eq!(
            moonshot.base_url.as_deref(),
            Some("https://api.moonshot.ai")
        );
        assert_eq!(moonshot.strip_path_prefix, None);
        assert!(
            !moonshot.bearer_auth,
            "Messages took a fake x-api-key and a fake bearer alike (401 `Invalid Authentication`, \
             where no header at all is `Incorrect API key provided`)"
        );
        assert_eq!(
            moonshot.model_ids().collect::<Vec<_>>(),
            ["kimi-k3.1-pro", "kimi-k3"]
        );
        for id in moonshot.model_ids() {
            let model = moonshot.model(id).unwrap();
            assert_eq!(model.upstream_id, id, "{id}");
            assert_eq!(model.wire, None, "{id}");
            assert_eq!(
                model.other_wires,
                [OtherWire::At {
                    wire: Wire::AnthropicMessages,
                    base_url: "https://api.moonshot.ai/anthropic".into()
                }],
                "{id}"
            );
            assert!(model.context_1m, "{id}");
            // Exactly these two, so a third is a decision and not an accident:
            // see the measurements above for why nothing else is declared.
            assert_eq!(
                model.capabilities,
                Capabilities {
                    reasoning_effort_levels: Some(vec![Effort::Low, Effort::High, Effort::Max]),
                    verifies_thinking_signatures: Some(false),
                    ..Capabilities::default()
                },
                "{id}"
            );
        }
        // Only Moonshot, DeepSeek, z.ai and Gemini have a second address, so
        // no other type names one.
        for ty in ProviderType::ALL.into_iter().filter(|ty| {
            !matches!(
                ty,
                ProviderType::Moonshot
                    | ProviderType::DeepSeek
                    | ProviderType::Zai
                    | ProviderType::Gemini
            )
        }) {
            let spec = ty.spec();
            for id in spec.model_ids() {
                assert!(
                    spec.model(id)
                        .unwrap()
                        .other_wires
                        .iter()
                        .all(|other| other.base_url().is_none()),
                    "{ty}/{id}"
                );
            }
        }
    }

    /// Moonshot's two rows, read from the raw file: `kimi-k3.1-pro` extends
    /// `kimi-k3`, so without a row of its own `price_for` would price it at
    /// K3's rate and the catalog's every-entry-resolves test would pass.
    #[test]
    fn moonshot_prices_each_model_from_a_row_of_its_own() {
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = |id: &str| -> Vec<Option<f64>> {
            [
                "input",
                "output",
                "cache_read",
                "cache_write_5m",
                "cache_write_1h",
            ]
            .iter()
            .map(|field| prices["moonshot"][id][*field].as_f64())
            .collect()
        };
        assert_eq!(
            row("kimi-k3.1-pro"),
            [Some(2.0), Some(10.0), Some(0.2), Some(2.0), Some(4.0)]
        );
        assert_eq!(
            row("kimi-k3"),
            [Some(3.0), Some(15.0), Some(0.3), Some(3.0), Some(6.0)]
        );
        let moonshot = ProviderType::Moonshot.spec();
        for id in moonshot.model_ids() {
            let key = moonshot.model(id).unwrap().price.and_then(|p| p.key);
            assert_eq!(
                key.as_deref().unwrap_or(id),
                id,
                "{id} is priced under its own key"
            );
        }
    }

    /// DeepSeek's own platform serves `deepseek-flash`, an alias that DeepSeek
    /// moves to each new checkpoint. Since 2026-12-14 it is
    /// DeepSeek-V4.1-Flash-1214: the pricing page says "It is now served by
    /// DeepSeek-V4.1-Flash-1214", and `/v1/models` badges it `1214` (read
    /// 2026-12-15). DeepSeek names no pinned id for an older checkpoint. So the
    /// entry carries the id of the checkpoint behind the alias, the one
    /// Fireworks serves as `deepseek-v4.1-flash-1214`, and the compiler sees
    /// two hosts for one model. Until 2026-12-14 this entry was
    /// `deepseek-v4.1-flash-1017`, which the user identified on 2026-10-27. The
    /// next move of the alias makes this id wrong without any error, as that
    /// one did.
    ///
    /// The layout is Moonshot's: one host, one key, two prefixes. Measured
    /// 2026-10-27 with a key, since every path 401s without one, made-up paths
    /// included: `/v1/responses` and `/anthropic/v1/messages` answer, and
    /// `/v1/messages` is a 404. Messages takes `x-api-key` and a bearer alike.
    ///
    /// Measured on both wires again for 1214, 2026-12-15, directly. Each
    /// result matches the 1017's (2026-10-27) except where noted:
    ///
    /// - `reasoning_effort_levels`: `none`, `low`, `high` and `max`, the list
    ///   the user supplied for the 1017. `/v1/models` still lists `low`, `high`
    ///   and `max`. Every rung from `none` to `max` answers 200 on both wires
    ///   (the 1017 took only `low` to `max` on Messages), so the list narrows
    ///   what DeepSeek accepts and refuses nothing. `medium` rounds up to
    ///   `high`.
    /// - `supports_native_structured_output: false`. Messages answers 200 to
    ///   `output_config.format` and drops it: "Tell me about the capital of
    ///   France." came back as prose with 38 prompt tokens, schema or no
    ///   schema, with `effort` and without. Responses follows `text.format`
    ///   (schema-valid JSON, 98 prompt tokens against 38), but routing reads
    ///   the flag only from `output_config`, so it costs Responses traffic
    ///   nothing. The classifier does read it on Responses, so this model
    ///   cannot classify.
    /// - `verifies_thinking_signatures: false`. Thinking blocks signed with
    ///   `""` and with junk were both read, and the conversation went on.
    /// - Nothing to declare: `thinking: adaptive`, and `output_config.effort`
    ///   alone and with it; `thinking: disabled`; a mid-conversation `system`,
    ///   read on both wires (the secret word came back, and prompt tokens add
    ///   up: 354, 164, 486, 486); Anthropic's `web_search` with and without
    ///   `max_uses`, run on Messages; a solid-colour image, named on both
    ///   wires and inside a `tool_result` (`/v1/models` now lists `image`
    ///   input).
    /// - Left undeclared: Responses accepts `web_search` and does not run it.
    ///   It answered from memory. The flag covers every wire, so `false` would
    ///   also drop the search that works on Messages. Moonshot's Pro has the
    ///   same trade.
    #[test]
    fn deepseek_serves_flash_1214_over_responses_and_messages_at_two_addresses() {
        let deepseek = ProviderType::DeepSeek.spec();
        assert_eq!(deepseek.wire, Wire::OpenaiResponses);
        assert_eq!(
            deepseek.base_url.as_deref(),
            Some("https://api.deepseek.com")
        );
        assert_eq!(deepseek.strip_path_prefix, None);
        assert!(
            !deepseek.bearer_auth,
            "Messages answered a real key sent as x-api-key and as a bearer"
        );
        assert_eq!(deepseek.billing, Billing::Metered);
        assert_eq!(
            deepseek.model_ids().collect::<Vec<_>>(),
            ["deepseek-v4.1-flash-1214"]
        );
        let flash = deepseek.model("deepseek-v4.1-flash-1214").unwrap();
        assert_eq!(flash.upstream_id, "deepseek-flash");
        assert_eq!(flash.wire, None);
        assert_eq!(
            flash.other_wires,
            [OtherWire::At {
                wire: Wire::AnthropicMessages,
                base_url: "https://api.deepseek.com/anthropic".into()
            }]
        );
        assert!(flash.context_1m);
        assert_eq!(
            flash.capabilities,
            Capabilities {
                reasoning_effort_levels: Some(vec![
                    Effort::None,
                    Effort::Low,
                    Effort::High,
                    Effort::Max
                ]),
                supports_native_structured_output: Some(false),
                verifies_thinking_signatures: Some(false),
                ..Capabilities::default()
            }
        );
    }

    /// The peak rate, supplied by the user on 2026-10-27 for the 1017 and
    /// unchanged for the 1214: DeepSeek's pricing page (read 2026-12-15) lists
    /// `deepseek-flash` at $0.30 in, $0.006 cached, $1.20 out at peak, and half
    /// that off-peak. The table has no time dimension, so off-peak traffic is
    /// over-priced here and never under. Fireworks charges the off-peak rate
    /// for the 1214 around the clock.
    ///
    /// No write rate: over a three-turn conversation shaped like Claude
    /// Code's, Messages reported `cache_creation_input_tokens: 0` on every
    /// turn. It read 6,144 and then 6,272 tokens from cache, and reported the
    /// rest as `input_tokens` (1017, 2026-10-27). The 1214 did the same, at
    /// 13,312, 13,440 and 13,568 (2026-12-15). So a miss is billed as input,
    /// and the zero buckets fall back to input in `write_at`, as Fireworks' do.
    #[test]
    fn deepseek_prices_flash_at_the_peak_rate() {
        let deepseek = ProviderType::DeepSeek.spec();
        assert_eq!(deepseek.price_list, "deepseek");
        let key = deepseek
            .model("deepseek-v4.1-flash-1214")
            .unwrap()
            .price
            .and_then(|p| p.key);
        assert_eq!(
            key.as_deref(),
            Some("deepseek-v4.1-flash-1214"),
            "priced as the model it is, not under DeepSeek's alias"
        );
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row: Vec<Option<f64>> = [
            "input",
            "output",
            "cache_read",
            "cache_write_5m",
            "cache_write_1h",
        ]
        .iter()
        .map(|field| prices["deepseek"]["deepseek-v4.1-flash-1214"][*field].as_f64())
        .collect();
        assert_eq!(
            row,
            [Some(0.3), Some(1.2), Some(0.006), Some(0.0), Some(0.0)]
        );
    }

    /// z.ai, which makes GLM, serves GLM 5.3 and GLM 5.3 Flash over Responses
    /// at `api.z.ai/api/v1/responses` and over Messages at
    /// `api.z.ai/api/anthropic/v1/messages`. That is Moonshot's layout, one
    /// host, one key and two prefixes, under an `/api` root. The user supplied
    /// both addresses (2026-10-28). Without a key Messages answers 401, while
    /// Responses answers **200** with the failure in the body (`"code": 1001,
    /// "success": false`), as it does for a made-up path (`"404 NOT_FOUND"`).
    /// Messages refused a fake `x-api-key` and a fake bearer with the same
    /// "token expired or incorrect". With no header at all it says
    /// "Authentication parameter not received".
    ///
    /// Both models have a 1,048,576-token window and take `low`, `high` and
    /// `max`, as z.ai's `/api/v1/models` lists them and the user gave them.
    ///
    /// Measured on both models and both wires, 2026-10-28, directly:
    ///
    /// - `reasoning_effort_levels`: `low`, `high` and `max`. Every other rung,
    ///   `none` and `minimal` included, 400s on both wires: "This model always
    ///   engages in thinking and cannot be disabled; please use low, high, or
    ///   max". So `medium` rounds up to `high`, `xhigh` to `max` and `minimal`
    ///   to `low`. `none` is not rounded.
    /// - `supports_native_structured_output: false`. Messages answers 200 to
    ///   `output_config.format` and drops it: "Name a fruit." came back as
    ///   prose with 16 prompt tokens, schema or no schema. Responses follows
    ///   `text.format` with schema-valid JSON. As on DeepSeek, routing reads the
    ///   flag only from `output_config`, and neither model can classify.
    /// - `verifies_thinking_signatures: false`. Thinking blocks signed `""` and
    ///   with junk were both read, and the conversation went on.
    /// - Nothing to declare: `thinking: adaptive`, and `output_config.effort`
    ///   alone and with it; a mid-conversation `system`, read on both wires
    ///   (the secret word came back). `thinking: disabled` 400s with the
    ///   message above, but Claude Code sends no `thinking` for a gateway id,
    ///   and no remedy writes one where adaptive and effort are both taken.
    /// - Left undeclared: Messages accepts Anthropic's `web_search` with and
    ///   without `max_uses`, with Claude Code's `User-Agent`, `x-app` and search
    ///   beta, and never runs it. It reports `web_search_requests: 0`, and the
    ///   model says it cannot search. Responses runs `web_search`. The flag
    ///   covers every wire, so `false` would also drop the search that works.
    ///   This is DeepSeek's trade the other way round.
    /// - GLM 5.3's `supports_vision: false` is the model's, not z.ai's. See
    ///   `glm_5_3_cannot_see_an_image_on_any_host`.
    #[test]
    fn zai_serves_glm_over_responses_and_messages_at_two_addresses() {
        let zai = ProviderType::Zai.spec();
        assert_eq!(zai.wire, Wire::OpenaiResponses);
        assert_eq!(zai.base_url.as_deref(), Some("https://api.z.ai/api"));
        assert_eq!(zai.strip_path_prefix, None);
        assert!(
            !zai.bearer_auth,
            "Messages refused a fake x-api-key and a fake bearer alike"
        );
        assert_eq!(zai.billing, Billing::Metered);
        assert_eq!(
            zai.model_ids().collect::<Vec<_>>(),
            ["glm-5.3", "glm-5.3-flash"]
        );
        for id in zai.model_ids() {
            let model = zai.model(id).unwrap();
            assert_eq!(model.upstream_id, id, "{id}");
            assert_eq!(model.wire, None, "{id}");
            assert_eq!(
                model.other_wires,
                [OtherWire::At {
                    wire: Wire::AnthropicMessages,
                    base_url: "https://api.z.ai/api/anthropic".into()
                }],
                "{id}"
            );
            assert!(model.context_1m, "{id}");
            // Exactly these three, so a fourth is a decision and not an
            // accident. The shared `supports_vision` is held by its own test.
            assert_eq!(
                Capabilities {
                    supports_vision: None,
                    ..model.capabilities
                },
                Capabilities {
                    reasoning_effort_levels: Some(vec![Effort::Low, Effort::High, Effort::Max]),
                    supports_native_structured_output: Some(false),
                    verifies_thinking_signatures: Some(false),
                    ..Capabilities::default()
                },
                "{id}"
            );
        }
    }

    /// z.ai's rates, supplied by the user on 2026-10-28 and read here from the
    /// raw file: `glm-5.3-flash` extends `glm-5.3`, so without a row of its own
    /// `price_for` would price Flash at the full model's rate.
    ///
    /// Cache writes are free. Over a cached three-turn conversation, Messages
    /// never reported `cache_creation_input_tokens`. Both wires read 8,320
    /// tokens of system prompt back from turn 2 on, across wires too.
    #[test]
    fn zai_prices_each_glm_from_a_row_of_its_own() {
        assert_eq!(ProviderType::Zai.spec().price_list, "zai");
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = |id: &str| -> Vec<Option<f64>> {
            [
                "input",
                "output",
                "cache_read",
                "cache_write_5m",
                "cache_write_1h",
            ]
            .iter()
            .map(|field| prices["zai"][id][*field].as_f64())
            .collect()
        };
        assert_eq!(
            row("glm-5.3"),
            [Some(1.4), Some(4.4), Some(0.26), Some(0.0), Some(0.0)]
        );
        assert_eq!(
            row("glm-5.3-flash"),
            [Some(0.15), Some(0.5), Some(0.03), Some(0.0), Some(0.0)]
        );
    }

    /// GLM 5.3 is text-only. z.ai, which makes it, lists its
    /// `input_modalities` as `["text"]` and Flash's as `["text", "image"]`.
    /// Sent an 8x8 solid red PNG (2026-10-28), GLM 5.3 failed on every host
    /// and wire tried, but not the same way. Fireworks refuses it on both
    /// wires ("Invalid image or video input"). z.ai refuses nothing: Responses
    /// dropped the image (41 prompt tokens, "NO IMAGE"), and Messages counted
    /// 226 prompt tokens and answered "Green". Flash answered "Red" on all
    /// four. The failure belongs to the model, so it is declared once, every
    /// host inherits it, and Flash declares nothing.
    #[test]
    fn glm_5_3_cannot_see_an_image_on_any_host() {
        let mut hosts = Vec::new();
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            if let Some(glm) = spec.model("glm-5.3") {
                assert_eq!(glm.capabilities.supports_vision, Some(false), "{ty}");
                hosts.push(ty);
            }
            if let Some(flash) = spec.model("glm-5.3-flash") {
                assert_eq!(flash.capabilities.supports_vision, None, "{ty}");
            }
        }
        assert_eq!(
            hosts,
            [
                ProviderType::OpenCodeGo,
                ProviderType::Bedrock,
                ProviderType::Fireworks,
                ProviderType::Together,
                ProviderType::Zai
            ]
        );
    }

    /// Codex's auto-review reviewer asks for `codex-auto-review` when signed in
    /// with ChatGPT, and for `gpt-5.6-luna` when signed in with an API key
    /// (openai/codex `model-provider/src/provider.rs`, read 2026-10-28). So the
    /// id is the ChatGPT backend's, served on the subscription alone. OpenAI
    /// publishes no rate for it (developers.openai.com/api/docs/pricing, read
    /// the same day), and it is priced at nothing: the plan pays.
    #[test]
    fn codex_auto_review_is_served_on_the_openai_subscription_at_no_cost() {
        let subscription = ProviderType::OpenaiSubscription.spec();
        assert!(subscription.model("codex-auto-review").is_some());
        assert!(ProviderType::OpenaiPlatform
            .spec()
            .model("codex-auto-review")
            .is_none());
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row: Vec<Option<f64>> = [
            "input",
            "output",
            "cache_read",
            "cache_write_5m",
            "cache_write_1h",
        ]
        .iter()
        .map(|field| prices["openai"]["codex-auto-review"][*field].as_f64())
        .collect();
        assert_eq!(row, [Some(0.0); 5]);
    }

    /// GPT-6.2 Astra and Sol on both OpenAI types. Each `reasoning.effort` rung
    /// was sent to the Responses API on 2026-11-17: `low` through `max` were
    /// taken, and `none` and `minimal` 400'd on both ("Supported values are:
    /// 'low', 'medium', 'high', 'xhigh', and 'max'"). The refusal names the
    /// model, so the ladder is declared on the model rather than on the
    /// platform, and the subscription inherits it unmeasured. The 1M window
    /// is developers.openai.com/api/docs/models/gpt-6.2-{astra,sol}, read the
    /// same day: 1,050,000 tokens, as on gpt-6.1-sol.
    #[test]
    fn gpt_6_2_astra_and_sol_are_served_on_both_openai_types_from_low_to_max() {
        for ty in [
            ProviderType::OpenaiSubscription,
            ProviderType::OpenaiPlatform,
        ] {
            let spec = ty.spec();
            for id in ["gpt-6.2-astra", "gpt-6.2-sol"] {
                let model = spec.model(id).unwrap_or_else(|| panic!("{ty} serves {id}"));
                assert_eq!(model.upstream_id, id, "{ty}");
                assert!(model.context_1m, "{ty} {id}");
                assert_eq!(
                    model.capabilities,
                    Capabilities {
                        reasoning_effort_levels: Some(vec![
                            Effort::Low,
                            Effort::Medium,
                            Effort::High,
                            Effort::XHigh,
                            Effort::Max,
                        ]),
                        ..Capabilities::default()
                    },
                    "{ty} {id}"
                );
                assert_eq!(model.price, None, "{ty} {id} is priced under its own id");
            }
        }
    }

    /// Standard short-context rates from developers.openai.com/api/docs/pricing,
    /// read 2026-11-17, from the raw file. The 30-minute cache-write rate goes
    /// in both buckets, as on gpt-6.1-sol: an OpenAI write is always counted in
    /// the 5m bucket.
    #[test]
    fn openai_prices_gpt_6_2_astra_and_sol_from_rows_of_their_own() {
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        let row = |id: &str| -> Vec<Option<f64>> {
            [
                "input",
                "output",
                "cache_read",
                "cache_write_5m",
                "cache_write_1h",
            ]
            .iter()
            .map(|field| prices["openai"][id][*field].as_f64())
            .collect()
        };
        assert_eq!(
            row("gpt-6.2-astra"),
            [Some(8.0), Some(40.0), Some(0.4), Some(10.0), Some(10.0)]
        );
        assert_eq!(
            row("gpt-6.2-sol"),
            [Some(2.0), Some(10.0), Some(0.1), Some(2.5), Some(2.5)]
        );
    }

    /// Every entry is priced from a row of its own, not by prefix: an id that
    /// extends another's (`claude-opus-5-6`, `claude-opus-5`) with no row would
    /// quietly take that model's rate and still pass `every_catalog_model_is_priced`.
    #[test]
    fn every_entry_has_a_price_row_of_its_own() {
        // Priced as `gpt-5` until it is given a row.
        const BY_PREFIX: [&str; 1] = ["gpt-5.3-codex"];
        let prices: Value = serde_json::from_str(include_str!("../data/models.json")).unwrap();
        for ty in ProviderType::ALL {
            let spec = ty.spec();
            for id in spec.model_ids().filter(|id| !BY_PREFIX.contains(id)) {
                let model = spec.model(id).unwrap();
                let (list, key) = model.price.map_or((None, None), |p| (p.list, p.key));
                let list = list.unwrap_or_else(|| spec.price_list.clone());
                let key = key.unwrap_or_else(|| {
                    crate::pricing::bedrock_model_name(&model.upstream_id)
                        .filter(|_| ty == ProviderType::Bedrock)
                        .unwrap_or(model.upstream_id)
                });
                assert!(
                    prices[&list][&key].is_object(),
                    "{ty}/{id}: no `{key}` row under `{list}`"
                );
            }
        }
    }

    /// `Capabilities` is flattened into each entry, and a flatten cannot deny
    /// unknown fields -- so a misspelled capability here would parse, declare
    /// nothing, and fail open. This walks the raw file instead. The known keys
    /// are checked against the struct too, by showing each one changes what
    /// deserializes, so the list cannot go stale in the permissive direction.
    #[test]
    fn every_key_in_the_catalog_is_one_something_reads() {
        const CAPABILITY_KEYS: [(&str, &str); 12] = [
            ("supports_adaptive_thinking", "false"),
            ("supports_hosted_search", "false"),
            ("supports_web_search_max_uses", "false"),
            ("supports_vision", "false"),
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
            for key in spec.as_object().unwrap().keys() {
                assert!(
                    [
                        "wire",
                        "other_wires",
                        "transport",
                        "base_url",
                        "strip_path_prefix",
                        "refused_betas",
                        "bearer_auth",
                        "allow_client_credential",
                        "billing",
                        "price_list",
                        "optional",
                        "endpoint",
                        "custom_upstream_ids",
                        "models",
                    ]
                    .contains(&key.as_str())
                        || capability(key),
                    "types.{ty}.{key} is read by nothing"
                );
            }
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
                    || other_wires_of(&model).contains(&Wire::AnthropicMessages)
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

    #[test]
    fn host_capabilities_and_selectable_wires_cover_added_models() {
        let gemini = ProviderType::Gemini.spec();
        assert_eq!(
            gemini
                .host_capabilities(ProviderType::Gemini, Wire::OpenaiChatCompletions)
                .supports_mid_conversation_system,
            Some(false)
        );
        let bedrock = ProviderType::Bedrock.spec();
        assert_eq!(
            bedrock
                .host_capabilities(ProviderType::Bedrock, Wire::AnthropicMessages)
                .supports_hosted_search,
            Some(false)
        );
        for ty in [
            ProviderType::Fireworks,
            ProviderType::Moonshot,
            ProviderType::DeepSeek,
            ProviderType::Zai,
            ProviderType::Meta,
        ] {
            let caps = ty.spec().host_capabilities(ty, ty.spec().wire);
            assert_eq!(caps.verifies_thinking_signatures, Some(false), "{ty}");
        }
        assert_eq!(
            ProviderType::Meta
                .spec()
                .host_capabilities(ProviderType::Meta, Wire::OpenaiResponses)
                .supports_web_search_max_uses,
            Some(false)
        );
        let go = ProviderType::OpenCodeGo.spec();
        assert_eq!(
            go.host_capabilities(ProviderType::OpenCodeGo, Wire::AnthropicMessages)
                .verifies_thinking_signatures,
            Some(false)
        );
        assert_eq!(
            go.host_capabilities(ProviderType::OpenCodeGo, Wire::OpenaiResponses)
                .supports_hosted_search,
            Some(false)
        );
        let azure = ProviderType::AzureFoundry.spec();
        assert_eq!(
            azure
                .host_capabilities(ProviderType::AzureFoundry, Wire::OpenaiResponses)
                .supports_hosted_search,
            Some(false)
        );
        assert_eq!(
            azure
                .host_capabilities(ProviderType::AzureFoundry, Wire::AnthropicMessages)
                .supports_hosted_search,
            None
        );

        assert!(!ProviderType::Typesafe.spec().serves_traffic());
        assert!(ProviderType::AnthropicPlatform.spec().serves_traffic());
        assert!(ProviderType::AnthropicPlatform
            .spec()
            .selectable_wires()
            .is_empty());
        assert!(ProviderType::Gemini.spec().selectable_wires().is_empty());
        for ty in [
            ProviderType::Bedrock,
            ProviderType::AzureFoundry,
            ProviderType::OpenCodeGo,
        ] {
            let wires = ty.spec().selectable_wires();
            assert_eq!(wires[0], ty.spec().wire, "{ty}");
            assert_eq!(wires.len(), 3, "{ty}");
        }
    }
}
