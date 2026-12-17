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
use tuneloop_core::pin::{pin_ttl_ms, Pin, PinKey, PinTable, RecheckState};
use tuneloop_core::record::Usage;
use tuneloop_core::routing::{PinLookup, Probe};
use tuneloop_core::turn::{self, Turn};

use crate::capture::{Captured, PinRecheck};

/// What the router would have decided. Every field lands on the capture
/// record and is read by nothing else.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ShadowDecision {
    pub turn_kind: Option<String>,
    pub harness_prompt_kind: Option<String>,
    pub turn_id: Option<String>,
    pub cache_warmth: Option<String>,
    pub cache_prefix_tokens: Option<u64>,
    /// Whether this lineage already had a decision when the request arrived.
    ///
    /// Three states, not two. `Some(true)` found one, `Some(false)` is a real
    /// miss — nothing decided, or the last decision expired — and `None` means
    /// the table did not answer, which must never be read as a miss: a miss
    /// routes to the default tier, and doing that on a Redis blip would move
    /// every in-flight conversation at once.
    pub pin_hit: Option<bool>,
    /// The model the pin named, when there was one. Scored against
    /// `model_upstream` on the *following* rows of the same lineage, which is
    /// what R1's exit criterion checks.
    pub pin_model: Option<String>,
}

/// The routing decision, run for the record and for nothing else.
pub struct RoutingShadow {
    table: Arc<dyn PrefixTable>,
    pins: Arc<dyn PinTable>,
}

impl RoutingShadow {
    pub fn new(table: Arc<dyn PrefixTable>, pins: Arc<dyn PinTable>) -> Self {
        Self { table, pins }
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
            self.land_after_failure(captured).await;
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
        // Read off the record rather than resolved here. This runs detached
        // after the response with no gateway key, and it must land in the
        // same scope the request path probed — see `InFlight::org_id` and
        // `InFlight::partition`. A draft's request naming no session has no
        // partition, and probes and writes nothing.
        let scope = in_flight.partition().map(|partition| {
            CacheScope::within(partition, &in_flight.provider_id, &in_flight.model_upstream)
        });

        // Arrival: what a request-path probe would have found, which is what
        // this column is a stand-in for until the decision moves there.
        //
        // A store that did not answer is recorded as nothing at all, not as
        // cold. This column is scored against `cache_read_tokens` on the same
        // row, so a prediction we did not actually make would enter that
        // accuracy figure as though we had.
        let warmth = match scope {
            None => None,
            Some(scope) => match self
                .table
                .probe(scope, &anchors, in_flight.received_at_ms)
                .await
            {
                Ok(warmth) => Some(warmth),
                Err(error) => {
                    tracing::warn!(%error, "prefix table unavailable on probe; recording no warmth");
                    None
                }
            },
        };

        // `message_start`: when the provider actually reported holding this.
        if let Some(scope) = scope {
            if let Err(error) = self
                .table
                .observe(
                    scope,
                    &anchors,
                    cache::live_tokens(usage),
                    captured.observed_at_ms(),
                )
                .await
            {
                // The next turn reads cold and rebuilds a prefix that was in
                // fact live: a miss, not a wrong answer. Worth a line, not a
                // failure.
                tracing::warn!(%error, "prefix table unavailable on observe; entry not recorded");
            }
        }

        // The pin, read as of arrival and written as of the decision. Both
        // halves run here in R1 and neither is applied: the client was served
        // the model it named, and this records what a router *would* have had
        // in hand. Reading before writing matters for the same reason it does
        // above -- a read after the write would find this request's own
        // decision and report a 100% hit rate that means nothing.
        let key = PinKey::new(&in_flight.org_id, &in_flight.lineage);
        // A request naming no session neither reads nor writes one: see
        // `Lineage::is_anonymous`. A miss here also skips the refresh below.
        let anonymous = in_flight.lineage.is_anonymous();
        let looked_up = if anonymous {
            Ok(None)
        } else {
            self.pins.read(&key, in_flight.received_at_ms).await
        };
        let existing = match looked_up {
            Ok(pin) => Some(pin),
            Err(error) => {
                // Recorded as nothing rather than as a miss. A miss is a
                // routing instruction -- take the default tier -- and a table
                // that did not answer has not given one.
                tracing::warn!(%error, "pin table unavailable on read; recording no pin");
                None
            }
        };

        // Only a turn that pins writes one, and `pins()` is now
        // `User | Subagent`: a subagent has its own key, so it governs its own
        // continuations instead of leaving every one of them to the default.
        //
        // And a continuation that decided again on labels a re-run resolved
        // (docs/internal/classifier-not-enough-data.md §4): a decision like theirs, on
        // the lineage's own key, so it writes like one -- the model it chose
        // and the labels it chose on, with nothing left to settle.
        let redecided = matches!(in_flight.recheck, Some(PinRecheck::Redecided { .. }));
        if (read.turn.pins() || redecided) && !anonymous {
            let pin = Pin {
                // The gateway model id this request was served on: the routed
                // model where R2 chose one, and the client's own name
                // otherwise. Both are the same namespace a tier list uses, so
                // a pin can be compared with either.
                //
                // Not `model_requested` alone, which was right while every
                // request named its own model and became wrong the moment one
                // could name `tuneloop-auto`: that would pin a lineage to an id
                // no provider serves, which re-resolves to nothing and turns
                // into a silent miss on every continuation of the turn the pin
                // exists to hold together.
                model: in_flight.gateway_model(),
                // What the request path's classifier called this ask, when one
                // ran — which is exactly the set of turns that pin, because
                // `pins()` and "classifies" are the same predicate (§9's
                // invariant, and the reason this field exists at all).
                //
                // Null on named traffic and on any routed turn whose classifier
                // did not answer. Deliberately *not* backfilled from the
                // offline worker's later label: this field is what the decision
                // was taken on, and a value nothing acted on would make a
                // `plan → implement` comparison in R5 read against a label that
                // arrived after the fact.
                signals: in_flight.labels().unwrap_or_default(),
                // How much conversation the provider just read, for the next
                // turn to be measured against before its own body is parsed.
                context_tokens: context_tokens(usage),
                // A turn decided short of data opens a recheck keyed on this
                // request, so a re-run's answer can tell whether the pin still
                // holds the decision it was asked about.
                recheck: matches!(in_flight.recheck, Some(PinRecheck::Open)).then(|| {
                    RecheckState {
                        turn: in_flight.id.clone(),
                        attempts: 0,
                        resolved: false,
                    }
                }),
            };
            if let Err(error) = self
                .pins
                .write(&key, &pin, pin_ttl_ms(&anchors), captured.observed_at_ms())
                .await
            {
                // The lineage's next turn reads a miss and decides afresh:
                // a lost decision, not a wrong one. Worth a line, not a failure.
                tracing::warn!(%error, "pin table unavailable on write; decision not recorded");
            }
        } else if read.turn.inherits() {
            // Refresh, so the pin outlives the prefix it protects and no
            // longer.
            //
            // `observe` above re-dates this conversation's prefix entry from
            // *this* request's `message_start`, so a turn that keeps looping
            // keeps its cache warm indefinitely. A pin written once at the seam
            // and never touched does not: it expires on the way through a long
            // tool loop, the next continuation takes the no-pin branch, and §8
            // sends it to `default_tier` — a downgrade against a cache that is
            // still hot, mid-turn, which is the one thing the hysteresis exists
            // to prevent. Agentic turns outrunning a five-minute breakpoint are
            // routine.
            //
            // Only a turn that *inherits* refreshes, and that exclusion is the
            // load-bearing half: an own-lineage harness call shares this key but
            // reads a prefix of its own, so it is no evidence the developer's
            // cache is live. Letting the security monitor refresh would keep a
            // decision alive on a conversation that had gone quiet.
            if existing.as_ref().is_some_and(Option::is_some) {
                // Refreshed onto the model this gateway *decided*, not onto the
                // one the pin named. On every ordinary turn those are the same
                // string -- the decision came from the pin -- and the two cases
                // where they differ are both cases where the pin is the thing
                // that is now wrong.
                //
                // A turn that failed over (R9) ran on the sibling, and it is the
                // sibling that holds the warm prefix: this conversation's 39k
                // tokens were just written there. Refreshing the old name would
                // send the next turn back at the option that refused, to be
                // diverted at decision time and pay the rebuild a second time --
                // and again every turn until the cooldown lapses, at which point
                // it would go back and find out whether the outage was over by
                // spending a live request on it.
                //
                // The other is `target_unresolvable`: a pinned model retired
                // underneath a running conversation. The pin already failed to
                // resolve once; keeping it means failing to resolve on every
                // remaining turn of the lineage.
                //
                // `route_model`, not `gateway_model`, and the difference is the
                // whole safety of this: a **named** request has no decision to
                // follow. It shares this key -- a suggestion call rides the
                // developer's session -- and it was served on whatever the client
                // typed, so writing that here would let any harness call on the
                // lineage overwrite the developer's model with its own cheap one.
                // That is `pins()`'s exclusion, and it must hold on the refresh
                // path too. Same rule as `mark_health`: an observation about a
                // model the client chose is not evidence this router may act on.
                let refresh = |pin: &Pin| Pin {
                    model: in_flight
                        .route_model
                        .clone()
                        .unwrap_or_else(|| pin.model.clone()),
                    // Re-measured on every turn that inherits, and the half
                    // that makes the window check mean anything: a size written
                    // once at the seam ages out in seconds, because an agentic
                    // turn grows by a tool result at a time. A turn that
                    // reported nothing keeps the last number rather than
                    // erasing it -- absent means *unmeasured*, and forgetting a
                    // measurement we have would drop the lineage back to its
                    // byte floor mid-conversation.
                    context_tokens: context_tokens(usage).or(pin.context_tokens),
                    ..pin.clone()
                };
                let now_ms = captured.observed_at_ms();
                let lifetime = Lifetime::Renew(pin_ttl_ms(&anchors));
                match &in_flight.recheck {
                    // A re-run rode this continuation: its labels land in this
                    // same write, and only on the decision it was asked about.
                    // If the developer has asked something new since, that
                    // decision's own write stands and nothing is written here
                    // at all -- neither the stale labels nor the stale refresh.
                    Some(PinRecheck::Ran(rerun)) => {
                        let labels = in_flight
                            .classified
                            .as_ref()
                            .and_then(|o| o.labels.as_ref());
                        self.change(&key, now_ms, lifetime, LANDING_TRIES, |current| {
                            let mut pin = refresh(current);
                            land_rerun(&mut pin, rerun, labels).then_some(pin)
                        })
                        .await;
                    }
                    // A plain refresh tries once. If anything was written since
                    // this read, it was a sibling's refresh, a re-run's labels or
                    // a new decision; the first already renewed the pin, and the
                    // other two must not be undone by a write that never saw
                    // them.
                    _ => {
                        self.change(&key, now_ms, lifetime, 1, |current| Some(refresh(current)))
                            .await;
                    }
                }
            }
        }

        ShadowDecision {
            turn_kind: Some(read.turn.as_str().to_string()),
            harness_prompt_kind: match read.turn {
                Turn::Harness(prompt) => Some(prompt.as_str().to_string()),
                _ => None,
            },
            turn_id: read.turn_id,
            // What the **request path** probed, whenever it asked — the same
            // rule as `pin_hit` below, for the same reason, and with a sharper
            // edge. The two reads are not the same question on a routed turn:
            // `arbitrate` asks what the *incumbent* still holds, and this one
            // is scoped to `model_upstream`, the model the request was served
            // on. When the router moved, that is the model it moved *to* —
            // usually never probed before, so it reads cold, so every move is
            // recorded as having been free. That is not a noisy measurement of
            // the decision, it is a different measurement that happens to be
            // shaped like it.
            //
            // For named traffic nothing asks on the path, this read is the
            // counterfactual the shadow exists to produce, and it is honest.
            cache_warmth: match &in_flight.warmth_probe {
                Some(Probe::Known(probed)) => Some(probed.as_str().to_string()),
                // §8's third state. `arbitrate` treats an unavailable table as
                // warm so a blip never buys a rebuild, but no *prediction* was
                // made — and this column is scored against `cache_read_tokens`,
                // so recording one would enter the table's own outage into its
                // error rate. Null, exactly as `pin_hit` is.
                Some(Probe::Unavailable) => None,
                None => warmth.map(|w| w.as_str().to_string()),
            },
            cache_prefix_tokens: match &in_flight.warmth_probe {
                Some(Probe::Known(probed)) if probed.is_warm() => Some(probed.tokens()),
                Some(_) => None,
                None => warmth.filter(|w| w.is_warm()).map(|w| w.tokens()),
            },
            // What the **request path** found, whenever it asked — and its
            // answer, not this one, is what the client was actually served on.
            //
            // Reading it again here would be systematically generous in exactly
            // the place the number is used to judge the router: the writer
            // drains after the fact, so a pin written by the turn's opening can
            // be visible to this read and not to the request that mattered. The
            // column would then report a decision as found that nothing acted
            // on, and R1's agreement figure would improve for the wrong reason.
            //
            // For named traffic nothing asked on the path, this read is the
            // counterfactual the shadow exists to produce, and it is honest.
            pin_hit: match &in_flight.pin_read {
                Some(PinLookup::Found { .. }) => Some(true),
                Some(PinLookup::Missing) => Some(false),
                // The table did not answer, which is the third state `pin_hit`
                // is nullable for: collapsing it into `false` would make a
                // Redis blip indistinguishable from a cold start, and §8 gives
                // the two opposite behaviour.
                Some(PinLookup::Unavailable) => None,
                None => existing.as_ref().map(Option::is_some),
            },
            pin_model: match &in_flight.pin_read {
                Some(PinLookup::Found { model, .. }) => Some(model.clone()),
                Some(_) => None,
                None => existing.flatten().map(|pin| pin.model),
            },
        }
    }
}

/// Put a re-run's answer on the pin, if the pin still holds the decision the
/// re-run was for. Returns whether it does.
///
/// The labels go into [`Pin::signals`] beside whatever the decision carried --
/// a header label is the request's, not the classifier's, and stays. The
/// recheck then says what is left: resolved, for the next continuation to
/// decide again on; closed, once the last attempt has reported; or still open.
/// An attempt that answered nothing still counts, so the schedule moves on.
/// How long a changed pin lives: renewed by a continuation that inherited it,
/// or kept as it was by a write that is not evidence the conversation is live.
#[derive(Clone, Copy)]
enum Lifetime {
    Renew(u64),
    Keep,
}

/// How many times a re-run's labels are tried against a pin someone else keeps
/// writing. Each conflict is a write that landed between one read and its
/// write, milliseconds apart, so a third is already unlikely; past it the labels
/// are dropped, and the next due round asks again.
const LANDING_TRIES: usize = 3;

impl RoutingShadow {
    /// Change the pin as it stands now, through [`PinTable::replace`], so that
    /// nothing written since this read is undone. `change` says what to write
    /// over the current pin, or `None` for nothing. On a conflict the pin is
    /// read and changed again, up to `tries` times.
    async fn change(
        &self,
        key: &PinKey,
        now_ms: u64,
        lifetime: Lifetime,
        tries: usize,
        change: impl Fn(&Pin) -> Option<Pin>,
    ) {
        for _ in 0..tries {
            let stored = match self.pins.read_stored(key, now_ms).await {
                Ok(Some(stored)) => stored,
                // Expired, or never there: nothing to change, and a refresh
                // must not bring a decision back.
                Ok(None) => return,
                Err(error) => {
                    tracing::warn!(%error, "pin table unavailable on refresh; decision may expire early");
                    return;
                }
            };
            let Some(pin) = change(&stored.pin) else {
                tracing::info!(
                    "a re-run answered for a decision this lineage has moved past; dropped"
                );
                return;
            };
            let expires_at_ms = match lifetime {
                Lifetime::Renew(ttl_ms) => now_ms.saturating_add(ttl_ms),
                Lifetime::Keep => stored.expires_at_ms,
            };
            match self
                .pins
                .replace(key, &stored, &pin, expires_at_ms, now_ms)
                .await
            {
                Ok(true) => return,
                Ok(false) => continue,
                Err(error) => {
                    tracing::warn!(%error, "pin table unavailable on refresh; decision may expire early");
                    return;
                }
            }
        }
        tracing::info!("the pin kept changing under this write; dropped");
    }

    /// A re-run that answered on a request that failed. Its labels and its
    /// attempt still land, or the client's retry of the same round would pay
    /// for the same question again. Nothing else changes: a failed request is
    /// no evidence the conversation is live, so the pin keeps its model, its
    /// size and its lifetime.
    async fn land_after_failure(&self, captured: &Captured) {
        let in_flight = &captured.in_flight;
        let Some(PinRecheck::Ran(rerun)) = &in_flight.recheck else {
            return;
        };
        if in_flight.lineage.is_anonymous() {
            return;
        }
        let key = PinKey::new(&in_flight.org_id, &in_flight.lineage);
        let labels = in_flight
            .classified
            .as_ref()
            .and_then(|o| o.labels.as_ref());
        self.change(
            &key,
            captured.observed_at_ms(),
            Lifetime::Keep,
            LANDING_TRIES,
            |current| {
                let mut pin = current.clone();
                land_rerun(&mut pin, rerun, labels).then_some(pin)
            },
        )
        .await;
    }
}

fn land_rerun(
    pin: &mut Pin,
    rerun: &crate::classifier::Rerun,
    labels: Option<&tuneloop_core::signal::Labels>,
) -> bool {
    let Some(open) = pin.recheck.as_ref().filter(|open| open.turn == rerun.turn) else {
        return false;
    };
    // A retry of a round that already reported: the refresh is still worth
    // writing, the answer is not news.
    if rerun.attempt <= open.attempts {
        return true;
    }
    if let Some(labels) = labels {
        pin.signals.extend(labels.clone());
    }
    pin.recheck = if rerun.resolved || !rerun.last {
        Some(RecheckState {
            turn: rerun.turn.clone(),
            attempts: rerun.attempt,
            resolved: rerun.resolved,
        })
    } else {
        None
    };
    true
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
        && !captured.in_flight.path.ends_with(":countTokens")
        && (200..300).contains(&captured.status)
}

/// How much conversation the provider just read, in tokens.
///
/// Everything it had to look at: the tokens it counted fresh, plus the ones it
/// took from its cache, plus the ones it wrote into it. `input_tokens` alone
/// excludes the cached parts, which are *most* of an agentic conversation — a
/// warm turn reports a few hundred against a prefix of forty thousand — so a
/// lineage measured that way would sail past its window reporting almost
/// nothing.
///
/// `None` when nothing was reported, which is not a conversation of zero
/// tokens: see [`Pin::context_tokens`]. That is a real case rather than a
/// defensive one — a provider we have no usage parser for reports
/// [`UsageSource::Absent`], and the request's own byte count is then the only
/// measurement there is.
fn context_tokens(usage: &Usage) -> Option<u64> {
    let total = usage
        .input_tokens
        .saturating_add(usage.cache_read_tokens)
        .saturating_add(usage.cache_creation_tokens);
    (total > 0).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::InFlight;
    use tuneloop_core::cache::{LocalTable, Warmth};
    use tuneloop_core::config::Wire;
    use tuneloop_core::pin::LocalPins;
    use tuneloop_core::record::UsageSource;
    use tuneloop_core::routing::Probe;

    /// The organization these tests run as.
    ///
    /// A literal rather than an import: the point of the tenant parameter is
    /// that a test wanting two organizations can just pass another string, and
    /// a shared constant is how that stops being possible.
    const TENANT: &str = "org_test";

    /// A shadow over tables of its own, so no test can see another's entries.
    fn shadow() -> RoutingShadow {
        shadow_over(Arc::new(LocalPins::new()))
    }

    /// The same, keeping a handle on the pin table — for the fields
    /// [`ShadowDecision`] does not surface and the next *request* reads.
    fn shadow_over(pins: Arc<LocalPins>) -> RoutingShadow {
        RoutingShadow::new(Arc::new(LocalTable::default()), pins)
    }

    fn in_flight(body: &str) -> InFlight {
        in_flight_from(body, &http::HeaderMap::new())
    }

    fn in_flight_from(body: &str, headers: &http::HeaderMap) -> InFlight {
        let mut flight = InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/messages", headers);
        flight.wire = Wire::AnthropicMessages;
        flight.provider_id = "anthropic".to_string();
        flight.model_upstream = "claude-opus-5".to_string();
        flight.model_requested = Some("claude-opus-5".to_string());
        flight.request_body = bytes::Bytes::from(body.to_string());
        flight
    }

    fn headers(pairs: &[(&str, &str)]) -> http::HeaderMap {
        let mut map = http::HeaderMap::new();
        for (name, value) in pairs {
            map.insert(
                http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                http::HeaderValue::from_str(value).unwrap(),
            );
        }
        map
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
            stream_failure_status: None,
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
            failover_ms: None,
            first_byte_at_ms: Some(first_byte_at_ms),
            client_aborted: false,
        }
    }

    /// The common case: a turn answered promptly and scored in order.
    fn served(body: &str) -> Captured {
        exchange(in_flight(body), 200, 500)
    }

    /// The fixed part of every body here: a system prompt with the breakpoint
    /// Claude Code never moves.
    fn turn(messages: &str) -> String {
        format!(
            r#"{{"model":"claude-opus-5",
                "system":[{{"type":"text","text":"billing"}},
                          {{"type":"text","text":"You are Claude Code.","cache_control":{{"type":"ephemeral"}}}}],
                "messages":[{messages}]}}"#
        )
    }

    /// A trimmed Claude Code body: the fixed system breakpoint, and the sliding
    /// one on the last message — which is where Claude Code always puts it, and
    /// the only place a token count is stored.
    fn ask(text: &str) -> String {
        turn(&format!(
            r#"{{"role":"user","content":[{{"type":"text","text":"{text}","cache_control":{{"type":"ephemeral"}}}}]}}"#
        ))
    }

    /// The same conversation, continuing: a `tool_result` coming back, with the
    /// sliding breakpoint moved to it.
    ///
    /// The prefix through `ask(text)` is still in here — unmarked now, which is
    /// exactly the re-spelling the walk has to see through — so this turn
    /// probes and finds what that one left behind.
    fn tool_result_after(text: &str) -> String {
        turn(&format!(
            r#"{{"role":"user","content":[{{"type":"text","text":"{text}"}}]}},
               {{"role":"assistant","content":[{{"type":"tool_use","id":"t1","name":"bash","input":{{}}}}]}},
               {{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":"ok","cache_control":{{"type":"ephemeral"}}}}]}}"#
        ))
    }

    fn tool_result() -> String {
        tool_result_after("go")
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
        let first = served(&ask("go"));
        shadow.decide(&first, &usage(0, 41_928)).await;

        // The conversation *continues* — it does not start over. The tip moved
        // to the tool result, so reading warm means the walk reached back to
        // the breakpoint the opening left.
        let mut second = in_flight(&tool_result());
        second.received_at_ms = first.in_flight.received_at_ms + 1_000;
        let got = shadow
            .decide(&exchange(second, 200, 500), &usage(41_928, 200))
            .await;

        assert_eq!(got.cache_warmth.as_deref(), Some("warm"));
        assert_eq!(got.cache_prefix_tokens, Some(41_928));
    }

    /// A routed turn reports what `arbitrate` was told, not what the shadow
    /// can find afterwards.
    ///
    /// The two answers differ on exactly the requests that matter. This body
    /// has never been seen, so the shadow's own probe — scoped to the model it
    /// was *served* on — says cold. The request path asked about the incumbent
    /// it was moving away from and found 47,701 tokens live. Reporting cold
    /// here would record "the move was free" for a move that was not.
    #[tokio::test]
    async fn a_routed_turn_reports_the_probe_the_decision_was_made_on() {
        let mut flight = in_flight(&ask("now implement it"));
        flight.warmth_probe = Some(Probe::Known(Warmth::Warm { tokens: 47_701 }));

        let got = shadow()
            .decide(&exchange(flight, 200, 500), &usage(0, 41_928))
            .await;

        assert_eq!(got.cache_warmth.as_deref(), Some("warm"));
        assert_eq!(got.cache_prefix_tokens, Some(47_701));
    }

    /// Draft traffic's prefix entries are its session's alone
    /// (docs/internal/draft-routing-configs.md): a study's runs of one session share
    /// an opening, and one run's warmth must not make a move look cheaper in
    /// the next. Developers' traffic does not see them either.
    #[tokio::test]
    async fn a_draft_request_warms_its_own_session_and_nothing_else() {
        let shadow = shadow();
        let draft = |flight: &mut InFlight| flight.routing_draft = Some("x7k2m9qd".into());
        let session_a = headers(&[("x-claude-code-session-id", "sess-a")]);
        let session_b = headers(&[("x-claude-code-session-id", "sess-b")]);

        let mut opening = in_flight_from(&ask("go"), &session_a);
        draft(&mut opening);
        let arrived = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        let next = |headers: &http::HeaderMap, is_draft: bool| {
            let mut flight = in_flight_from(&tool_result(), headers);
            flight.received_at_ms = arrived + 1_000;
            if is_draft {
                draft(&mut flight);
            }
            exchange(flight, 200, 500)
        };
        let warmth = |got: ShadowDecision| got.cache_warmth;

        // Asked in this order because each decision observes too: the
        // developer's writes the organization's scope, which the draft's runs
        // must then not read.
        assert_eq!(
            warmth(
                shadow
                    .decide(&next(&session_a, false), &usage(0, 200))
                    .await
            )
            .as_deref(),
            Some("cold"),
            "the organization's scope was never written"
        );
        assert_eq!(
            warmth(shadow.decide(&next(&session_b, true), &usage(0, 200)).await).as_deref(),
            Some("cold"),
            "another run is another session"
        );
        let own = shadow
            .decide(&next(&session_a, true), &usage(41_928, 200))
            .await;
        assert_eq!(own.cache_warmth.as_deref(), Some("warm"));
        assert_eq!(own.cache_prefix_tokens, Some(41_928));
    }

    /// With no session there is no partition to put an entry in, and the
    /// organization's is not one: nothing is probed or written.
    #[tokio::test]
    async fn a_draft_request_with_no_session_writes_nothing() {
        let shadow = shadow();
        let mut opening = in_flight(&ask("go"));
        opening.routing_draft = Some("x7k2m9qd".into());
        let arrived = opening.received_at_ms;
        let got = shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;
        assert_eq!(got.cache_warmth, None, "nothing was predicted");

        let mut developer = in_flight(&tool_result());
        developer.received_at_ms = arrived + 1_000;
        let got = shadow
            .decide(&exchange(developer, 200, 500), &usage(0, 200))
            .await;
        assert_eq!(got.cache_warmth.as_deref(), Some("cold"));
    }

    /// §8's third state, kept out of the accuracy figure.
    ///
    /// `Probe::Unavailable` is a table that did not answer. `arbitrate` treats
    /// it as warm so a blip never buys a rebuild, but no prediction was made,
    /// and scoring one we did not make against `cache_read_tokens` would enter
    /// the table's own outage into its error rate. Null, like `pin_hit`.
    #[tokio::test]
    async fn a_table_that_did_not_answer_records_no_prediction() {
        let mut flight = in_flight(&ask("now implement it"));
        flight.warmth_probe = Some(Probe::Unavailable);

        let got = shadow()
            .decide(&exchange(flight, 200, 500), &usage(0, 41_928))
            .await;

        assert_eq!(got.cache_warmth, None);
        assert_eq!(got.cache_prefix_tokens, None);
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

        let mut next = in_flight(&tool_result_after("rewrite the migration"));
        next.received_at_ms = start + 6 * MINUTE;
        let got = shadow
            .decide(&exchange(next, 200, 500), &usage(41_928, 200))
            .await;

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

    // --- the pin ----------------------------------------------------------

    /// A developer's ask pins; the continuations that follow find it.
    ///
    /// The pin is not *applied* in R1 — the client was served the model it
    /// named either way — so what is checked is that the decision was in hand
    /// and names what actually served.
    #[tokio::test]
    async fn a_developers_turn_pins_and_its_continuations_find_it() {
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("plan the migration"), &session);
        let start = opening.received_at_ms;
        let first = shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;
        assert_eq!(first.turn_kind.as_deref(), Some("user"));
        assert_eq!(
            first.pin_hit,
            Some(false),
            "nothing had been decided for this lineage yet"
        );

        let mut next = in_flight_from(&tool_result(), &session);
        next.received_at_ms = start + 5_000;
        let second = shadow
            .decide(&exchange(next, 200, 500), &usage(41_928, 0))
            .await;

        assert_eq!(second.turn_kind.as_deref(), Some("continuation"));
        assert_eq!(second.pin_hit, Some(true));
        assert_eq!(
            second.pin_model.as_deref(),
            Some("claude-opus-5"),
            "the pin names the model that actually served the turn's opening"
        );
    }

    // --- re-runs (docs/internal/classifier-not-enough-data.md §3) --------------------

    fn labels(pairs: &[(&str, &str)]) -> tuneloop_core::signal::Labels {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn answered(labels: tuneloop_core::signal::Labels) -> crate::classifier::Outcome {
        crate::classifier::Outcome {
            labels: Some(labels),
            fingerprint: Some("fp".into()),
            model: "bedrock-claude-haiku-4-5".into(),
            status: "ok",
            error: None,
            took: std::time::Duration::from_millis(900),
            input_tokens: 9_000,
            output_tokens: 30,
            cost_usd: Some(0.009),
        }
    }

    /// The opening of a pointer turn, decided short of data, as the request
    /// path leaves it: labelled, routed, and asking the writer to open a
    /// recheck. Returns the pin key, the decision's id and its arrival.
    async fn short_of_data(
        shadow: &RoutingShadow,
        session: &http::HeaderMap,
    ) -> (PinKey, String, u64) {
        let mut opening = in_flight_from(&ask("review PR 85"), session);
        opening.route_model = Some("claude-opus-5".to_string());
        opening.header_labels = labels(&[("repo", "acme/api")]);
        opening.classified = Some(answered(labels(&[
            ("task_type", "coding:review"),
            ("complexity", "not-enough-data"),
        ])));
        opening.recheck = Some(PinRecheck::Open);
        let key = PinKey::new(TENANT, &opening.lineage);
        let id = opening.id.clone();
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 1_000))
            .await;
        (key, id, start)
    }

    /// A continuation of that turn, carrying a re-run's answer.
    fn rerun_on(
        session: &http::HeaderMap,
        at: u64,
        rerun: crate::classifier::Rerun,
        outcome: Option<crate::classifier::Outcome>,
    ) -> Captured {
        let mut next = in_flight_from(&tool_result_after("review PR 85"), session);
        next.received_at_ms = at;
        next.route_model = Some("claude-opus-5".to_string());
        next.classified = outcome;
        next.recheck = Some(PinRecheck::Ran(rerun));
        exchange(next, 200, 500)
    }

    #[tokio::test]
    async fn a_turn_short_of_data_opens_a_recheck_keyed_on_its_decision() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;
        let pin = pins.read(&key, start + 1).await.unwrap().expect("pinned");
        assert_eq!(
            pin.recheck,
            Some(RecheckState {
                turn: id,
                attempts: 0,
                resolved: false
            })
        );
        assert_eq!(pin.label("complexity"), Some("not-enough-data"));

        // And a decision with nothing short opens none.
        let mut plain = in_flight_from(&ask("plan the migration"), &session);
        plain.received_at_ms = start + 10;
        shadow
            .decide(&exchange(plain, 200, 500), &usage(0, 1_000))
            .await;
        assert_eq!(
            pins.read(&key, start + 20).await.unwrap().unwrap().recheck,
            None
        );
    }

    /// The labels land on the pin with the continuation's own refresh, beside
    /// the header labels the decision carried, and the next continuation finds
    /// the turn resolved.
    #[tokio::test]
    async fn a_rerun_lands_its_labels_on_the_decision_that_asked() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;

        let resolved = labels(&[
            ("task_type", "coding:review"),
            ("complexity", "substantial"),
        ]);
        let rerun = crate::classifier::Rerun {
            turn: id.clone(),
            attempt: 1,
            last: false,
            resolved: true,
        };
        shadow
            .decide(
                &rerun_on(&session, start + 5_000, rerun, Some(answered(resolved))),
                &usage(1_000, 40_000),
            )
            .await;

        let pin = pins
            .read(&key, start + 6_000)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(pin.label("complexity"), Some("substantial"));
        assert_eq!(
            pin.label("repo"),
            Some("acme/api"),
            "a header label is not the re-run's"
        );
        assert_eq!(pin.model, "claude-opus-5");
        assert_eq!(
            pin.context_tokens,
            Some(41_000),
            "refreshed in the same write"
        );
        assert_eq!(
            pin.recheck,
            Some(RecheckState {
                turn: id,
                attempts: 1,
                resolved: true
            })
        );
    }

    /// The developer asked something new while a re-run was out. Its answer is
    /// about the old turn: it changes nothing, and neither does the stale
    /// continuation's refresh.
    #[tokio::test]
    async fn a_rerun_that_comes_back_after_a_new_ask_changes_nothing() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;

        let mut fresh = in_flight_from(&ask("now write the changelog"), &session);
        fresh.received_at_ms = start + 4_000;
        fresh.route_model = Some("claude-haiku-4-5".to_string());
        fresh.classified = Some(answered(labels(&[
            ("task_type", "writing:doc"),
            ("complexity", "trivial"),
        ])));
        shadow
            .decide(&exchange(fresh, 200, 500), &usage(0, 2_000))
            .await;
        let before = pins
            .read(&key, start + 4_600)
            .await
            .unwrap()
            .expect("pinned");

        let rerun = crate::classifier::Rerun {
            turn: id,
            attempt: 1,
            last: false,
            resolved: true,
        };
        let stale = labels(&[
            ("task_type", "coding:review"),
            ("complexity", "substantial"),
        ]);
        shadow
            .decide(
                &rerun_on(&session, start + 5_000, rerun, Some(answered(stale))),
                &usage(1_000, 40_000),
            )
            .await;
        assert_eq!(
            pins.read(&key, start + 4_600).await.unwrap(),
            Some(before),
            "the new ask's decision stands as it was written"
        );
    }

    /// The cap closes the recheck whatever the last attempt said, and an
    /// attempt that answered nothing still counts.
    #[tokio::test]
    async fn the_last_rerun_closes_the_recheck_and_a_silent_one_still_counts() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;

        let silent = crate::classifier::Rerun {
            turn: id.clone(),
            attempt: 1,
            last: false,
            resolved: false,
        };
        shadow
            .decide(
                &rerun_on(&session, start + 5_000, silent, None),
                &usage(1_000, 0),
            )
            .await;
        let pin = pins
            .read(&key, start + 5_600)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(pin.label("complexity"), Some("not-enough-data"));
        assert_eq!(
            pin.recheck.as_ref().map(|r| (r.attempts, r.resolved)),
            Some((1, false))
        );

        let last = crate::classifier::Rerun {
            turn: id,
            attempt: 3,
            last: true,
            resolved: false,
        };
        let still_short = labels(&[
            ("task_type", "coding:review"),
            ("complexity", "not-enough-data"),
        ]);
        shadow
            .decide(
                &rerun_on(&session, start + 9_000, last, Some(answered(still_short))),
                &usage(1_000, 0),
            )
            .await;
        let pin = pins
            .read(&key, start + 9_600)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(
            pin.recheck, None,
            "three attempts and the turn keeps its labels"
        );
        assert_eq!(pin.model, "claude-opus-5");
    }

    /// A pin table another gateway writes into at the worst moment: once
    /// armed, the next write of any kind first lands `competing`, between this
    /// writer's read and its write.
    #[derive(Default)]
    struct Interleaved {
        inner: LocalPins,
        competing: std::sync::Mutex<Option<(Pin, u64)>>,
    }

    impl Interleaved {
        fn arm(&self, pin: Pin, now_ms: u64) {
            *self.competing.lock().unwrap() = Some((pin, now_ms));
        }

        async fn land_competing(&self, key: &PinKey) {
            let competing = self.competing.lock().unwrap().take();
            if let Some((pin, now_ms)) = competing {
                self.inner
                    .write(key, &pin, 10 * 60 * 1000, now_ms)
                    .await
                    .unwrap();
            }
        }
    }

    #[async_trait::async_trait]
    impl PinTable for Interleaved {
        async fn read(
            &self,
            key: &PinKey,
            now_ms: u64,
        ) -> Result<Option<Pin>, tuneloop_core::cache::TableError> {
            self.inner.read(key, now_ms).await
        }
        async fn write(
            &self,
            key: &PinKey,
            pin: &Pin,
            ttl_ms: u64,
            now_ms: u64,
        ) -> Result<(), tuneloop_core::cache::TableError> {
            self.land_competing(key).await;
            self.inner.write(key, pin, ttl_ms, now_ms).await
        }
        async fn read_stored(
            &self,
            key: &PinKey,
            now_ms: u64,
        ) -> Result<Option<tuneloop_core::pin::Stored>, tuneloop_core::cache::TableError> {
            self.inner.read_stored(key, now_ms).await
        }
        async fn replace(
            &self,
            key: &PinKey,
            expected: &tuneloop_core::pin::Stored,
            pin: &Pin,
            expires_at_ms: u64,
            now_ms: u64,
        ) -> Result<bool, tuneloop_core::cache::TableError> {
            self.land_competing(key).await;
            self.inner
                .replace(key, expected, pin, expires_at_ms, now_ms)
                .await
        }
    }

    fn resolved_review() -> tuneloop_core::signal::Labels {
        labels(&[
            ("task_type", "coding:review"),
            ("complexity", "substantial"),
        ])
    }

    /// The developer's next decision lands from another gateway between this
    /// writer reading the pin and writing it back. The re-run's labels are
    /// about the turn before it, so they are dropped, and the new decision
    /// stands as written.
    #[tokio::test]
    async fn a_rerun_landing_never_undoes_a_decision_written_under_it() {
        let pins = Arc::new(Interleaved::default());
        let shadow = RoutingShadow::new(Arc::new(LocalTable::default()), pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;

        let newer = Pin {
            model: "claude-haiku-4-5".to_string(),
            signals: labels(&[("task_type", "writing:doc"), ("complexity", "trivial")]),
            context_tokens: Some(2_000),
            recheck: None,
        };
        pins.arm(newer.clone(), start + 5_200);
        let rerun = crate::classifier::Rerun {
            turn: id,
            attempt: 1,
            last: false,
            resolved: true,
        };
        shadow
            .decide(
                &rerun_on(
                    &session,
                    start + 5_000,
                    rerun,
                    Some(answered(resolved_review())),
                ),
                &usage(1_000, 40_000),
            )
            .await;
        assert_eq!(pins.read(&key, start + 6_000).await.unwrap(), Some(newer));
    }

    /// The other way round: a re-run's labels land from another gateway while
    /// a sibling continuation's refresh is between its read and its write.
    /// The refresh read the pin before the labels, so it is dropped rather
    /// than written over them.
    #[tokio::test]
    async fn a_refresh_never_undoes_labels_landed_under_it() {
        let pins = Arc::new(Interleaved::default());
        let shadow = RoutingShadow::new(Arc::new(LocalTable::default()), pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;

        let mut landed = pins.read(&key, start + 1).await.unwrap().expect("pinned");
        landed.signals.extend(resolved_review());
        landed.recheck = Some(RecheckState {
            turn: id.clone(),
            attempts: 1,
            resolved: true,
        });
        pins.arm(landed.clone(), start + 5_200);

        let mut sibling = in_flight_from(&tool_result_after("review PR 85"), &session);
        sibling.received_at_ms = start + 5_000;
        sibling.route_model = Some("claude-opus-5".to_string());
        shadow
            .decide(&exchange(sibling, 200, 500), &usage(1_000, 40_000))
            .await;

        let pin = pins
            .read(&key, start + 6_000)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(pin.label("complexity"), Some("substantial"));
        assert_eq!(
            pin.recheck,
            Some(RecheckState {
                turn: id,
                attempts: 1,
                resolved: true
            })
        );
    }

    /// The request a re-run rode came back 503, and the re-run answered. Its
    /// labels and its attempt still land, or the client's retry of the same
    /// round would pay for the same question again. Nothing else is written:
    /// a failed request is no evidence the conversation is live, so the pin's
    /// model, size and lifetime stay as they were.
    #[tokio::test]
    async fn a_rerun_that_answered_lands_though_its_request_failed() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, id, start) = short_of_data(&shadow, &session).await;
        let before = pins
            .read_stored(&key, start + 1)
            .await
            .unwrap()
            .expect("pinned");

        let rerun = crate::classifier::Rerun {
            turn: id.clone(),
            attempt: 1,
            last: false,
            resolved: true,
        };
        let mut failed = rerun_on(
            &session,
            start + 5_000,
            rerun,
            Some(answered(resolved_review())),
        );
        failed.status = 503;
        shadow.decide(&failed, &usage(0, 0)).await;

        let after = pins
            .read_stored(&key, start + 6_000)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(after.pin.label("complexity"), Some("substantial"));
        assert_eq!(
            after.pin.recheck,
            Some(RecheckState {
                turn: id,
                attempts: 1,
                resolved: true
            })
        );
        assert_eq!(after.pin.model, before.pin.model);
        assert_eq!(after.pin.context_tokens, before.pin.context_tokens);
        assert_eq!(after.expires_at_ms, before.expires_at_ms, "not refreshed");
    }

    /// A continuation that decided again on resolved labels writes its
    /// decision as a deciding turn does: the model it chose, the labels it
    /// chose on, and the recheck closed.
    #[tokio::test]
    async fn a_redecision_is_written_as_a_decision() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let (key, _, start) = short_of_data(&shadow, &session).await;

        let resolved = labels(&[
            ("task_type", "coding:review"),
            ("complexity", "substantial"),
        ]);
        let mut next = in_flight_from(&tool_result_after("review PR 85"), &session);
        next.received_at_ms = start + 9_000;
        next.route_model = Some("claude-sonnet-5".to_string());
        next.recheck = Some(PinRecheck::Redecided {
            attempt: 1,
            labels: resolved,
        });
        shadow
            .decide(&exchange(next, 200, 500), &usage(0, 40_000))
            .await;

        let pin = pins
            .read(&key, start + 9_600)
            .await
            .unwrap()
            .expect("pinned");
        assert_eq!(pin.model, "claude-sonnet-5");
        assert_eq!(pin.label("complexity"), Some("substantial"));
        assert_eq!(pin.recheck, None, "decided: nothing is left to settle");
    }

    /// A request naming no session keys into one slot per organization, shared
    /// by every such client. Captured: a Hermes continuation served on the
    /// model a pi session had just pinned. So it writes no pin, and the next
    /// sessionless request finds none rather than a stranger's.
    #[tokio::test]
    async fn a_request_naming_no_session_neither_writes_nor_finds_a_pin() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let anonymous = headers(&[]);

        let opening = in_flight_from(&ask("plan the migration"), &anonymous);
        assert!(opening.lineage.is_anonymous());
        let key = PinKey::new(TENANT, &opening.lineage);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 0))
            .await;
        assert!(pins.read(&key, start + 1).await.unwrap().is_none());

        let mut next = in_flight_from(&tool_result(), &anonymous);
        next.received_at_ms = start + 5_000;
        let second = shadow.decide(&exchange(next, 200, 500), &usage(0, 0)).await;
        assert_eq!(second.pin_hit, Some(false));
        assert!(second.pin_model.is_none());
    }

    // --- the recorded size -------------------------------------------------

    /// Everything the provider had to read, which is the number a window is
    /// compared against: the tokens it counted fresh plus the ones it took from
    /// its cache. Reading only `input_tokens` would measure a warm turn at a
    /// fraction of its real size — cache reads are most of an agentic
    /// conversation — and a lineage would sail past its window reporting 1,200.
    fn reported(input: u64, cache_read: u64, cache_creation: u64) -> Usage {
        Usage {
            source: UsageSource::Reported,
            input_tokens: input,
            cache_read_tokens: cache_read,
            cache_creation_tokens: cache_creation,
            ..Usage::default()
        }
    }

    #[tokio::test]
    async fn the_size_the_provider_reported_is_written_onto_the_pin() {
        let pins = Arc::new(LocalPins::new());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let opening = in_flight_from(&ask("plan the migration"), &session);
        let key = PinKey::new(TENANT, &opening.lineage);
        let at = opening.received_at_ms;

        shadow_over(pins.clone())
            .decide(&exchange(opening, 200, 500), &reported(1_200, 0, 41_928))
            .await;

        let pin = pins.read(&key, at + 1).await.unwrap().expect("a decision");
        assert_eq!(
            pin.context_tokens,
            Some(43_128),
            "what the provider actually read: counted fresh plus written to cache"
        );
    }

    /// The refresh carries it too, and that is the half that makes the check
    /// mean anything. A size written once at the seam ages out immediately —
    /// an agentic turn grows by a tool result every few seconds — so a lineage
    /// measured on its opening would cross its window without the number ever
    /// moving.
    #[tokio::test]
    async fn a_continuation_refreshes_the_size_as_well_as_the_model() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("plan the migration"), &session);
        let key = PinKey::new(TENANT, &opening.lineage);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &reported(1_200, 0, 41_928))
            .await;

        let mut next = in_flight_from(&tool_result(), &session);
        next.received_at_ms = start + 5_000;
        shadow
            .decide(&exchange(next, 200, 500), &reported(900, 41_928, 12_000))
            .await;

        let pin = pins
            .read(&key, start + 6_000)
            .await
            .unwrap()
            .expect("a decision");
        assert_eq!(pin.context_tokens, Some(54_828));
        assert_eq!(
            pin.model, "claude-opus-5",
            "and the model it refreshes is still the one that served"
        );
    }

    /// **The latest count, not the largest.** Compaction genuinely shrinks a
    /// conversation, and a running maximum would hold a lineage on a large
    /// model for an hour after the thing that needed it was summarised away.
    ///
    /// The ratchet is not weakened by this: what stays put is the *model*, and
    /// a continuation holds its pin whatever the size says. This is only about
    /// not lying about how big the conversation is.
    #[tokio::test]
    async fn a_compaction_lowers_the_recorded_size() {
        let pins = Arc::new(LocalPins::new());
        let shadow = shadow_over(pins.clone());
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("plan the migration"), &session);
        let key = PinKey::new(TENANT, &opening.lineage);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &reported(0, 180_000, 20_000))
            .await;

        let mut compacted = in_flight_from(&tool_result(), &session);
        compacted.received_at_ms = start + 5_000;
        shadow
            .decide(&exchange(compacted, 200, 500), &reported(0, 0, 30_000))
            .await;

        let pin = pins
            .read(&key, start + 6_000)
            .await
            .unwrap()
            .expect("a decision");
        assert_eq!(pin.context_tokens, Some(30_000));
    }

    /// A routed turn pins the model that answered, not the id that asked.
    ///
    /// `tuneloop-auto` is not a model: it resolves to nothing. A pin holding it
    /// would re-resolve to nothing on the next continuation, read as a miss,
    /// and send a turn already in flight to the default tier — the
    /// mid-turn re-decision the pin exists to prevent, arriving through the
    /// very feature that introduced the pin. So what is stored is the decision,
    /// and `model_requested` keeps the client's own word for it.
    #[tokio::test]
    async fn a_routed_turn_pins_the_model_that_answered() {
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let mut opening = in_flight_from(&ask("plan the migration"), &session);
        // What `app::proxy` leaves behind on a routed request: the client's id
        // in `model_requested`, the decision beside it.
        opening.model_requested = Some("tuneloop-auto".to_string());
        opening.route_model = Some("bedrock-claude-opus-5".to_string());
        opening.route_reason = Some("default_tier");
        opening.model_upstream = "us.anthropic.claude-opus-5".to_string();
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        let mut next = in_flight_from(&tool_result(), &session);
        next.received_at_ms = start + 5_000;
        let second = shadow
            .decide(&exchange(next, 200, 500), &usage(41_928, 0))
            .await;

        assert_eq!(
            second.pin_model.as_deref(),
            Some("bedrock-claude-opus-5"),
            "the pin has to name a model the registry can resolve, not the routed id"
        );
    }

    /// The first of the two cases the design document requires explicitly.
    ///
    /// A `NextPromptSuggestion` shares the developer's `(session, agent)` — it
    /// rides the main thread's prefix, which is why it must not be routed to a
    /// cheap tier. So a `pins()` that let it through would overwrite the
    /// developer's decision once per turn, and the continuation after it would
    /// run on a suggestion generator's choice.
    #[tokio::test]
    async fn a_suggestion_call_never_overwrites_the_developers_decision() {
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("plan the migration"), &session);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        // The suggestion call, on the same session and the same key, asking to
        // be served by something cheap.
        let mut suggestion = in_flight_from(
            &ask("[SUGGESTION MODE: Suggest what the user might naturally type next.]"),
            &session,
        );
        suggestion.received_at_ms = start + 1_000;
        suggestion.model_requested = Some("claude-haiku-4-5".to_string());
        suggestion.model_upstream = "claude-haiku-4-5".to_string();
        let got = shadow
            .decide(&exchange(suggestion, 200, 300), &usage(41_928, 0))
            .await;
        assert_eq!(
            got.harness_prompt_kind.as_deref(),
            Some("next_prompt_suggestion")
        );

        // The developer's next continuation must still find the developer's
        // decision.
        let mut next = in_flight_from(&tool_result(), &session);
        next.received_at_ms = start + 2_000;
        let after = shadow
            .decide(&exchange(next, 200, 500), &usage(41_928, 0))
            .await;
        assert_eq!(
            after.pin_model.as_deref(),
            Some("claude-opus-5"),
            "a suggestion call shares the developer's key, so it must not pin"
        );
    }

    /// The second required case: concurrent subagents of one kind.
    ///
    /// On today's raw `x-claude-code-agent-id` these are already separate; the
    /// failure this guards is the Codex one, where `agent_name` is a path
    /// naming the subagent *kind*, so two concurrent spawns of one kind would
    /// collapse into a single pin and stomp each other.
    #[tokio::test]
    async fn concurrent_subagents_of_one_kind_keep_separate_decisions() {
        let shadow = shadow();

        let spawn = |thread: &str, model: &str| {
            // One line: a header value cannot carry a newline.
            let metadata = format!(
                r#"{{"session_id":"01a08251-cd15","thread_id":"{thread}","agent_name":"/root/audit_codex_support","thread_source":"subagent","turn_id":"turn-{thread}"}}"#
            );
            let mut flight = in_flight_from(
                r#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"go"}]}]}"#,
                &headers(&[("x-codex-turn-metadata", &metadata)]),
            );
            flight.wire = Wire::OpenaiResponses;
            flight.path = "/v1/responses".to_string();
            flight.provider_id = "openai".to_string();
            flight.model_requested = Some(model.to_string());
            flight.model_upstream = model.to_string();
            flight
        };

        let one = spawn("thread-a", "gpt-5.3-codex");
        let start = one.received_at_ms;
        let got = shadow
            .decide(&exchange(one, 200, 500), &usage(0, 12_000))
            .await;
        assert_eq!(got.turn_kind.as_deref(), Some("subagent"));
        assert_eq!(
            got.pin_hit,
            Some(false),
            "a spawn has its own lineage, so it starts with nothing"
        );

        let mut two = spawn("thread-b", "gpt-5.3-mini");
        two.received_at_ms = start + 100;
        shadow
            .decide(&exchange(two, 200, 400), &usage(0, 9_000))
            .await;

        // Now a continuation of the *first* subagent. It must find the first
        // spawn's decision, not the second's.
        let mut cont = spawn("thread-a", "gpt-5.3-codex");
        cont.received_at_ms = start + 2_000;
        cont.request_body = bytes::Bytes::from(
            r#"{"input":[{"type":"function_call_output","call_id":"c1","output":"ok"}]}"#
                .to_string(),
        );
        let after = shadow
            .decide(&exchange(cont, 200, 500), &usage(12_000, 0))
            .await;

        assert_eq!(after.turn_kind.as_deref(), Some("continuation"));
        assert_eq!(
            after.pin_model.as_deref(),
            Some("gpt-5.3-codex"),
            "the sibling spawned 100ms later must not have moved this lineage"
        );
    }

    /// A subagent pins on its own key, and the parent is untouched. This is the
    /// `pins()` correction: before it, `decides()` was true and `pins()` false,
    /// so a spawn took a decision, applied it to one call, and discarded it —
    /// leaving every continuation of that subagent to the default tier.
    #[tokio::test]
    async fn a_subagent_decides_without_dragging_the_parent() {
        let shadow = shadow();
        let parent_headers = headers(&[("x-claude-code-session-id", "sess-a")]);
        let child_headers = headers(&[
            ("x-claude-code-session-id", "sess-a"),
            ("x-claude-code-agent-id", "a9d3eebc5c38dfd9f"),
        ]);

        let parent = in_flight_from(&ask("plan the migration"), &parent_headers);
        let start = parent.received_at_ms;
        shadow
            .decide(&exchange(parent, 200, 500), &usage(0, 41_928))
            .await;

        let mut child = in_flight_from(&ask("explore the auth module"), &child_headers);
        child.received_at_ms = start + 1_000;
        child.model_requested = Some("claude-haiku-4-5".to_string());
        child.model_upstream = "claude-haiku-4-5".to_string();
        shadow
            .decide(&exchange(child, 200, 400), &usage(0, 8_000))
            .await;

        // The subagent's own continuation finds the subagent's decision …
        let mut child_cont = in_flight_from(&tool_result(), &child_headers);
        child_cont.received_at_ms = start + 2_000;
        let in_child = shadow
            .decide(&exchange(child_cont, 200, 400), &usage(8_000, 0))
            .await;
        assert_eq!(
            in_child.pin_model.as_deref(),
            Some("claude-haiku-4-5"),
            "a subagent's continuations must inherit the subagent's decision, \
             not fall to a default"
        );

        // … and the developer's own thread is untouched.
        let mut parent_cont = in_flight_from(&tool_result(), &parent_headers);
        parent_cont.received_at_ms = start + 3_000;
        let in_parent = shadow
            .decide(&exchange(parent_cont, 200, 500), &usage(41_928, 0))
            .await;
        assert_eq!(in_parent.pin_model.as_deref(), Some("claude-opus-5"));
    }

    /// A turn that outruns its own prefix TTL keeps its decision.
    ///
    /// The pin is supposed to expire "exactly when the thing it protects stops
    /// mattering", and the thing it protects is refreshed on every
    /// continuation: `observe` re-dates the prefix entry from each
    /// `message_start`. A pin written once at the seam and never touched
    /// expires while the cache it guards is still hot — and then a continuation
    /// takes the no-pin branch and falls to the default tier **mid-turn**,
    /// which is the downgrade-against-a-warm-cache the hysteresis exists to
    /// prevent. Agentic turns running past five minutes are routine.
    #[tokio::test]
    async fn a_long_tool_loop_does_not_lose_its_decision_halfway_through() {
        const MINUTE: u64 = 60_000;
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("rewrite the migration"), &session);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        // Four minutes in, still looping. Finds the pin, and refreshes it the
        // way this request refreshes the prefix entry it probes.
        let mut mid = in_flight_from(&tool_result(), &session);
        mid.received_at_ms = start + 4 * MINUTE;
        let at_four = shadow
            .decide(&exchange(mid, 200, 500), &usage(41_928, 200))
            .await;
        assert_eq!(at_four.pin_hit, Some(true));

        // Eight minutes in. The original pin's five minutes are long gone; the
        // refresh at four is what has to carry it.
        let mut late = in_flight_from(&tool_result(), &session);
        late.received_at_ms = start + 8 * MINUTE;
        let at_eight = shadow
            .decide(&exchange(late, 200, 500), &usage(41_928, 200))
            .await;
        assert_eq!(
            at_eight.pin_model.as_deref(),
            Some("claude-opus-5"),
            "the turn is still running on a warm prefix, so the decision must still hold"
        );
    }

    /// R9's other half. The retry gets *this* turn an answer; the pin is what
    /// decides where the rest of the conversation goes.
    ///
    /// A continuation whose pinned model refused was served by a sibling, and
    /// the 39k-token prefix now lives on the sibling. Refreshing the pin as read
    /// would aim the next turn back at the option that just refused — diverted
    /// at decision time, so no round trip is wasted, but landing on the sibling
    /// with a pin that still names the wrong model and a fresh prefix rebuild
    /// every single turn. §3.2's saving, collected and then thrown away.
    #[tokio::test]
    async fn a_continuation_that_failed_over_pins_the_model_that_answered() {
        const MINUTE: u64 = 60_000;
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("rewrite the migration"), &session);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        // The continuation: pinned to opus-5, refused by it, served by the
        // sibling its tier fell back to.
        let mut mid = in_flight_from(&tool_result(), &session);
        mid.received_at_ms = start + MINUTE;
        mid.model_requested = Some("tuneloop-auto".to_string());
        mid.model_upstream = "claude-opus-5-20260401".to_string();
        mid.route_model = Some("claude-opus-5-backup".to_string());
        mid.failover_status = Some(429);
        let at_one = shadow
            .decide(&exchange(mid, 200, 500), &usage(0, 41_928))
            .await;
        assert_eq!(
            at_one.pin_model.as_deref(),
            Some("claude-opus-5"),
            "read before written: this turn was decided on the old pin"
        );

        // The turn after it reads what the failover left behind.
        let mut late = in_flight_from(&tool_result(), &session);
        late.received_at_ms = start + 2 * MINUTE;
        let at_two = shadow
            .decide(&exchange(late, 200, 500), &usage(41_928, 200))
            .await;
        assert_eq!(
            at_two.pin_model.as_deref(),
            Some("claude-opus-5-backup"),
            "the prefix is warm on the sibling, so that is where the lineage has to follow"
        );
    }

    /// …but a lineage that genuinely goes quiet does expire, or the pin would
    /// outlive the cache and a cold seam would never re-decide.
    #[tokio::test]
    async fn a_lineage_that_goes_quiet_still_expires() {
        const MINUTE: u64 = 60_000;
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("rewrite the migration"), &session);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        let mut later = in_flight_from(&tool_result(), &session);
        later.received_at_ms = start + 9 * MINUTE;
        let got = shadow
            .decide(&exchange(later, 200, 500), &usage(0, 41_928))
            .await;
        assert_eq!(
            got.pin_hit,
            Some(false),
            "nothing refreshed it and the prefix went cold, so deciding afresh is correct"
        );
    }

    /// An own-lineage harness call must not extend the developer's decision.
    ///
    /// It shares the developer's `(session, agent)` but reads a prefix of its
    /// own, so it is no evidence that the developer's cache is still warm.
    /// Letting it refresh would keep a pin alive on a conversation that had
    /// gone quiet — the security monitor fires on its own schedule.
    #[tokio::test]
    async fn a_security_monitor_does_not_keep_the_developers_pin_alive() {
        const MINUTE: u64 = 60_000;
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let opening = in_flight_from(&ask("rewrite the migration"), &session);
        let start = opening.received_at_ms;
        shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;

        let monitor_body = r#"{"max_tokens":64,
            "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
            "messages":[{"role":"user","content":"<transcript></transcript>"}]}"#;
        let mut monitor = in_flight_from(monitor_body, &session);
        monitor.received_at_ms = start + 4 * MINUTE;
        let got = shadow
            .decide(&exchange(monitor, 200, 300), &usage(0, 1_000))
            .await;
        assert_eq!(got.harness_prompt_kind.as_deref(), Some("security_monitor"));

        let mut later = in_flight_from(&tool_result(), &session);
        later.received_at_ms = start + 8 * MINUTE;
        assert_eq!(
            shadow
                .decide(&exchange(later, 200, 500), &usage(0, 41_928))
                .await
                .pin_hit,
            Some(false),
            "the monitor reads its own prefix, so it is no evidence the developer's is warm"
        );
    }

    /// A miss and an unavailable table are different answers, and the column
    /// has to keep them apart: a miss routes to the default tier, and doing
    /// that on a Redis blip would move every in-flight conversation at once.
    #[tokio::test]
    async fn a_pin_table_that_does_not_answer_is_not_a_miss() {
        struct Broken;
        #[async_trait::async_trait]
        impl PinTable for Broken {
            async fn read(
                &self,
                _: &PinKey,
                _: u64,
            ) -> Result<Option<Pin>, tuneloop_core::cache::TableError> {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
            async fn write(
                &self,
                _: &PinKey,
                _: &Pin,
                _: u64,
                _: u64,
            ) -> Result<(), tuneloop_core::cache::TableError> {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
            async fn read_stored(
                &self,
                _: &PinKey,
                _: u64,
            ) -> Result<Option<tuneloop_core::pin::Stored>, tuneloop_core::cache::TableError>
            {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
            async fn replace(
                &self,
                _: &PinKey,
                _: &tuneloop_core::pin::Stored,
                _: &Pin,
                _: u64,
                _: u64,
            ) -> Result<bool, tuneloop_core::cache::TableError> {
                Err(tuneloop_core::cache::TableError("no route to host".into()))
            }
        }

        let shadow = RoutingShadow::new(Arc::new(LocalTable::default()), Arc::new(Broken));
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);
        let opening = in_flight_from(&ask("add a retry"), &session);
        let got = shadow
            .decide(&exchange(opening, 200, 500), &usage(0, 41_928))
            .await;
        assert_eq!(
            got.pin_hit, None,
            "null, not false: we did not learn that there was no pin"
        );
        assert_eq!(got.pin_model, None);
        assert_eq!(
            got.turn_kind.as_deref(),
            Some("user"),
            "and the rest of the decision still lands"
        );
    }

    /// `count_tokens` inherits and never decides, and that exclusion has to
    /// survive the move: Claude Code calls it constantly with the full
    /// conversation, so a pin written from one would name whatever model the
    /// harness happened to count against.
    #[tokio::test]
    async fn count_tokens_writes_no_pin() {
        let shadow = shadow();
        let session = headers(&[("x-claude-code-session-id", "sess-a")]);

        let mut counting = in_flight_from(&ask("add a retry"), &session);
        counting.path = "/v1/messages/count_tokens".to_string();
        let start = counting.received_at_ms;
        shadow
            .decide(&exchange(counting, 200, 50), &usage(0, 0))
            .await;

        let mut next = in_flight_from(&tool_result(), &session);
        next.received_at_ms = start + 1_000;
        let got = shadow.decide(&exchange(next, 200, 500), &usage(0, 0)).await;
        assert_eq!(
            got.pin_hit,
            Some(false),
            "a count_tokens call decided nothing"
        );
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

        let mut flight =
            InFlight::begin(TENANT, "k_ab", "tl_ab", "POST", "/v1/responses", &headers);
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
