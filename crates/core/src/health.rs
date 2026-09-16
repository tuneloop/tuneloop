//! Which models are believed unable to serve right now, and until when.
//!
//! §3.2 is the reason this exists rather than the retry alone. A fallback
//! changes [`crate::cache::CacheScope`], so the prompt-cache prefix is rebuilt
//! from scratch — measured at 39,233 tokens written against a warm 38.8k read.
//! The retry pays that rebuild *and* a wasted round trip; the memo pays only the
//! rebuild, and only until the cooldown lapses. So the first request to hit a
//! rate-limited option pays for the discovery and every request after it avoids
//! the option at decision time, for free.
//!
//! ## Why this is not a table
//!
//! A pin is per-lineage and must be shared across pods, hence Redis. Health is a
//! handful of model ids and a timestamp each, and every pod would converge on
//! the same answer within one request anyway. So it is an in-process snapshot,
//! which keeps the inheriting path free of a new round trip — the thing
//! auto-routing.md §4 guards most jealously.
//!
//! The shape is `auth.rs`'s `KeySet`: an `Arc<RwLock<..>>` read on every request
//! and written rarely. The trait is here for the same reason [`crate::pin::PinTable`]
//! has one — so the replay harness and the tests can run in memory — but note
//! what a Redis implementation would look like, because it is *not* the pin's
//! shape: these methods are **synchronous**, deliberately, and a shared
//! implementation would be a background task refreshing this snapshot rather
//! than an `await` in front of a developer's first token.

use crate::constants::MAX_HEALTH_COOLDOWN_MS;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

/// What the gateway currently believes about a model's ability to serve.
///
/// Transient, and that is what separates it from [`crate::routing::ModelFacts::unavailable`]:
/// that one is *the provider resolves and is missing the credential it asked
/// for*, a permanent config fact with a different right answer. Telling the two
/// apart is exactly what the new [`crate::routing::RouteReason`] has to report,
/// so they are never folded into one field.
pub trait Health: Send + Sync {
    /// Whether this **gateway** model id is in cooldown as of `now_ms`.
    ///
    /// Read on the decision path, so it must not block. See the module doc.
    fn is_down(&self, gateway_model: &str, now_ms: u64) -> bool;

    /// Mark it unable to serve for `cooldown_ms` from `now_ms`.
    ///
    /// Called from the capture side of the failure arms, from the same
    /// predicate that decides whether to retry — so that "what we retried on"
    /// and "what we avoid next time" can never drift apart.
    fn mark_down(&self, gateway_model: &str, now_ms: u64, cooldown_ms: u64);
}

/// Whether an outcome says the **model** cannot serve right now, rather than
/// saying something about the request.
///
/// §3.6, in one named predicate so that it can be tested and pointed at — and,
/// more importantly, so that "what we retry onto a sibling" and "what we avoid
/// next time" can never drift apart. Both halves of this feature call this.
///
/// What is deliberately absent is the whole 4xx family below 429. A 400 fails
/// identically on the sibling, having paid a prompt-cache rebuild first. A 401
/// or 403 is a misconfiguration, and routing silently around it is precisely
/// what auto-routing.md §8 forbids: the operator would see a working gateway
/// and a mysterious bill, with nothing in the data to say why.
///
/// 5xx is likewise not blanket. A 500 is the upstream failing at this request,
/// and there is no evidence a sibling would do better; 502 is in because it is
/// the status this gateway itself returns when it could not reach the upstream
/// at all (`error::upstream_unreachable`), which is the §13 shape.
pub fn worth_avoiding(status: u16) -> bool {
    matches!(
        status,
        // Rate limited, and Anthropic's own "overloaded, try again".
        429 | 529
        // Temporarily unavailable. auto-routing.md §13 is fourteen of these,
        // from Bedrock, inside one 33-minute window.
        | 503
        // We never reached an upstream. Not the model's fault in any strict
        // sense, but a sibling on another provider is exactly the thing that
        // would have answered.
        | 502
    )
}

/// How long to avoid a model, given whatever its refusal said about recovery.
///
/// `recovers_at_ms` is [`crate::record::AnthropicLimits::recovers_at_ms`] —
/// present only when the upstream named a window and an epoch we understood.
///
/// The configured value becomes a **floor rather than an answer**, which is the
/// whole change. It stays exactly right for the failure this feature was built
/// for — auto-routing.md §13's Bedrock 503s carry no such header, so they land
/// on `None` and behave as they always have — and stops being a guess for the
/// one case that can state its own recovery time.
///
/// Both bounds are one-sided on purpose. A stated reset may only ever *lengthen*
/// the cooldown: a header claiming recovery in ten seconds would otherwise
/// shorten an operator's deliberate number on the say-so of the party that just
/// refused us. And it may lengthen it only as far as [`MAX_HEALTH_COOLDOWN_MS`].
///
/// The `max` is applied last so that a configured cooldown above the cap is
/// honoured. Writing this as a single `clamp` would panic in that case, which
/// is what `a_configured_cooldown_above_the_cap_is_still_honoured` holds still.
pub fn cooldown_ms(recovers_at_ms: Option<u64>, now_ms: u64, configured_ms: u64) -> u64 {
    // Saturating, because a reset in the past — clock skew, or a header read
    // later than it was written — must read as "states nothing", never wrap
    // into a cooldown of forever.
    let stated = recovers_at_ms.map_or(0, |at| at.saturating_sub(now_ms));
    configured_ms.max(stated.min(MAX_HEALTH_COOLDOWN_MS))
}

/// A [`Health`] that answers "everything is fine".
///
/// For the callers that ask *where* a turn lands rather than what is up: the
/// shipped-config tests, the replay harness, and every branch-table test that
/// predates the memo. Also what a gateway with no capture has, since nothing
/// would ever write to it.
pub struct AlwaysUp;

impl Health for AlwaysUp {
    fn is_down(&self, _gateway_model: &str, _now_ms: u64) -> bool {
        false
    }

    fn mark_down(&self, _gateway_model: &str, _now_ms: u64, _cooldown_ms: u64) {}
}

/// The in-process memo: model id → the instant it may be tried again.
#[derive(Clone, Default)]
pub struct LocalHealth {
    down_until_ms: Arc<RwLock<HashMap<String, u64>>>,
}

impl LocalHealth {
    pub fn new() -> Self {
        Self::default()
    }

    /// What is currently in cooldown, newest expiry first — for `/healthz` and
    /// for a test that wants to assert on the memo rather than through it.
    pub fn down(&self, now_ms: u64) -> Vec<(String, u64)> {
        let mut out: Vec<_> = self
            .read()
            .iter()
            .filter(|(_, &until)| until > now_ms)
            .map(|(model, &until)| (model.clone(), until))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, HashMap<String, u64>> {
        // A poisoned lock here means a panic while holding it, which for a
        // `HashMap<String, u64>` cannot leave a value half-written. Recovering
        // beats propagating a panic into the request path over a memo whose
        // worst wrong answer is one avoidable round trip.
        self.down_until_ms
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Health for LocalHealth {
    fn is_down(&self, gateway_model: &str, now_ms: u64) -> bool {
        // Expiry is read rather than swept. A lapsed entry is the same answer as
        // an absent one, and sweeping would need a writer on the read path --
        // which is the one path this type exists to keep cheap. The map is
        // bounded by the number of configured tier options, so nothing grows.
        self.read()
            .get(gateway_model)
            .is_some_and(|&until| until > now_ms)
    }

    fn mark_down(&self, gateway_model: &str, now_ms: u64, cooldown_ms: u64) {
        let until = now_ms.saturating_add(cooldown_ms);
        let mut map = self
            .down_until_ms
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // The later expiry wins, so a second failure during a cooldown extends
        // it rather than shortening it. Taking the newest write instead would
        // let a stale-but-later-arriving mark cut a live cooldown short.
        let entry = map.entry(gateway_model.to_string()).or_insert(until);
        *entry = (*entry).max(until);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60_000;

    #[test]
    fn a_model_nobody_marked_is_up() {
        let health = LocalHealth::new();
        assert!(!health.is_down("claude-opus-5", 0));
    }

    #[test]
    fn a_marked_model_is_down_until_its_cooldown_lapses() {
        let health = LocalHealth::new();
        health.mark_down("claude-opus-5", 1_000, MINUTE);

        assert!(health.is_down("claude-opus-5", 1_000));
        assert!(health.is_down("claude-opus-5", 1_000 + MINUTE - 1));
        // The boundary is exclusive: at the expiry instant it is available
        // again, which is what "down *until*" means.
        assert!(!health.is_down("claude-opus-5", 1_000 + MINUTE));
    }

    #[test]
    fn one_model_going_down_says_nothing_about_its_sibling() {
        let health = LocalHealth::new();
        health.mark_down("claude-opus-5", 0, MINUTE);
        assert!(!health.is_down("claude-sonnet-5", 0));
    }

    /// A second failure inside a cooldown must not shorten it. Marking at
    /// `t=30s` with a 60s cooldown has to reach `t=90s`, and an implementation
    /// that simply overwrote would be indistinguishable here — which is why the
    /// out-of-order case below is tested too.
    #[test]
    fn a_second_failure_extends_the_cooldown() {
        let health = LocalHealth::new();
        health.mark_down("claude-opus-5", 0, MINUTE);
        health.mark_down("claude-opus-5", 30_000, MINUTE);
        assert!(health.is_down("claude-opus-5", 89_000));
        assert!(!health.is_down("claude-opus-5", 90_000));
    }

    /// Two failures recorded out of order. The capture side writes these, and it
    /// drains in completion order rather than arrival order, so an older mark
    /// can land after a newer one — and must not cut the live cooldown short.
    #[test]
    fn a_late_arriving_older_mark_does_not_cut_a_cooldown_short() {
        let health = LocalHealth::new();
        health.mark_down("claude-opus-5", 30_000, MINUTE);
        health.mark_down("claude-opus-5", 0, MINUTE);
        assert!(health.is_down("claude-opus-5", 89_000));
    }

    #[test]
    fn the_report_lists_only_what_is_still_in_cooldown() {
        let health = LocalHealth::new();
        health.mark_down("claude-opus-5", 0, MINUTE);
        health.mark_down("claude-haiku-4-5", 0, 2 * MINUTE);

        let down = health.down(0);
        assert_eq!(
            down,
            vec![
                ("claude-haiku-4-5".to_string(), 2 * MINUTE),
                ("claude-opus-5".to_string(), MINUTE),
            ]
        );
        assert_eq!(
            health.down(MINUTE),
            vec![("claude-haiku-4-5".to_string(), 2 * MINUTE)]
        );
        assert!(health.down(2 * MINUTE).is_empty());
    }

    /// §3.6's taxonomy, both halves. The refusals matter more than the
    /// acceptances: each one is a request that would pay a prefix rebuild to
    /// fail in exactly the same way, or an operator error this would hide.
    #[test]
    fn only_the_failures_a_sibling_could_have_answered_are_worth_avoiding() {
        for status in [429, 529, 503, 502] {
            assert!(worth_avoiding(status), "{status}");
        }
        for status in [200, 400, 401, 403, 404, 413, 422, 500, 501, 504] {
            assert!(!worth_avoiding(status), "{status}");
        }
    }

    #[test]
    fn the_always_up_memo_never_reports_anything_down() {
        let health = AlwaysUp;
        health.mark_down("claude-opus-5", 0, MINUTE);
        assert!(!health.is_down("claude-opus-5", 0));
    }

    const HOUR: u64 = 60 * MINUTE;

    #[test]
    fn a_stated_reset_lengthens_the_cooldown_past_the_configured_floor() {
        // The case the flat sixty seconds gets wrong: a subscription window
        // five hours out, re-probed three hundred times to relearn it.
        assert_eq!(cooldown_ms(Some(5 * HOUR), 0, MINUTE), 5 * HOUR);
    }

    #[test]
    fn a_reset_sooner_than_the_floor_does_not_shorten_it() {
        // The operator's number is a floor, not a suggestion.
        assert_eq!(cooldown_ms(Some(10_000), 0, MINUTE), MINUTE);
    }

    #[test]
    fn a_reset_a_week_out_is_capped_at_a_day() {
        assert_eq!(
            cooldown_ms(Some(7 * 24 * HOUR), 0, MINUTE),
            MAX_HEALTH_COOLDOWN_MS
        );
    }

    #[test]
    fn a_reset_already_past_falls_back_to_the_floor() {
        // Clock skew, or a header read later than it was written. Neither may
        // underflow into a cooldown of forever.
        assert_eq!(cooldown_ms(Some(1_000), 5_000, MINUTE), MINUTE);
    }

    #[test]
    fn a_refusal_that_stated_nothing_uses_the_configured_cooldown() {
        // Bedrock's 503s, which is every failure this feature was built for.
        assert_eq!(cooldown_ms(None, 0, MINUTE), MINUTE);
    }

    #[test]
    fn a_configured_cooldown_above_the_cap_is_still_honoured() {
        // The cap guards against a misread header, not against an operator who
        // meant it. Clamping the two in the other order would panic here.
        let week = 7 * 24 * HOUR;
        assert_eq!(cooldown_ms(Some(5 * HOUR), 0, week), week);
        assert_eq!(cooldown_ms(None, 0, week), week);
    }
}
