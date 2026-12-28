//! Recording what went through, without ever making a request wait for it.
//!
//! Three rules shape this module:
//!
//! 1. The request path does no parsing, no compression and no I/O. It moves
//!    `Bytes` into a channel and returns.
//! 2. The channel is bounded and drops on overflow rather than applying
//!    backpressure. A developer's coding session must never stall because the
//!    recorder is behind — but a drop is counted and logged at error, because
//!    for this product a lost trace is a real failure, not a debug detail.
//! 3. Emission happens in `Drop`, so a client that hits ESC halfway through a
//!    turn is recorded as an abort with whatever arrived, rather than looking
//!    like a truncated success.

use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body::{Body, Frame};
use hyper::body::Incoming;
use tokio::sync::mpsc::{Receiver, Sender};
use tuneloop_core::cache::{Partition, PrefixTable};
use tuneloop_core::config::Wire;
use tuneloop_core::constants::DEFAULT_HEALTH_COOLDOWN_MS;
use tuneloop_core::health::{
    cooldown_ms, worth_avoiding, CredentialScope, Health, HealthKey, LocalHealth,
};
use tuneloop_core::lineage::Lineage;
use tuneloop_core::openai;
use tuneloop_core::pin::PinTable;
use tuneloop_core::pricing::{cost_of, Tokens};
use tuneloop_core::record::{
    anthropic_limits_from, harness_from_user_agent, new_id, recovers_at_ms, redact_headers_with,
    summarize_anthropic_sse, synthetic_reason, CaptureRecord, Shape, StreamSummary, Usage,
    UsageSource,
};
use tuneloop_core::spool::Spool;

/// Beyond this, a response is recorded truncated with a flag rather than held
/// whole in memory. Generous: real Anthropic SSE responses are far smaller.
const MAX_CAPTURED_RESPONSE: usize = 32 * 1024 * 1024;

/// Enough queue depth that overflow means something is genuinely wrong.
const CHANNEL_DEPTH: usize = 1024;

/// What the gateway knows before it forwards.
#[derive(Debug, Clone)]
pub struct InFlight {
    pub id: String,
    pub received_at_ms: u64,
    pub key_prefix: String,
    /// `api_keys.id` of the key this request authenticated with. The prefix is
    /// a label; this is the key, and through `api_keys.user_id` the person.
    pub key_id: String,
    /// The organization this request authenticated as.
    ///
    /// Carried from the request path rather than looked up here, because here
    /// is the wrong side of the queue: everything downstream of this struct —
    /// the record, the health mark, the shadow's pin and cache scopes — runs
    /// detached with no gateway key in hand. This is the one copy of the tenant
    /// those all read, so they cannot disagree with the keys the request path
    /// already built.
    pub org_id: String,
    /// The cooldown this request's organization had configured, snapshotted
    /// here at the moment it arrived.
    ///
    /// It used to be one number read once at boot, which is what a
    /// single-tenant gateway could get away with. Two things broke that: the
    /// value is per-organization now, and the writer that reads it runs
    /// detached, so by the time a refusal is being marked the configuration may
    /// have been republished with a different number. Taking it here means a
    /// refusal is lengthened by the cooldown that was in force when the request
    /// ran, not by whatever is in force when the queue gets to it.
    pub health_cooldown_ms: u64,
    pub method: String,
    pub path: String,
    pub unmatched_route: bool,
    pub provider_id: String,
    /// How the client declared its tools (freeform, namespaced, a search),
    /// carried from the request conversion to the response one. An upstream's
    /// tool call says none of it, and each is a different item going back.
    pub client_tools: tuneloop_core::translate::ClientTools,
    pub upstream_wire: String,
    /// The price list and key this turn is priced at, from
    /// `Resolved::price_key` at dispatch -- the same lookup publish checked
    /// every model against. `None` only on a request refused before dispatch,
    /// which reached no upstream and is not priced.
    pub price: Option<(String, String)>,
    /// A custom provider's request (docs/internal/custom-providers.md): priced at what
    /// its gateway reports, and otherwise at `rates`.
    pub custom: bool,
    /// Rates the model carries itself, over the price table's. Only a custom
    /// model's ever does.
    pub rates: Option<tuneloop_core::pricing::ModelPrice>,
    /// The provider charges a flat subscription, so a priced turn is plan
    /// consumption rather than money owed. See `config::Billing`.
    pub subscription: bool,
    pub transport: String,
    /// What the **client** asked for, which for a routed request is
    /// `tuneloop-auto` and not the model that answered. Deliberately not
    /// overwritten with the decision: doing that would leave the capture data
    /// unable to answer how often the router was consulted at all.
    pub model_requested: Option<String>,
    pub model_upstream: String,
    /// The **gateway** model id the decision chose — `model_requested`'s
    /// counterpart, and the one a pin stores. Not `model_upstream`, which is
    /// the provider's own name for it.
    pub route_model: Option<String>,
    /// The gateway id the registry resolved this request to, set at dispatch:
    /// the namespaced `provider/model` a bare alias reached, or the name
    /// asked for with any `[1m]` removed. Not a column; it is what a health
    /// mark and the served-by header need to name when nothing was routed.
    pub served_model: Option<String>,
    /// Why this model and not another. One value in R2 (`default_tier`) and a
    /// table of them in §8, several of which are failures: a routing decision
    /// that fell back because Redis was unreachable and one that fell back
    /// because nothing matched are the same model and completely different
    /// facts about whether the router works.
    pub route_reason: Option<&'static str>,
    /// What the rules named, before the escalate-or-hold comparison. Different
    /// from `route_model` exactly when something held this lineage where it
    /// was, which `route_reason` cannot show: a hold records `inherited`, the
    /// same value an ordinary continuation records.
    pub predicted_model: Option<String>,
    /// What the target already held, as the stay-or-move arithmetic credited it.
    /// Set only where that arithmetic ran, which is the downgrade branch alone.
    /// See [`tuneloop_core::record::CaptureRecord::target_prefix_tokens`].
    pub target_prefix_tokens: Option<u64>,
    /// What an option answered when it refused and another served instead: one
    /// of `health::worth_avoiding`'s four. `None` on every request that did not
    /// fail over.
    ///
    /// Beside `predicted_model` -- which a fallback sets to the option it
    /// stepped over -- this is what keeps a failover legible. Without it the
    /// row cannot be told from one that was routed to the sibling in the first
    /// place, and a rate limit cannot be told from an outage.
    pub failover_status: Option<u16>,
    /// What the gateway changed so the serving model would accept the body:
    /// each remedy's name and what it chose (`legacy_thinking:4096`). Empty when
    /// the body went as the client sent it. On every request, named ones
    /// included -- see `reshape` in `app`.
    pub remedies_applied: Vec<String>,
    /// What the pin table said when the **request path** asked, and `None` when
    /// it never asked — which from R5 means a named request only: §2's
    /// comparison needs the incumbent on every deciding turn, so the read is
    /// back on that path, joined onto the classifier call so it costs no wall
    /// clock.
    ///
    /// This exists so that `pin_hit` and `pin_model` can mean what they say. In
    /// R1 both came from `shadow`, which reads the pin from the capture task —
    /// after the fact, and asking about arrival. That is a fair counterfactual
    /// for named traffic and a **lie** for routed traffic: the writer drains
    /// later, so it can see a write the request path missed, and the column
    /// would report a decision as found that the client was never served on.
    /// Systematically generous, and in exactly the place the number is used to
    /// judge the router.
    pub pin_read: Option<tuneloop_core::routing::PinLookup>,
    /// What the prefix table said about the **incumbent** when the request path
    /// asked, and `None` when it never asked — named traffic and any turn that
    /// takes no decision.
    ///
    /// The same argument as [`InFlight::pin_read`], for the other half of §2's
    /// comparison. `cache_warmth` came from `shadow`, which probes from the
    /// capture task — after the fact, and scoped to `model_upstream`, the model
    /// the request was *served* on. On a routed turn those are different
    /// questions: `arbitrate` asks what the model being moved *away from* still
    /// holds, and the shadow answers for the one it moved *to*, which has
    /// usually never been asked about before and reads cold almost by
    /// construction. The column then reports "a move was free" for every move,
    /// which is unfalsifiable rather than merely imprecise.
    ///
    /// So the deciding read is recorded here, where it happened. For named
    /// traffic nothing asks on this path and the shadow's own probe is the
    /// honest counterfactual, exactly as it is for the pin.
    pub warmth_probe: Option<tuneloop_core::routing::Probe>,
    /// The routing draft that answered this request, by `routing_drafts.id`,
    /// when one did (docs/internal/draft-routing-configs.md). Not a column:
    /// `model_requested` already holds the draft's served id. Carried because
    /// the three places that read and write the prefix table must agree on
    /// its partition ([`InFlight::partition`]), and one of them runs detached.
    pub routing_draft: Option<String>,
    /// The organization's snapshot version this request was served under,
    /// taken where the request path holds the runtime. `None` for a gateway
    /// serving a file. See `CaptureRecord::config_version`.
    pub config_version: Option<i64>,
    /// What the request-path classifier produced, when one ran -- or, on a
    /// continuation a re-run rode, what the re-run produced, off the path and
    /// so with no `classifier_ms` (it is no part of `dispatch_ms`).
    ///
    /// `None` is every request that never asked: named traffic, a continuation
    /// with no re-run, a harness prompt, a gateway with no `classifier:`
    /// section. A continuation is never on the offline queue, so a re-run's
    /// outcome here schedules nothing and unschedules nothing. That absence
    /// is what the offline queue selects on — `classifier_status is null` — so
    /// leaving it unset is not merely tidy, it is what schedules the row for
    /// the worker instead.
    pub classified: Option<crate::classifier::Outcome>,
    /// The `header` signals a deciding turn carried (signals.md §7), read
    /// before the classifier would be asked. Empty everywhere else.
    ///
    /// Recorded on the row and in the pin beside whatever the classifier
    /// said, because a header value is a client's *claim* and a rule may route
    /// on it -- the row is where that claim stays auditable.
    pub header_labels: tuneloop_core::signal::Labels,
    /// What this request leaves the writer to do to a recheck on its pin
    /// (docs/internal/classifier-not-enough-data.md §3). `None` on nearly every row.
    pub recheck: Option<PinRecheck>,
    /// A re-run this continuation is due, found by the routing decision and
    /// started by `proxy`, which holds the organization it needs.
    pub recheck_due: Option<crate::classifier::RecheckDue>,
    /// That re-run, started: [`Capture::submit`] waits for it, then records it
    /// in `classified` and `recheck`.
    pub pending_recheck: Option<crate::classifier::PendingRecheck>,
    pub upstream_url: String,
    pub stream: bool,
    /// Which wire shape arrived. Decides how the request body is measured and
    /// how the response is read back; the two OpenAI shapes share a protocol
    /// and spell every usage field differently.
    pub wire: Wire,
    /// Which shape the *response* is in, when it differs from the request's.
    ///
    /// `None` means the answer came back in the shape it was asked in, which is
    /// every passthrough path. Only translation sets it: a Codex request
    /// answered by Anthropic goes out as `OpenaiResponses` and comes back as
    /// `Anthropic`, and capture stores the provider's own bytes rather than
    /// what we emitted.
    ///
    /// An `Option` rather than a second `Wire` because the two are only ever
    /// unequal in that one case, and a plain field would have to be set
    /// correctly at every site that sets `wire`.
    pub response_wire: Option<Wire>,
    /// The response arrived as AWS event-stream frames rather than SSE, so
    /// usage is read by decoding rather than by parsing SSE.
    pub event_stream: bool,
    /// The client asked for one JSON body and the upstream was asked to stream
    /// regardless, so the stream is folded into a message before anything is
    /// sent (`tuneloop_core::fold`). Only an Anthropic client reading a
    /// translated upstream sets it; settled when the request is built.
    pub fold_stream: bool,
    pub harness: Option<String>,
    pub harness_version: Option<String>,
    /// Which conversation and which thread of it — the key a routing decision
    /// is stored against. Derived per harness rather than copied from a header;
    /// see [`Lineage`], and note that `agent_id` **changed meaning** here: it
    /// was the raw `x-claude-code-agent-id` and was null on every Codex row.
    pub lineage: Lineage,
    pub betas: Vec<String>,
    pub request_body: Bytes,
    /// Whose credential paid: `provider` or `client`.
    pub credential_mode: &'static str,
    /// Everything the client sent, credentials redacted. Kept whole rather
    /// than only the fields we currently parse, because the point is to find
    /// out what a harness does that we did not think to look for.
    pub request_headers: std::collections::BTreeMap<String, String>,
    /// Extra credential header names from the org's configured providers
    /// (`auth_header`), kept here so response-header redaction uses the same
    /// snapshot without looking up the org again.
    pub sensitive_headers: Arc<[String]>,
}

/// A recheck on this lineage's pin, as one request leaves it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinRecheck {
    /// A deciding turn came back short of data on a signal a rule reads, and
    /// its organization re-runs: the writer opens a recheck keyed on this
    /// request.
    Open,
    /// A re-run rode this continuation. Its labels land on the pin only while
    /// it still holds the decision the re-run was for.
    Ran(crate::classifier::Rerun),
    /// This continuation decided again, on labels a re-run resolved
    /// (docs/internal/classifier-not-enough-data.md §4): the writer writes its
    /// decision as a deciding turn's, and the row names the attempt.
    Redecided {
        attempt: u32,
        /// What the pin held, which is what the decision was taken on.
        labels: tuneloop_core::signal::Labels,
    },
}

impl InFlight {
    /// Every label this turn carries: the headers it sent, and what the
    /// classifier answered. `None` when there is neither, so an unlabelled row
    /// stays null rather than becoming `{}`.
    pub fn labels(&self) -> Option<tuneloop_core::signal::Labels> {
        // A re-decision's labels are the pin's, which a re-run settled: under
        // the headers this request sent, as a classifier's answer would be.
        let mut labels = match &self.recheck {
            Some(PinRecheck::Redecided { labels, .. }) => labels.clone(),
            _ => Default::default(),
        };
        labels.extend(self.header_labels.clone());
        if let Some(answered) = self.classified.as_ref().and_then(|o| o.labels.as_ref()) {
            labels.extend(answered.clone());
        }
        (!labels.is_empty()).then_some(labels)
    }

    /// Carry a routing decision onto the record. A no-op for named traffic,
    /// where there is no decision to carry.
    pub fn record_route(&mut self, route: Option<tuneloop_core::routing::Route>) {
        if let Some(route) = route {
            self.route_model = Some(route.model);
            self.route_reason = Some(route.reason.as_str());
            self.predicted_model = route.predicted;
            self.target_prefix_tokens = route.target_prefix_tokens;
        }
    }

    /// The gateway model id this request was served on.
    ///
    /// The routed model when there was one, and the client's own name
    /// otherwise. This is what a pin stores: `model_requested` alone would
    /// write `tuneloop-auto` into the pin table — a model nobody serves, which
    /// resolves to nothing and becomes a silent miss on every continuation of
    /// the turn it was supposed to hold together.
    pub fn gateway_model(&self) -> String {
        self.route_model
            .clone()
            .or_else(|| self.served_model.clone())
            .or_else(|| self.model_requested.clone())
            .unwrap_or_else(|| self.model_upstream.clone())
    }

    /// Whose credential this request was served with, for the health memo.
    ///
    /// Read from `credential_mode`, which is what actually happened rather than
    /// a re-derivation of it: `outbound_for` sets it to `client` exactly when
    /// `credential_plan` returned `ForwardClient`. The decision path cannot use
    /// this — it runs before any of it is known — so it answers the same
    /// question from the registry instead, and `health_scope_for` beside it is
    /// the half that has to agree with this one.
    ///
    /// The pre-dispatch refusals (§3.7) reach here on the `provider` default,
    /// which is right: a bad upstream URL or an unsigned Bedrock request is a
    /// fact about this gateway's configuration, not about anyone's quota.
    pub fn health_scope(&self) -> CredentialScope<'_> {
        if self.credential_mode == "client" {
            CredentialScope::Caller(&self.key_prefix)
        } else {
            CredentialScope::Shared
        }
    }

    /// The shape to read the response back in.
    pub fn response_shape(&self) -> Wire {
        self.response_wire.unwrap_or(self.wire)
    }

    /// Whose prefix-table entries this request reads and writes. See
    /// [`partition`].
    pub fn partition(&self) -> Option<Partition<'_>> {
        partition(&self.org_id, &self.lineage, self.routing_draft.is_some())
    }

    /// Derive Antigravity harness identity and lineage (`session_id`,
    /// `agent_id`) from a parsed Gemini `GenerateContentRequest` body when the
    /// inbound headers did not already supply them.
    pub fn enrich_from_gemini_value(&mut self, value: &serde_json::Value) {
        if self.wire != Wire::GeminiGenerateContent {
            return;
        }
        if tuneloop_core::gemini::is_antigravity_body(value)
            && self
                .harness
                .as_deref()
                .is_none_or(|h| tuneloop_core::session::source_of(Some(h)) != "antigravity")
        {
            self.harness = Some("antigravity".to_string());
        }
        if self.lineage.is_anonymous() {
            if let Some(mut derived) = Lineage::from_gemini_body(value) {
                subagent_parents().resolve(&self.org_id, &mut derived);
                self.lineage = derived;
            }
        }
    }

    pub fn enrich_from_gemini_bytes(&mut self) {
        if self.wire != Wire::GeminiGenerateContent {
            return;
        }
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&self.request_body) {
            self.enrich_from_gemini_value(&value);
        }
    }

    #[cfg(test)]
    pub fn begin(
        org_id: &str,
        key_id: &str,
        key_prefix: &str,
        method: &str,
        path: &str,
        headers: &http::HeaderMap,
    ) -> Self {
        Self::begin_with_sensitive(
            org_id,
            key_id,
            key_prefix,
            method,
            path,
            headers,
            Arc::from([]),
        )
    }

    pub fn begin_with_sensitive(
        org_id: &str,
        key_id: &str,
        key_prefix: &str,
        method: &str,
        path: &str,
        headers: &http::HeaderMap,
        sensitive_headers: Arc<[String]>,
    ) -> Self {
        let (harness, harness_version) = headers
            .get(http::header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .map(harness_from_user_agent)
            .unwrap_or((None, None));

        Self {
            id: new_id(),
            received_at_ms: now_ms(),
            key_prefix: key_prefix.to_string(),
            key_id: key_id.to_string(),
            org_id: org_id.to_string(),
            // Overwritten by the request path from the organization's own
            // `routing:` block. The default stands for a request whose
            // organization configures no routing, which is also a request that
            // can never be marked down -- `mark_health` is scoped to routed
            // traffic.
            health_cooldown_ms: DEFAULT_HEALTH_COOLDOWN_MS,
            method: method.to_string(),
            path: path.to_string(),
            unmatched_route: false,
            provider_id: String::new(),
            client_tools: Default::default(),
            upstream_wire: String::new(),
            price: None,
            custom: false,
            rates: None,
            subscription: false,
            transport: String::new(),
            model_requested: None,
            model_upstream: String::new(),
            route_model: None,
            served_model: None,
            route_reason: None,
            predicted_model: None,
            target_prefix_tokens: None,
            failover_status: None,
            remedies_applied: Vec::new(),
            pin_read: None,
            warmth_probe: None,
            routing_draft: None,
            config_version: None,
            classified: None,
            header_labels: Default::default(),
            recheck: None,
            recheck_due: None,
            pending_recheck: None,
            upstream_url: String::new(),
            stream: false,
            wire: Wire::AnthropicMessages,
            response_wire: None,
            event_stream: false,
            fold_stream: false,
            harness,
            harness_version,
            // One derivation for both wires, because the pin key depends on
            // both halves and each harness states them differently. This does
            // parse `x-codex-turn-metadata` -- a few hundred bytes of JSON, not
            // the 150KB body the hot-path rule is about -- which is what buys an
            // `agent_id` naming a thread instance rather than a subagent *kind*.
            // See `Lineage`.
            //
            // §4's table describes the named relay as doing "nothing" on the
            // request path. This is the exception, and it is deliberate: the
            // lineage has to be on that path by R2 anyway, and a ~1KB parse is
            // microseconds against the sub-1ms budget. It should be measured
            // rather than assumed when R2 reports `dispatch_ms` by kind.
            lineage: Lineage::read(|name| headers.get(name).and_then(|value| value.to_str().ok())),
            betas: headers
                .get_all("anthropic-beta")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .collect(),
            request_body: Bytes::new(),
            credential_mode: "provider",
            request_headers: redact_headers_with(
                headers
                    .iter()
                    .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?))),
                &sensitive_headers,
            ),
            sensitive_headers,
        }
    }
}

/// Where a request's wall time went, marked as it happens.
///
/// The two timings we already had — `ttft_ms` and `duration_ms` — are what the
/// client experienced, and both are dominated by the upstream. Neither can
/// answer the one question anyone asks of a gateway, which is what *it* costs.
/// So this marks the boundary: everything before `dispatched` is ours,
/// everything between dispatch and the first upstream byte is theirs.
///
/// Carried by value rather than shared. It is three `Copy` fields, the marks
/// happen on one task, and a request that never dispatches still has to record
/// how long it spent not dispatching.
#[derive(Clone, Copy)]
pub struct Timings {
    started: Instant,
    dispatched_at: Option<Instant>,
    classifier: Option<Duration>,
    failover: Option<Duration>,
}

impl Timings {
    pub fn start() -> Self {
        Self {
            started: Instant::now(),
            dispatched_at: None,
            classifier: None,
            failover: None,
        }
    }

    /// The upstream request is on the wire. Marked inside `forward`, at the
    /// single line that hands the request to the client, so no caller can
    /// forget it and no retry can double-count: the first mark wins.
    pub fn dispatched(&mut self) {
        self.dispatched_at.get_or_insert_with(Instant::now);
    }

    /// How long the routing classifier blocked for. Absent on a named model.
    ///
    /// This is a *part* of `dispatch_ms` rather than a sibling of it, and the
    /// nesting is the point: the classifier runs before the upstream call, so
    /// its wait falls inside the window `dispatch_ms` measures. That is what
    /// makes "what does routing cost" answerable on one row — `dispatch_ms` is
    /// the whole of it and this is the share the classifier took.
    ///
    /// Recorded on a timeout too, where it is the deadline. A fall-through that
    /// reported nothing would make the expensive case the invisible one.
    pub fn classified(&mut self, took: Duration) {
        self.classifier = Some(took);
    }

    /// An option refused and another is about to take its place on the wire.
    ///
    /// Two things at once, and they have to happen together. The mark is
    /// **cleared**, so that `upstream_ttft_ms` measures the attempt that
    /// actually answered rather than the one that did not; and what the refused
    /// attempt cost is remembered, so that clearing the mark does not simply
    /// lose it.
    ///
    /// Which leaves the refused round trip inside `dispatch_ms`, exactly where
    /// [`Self::classified`] puts the classifier's wait and for the same reason:
    /// it happened before the serving request reached the wire. Any other
    /// arrangement breaks `dispatch_ms + upstream_ttft_ms == ttft_ms`, or keeps
    /// it by charging the model that answered for the time the model that
    /// refused took -- which is the reading that would send someone hunting a
    /// latency regression in the wrong provider.
    ///
    /// This is the *only* thing that moves the mark. `dispatched` still takes
    /// the first write, so a transport-level retry inside `forward` cannot
    /// restart the clock; a failover is a different event and says so.
    pub fn redispatched(&mut self) {
        let Some(at) = self.dispatched_at.take() else {
            return;
        };
        self.failover = Some(self.failover.unwrap_or_default() + at.elapsed());
    }

    /// What the attempts that refused cost, and `None` when none did.
    ///
    /// A share of `dispatch_ms`, never a sibling of it. Null rather than zero
    /// on the ordinary request, for `a_request_that_never_reached_an_upstream`'s
    /// reason: a percentile that averaged in a zero for every request that
    /// never failed over would report the failover as free.
    pub fn failover_ms(&self) -> Option<u64> {
        self.failover.map(|d| d.as_millis() as u64)
    }

    /// Everything before the upstream saw the request. `None` only when we
    /// never got that far, which is itself the answer.
    pub fn dispatch_ms(&self) -> Option<u64> {
        self.dispatched_at
            .map(|at| at.duration_since(self.started).as_millis() as u64)
    }

    /// The wait on the upstream: dispatch to its first byte.
    ///
    /// Derived from the other two rather than measured as a third duration of
    /// its own, and that is the only way the identity
    /// `dispatch_ms + upstream_ttft_ms == ttft_ms` can actually hold. Three
    /// independent `as_millis()` calls truncate independently: 0.9ms of
    /// dispatch and 401.5ms to the first byte read as 0 and 400 against a
    /// `ttft_ms` of 401, and the sum is short by one.
    ///
    /// That was invisible while the clock started immediately before the
    /// upstream call, where `dispatch_ms` was a rounding error's worth of time
    /// and the truncation had nothing to lose. It starts when the request
    /// arrives now, because that is what makes the number include the routing
    /// decision -- so the sub-millisecond part is real, and the identity has to
    /// be constructed rather than hoped for.
    ///
    /// The cost is that this is accurate to within a millisecond of the
    /// measured interval instead of being it. On a figure whose whole purpose
    /// is the subtraction, an exact identity is worth more than a millisecond
    /// of a number that is already dominated by the upstream.
    pub fn upstream_ttft_ms(&self, first_byte_at: Option<Instant>) -> Option<u64> {
        let (dispatch, ttft) = (self.dispatch_ms()?, self.ttft_ms(first_byte_at)?);
        Some(ttft.saturating_sub(dispatch))
    }

    /// Client-observed time to first byte, upstream included. Unchanged.
    pub fn ttft_ms(&self, first_byte_at: Option<Instant>) -> Option<u64> {
        first_byte_at.map(|at| at.duration_since(self.started).as_millis() as u64)
    }

    /// Wall-clock time of the first upstream byte — for Anthropic, the
    /// `message_start` frame that reports what the cache holds.
    ///
    /// Derived from the request's arrival stamp plus the monotonic gap since,
    /// rather than read from the system clock a second time. That keeps it on
    /// exactly the timeline `received_at_ms` is on, which is what the prefix
    /// table compares the two against: an observation stamped from one clock
    /// and a probe from another would put the interval arithmetic in
    /// `cache::Entry` back where it started.
    pub fn first_byte_at_ms(
        &self,
        received_at_ms: u64,
        first_byte_at: Option<Instant>,
    ) -> Option<u64> {
        self.ttft_ms(first_byte_at)
            .map(|elapsed| received_at_ms.saturating_add(elapsed))
    }

    pub fn duration_ms(&self, now: Instant) -> u64 {
        now.duration_since(self.started).as_millis() as u64
    }

    pub fn classifier_ms(&self) -> Option<u64> {
        self.classifier.map(|d| d.as_millis() as u64)
    }
}

/// A finished exchange, on its way to the spool.
pub struct Captured {
    pub in_flight: InFlight,
    pub status: u16,
    pub error_kind: Option<String>,
    /// For a translated stream that failed after its 200: the status the
    /// failure would have had before the stream started (see
    /// `StreamFailure::status`). Health judges the request by it; `status`
    /// stays what the client actually got -- the 200 on a stream, and this
    /// same status on one folded for a client that did not ask to stream,
    /// which was sent nothing until the end. `None` everywhere else.
    pub stream_failure_status: Option<u16>,
    pub upstream_request_id: Option<String>,
    pub response_body: Bytes,
    pub response_headers: std::collections::BTreeMap<String, String>,
    pub response_truncated: bool,
    pub ttft_ms: Option<u64>,
    pub duration_ms: u64,
    pub dispatch_ms: Option<u64>,
    pub upstream_ttft_ms: Option<u64>,
    pub classifier_ms: Option<u64>,
    /// What the attempt that refused cost, straight off [`Timings`] like every
    /// other duration here. `None` on every request that did not fail over.
    /// Its companion, *what* refused, is on `InFlight` beside the other columns
    /// the request path fills in.
    pub failover_ms: Option<u64>,
    /// Wall-clock time of the first upstream byte. Carried through the channel
    /// rather than re-derived in the writer, which drains in completion order
    /// and so has no way to recover when anything happened.
    ///
    /// This is the clock the prefix table dates an entry from; see
    /// [`Timings::first_byte_at_ms`] and `cache::Entry`.
    pub first_byte_at_ms: Option<u64>,
    pub client_aborted: bool,
}

impl Captured {
    /// Some upstreams, including Codex subscriptions, omit content-type. Check
    /// the captured prefix only in that case, after relaying the bytes, so a
    /// field split across network frames is still recognised without buffering
    /// the live response. Explicit headers and Bedrock frames keep their own
    /// stream classification.
    fn enrich_from_bytes(&mut self) {
        self.in_flight.enrich_from_gemini_bytes();
        if !self.in_flight.event_stream && !self.response_headers.contains_key("content-type") {
            let prefix = self.response_body.trim_ascii_start();
            self.in_flight.stream = prefix.starts_with(b"event:") || prefix.starts_with(b"data:");
        }
    }

    /// When the provider told us what it was holding.
    ///
    /// The fallback is unreachable rather than approximate: a response with no
    /// first byte carried no `message_start`, so it reported no cached tokens,
    /// and `ShadowTable::observe` discards a zero before the stamp is read.
    pub fn observed_at_ms(&self) -> u64 {
        self.first_byte_at_ms
            .unwrap_or(self.in_flight.received_at_ms)
    }
}

#[derive(Clone)]
pub struct Capture {
    tx: Sender<Captured>,
    dropped: Arc<AtomicU64>,
}

impl Capture {
    /// Hand a finished exchange to the recorder. Never blocks, never fails the
    /// request.
    ///
    /// A continuation carrying a re-run is held until the re-run answers,
    /// which is bounded by [`crate::classifier::RECHECK_DEADLINE`]: the writer
    /// then refreshes the pin and lands the labels in one write, so the two
    /// cannot race each other. Holding it costs the capture a little time and
    /// the request nothing -- the client has its answer.
    pub fn submit(&self, mut captured: Captured) {
        if let Some(pending) = captured.in_flight.pending_recheck.take() {
            let capture = self.clone();
            tokio::spawn(async move {
                let (rerun, outcome) = pending.finish().await;
                captured.in_flight.classified = outcome;
                captured.in_flight.recheck = Some(PinRecheck::Ran(rerun));
                capture.send(captured);
            });
            return;
        }
        self.send(captured);
    }

    fn send(&self, captured: Captured) {
        if self.tx.try_send(captured).is_err() {
            let total = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            tracing::error!(
                dropped_total = total,
                "capture queue full: a trace was lost. This is a P0 signal, not a debug line."
            );
        }
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// Start the recorder. Returns the handle the gateway holds and the task that
/// drains it.
pub fn start(
    spool_dir: impl Into<std::path::PathBuf>,
    prefix_table: Arc<dyn PrefixTable>,
    pin_table: Arc<dyn PinTable>,
    health: Arc<LocalHealth>,
) -> std::io::Result<(Capture, tokio::task::JoinHandle<()>)> {
    let spool = Spool::open(spool_dir)?;
    let (tx, rx) = tokio::sync::mpsc::channel(CHANNEL_DEPTH);
    let capture = Capture {
        tx,
        dropped: Arc::new(AtomicU64::new(0)),
    };
    let task = tokio::spawn(run(spool, rx, prefix_table, pin_table, health));
    Ok((capture, task))
}

/// A recorder holding the channel open, with the receiving end handed back.
///
/// So that a test can assert on what a request path *submitted* rather than on
/// what it returned to the client. The two differ in exactly the case §3.7 is
/// about: a refusal the client sees and the data does not.
#[cfg(test)]
pub fn for_test() -> (Capture, Receiver<Captured>) {
    let (tx, rx) = tokio::sync::mpsc::channel(CHANNEL_DEPTH);
    let capture = Capture {
        tx,
        dropped: Arc::new(AtomicU64::new(0)),
    };
    (capture, rx)
}

/// Drain the channel into the spool.
///
/// Parsing lives here rather than on the request path: this is where a body
/// gets read for its shape and a stream gets summarised for usage, long after
/// the client has its answer.
async fn run(
    mut spool: Spool,
    mut rx: Receiver<Captured>,
    prefix_table: Arc<dyn PrefixTable>,
    pin_table: Arc<dyn PinTable>,
    health: Arc<LocalHealth>,
) {
    tracing::info!(dir = %spool.dir().display(), "capture spool open");
    // The routing decision, in shadow. It lives here rather than on the
    // request path because the body is already parsed here for `Shape`, so it
    // costs a live request nothing. See `crate::shadow`.
    let shadow = crate::shadow::RoutingShadow::new(prefix_table, pin_table);
    while let Some(mut captured) = rx.recv().await {
        captured.enrich_from_bytes();
        let mut record = build_record(&captured);
        warn_if_usage_missing(&record);
        mark_health(
            // Off the record, not off a gateway key: this runs detached, after
            // the response, and the key is long gone. One org's 429 must not
            // park a model for another's traffic.
            &captured.in_flight.org_id,
            record.route_model.as_deref(),
            captured.in_flight.health_scope(),
            health_status(record.status, captured.stream_failure_status),
            // The same reading the failover makes of a refusal, so a retry's
            // refusal states its reset as the first one's does -- Anthropic in
            // its headers, the ChatGPT backend in its body.
            recovers_at_ms(&captured.response_headers, &captured.response_body),
            &health,
            captured.in_flight.health_cooldown_ms,
        );
        let decision = shadow.decide(&captured, &record.usage).await;
        record.turn_kind = decision.turn_kind;
        record.harness_prompt_kind = decision.harness_prompt_kind;
        record.turn_id = decision.turn_id;
        record.cache_warmth = decision.cache_warmth;
        record.cache_prefix_tokens = decision.cache_prefix_tokens;
        record.pin_hit = decision.pin_hit;
        record.pin_model = decision.pin_model;
        if let Err(error) = spool.append(
            &record,
            &captured.in_flight.request_body,
            &captured.response_body,
        ) {
            tracing::error!(id = %record.id, %error, "failed to append to the spool");
        }
    }
}

/// Completed generations should report usage, even on a subscription. Keep
/// cancellations, failed replies, token counts and unmatched routes quiet.
fn warn_if_usage_missing(record: &CaptureRecord) {
    let path = record.path.split('?').next().unwrap_or(&record.path);
    if (200..300).contains(&record.status)
        && record.usage.source != UsageSource::Reported
        && !record.client_aborted
        && record.error_kind.is_none()
        && !record.unmatched_route
        && !path.ends_with("/count_tokens")
        && !path.ends_with(":countTokens")
    {
        tracing::warn!(
            id = %record.id,
            provider = %record.provider_id,
            model = %record.model_upstream,
            path = %record.path,
            stream = record.stream,
            response_bytes = record.response_bytes,
            response_truncated = record.response_truncated,
            "successful upstream response has no readable usage"
        );
    }
}

/// The status health should judge a request by.
///
/// A stream that failed after its headers answered 200 — the upstream errored
/// inside it, or stopped before a finish reason — is judged by the status the
/// same failure would have had before the stream started, not by the 200 on
/// the wire. `worth_avoiding` then decides as it does for any other status, so
/// an in-stream 400 or 500 marks nothing and an in-stream 429, 503 or lost
/// connection (502) does — one rule, wherever the failure arrived.
fn health_status(status: u16, stream_failure_status: Option<u16>) -> u16 {
    stream_failure_status.unwrap_or(status)
}

/// Note a routed request that failed in a way a sibling option could have
/// answered, so the next decision avoids this one.
///
/// Here rather than on the request path for the same reason the pin write is:
/// this runs after the client has its answer, so an observation costs a live
/// request nothing. And it reads the **finished record** rather than the
/// in-flight state, which is what makes it a single rule — a refusal before
/// dispatch (R7) and an upstream 429 arrive at this line in exactly the same
/// shape, and both are equally worth avoiding.
///
/// Scoped to routed traffic by `route_model`. A named request that 429s says
/// nothing this gateway may act on: the client asked for that model by name and
/// the verbatim guarantee means there is no sibling to move it to, so marking
/// would only make a *routed* request avoid a model on someone else's evidence.
fn mark_health(
    tenant: &str,
    route_model: Option<&str>,
    scope: CredentialScope<'_>,
    status: u16,
    recovers_at_ms: Option<u64>,
    health: &LocalHealth,
    configured_ms: u64,
) -> bool {
    let Some(model) = route_model.filter(|_| worth_avoiding(status)) else {
        return false;
    };
    // One `now` for both, so the cooldown that gets logged is the cooldown that
    // gets stored even if the clock moves between the two lines.
    let now = now_ms();
    let cooldown_ms = cooldown_ms(recovers_at_ms, now, configured_ms);
    tracing::info!(
        %model,
        status,
        cooldown_ms,
        // Whether the upstream told us when it recovers, or we fell back to the
        // configured guess. The difference is the whole of why a cooldown here
        // might be hours rather than the minute an operator configured.
        stated_by_upstream = recovers_at_ms.is_some(),
        // Whose traffic this moves. A caller-scoped cooldown reads as hours
        // without touching anybody else, and an operator looking at moved
        // traffic needs to know which of the two they are seeing.
        shared = matches!(scope, CredentialScope::Shared),
        "marking a listed model down; later requests on this credential will \
         route around it"
    );
    health.mark_down(&HealthKey::new(tenant, scope, model), now, cooldown_ms);
    true
}

/// Price a finished exchange, and read whatever rate-limit state came back.
///
/// Both live here rather than on the request path: this runs in the writer,
/// long after the client has its answer.
fn cost_and_limits(
    in_flight: &InFlight,
    usage: &Usage,
    response_headers: &std::collections::BTreeMap<String, String>,
    response_body: &[u8],
) -> (
    tuneloop_core::pricing::Cost,
    Option<tuneloop_core::record::AnthropicLimits>,
) {
    if in_flight.custom {
        return (
            custom_cost(in_flight, usage, response_headers, response_body),
            anthropic_limits_from(response_headers),
        );
    }
    if let Some(rates) = &in_flight.rates {
        let cost = tuneloop_core::pricing::cost_at_rates_for(
            rates,
            Tokens {
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_read: usage.cache_read_tokens,
                cache_creation_total: usage.cache_creation_tokens,
                cache_creation_5m: usage.cache_creation_5m,
                cache_creation_1h: usage.cache_creation_1h,
            },
            usage.source == UsageSource::Reported,
            in_flight.credential_mode == "client" || in_flight.subscription,
        );
        return (cost, anthropic_limits_from(response_headers));
    }
    // The reference the resolution carried, set at dispatch. Absent only on a
    // request that never reached an upstream, which has no usage to price.
    let Some((price_list, price_model)) = in_flight.price.clone() else {
        return (
            tuneloop_core::pricing::Cost::default(),
            anthropic_limits_from(response_headers),
        );
    };
    let cost = cost_of(
        &price_list,
        &price_model,
        Tokens {
            input: usage.input_tokens,
            output: usage.output_tokens,
            cache_read: usage.cache_read_tokens,
            cache_creation_total: usage.cache_creation_tokens,
            cache_creation_5m: usage.cache_creation_5m,
            cache_creation_1h: usage.cache_creation_1h,
        },
        usage.source == UsageSource::Reported,
        in_flight.credential_mode == "client",
        in_flight.subscription,
    );
    (cost, anthropic_limits_from(response_headers))
}

/// What a custom provider's request cost (docs/internal/custom-providers.md, "Cost"):
/// what its gateway reported in the response, then LiteLLM's cost header on a
/// response that did not stream, then the model's own rates, and otherwise
/// nothing -- never a price-table entry that happens to share its name.
///
/// The header only off a stream: LiteLLM sends it before the body, which on a
/// stream is before anything is known to price.
fn custom_cost(
    in_flight: &InFlight,
    usage: &Usage,
    response_headers: &std::collections::BTreeMap<String, String>,
    response_body: &[u8],
) -> tuneloop_core::pricing::Cost {
    use tuneloop_core::pricing::{cost_at_rates, reported_cost, Cost, CostAbsent};
    if let Some(usd) = tuneloop_core::record::reported_usd(response_body) {
        return reported_cost(usd);
    }
    if !in_flight.stream {
        if let Some(usd) = response_headers
            .get("x-litellm-response-cost")
            .and_then(|value| value.trim().parse::<f64>().ok())
            .filter(|usd| usd.is_finite() && *usd >= 0.0)
        {
            return reported_cost(usd);
        }
    }
    match &in_flight.rates {
        Some(rates) => cost_at_rates(
            rates,
            Tokens {
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_read: usage.cache_read_tokens,
                cache_creation_total: usage.cache_creation_tokens,
                cache_creation_5m: usage.cache_creation_5m,
                cache_creation_1h: usage.cache_creation_1h,
            },
            usage.source == UsageSource::Reported,
        ),
        None if usage.source == UsageSource::Reported => Cost::absent(CostAbsent::UnknownModel),
        None => Cost::absent(CostAbsent::UsageAbsent),
    }
}

/// Read the response back in whichever vocabulary it was written.
fn summarize(in_flight: &InFlight, body: &[u8]) -> StreamSummary {
    match (in_flight.response_shape(), in_flight.stream) {
        (Wire::AnthropicMessages, true) => summarize_anthropic_sse(body),
        (Wire::OpenaiResponses, true) => openai::summarize_responses_sse(body),
        (Wire::OpenaiChatCompletions, true) => openai::summarize_chat_sse(body),
        (Wire::OpenaiResponses, false) => openai::summarize_responses_json(body),
        (Wire::OpenaiChatCompletions, false) => openai::summarize_chat_json(body),
        (Wire::GeminiGenerateContent, true) => tuneloop_core::gemini::summarize_gemini_sse(body),
        (Wire::GeminiGenerateContent, false) => tuneloop_core::gemini::summarize_gemini_json(body),
        (Wire::AnthropicMessages, false) => {
            let parsed: Option<serde_json::Value> = serde_json::from_slice(body).ok();
            StreamSummary {
                usage: Usage::from_anthropic_json(body),
                stop_reason: parsed
                    .as_ref()
                    .and_then(|v| v.get("stop_reason"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                event_count: 0,
                message_id: parsed
                    .as_ref()
                    .and_then(|v| v.get("id"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                model: None,
            }
        }
    }
}

/// Whether the client really went away, or merely stopped reading.
///
/// `Captured::client_aborted` says only that the response body was dropped
/// before hyper delivered end-of-body. That is not the same as a cancelled
/// turn: Codex reads until `[DONE]` and closes the connection without
/// consuming the trailing frame, so every one of its turns arrives here
/// looking cancelled.
///
/// A terminal event is the authority. If the upstream said why it stopped, the
/// turn finished, whatever the socket did afterwards — and the distinction
/// matters because "was this turn cancelled" is a signal an eval dataset reads
/// directly.
fn really_aborted(captured: &Captured, stop_reason: &Option<String>) -> bool {
    captured.client_aborted && stop_reason.is_none()
}

/// Assemble the record, then write the classifier columns onto it.
///
/// Filled here rather than in each of the two assemblers below, for the reason
/// this codebase keeps running into: two lists that must agree are two lists
/// that will eventually not. Both assemblers leave these `None` — which is not
/// a derivation and so cannot drift — and the single derivation lives at the
/// one call site both shapes pass through.
fn subagent_parents() -> &'static tuneloop_core::lineage::SubagentParents {
    static PARENTS: std::sync::OnceLock<tuneloop_core::lineage::SubagentParents> =
        std::sync::OnceLock::new();
    PARENTS.get_or_init(tuneloop_core::lineage::SubagentParents::new)
}

#[cfg(test)]
pub(crate) fn build_record_for_test(captured: &Captured) -> CaptureRecord {
    let mut enriched = Captured {
        in_flight: captured.in_flight.clone(),
        status: captured.status,
        error_kind: captured.error_kind.clone(),
        stream_failure_status: captured.stream_failure_status,
        upstream_request_id: captured.upstream_request_id.clone(),
        response_body: captured.response_body.clone(),
        response_headers: captured.response_headers.clone(),
        response_truncated: captured.response_truncated,
        ttft_ms: captured.ttft_ms,
        duration_ms: captured.duration_ms,
        dispatch_ms: captured.dispatch_ms,
        upstream_ttft_ms: captured.upstream_ttft_ms,
        classifier_ms: captured.classifier_ms,
        failover_ms: captured.failover_ms,
        first_byte_at_ms: captured.first_byte_at_ms,
        client_aborted: captured.client_aborted,
    };
    enriched.enrich_from_bytes();
    build_record(&enriched)
}

fn build_record(captured: &Captured) -> CaptureRecord {
    let mut record = assemble(captured);
    let in_flight = &captured.in_flight;

    // Absent on every request that never asked: named traffic, a continuation,
    // a harness prompt, a gateway with no `classifier:` section. That absence
    // is load-bearing rather than merely tidy -- the offline worker claims rows
    // where `classifier_status is null`, so leaving these unset is what hands
    // the row over, and setting them is what stops one turn being labelled and
    // billed twice.
    // Header labels are recorded whether or not a classifier ran -- including
    // on a turn §8 skipped, which `router classify` can label later and
    // merges into.
    record.signals = in_flight.labels();
    // Here rather than in each of `assemble`'s two literals, so a row built
    // either way names its snapshot.
    record.config_version = in_flight.config_version;
    if let Some(PinRecheck::Redecided { attempt, .. }) = &in_flight.recheck {
        record.recheck_attempt = Some(*attempt);
    }
    if let Some(outcome) = &in_flight.classified {
        record.classifier_fingerprint = outcome.fingerprint.clone();
        record.classifier_status = Some(outcome.status.to_string());
        record.classifier_error = outcome.error.clone();
        record.classifier_model = Some(outcome.model.clone());
        record.classifier_input_tokens = Some(outcome.input_tokens);
        record.classifier_output_tokens = Some(outcome.output_tokens);
        record.classifier_cost_usd = outcome.cost_usd;
    }
    record
}

fn assemble(captured: &Captured) -> CaptureRecord {
    let in_flight = &captured.in_flight;
    let request_body = &in_flight.request_body;
    let shape = Shape::from_request(request_body, in_flight.wire);

    if in_flight.event_stream {
        return build_from_event_stream(captured, shape);
    }

    // Where this turn's conversation lives. Only the Responses shape can keep
    // it anywhere but the request body.
    let conversation = match in_flight.wire {
        Wire::OpenaiResponses => openai::conversation_state(request_body),
        _ => openai::ConversationState::default(),
    };

    let summary = summarize(in_flight, &captured.response_body);
    let (usage, stop_reason, sse_event_count, upstream_message_id) = (
        summary.usage,
        summary.stop_reason,
        summary.event_count,
        summary.message_id,
    );

    let aborted = really_aborted(captured, &stop_reason);
    let (cost, anthropic_limits) = cost_and_limits(
        in_flight,
        &usage,
        &captured.response_headers,
        &captured.response_body,
    );

    CaptureRecord {
        id: in_flight.id.clone(),
        received_at_ms: in_flight.received_at_ms,
        key_prefix: in_flight.key_prefix.clone(),
        org_id: Some(in_flight.org_id.clone()),
        key_id: Some(in_flight.key_id.clone()),
        inbound_protocol: in_flight.wire.to_string(),
        method: in_flight.method.clone(),
        path: in_flight.path.clone(),
        unmatched_route: in_flight.unmatched_route,
        provider_id: in_flight.provider_id.clone(),
        wire: in_flight.upstream_wire.clone(),
        transport: in_flight.transport.clone(),
        model_requested: in_flight.model_requested.clone(),
        model_upstream: in_flight.model_upstream.clone(),
        route_model: in_flight.route_model.clone(),
        route_reason: in_flight.route_reason.map(str::to_string),
        predicted_model: in_flight.predicted_model.clone(),
        target_prefix_tokens: in_flight.target_prefix_tokens,
        recheck_attempt: None,
        config_version: None,
        upstream_url: in_flight.upstream_url.clone(),
        // True when a conversion rebuilt the body, which is the one case where
        // the request shape and the response shape disagree.
        body_rewritten: in_flight.response_wire.is_some(),
        stream: in_flight.stream,
        status: captured.status,
        stop_reason,
        error_kind: captured.error_kind.clone(),
        client_aborted: aborted,
        upstream_request_id: captured.upstream_request_id.clone(),
        upstream_message_id,
        previous_response_id: conversation.previous_response_id,
        store: conversation.store,
        ttft_ms: captured.ttft_ms,
        duration_ms: captured.duration_ms,
        dispatch_ms: captured.dispatch_ms,
        upstream_ttft_ms: captured.upstream_ttft_ms,
        classifier_ms: captured.classifier_ms,
        failover_ms: captured.failover_ms,
        failover_status: in_flight.failover_status,
        remedies_applied: in_flight.remedies_applied.clone(),
        request_bytes: request_body.len() as u64,
        response_bytes: captured.response_body.len() as u64,
        response_truncated: captured.response_truncated,
        sse_event_count,
        usage,
        harness: in_flight.harness.clone(),
        harness_version: in_flight.harness_version.clone(),
        session_id: in_flight.lineage.session_id.clone(),
        agent_id: in_flight.lineage.agent_id.clone(),
        synthetic: synthetic_reason(&in_flight.request_headers),
        betas: in_flight.betas.clone(),
        shape,
        request_headers: in_flight.request_headers.clone(),
        response_headers: captured.response_headers.clone(),
        credential_mode: in_flight.credential_mode.to_string(),
        cost,
        anthropic_limits,
        // Filled by `build_record` (the classifier columns) and by the routing
        // shadow (the rest), both after this record is built.
        signals: None,
        classifier_fingerprint: None,
        legacy_task_type: None,
        legacy_predicted_complexity: None,
        classifier_status: None,
        classifier_error: None,
        classifier_model: None,
        classifier_input_tokens: None,
        classifier_output_tokens: None,
        classifier_cost_usd: None,
        turn_kind: None,
        harness_prompt_kind: None,
        turn_id: None,
        cache_warmth: None,
        cache_prefix_tokens: None,
        pin_hit: None,
        pin_model: None,
    }
}

/// A response body that records itself as it is read.
///
/// The accumulation is the only copy anywhere in the pipeline, and it is
/// unavoidable: the client gets the frames as they pass, and the recorder needs
/// them again afterwards.
///
/// Emission is in `Drop` rather than at end-of-stream, because a client
/// disconnect drops the body without ever reaching the end. That path is common
/// — Claude Code cancels turns constantly — and must be recorded as an abort
/// rather than lost.
pub struct CaptureBody {
    inner: Incoming,
    capture: Capture,
    state: Option<PendingCapture>,
}

struct PendingCapture {
    in_flight: InFlight,
    status: u16,
    upstream_request_id: Option<String>,
    response_headers: std::collections::BTreeMap<String, String>,
    accumulated: Vec<u8>,
    truncated: bool,
    timings: Timings,
    first_byte_at: Option<Instant>,
    finished: bool,
}

impl CaptureBody {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        inner: Incoming,
        capture: Capture,
        in_flight: InFlight,
        status: u16,
        upstream_request_id: Option<String>,
        response_headers: std::collections::BTreeMap<String, String>,
        timings: Timings,
    ) -> Self {
        Self {
            inner,
            capture,
            state: Some(PendingCapture {
                in_flight,
                status,
                upstream_request_id,
                response_headers,
                accumulated: Vec::new(),
                truncated: false,
                timings,
                first_byte_at: None,
                finished: false,
            }),
        }
    }
}

impl Body for CaptureBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.get_mut();
        let polled = Pin::new(&mut this.inner).poll_frame(cx);

        if let Some(state) = this.state.as_mut() {
            match &polled {
                Poll::Ready(Some(Ok(frame))) => {
                    if let Some(data) = frame.data_ref() {
                        if state.first_byte_at.is_none() {
                            state.first_byte_at = Some(Instant::now());
                        }
                        let room = MAX_CAPTURED_RESPONSE.saturating_sub(state.accumulated.len());
                        if room >= data.len() {
                            state.accumulated.extend_from_slice(data);
                        } else {
                            state.accumulated.extend_from_slice(&data[..room]);
                            state.truncated = true;
                        }
                    }
                }
                Poll::Ready(None) => state.finished = true,
                Poll::Ready(Some(Err(_))) => state.finished = true,
                Poll::Pending => {}
            }
        }

        polled
    }
}

impl Drop for CaptureBody {
    fn drop(&mut self) {
        let Some(state) = self.state.take() else {
            return;
        };
        let now = Instant::now();
        // Read before `in_flight` is moved into the struct below.
        let first_byte_at_ms = state
            .timings
            .first_byte_at_ms(state.in_flight.received_at_ms, state.first_byte_at);
        self.capture.submit(Captured {
            stream_failure_status: None,
            in_flight: state.in_flight,
            status: state.status,
            error_kind: None,
            upstream_request_id: state.upstream_request_id,
            response_body: Bytes::from(state.accumulated),
            response_headers: state.response_headers,
            response_truncated: state.truncated,
            ttft_ms: state.timings.ttft_ms(state.first_byte_at),
            duration_ms: state.timings.duration_ms(now),
            dispatch_ms: state.timings.dispatch_ms(),
            upstream_ttft_ms: state.timings.upstream_ttft_ms(state.first_byte_at),
            classifier_ms: state.timings.classifier_ms(),
            failover_ms: state.timings.failover_ms(),
            first_byte_at_ms,
            // Dropped before the stream ended: the client went away.
            client_aborted: !state.finished,
        });
    }
}

/// Whose prefix-table entries a request reads and writes: its organization's,
/// or for a routing draft's request its session's alone
/// (`tuneloop_core::cache::Partition`).
///
/// `None` for a draft's request that names no session. It has no partition
/// of its own, and the organization's is the one it must not touch. It has
/// no pin either, so it never reaches a warmth read on the request path.
///
/// The one answer for the three places that build a scope: the incumbent's
/// probe and the candidates' on the request path, and the shadow's after the
/// response. A disagreement among them would write one partition and read
/// another.
pub fn partition<'a>(org_id: &'a str, lineage: &'a Lineage, draft: bool) -> Option<Partition<'a>> {
    if !draft {
        return Some(Partition::Org(org_id));
    }
    lineage
        .session_id
        .as_deref()
        .map(|session| Partition::Session {
            org: org_id,
            session,
        })
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Build a record from raw AWS event-stream frames.
///
/// The stored body is the provider's own bytes rather than the SSE we emitted,
/// so usage has to be decoded here. Keeping the frames is what makes a
/// transcoder bug diagnosable after the fact; re-deriving the SSE is cheap and
/// deterministic, so nothing is lost by not storing it twice.
fn build_from_event_stream(captured: &Captured, shape: Shape) -> CaptureRecord {
    use tuneloop_core::eventstream::{transcode, EventStreamDecoder};

    let mut decoder = EventStreamDecoder::new();
    decoder.push(&captured.response_body);

    let mut sse = Vec::new();
    let mut events = 0u32;
    while let Some(Ok(message)) = decoder.next_message() {
        if let Some(frame) = transcode(&message) {
            sse.extend_from_slice(&frame);
            events += 1;
        }
    }

    let summary = summarize_anthropic_sse(&sse);
    let aborted = really_aborted(captured, &summary.stop_reason);
    let in_flight = &captured.in_flight;
    // Bedrock's event stream: a catalog provider, so never a reported cost.
    let (cost, anthropic_limits) =
        cost_and_limits(in_flight, &summary.usage, &captured.response_headers, &[]);

    CaptureRecord {
        id: in_flight.id.clone(),
        received_at_ms: in_flight.received_at_ms,
        key_prefix: in_flight.key_prefix.clone(),
        org_id: Some(in_flight.org_id.clone()),
        key_id: Some(in_flight.key_id.clone()),
        inbound_protocol: "anthropic".to_string(),
        method: in_flight.method.clone(),
        path: in_flight.path.clone(),
        unmatched_route: in_flight.unmatched_route,
        provider_id: in_flight.provider_id.clone(),
        wire: in_flight.upstream_wire.clone(),
        transport: in_flight.transport.clone(),
        model_requested: in_flight.model_requested.clone(),
        model_upstream: in_flight.model_upstream.clone(),
        route_model: in_flight.route_model.clone(),
        route_reason: in_flight.route_reason.map(str::to_string),
        predicted_model: in_flight.predicted_model.clone(),
        target_prefix_tokens: in_flight.target_prefix_tokens,
        recheck_attempt: None,
        config_version: None,
        upstream_url: in_flight.upstream_url.clone(),
        // Bedrock always rewrites: SigV4 signs a hash of the body.
        body_rewritten: true,
        stream: true,
        status: captured.status,
        stop_reason: summary.stop_reason,
        error_kind: captured.error_kind.clone(),
        client_aborted: aborted,
        upstream_request_id: captured.upstream_request_id.clone(),
        upstream_message_id: summary.message_id,
        // Bedrock serves the Anthropic shape, which has no server-side
        // conversation state to point at.
        previous_response_id: None,
        store: None,
        ttft_ms: captured.ttft_ms,
        duration_ms: captured.duration_ms,
        dispatch_ms: captured.dispatch_ms,
        upstream_ttft_ms: captured.upstream_ttft_ms,
        classifier_ms: captured.classifier_ms,
        failover_ms: captured.failover_ms,
        failover_status: in_flight.failover_status,
        remedies_applied: in_flight.remedies_applied.clone(),
        request_bytes: in_flight.request_body.len() as u64,
        response_bytes: captured.response_body.len() as u64,
        response_truncated: captured.response_truncated,
        sse_event_count: events,
        usage: summary.usage,
        harness: in_flight.harness.clone(),
        harness_version: in_flight.harness_version.clone(),
        session_id: in_flight.lineage.session_id.clone(),
        agent_id: in_flight.lineage.agent_id.clone(),
        synthetic: synthetic_reason(&in_flight.request_headers),
        betas: in_flight.betas.clone(),
        shape,
        request_headers: in_flight.request_headers.clone(),
        response_headers: captured.response_headers.clone(),
        credential_mode: in_flight.credential_mode.to_string(),
        cost,
        anthropic_limits,
        // Filled by `build_record` (the classifier columns) and by the routing
        // shadow (the rest), both after this record is built.
        signals: None,
        classifier_fingerprint: None,
        legacy_task_type: None,
        legacy_predicted_complexity: None,
        classifier_status: None,
        classifier_error: None,
        classifier_model: None,
        classifier_input_tokens: None,
        classifier_output_tokens: None,
        classifier_cost_usd: None,
        turn_kind: None,
        harness_prompt_kind: None,
        turn_id: None,
        cache_warmth: None,
        cache_prefix_tokens: None,
        pin_hit: None,
        pin_model: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The memo key these tests assert on, built with the same tenant the
    /// gateway passes on both the decision path and the mark — so a test that
    /// built a key any other way would be asserting about a partition no
    /// request ever lands in.
    ///
    /// Which tenant is not the point here; that these two paths agree on one
    /// is. A test that wants to show they must *disagree* — one org's cooldown
    /// not becoming another's — passes its own strings to `HealthKey::new`
    /// rather than reaching for this.
    fn health_key(credential: CredentialScope<'_>, model: &str) -> HealthKey {
        HealthKey::new(TENANT, credential, model)
    }
    use http::HeaderMap;

    /// The organization these tests run as.
    ///
    /// A literal rather than an import: the point of the tenant parameter is
    /// that a test wanting two organizations can just pass another string, and
    /// a shared constant is how that stops being possible.
    const TENANT: &str = "org_test";

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(
                http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                http::HeaderValue::from_str(value).unwrap(),
            );
        }
        map
    }

    /// A synthetic timeline, so the arithmetic is tested rather than the clock.
    fn at(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    /// The writer's half of the memo: what makes a routed request's failure
    /// change where the *next* one goes.
    #[test]
    fn a_routed_failure_a_sibling_could_answer_marks_the_model_down() {
        let health = LocalHealth::new();
        assert!(mark_health(
            TENANT,
            Some("claude-opus-5"),
            CredentialScope::Shared,
            429,
            None,
            &health,
            60_000
        ));
        assert!(health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms()
        ));
    }

    /// A stream that failed after its 200 is judged by the status it amounted
    /// to, through the same rule as any other: a lost connection, a 503 or a
    /// 429 moves routed traffic off the model; a 400 the request caused, or a
    /// 500, does not — as neither would have before the stream started.
    #[test]
    fn a_stream_that_failed_after_its_200_is_judged_by_the_status_it_amounted_to() {
        for (stream_status, marks) in [
            (502, true),
            (503, true),
            (429, true),
            (400, false),
            (500, false),
        ] {
            let health = LocalHealth::new();
            assert_eq!(
                mark_health(
                    TENANT,
                    Some("qwen3.8-max"),
                    CredentialScope::Shared,
                    health_status(200, Some(stream_status)),
                    None,
                    &health,
                    60_000
                ),
                marks,
                "{stream_status}"
            );
            assert_eq!(
                health.is_down(
                    &health_key(CredentialScope::Shared, "qwen3.8-max"),
                    now_ms()
                ),
                marks,
                "{stream_status}"
            );
        }
        assert_eq!(health_status(200, None), 200);
        assert_eq!(health_status(429, None), 429);
    }

    #[test]
    fn a_routed_failure_the_sibling_would_repeat_marks_nothing() {
        // A 400 fails identically on the sibling, having paid a prompt-cache
        // rebuild first, and a 403 is an operator error that routing around
        // would hide. §3.6.
        let health = LocalHealth::new();
        for status in [200, 400, 403, 500] {
            assert!(!mark_health(
                TENANT,
                Some("claude-opus-5"),
                CredentialScope::Shared,
                status,
                None,
                &health,
                60_000
            ));
        }
        assert!(!health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms()
        ));
    }

    /// The verbatim guarantee reaches this far. A client that named a model has
    /// no sibling to be moved to, so its 429 is not evidence this gateway may
    /// act on -- acting on it would make *routed* traffic avoid a model on
    /// someone else's behalf.
    #[test]
    fn a_named_request_failing_marks_nothing() {
        let health = LocalHealth::new();
        assert!(!mark_health(
            TENANT,
            None,
            CredentialScope::Shared,
            429,
            None,
            &health,
            60_000
        ));
        assert!(health.down(now_ms()).is_empty());
    }

    /// A subscription window is hours out, and the sixty-second configured
    /// value would re-probe it hundreds of times to relearn what this refusal
    /// already said. The reset it named wins.
    #[test]
    fn a_refusal_that_named_its_reset_is_avoided_until_then() {
        let health = LocalHealth::new();
        let five_hours = now_ms() + 5 * 60 * 60 * 1_000;
        assert!(mark_health(
            TENANT,
            Some("claude-opus-5"),
            CredentialScope::Shared,
            429,
            Some(five_hours),
            &health,
            60_000
        ));

        // Well past the configured cooldown, and still avoided.
        assert!(health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms() + 60 * 60 * 1_000
        ));
        assert!(!health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            five_hours + 1
        ));
    }

    /// The test the milestone above should have had. A five-hour reset is read
    /// off *one caller's* subscription headers, so an unscoped mark takes the
    /// most personal number in the system and applies it to everybody: every
    /// other developer routed off the model, each paying a 39,233-token prefix
    /// rebuild, for the length of a stranger's window.
    #[test]
    fn one_callers_exhausted_window_does_not_move_another_callers_traffic() {
        let health = LocalHealth::new();
        let five_hours = now_ms() + 5 * 60 * 60 * 1_000;
        assert!(mark_health(
            TENANT,
            Some("claude-opus-5"),
            CredentialScope::Caller("tl_sk_alpha"),
            429,
            Some(five_hours),
            &health,
            60_000
        ));

        // The caller who hit their own ceiling is routed around, for as long as
        // their own headers said.
        assert!(health.is_down(
            &health_key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            now_ms() + 60 * 60 * 1_000
        ));
        // Everybody else is untouched -- another subscription, and the
        // gateway's own credential.
        assert!(!health.is_down(
            &health_key(CredentialScope::Caller("tl_sk_beta"), "claude-opus-5"),
            now_ms()
        ));
        assert!(!health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms()
        ));
    }

    /// `credential_mode` is what actually happened, and it is the only thing
    /// the writer reads to decide whose observation this is. A request served
    /// on the gateway's own key marks the shared scope however the caller
    /// authenticated.
    #[test]
    fn the_scope_follows_the_credential_that_paid_not_the_key_that_authenticated() {
        let mut in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_alpha",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );

        // The default, and every pre-dispatch refusal: the gateway's own.
        assert_eq!(in_flight.credential_mode, "provider");
        assert_eq!(in_flight.health_scope(), CredentialScope::Shared);

        // What `outbound_for` sets when `credential_plan` forwards the caller's.
        in_flight.credential_mode = "client";
        assert_eq!(
            in_flight.health_scope(),
            CredentialScope::Caller("tl_sk_alpha")
        );
    }

    /// Bedrock's 503s carry no such header, and are the failure this whole
    /// feature was built for. They must land exactly where they did before.
    #[test]
    fn a_refusal_that_named_nothing_keeps_the_configured_cooldown() {
        let health = LocalHealth::new();
        assert!(mark_health(
            TENANT,
            Some("claude-opus-5"),
            CredentialScope::Shared,
            503,
            None,
            &health,
            60_000
        ));
        assert!(health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms() + 59_000
        ));
        assert!(!health.is_down(
            &health_key(CredentialScope::Shared, "claude-opus-5"),
            now_ms() + 61_000
        ));
    }

    #[test]
    fn the_two_halves_of_ttft_add_up_to_ttft() {
        let t0 = Instant::now();
        let timings = Timings {
            started: t0,
            dispatched_at: Some(at(t0, 4)),
            classifier: None,
            failover: None,
        };
        let first_byte = Some(at(t0, 600));

        // This identity is the whole point: the gateway's own cost is a
        // subtraction from two measured numbers, never an estimate.
        assert_eq!(timings.dispatch_ms(), Some(4));
        assert_eq!(timings.upstream_ttft_ms(first_byte), Some(596));
        assert_eq!(timings.ttft_ms(first_byte), Some(600));
        assert_eq!(
            timings.dispatch_ms().unwrap() + timings.upstream_ttft_ms(first_byte).unwrap(),
            timings.ttft_ms(first_byte).unwrap()
        );
    }

    /// The identity has to survive the truncation, not just whole milliseconds.
    ///
    /// All three numbers are `as_millis()` of independently measured durations,
    /// so three truncations can disagree: 0.9ms of dispatch and 401.5ms to the
    /// first byte read as 0 + 400, against a `ttft_ms` of 401. The millisecond
    /// does not matter; the identity does, because the figure the product
    /// publishes is the subtraction of two of these and a reader has to be able
    /// to do it.
    ///
    /// This was latent while the clock started immediately before the upstream
    /// call, where dispatch was a rounding error's worth of time. Starting it
    /// when the request arrives -- which is what makes `dispatch_ms` include
    /// the routing decision -- gives the truncation something to lose.
    #[test]
    fn the_halves_still_sum_when_the_marks_fall_between_milliseconds() {
        let t0 = Instant::now();
        let timings = Timings {
            started: t0,
            dispatched_at: Some(t0 + Duration::from_micros(900)),
            classifier: None,
            failover: None,
        };
        let first_byte = Some(t0 + Duration::from_micros(401_500));

        let (dispatch, upstream, ttft) = (
            timings.dispatch_ms().unwrap(),
            timings.upstream_ttft_ms(first_byte).unwrap(),
            timings.ttft_ms(first_byte).unwrap(),
        );
        assert_eq!(
            dispatch + upstream,
            ttft,
            "dispatch {dispatch} + upstream {upstream} != ttft {ttft}"
        );
    }

    #[test]
    fn a_request_that_never_reached_an_upstream_says_so() {
        let t0 = Instant::now();
        let timings = Timings {
            started: t0,
            dispatched_at: None,
            classifier: None,
            failover: None,
        };
        // Null rather than zero: we did not dispatch in 0ms, we never
        // dispatched, and a percentile that averaged in a zero would understate
        // the very overhead this column exists to report.
        assert_eq!(timings.dispatch_ms(), None);
        assert_eq!(timings.upstream_ttft_ms(Some(at(t0, 600))), None);
        // Duration still counts: time spent failing is time the client waited.
        assert_eq!(timings.duration_ms(at(t0, 30)), 30);
    }

    #[test]
    fn the_first_dispatch_wins() {
        let mut timings = Timings::start();
        timings.dispatched();
        let first = timings.dispatch_ms();
        std::thread::sleep(Duration::from_millis(15));
        timings.dispatched();
        // A retry inside `forward` must not restart the clock, or the overhead
        // of the attempt that failed would vanish from the number.
        assert_eq!(timings.dispatch_ms(), first);
    }

    /// The latency identity is what forces the shape of a failover. The
    /// attempt that refused happened *before* the serving request reached the
    /// wire, so its round trip belongs inside `dispatch_ms` -- the same nesting
    /// `classifier_ms` has -- and not inside the upstream's share, where it
    /// would read as the model that actually answered being slow.
    #[test]
    fn a_refused_attempt_is_charged_to_dispatch_and_not_to_the_upstream() {
        let mut timings = Timings::start();
        timings.dispatched();
        std::thread::sleep(Duration::from_millis(20));

        timings.redispatched();
        let failover = timings
            .failover_ms()
            .expect("the refused attempt cost something");
        assert!(failover >= 20, "{failover}ms");
        // Nothing is on the wire again yet, and saying otherwise would hand the
        // second attempt the first one's clock.
        assert_eq!(timings.dispatch_ms(), None);

        timings.dispatched();
        let dispatch = timings
            .dispatch_ms()
            .expect("the second attempt dispatched");
        assert!(dispatch >= failover, "{dispatch}ms against {failover}ms");
    }

    #[test]
    fn a_request_that_never_failed_over_reports_no_failover() {
        let mut timings = Timings::start();
        timings.dispatched();
        assert_eq!(timings.failover_ms(), None);
    }

    /// Two refusals before one answers. Both round trips were paid for, so both
    /// are in the number -- otherwise the column would report the cost of the
    /// last mistake rather than the cost of the failover.
    #[test]
    fn a_second_refusal_adds_to_the_first_rather_than_replacing_it() {
        let mut timings = Timings::start();
        timings.dispatched();
        std::thread::sleep(Duration::from_millis(15));
        timings.redispatched();
        let one = timings.failover_ms().unwrap();

        timings.dispatched();
        std::thread::sleep(Duration::from_millis(15));
        timings.redispatched();
        assert!(
            timings.failover_ms().unwrap() >= one + 15,
            "{:?}",
            timings.failover_ms()
        );
    }

    /// `redispatched` is the only thing that moves the mark, so a caller that
    /// never dispatched cannot invent a failover out of nothing.
    #[test]
    fn redispatching_without_a_dispatch_is_nothing_at_all() {
        let mut timings = Timings::start();
        timings.redispatched();
        assert_eq!(timings.failover_ms(), None);
        assert_eq!(timings.dispatch_ms(), None);
    }

    #[test]
    fn a_first_byte_before_dispatch_reads_zero_rather_than_panicking() {
        let t0 = Instant::now();
        let timings = Timings {
            started: t0,
            dispatched_at: Some(at(t0, 10)),
            classifier: None,
            failover: None,
        };
        // Not reachable through the normal path, but `Instant` subtraction
        // panics on underflow in debug and one malformed timing must not take
        // down a request that already succeeded.
        assert_eq!(timings.upstream_ttft_ms(Some(at(t0, 5))), Some(0));
    }

    #[test]
    fn the_classifier_is_absent_until_one_runs() {
        let mut timings = Timings::start();
        assert_eq!(timings.classifier_ms(), None);
        timings.classified(Duration::from_millis(820));
        assert_eq!(timings.classifier_ms(), Some(820));
    }

    #[test]
    fn reads_the_client_fingerprint_off_the_request() {
        let in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/messages",
            &headers(&[
                ("user-agent", "claude-cli/2.1.233 (external, cli)"),
                ("x-claude-code-session-id", "sess-abc12345"),
                ("x-claude-code-agent-id", "agent-1"),
                (
                    "anthropic-beta",
                    "context-management-2025-06-27, fine-grained-tool-streaming-2025-05-14",
                ),
            ]),
        );

        assert_eq!(in_flight.harness.as_deref(), Some("claude-cli"));
        assert_eq!(in_flight.harness_version.as_deref(), Some("2.1.233"));
        assert_eq!(
            in_flight.lineage.session_id.as_deref(),
            Some("sess-abc12345")
        );
        assert_eq!(in_flight.lineage.agent_id.as_deref(), Some("agent-1"));
        assert_eq!(
            in_flight.betas,
            vec![
                "context-management-2025-06-27".to_string(),
                "fine-grained-tool-streaming-2025-05-14".to_string()
            ],
            "a comma-joined beta header must split into separate values"
        );
    }

    #[test]
    fn codex_session_identity_is_read_from_its_own_header() {
        let in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/responses",
            &headers(&[
                ("user-agent", "codex-tui/0.153.4 (Mac OS 14.7.3; arm64)"),
                ("originator", "codex-tui"),
                ("session-id", "01a08239-be14-7503-97ab-20cbccce2460"),
            ]),
        );
        assert_eq!(in_flight.harness.as_deref(), Some("codex-tui"));
        assert_eq!(in_flight.harness_version.as_deref(), Some("0.153.4"));
        assert_eq!(
            in_flight.lineage.session_id.as_deref(),
            Some("01a08239-be14-7503-97ab-20cbccce2460")
        );
    }

    #[test]
    fn claude_codes_session_header_still_wins_where_both_appear() {
        let in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/messages",
            &headers(&[
                ("x-claude-code-session-id", "sess-claude"),
                ("session-id", "sess-generic"),
            ]),
        );
        assert_eq!(in_flight.lineage.session_id.as_deref(), Some("sess-claude"));
    }

    #[test]
    fn a_request_without_the_session_headers_records_nulls_not_guesses() {
        let in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );
        assert_eq!(in_flight.lineage.session_id, None);
        assert_eq!(in_flight.lineage.agent_id, None);
        assert_eq!(in_flight.harness, None);
        assert!(in_flight.betas.is_empty());
    }

    fn captured(stream: bool, response: &'static [u8]) -> Captured {
        let mut in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/messages",
            &HeaderMap::new(),
        );
        in_flight.stream = stream;
        in_flight.provider_id = "anthropic".into();
        in_flight.upstream_wire = "anthropic_messages".into();
        in_flight.transport = "http".into();
        in_flight.model_requested = Some("claude-haiku-4-5".into());
        in_flight.model_upstream = "claude-haiku-4-5".into();
        in_flight.request_body = Bytes::from_static(
            br#"{"model":"claude-haiku-4-5","messages":[{"role":"user","content":"hi"}]}"#,
        );
        let in_flight_received_at = in_flight.received_at_ms;
        Captured {
            stream_failure_status: None,
            in_flight,
            status: 200,
            error_kind: None,
            upstream_request_id: Some("req_abc".into()),
            response_body: Bytes::from_static(response),
            response_headers: Default::default(),
            response_truncated: false,
            ttft_ms: Some(600),
            duration_ms: 2110,
            dispatch_ms: Some(4),
            upstream_ttft_ms: Some(596),
            classifier_ms: None,
            failover_ms: None,
            first_byte_at_ms: Some(in_flight_received_at + 600),
            client_aborted: false,
        }
    }

    #[test]
    fn builds_a_record_from_a_streamed_exchange() {
        let sse = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-haiku-4-5-20251001\",\"usage\":{\"input_tokens\":12,\"output_tokens\":1}}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":17}}\n\n";
        let record = build_record(&captured(true, sse));

        assert_eq!(record.usage.input_tokens, 12);
        assert_eq!(
            record.usage.output_tokens, 17,
            "the final count, not the placeholder"
        );
        assert_eq!(record.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(record.upstream_message_id.as_deref(), Some("msg_1"));
        assert_eq!(record.sse_event_count, 2);
        assert_eq!(record.shape.message_count, 1);
        assert_eq!(record.ttft_ms, Some(600));
        assert!(!record.client_aborted);
    }

    /// A model whose upstream id prices nowhere under its own name -- an
    /// opaque host id -- is priced through the reference its resolution
    /// carried, not re-derived from the transport and the upstream id.
    #[test]
    fn a_turn_is_priced_at_the_reference_its_resolution_carried() {
        let json = br#"{"id":"msg_2","stop_reason":"end_turn","usage":{"input_tokens":13,"output_tokens":5}}"#;
        let mut c = captured(false, json);
        c.in_flight.upstream_wire = "anthropic".into();
        c.in_flight.model_upstream = "arn:aws:bedrock:profile/opaque".into();
        c.in_flight.price = Some(("anthropic".into(), "claude-haiku-4-5".into()));
        let record = build_record(&c);
        assert!(record.cost.usd.is_some(), "{:?}", record.cost);
    }

    /// docs/internal/custom-providers.md, "Cost": a custom provider's request is
    /// priced at what its gateway reported, then at the model's own rates.
    fn custom(stream: bool, response: &'static [u8]) -> Captured {
        let mut c = captured(stream, response);
        c.in_flight.custom = true;
        // A list that does price this name: a custom model must not take it.
        c.in_flight.price = Some(("custom".into(), "claude-haiku-4-5".into()));
        c
    }

    /// LiteLLM writes it into a stream's `message_delta` usage when asked,
    /// OpenRouter into every response's.
    #[test]
    fn a_custom_providers_stream_is_priced_at_the_cost_it_reported() {
        let sse = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":12,\"output_tokens\":1}}}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":17,\"cost\":0.0042}}\n\n";
        let record = build_record(&custom(true, sse));
        assert_eq!(record.cost.usd, Some(0.0042));
        assert_eq!(record.cost.table_version, tuneloop_core::pricing::REPORTED);
        assert_eq!(
            record.cost.basis,
            Some(tuneloop_core::pricing::CostBasis::Billed)
        );
    }

    #[test]
    fn a_custom_providers_responses_body_is_priced_at_the_cost_it_reported() {
        let json = br#"{"id":"resp_1","status":"completed","usage":{"input_tokens":3,"output_tokens":2,"cost":0.25}}"#;
        let mut c = custom(false, json);
        c.in_flight.wire = Wire::OpenaiResponses;
        c.in_flight.upstream_wire = "openai_responses".into();
        assert_eq!(build_record(&c).cost.usd, Some(0.25));
    }

    /// LiteLLM's header, off a stream only: it is sent before the body.
    #[test]
    fn litellms_cost_header_prices_a_custom_response_that_did_not_stream() {
        let json = br#"{"id":"msg_2","stop_reason":"end_turn","usage":{"input_tokens":13,"output_tokens":5}}"#;
        let mut c = custom(false, json);
        c.response_headers
            .insert("x-litellm-response-cost".into(), "0.0031".into());
        assert_eq!(build_record(&c).cost.usd, Some(0.0031));

        let sse = b"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"input_tokens\":13,\"output_tokens\":5}}\n\n";
        let mut streamed = custom(true, sse);
        streamed
            .response_headers
            .insert("x-litellm-response-cost".into(), "0.0".into());
        assert_eq!(build_record(&streamed).cost.usd, None);
    }

    /// Nothing reported: the model's own rates, and without them no price
    /// at all -- not the price table's, under a name that happens to match.
    #[test]
    fn an_unreported_custom_cost_is_priced_at_the_models_rates_or_not_at_all() {
        let json = br#"{"id":"msg_2","stop_reason":"end_turn","usage":{"input_tokens":1000000,"output_tokens":1000000}}"#;
        let mut c = custom(false, json);
        let unpriced = build_record(&c);
        assert_eq!(unpriced.cost.usd, None);
        assert_eq!(
            unpriced.cost.absent,
            Some(tuneloop_core::pricing::CostAbsent::UnknownModel)
        );

        c.in_flight.rates = Some(tuneloop_core::pricing::ModelPrice {
            input: 1.0,
            output: 4.0,
            cache_write_5m: 1.0,
            cache_write_1h: 1.0,
            cache_read: 0.1,
        });
        let priced = build_record(&c);
        assert_eq!(priced.cost.usd, Some(5.0));
        assert_eq!(
            priced.cost.table_version,
            tuneloop_core::pricing::SNAPSHOT_RATES
        );
    }

    #[test]
    fn an_added_model_on_a_catalog_provider_prices_from_its_rates_under_the_providers_basis() {
        let json = br#"{"id":"msg_3","stop_reason":"end_turn","usage":{"input_tokens":1000000,"output_tokens":1000000}}"#;
        let mut metered = captured(false, json);
        metered.in_flight.price = Some(("anthropic".into(), "claude-unlisted".into()));
        metered.in_flight.rates = Some(tuneloop_core::pricing::ModelPrice {
            input: 3.0,
            output: 15.0,
            cache_write_5m: 3.75,
            cache_write_1h: 6.0,
            cache_read: 0.3,
        });
        let billed = build_record(&metered);
        assert_eq!(billed.cost.usd, Some(18.0));
        assert_eq!(
            billed.cost.table_version,
            tuneloop_core::pricing::SNAPSHOT_RATES
        );
        assert_eq!(
            billed.cost.basis,
            Some(tuneloop_core::pricing::CostBasis::Billed)
        );

        let mut sub = metered;
        sub.in_flight.subscription = true;
        let notional = build_record(&sub);
        assert_eq!(notional.cost.usd, Some(18.0));
        assert_eq!(
            notional.cost.basis,
            Some(tuneloop_core::pricing::CostBasis::Notional)
        );
    }

    /// The field is believed from a custom provider alone.
    #[test]
    fn a_catalog_providers_reported_cost_is_not_believed() {
        let json = br#"{"id":"msg_2","stop_reason":"end_turn","usage":{"input_tokens":13,"output_tokens":5,"cost":99.0}}"#;
        let mut c = captured(false, json);
        c.in_flight.price = Some(("anthropic".into(), "claude-haiku-4-5".into()));
        let record = build_record(&c);
        assert_ne!(record.cost.usd, Some(99.0));
        assert!(record.cost.usd.is_some());
    }

    #[test]
    fn builds_a_record_from_a_non_streamed_exchange() {
        let json = br#"{"id":"msg_2","stop_reason":"end_turn","usage":{"input_tokens":13,"output_tokens":5}}"#;
        let record = build_record(&captured(false, json));

        assert_eq!(record.usage.input_tokens, 13);
        assert_eq!(record.usage.output_tokens, 5);
        assert_eq!(record.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(record.upstream_message_id.as_deref(), Some("msg_2"));
        assert_eq!(record.sse_event_count, 0);
    }

    #[test]
    fn response_prefix_detection_only_fills_in_a_missing_content_type() {
        for (body, stream) in [
            (&b"event: response.created\ndata: {}\n\n"[..], true),
            (&b"data: {}\n\n"[..], true),
            (&b"\r\ndata: {}\r\n\r\n"[..], true),
            (&br#"{"message":"data: is only text"}"#[..], false),
            (&b""[..], false),
            (&b"eventually not SSE"[..], false),
        ] {
            let mut c = captured(false, body);
            c.enrich_from_bytes();
            assert_eq!(c.in_flight.stream, stream, "{body:?}");
        }

        for (content_type, stream) in [
            ("application/json", false),
            ("text/plain", false),
            ("text/event-stream; charset=utf-8", true),
        ] {
            let mut c = captured(stream, b"data: {}\n\n");
            c.response_headers
                .insert("content-type".into(), content_type.into());
            c.enrich_from_bytes();
            assert_eq!(c.in_flight.stream, stream, "{content_type}");
        }

        let mut bedrock = captured(true, b"binary frames");
        bedrock.in_flight.event_stream = true;
        bedrock.enrich_from_bytes();
        assert!(bedrock.in_flight.stream);
    }

    #[test]
    fn a_headerless_json_response_still_records_usage_as_json() {
        let c = captured(
            false,
            br#"{"id":"msg_json","stop_reason":"end_turn","usage":{"input_tokens":13,"output_tokens":5}}"#,
        );
        let record = build_record_for_test(&c);
        assert!(!record.stream);
        assert_eq!(record.usage.source, UsageSource::Reported);
        assert_eq!(record.usage.input_tokens, 13);
        assert_eq!(record.usage.output_tokens, 5);
        assert_eq!(record.stop_reason.as_deref(), Some("end_turn"));
    }

    #[test]
    fn missing_usage_warns_for_successful_generations() {
        #[derive(Clone)]
        struct Log(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Log {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let log = Log(Arc::default());
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .without_time()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(move || writer.clone())
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            let mut record = build_record(&captured(false, b"{}"));
            warn_if_usage_missing(&record);
            record.status = 500;
            warn_if_usage_missing(&record);
            record.status = 200;
            record.client_aborted = true;
            warn_if_usage_missing(&record);
            record.client_aborted = false;
            record.error_kind = Some("stream_error".into());
            warn_if_usage_missing(&record);
            record.error_kind = None;
            record.unmatched_route = true;
            warn_if_usage_missing(&record);
            record.unmatched_route = false;
            for path in [
                "/v1/messages/count_tokens?beta=true",
                "/v1beta/models/m:countTokens",
            ] {
                record.path = path.into();
                warn_if_usage_missing(&record);
            }
            record.path = "/v1/messages".into();
            record.usage.source = UsageSource::Reported;
            warn_if_usage_missing(&record);
        });
        let output = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        assert_eq!(output.lines().count(), 1, "{output}");
        assert!(
            output.contains("successful upstream response has no readable usage"),
            "{output}"
        );
        assert!(output.contains("provider=anthropic"), "{output}");
    }

    /// A body the gateway changed says so on its row, whichever builder the
    /// response shape takes it through.
    #[test]
    fn the_remedies_applied_reach_the_record() {
        for event_stream in [false, true] {
            let mut c = captured(false, br#"{"id":"msg_2","stop_reason":"end_turn"}"#);
            c.in_flight.event_stream = event_stream;
            c.in_flight.remedies_applied = vec!["system_as_user_turn".into()];
            assert_eq!(
                build_record(&c).remedies_applied,
                ["system_as_user_turn"],
                "event_stream={event_stream}"
            );
        }
    }

    /// The key a request authenticated with is on its row, whichever builder
    /// the response shape takes it through. It is how a session is attributed
    /// to a person (`api_keys.user_id`).
    #[test]
    fn the_key_id_reaches_the_record() {
        for event_stream in [false, true] {
            let mut c = captured(false, br#"{"id":"msg_2","stop_reason":"end_turn"}"#);
            c.in_flight.event_stream = event_stream;
            assert_eq!(
                build_record(&c).key_id.as_deref(),
                Some("k_test"),
                "event_stream={event_stream}"
            );
        }
    }

    /// `x-tuneloop-synthetic` marks the record with its reason, whichever
    /// builder the response shape takes it through: trimmed and cut to 64
    /// characters, since it is only shown. A value that says nothing marks
    /// nothing (docs/internal/synthetic-traffic.md).
    #[test]
    fn the_synthetic_reason_reaches_the_record_trimmed_and_cut() {
        let long = "r".repeat(100);
        let cases: [(Option<&str>, Option<&str>); 5] = [
            (Some("replay"), Some("replay")),
            (Some("  eval \t"), Some("eval")),
            (Some(long.as_str()), Some(&long[..64])),
            (Some(""), None),
            (None, None),
        ];
        for (sent, kept) in cases {
            let sent_headers: Vec<(&str, &str)> = sent
                .map(|v| ("x-tuneloop-synthetic", v))
                .into_iter()
                .collect();
            let begun = InFlight::begin(
                TENANT,
                "k_test",
                "tl_sk_abcdef",
                "POST",
                "/v1/messages",
                &headers(&sent_headers),
            );
            for event_stream in [false, true] {
                let mut c = captured(false, br#"{"id":"msg_2","stop_reason":"end_turn"}"#);
                c.in_flight.event_stream = event_stream;
                c.in_flight.request_headers = begun.request_headers.clone();
                assert_eq!(
                    build_record(&c).synthetic.as_deref(),
                    kept,
                    "sent={sent:?} event_stream={event_stream}"
                );
            }
        }
    }

    #[test]
    fn an_aborted_stream_still_records_what_arrived() {
        let partial = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_3\",\"usage\":{\"input_tokens\":40,\"output_tokens\":1}}}\n\n";
        let mut c = captured(true, partial);
        c.client_aborted = true;
        c.status = 200;
        let record = build_record(&c);

        assert!(record.client_aborted, "an ESC must not look like a success");
        assert_eq!(record.usage.input_tokens, 40, "input was already billed");
        assert_eq!(record.stop_reason, None, "it never finished");
    }

    fn openai_captured(wire: Wire, request: &'static [u8], response: &'static [u8]) -> Captured {
        let mut in_flight = InFlight::begin(
            TENANT,
            "k_test",
            "tl_sk_abcdef",
            "POST",
            "/v1/responses",
            &HeaderMap::new(),
        );
        in_flight.stream = true;
        in_flight.wire = wire;
        in_flight.provider_id = "openai".into();
        in_flight.upstream_wire = "openai_responses".into();
        in_flight.transport = "http".into();
        in_flight.model_requested = Some("gpt-5.3-codex".into());
        in_flight.model_upstream = "gpt-5.3-codex".into();
        in_flight.request_body = Bytes::from_static(request);
        let in_flight_received_at = in_flight.received_at_ms;
        Captured {
            stream_failure_status: None,
            in_flight,
            status: 200,
            error_kind: None,
            upstream_request_id: Some("req_openai".into()),
            response_body: Bytes::from_static(response),
            response_headers: Default::default(),
            response_truncated: false,
            ttft_ms: Some(300),
            duration_ms: 1200,
            dispatch_ms: Some(3),
            upstream_ttft_ms: Some(297),
            classifier_ms: None,
            failover_ms: None,
            first_byte_at_ms: Some(in_flight_received_at + 300),
            client_aborted: false,
        }
    }

    #[test]
    fn a_responses_turn_records_where_its_conversation_lives() {
        let request = br#"{"model":"gpt-5.3-codex","previous_response_id":"resp_prev","store":false,"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}],"instructions":"be terse","reasoning":{"effort":"high"}}"#;
        let response = b"data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\",\"usage\":{\"input_tokens\":500,\"input_tokens_details\":{\"cached_tokens\":400},\"output_tokens\":8}}}\n\n";
        let record = build_record(&openai_captured(Wire::OpenaiResponses, request, response));

        assert_eq!(record.inbound_protocol, "openai_responses");
        assert_eq!(record.previous_response_id.as_deref(), Some("resp_prev"));
        assert_eq!(record.store, Some(false));
        assert_eq!(record.upstream_message_id.as_deref(), Some("resp_2"));
        assert_eq!(
            record.usage.input_tokens, 100,
            "the cached prefix must not also be billed as input"
        );
        assert_eq!(record.usage.cache_read_tokens, 400);
        assert_eq!(record.shape.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(record.shape.system_bytes, 8, "`instructions`, not `system`");
    }

    #[test]
    fn an_anthropic_turn_is_unaffected_by_the_openai_path() {
        let sse = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":12,\"output_tokens\":1}}}\n\n";
        let record = build_record(&captured(true, sse));
        assert_eq!(record.inbound_protocol, "anthropic_messages");
        assert_eq!(record.previous_response_id, None);
        assert_eq!(record.store, None);
        assert_eq!(record.usage.input_tokens, 12);
    }

    #[test]
    fn a_client_that_stops_reading_after_the_last_event_is_not_an_abort() {
        // Codex closes the socket on `[DONE]` without consuming the trailing
        // frame, so hyper never reports end-of-body. Every one of its turns
        // would otherwise record as cancelled, which is a signal an eval
        // dataset reads directly.
        let response = b"data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_3\",\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}}\n\n";
        let request = br#"{"model":"gpt-5.6-sol","input":"hi"}"#;
        let mut c = openai_captured(Wire::OpenaiResponses, request, response);
        c.client_aborted = true;
        let record = build_record(&c);
        assert!(
            !record.client_aborted,
            "a turn that reached response.completed finished"
        );
        assert_eq!(record.stop_reason.as_deref(), Some("completed"));
    }

    #[test]
    fn a_stream_cut_before_any_terminal_event_is_still_an_abort() {
        let response =
            b"data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_4\"}}\n\n";
        let request = br#"{"model":"gpt-5.6-sol","input":"hi"}"#;
        let mut c = openai_captured(Wire::OpenaiResponses, request, response);
        c.client_aborted = true;
        let record = build_record(&c);
        assert!(
            record.client_aborted,
            "no terminal event: a real cancellation"
        );
    }

    /// A continuation carrying a re-run is held until the re-run answers, and
    /// reaches the writer with it: the labels go onto the pin in the same
    /// write as the continuation's own refresh, and the classifier's call is
    /// recorded on the row it rode.
    #[tokio::test]
    async fn a_capture_waits_for_its_rerun_and_is_recorded_with_it() {
        use crate::classifier::{PendingRecheck, Rerun};
        let (capture, mut rx) = for_test();
        let labels = tuneloop_core::signal::Labels::from([
            ("task_type".to_string(), "coding:review".to_string()),
            ("complexity".to_string(), "substantial".to_string()),
        ]);
        let rerun = Rerun {
            turn: "req_decided".into(),
            attempt: 1,
            last: false,
            resolved: true,
        };
        let outcome = crate::classifier::Outcome {
            labels: Some(labels.clone()),
            fingerprint: Some("fp".into()),
            model: "bedrock-claude-haiku-4-5".into(),
            status: "ok",
            error: None,
            took: std::time::Duration::from_millis(1_400),
            input_tokens: 9_000,
            output_tokens: 30,
            cost_usd: Some(0.009),
        };
        let mut held = captured(false, b"{}");
        held.in_flight.pending_recheck =
            Some(PendingRecheck::answered(rerun.clone(), Some(outcome)));
        capture.submit(held);

        let got = rx.recv().await.expect("submitted once it answered");
        assert!(got.in_flight.pending_recheck.is_none());
        assert_eq!(got.in_flight.recheck, Some(PinRecheck::Ran(rerun)));
        let record = build_record(&got);
        assert_eq!(record.signals, Some(labels));
        assert_eq!(record.classifier_status.as_deref(), Some("ok"));
        assert_eq!(record.classifier_cost_usd, Some(0.009));
        assert_eq!(
            record.classifier_ms, None,
            "off the request path: no part of dispatch_ms"
        );
    }

    /// The row of a continuation that decided again carries the labels it
    /// decided on, and which re-run resolved them.
    #[test]
    fn a_redecision_row_names_its_labels_and_the_attempt_behind_them() {
        let labels = tuneloop_core::signal::Labels::from([
            ("task_type".to_string(), "coding:review".to_string()),
            ("complexity".to_string(), "substantial".to_string()),
        ]);
        let mut row = captured(false, b"{}");
        row.in_flight.header_labels =
            tuneloop_core::signal::Labels::from([("repo".to_string(), "acme/api".to_string())]);
        row.in_flight.recheck = Some(PinRecheck::Redecided {
            attempt: 2,
            labels: labels.clone(),
        });
        let record = build_record(&row);
        assert_eq!(record.recheck_attempt, Some(2));
        let mut expected = labels;
        expected.insert("repo".to_string(), "acme/api".to_string());
        assert_eq!(record.signals, Some(expected));
        assert_eq!(
            record.classifier_status, None,
            "nothing was asked on this request"
        );

        assert_eq!(build_record(&captured(false, b"{}")).recheck_attempt, None);
    }

    /// Every row names the snapshot it was served under, routed or not.
    #[test]
    fn a_row_names_the_configuration_version_it_was_served_under() {
        let mut row = captured(false, b"{}");
        row.in_flight.config_version = Some(7);
        assert_eq!(build_record(&row).config_version, Some(7));
        assert_eq!(build_record(&captured(false, b"{}")).config_version, None);
    }

    #[tokio::test]
    async fn a_full_queue_drops_and_counts_rather_than_blocking() {
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let capture = Capture {
            tx,
            dropped: Arc::new(AtomicU64::new(0)),
        };
        // Depth 1: the first fills the buffer, the rest must be dropped, and
        // none of these calls may block.
        for _ in 0..5 {
            capture.submit(captured(false, b"{}"));
        }
        assert_eq!(capture.dropped(), 4);
    }
}
