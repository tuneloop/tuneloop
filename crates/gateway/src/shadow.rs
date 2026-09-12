//! What the router would have decided, recorded without deciding anything.
//!
//! Shadow mode is the order the plan sets out, and the reason is not caution.
//! A routing rule written before the distribution of turn kinds and cache
//! warmth exists is a rule written against an imagined workload; and the
//! cost-savings figure the product publishes is a *counterfactual*, which is
//! precisely what these columns hold. Both reference gateways shadow their own
//! cost numbers for the same reason.
//!
//! **This runs in the writer, not on the request path.** The hot path's first
//! rule is that it never parses a request body, and shadow mode has to parse
//! every one — it runs on named-model traffic, because `auto` traffic does not
//! exist yet. Running it where the body is *already* parsed for `Shape` costs
//! a live request nothing and keeps the rule intact.
//!
//! That placement buys one caveat, stated rather than discovered later: the
//! writer sees exchanges in **completion** order, so a long turn is scored
//! after shorter ones that started later. Within one conversation that cannot
//! happen, because an agent's next call waits for the previous answer. Across
//! conversations the prefixes differ, so the entries do not meet. What it does
//! mean is that the warmth recorded here is very slightly more pessimistic
//! than a request-path lookup would be, and when the decision moves to the
//! request path it will read from `message_start` at first token instead.

use tuneloop_core::cache::{self, CacheScope, ShadowTable};
use tuneloop_core::record::Usage;
use tuneloop_core::turn::{self, Turn};

use crate::capture::InFlight;

/// Entries kept before expired ones are swept. Generous: an entry is a few
/// tens of bytes and expires on the provider's own clock, so this is a
/// backstop against a pathological client rather than a working limit.
const SHADOW_TABLE_CAPACITY: usize = 100_000;

/// What the router would have decided. Every field lands on the capture
/// record and is read by nothing else.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ShadowDecision {
    pub turn_kind: Option<String>,
    pub harness_prompt_kind: Option<String>,
    pub turn_id: Option<String>,
    pub cache_warmth: Option<String>,
    pub cache_prefix_tokens: Option<u64>,
}

/// The routing decision, run for the record and for nothing else.
pub struct RoutingShadow {
    table: ShadowTable,
}

impl Default for RoutingShadow {
    fn default() -> Self {
        Self::new()
    }
}

impl RoutingShadow {
    pub fn new() -> Self {
        Self {
            table: ShadowTable::new(SHADOW_TABLE_CAPACITY),
        }
    }

    /// Decide in shadow, then record what the response revealed.
    ///
    /// Takes the usage rather than the record, because the observation half
    /// needs what the provider reported and nothing else about it — and
    /// because the two halves must happen in this order. Probing *after*
    /// observing would find the entry this very request just wrote, and every
    /// request would read warm: a 100% accuracy figure that means nothing.
    pub fn decide(&mut self, in_flight: &InFlight, status: u16, usage: &Usage) -> ShadowDecision {
        if !carries_a_decision(in_flight, status) {
            return ShadowDecision::default();
        }
        let Ok(body) = serde_json::from_slice::<serde_json::Value>(&in_flight.request_body) else {
            return ShadowDecision::default();
        };

        let read = turn::read_of(
            in_flight.wire,
            |name| in_flight.request_headers.get(name).map(String::as_str),
            &body,
        );
        let anchors = cache::anchors_of(&body, in_flight.wire);
        let scope = CacheScope::new(
            // Self-hosted: one credential-owning account, so the partition
            // does nothing here and is correct. A hosted deployment passes the
            // account instead — see `CacheScope`.
            CacheScope::SELF_HOSTED,
            &in_flight.provider_id,
            &in_flight.model_upstream,
        );

        let warmth = self.table.probe(scope, &anchors, in_flight.received_at_ms);

        self.table.observe(
            scope,
            &anchors,
            usage.cache_read_tokens + usage.cache_creation_tokens,
            in_flight.received_at_ms,
        );

        ShadowDecision {
            turn_kind: Some(read.turn.as_str().to_string()),
            harness_prompt_kind: match read.turn {
                Turn::Harness(prompt) => Some(prompt.as_str().to_string()),
                _ => None,
            },
            turn_id: read.turn_id,
            cache_warmth: Some(warmth.as_str().to_string()),
            cache_prefix_tokens: warmth.is_warm().then(|| warmth.tokens()),
        }
    }
}

/// Whether a router would have had anything to say about this request.
///
/// Three exclusions, each of which would otherwise corrupt the number this
/// exists to produce rather than merely add noise to it:
///
/// - **Unmatched routes.** Telemetry posts and whatever else a harness calls;
///   there is no model and no conversation.
/// - **`count_tokens`.** Claude Code calls it constantly and it carries the
///   full conversation, so every one would read as a fresh developer ask and
///   inflate the share of traffic that carries a decision — the headline
///   number here.
/// - **Errors.** A 4xx or 5xx reports no usage, so observing it would record
///   a prefix as worth nothing. `observe` already ignores a zero, but the
///   *probe* would still be recorded as a prediction nothing can score.
fn carries_a_decision(in_flight: &InFlight, status: u16) -> bool {
    !in_flight.unmatched_route
        && !in_flight.path.ends_with("/count_tokens")
        && (200..300).contains(&status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tuneloop_core::config::Wire;
    use tuneloop_core::record::UsageSource;

    fn in_flight(body: &str) -> InFlight {
        let mut flight =
            InFlight::begin("tl_ab", "POST", "/v1/messages", &http::HeaderMap::new());
        flight.wire = Wire::AnthropicMessages;
        flight.provider_id = "anthropic".to_string();
        flight.model_upstream = "claude-opus-5".to_string();
        flight.request_body = bytes::Bytes::from(body.to_string());
        flight
    }

    fn usage(cache_read: u64, cache_creation: u64) -> Usage {
        Usage {
            source: UsageSource::Reported,
            cache_read_tokens: cache_read,
            cache_creation_tokens: cache_creation,
            ..Usage::default()
        }
    }

    /// A trimmed Claude Code body: the breakpoint on the second system block,
    /// and an ask that is not a tool result.
    fn ask(text: &str) -> String {
        format!(
            r#"{{"model":"claude-opus-5",
                "system":[{{"type":"text","text":"billing"}},
                          {{"type":"text","text":"You are Claude Code.","cache_control":{{"type":"ephemeral"}}}}],
                "messages":[{{"role":"user","content":[{{"type":"text","text":"{text}"}}]}}]}}"#
        )
    }

    #[test]
    fn a_developers_ask_is_recorded_as_one() {
        let flight = in_flight(&ask("add a retry"));
        let got = RoutingShadow::new().decide(&flight, 200, &usage(0, 41_928));

        assert_eq!(got.turn_kind.as_deref(), Some("user"));
        assert_eq!(got.harness_prompt_kind, None);
        assert_eq!(got.cache_warmth.as_deref(), Some("cold"));
        assert_eq!(got.cache_prefix_tokens, None);
    }

    /// The two halves, in order. Probing after observing would find the entry
    /// this very request just wrote, and every request would read warm.
    #[test]
    fn a_request_never_reads_the_entry_it_is_about_to_write() {
        let flight = in_flight(&ask("first"));
        let got = RoutingShadow::new().decide(&flight, 200, &usage(0, 41_928));
        assert_eq!(got.cache_warmth.as_deref(), Some("cold"));
    }

    #[test]
    fn the_next_turn_reads_warm_with_the_prefix_the_provider_reported() {
        let mut shadow = RoutingShadow::new();

        let first = in_flight(&ask("first"));
        shadow.decide(&first, 200, &usage(0, 41_928));

        let mut second = in_flight(&ask("second"));
        second.received_at_ms = first.received_at_ms + 1_000;
        let got = shadow.decide(&second, 200, &usage(41_928, 200));

        assert_eq!(got.cache_warmth.as_deref(), Some("warm"));
        assert_eq!(got.cache_prefix_tokens, Some(41_928));
    }

    #[test]
    fn the_harness_talking_to_itself_is_named() {
        let body = r#"{"max_tokens":64,
            "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
            "messages":[{"role":"user","content":"<transcript></transcript>"}]}"#;
        let got = RoutingShadow::new().decide(&in_flight(body), 200, &usage(0, 0));

        assert_eq!(got.turn_kind.as_deref(), Some("harness"));
        assert_eq!(got.harness_prompt_kind.as_deref(), Some("security_monitor"));
    }

    /// Claude Code calls `count_tokens` constantly with the full conversation,
    /// so counting those as developer asks would inflate the one number this
    /// whole exercise exists to produce.
    #[test]
    fn count_tokens_is_not_a_turn() {
        let mut flight = in_flight(&ask("add a retry"));
        flight.path = "/v1/messages/count_tokens".to_string();
        let got = RoutingShadow::new().decide(&flight, 200, &usage(0, 0));

        assert_eq!(got, ShadowDecision::default());
    }

    #[test]
    fn a_failed_request_is_not_scored() {
        let flight = in_flight(&ask("add a retry"));
        assert_eq!(
            RoutingShadow::new().decide(&flight, 429, &usage(0, 0)),
            ShadowDecision::default()
        );
    }

    #[test]
    fn an_unmatched_route_is_not_scored() {
        let mut flight = in_flight("{}");
        flight.unmatched_route = true;
        assert_eq!(
            RoutingShadow::new().decide(&flight, 200, &usage(0, 0)),
            ShadowDecision::default()
        );
    }

    /// The tenancy boundary, reached through the writer rather than the table
    /// directly: two providers serving the same model id are two caches.
    #[test]
    fn two_providers_serving_one_model_id_do_not_share() {
        let mut shadow = RoutingShadow::new();

        let mut zai = in_flight(&ask("hello"));
        zai.provider_id = "zai".to_string();
        zai.model_upstream = "glm-5.2".to_string();
        shadow.decide(&zai, 200, &usage(0, 41_928));

        let mut other = in_flight(&ask("hello"));
        other.provider_id = "openrouter".to_string();
        other.model_upstream = "glm-5.2".to_string();
        other.received_at_ms = zai.received_at_ms + 1_000;

        assert_eq!(
            shadow.decide(&other, 200, &usage(0, 0)).cache_warmth.as_deref(),
            Some("cold")
        );
    }

    /// Codex states the turn id and continuations inherit it, which is what
    /// makes "how many calls did this decision govern" a group-by rather than
    /// an inference.
    #[test]
    fn a_codex_turn_id_is_carried_onto_the_record() {
        let metadata = r#"{"turn_id":"01a0920e-786f","thread_source":"user"}"#;
        let mut headers = http::HeaderMap::new();
        headers.insert("x-codex-turn-metadata", metadata.parse().unwrap());

        let mut flight = InFlight::begin("tl_ab", "POST", "/v1/responses", &headers);
        flight.wire = Wire::OpenaiResponses;
        flight.provider_id = "openai".to_string();
        flight.model_upstream = "gpt-5.3".to_string();
        flight.request_body = bytes::Bytes::from(
            r#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"go"}]}]}"#,
        );

        let got = RoutingShadow::new().decide(&flight, 200, &usage(0, 12_000));
        assert_eq!(got.turn_kind.as_deref(), Some("user"));
        assert_eq!(got.turn_id.as_deref(), Some("01a0920e-786f"));
    }
}
