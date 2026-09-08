//! What a request cost, and when it is honest to say.
//!
//! The rates are ported file-compatible from
//! `tuneloop-enterprise/packages/core/src/pricing/models.json`, and the lookup
//! rules match its `priceFor`. Two products must not disagree about what a
//! token costs.
//!
//! Two things this refuses to do, both because LiteLLM's own code warns about
//! the first and our own captures forced the second:
//!
//! * **A missing model is not free.** LiteLLM's comment on their table says a
//!   missing entry makes `costOfUsage` return 0 and "the spend silently reads
//!   as free". Here an unknown model yields no figure and a reason, because a
//!   confident zero is worse than an absent number.
//! * **Subscription traffic has no per-token price at all.** A claude.ai plan
//!   bills against rolling quota, so any dollar figure for it would be an
//!   invention. Cost is absent and the reason says so; the quota is recorded
//!   instead.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Bump when the rates change, so stored costs can be recomputed.
pub const PRICE_TABLE_VERSION: &str = "2026-08-05.1";

const TABLE_JSON: &str = include_str!("../data/models.json");

/// Per-million-token rates in USD.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
    pub cache_read: f64,
}

fn table() -> &'static BTreeMap<String, BTreeMap<String, ModelPrice>> {
    static TABLE: std::sync::OnceLock<BTreeMap<String, BTreeMap<String, ModelPrice>>> =
        std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        // Non-provider keys (a leading `_comment`) are skipped by the typed
        // deserialise, so the file stays annotatable.
        let raw: BTreeMap<String, serde_json::Value> =
            serde_json::from_str(TABLE_JSON).unwrap_or_default();
        raw.into_iter()
            .filter(|(key, _)| !key.starts_with('_'))
            .filter_map(|(provider, models)| {
                serde_json::from_value(models)
                    .ok()
                    .map(|models| (provider, models))
            })
            .collect()
    })
}

/// A Bedrock id wraps a vendor's model: `[geo.]vendor.model[-vN[:K]]`.
///
/// Bedrock charges the vendor's own per-token rates, so unwrapping to
/// `anthropic` + `claude-...` is what makes one table serve both.
fn unwrap_bedrock(model: &str) -> Option<(&str, String)> {
    let trimmed = model
        .rsplit_once("-v")
        .and_then(|(head, tail)| {
            let numeric = tail.split(':').next().unwrap_or(tail);
            (!numeric.is_empty() && numeric.chars().all(|c| c.is_ascii_digit())).then_some(head)
        })
        .unwrap_or(model);

    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    Some((parts[parts.len() - 2], parts[parts.len() - 1].to_string()))
}

/// Strip a trailing date snapshot: `-20251001` or `@20251001`.
fn strip_date(model: &str) -> Option<&str> {
    let bytes = model.as_bytes();
    if bytes.len() < 9 {
        return None;
    }
    let (head, tail) = model.split_at(model.len() - 9);
    let mut chars = tail.chars();
    matches!(chars.next(), Some('-') | Some('@'))
        .then(|| chars.all(|c| c.is_ascii_digit()).then_some(head))
        .flatten()
}

/// Look up a price, tolerant of model-id drift.
///
/// Exact, then with a trailing date snapshot stripped, then longest matching
/// prefix — longest first so a specific variant wins over a shorter prefix of
/// itself, which is how `gpt-5.2-codex` avoids being priced as `gpt-5.2`.
pub fn price_for(upstream: &str, model: &str) -> Option<ModelPrice> {
    if upstream == "bedrock" {
        let (vendor, inner) = unwrap_bedrock(model)?;
        return price_for(vendor, &inner);
    }

    let by_provider = table().get(upstream)?;
    if let Some(price) = by_provider.get(model) {
        return Some(*price);
    }
    if let Some(price) = strip_date(model).and_then(|stripped| by_provider.get(stripped)) {
        return Some(*price);
    }

    let mut keys: Vec<&String> = by_provider.keys().collect();
    keys.sort_by_key(|key| std::cmp::Reverse(key.len()));
    keys.into_iter()
        .find(|key| model.starts_with(key.as_str()))
        .and_then(|key| by_provider.get(key))
        .copied()
}

/// Why a request carries no dollar figure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CostAbsent {
    /// The caller's own credential paid. A subscription bills against rolling
    /// quota, so there is no per-token price to apply.
    ClientCredential,
    /// No entry in the price table. Add the model rather than read this as free.
    UnknownModel,
    /// The upstream reported no usage, so there is nothing to price.
    UsageAbsent,
}

/// What a request cost, or why that cannot be said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cost {
    pub usd: Option<f64>,
    /// Which rates produced the figure, so it can be recomputed later.
    pub table_version: String,
    pub absent: Option<CostAbsent>,
}

impl Default for Cost {
    fn default() -> Self {
        Self {
            usd: None,
            table_version: PRICE_TABLE_VERSION.to_string(),
            absent: Some(CostAbsent::UsageAbsent),
        }
    }
}

impl Cost {
    fn absent(reason: CostAbsent) -> Self {
        Self {
            usd: None,
            table_version: PRICE_TABLE_VERSION.to_string(),
            absent: Some(reason),
        }
    }
}

/// The token counts a price applies to.
#[derive(Debug, Clone, Copy, Default)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_creation_total: u64,
    pub cache_creation_5m: u64,
    pub cache_creation_1h: u64,
}

/// Price one request.
///
/// `client_credential` short-circuits: a subscription turn has no per-token
/// price, and inventing one would make a dollar column that reads like a fact.
pub fn cost_of(
    upstream: &str,
    model: &str,
    tokens: Tokens,
    usage_reported: bool,
    client_credential: bool,
) -> Cost {
    if client_credential {
        return Cost::absent(CostAbsent::ClientCredential);
    }
    if !usage_reported {
        return Cost::absent(CostAbsent::UsageAbsent);
    }
    let Some(price) = price_for(upstream, model) else {
        return Cost::absent(CostAbsent::UnknownModel);
    };

    // Cache creation is reported both as a total and as a 5m/1h split. Trust
    // the split where it is present and attribute any remainder to 5m, so a
    // response that reports only the total still prices rather than vanishing.
    let split = tokens.cache_creation_5m + tokens.cache_creation_1h;
    let unattributed = tokens.cache_creation_total.saturating_sub(split);

    let per_million = |count: u64, rate: f64| (count as f64) * rate / 1_000_000.0;
    let usd = per_million(tokens.input, price.input)
        // Thinking tokens are a share of output, not an addition to it, so
        // they are already counted here.
        + per_million(tokens.output, price.output)
        + per_million(tokens.cache_read, price.cache_read)
        + per_million(tokens.cache_creation_5m + unattributed, price.cache_write_5m)
        + per_million(tokens.cache_creation_1h, price.cache_write_1h);

    Cost {
        usd: Some(usd),
        table_version: PRICE_TABLE_VERSION.to_string(),
        absent: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokens() -> Tokens {
        Tokens {
            input: 1_000_000,
            ..Default::default()
        }
    }

    #[test]
    fn the_table_loads_and_carries_the_models_we_route_to() {
        for model in ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"] {
            assert!(price_for("anthropic", model).is_some(), "{model}");
        }
        assert!(price_for("openai", "gpt-5.6").is_some());
    }

    #[test]
    fn a_dated_model_id_prices_as_its_base() {
        // Claude Code asks for the dated id; the table holds the base name.
        let dated = price_for("anthropic", "claude-haiku-4-5-20251001").unwrap();
        assert_eq!(dated, price_for("anthropic", "claude-haiku-4-5").unwrap());
    }

    #[test]
    fn a_bedrock_inference_profile_prices_as_the_vendor_model() {
        // Bedrock charges the vendor's rates, so the id unwraps to one.
        for id in [
            "us.anthropic.claude-haiku-4-5-20251001-v1:0",
            "global.anthropic.claude-opus-5",
            "anthropic.claude-sonnet-5",
        ] {
            assert!(price_for("bedrock", id).is_some(), "{id}");
        }
        assert_eq!(
            price_for("bedrock", "us.anthropic.claude-opus-5").unwrap(),
            price_for("anthropic", "claude-opus-5").unwrap(),
            "the same model must not cost differently for arriving via Bedrock"
        );
    }

    #[test]
    fn a_longer_key_wins_so_a_variant_is_not_priced_as_its_prefix() {
        // `gpt-5.2-pro` costs twelve times what `gpt-5.2` does, so falling back
        // to the shorter prefix would understate a pro turn by that much.
        let pro = price_for("openai", "gpt-5.2-pro-something").unwrap();
        assert_eq!(pro, price_for("openai", "gpt-5.2-pro").unwrap());
        assert_ne!(pro, price_for("openai", "gpt-5.2").unwrap());
    }

    #[test]
    fn rates_are_per_million_tokens() {
        let cost = cost_of("anthropic", "claude-opus-5", tokens(), true, false);
        // Opus 5 input is $5/MTok.
        assert!((cost.usd.unwrap() - 5.0).abs() < 1e-9, "{:?}", cost.usd);
        assert!(cost.absent.is_none());
    }

    #[test]
    fn the_cache_ttl_split_prices_at_different_rates() {
        // 1h writes cost 2x input, 5m 1.25x. Claude Code writes 1h, so
        // collapsing them would understate its cache cost by 60%.
        let write = |five: u64, hour: u64| {
            cost_of(
                "anthropic",
                "claude-opus-5",
                Tokens {
                    cache_creation_total: five + hour,
                    cache_creation_5m: five,
                    cache_creation_1h: hour,
                    ..Default::default()
                },
                true,
                false,
            )
            .usd
            .unwrap()
        };
        let five_only = write(1_000_000, 0);
        let hour_only = write(0, 1_000_000);
        assert!((five_only - 6.25).abs() < 1e-9, "{five_only}");
        assert!((hour_only - 10.0).abs() < 1e-9, "{hour_only}");
        assert!(hour_only > five_only);
    }

    #[test]
    fn an_unsplit_cache_write_still_prices_rather_than_vanishing() {
        let cost = cost_of(
            "anthropic",
            "claude-opus-5",
            Tokens {
                cache_creation_total: 1_000_000,
                ..Default::default()
            },
            true,
            false,
        );
        assert!((cost.usd.unwrap() - 6.25).abs() < 1e-9, "attributed to 5m");
    }

    #[test]
    fn a_subscription_turn_has_no_price_and_says_why() {
        // Not zero. A claude.ai plan bills against quota, so a dollar figure
        // would be an invention.
        let cost = cost_of("anthropic", "claude-opus-5", tokens(), true, true);
        assert_eq!(cost.usd, None);
        assert_eq!(cost.absent, Some(CostAbsent::ClientCredential));
    }

    #[test]
    fn an_unknown_model_is_absent_not_free() {
        // LiteLLM's own comment warns that a missing entry makes spend
        // "silently read as free". This is the guard against that.
        let cost = cost_of(
            "anthropic",
            "claude-something-unreleased",
            tokens(),
            true,
            false,
        );
        assert_eq!(cost.usd, None);
        assert_eq!(cost.absent, Some(CostAbsent::UnknownModel));
    }

    #[test]
    fn unreported_usage_is_absent_not_zero() {
        let cost = cost_of(
            "anthropic",
            "claude-opus-5",
            Tokens::default(),
            false,
            false,
        );
        assert_eq!(cost.usd, None);
        assert_eq!(cost.absent, Some(CostAbsent::UsageAbsent));
    }

    #[test]
    fn a_real_captured_turn_prices_sensibly() {
        // From a live session: heavy cache read, small fresh input, 1h writes.
        let cost = cost_of(
            "anthropic",
            "claude-opus-5",
            Tokens {
                input: 2,
                output: 992,
                cache_read: 48_658,
                cache_creation_total: 2_001,
                cache_creation_1h: 2_001,
                ..Default::default()
            },
            true,
            false,
        );
        let usd = cost.usd.unwrap();
        // input 2*5 + output 992*25 + read 48658*0.5 + write1h 2001*10, /1e6
        assert!((usd - 0.069149).abs() < 1e-6, "{usd}");
    }
}
