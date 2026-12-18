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

/// How long a cache write is asked to live, which decides what it costs.
///
/// Anthropic prices the two differently (1.25x and 2x input); every other list
/// in the table carries one write rate in both columns, so there the choice
/// changes nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CacheTtl {
    /// Anthropic's default, for a breakpoint that names no TTL.
    #[default]
    FiveMinutes,
    /// `"ttl": "1h"` -- what Claude Code asks for on a subscription credential.
    OneHour,
}

impl CacheTtl {
    /// A breakpoint's lifetime as `cache::Anchors` reports it.
    pub fn from_ms(ttl_ms: u64) -> Self {
        if ttl_ms >= 60 * 60 * 1000 {
            CacheTtl::OneHour
        } else {
            CacheTtl::FiveMinutes
        }
    }
}

/// The three rates a routing decision prices one model at, with the write
/// already resolved to the TTL the request will carry to that model.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rates {
    /// What a token this model has not cached costs to send: see
    /// [`ModelPrice::write_at`].
    pub write: f64,
    pub read: f64,
    pub output: f64,
}

impl ModelPrice {
    /// What sending a token this model has not cached costs, per million, at
    /// this TTL: the price of a rebuild, and of every token a call appends.
    ///
    /// The write rate where the host charges one. A `0.0` write rate is what
    /// the table records for a host that bills no cache creation at all --
    /// Fireworks, the `-` rows of `opencode-go` -- and such a host bills the
    /// uncached prefix as ordinary input. [`cost_of`] never needs this: those
    /// hosts report no creation tokens for the zero to apply to. A rebuild is
    /// an estimate made before any usage exists, so it does.
    pub fn write_at(&self, ttl: CacheTtl) -> f64 {
        let write = match ttl {
            CacheTtl::FiveMinutes => self.cache_write_5m,
            CacheTtl::OneHour => self.cache_write_1h,
        };
        if write > 0.0 {
            write
        } else {
            self.input
        }
    }

    pub fn rates(&self, ttl: CacheTtl) -> Rates {
        Rates {
            write: self.write_at(ttl),
            read: self.cache_read,
            output: self.output,
        }
    }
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
/// The bare model name inside a Bedrock id.
///
/// `us.anthropic.claude-opus-5-v1:0` -> `claude-opus-5`, with the region
/// prefix, the vendor segment, the `-vN:M` revision and a trailing date
/// snapshot all removed. `None` for an id that names no model at all -- an
/// application inference profile ARN, whose id is opaque by design.
///
/// It lives here rather than in `bedrock.rs` because this is where the parsing
/// already was, and a second copy of "what does a Bedrock id name" is how the
/// price table and the capability checks would come to disagree about the same
/// string. Exported for [`crate::bedrock::betas_for`], which needs to compare a
/// resolved id against a model a beta is documented for.
pub fn bedrock_model_name(model: &str) -> Option<String> {
    let (_vendor, inner) = unwrap_bedrock(model)?;
    Some(strip_date(&inner).unwrap_or(&inner).to_string())
}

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
    /// No longer produced: a turn on the caller's own credential is now priced
    /// at list and marked `CostBasis::Notional` instead. Kept because rows
    /// written before that change still carry it, and reading them as anything
    /// else would misreport history.
    ClientCredential,
    /// No entry in the price table. Add the model rather than read this as free.
    UnknownModel,
    /// The upstream reported no usage, so there is nothing to price.
    UsageAbsent,
}

/// What a dollar figure on a request actually is.
///
/// A subscription provider bills a flat monthly fee, so no per-request invoice
/// exists -- but its limits are denominated in dollars and its credits burn
/// against published per-model rates, which makes the figure real consumption
/// rather than an estimate. Summing the two together gives a number that is
/// neither spend nor usage, so the record says which it is holding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CostBasis {
    /// Metered credit: this figure is money owed.
    Billed,
    /// A subscription: this figure is what the turn consumed of a plan already
    /// paid for. Nothing is invoiced for it.
    Notional,
}

/// What a request cost, or why that cannot be said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cost {
    pub usd: Option<f64>,
    /// Which rates produced the figure, so it can be recomputed later.
    pub table_version: String,
    pub absent: Option<CostAbsent>,
    /// What `usd` means. `None` exactly when `usd` is `None` -- a basis on a
    /// figure that does not exist would be a claim about nothing. Defaulted for
    /// spool entries written before the field existed.
    #[serde(default)]
    pub basis: Option<CostBasis>,
}

impl Default for Cost {
    fn default() -> Self {
        Self {
            usd: None,
            table_version: PRICE_TABLE_VERSION.to_string(),
            absent: Some(CostAbsent::UsageAbsent),
            basis: None,
        }
    }
}

impl Cost {
    pub fn absent(reason: CostAbsent) -> Self {
        Self {
            usd: None,
            table_version: PRICE_TABLE_VERSION.to_string(),
            absent: Some(reason),
            basis: None,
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

/// Look up a price for a model named alone, with no provider: what a
/// harness's transcript records (docs/internal/local-session-import.md, piece 4).
///
/// A Bedrock id names its vendor, so it is priced as [`price_for`] prices it.
/// Otherwise a leading `provider/` is dropped, and every list is searched by
/// [`price_for`]'s rules in its order: an exact id or one with its date
/// snapshot stripped, then, only if no list has that, the longest prefix. The
/// lists that answer at the first rule that finds one must agree on every
/// rate: an open model several hosts serve at different prices has no one
/// price, so it has none here.
pub fn price_of_model(model: &str) -> Option<ModelPrice> {
    if let Some(price) = unwrap_bedrock(model).and_then(|(vendor, inner)| price_for(vendor, &inner))
    {
        return Some(price);
    }
    let bare = model.rsplit_once('/').map_or(model, |(_, m)| m);
    let lists = table().values();
    let exact: Vec<ModelPrice> = lists
        .clone()
        .filter_map(|list| {
            list.get(bare)
                .or_else(|| strip_date(bare).and_then(|s| list.get(s)))
                .copied()
        })
        .collect();
    let found = if exact.is_empty() {
        let prefixed: Vec<(usize, ModelPrice)> = lists
            .filter_map(|list| {
                list.iter()
                    .filter(|(key, _)| bare.starts_with(key.as_str()))
                    .max_by_key(|(key, _)| key.len())
                    .map(|(key, price)| (key.len(), *price))
            })
            .collect();
        let longest = prefixed.iter().map(|(n, _)| *n).max().unwrap_or(0);
        prefixed
            .into_iter()
            .filter(|(n, _)| *n == longest)
            .map(|(_, price)| price)
            .collect()
    } else {
        exact
    };
    let first = *found.first()?;
    found.iter().all(|price| *price == first).then_some(first)
}

/// Price one request.
///
/// Neither `client_credential` nor `subscription` suppresses the figure; both
/// set the basis to `Notional` instead.
///
/// This reverses an earlier decision that a subscription turn should carry no
/// price, on the grounds that a dollar figure would be an invention. The
/// figure is not an invention: the tokens and the model are known and the list
/// rate is published, so it is a real statement of what the turn would cost at
/// API rates. Suppressing it made routing savings unmeasurable on exactly the
/// traffic we route -- comparing what ran against what `auto` would have
/// chosen needs both priced on the same scale (§9 M3).
///
/// What is true is that nobody was invoiced, and that is what `Notional`
/// records. `credential_mode` separately says whose credential paid, which is
/// how a claude.ai plan is told apart from our own flat-rate provider.
pub fn cost_of(
    upstream: &str,
    model: &str,
    tokens: Tokens,
    usage_reported: bool,
    client_credential: bool,
    subscription: bool,
) -> Cost {
    if !usage_reported {
        return Cost::absent(CostAbsent::UsageAbsent);
    }
    let Some(price) = price_for(upstream, model) else {
        return Cost::absent(CostAbsent::UnknownModel);
    };
    Cost {
        usd: Some(usd_at(&price, tokens)),
        table_version: PRICE_TABLE_VERSION.to_string(),
        absent: None,
        basis: Some(if subscription || client_credential {
            CostBasis::Notional
        } else {
            CostBasis::Billed
        }),
    }
}

/// `Cost::table_version` for a figure the upstream reported itself: a custom
/// provider's gateway says what the request cost (docs/internal/custom-providers.md),
/// and no table here can recompute it.
pub const REPORTED: &str = "reported";

/// `Cost::table_version` for a figure priced at rates the snapshot carries on
/// the model, rather than at the price table's.
pub const SNAPSHOT_RATES: &str = "snapshot";

/// A metered request at the cost its upstream reported.
///
/// Billed: it is what the gateway charged the key. Which the record keeps
/// apart from a figure priced here through `table_version`, not the basis,
/// because the basis says who pays and a spend total sums every billed row.
pub fn reported_cost(usd: f64) -> Cost {
    Cost {
        usd: Some(usd),
        table_version: REPORTED.to_string(),
        absent: None,
        basis: Some(CostBasis::Billed),
    }
}

/// A metered request priced at rates the model carries itself.
pub fn cost_at_rates(price: &ModelPrice, tokens: Tokens, usage_reported: bool) -> Cost {
    cost_at_rates_for(price, tokens, usage_reported, false)
}

/// A request priced at rates the model carries itself, under either a metered
/// (`Billed`) or subscription/forwarded-credential (`Notional`) basis.
pub fn cost_at_rates_for(
    price: &ModelPrice,
    tokens: Tokens,
    usage_reported: bool,
    notional: bool,
) -> Cost {
    if !usage_reported {
        return Cost::absent(CostAbsent::UsageAbsent);
    }
    Cost {
        usd: Some(usd_at(price, tokens)),
        table_version: SNAPSHOT_RATES.to_string(),
        absent: None,
        basis: Some(if notional {
            CostBasis::Notional
        } else {
            CostBasis::Billed
        }),
    }
}

/// What `tokens` cost at `price`, in USD.
pub fn usd_at(price: &ModelPrice, tokens: Tokens) -> f64 {
    // Cache creation is reported both as a total and as a 5m/1h split. Trust
    // the split where it is present and attribute any remainder to 5m, so a
    // response that reports only the total still prices rather than vanishing.
    let split = tokens.cache_creation_5m + tokens.cache_creation_1h;
    let unattributed = tokens.cache_creation_total.saturating_sub(split);

    let per_million = |count: u64, rate: f64| (count as f64) * rate / 1_000_000.0;
    per_million(tokens.input, price.input)
        // Thinking tokens are a share of output, not an addition to it, so
        // they are already counted here.
        + per_million(tokens.output, price.output)
        + per_million(tokens.cache_read, price.cache_read)
        + per_million(tokens.cache_creation_5m + unattributed, price.cache_write_5m)
        + per_million(tokens.cache_creation_1h, price.cache_write_1h)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A transcript names its model alone, with no provider beside it
    /// (docs/internal/local-session-import.md, piece 4): priced where every list that
    /// names it agrees on every rate, and not where two hosts differ.
    #[test]
    fn a_model_named_without_its_provider_is_priced_where_every_list_naming_it_agrees() {
        let anthropic = |m| price_for("anthropic", m);
        assert_eq!(
            price_of_model("claude-opus-5-5"),
            anthropic("claude-opus-5-5")
        );
        assert!(price_of_model("claude-opus-5-5").is_some());
        assert_eq!(
            price_of_model("gpt-6.1-sol"),
            price_for("openai", "gpt-6.1-sol")
        );
        // A provider's own name for it, a date snapshot, a Bedrock id.
        assert_eq!(
            price_of_model("bedrock/claude-haiku-5-5"),
            anthropic("claude-haiku-5-5")
        );
        assert_eq!(
            price_of_model("claude-opus-5-5-20261001"),
            anthropic("claude-opus-5-5")
        );
        assert_eq!(
            price_of_model("us.anthropic.claude-opus-5-v1:0"),
            anthropic("claude-opus-5")
        );
        // Two hosts at one rate, and three that differ on the cache write.
        assert_eq!(
            price_of_model("minimax-m3"),
            price_for("together", "minimax-m3")
        );
        assert_eq!(price_of_model("qwen3.8-max"), None);
        assert_eq!(price_of_model("big-pickle"), None);
    }

    /// Only a model free outright rebuilds a prefix for free. A `0.0`
    /// cache-write rate is recorded for hosts that bill no cache creation
    /// (Fireworks, the `-` rows of `opencode-go`), and those hosts bill the
    /// uncached prefix as input -- so the rebuild falls back to the input rate,
    /// while a host that does charge for writes keeps its own write rate.
    #[test]
    fn only_a_free_model_rebuilds_a_prefix_for_free() {
        for (list, models) in table() {
            for (model, price) in models {
                for ttl in [CacheTtl::FiveMinutes, CacheTtl::OneHour] {
                    assert_eq!(
                        price.write_at(ttl) == 0.0,
                        price.input == 0.0,
                        "{list}/{model} prices a {ttl:?} rebuild at {}: {price:?}",
                        price.write_at(ttl)
                    );
                }
            }
        }

        let free = price_for("openai", "codex-auto-review").expect("catalogued");
        assert_eq!(free.write_at(CacheTtl::FiveMinutes), 0.0);

        let fireworks = price_for("fireworks", "qwen3.8-max").expect("catalogued");
        assert_eq!(fireworks.cache_write_5m, 0.0, "the premise of this test");
        assert_eq!(fireworks.write_at(CacheTtl::FiveMinutes), fireworks.input);

        let opencode = price_for("opencode-go", "qwen3.8-max").expect("catalogued");
        assert_eq!(
            opencode.write_at(CacheTtl::FiveMinutes),
            opencode.cache_write_5m
        );
    }

    /// The hour costs more where the host prices the two apart, and that is
    /// Anthropic's list: 2x input against 1.25x. Priced at five minutes, a
    /// rebuild onto Claude for a request that asked for an hour is short by
    /// 1.6x -- in the direction that makes moving look cheap.
    #[test]
    fn a_one_hour_write_is_priced_at_the_hour_rate() {
        let opus = price_for("anthropic", "claude-opus-5-5").expect("catalogued");
        assert_eq!(opus.write_at(CacheTtl::OneHour), opus.cache_write_1h);
        assert_eq!(opus.write_at(CacheTtl::FiveMinutes), opus.cache_write_5m);
        assert!(opus.cache_write_1h > opus.cache_write_5m);
    }

    /// A third-party host serving an Anthropic-format endpoint bills at its own
    /// rates, and the gap is not small: DeepSeek Flash priced as Claude would
    /// over-report by more than an order of magnitude.
    /// A subscription turn still gets a dollar figure -- its credits burn down
    /// against published rates, so the number is real consumption -- but it is
    /// not an invoice, and a spend total that mixes the two is wrong either way
    /// it is read.
    #[test]
    fn a_subscription_turn_is_priced_but_marked_notional() {
        let tokens = Tokens {
            input: 1_000_000,
            ..Default::default()
        };
        let metered = cost_of(
            "opencode-go",
            "deepseek-v4.1-flash",
            tokens,
            true,
            false,
            false,
        );
        let subscription = cost_of(
            "opencode-go",
            "deepseek-v4.1-flash",
            tokens,
            true,
            false,
            true,
        );

        assert_eq!(metered.usd, Some(0.15));
        assert_eq!(metered.basis, Some(CostBasis::Billed));
        assert_eq!(
            subscription.usd,
            Some(0.15),
            "the rate is the same; what differs is whether anyone is invoiced"
        );
        assert_eq!(subscription.basis, Some(CostBasis::Notional));
    }

    /// No figure, no basis. A basis on an absent cost would be a claim about a
    /// number that is not there.
    #[test]
    fn an_absent_cost_carries_no_basis() {
        let cost = cost_of(
            "anthropic",
            "claude-something-unreleased",
            tokens(),
            true,
            true,
            false,
        );
        assert_eq!(cost.absent, Some(CostAbsent::UnknownModel));
        assert_eq!(cost.basis, None);
    }

    #[test]
    fn opencode_go_bills_against_its_own_list() {
        let price = price_for("opencode-go", "deepseek-v4.1-flash")
            .expect("the shipped table must price a model the shipped config routes");
        assert_eq!(price.input, 0.15, "DeepSeek off-peak input rate");
        assert_eq!(price.output, 0.60, "DeepSeek off-peak output rate");
        assert!(
            price_for("anthropic", "deepseek-v4.1-flash").is_none(),
            "a DeepSeek id must never fall through to a Claude price"
        );
    }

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
        let cost = cost_of("anthropic", "claude-opus-5", tokens(), true, false, false);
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
            false,
        );
        assert!((cost.usd.unwrap() - 6.25).abs() < 1e-9, "attributed to 5m");
    }

    #[test]
    fn a_turn_on_the_callers_own_credential_is_priced_at_list_and_marked_notional() {
        // Not absent, which is the reversal: measuring what `auto` would have
        // saved needs the turn that actually ran priced on the same scale as
        // the alternative. Nobody was invoiced by us, and that is the basis.
        let cost = cost_of("anthropic", "claude-opus-5", tokens(), true, true, false);
        assert!(
            cost.usd.is_some(),
            "a forwarded credential is still priceable"
        );
        assert_eq!(cost.absent, None);
        assert_eq!(cost.basis, Some(CostBasis::Notional));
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
            false,
        );
        let usd = cost.usd.unwrap();
        // input 2*5 + output 992*25 + read 48658*0.5 + write1h 2001*10, /1e6
        assert!((usd - 0.069149).abs() < 1e-6, "{usd}");
    }
}
