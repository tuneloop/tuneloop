//! The provider-type catalog: `docs/provider-types-and-catalog.md`.
//!
//! Ten-plus manually maintained fields per provider (`wire`, `transport`,
//! `base_url`, `billing`, `price_list`, a hand-copied model list with capability
//! flags on each entry) become one [`ProviderType`] and a credential. Everything
//! [`CatalogEntry`] fixes is exactly what today's `Provider` document spells out by
//! hand — see [`crate::config::Provider`] — and [`ProviderType::Custom`] is the
//! escape hatch back to that: a type with no catalog entry, for a provider this
//! catalog does not know about.
//!
//! **This module never constructs a [`crate::config::Provider`].** Turning a
//! catalog type plus a user's credential and model selection into one is
//! `Config::expand_catalog`'s job, in `config.rs`, because that step also has to
//! see the *whole* provider list to assign bare namespaces (§3 of the doc) —
//! a question no single catalog entry can answer on its own.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;

use crate::capability::Capabilities;
use crate::config::{Billing, Transport, Wire};

const CATALOG_JSON: &str = include_str!("../data/providers.json");

/// A curated provider type.
///
/// [`ProviderType::Custom`] is not "in the catalog" — [`ProviderType::entry`]
/// answers `None` for it — and is not offered by [`ProviderType::ALL`], which is
/// the control plane's type-picker list. It is what an absent `type:` field parses
/// as, which is what makes every document written before this feature existed
/// parse exactly as it always did: see the doc's Migration Path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderType {
    AnthropicSubscription,
    AnthropicPlatform,
    OpenaiSubscription,
    OpenaiPlatform,
    /// `rename_all`'s own case-splitting would produce `open-code-go` (it treats
    /// `Code` and `Go` as separate words), which is not the doc's spelling.
    #[serde(rename = "opencode-go")]
    OpenCodeGo,
    Bedrock,
    #[default]
    Custom,
}

impl ProviderType {
    /// The catalog types, for the control plane's type picker. Deliberately
    /// excludes [`ProviderType::Custom`] — nobody picks "custom" from a dropdown,
    /// they simply don't pick a type at all and spell every field out by hand.
    pub const ALL: [ProviderType; 6] = [
        ProviderType::AnthropicSubscription,
        ProviderType::AnthropicPlatform,
        ProviderType::OpenaiSubscription,
        ProviderType::OpenaiPlatform,
        ProviderType::OpenCodeGo,
        ProviderType::Bedrock,
    ];

    /// The spelling used both in YAML/JSON (`type: anthropic-subscription`) and as
    /// this type's key in `data/providers.json`. Kept as one method rather than
    /// leaning on serde's `rename_all` alone, because the catalog file is looked
    /// up by this same string and the two must never drift — a test below walks
    /// [`ProviderType::ALL`] through serde and back to hold that.
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderType::AnthropicSubscription => "anthropic-subscription",
            ProviderType::AnthropicPlatform => "anthropic-platform",
            ProviderType::OpenaiSubscription => "openai-subscription",
            ProviderType::OpenaiPlatform => "openai-platform",
            ProviderType::OpenCodeGo => "opencode-go",
            ProviderType::Bedrock => "bedrock",
            ProviderType::Custom => "custom",
        }
    }

    /// This type's catalog row, or `None` for [`ProviderType::Custom`] — which has
    /// no row, by construction, rather than an empty one.
    pub fn entry(self) -> Option<&'static CatalogEntry> {
        if self == ProviderType::Custom {
            return None;
        }
        catalog().get(self.as_str())
    }
}

impl std::fmt::Display for ProviderType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One catalog row: everything a [`ProviderType`] fixes for every instance of it.
///
/// Field names and shape mirror `crate::config::Provider` deliberately — this is
/// what `Config::expand_catalog` copies onto an expanded `Provider` wholesale, so
/// a field here that meant something different there would be a silent
/// mistranslation on every provider of the type.
#[derive(Debug, Clone, Deserialize)]
pub struct CatalogEntry {
    pub wire: Wire,
    #[serde(default)]
    pub transport: Transport,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub strip_path_prefix: Option<String>,
    #[serde(default)]
    pub allow_client_credential: bool,
    #[serde(default)]
    pub billing: Billing,
    /// This type's default price list, for a model whose own `price.list` does
    /// not say. Absent falls through to `wire.price_list()`, same as
    /// `Provider::price_list` does today — see [`CatalogModel::price_list`].
    #[serde(default)]
    pub price_list: Option<String>,
    #[serde(default)]
    pub optional: bool,
    /// The bare model names and globs this type claims if an instance of it is
    /// the first, by position, among every provider in the document whose type
    /// claims the same name. Empty means this type is never bare-reachable —
    /// `opencode-go` and `bedrock`, by design: see the doc's §3 for why silent
    /// enumeration must not decide who gets billed.
    #[serde(default)]
    pub bare_namespace: Vec<String>,
    pub models: Vec<CatalogModel>,
}

/// One model row in a [`CatalogEntry`].
#[derive(Debug, Clone, Deserialize)]
pub struct CatalogModel {
    /// The catalog id: a concrete name, or a trailing-`*` glob. What a
    /// catalog-typed `Provider::models` entry names to select this row.
    pub id: String,
    pub upstream_id: String,
    #[serde(default)]
    pub context_1m: bool,
    #[serde(default)]
    pub price: Option<PriceRef>,
    /// Flattened, same as `crate::config::ModelSpec::Mapped` — one fact per line,
    /// and the same [`Capabilities`] type, so a catalog entry and a hand-written
    /// one can never define "what this model declines" two different ways.
    #[serde(flatten, default)]
    pub capabilities: Capabilities,
}

impl CatalogModel {
    /// The price list this model resolves against, absent an override.
    ///
    /// `price.list`, then the catalog entry's own `price_list`, then the wire's
    /// default — the same chain `Provider::price_list` resolves today, with one
    /// more link in front of it. See `pricing::price_for`.
    pub fn price_list(&self, entry: &CatalogEntry, wire: Wire) -> String {
        self.price
            .as_ref()
            .and_then(|p| p.list.clone())
            .or_else(|| entry.price_list.clone())
            .unwrap_or_else(|| wire.price_list().to_string())
    }

    /// The key to look up in that list. Defaults to `upstream_id`, because that is
    /// what a request actually sends upstream and therefore what a vendor's price
    /// table is keyed by — an override exists only for the cases `upstream_id`
    /// gets wrong, like Bedrock's wrapped id.
    pub fn price_key(&self) -> &str {
        self.price
            .as_ref()
            .and_then(|p| p.key.as_deref())
            .unwrap_or(&self.upstream_id)
    }
}

/// A model's price reference: which list, and which key in it. Both optional —
/// see [`CatalogModel::price_list`] and [`CatalogModel::price_key`] for what an
/// absent half defaults to. Most entries omit this struct entirely.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct PriceRef {
    #[serde(default)]
    pub list: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
}

fn catalog() -> &'static BTreeMap<String, CatalogEntry> {
    static CATALOG: OnceLock<BTreeMap<String, CatalogEntry>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        // Our own asset, not user input — a malformed catalog is a build-time
        // mistake and should fail loudly the moment anything touches it, the same
        // stance `no_speculative_field_parsing` takes on a wire field: a silent
        // `unwrap_or_default()` here would make `ProviderType::AnthropicSubscription`
        // quietly serve zero models instead of failing the first test that reads it.
        //
        // A leading `_comment` key is skipped rather than typed, the same
        // annotate-in-place convention `pricing::table` reads `data/models.json` with.
        let raw: BTreeMap<String, serde_json::Value> =
            serde_json::from_str(CATALOG_JSON).expect("data/providers.json must parse as JSON");
        raw.into_iter()
            .filter(|(key, _)| !key.starts_with('_'))
            .map(|(kind, entry)| {
                let entry: CatalogEntry = serde_json::from_value(entry)
                    .unwrap_or_else(|e| panic!("data/providers.json[{kind}]: {e}"));
                (kind, entry)
            })
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_catalog_type_has_a_row_and_custom_has_none() {
        for kind in ProviderType::ALL {
            assert!(kind.entry().is_some(), "{kind} has no catalog row");
        }
        assert!(ProviderType::Custom.entry().is_none());
    }

    /// The spelling `as_str` returns and the spelling serde parses from YAML must
    /// be the same string, or a `type:` field a person wrote and the key this
    /// module looks the catalog up by would silently disagree.
    #[test]
    fn as_str_round_trips_through_serde() {
        for kind in ProviderType::ALL {
            let parsed: ProviderType =
                serde_json::from_value(serde_json::Value::String(kind.as_str().to_string()))
                    .unwrap_or_else(|e| panic!("{}: {e}", kind.as_str()));
            assert_eq!(parsed, kind);
        }
    }

    /// Every catalog row resolves a price for every model it lists — the build-time
    /// guarantee the doc calls for ("Missing prices are a build error, not a
    /// silent zero"). Bedrock's wrapped upstream ids are the reason this cannot be
    /// "every `upstream_id` is a key in `data/models.json`" — several only resolve
    /// once `price.key` overrides them, which is exactly what this asserts against
    /// instead of assuming.
    ///
    /// A glob entry (`claude-*`, `*`) is skipped: it names no model on its own,
    /// only a pattern a real request name is captured into at resolve time, so
    /// there is nothing for `pricing::price_for` to look up until then — the same
    /// reason `ModelSpec::Bare`'s glob form declares no capabilities either.
    #[test]
    fn every_catalog_model_resolves_a_price() {
        for kind in ProviderType::ALL {
            let entry = kind.entry().expect("checked above");
            for model in entry.models.iter().filter(|m| !m.id.contains('*')) {
                let list = model.price_list(entry, entry.wire);
                let key = model.price_key();
                assert!(
                    crate::pricing::price_for(&list, key).is_some(),
                    "{}/{}: no price at ({list}, {key})",
                    kind.as_str(),
                    model.id
                );
            }
        }
    }

    #[test]
    fn a_bedrock_model_prices_at_the_vendors_own_key_not_the_wrapped_id() {
        let entry = ProviderType::Bedrock.entry().unwrap();
        let opus = entry
            .models
            .iter()
            .find(|m| m.id == "bedrock-claude-opus-5")
            .expect("bedrock-claude-opus-5 in the catalog");
        assert_eq!(opus.price_list(entry, entry.wire), "anthropic");
        assert_eq!(opus.price_key(), "claude-opus-5");
    }

    #[test]
    fn a_price_list_falls_back_to_the_wire_when_the_type_names_none() {
        // anthropic-subscription's models carry no `price` override at all, and
        // the catalog entry itself carries no `price_list` — so the chain's last
        // link, the wire's own default, is what actually answers here.
        let entry = ProviderType::AnthropicSubscription.entry().unwrap();
        assert_eq!(entry.price_list, None);
        let opus = entry
            .models
            .iter()
            .find(|m| m.id == "claude-opus-5")
            .unwrap();
        assert_eq!(opus.price_list(entry, entry.wire), "anthropic");
    }

    #[test]
    fn opencode_go_carries_its_own_price_list_not_the_wires() {
        let entry = ProviderType::OpenCodeGo.entry().unwrap();
        let glm = entry.models.iter().find(|m| m.id == "glm-5.3").unwrap();
        // The wire is anthropic_messages (whose default list is "anthropic"), and
        // opencode-go bills at its own rates regardless — the whole reason
        // `Provider::price_list` exists to override the wire in the first place.
        assert_eq!(glm.price_list(entry, entry.wire), "opencode-go");
    }
}
