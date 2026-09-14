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
//! That placement buys one caveat, and the caveat as first stated was wrong in
//! both halves — which is worth keeping, because a note claiming an error is
//! harmless is exactly the kind that stops being re-derived.
//!
//! It said: the writer sees exchanges in **completion** order, so a long turn
//! is scored after shorter ones that started later; within one conversation
//! that cannot happen, because an agent's next call waits for the previous
//! answer; so the warmth recorded here is very slightly more *pessimistic* than
//! a request-path lookup would be.
//!
//! Neither held. A subagent runs concurrently with its parent, so out-of-order
//! scoring happens inside one conversation routinely. And the error it produced
//! was a false **warm** — the expensive direction, not the safe one: thirteen
//! of them over 782 scored cluster requests, against zero in every replay.
//!
//! The cause was one clock, not the thread. Both `probe` and `observe` stamped
//! the request's arrival, so a subagent received later and answered sooner left
//! an entry dated from *its* arrival that the parent, probing from earlier,
//! read as live. `observe` now stamps `message_start` — carried through the
//! channel on [`Captured::first_byte_at_ms`], because the writer has no way to
//! recover it — and a `cache::Entry` is live over an interval rather than until
//! an expiry. The inversion is no longer a bug to fix; it is unrepresentable.

use std::sync::Arc;

use tuneloop_core::cache::{self, CacheScope, PrefixTable};
use tuneloop_core::record::Usage;
use tuneloop_core::turn::{self, Turn};

use crate::capture::Captured;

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
    table: Arc<dyn PrefixTable>,
}

impl RoutingShadow {
    pub fn new(table: Arc<dyn PrefixTable>) -> Self {
        Self { table }
    }

    /// Decide in shadow, then record what the response revealed.
    ///
    /// Takes the usage rather than the record, because the observation half
    /// needs what the provider reported and nothing else about it — and
    /// because the two halves must happen in this order. Probing *after*
    /// observing would find the entry this very request just wrote, and every
    /// request would read warm: a 100% accuracy figure that means nothing.
    ///
    /// The two halves also read **different clocks**, and that is the whole of
    /// the correction this carries. A probe asks what was live when the request
    /// arrived; an observation records what the provider reported at
    /// `message_start`, which is a stream's length later. Stamping arrival on
    /// both — which this did — let a short subagent scored ahead of its longer
    /// parent leave an entry the parent read as live, having probed from before
    /// the sibling was written. Thirteen false warms on the cluster, against
    /// zero in every replay, and no bug in the table at all.
    pub async fn decide(&self, captured: &Captured, usage: &Usage) -> ShadowDecision {
        if !carries_a_decision(captured) {
            return ShadowDecision::default();
        }
        let in_flight = &captured.in_flight;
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

        // Arrival: what a request-path probe would have found, which is what
        // this column is a stand-in for until the decision moves there.
        //
        // A store that did not answer is recorded as nothing at all, not as
        // cold. This column is scored against `cache_read_tokens` on the same
        // row, so a prediction we did not actually make would enter that
        // accuracy figure as though we had.
        let warmth = match self
            .table
            .probe(scope, &anchors, in_flight.received_at_ms)
            .await
        {
            Ok(warmth) => Some(warmth),
            Err(error) => {
                tracing::warn!(%error, "prefix table unavailable on probe; recording no warmth");
                None
            }
        };

        // `message_start`: when the provider actually reported holding this.
        if let Err(error) = self
            .table
            .observe(
                scope,
                &anchors,
                usage.cache_read_tokens + usage.cache_creation_tokens,
                captured.observed_at_ms(),
            )
            .await
        {
            // The next turn reads cold and rebuilds a prefix that was in fact
            // live: a miss, not a wrong answer. Worth a line, not a failure.
            tracing::warn!(%error, "prefix table unavailable on observe; entry not recorded");
        }

        ShadowDecision {
            turn_kind: Some(read.turn.as_str().to_string()),
            harness_prompt_kind: match read.turn {
                Turn::Harness(prompt) => Some(prompt.as_str().to_string()),
                _ => None,
            },
            turn_id: read.turn_id,
            cache_warmth: warmth.map(|w| w.as_str().to_string()),
            cache_prefix_tokens: warmth.filter(|w| w.is_warm()).map(|w| w.tokens()),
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
fn carries_a_decision(captured: &Captured) -> bool {
    !captured.in_flight.unmatched_route
        && !captured.in_flight.path.ends_with("/count_tokens")
        && (200..300).contains(&captured.status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::InFlight;
    use tuneloop_core::cache::LocalTable;
    use tuneloop_core::config::Wire;
    use tuneloop_core::record::UsageSource;

    /// A shadow over a table of its own, so no test can see another's entries.
    fn shadow() -> RoutingShadow {
        RoutingShadow::new(Arc::new(LocalTable::default()))
    }

    fn in_flight(body: &str) -> InFlight {
        let mut flight = InFlight::begin("tl_ab", "POST", "/v1/messages", &http::HeaderMap::new());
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

    /// An exchange as the writer sees it. `took_ms` is the gap from arrival to
    /// `message_start` — the two clocks this module has to keep apart, so the
    /// helper makes stating them unavoidable rather than convenient.
    fn exchange(in_flight: InFlight, status: u16, took_ms: u64) -> Captured {
        let first_byte_at_ms = in_flight.received_at_ms + took_ms;
        Captured {
            in_flight,
            status,
            error_kind: None,
            upstream_request_id: None,
            response_body: bytes::Bytes::new(),
            response_headers: Default::default(),
            response_truncated: false,
            ttft_ms: Some(took_ms),
            duration_ms: took_ms,
            dispatch_ms: Some(1),
            upstream_ttft_ms: Some(took_ms),
            classifier_ms: None,
            first_byte_at_ms: Some(first_byte_at_ms),
            client_aborted: false,
        }
    }

    /// The common case: a turn answered promptly and scored in order.
    fn served(body: &str) -> Captured {
        exchange(in_flight(body), 200, 500)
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

    #[tokio::test]
    async fn a_developers_ask_is_recorded_as_one() {
        let got = shadow()
            .decide(&served(&ask("add a retry")), &usage(0, 41_928))
            .await;

        assert_eq!(got.turn_kind.as_deref(), Some("user"));
        assert_eq!(got.harness_prompt_kind, None);
        assert_eq!(got.cache_warmth.as_deref(), Some("cold"));
        assert_eq!(got.cache_prefix_tokens, None);
    }

    /// The two halves, in order. Probing after observing would find the entry
    /// this very request just wrote, and every request would read warm.
    #[tokio::test]
    async fn a_request_never_reads_the_entry_it_is_about_to_write() {
        let got = shadow()
            .decide(&served(&ask("first")), &usage(0, 41_928))
            .await;
        assert_eq!(got.cache_warmth.as_deref(), Some("cold"));
    }

    #[tokio::test]
    async fn the_next_turn_reads_warm_with_the_prefix_the_provider_reported() {
        let shadow = shadow();

        // Answered 500ms in, so the entry is dated from there.
        let first = served(&ask("first"));
        shadow.decide(&first, &usage(0, 41_928)).await;

        let mut second = in_flight(&ask("second"));
        second.received_at_ms = first.in_flight.received_at_ms + 1_000;
        let got = shadow
            .decide(&exchange(second, 200, 500), &usage(41_928, 200))
            .await;

        assert_eq!(got.cache_warmth.as_deref(), Some("warm"));
        assert_eq!(got.cache_prefix_tokens, Some(41_928));
    }

    /// The other half of the clock, and the half the inversion test cannot
    /// see: a prefix's five minutes run from when the provider reported
    /// holding it, not from when we asked.
    ///
    /// A long turn makes the two visibly different. This one arrives at 0 and
    /// reaches `message_start` four minutes later, so the entry is live until
    /// nine. Dated from arrival it would expire at five — and the next turn,
    /// six minutes in, would rebuild a prefix the provider was still holding.
    /// A false cold rather than a false warm, so it costs money quietly
    /// instead of loudly.
    #[tokio::test]
    async fn a_prefix_lives_from_when_the_provider_reported_it() {
        const MINUTE: u64 = 60_000;
        let shadow = shadow();

        let slow = in_flight(&ask("rewrite the migration"));
        let start = slow.received_at_ms;
        shadow
            .decide(&exchange(slow, 200, 4 * MINUTE), &usage(0, 41_928))
            .await;

        let mut next = in_flight(&ask("now run it"));
        next.received_at_ms = start + 6 * MINUTE;
        let ex = exchange(next, 200, 500);
        eprintln!(
            "DBG start={start} observed_first={} probe_at={}",
            start + 4 * MINUTE,
            ex.in_flight.received_at_ms
        );
        let got = shadow.decide(&ex, &usage(41_928, 200)).await;

        assert_eq!(
            got.cache_warmth.as_deref(),
            Some("warm"),
            "the provider reported this prefix at four minutes, so it is live until nine"
        );
    }

    /// The thirteen false warms, in the shape they actually occurred.
    ///
    /// The writer drains in completion order, so a subagent received *after*
    /// its parent but answering in a fraction of the time is scored first. Both
    /// sides used to stamp arrival, which dated the subagent's entry from 10s
    /// and let the parent — probing from 0s — read it as live: warm on a prefix
    /// built by a request that, from its point of view, had not happened.
    ///
    /// All thirteen were on one Bedrock model added after the replay corpus was
    /// captured, which is why no replay could have caught this and why it is
    /// pinned here instead.
    #[tokio::test]
    async fn a_sibling_scored_out_of_order_does_not_fabricate_a_warm_prefix() {
        let shadow = shadow();

        let parent = in_flight(&ask("plan the migration"));
        let start = parent.received_at_ms;

        // Received 10s later, answered in 3s, and scored first.
        let mut subagent = in_flight(&ask("plan the migration"));
        subagent.received_at_ms = start + 10_000;
        shadow
            .decide(&exchange(subagent, 200, 3_000), &usage(0, 41_928))
            .await;

        // The parent, scored second, asking about the moment it arrived.
        let got = shadow
            .decide(&exchange(parent, 200, 20_000), &usage(0, 41_928))
            .await;
        assert_eq!(
            got.cache_warmth.as_deref(),
            Some("cold"),
            "nothing was cached when this request arrived"
        );
        assert_eq!(got.cache_prefix_tokens, None);
    }

    #[tokio::test]
    async fn the_harness_talking_to_itself_is_named() {
        let body = r#"{"max_tokens":64,
            "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
            "messages":[{"role":"user","content":"<transcript></transcript>"}]}"#;
        let got = shadow().decide(&served(body), &usage(0, 0)).await;

        assert_eq!(got.turn_kind.as_deref(), Some("harness"));
        assert_eq!(got.harness_prompt_kind.as_deref(), Some("security_monitor"));
    }

    /// Claude Code calls `count_tokens` constantly with the full conversation,
    /// so counting those as developer asks would inflate the one number this
    /// whole exercise exists to produce.
    #[tokio::test]
    async fn count_tokens_is_not_a_turn() {
        let mut flight = in_flight(&ask("add a retry"));
        flight.path = "/v1/messages/count_tokens".to_string();
        let got = shadow()
            .decide(&exchange(flight, 200, 500), &usage(0, 0))
            .await;

        assert_eq!(got, ShadowDecision::default());
    }

    #[tokio::test]
    async fn a_failed_request_is_not_scored() {
        let flight = in_flight(&ask("add a retry"));
        assert_eq!(
            shadow()
                .decide(&exchange(flight, 429, 500), &usage(0, 0))
                .await,
            ShadowDecision::default()
        );
    }

    #[tokio::test]
    async fn an_unmatched_route_is_not_scored() {
        let mut flight = in_flight("{}");
        flight.unmatched_route = true;
        assert_eq!(
            shadow()
                .decide(&exchange(flight, 200, 500), &usage(0, 0))
                .await,
            ShadowDecision::default()
        );
    }

    /// The tenancy boundary, reached through the writer rather than the table
    /// directly: two providers serving the same model id are two caches.
    #[tokio::test]
    async fn two_providers_serving_one_model_id_do_not_share() {
        let shadow = shadow();

        let mut zai = in_flight(&ask("hello"));
        zai.provider_id = "zai".to_string();
        zai.model_upstream = "glm-5.2".to_string();
        let received_at_ms = zai.received_at_ms;
        shadow
            .decide(&exchange(zai, 200, 500), &usage(0, 41_928))
            .await;

        let mut other = in_flight(&ask("hello"));
        other.provider_id = "openrouter".to_string();
        other.model_upstream = "glm-5.2".to_string();
        other.received_at_ms = received_at_ms + 1_000;

        assert_eq!(
            shadow
                .decide(&exchange(other, 200, 500), &usage(0, 0))
                .await
                .cache_warmth
                .as_deref(),
            Some("cold")
        );
    }

    /// Codex states the turn id and continuations inherit it, which is what
    /// makes "how many calls did this decision govern" a group-by rather than
    /// an inference.
    #[tokio::test]
    async fn a_codex_turn_id_is_carried_onto_the_record() {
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

        let got = shadow()
            .decide(&exchange(flight, 200, 500), &usage(0, 12_000))
            .await;
        assert_eq!(got.turn_kind.as_deref(), Some("user"));
        assert_eq!(got.turn_id.as_deref(), Some("01a0920e-786f"));
    }
}
