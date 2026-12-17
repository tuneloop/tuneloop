//! When a turn that was short of data is classified again.
//!
//! A pointer ask -- "review PR 85" -- is labelled from its words, and when a
//! signal some rule reads comes back [`crate::signal::NOT_ENOUGH_DATA`], the
//! labels are settled later: on every `every`th continuation of the turn, at
//! most `max` times, the classifier is asked again with the open turn's tool
//! results in view (docs/internal/classifier-not-enough-data.md §3).
//!
//! **No size or content gating.** The schedule is a count and nothing else.
//! Deciding that a result "looks like" the PR arrived is a heuristic the design
//! rejected as error-prone, and the cap is what bounds the spend.
//!
//! **The count is read from the conversation**, as [`crate::classify::Turn::rounds`]:
//! how many times the harness has answered the agent's calls since the ask.
//! Not a counter kept on the pin, for two reasons. The gateway and `router
//! labels` must re-run on the same continuations, and offline there is no pin
//! to count with. And a counter written by the writer lags the request path by
//! a response, so two consecutive continuations could read the same number;
//! the body cannot. What the pin does keep is how many attempts have
//! *reported* ([`crate::pin::Recheck::attempts`]), so a retried request does
//! not ask twice.
//!
//! Here, in `core`, so both callers share it, as they already share the
//! classifier.

use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};

/// `classifier.recheck`: how often, and how many times, to classify a turn
/// that was short of data again. Always on -- absent is the seed below --
/// because nothing is re-run but a turn labelled `not-enough-data`, a label
/// that did not exist before re-runs did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Recheck {
    /// Re-run on every `every`th continuation: with 2, the second, fourth and
    /// sixth. A PR fetched with `gh` was the first or second call in every
    /// sampled turn, so the second continuation is the first that holds it.
    #[serde(default = "default_every")]
    pub every: NonZeroU32,
    /// At most this many re-runs a turn.
    #[serde(default = "default_max")]
    pub max: NonZeroU32,
}

fn default_every() -> NonZeroU32 {
    NonZeroU32::new(2).expect("two")
}

fn default_max() -> NonZeroU32 {
    NonZeroU32::new(3).expect("three")
}

impl Default for Recheck {
    fn default() -> Self {
        Recheck {
            every: default_every(),
            max: default_max(),
        }
    }
}

impl Recheck {
    /// The attempt a continuation `rounds` into its turn would be, if a re-run
    /// is due on it, given how many have already reported.
    ///
    /// The attempt is the round's own number on the schedule (`rounds /
    /// every`), not one more than `attempts`. One that never reported -- a
    /// timeout, a pod that went away -- leaves a gap rather than holding the
    /// schedule back, and a retry of a round that did report asks nothing.
    pub fn due(&self, rounds: u32, attempts: u32) -> Option<u32> {
        let every = self.every.get();
        if rounds == 0 || rounds % every != 0 {
            return None;
        }
        let attempt = rounds / every;
        (attempt <= self.max.get() && attempt > attempts).then_some(attempt)
    }

    /// Whether `attempt` is the last this turn gets.
    pub fn is_last(&self, attempt: u32) -> bool {
        attempt >= self.max.get()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rerun_is_due_on_every_nth_continuation_up_to_the_cap() {
        let recheck = Recheck::default();
        let due: Vec<(u32, Option<u32>)> = (0..=8).map(|r| (r, recheck.due(r, 0))).collect();
        assert_eq!(
            due,
            [
                (0, None),
                (1, None),
                (2, Some(1)),
                (3, None),
                (4, Some(2)),
                (5, None),
                (6, Some(3)),
                (7, None),
                (8, None),
            ]
        );
        assert!(!recheck.is_last(2));
        assert!(recheck.is_last(3));
    }

    /// A retried request is the round it was, so it asks nothing again -- and
    /// an attempt that never reported does not stop the next one.
    #[test]
    fn what_has_reported_is_not_asked_again_and_a_gap_is_not_a_stop() {
        let recheck = Recheck::default();
        assert_eq!(recheck.due(2, 1), None, "attempt 1 already reported");
        assert_eq!(recheck.due(4, 0), Some(2), "attempt 1 never reported");
        assert_eq!(recheck.due(4, 2), None);
    }

    #[test]
    fn it_parses_with_its_defaults_and_refuses_a_zero() {
        let parsed: Recheck = serde_yaml::from_str("{}").unwrap();
        assert_eq!(parsed, Recheck::default());
        let stated: Recheck = serde_yaml::from_str("{every: 3, max: 1}").unwrap();
        assert_eq!(stated.due(3, 0), Some(1));
        assert_eq!(stated.due(6, 1), None);
        assert!(serde_yaml::from_str::<Recheck>("{every: 0}").is_err());
        assert!(serde_yaml::from_str::<Recheck>("{max: 0}").is_err());
        assert!(serde_yaml::from_str::<Recheck>("{often: 2}").is_err());
    }
}
