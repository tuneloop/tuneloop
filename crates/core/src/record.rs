//! What we record about one proxied request.
//!
//! Everything here is derived *after* the response has finished, off the
//! request path. The gateway's job during a request is to hold onto bytes and
//! timings; turning those into a record is the writer's job, because parsing a
//! multi-megabyte body is exactly the work we refuse to do while a stream is
//! live.
//!
//! Structural counts are denormalised onto the record so the common questions —
//! what is the model mix, how big are these contexts, how often do turns abort —
//! never need to open a body.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Where the usage numbers came from.
///
/// `Absent` is a real answer, not a failure: OpenAI chat-completions streams
/// only report usage when the client asked for it, and recording that we do not
/// know beats recording a zero that reads like a fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum UsageSource {
    Reported,
    #[default]
    Absent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Usage {
    pub source: UsageSource,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
    /// The 5m/1h split, which prices differently and is not derivable from the
    /// total.
    pub cache_creation_5m: u64,
    pub cache_creation_1h: u64,
    /// Thinking tokens, reported inside `output_tokens_details`. Billed as
    /// output, so this is a share of `output_tokens`, not an addition to it.
    #[serde(default)]
    pub thinking_tokens: u64,
    /// Whether the upstream accounted for what it *wrote* to its cache, rather
    /// than only what it read.
    ///
    /// Not a billing figure — `cache_creation_tokens` already carries the
    /// amount. This is the narrower fact that the upstream reported the figure
    /// *at all*, which is the difference between a zero that means "nothing was
    /// written" and a zero that means "we were not told". Only
    /// [`crate::cache::live_tokens`] reads it, and §4.9 of
    /// `docs/internal/prefix-matching.md` is why it has to exist.
    #[serde(default)]
    pub reports_cache_writes: bool,
}

impl Usage {
    /// Merge a later observation over an earlier one.
    ///
    /// Anthropic reports usage twice in a stream: `message_start` carries input
    /// and cache counts with a placeholder output, and `message_delta` carries
    /// the final output. Neither alone is the whole picture.
    pub(crate) fn absorb(&mut self, other: &Usage) {
        if other.source == UsageSource::Absent {
            return;
        }
        self.source = UsageSource::Reported;
        if other.input_tokens > 0 {
            self.input_tokens = other.input_tokens;
        }
        if other.output_tokens > 0 {
            self.output_tokens = other.output_tokens;
        }
        if other.cache_creation_tokens > 0 {
            self.cache_creation_tokens = other.cache_creation_tokens;
        }
        if other.cache_read_tokens > 0 {
            self.cache_read_tokens = other.cache_read_tokens;
        }
        if other.cache_creation_5m > 0 {
            self.cache_creation_5m = other.cache_creation_5m;
        }
        if other.cache_creation_1h > 0 {
            self.cache_creation_1h = other.cache_creation_1h;
        }
        if other.thinking_tokens > 0 {
            self.thinking_tokens = other.thinking_tokens;
        }
        // Not `> 0`-guarded like the counts above: this is a claim about the
        // shape of what arrived, and a stream that carried the key once carried
        // it. `message_delta` omitting the details object must not retract it.
        self.reports_cache_writes |= other.reports_cache_writes;
    }

    fn from_usage_object(value: &serde_json::Value) -> Option<Usage> {
        let object = value.as_object()?;
        let number = |key: &str| {
            object
                .get(key)
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
        };
        let creation = object.get("cache_creation").and_then(|c| c.as_object());
        let split = |key: &str| {
            creation
                .and_then(|c| c.get(key))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
        };

        Some(Usage {
            source: UsageSource::Reported,
            input_tokens: number("input_tokens"),
            output_tokens: number("output_tokens"),
            cache_creation_tokens: number("cache_creation_input_tokens"),
            cache_read_tokens: number("cache_read_input_tokens"),
            // Anthropic's own shape always carries the write count, so a zero
            // here is the fact that nothing was written.
            reports_cache_writes: true,
            cache_creation_5m: split("ephemeral_5m_input_tokens"),
            cache_creation_1h: split("ephemeral_1h_input_tokens"),
            thinking_tokens: object
                .get("output_tokens_details")
                .and_then(|d| d.get("thinking_tokens"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
        })
    }

    /// Read usage from a non-streamed Anthropic response body.
    pub fn from_anthropic_json(body: &[u8]) -> Usage {
        serde_json::from_slice::<serde_json::Value>(body)
            .ok()
            .and_then(|value| Usage::from_usage_object(value.get("usage")?))
            .unwrap_or_default()
    }
}

/// What a streamed Anthropic response tells us, read back from the raw SSE.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StreamSummary {
    pub usage: Usage,
    pub stop_reason: Option<String>,
    pub event_count: u32,
    pub message_id: Option<String>,
    pub model: Option<String>,
}

/// Walk raw SSE bytes for the fields worth keeping.
///
/// This runs in the writer, never on the request path. It is tolerant by
/// design: a frame it cannot parse is skipped rather than failing the record,
/// because a partial trace is far more useful than none — and the raw bytes are
/// stored alongside, so anything missed here stays recoverable.
pub fn summarize_anthropic_sse(raw: &[u8]) -> StreamSummary {
    let mut summary = StreamSummary::default();

    for line in raw.split(|b| *b == b'\n') {
        let line = strip_cr(line);
        let Some(payload) = line.strip_prefix(b"data:") else {
            continue;
        };
        let payload = trim_ascii(payload);
        if payload.is_empty() || payload == b"[DONE]" {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(payload) else {
            continue;
        };

        summary.event_count += 1;

        match value.get("type").and_then(serde_json::Value::as_str) {
            Some("message_start") => {
                if let Some(message) = value.get("message") {
                    summary.message_id = message
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string);
                    summary.model = message
                        .get("model")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string);
                    if let Some(usage) = message.get("usage").and_then(Usage::from_usage_object) {
                        summary.usage.absorb(&usage);
                    }
                }
            }
            Some("message_delta") => {
                if let Some(usage) = value.get("usage").and_then(Usage::from_usage_object) {
                    summary.usage.absorb(&usage);
                }
                if let Some(reason) = value
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(serde_json::Value::as_str)
                {
                    summary.stop_reason = Some(reason.to_string());
                }
            }
            _ => {}
        }
    }

    summary
}

/// The cost a custom provider's gateway reported for this response, in USD:
/// the `cost` beside its usage (docs/internal/custom-providers.md, "Cost").
///
/// OpenRouter writes it on every response and LiteLLM on a stream when asked,
/// each into the usage it already sends: a non-streamed body's `usage`, a
/// Messages stream's `message_delta`, a Responses stream's terminal
/// `response.usage`, a chat stream's last chunk. So this looks in the same few
/// places in any of them, and the last figure seen is the total.
///
/// Read for a custom provider alone. A catalog host that sent the field would
/// not be believed over the price table.
pub fn reported_usd(body: &[u8]) -> Option<f64> {
    let cost_in = |value: &serde_json::Value| {
        [
            value.get("usage"),
            value.get("response").and_then(|r| r.get("usage")),
            value.get("message").and_then(|m| m.get("usage")),
        ]
        .into_iter()
        .flatten()
        .find_map(|usage| usage.get("cost").and_then(serde_json::Value::as_f64))
        .filter(|usd| usd.is_finite() && *usd >= 0.0)
    };
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) {
        return cost_in(&value);
    }
    body.split(|b| *b == b'\n').rev().find_map(|line| {
        let payload = trim_ascii(strip_cr(line).strip_prefix(b"data:")?);
        cost_in(&serde_json::from_slice::<serde_json::Value>(payload).ok()?)
    })
}

fn strip_cr(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\r").unwrap_or(line)
}

/// Shared with the OpenAI reader, which walks the same SSE framing.
pub fn trim_ascii_bytes(bytes: &[u8]) -> &[u8] {
    trim_ascii(bytes)
}

fn trim_ascii(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

/// Headers whose value is a credential and must never be stored.
///
/// The redaction keeps the *shape* — the auth scheme and the length — because
/// that is what distinguishes an OAuth bearer from an API key when you are
/// working out what a client actually sent, and neither fact helps an attacker
/// who has the record.
const SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    "cookie",
    "set-cookie",
    "x-tuneloop-key",
];

/// Longer than this and a header value is truncated: a client that sends more
/// is not owed unbounded storage. It was 1024, which Codex's own
/// `x-codex-turn-metadata` passes (1,115 characters measured in prod on
/// 2026-10-28, and longer with each workspace it lists), and that header is
/// where a Codex session's repo and HEAD come from.
const MAX_HEADER_VALUE: usize = 16 * 1024;

pub fn is_sensitive_header(name: &str) -> bool {
    is_sensitive_header_with(name, &[] as &[&str])
}

/// Whether `name` is a credential header — either on the fixed list or one of
/// `extra_sensitive` (such as a configured provider's `auth_header`).
pub fn is_sensitive_header_with<S: AsRef<str>>(name: &str, extra_sensitive: &[S]) -> bool {
    let lower = name.to_ascii_lowercase();
    SENSITIVE_HEADERS.contains(&lower.as_str())
        || lower.starts_with("x-amz-security-token")
        || extra_sensitive
            .iter()
            .any(|h| h.as_ref().eq_ignore_ascii_case(&lower))
}

/// Redact one header value for storage.
fn redact_value<S: AsRef<str>>(name: &str, value: &str, extra_sensitive: &[S]) -> String {
    if !is_sensitive_header_with(name, extra_sensitive) {
        return if value.len() > MAX_HEADER_VALUE {
            // On a character: a byte offset inside one would panic.
            let mut cut = MAX_HEADER_VALUE;
            while !value.is_char_boundary(cut) {
                cut -= 1;
            }
            format!("{}… [truncated, {} chars]", &value[..cut], value.len())
        } else {
            value.to_string()
        };
    }
    // Keep the scheme when there is one: `Bearer` versus `Basic` versus a bare
    // key is exactly the distinction worth being able to see later.
    match value.split_once(' ') {
        Some((scheme, rest)) if !rest.is_empty() => {
            format!("{scheme} [redacted, {} chars]", rest.len())
        }
        _ => format!("[redacted, {} chars]", value.len()),
    }
}

/// The header a client marks traffic that isn't developer work with: a
/// replay, an eval, the mining model's own calls (docs/internal/synthetic-traffic.md).
///
/// It describes the traffic, not a policy. What a marked session stays out of
/// is the gateway's to decide, so an analysis added later inherits it without
/// any client changing.
pub const SYNTHETIC_HEADER: &str = "x-tuneloop-synthetic";

/// The most of a synthetic reason that is kept, in characters. The value only
/// says why a session is left out; nothing branches on it.
pub const SYNTHETIC_REASON_CHARS: usize = 64;

/// The reason a request's [`SYNTHETIC_HEADER`] gives, from its stored
/// headers: trimmed and cut to [`SYNTHETIC_REASON_CHARS`]. Any non-empty
/// value marks the request; an empty one doesn't.
pub fn synthetic_reason(headers: &BTreeMap<String, String>) -> Option<String> {
    let reason = headers.get(SYNTHETIC_HEADER)?.trim();
    (!reason.is_empty()).then(|| reason.chars().take(SYNTHETIC_REASON_CHARS).collect())
}

/// Build the stored header map from whatever the transport hands us.
///
/// Takes name/value pairs rather than an `http::HeaderMap` so the policy stays
/// in core, testable, with no transport dependency.
pub fn redact_headers<'a, I>(pairs: I) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    redact_headers_with(pairs, &[] as &[&str])
}

/// Like [`redact_headers`], also redacting any header name in
/// `extra_sensitive` (case-insensitively), such as configured providers'
/// `auth_header` values.
pub fn redact_headers_with<'a, I, S>(pairs: I, extra_sensitive: &[S]) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
    S: AsRef<str>,
{
    let mut out = BTreeMap::new();
    for (name, value) in pairs {
        let key = name.to_ascii_lowercase();
        let redacted = redact_value(&key, value, extra_sensitive);
        // Repeated headers join, so nothing is silently dropped.
        out.entry(key)
            .and_modify(|existing: &mut String| {
                existing.push_str(", ");
                existing.push_str(&redacted);
            })
            .or_insert(redacted);
    }
    out
}

/// Rate-limit state, as **Anthropic** reports it.
///
/// Named for the provider on purpose. Both shapes below are Anthropic's own,
/// and a subscription elsewhere will almost certainly report something else —
/// OpenAI and DeepSeek plans have their own windows and reset semantics. A
/// generic `quota` field would be a guess about providers we have not seen, and
/// the first one that disagreed would either corrupt the column or force a
/// migration. A second provider gets a second variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnthropicLimits {
    /// What an API key sees: token and request counters against a quota.
    ApiKey {
        requests_limit: Option<u64>,
        requests_remaining: Option<u64>,
        input_tokens_limit: Option<u64>,
        input_tokens_remaining: Option<u64>,
        output_tokens_limit: Option<u64>,
        output_tokens_remaining: Option<u64>,
        tokens_limit: Option<u64>,
        tokens_remaining: Option<u64>,
        reset: Option<String>,
    },
    /// What a claude.ai subscription sees: fractional utilization over rolling
    /// windows, with no token counters and no per-token price. This is the
    /// unit that replaces cost for that traffic.
    Subscription {
        five_hour_utilization: Option<f64>,
        five_hour_status: Option<String>,
        five_hour_reset: Option<u64>,
        seven_day_utilization: Option<f64>,
        seven_day_status: Option<String>,
        seven_day_reset: Option<u64>,
        /// Which window is currently binding — the one about to bite.
        binding_window: Option<String>,
        /// That window's reset, epoch seconds, whatever its name:
        /// `anthropic-ratelimit-unified-reset`. Claude Code reads it on a
        /// refusal, and it is present on captured traffic.
        binding_reset: Option<u64>,
        status: Option<String>,
        overage_status: Option<String>,
    },
}

impl AnthropicLimits {
    /// When the upstream said this credential starts serving again, in epoch
    /// milliseconds — or `None` if it said nothing this gateway understands.
    ///
    /// Read only after a refusal, by the health memo, to length a cooldown that
    /// would otherwise be a flat configured guess. On a 200 these windows are
    /// still populated and still describe a future roll, so calling this on a
    /// successful response would mark a healthy model down.
    ///
    /// **The subscription shape answers and the API-key shape does not**, which
    /// is a measurement rather than an omission. `anthropic-ratelimit-tokens-reset`
    /// is a continuously refilling bucket that lands within the same second as
    /// the request — the case `DEFAULT_HEALTH_COOLDOWN_MS` already handles
    /// correctly, and the one its rationale was written about. The `-unified-`
    /// windows are the opposite: a 5-hour or 7-day epoch that a sixty-second
    /// cooldown re-probes hundreds of times. Declining the API-key shape also
    /// keeps an RFC-3339 parser, and the dependency it needs, out of a crate
    /// that has no other use for one.
    ///
    /// The binding window's own reset, `binding_reset`, is read first: it
    /// answers for any window, including the model-scoped weekly ones
    /// (`seven_day_opus`, `seven_day_sonnet`) that Claude Code knows and the
    /// two named fields below do not. Without it, `binding_window` picks one of
    /// those two, trusted rather than second-guessed against the `*_status`
    /// fields. A window we do not recognise yields `None` and so falls back to
    /// the configured cooldown — absent is permissive here, same as everywhere
    /// else in this codebase.
    pub fn recovers_at_ms(&self) -> Option<u64> {
        let Self::Subscription {
            binding_window,
            binding_reset,
            five_hour_reset,
            seven_day_reset,
            ..
        } = self
        else {
            return None;
        };
        // `five_hour` is observed, from the live capture in the tests below.
        // `seven_day` is inferred from the symmetry of every other field in
        // this variant, and has not been seen: if it is spelled otherwise
        // upstream, the binding reset still answers.
        binding_reset
            .or_else(|| match binding_window.as_deref()? {
                "five_hour" => *five_hour_reset,
                "seven_day" => *seven_day_reset,
                _ => None,
            })
            .map(|seconds| seconds.saturating_mul(1_000))
    }
}

/// What a successful response from a subscription says about the plan behind
/// it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanState {
    /// Nothing this gateway reads: not a subscription's response, or a vendor
    /// with no vocabulary here.
    Unknown,
    /// Served within the plan's own allowance.
    Within,
    /// Served past it, on paid usage, until the plan's own allowance returns
    /// -- `None` where the response did not say when.
    Past { until_ms: Option<u64> },
}

/// Whether a successful subscription response was served within the plan or
/// past it.
///
/// **Anthropic** by Claude Code's own rule, from its header parser: past the
/// plan when `anthropic-ratelimit-unified-status` is `rejected` (the plan's
/// windows are spent) while `-overage-status` is `allowed` or
/// `allowed_warning` (extra usage is serving), or when newer responses say
/// `-overage-in-use: true`. Until `-unified-reset`, the binding window's.
///
/// **ChatGPT** states no "on credits" anywhere, so a success while a window
/// reads 100% used is the signal: the plan is spent and something else paid.
/// Until the spent window's reset.
pub fn plan_state(headers: &BTreeMap<String, String>) -> PlanState {
    let to_ms = |seconds: u64| seconds.saturating_mul(1_000);
    if headers
        .keys()
        .any(|k| k.starts_with("anthropic-ratelimit-unified-"))
    {
        let get = |name: &str| headers.get(name).map(|v| v.trim());
        let spent = get("anthropic-ratelimit-unified-status") == Some("rejected");
        let overage_serves = matches!(
            get("anthropic-ratelimit-unified-overage-status"),
            Some("allowed" | "allowed_warning")
        );
        if get("anthropic-ratelimit-unified-overage-in-use") == Some("true")
            || (spent && overage_serves)
        {
            return PlanState::Past {
                until_ms: get("anthropic-ratelimit-unified-reset")
                    .and_then(|v| v.parse::<u64>().ok())
                    .map(to_ms),
            };
        }
        // Spent with nothing serving past it is a refusal, and the health
        // memo's to answer; it says nothing about a plan that served.
        return if spent {
            PlanState::Unknown
        } else {
            PlanState::Within
        };
    }
    let windows = chatgpt_windows(headers);
    if windows.is_empty() {
        PlanState::Unknown
    } else if windows.iter().any(|(used, _)| *used >= 100.0) {
        PlanState::Past {
            until_ms: spent_reset(&windows).map(to_ms),
        }
    } else {
        PlanState::Within
    }
}

/// When the upstream that just refused said it serves again, in epoch
/// milliseconds, or `None` if it said nothing this gateway understands.
///
/// Read after a refusal only, by the health memo, to length its cooldown --
/// see [`AnthropicLimits::recovers_at_ms`] for why a successful response's
/// windows must not be read this way. Each vendor's vocabulary is its own, so
/// the two cannot be mistaken for each other.
pub fn recovers_at_ms(headers: &BTreeMap<String, String>, body: &[u8]) -> Option<u64> {
    anthropic_limits_from(headers)
        .as_ref()
        .and_then(AnthropicLimits::recovers_at_ms)
        .or_else(|| chatgpt_recovers_at_ms(headers, body))
}

/// A ChatGPT response's plan windows, as (percent used, reset in epoch
/// seconds), read as Codex reads them (openai/codex `codex-api/src/
/// rate_limits.rs`): `x-<limit>-{primary,secondary}-*`, in the family
/// `x-codex-active-limit` names (`codex_other` is `x-codex-other-*`).
///
/// A named limit with no windows of its own falls back to the default
/// `x-codex-*` ones. That is the observed shape, not a guess: a Plus account
/// is told `premium` on every response, for every model, with only the
/// default windows beside it.
fn chatgpt_windows(headers: &BTreeMap<String, String>) -> Vec<(f64, Option<u64>)> {
    let reports = |family: &str| {
        ["primary", "secondary"]
            .iter()
            .any(|window| headers.contains_key(&format!("x-{family}-{window}-used-percent")))
    };
    let family = headers
        .get("x-codex-active-limit")
        .map(|id| id.trim().to_ascii_lowercase().replace('_', "-"))
        .filter(|id| !id.is_empty() && reports(id))
        .unwrap_or_else(|| "codex".to_string());
    ["primary", "secondary"]
        .iter()
        .filter_map(|window| {
            let header = |field: &str| headers.get(&format!("x-{family}-{window}-{field}"));
            let used: f64 = header("used-percent")?.trim().parse().ok()?;
            let reset = header("reset-at").and_then(|v| v.trim().parse::<u64>().ok());
            Some((used, reset))
        })
        .collect()
}

/// The latest reset among the spent windows, since nothing serves before it.
/// Only a window at 100% used states one, so a window with room left can
/// never lengthen a wait.
fn spent_reset(windows: &[(f64, Option<u64>)]) -> Option<u64> {
    windows
        .iter()
        .filter(|(used, _)| *used >= 100.0)
        .filter_map(|(_, reset)| *reset)
        .max()
}

/// The ChatGPT backend's reset for a spent plan, read as Codex reads it
/// (openai/codex `codex-api/src/api_bridge.rs`): a `usage_limit_reached`
/// refusal carries `error.resets_at`, epoch seconds, in its body, and failing
/// that the spent window's own reset ([`chatgpt_windows`]).
fn chatgpt_recovers_at_ms(headers: &BTreeMap<String, String>, body: &[u8]) -> Option<u64> {
    #[derive(Deserialize)]
    struct Refusal {
        error: RefusalBody,
    }
    #[derive(Deserialize)]
    struct RefusalBody {
        #[serde(rename = "type")]
        kind: Option<String>,
        resets_at: Option<i64>,
    }
    let stated = serde_json::from_slice::<Refusal>(body)
        .ok()
        .filter(|refusal| refusal.error.kind.as_deref() == Some("usage_limit_reached"))
        .and_then(|refusal| refusal.error.resets_at)
        .and_then(|seconds| u64::try_from(seconds).ok());

    stated
        .or_else(|| spent_reset(&chatgpt_windows(headers)))
        .map(|seconds| seconds.saturating_mul(1_000))
}

/// Read Anthropic's rate-limit headers, whichever shape arrived.
///
/// The two are disjoint: a subscription returns `-unified-` headers and no
/// counters, an API key returns counters and no `-unified-`. Presence of either
/// therefore identifies the billing path independently of `credential_mode`.
pub fn anthropic_limits_from(headers: &BTreeMap<String, String>) -> Option<AnthropicLimits> {
    let get = |name: &str| headers.get(name).map(String::as_str);
    let num = |name: &str| get(name).and_then(|v| v.parse::<u64>().ok());
    let float = |name: &str| get(name).and_then(|v| v.parse::<f64>().ok());
    let text = |name: &str| get(name).map(str::to_string);

    if headers
        .keys()
        .any(|k| k.starts_with("anthropic-ratelimit-unified-"))
    {
        return Some(AnthropicLimits::Subscription {
            five_hour_utilization: float("anthropic-ratelimit-unified-5h-utilization"),
            five_hour_status: text("anthropic-ratelimit-unified-5h-status"),
            five_hour_reset: num("anthropic-ratelimit-unified-5h-reset"),
            seven_day_utilization: float("anthropic-ratelimit-unified-7d-utilization"),
            seven_day_status: text("anthropic-ratelimit-unified-7d-status"),
            seven_day_reset: num("anthropic-ratelimit-unified-7d-reset"),
            binding_window: text("anthropic-ratelimit-unified-representative-claim"),
            binding_reset: num("anthropic-ratelimit-unified-reset"),
            status: text("anthropic-ratelimit-unified-status"),
            overage_status: text("anthropic-ratelimit-unified-overage-status"),
        });
    }

    if headers.contains_key("anthropic-ratelimit-requests-limit")
        || headers.contains_key("anthropic-ratelimit-tokens-limit")
    {
        return Some(AnthropicLimits::ApiKey {
            requests_limit: num("anthropic-ratelimit-requests-limit"),
            requests_remaining: num("anthropic-ratelimit-requests-remaining"),
            input_tokens_limit: num("anthropic-ratelimit-input-tokens-limit"),
            input_tokens_remaining: num("anthropic-ratelimit-input-tokens-remaining"),
            output_tokens_limit: num("anthropic-ratelimit-output-tokens-limit"),
            output_tokens_remaining: num("anthropic-ratelimit-output-tokens-remaining"),
            tokens_limit: num("anthropic-ratelimit-tokens-limit"),
            tokens_remaining: num("anthropic-ratelimit-tokens-remaining"),
            reset: text("anthropic-ratelimit-tokens-reset"),
        });
    }

    None
}

/// Cheap structural facts about a request, so the common queries never open a body.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Shape {
    pub message_count: u32,
    pub tool_count: u32,
    pub system_bytes: u64,
    pub has_images: bool,
    pub thinking_enabled: bool,
    /// OpenAI's `reasoning.effort`. A routing input and a cost driver, and the
    /// brief's tier ladder moves along it as well as along model, so a tier
    /// change is not always a model change. Null on the Anthropic path, where
    /// the equivalent is a token budget rather than a named level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

impl Shape {
    /// Measure a request body according to the format it arrived in.
    pub fn from_request(body: &[u8], wire: crate::config::Wire) -> Shape {
        use crate::config::Wire;
        match wire {
            Wire::AnthropicMessages => Shape::from_anthropic_request(body),
            Wire::OpenaiResponses => crate::openai::shape_from_responses(body),
            Wire::OpenaiChatCompletions => crate::openai::shape_from_chat(body),
            Wire::GeminiGenerateContent => crate::gemini::shape_from_gemini(body),
        }
    }

    pub fn from_anthropic_request(body: &[u8]) -> Shape {
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
            return Shape::default();
        };

        let messages = value.get("messages").and_then(|m| m.as_array());
        let system_bytes = match value.get("system") {
            Some(serde_json::Value::String(text)) => text.len() as u64,
            Some(serde_json::Value::Array(blocks)) => blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
                .map(|t| t.len() as u64)
                .sum(),
            _ => 0,
        };

        Shape {
            message_count: messages.map(|m| m.len() as u32).unwrap_or(0),
            tool_count: value
                .get("tools")
                .and_then(|t| t.as_array())
                .map(|t| t.len() as u32)
                .unwrap_or(0),
            system_bytes,
            has_images: messages.is_some_and(|m| contains_image(m)),
            thinking_enabled: value
                .get("thinking")
                .and_then(|t| t.get("type"))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|kind| kind != "disabled"),
            reasoning_effort: None,
        }
    }
}

fn contains_image(messages: &[serde_json::Value]) -> bool {
    messages.iter().any(|message| {
        message
            .get("content")
            .and_then(|c| c.as_array())
            .is_some_and(|blocks| {
                blocks.iter().any(|block| {
                    matches!(
                        block.get("type").and_then(serde_json::Value::as_str),
                        Some("image")
                    )
                })
            })
    })
}

/// Harness name and version, parsed from a user-agent.
///
/// Claude Code sends `claude-cli/2.1.233 (external, cli)`. Knowing which
/// harness and which version produced a trace is the dimension the routing
/// product needs and the one nothing else records.
pub fn harness_from_user_agent(user_agent: &str) -> (Option<String>, Option<String>) {
    let token = user_agent.split_whitespace().next().unwrap_or("");
    match token.split_once('/') {
        Some((name, version)) if !name.is_empty() => {
            (Some(name.to_string()), Some(version.to_string()))
        }
        _ if !token.is_empty() => (Some(token.to_string()), None),
        _ => (None, None),
    }
}

/// A time-sortable id: millisecond prefix, per-process salt, per-process counter.
///
/// The salt is what makes the tail worth showing. Without it every process
/// starts counting at zero, so the first request of every run shares an id
/// suffix with the first request of every other run -- which collides both in
/// the CLI's short form and, for two gateways running at once, in the ids
/// themselves.
pub fn new_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    static SALT: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

    let salt = *SALT.get_or_init(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos() as u64)
            .unwrap_or(0);
        (u64::from(std::process::id()) ^ nanos) & 0xffff
    });

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed) & 0xffff;
    format!("{millis:013}{salt:04x}{seq:04x}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptureRecord {
    pub id: String,
    pub received_at_ms: u64,
    pub key_prefix: String,
    /// The organization this request was authenticated as.
    ///
    /// The writer runs detached, long after the response, with no gateway key
    /// in hand — so the tenant every pin, cache scope and health key was built
    /// from has to travel on the record itself rather than be looked up again.
    /// It is the same string those keys were built from, not a second opinion
    /// about it.
    ///
    /// `Option` for the spool, not because a live request may lack one. A
    /// frame written before this field existed deserializes with `None`, which
    /// is what lets the writer drain a spool across the upgrade; `None` means
    /// *captured before the gateway knew about orgs*, and it is why the column
    /// is nullable and no backfill is possible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    /// `api_keys.id` of the key that authenticated this request -- which key,
    /// exactly, where `key_prefix` is only a label -- and through
    /// `api_keys.user_id`, whose request it was.
    ///
    /// `Option` for the spool, the same way and for the same reason as
    /// `org_id`: a frame written before this field existed reads as `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,

    pub inbound_protocol: String,
    pub method: String,
    pub path: String,
    pub unmatched_route: bool,

    pub provider_id: String,
    /// The message format this request was served over (`anthropic_messages`,
    /// `openai_responses`, `openai_chat_completions`) -- per request, since
    /// one provider can serve several, and a host that serves a model over
    /// several answers each caller over its own.
    pub wire: String,
    /// How it was reached. `http` for almost everything; `bedrock` is the one
    /// envelope that rewrites bytes.
    pub transport: String,
    pub model_requested: Option<String>,
    pub model_upstream: String,
    pub upstream_url: String,
    pub body_rewritten: bool,

    pub stream: bool,
    pub status: u16,
    pub stop_reason: Option<String>,
    pub error_kind: Option<String>,
    pub client_aborted: bool,
    pub upstream_request_id: Option<String>,
    pub upstream_message_id: Option<String>,

    /// The Responses-API turn this one continues, when the client chained it
    /// server-side instead of resending the conversation.
    ///
    /// When this is set the request body holds only the newest turn, so this
    /// field is the entire link back to the rest of the conversation: a
    /// dataset export joins on it, and a classifier that needs prior context
    /// has to resolve it against our own capture rather than read the body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_response_id: Option<String>,
    /// Whether the client asked the provider to persist this turn. `false`
    /// means the client replays full context and we see everything; `true`
    /// means the provider is holding state we did not send.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store: Option<bool>,

    pub ttft_ms: Option<u64>,
    pub duration_ms: u64,
    /// Handler entry to the upstream request leaving for the wire: everything
    /// the gateway did before anyone else could be blamed for the wait.
    ///
    /// `ttft_ms` and `duration_ms` are what the *client* experienced, upstream
    /// included, so neither can answer "what does this gateway cost". These
    /// three can, and the product publishes that number, so it is a column
    /// rather than a log line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_ms: Option<u64>,
    /// Dispatch to the upstream's first byte — the part of `ttft_ms` that is
    /// not ours. `ttft_ms - upstream_ttft_ms` is the gateway's contribution,
    /// and §5 requires it stated per transport rather than once overall,
    /// because a Bedrock frame decode is not a verbatim relay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_ttft_ms: Option<u64>,
    /// The blocking routing-classifier call, absent on a named model. This is
    /// exactly the gap between the two latency figures the launch post
    /// quotes — with smart routing and without — which is why it is measured
    /// rather than estimated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_ms: Option<u64>,
    /// What an attempt that refused cost, before another option served.
    ///
    /// A *share* of `dispatch_ms`, exactly as `classifier_ms` is: the refused
    /// round trip happened before the serving request reached the wire, so
    /// charging it anywhere else would either break
    /// `dispatch_ms + upstream_ttft_ms == ttft_ms` or keep it by reporting the
    /// model that answered as the slow one.
    ///
    /// Absent on every request that did not fail over, which is nearly all of
    /// them — the health memo means the *first* request to find an option down
    /// pays for the discovery and the rest route around it at decision time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failover_ms: Option<u64>,
    /// What the attempt that refused answered: one of `health::worth_avoiding`'s
    /// four, or 502 for an upstream never reached.
    ///
    /// Beside `predicted_model`, which names *which* option refused, this is
    /// what keeps a failover from being indistinguishable from a request routed
    /// to the sibling in the first place. A rate limit and an outage call for
    /// different actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failover_status: Option<u16>,
    /// What the gateway changed so the serving model would accept the body,
    /// one entry per remedy with what it chose: `legacy_thinking:4096`,
    /// `clamp_effort:high`, `disable_thinking`, `system_as_user_turn`. Empty
    /// when the body went as the client sent it, which is nearly always.
    ///
    /// On named traffic too, where a client chose the model and a wrong
    /// capability declaration would rewrite a request that would have worked --
    /// this is how that shows up. The request blob is captured after remedies
    /// and before any wire translation, so a non-empty list also says that
    /// blob is partly the gateway's rather than the client's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remedies_applied: Vec<String>,
    pub request_bytes: u64,
    pub response_bytes: u64,
    /// The response exceeded the capture cap and was recorded short.
    pub response_truncated: bool,
    pub sse_event_count: u32,

    pub usage: Usage,

    pub harness: Option<String>,
    pub harness_version: Option<String>,
    pub session_id: Option<String>,
    pub agent_id: Option<String>,
    /// Why this request isn't developer work, as its client declared it in
    /// `x-tuneloop-synthetic` ([`synthetic_reason`]). `None` for developer
    /// work, and for a frame spooled before the gateway read the header.
    ///
    /// On the record so the session upsert can mark the session from it, the
    /// way it takes `harness` and `key_id` from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synthetic: Option<String>,
    pub betas: Vec<String>,

    pub shape: Shape,

    /// Every header the client sent, credentials redacted. This is how we find
    /// out what a harness actually does rather than what its docs say.
    #[serde(default)]
    pub request_headers: BTreeMap<String, String>,
    /// Every header the upstream returned, same treatment.
    #[serde(default)]
    pub response_headers: BTreeMap<String, String>,

    /// Whose credential paid for this request: `provider` when the gateway
    /// substituted its own, `client` when the caller's was forwarded. The two
    /// bill to different accounts, and a subscription has no per-token price
    /// at all, so cost cannot be interpreted without it.
    #[serde(default = "default_credential_mode")]
    pub credential_mode: String,

    /// What the request cost, or why that cannot be said.
    #[serde(default)]
    pub cost: crate::pricing::Cost,

    /// Anthropic's rate-limit state, in whichever of its two shapes arrived.
    /// Absent for any upstream that is not Anthropic's own API.
    #[serde(default)]
    pub anthropic_limits: Option<AnthropicLimits>,

    /// What the router would have decided, had it been deciding.
    ///
    /// Everything below is **shadow**: computed, recorded, and acted on by
    /// nothing. It is the honest way to fill in the launch post's cost-savings
    /// figure, since the counterfactual is exactly what these columns hold —
    /// and the same discipline the reference gateways use for their own
    /// shadow costs.
    ///
    /// All five are absent on a request no router would decide: an unmatched
    /// route, a `count_tokens` call, a body that is not a conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_kind: Option<String>,
    /// Which of the harness's own prompts this was, when `turn_kind` is
    /// `harness`. Recorded rather than only branched on: these are strings the
    /// client owns, so a client release that rewords one shows up as a shift
    /// in this distribution instead of as quietly worse routing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_prompt_kind: Option<String>,
    /// The harness's own id for the turn, when it states one. Only Codex does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// What the prefix shadow table said *before* this response arrived:
    /// `warm`, `cold`, or `unmarked`.
    ///
    /// Scoring it needs no second column — `usage.cache_read_tokens > 0` is
    /// what actually happened, so every row carries both the prediction and
    /// the outcome and the accuracy is a query.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_warmth: Option<String>,
    /// The prefix size the table predicted, in tokens. This is the volume the
    /// stay-or-move arithmetic prices a rebuild at, so its error against the
    /// `cache_read + cache_creation` on the same row is the thing to watch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_prefix_tokens: Option<u64>,
    /// Whether this lineage already had a routing decision when the request
    /// arrived. `None` means the pin table did not answer, which is not the
    /// same as a miss — see migration 009.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_hit: Option<bool>,
    /// The gateway model id the pin named, when there was one. Scored against
    /// what actually served the following calls of the same lineage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_model: Option<String>,

    /// What the router decided, on a request that was actually routed.
    ///
    /// Unlike everything above, these are **not** shadow: they are the
    /// decision the client was served on. All are absent on named traffic,
    /// which is how "was the router even consulted" stays a query —
    /// `model_requested` keeps the id the client sent, and these say what it
    /// became.
    ///
    /// `route_tier` was the first of them and is no longer written: there are
    /// no tiers (docs/internal/tierless-routing.md). Which rule decided is recoverable
    /// from the row's labels and its config version, and a spooled record that
    /// still carries the field decodes, unknown fields being ignored here.
    ///
    /// The gateway model id chosen. `model_upstream` on the same row is the
    /// provider's name for it, and the two differ on every Bedrock alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_model: Option<String>,
    /// Why. §8's table, and several of them are failures wearing a successful
    /// response. From R5 `default_tier` narrows to "no label to match on at
    /// all" and `no_rule` covers a turn that was labelled and matched nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_reason: Option<String>,
    /// What the **rules** named, before the escalate-or-hold comparison.
    ///
    /// Equal to `route_model` when the choice was applied, different when
    /// something held the lineage where it was -- which is the only trace a
    /// hold leaves, since it records `inherited` exactly as a continuation
    /// does. Null on a request that took no decision of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicted_model: Option<String>,
    /// How much of the prefix the **target** already held, in tokens, as the
    /// stay-or-move arithmetic credited it.
    ///
    /// §3: warmth belongs to a model rather than to a conversation, so a model
    /// this lineage escalated away from still holds its prefix inside the TTL
    /// and a switch back to it buys no rebuild. This is that credit, post-clamp
    /// — the number that actually entered the formula.
    ///
    /// Null wherever the arithmetic did not run, which is most rows: no
    /// incumbent, a cold one, an escalation, an equal rank, an unpriced pair.
    /// `0` is the arithmetic running and finding nothing to credit, and it is
    /// deliberately distinct from null — `count(*) filter (where
    /// target_prefix_tokens > 0)` over the non-null rows is how often the credit
    /// was worth anything, and that ratio is unanswerable if the two collapse.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_prefix_tokens: Option<u64>,
    /// On a continuation that decided again mid-turn: which re-run resolved
    /// the labels it decided on (docs/internal/classifier-not-enough-data.md §4), so a
    /// replay can score mid-turn moves apart from ordinary decisions. Null on
    /// every other row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recheck_attempt: Option<u32>,
    /// The published snapshot this request was served under: its
    /// organization's `active_config_version` as the gateway held it. Null
    /// for a gateway serving a configuration file, which has no version.
    ///
    /// On every row, for draft routing configs (docs/internal/draft-routing-configs.md):
    /// a draft runs on the published classifier and providers, so a publish
    /// mid-study changes them under its runs, and this is how a study tells
    /// which runs mixed versions. Which rule decided is recoverable from the
    /// row's labels against this version, now that `route_tier` is gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_version: Option<i64>,

    /// What this turn was labelled, when the **request path** labelled it: a
    /// value per signal, keyed by the name the organization gave it.
    ///
    /// Shares its column with the offline worker's answer, which is deliberate:
    /// the distribution is one query over both producers, and `classifier_model`
    /// beside it says which one wrote the row. What must not be shared is the
    /// *work* — see [`CaptureRecord::classifier_status`].
    ///
    /// One map rather than a column per label (signals.md §9): an index cannot
    /// be created for a key whose name is not known at migration time, so a
    /// typed column for the seeded pair would be a permanent asymmetry between
    /// the platform's own guesses and every signal an organization defines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signals: Option<crate::signal::Labels>,
    /// Which question produced `signals` — see
    /// [`crate::classify::Question::fingerprint`]. Without it a later
    /// `group by` silently mixes labels produced by different prompts, and
    /// since the worker never revisits a labelled row, the mixing is
    /// permanent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_fingerprint: Option<String>,
    /// Read from a frame spooled by a build before signals, never written.
    /// [`CaptureRecord::labels`] folds it into `signals`, so a spool drained
    /// across the upgrade keeps the labels its frames carry.
    #[serde(default, skip_serializing, rename = "task_type")]
    pub legacy_task_type: Option<String>,
    /// The same, for the field that became the `complexity` signal.
    #[serde(default, skip_serializing, rename = "predicted_complexity")]
    pub legacy_predicted_complexity: Option<String>,
    /// How the classification went, and **the reason the queue worker does not
    /// redo it.**
    ///
    /// The worker claims on `classifier_status is null and turn_kind in
    /// ('user','subagent')`. A routed turn the gateway already labelled matches
    /// that predicate on every field but this one, so without it every auto
    /// turn would be classified twice and billed twice — silently, since both
    /// answers are usually the same label.
    ///
    /// Values are the worker's own — `ok`, `not_extractable`, `upstream`,
    /// `parse` — plus `timeout`, which only a deadline produces and so only the
    /// request path ever writes. A failure writes a status too: the row has
    /// been decided on and re-labelling it later would answer a question about
    /// a turn that is over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_status: Option<String>,
    /// The upstream's own words when the status is a failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_error: Option<String>,
    /// The gateway model id that answered, so a re-pointed config shows up as
    /// a change here rather than being folded into an upstream name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_output_tokens: Option<u64>,
    /// What the label cost. Charged per routed turn rather than per session,
    /// which makes it the easiest spend in this system to forget — and it has
    /// to be netted off any savings figure before that figure is quoted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier_cost_usd: Option<f64>,
}

impl CaptureRecord {
    /// The labels to store: `signals`, or — on a frame spooled before signals
    /// existed — the two fields it carried then, under their signal names.
    /// `predicted_complexity` becomes `complexity` here for the reason it does
    /// in the migration's backfill.
    pub fn labels(&self) -> Option<crate::signal::Labels> {
        if let Some(signals) = &self.signals {
            return Some(signals.clone());
        }
        let legacy: crate::signal::Labels = [
            ("task_type", &self.legacy_task_type),
            ("complexity", &self.legacy_predicted_complexity),
        ]
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_string(), value.clone()?)))
        .collect();
        (!legacy.is_empty()).then_some(legacy)
    }
}

fn default_credential_mode() -> String {
    "provider".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Captured verbatim from a real relay through this gateway.
    const REAL_JSON: &[u8] = br#"{"model":"claude-haiku-4-5-20251001","id":"msg_011CepEvuxynUyY9CnpPRvrx","type":"message","role":"assistant","content":[{"type":"text","text":"relay works"}],"stop_reason":"end_turn","usage":{"input_tokens":13,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"output_tokens":5}}"#;

    // Real SSE, including Anthropic's trailing-whitespace padding.
    const REAL_SSE: &[u8] = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-haiku-4-5-20251001\",\"id\":\"msg_011CepEwi4Q7aNEDtJTdSMw9\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"usage\":{\"input_tokens\":12,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":0,\"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":0},\"output_tokens\":1}}         }\n\nevent: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}     }\n\nevent: ping\ndata: {\"type\": \"ping\"}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"one\"}    }\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":12,\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":0,\"output_tokens\":17}              }\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

    #[test]
    fn reads_usage_from_a_real_non_streamed_response() {
        let usage = Usage::from_anthropic_json(REAL_JSON);
        assert_eq!(usage.source, UsageSource::Reported);
        assert_eq!(usage.input_tokens, 13);
        assert_eq!(usage.output_tokens, 5);
    }

    #[test]
    fn merges_the_two_usage_reports_a_stream_makes() {
        // message_start says output_tokens 1; message_delta says 17. The final
        // number is the one that must survive.
        let summary = summarize_anthropic_sse(REAL_SSE);
        assert_eq!(summary.usage.source, UsageSource::Reported);
        assert_eq!(summary.usage.input_tokens, 12);
        assert_eq!(summary.usage.output_tokens, 17);
        assert_eq!(summary.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(
            summary.message_id.as_deref(),
            Some("msg_011CepEwi4Q7aNEDtJTdSMw9")
        );
        assert_eq!(summary.model.as_deref(), Some("claude-haiku-4-5-20251001"));
        assert_eq!(summary.event_count, 6);
    }

    #[test]
    fn captures_the_cache_ttl_split_which_is_not_derivable_from_the_total() {
        let body = br#"{"usage":{"input_tokens":8,"output_tokens":3,"cache_creation_input_tokens":10802,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":10802,"ephemeral_1h_input_tokens":0}}}"#;
        let usage = Usage::from_anthropic_json(body);
        assert_eq!(usage.cache_creation_tokens, 10802);
        assert_eq!(usage.cache_creation_5m, 10802);
        assert_eq!(usage.cache_creation_1h, 0);
    }

    #[test]
    fn a_body_with_no_usage_is_absent_rather_than_zero() {
        let usage = Usage::from_anthropic_json(br#"{"type":"message"}"#);
        assert_eq!(usage.source, UsageSource::Absent);
        assert_eq!(usage.input_tokens, 0);
    }

    #[test]
    fn an_unparseable_frame_is_skipped_not_fatal() {
        let mut raw = REAL_SSE.to_vec();
        raw.extend_from_slice(b"event: junk\ndata: {not json\n\n");
        let summary = summarize_anthropic_sse(&raw);
        assert_eq!(summary.usage.output_tokens, 17, "good frames still counted");
    }

    #[test]
    fn a_truncated_stream_still_yields_what_arrived() {
        // A client abort cuts the stream mid-flight. Everything before the cut
        // must still parse, and the half-written frame at the cut is skipped.
        let ping = REAL_SSE
            .windows(11)
            .position(|w| w == b"event: ping")
            .expect("fixture has a ping");
        let cut = &REAL_SSE[..ping + 20]; // lands inside the ping frame
        let summary = summarize_anthropic_sse(cut);

        assert_eq!(summary.usage.input_tokens, 12, "message_start survived");
        assert_eq!(
            summary.usage.output_tokens, 1,
            "only the message_start placeholder; message_delta never arrived"
        );
        assert_eq!(summary.stop_reason, None, "it never got that far");
    }

    #[test]
    fn a_frame_cut_in_half_is_skipped_rather_than_half_read() {
        // Truncating mid-JSON must not produce a partially-populated usage.
        let head = &REAL_SSE[..120];
        let summary = summarize_anthropic_sse(head);
        assert_eq!(summary.event_count, 0);
        assert_eq!(summary.usage.source, UsageSource::Absent);
    }

    #[test]
    fn handles_crlf_line_endings() {
        let raw = b"event: message_delta\r\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"},\"usage\":{\"output_tokens\":9}}\r\n\r\n";
        let summary = summarize_anthropic_sse(raw);
        assert_eq!(summary.stop_reason.as_deref(), Some("max_tokens"));
        assert_eq!(summary.usage.output_tokens, 9);
    }

    #[test]
    fn reads_request_shape_without_opening_it_twice() {
        let body = br#"{"model":"claude-opus-5","system":[{"type":"text","text":"abcdefghij"}],"thinking":{"type":"adaptive"},"tools":[{"name":"a"},{"name":"b"}],"messages":[{"role":"user","content":[{"type":"image","source":{}},{"type":"text","text":"hi"}]},{"role":"assistant","content":"ok"}]}"#;
        let shape = Shape::from_anthropic_request(body);
        assert_eq!(shape.message_count, 2);
        assert_eq!(shape.tool_count, 2);
        assert_eq!(shape.system_bytes, 10);
        assert!(shape.has_images);
        assert!(shape.thinking_enabled);
    }

    #[test]
    fn thinking_disabled_is_not_thinking_enabled() {
        let body = br#"{"thinking":{"type":"disabled"},"messages":[]}"#;
        assert!(!Shape::from_anthropic_request(body).thinking_enabled);
    }

    #[test]
    fn a_plain_string_system_prompt_still_counts() {
        let body = br#"{"system":"twelve chars","messages":[]}"#;
        assert_eq!(Shape::from_anthropic_request(body).system_bytes, 12);
    }

    #[test]
    fn junk_shapes_to_defaults_rather_than_failing() {
        assert_eq!(Shape::from_anthropic_request(b"not json"), Shape::default());
    }

    #[test]
    fn parses_the_user_agent_claude_code_actually_sends() {
        let (name, version) = harness_from_user_agent("claude-cli/2.1.233 (external, cli)");
        assert_eq!(name.as_deref(), Some("claude-cli"));
        assert_eq!(version.as_deref(), Some("2.1.233"));
    }

    #[test]
    fn a_user_agent_without_a_version_still_names_the_harness() {
        let (name, version) = harness_from_user_agent("curl");
        assert_eq!(name.as_deref(), Some("curl"));
        assert_eq!(version, None);
        assert_eq!(harness_from_user_agent(""), (None, None));
    }

    #[test]
    fn ids_sort_by_time_and_do_not_collide_within_a_millisecond() {
        let ids: Vec<String> = (0..1000).map(|_| new_id()).collect();
        let mut sorted = ids.clone();
        sorted.sort();
        assert_eq!(ids, sorted, "ids must be time-sortable as written");
        let unique: std::collections::HashSet<_> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len(), "collision");
    }

    #[test]
    fn the_short_tail_is_distinguishing_not_just_a_counter() {
        // The CLI shows the last six characters. A run-local counter alone
        // makes the first record of every run look identical.
        let tail = |id: &String| id[id.len() - 6..].to_string();
        let ids: Vec<String> = (0..4).map(|_| new_id()).collect();

        // The salt is per process, so it is the same in every id of a run and
        // is what separates two gateways started at the same millisecond.
        //
        // Its *value* is not assertable here: it is `(pid ^ nanos) & 0xffff`,
        // so any given byte is legitimately zero about once in 256 runs, and a
        // test that rejected that would be flaky rather than stronger.
        let salt_part = |id: &String| tail(id).chars().take(2).collect::<String>();
        let salts: std::collections::HashSet<String> = ids.iter().map(salt_part).collect();
        assert_eq!(salts.len(), 1, "the salt must be stable within a run");

        let tails: std::collections::HashSet<String> = ids.iter().map(tail).collect();
        assert_eq!(tails.len(), ids.len(), "short ids collided within a run");
    }

    #[test]
    fn captures_thinking_tokens_from_a_real_message_delta() {
        // Captured from a live Claude Code turn through this gateway.
        let raw = br#"{"usage":{"input_tokens":350,"cache_creation_input_tokens":423,"cache_read_input_tokens":38358,"output_tokens":628,"output_tokens_details":{"thinking_tokens":623}}}"#;
        let usage = Usage::from_anthropic_json(raw);
        assert_eq!(usage.output_tokens, 628);
        assert_eq!(
            usage.thinking_tokens, 623,
            "thinking is a share of output, and most of this turn was thinking"
        );
        assert_eq!(usage.cache_read_tokens, 38358);
    }

    #[test]
    fn an_oauth_bearer_is_redacted_but_still_recognisable() {
        // Distinguishing an OAuth bearer from an API key is the whole point of
        // capturing headers; the token itself never is.
        let headers = redact_headers([(
            "authorization",
            "Bearer sk-ant-oat01-SECRETSECRETSECRETSECRET",
        )]);
        let value = &headers["authorization"];
        assert!(value.starts_with("Bearer [redacted"), "{value}");
        assert!(!value.contains("SECRET"), "{value}");
        assert!(value.contains("37 chars"), "the length survives: {value}");
    }

    #[test]
    fn every_credential_header_is_redacted() {
        for name in [
            "authorization",
            "Authorization",
            "x-api-key",
            "X-API-Key",
            "api-key",
            "proxy-authorization",
            "cookie",
            "x-tuneloop-key",
            "x-amz-security-token",
        ] {
            let headers = redact_headers([(name, "SUPERSECRETVALUE")]);
            let stored = headers.values().next().unwrap();
            assert!(!stored.contains("SUPERSECRET"), "{name} leaked: {stored}");
        }
    }

    #[test]
    fn ordinary_headers_are_kept_verbatim() {
        let headers = redact_headers([
            ("user-agent", "claude-cli/2.1.263 (external, cli)"),
            ("anthropic-beta", "context-management-2025-06-27"),
            ("x-claude-code-session-id", "eff4484a-1949-4323"),
        ]);
        assert_eq!(headers["user-agent"], "claude-cli/2.1.263 (external, cli)");
        assert_eq!(headers["anthropic-beta"], "context-management-2025-06-27");
        assert_eq!(headers["x-claude-code-session-id"], "eff4484a-1949-4323");
    }

    #[test]
    fn names_are_normalised_so_a_query_does_not_have_to_guess_case() {
        let headers = redact_headers([("User-Agent", "x"), ("ANTHROPIC-BETA", "y")]);
        assert!(headers.contains_key("user-agent"));
        assert!(headers.contains_key("anthropic-beta"));
    }

    #[test]
    fn repeated_headers_are_joined_rather_than_lost() {
        let headers = redact_headers([("anthropic-beta", "one"), ("anthropic-beta", "two")]);
        assert_eq!(headers["anthropic-beta"], "one, two");
    }

    #[test]
    fn an_absurd_header_value_is_truncated() {
        let huge = "x".repeat(50_000);
        let headers = redact_headers([("x-something", huge.as_str())]);
        let stored = &headers["x-something"];
        assert!(stored.len() < 17_000, "{}", stored.len());
        assert!(stored.contains("truncated, 50000 chars"));
    }

    /// Codex's turn metadata ran to 1,115 characters in prod (2026-10-28),
    /// more with several workspaces: it is evidence of where a session was,
    /// and must survive capture whole.
    #[test]
    fn a_codex_turn_header_is_kept_whole() {
        let workspace = |i: usize| {
            format!(
                r#""/Users/b/router/.claude/worktrees/wt-{i}":{{"associated_remote_urls":{{"origin":"git@github.com:tuneloop/router.git"}},"latest_git_commit_hash":"926701f464689e54b79900bfa8db8951769fbc30","has_changes":false}}"#
            )
        };
        let all: Vec<String> = (0..12).map(workspace).collect();
        let metadata = format!(r#"{{"session_id":"s","workspaces":{{{}}}}}"#, all.join(","));
        assert!(metadata.len() > 2_000, "{}", metadata.len());
        let headers = redact_headers([("x-codex-turn-metadata", metadata.as_str())]);
        assert_eq!(headers["x-codex-turn-metadata"], metadata);
    }

    /// The cut lands on a character, not inside one: a path in another
    /// script is several bytes a character.
    #[test]
    fn a_value_cut_inside_a_character_is_cut_before_it() {
        // The cap falls on the second byte of the first `é`.
        let value = format!("{}{}", "x".repeat(MAX_HEADER_VALUE - 1), "é".repeat(100));
        let headers = redact_headers([("x-something", value.as_str())]);
        assert!(headers["x-something"].contains("truncated"));
    }

    #[test]
    fn a_bare_credential_with_no_scheme_is_still_redacted() {
        let headers = redact_headers([("x-api-key", "sk-ant-api03-NOSPACESHERE")]);
        assert_eq!(headers["x-api-key"], "[redacted, 25 chars]");
    }

    #[test]
    fn extra_sensitive_headers_are_redacted_case_insensitively() {
        let extra = ["x-litellm-api-key", "Ocp-Apim-Subscription-Key"];
        let headers = redact_headers_with(
            [
                ("X-LiteLLM-API-Key", "Bearer sk-litellm-secret"),
                ("ocp-apim-subscription-key", "azure-sub-key-12345"),
                ("x-request-id", "req-42"),
            ],
            &extra,
        );
        assert_eq!(headers["x-litellm-api-key"], "Bearer [redacted, 17 chars]");
        assert_eq!(headers["ocp-apim-subscription-key"], "[redacted, 19 chars]");
        assert_eq!(headers["x-request-id"], "req-42");
    }

    fn headers_of(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn reads_the_subscription_shape_captured_from_a_live_session() {
        let limits = anthropic_limits_from(&headers_of(&[
            ("anthropic-ratelimit-unified-5h-utilization", "0.26"),
            ("anthropic-ratelimit-unified-5h-status", "allowed"),
            ("anthropic-ratelimit-unified-5h-reset", "1788802200"),
            ("anthropic-ratelimit-unified-7d-utilization", "0.03"),
            (
                "anthropic-ratelimit-unified-representative-claim",
                "five_hour",
            ),
            ("anthropic-ratelimit-unified-overage-status", "rejected"),
        ]))
        .expect("a subscription response");

        match limits {
            AnthropicLimits::Subscription {
                five_hour_utilization,
                seven_day_utilization,
                binding_window,
                overage_status,
                ..
            } => {
                assert_eq!(five_hour_utilization, Some(0.26));
                assert_eq!(seven_day_utilization, Some(0.03));
                assert_eq!(binding_window.as_deref(), Some("five_hour"));
                assert_eq!(overage_status.as_deref(), Some("rejected"));
            }
            other => panic!("expected the subscription shape, got {other:?}"),
        }
    }

    #[test]
    fn reads_the_api_key_shape_captured_from_a_live_session() {
        let limits = anthropic_limits_from(&headers_of(&[
            ("anthropic-ratelimit-requests-limit", "20000"),
            ("anthropic-ratelimit-requests-remaining", "19999"),
            ("anthropic-ratelimit-input-tokens-limit", "10000000"),
            ("anthropic-ratelimit-input-tokens-remaining", "9965000"),
            ("anthropic-ratelimit-tokens-limit", "12000000"),
        ]))
        .expect("an api-key response");

        match limits {
            AnthropicLimits::ApiKey {
                requests_limit,
                input_tokens_remaining,
                ..
            } => {
                assert_eq!(requests_limit, Some(20000));
                assert_eq!(input_tokens_remaining, Some(9_965_000));
            }
            other => panic!("expected the api-key shape, got {other:?}"),
        }
    }

    #[test]
    fn the_two_shapes_are_disjoint_so_either_identifies_the_billing_path() {
        let sub = anthropic_limits_from(&headers_of(&[(
            "anthropic-ratelimit-unified-5h-utilization",
            "0.5",
        )]));
        assert!(matches!(sub, Some(AnthropicLimits::Subscription { .. })));

        let key =
            anthropic_limits_from(&headers_of(&[("anthropic-ratelimit-requests-limit", "1")]));
        assert!(matches!(key, Some(AnthropicLimits::ApiKey { .. })));
    }

    #[test]
    fn a_response_without_rate_limit_headers_records_nothing() {
        // Bedrock, for one, reports none of this.
        assert!(
            anthropic_limits_from(&headers_of(&[("content-type", "application/json")])).is_none()
        );
    }

    /// A refusal under a window this code has no name for -- Claude Code
    /// knows `seven_day_opus` and `seven_day_sonnet` -- still says when it
    /// lifts, in the generic reset of whichever window is binding.
    #[test]
    fn a_subscription_refusal_recovers_at_the_unified_reset_whatever_the_window() {
        let refused = headers_of(&[
            ("anthropic-ratelimit-unified-status", "rejected"),
            (
                "anthropic-ratelimit-unified-representative-claim",
                "seven_day_opus",
            ),
            ("anthropic-ratelimit-unified-reset", "1790007600"),
        ]);
        assert_eq!(recovers_at_ms(&refused, b""), Some(1_790_007_600_000));
    }

    /// Codex's own fixture for this refusal, verbatim (openai/codex
    /// `core/tests/suite/client.rs`, `usage_limit_error_emits_rate_limit_event`).
    /// Codex reads the reset from the body (`codex-api/src/api_bridge.rs`).
    #[test]
    fn a_chatgpt_usage_limit_recovers_at_the_reset_in_its_body() {
        let headers = headers_of(&[
            ("x-codex-primary-used-percent", "100.0"),
            ("x-codex-secondary-used-percent", "87.5"),
            ("x-codex-primary-over-secondary-limit-percent", "95.0"),
            ("x-codex-primary-window-minutes", "15"),
            ("x-codex-secondary-window-minutes", "60"),
            ("x-codex-credits-has-credits", "true"),
            ("x-codex-credits-unlimited", "false"),
            ("x-codex-credits-balance", ""),
            (
                "x-codex-rate-limit-reached-type",
                "workspace_member_usage_limit_reached",
            ),
        ]);
        let body = br#"{"error":{"type":"usage_limit_reached","message":"limit reached","resets_at":1704067242,"plan_type":"pro"}}"#;
        assert_eq!(recovers_at_ms(&headers, body), Some(1_704_067_242_000));
    }

    /// Without a reset in the body, the spent window's own: the one at 100%,
    /// not the one with room left. With both spent, the later, since nothing
    /// serves before it.
    #[test]
    fn a_chatgpt_refusal_without_one_reads_the_spent_windows() {
        let window = |primary: &str, secondary: &str| {
            headers_of(&[
                ("x-codex-primary-used-percent", primary),
                ("x-codex-primary-reset-at", "1790000000"),
                ("x-codex-secondary-used-percent", secondary),
                ("x-codex-secondary-reset-at", "1790500000"),
            ])
        };
        assert_eq!(
            recovers_at_ms(&window("100.0", "87.5"), b"{}"),
            Some(1_790_000_000_000)
        );
        assert_eq!(
            recovers_at_ms(&window("100.0", "100.0"), b"{}"),
            Some(1_790_500_000_000)
        );
    }

    /// What the ChatGPT backend sent a Plus account on 2026-10-19, through
    /// this gateway, for both gpt-6.1-sol and gpt-6-luna: an active limit of
    /// `premium` and no `x-premium-*` windows, only the default `x-codex-*`
    /// ones. Here with the 5-hour window spent.
    #[test]
    fn an_active_limit_with_no_windows_of_its_own_reads_the_default_ones() {
        let headers = headers_of(&[
            ("x-codex-active-limit", "premium"),
            ("x-codex-plan-type", "plus"),
            ("x-codex-primary-used-percent", "100"),
            ("x-codex-primary-window-minutes", "300"),
            ("x-codex-primary-reset-at", "1792474213"),
            ("x-codex-primary-reset-after-seconds", "17994"),
            ("x-codex-secondary-used-percent", "3"),
            ("x-codex-secondary-window-minutes", "10080"),
            ("x-codex-secondary-reset-at", "1793019501"),
            ("x-codex-credits-has-credits", "False"),
            ("x-codex-credits-unlimited", "False"),
            ("x-codex-credits-balance", "0"),
        ]);
        assert_eq!(recovers_at_ms(&headers, b""), Some(1_792_474_213_000));
    }

    // ---- plan_state ----------------------------------------------------

    /// Claude Code's own rule, from its header parser: the plan's windows are
    /// spent (`status: rejected`) and extra usage is serving
    /// (`overage-status: allowed` or `allowed_warning`), or newer responses
    /// simply say `overage-in-use: true`.
    #[test]
    fn an_anthropic_response_served_on_extra_usage_is_past_the_plan() {
        let past = PlanState::Past {
            until_ms: Some(1_790_007_600_000),
        };
        for overage in ["allowed", "allowed_warning"] {
            let headers = headers_of(&[
                ("anthropic-ratelimit-unified-status", "rejected"),
                ("anthropic-ratelimit-unified-overage-status", overage),
                ("anthropic-ratelimit-unified-reset", "1790007600"),
            ]);
            assert_eq!(plan_state(&headers), past, "{overage}");
        }
        let explicit = headers_of(&[
            ("anthropic-ratelimit-unified-status", "allowed"),
            ("anthropic-ratelimit-unified-overage-in-use", "true"),
            ("anthropic-ratelimit-unified-reset", "1790007600"),
        ]);
        assert_eq!(plan_state(&explicit), past);
    }

    /// Every captured subscription response so far: within the plan, extra
    /// usage switched off by the organization.
    #[test]
    fn an_anthropic_response_within_its_windows_is_within_the_plan() {
        let headers = headers_of(&[
            ("anthropic-ratelimit-unified-status", "allowed"),
            ("anthropic-ratelimit-unified-overage-status", "rejected"),
            (
                "anthropic-ratelimit-unified-overage-disabled-reason",
                "org_level_disabled",
            ),
            ("anthropic-ratelimit-unified-reset", "1790007600"),
        ]);
        assert_eq!(plan_state(&headers), PlanState::Within);
        let warned = headers_of(&[("anthropic-ratelimit-unified-status", "allowed_warning")]);
        assert_eq!(plan_state(&warned), PlanState::Within, "near, not past");
    }

    /// The ChatGPT backend states no "on credits" at all, so a 200 while a
    /// window reads 100% used is the signal: the plan is spent, so something
    /// else paid. Until that window's reset.
    #[test]
    fn a_chatgpt_response_with_a_spent_window_is_past_the_plan() {
        let headers = headers_of(&[
            ("x-codex-active-limit", "premium"),
            ("x-codex-primary-used-percent", "100"),
            ("x-codex-primary-reset-at", "1792474213"),
            ("x-codex-secondary-used-percent", "40"),
            ("x-codex-secondary-reset-at", "1793019501"),
            ("x-codex-credits-has-credits", "True"),
        ]);
        assert_eq!(
            plan_state(&headers),
            PlanState::Past {
                until_ms: Some(1_792_474_213_000)
            }
        );
    }

    /// The captured Plus response: 1% and 3% used.
    #[test]
    fn a_chatgpt_response_with_room_is_within_the_plan() {
        let headers = headers_of(&[
            ("x-codex-active-limit", "premium"),
            ("x-codex-primary-used-percent", "1"),
            ("x-codex-primary-reset-at", "1792474213"),
            ("x-codex-secondary-used-percent", "3"),
            ("x-codex-secondary-reset-at", "1793019501"),
            ("x-codex-credits-has-credits", "False"),
        ]);
        assert_eq!(plan_state(&headers), PlanState::Within);
    }

    #[test]
    fn a_response_with_no_plan_headers_says_nothing_about_a_plan() {
        assert_eq!(
            plan_state(&headers_of(&[("content-type", "text/event-stream")])),
            PlanState::Unknown
        );
        // An API key's counters are not a plan.
        assert_eq!(
            plan_state(&headers_of(&[("anthropic-ratelimit-requests-limit", "50")])),
            PlanState::Unknown
        );
    }

    /// `x-codex-active-limit` names which family of windows refused, the way
    /// Codex reads it: `codex_other` is `x-codex-other-*`.
    #[test]
    fn a_chatgpt_refusal_reads_the_family_its_active_limit_names() {
        let headers = headers_of(&[
            ("x-codex-active-limit", "codex_other"),
            ("x-codex-other-primary-used-percent", "100"),
            ("x-codex-other-primary-reset-at", "1790200000"),
            ("x-codex-primary-used-percent", "100"),
            ("x-codex-primary-reset-at", "1790900000"),
        ]);
        assert_eq!(recovers_at_ms(&headers, b""), Some(1_790_200_000_000));
    }

    /// Nothing stated, nothing invented: the configured cooldown applies.
    #[test]
    fn a_refusal_that_states_no_reset_recovers_at_nothing() {
        assert_eq!(
            recovers_at_ms(&headers_of(&[]), br#"{"error":{"type":"server_error"}}"#),
            None
        );
        // A window with room left is no reason to wait for its reset.
        let roomy = headers_of(&[
            ("x-codex-primary-used-percent", "40"),
            ("x-codex-primary-reset-at", "1790000000"),
        ]);
        assert_eq!(recovers_at_ms(&roomy, b""), None);
    }

    /// The reset epochs are seconds; everything that compares against
    /// `observed_at_ms` speaks milliseconds, and the boundary is here.
    fn windows(claim: &str) -> Option<AnthropicLimits> {
        anthropic_limits_from(&headers_of(&[
            ("anthropic-ratelimit-unified-5h-status", "rejected"),
            ("anthropic-ratelimit-unified-5h-reset", "1788802200"),
            ("anthropic-ratelimit-unified-7d-reset", "1789300000"),
            ("anthropic-ratelimit-unified-representative-claim", claim),
        ]))
    }

    #[test]
    fn a_refusal_states_when_the_binding_window_resets() {
        assert_eq!(
            windows("five_hour").unwrap().recovers_at_ms(),
            Some(1_788_802_200_000)
        );
    }

    #[test]
    fn the_seven_day_window_is_read_when_it_is_the_one_binding() {
        assert_eq!(
            windows("seven_day").unwrap().recovers_at_ms(),
            Some(1_789_300_000_000)
        );
    }

    #[test]
    fn a_binding_window_we_do_not_recognise_states_nothing() {
        // Rather than guessing which reset it meant. Saying nothing lands on
        // the configured cooldown, which is what this did before.
        assert_eq!(windows("biennial").unwrap().recovers_at_ms(), None);
        assert_eq!(windows("").unwrap().recovers_at_ms(), None);
    }

    #[test]
    fn an_api_key_refusal_states_no_recovery_time() {
        let key = anthropic_limits_from(&headers_of(&[
            ("anthropic-ratelimit-tokens-limit", "12000000"),
            ("anthropic-ratelimit-tokens-reset", "2026-09-16T12:00:00Z"),
        ]))
        .unwrap();
        assert_eq!(key.recovers_at_ms(), None);
    }
}
