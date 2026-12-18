//! The classifier, on the request path, with a deadline.
//!
//! **Why this exists beside `router classify`.** That command labels traffic
//! after the fact, offline, when someone wants the `task_type` distribution.
//! It cannot route anything: a label that arrives a second after the response
//! is a fact about history. To decide what a turn runs on, the label has to be
//! in hand before the turn is dispatched — so the same `core::classify` library
//! is called here, in-process, on the body already parsed for `turn::read_of`.
//!
//! **It blocks, and that is the expensive choice this design makes on purpose.**
//! Measured off the path at p50 908ms / p90 981ms, in front of an Opus turn at
//! 1,563ms p50 TTFT, which is a ~58% increase at the most visible moment in a
//! developer's session. The alternative that costs nothing — deciding a turn
//! late, and applying the label to the *next* ask — gets `plan → implement`
//! exactly wrong, because that rule is about a transition: by the time the label
//! for "plan this" arrives, the developer has already said "now implement it".
//! So it blocks, it is measured in production (`classifier_ms`), and §8 bounds
//! the damage when it is slow.
//!
//! Three constraints carry over from the worker, and all three are load-bearing:
//!
//! - **It must not recurse.** The call goes to the provider directly rather than
//!   through this gateway's own inbound route. [`classify::Endpoint`] is where
//!   that is enforced for both callers.
//! - **A failure is never fatal.** Every path through [`Classifier::classify`]
//!   returns an [`Outcome`], never an error: the caller has a developer waiting
//!   and §8's answer to every one of these is to hold, not to fail.
//! - **The deadline is the promise.** `tokio::time::timeout` wraps the whole
//!   call, so a provider that accepts the connection and never answers costs
//!   the configured wait and nothing more.
//!
//! What is deliberately *not* here is the `classifications` evidence table the
//! worker writes. That table exists because `task_type` has no ground truth and
//! a re-run after an extractor change is only interpretable if the previous
//! prompt survives it — but the prompt is a pure function of the request body
//! and headers ([`classify::extract`]), and this gateway captures both. So the
//! prompt is reconstructible and only the response JSON is lost, which is a
//! debugging aid rather than evidence. Writing ~12KB of prompt into every routed
//! turn's spool record to keep it would be the wrong trade; §11 records it as a
//! gap rather than pretending it is not one.

use std::time::{Duration, Instant};

use serde_json::Value;
use tuneloop_core::classify::{self, ClassifierKind, ClassifyError, Endpoint, Question};
use tuneloop_core::config::Wire;
use tuneloop_core::pricing::{cost_of, Tokens};
use tuneloop_core::registry::Resolved;
use tuneloop_core::signal::Labels;

use crate::client::TransportClient;
use crate::orgs::OrgRuntime;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use std::sync::Arc;
use tuneloop_core::recheck::Recheck;

/// How long a re-run may take (docs/internal/classifier-not-enough-data.md §3).
///
/// Not the request path's `timeout_ms`, which is a promise to a developer
/// waiting for a first token. A re-run waits on nobody: the continuation it
/// rides is forwarded first, on the pin as it stands. What does wait is that
/// continuation's capture -- held until this answers, so the labels reach the
/// pin in the same write as its refresh -- so it is bounded, and generously:
/// the prompt now carries the open turn's tool output, up to about 12k tokens.
pub const RECHECK_DEADLINE: Duration = Duration::from_secs(5);

/// A re-run this continuation is due, found by the routing decision and
/// started once the request has its organization in hand.
#[derive(Debug, Clone)]
pub struct RecheckDue {
    /// The decision the labels are for: [`tuneloop_core::pin::RecheckState::turn`].
    pub turn: String,
    pub attempt: u32,
    /// The last attempt the turn gets, so the recheck closes however it ends.
    pub last: bool,
    /// The turn as the classifier will read it, its tool results included.
    pub context: classify::TurnContext,
}

/// What a re-run says to the pin: whose decision it is for, which attempt,
/// and whether every rule-read signal now has an answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rerun {
    pub turn: String,
    pub attempt: u32,
    pub last: bool,
    pub resolved: bool,
}

/// A re-run in flight beside the continuation it rides.
///
/// Cloneable because [`crate::capture::InFlight`] is: the classifier call is a
/// spawned task, and this is a shared handle on its answer.
#[derive(Clone)]
pub struct PendingRecheck {
    turn: String,
    attempt: u32,
    last: bool,
    answer: Shared<BoxFuture<'static, Option<(Outcome, bool)>>>,
}

impl std::fmt::Debug for PendingRecheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PendingRecheck")
            .field("turn", &self.turn)
            .field("attempt", &self.attempt)
            .field("last", &self.last)
            .finish_non_exhaustive()
    }
}

impl PendingRecheck {
    /// Start the call now, so it runs while the continuation is upstream.
    ///
    /// Whether it resolved is decided here, where the organization's rules are
    /// in hand: every signal a rule reads has an answer other than
    /// `not-enough-data`. The rules are those the continuation was routed by:
    /// the published routing's, or `draft`'s (`OrgRuntime::routing_of`).
    pub fn start(org: Arc<OrgRuntime>, draft: Option<String>, due: RecheckDue) -> Self {
        let RecheckDue {
            turn,
            attempt,
            last,
            context,
        } = due;
        let task = tokio::spawn(async move {
            let classifier = org.classifier.as_ref()?;
            let outcome = classifier.reclassify(&context).await;
            let resolved = match (&outcome.labels, org.routing_of(draft.as_deref())) {
                (Some(labels), Some(routing)) => !routing.lacks_data(labels),
                _ => false,
            };
            Some((outcome, resolved))
        });
        // A task that panicked answered nothing: the attempt is spent and the
        // labels stay as they were.
        let answer = async move { task.await.ok().flatten() }.boxed().shared();
        Self {
            turn,
            attempt,
            last,
            answer,
        }
    }

    /// One that has already answered, for a test that is about what happens
    /// next.
    #[cfg(test)]
    pub fn answered(rerun: Rerun, outcome: Option<Outcome>) -> Self {
        let resolved = rerun.resolved;
        Self {
            turn: rerun.turn,
            attempt: rerun.attempt,
            last: rerun.last,
            answer: futures_util::future::ready(outcome.map(|o| (o, resolved)))
                .boxed()
                .shared(),
        }
    }

    /// Wait for the answer: what the pin is told, and the classifier's
    /// outcome for the row, when there was one.
    pub async fn finish(self) -> (Rerun, Option<Outcome>) {
        let answer = self.answer.await;
        let resolved = answer.as_ref().is_some_and(|(_, resolved)| *resolved);
        (
            Rerun {
                turn: self.turn,
                attempt: self.attempt,
                last: self.last,
                resolved,
            },
            answer.map(|(outcome, _)| outcome),
        )
    }
}

/// What one classification produced, however it went.
///
/// Every field lands on the capture record, and the ones that are `None` on a
/// failure are `None` because there is genuinely nothing to say — not because
/// the failure path was written in a hurry. `status` always says which case
/// this was, which is what keeps a timeout, an upstream error and a body we
/// could not read from collapsing into one "the classifier did not work".
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    /// A value per `llm` signal, or `None`. One call produces every field or
    /// none — the schema makes all of them required, and a response missing
    /// one is a `parse` failure rather than a partial label.
    pub labels: Option<Labels>,
    /// Which question produced the labels (signals.md §4). Set whenever a
    /// question was asked, so a failure is attributable too.
    pub fingerprint: Option<String>,
    /// Which gateway model id answered — or was asked and did not. Carried on
    /// the outcome rather than read off the gateway's config when the record is
    /// built, so that a row always names the model that actually produced its
    /// label, even across a config reload.
    pub model: String,
    /// The `classifier_status` column, sharing its vocabulary with the worker's
    /// so that one query covers both producers — plus `timeout`, which only a
    /// deadline can produce and so only this caller ever writes.
    pub status: &'static str,
    pub error: Option<String>,
    /// How long the call blocked for. Present even on a timeout, where it is
    /// the deadline: "we waited this long and gave up" is the number that says
    /// whether the deadline is set anywhere near right.
    pub took: Duration,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
}

impl Outcome {
    fn failed(model: &str, status: &'static str, error: String, took: Duration) -> Self {
        Self {
            labels: None,
            fingerprint: None,
            model: model.to_string(),
            status,
            error: Some(error),
            took,
            input_tokens: 0,
            output_tokens: 0,
            cost_usd: None,
        }
    }

    /// Whether this ran out of time, as opposed to answering badly. §8 gives
    /// the two different `route_reason` values because they call for different
    /// fixes — a deadline to move, versus a prompt or a provider to look at.
    pub fn timed_out(&self) -> bool {
        self.status == TIMEOUT
    }
}

/// `classifier_status` values this caller can write. `ok`, `upstream` and
/// `parse` are the worker's own spellings, reused rather than renamed so that
/// the distribution is one query over both.
const OK: &str = "ok";
const TIMEOUT: &str = "timeout";
const UPSTREAM: &str = "upstream";
const PARSE: &str = "parse";
const NOT_EXTRACTABLE: &str = "not_extractable";

/// The classifier, resolved once at startup.
///
/// Holds a `Resolved` rather than a provider id so that nothing on the request
/// path has to consult the registry: the credential, the URL and the price list
/// are all decided before the process listens, which is also what turns a
/// mis-configured classifier into a startup failure instead of a developer's
/// first turn timing out.
pub struct Classifier {
    client: TransportClient,
    endpoint: Endpoint,
    /// Whether the model is a custom provider's, whose address is its
    /// author's: its calls go on the pool held to `CustomReach`, as its
    /// generation requests do.
    custom: bool,
    /// The gateway model id, recorded as-is so a re-pointed config shows up as
    /// a change in `classifier_model` rather than being folded into the
    /// upstream name.
    model_id: String,
    /// The price list and key, as [`Endpoint::price_key`] answers them.
    price_key: (String, String),
    /// Snapshot rates on the model itself, when present.
    rates: Option<tuneloop_core::pricing::ModelPrice>,
    deadline: Duration,
    /// What this organization asks: its `llm` signals and its templates.
    question: Question,
    /// `classifier.recheck`: when a turn short of data is asked again.
    recheck: Recheck,
}

impl Classifier {
    /// Build one, or say why this config cannot have one.
    ///
    /// Called from `main` only when the gateway both routes and has a
    /// `classifier:` section, which is what keeps this from becoming a new
    /// startup failure for a deployment that configured a classifier for the
    /// *worker* and does no routing at all.
    pub fn new(
        client: TransportClient,
        kind: ClassifierKind,
        model_id: &str,
        resolved: &Resolved,
        deadline: Duration,
        question: Question,
    ) -> Result<Self, classify::EndpointError> {
        let endpoint = Endpoint::resolve(kind, model_id, resolved)?;
        Ok(Self {
            question,
            recheck: Recheck::default(),
            client,
            custom: resolved.is_custom(),
            price_key: endpoint.price_key(resolved),
            rates: endpoint.rates(resolved),
            endpoint,
            model_id: model_id.to_string(),
            deadline,
        })
    }

    pub fn model_id(&self) -> &str {
        &self.model_id
    }

    /// Label one turn, or say why not. Never fails.
    ///
    /// Takes the **already parsed** body. `route_auto` parses it to tell a seam
    /// from a continuation, and §4's whole argument is about the cost of that
    /// parse on 100% of routed traffic — paying for it twice on the turns that
    /// also classify would be the same mistake told twice.
    pub async fn classify<'a>(
        &self,
        wire: Wire,
        header: impl Fn(&str) -> Option<&'a str>,
        body: &Value,
    ) -> Outcome {
        let started = Instant::now();

        let Some(context) = classify::extract(wire, header, body) else {
            // Turn detection called this a turn start and the extractor found
            // no ask in it. That is two readers of one body disagreeing, which
            // is worth its own status: it is not an upstream problem and no
            // retry will help, but it is also not a turn with nothing in it —
            // `turn::read_of` already said otherwise.
            return Outcome::failed(
                &self.model_id,
                NOT_EXTRACTABLE,
                "no ask survived extraction, though turn detection read this as a turn start"
                    .to_string(),
                started.elapsed(),
            );
        };

        self.ask(&context, self.deadline, started).await
    }

    /// Label a turn already read, under the re-run's deadline rather than the
    /// request path's. See [`RECHECK_DEADLINE`].
    pub async fn reclassify(&self, context: &classify::TurnContext) -> Outcome {
        self.ask(context, RECHECK_DEADLINE, Instant::now()).await
    }

    /// When a turn short of data is classified again.
    pub fn recheck(&self) -> &Recheck {
        &self.recheck
    }

    /// The organization's `classifier.recheck`, which `new` does not take so
    /// that nothing that builds a classifier for one call has to say.
    pub fn with_recheck(mut self, recheck: Recheck) -> Self {
        self.recheck = recheck;
        self
    }

    async fn ask(
        &self,
        context: &classify::TurnContext,
        deadline: Duration,
        started: Instant,
    ) -> Outcome {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let call = self.endpoint.call(&self.question, context, now);

        let response = match tokio::time::timeout(deadline, self.invoke(call)).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                return Outcome::failed(
                    &self.model_id,
                    UPSTREAM,
                    error.to_string(),
                    started.elapsed(),
                )
            }
            // The deadline, reported as the elapsed time rather than as the
            // configured one. They are the same number to within scheduler
            // jitter, and measuring it keeps this honest if they ever stop
            // being: a `classifier_ms` well past the deadline would mean the
            // timeout is not doing what this module claims.
            Err(_) => {
                return Outcome::failed(
                    &self.model_id,
                    TIMEOUT,
                    format!("no answer within {}ms", deadline.as_millis()),
                    started.elapsed(),
                )
            }
        };

        let took = started.elapsed();
        let answer = match self.endpoint.answer(&self.question, &response) {
            Ok(answer) => answer,
            // `NoToolCall` and the off-enum refusal. Both are refusals rather
            // than coercions — a label outside the enum recorded as `other`
            // would be indistinguishable from a legitimate `other`, which is
            // the one thing that would make this column untrustworthy without
            // looking broken. It is also why one bad field discards all of
            // them: a turn labelled on part of the answer would route on a
            // combination the model never gave.
            Err(error @ (ClassifyError::NoToolCall | ClassifyError::OffEnum { .. })) => {
                let mut failed = Outcome::failed(&self.model_id, PARSE, error.to_string(), took);
                failed.fingerprint = Some(self.question.fingerprint().to_string());
                return failed;
            }
        };

        let usage = answer.usage;
        // Priced through the same table as served traffic. The classifier's own
        // spend is the easiest cost in this system to forget, and it is charged
        // per routed turn rather than per session.
        let tokens = Tokens {
            input: usage.input_tokens,
            output: usage.output_tokens,
            ..Default::default()
        };
        let cost = match &self.rates {
            Some(rates) => tuneloop_core::pricing::cost_at_rates(rates, tokens, true),
            None => cost_of(
                &self.price_key.0,
                &self.price_key.1,
                tokens,
                // The provider reported usage, this is our own credential, and the
                // charge is metered rather than a subscription.
                true,
                false,
                false,
            ),
        };

        Outcome {
            labels: Some(answer.labels),
            fingerprint: Some(self.question.fingerprint().to_string()),
            model: self.model_id.clone(),
            status: OK,
            error: None,
            took,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cost_usd: cost.usd,
        }
    }

    /// One non-streaming call, as [`Endpoint::call`] spelled it.
    async fn invoke(&self, call: classify::Call) -> anyhow::Result<Value> {
        let uri: http::Uri = call.url.parse()?;
        if self.custom {
            if let Some(problem) = self.client.refuses_custom(&uri) {
                anyhow::bail!("the classifier is a custom provider at {problem}");
            }
        }
        let mut request = http::Request::builder().method(http::Method::POST).uri(uri);
        for (name, value) in &call.headers {
            let mut value = http::HeaderValue::from_str(value).map_err(|_| {
                anyhow::anyhow!("the classifier's `{name}` is not a valid header value")
            })?;
            if matches!(name.as_str(), "authorization" | "x-api-key")
                || call.secret_header.as_deref() == Some(name.as_str())
            {
                value.set_sensitive(true);
            }
            request = request.header(name.as_str(), value);
        }
        let request = request.body(http_body_util::Full::new(bytes::Bytes::from(call.body)))?;

        let response = if self.custom {
            self.client.request_custom(request).await?
        } else {
            self.client.request(request).await?
        };
        let status = response.status();
        let body = {
            use http_body_util::BodyExt;
            response.into_body().collect().await?.to_bytes()
        };

        if !status.is_success() {
            // The upstream's own words. What Bedrock returns names the field it
            // objected to, and that is the whole diagnostic.
            anyhow::bail!("{status}: {}", String::from_utf8_lossy(&body).trim());
        }
        Ok(serde_json::from_slice(&body)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tuneloop_core::config::{Billing, Credential, Transport};

    fn bedrock() -> Resolved {
        Resolved {
            gateway_model: "test-model".to_string(),
            price: None,
            capabilities: tuneloop_core::capability::Capabilities::default(),
            provider_id: "bedrock".to_string(),
            wire: Wire::AnthropicMessages,
            transport: Transport::Bedrock,
            base_url: "https://bedrock-runtime.us-east-1.amazonaws.com".to_string(),
            credential: Credential::BedrockBearer("bedrock-key".to_string()),
            price_list: "anthropic".to_string(),
            billing: Billing::Metered,
            credential_absent: false,
            allow_client_credential: false,
            provider_type: None,
            strip_path_prefix: None,
            refused_betas: Vec::new(),
            bearer_auth: false,
            upstream_model: "us.anthropic.claude-haiku-4-5-20251001-v1:0".to_string(),
            translate: None,
            custom: Default::default(),
        }
    }

    fn classifier(resolved: &Resolved) -> Classifier {
        Classifier::new(
            crate::client::build(),
            ClassifierKind::Llm,
            "bedrock-claude-haiku-4-5",
            resolved,
            Duration::from_millis(1_200),
            Question::seed(),
        )
        .expect("a bedrock provider with a bearer token")
    }

    /// The trap this pins, and it is the same one `cli/classify.rs` documents:
    /// a Bedrock provider's `price_list` resolves to the *wire's* list
    /// (`anthropic`), but an inference-profile id only unwraps to its vendor
    /// under the literal `bedrock` key. Look it up under the wrong one and
    /// there is no error — just no price, and a classifier whose cost silently
    /// reads zero on every routed turn.
    #[test]
    fn a_bedrock_classifier_prices_under_the_bedrock_key() {
        assert_eq!(classifier(&bedrock()).price_key.0, "bedrock");
    }

    /// Bedrock takes the model from the URL, so the endpoint has to carry it.
    /// A classifier pointed at the wrong path answers 404 on every turn, which
    /// would read as "the classifier is down" rather than as a config error.
    #[test]
    fn the_endpoint_names_the_upstream_model_and_the_non_streaming_call() {
        let endpoint =
            Endpoint::resolve(ClassifierKind::Llm, "bedrock-claude-haiku-4-5", &bedrock()).unwrap();
        assert!(
            endpoint.url.starts_with("https://bedrock-runtime."),
            "{endpoint:?}"
        );
        assert!(
            endpoint.url.contains("us.anthropic.claude-haiku-4-5"),
            "{endpoint:?}"
        );
        assert!(
            endpoint.url.ends_with("/invoke"),
            "a streaming path would hand back frames nothing here decodes: {endpoint:?}"
        );
    }

    /// Any provider can classify now, each over its own wire: an Anthropic
    /// host with its own header, GPT on Bedrock over Responses, and a
    /// subscription that forwards each caller's credential is the one refused
    /// -- the classifier has no caller to borrow one from.
    #[test]
    fn a_classifier_is_reached_over_whatever_its_model_speaks() {
        let mut anthropic = bedrock();
        anthropic.transport = Transport::Http;
        anthropic.base_url = "https://api.anthropic.com".to_string();
        anthropic.credential = Credential::ApiKey("sk-test".to_string());
        let endpoint = Endpoint::resolve(
            ClassifierKind::Llm,
            "anthropic/claude-haiku-4-5",
            &anthropic,
        )
        .unwrap();
        assert_eq!(endpoint.url, "https://api.anthropic.com/v1/messages");
        assert_eq!(endpoint.protocol, classify::Protocol::Messages);

        let mut gpt = bedrock();
        gpt.wire = Wire::OpenaiResponses;
        gpt.base_url = "https://bedrock-runtime.us-east-1.amazonaws.com/openai".to_string();
        let endpoint = Endpoint::resolve(ClassifierKind::Llm, "bedrock/gpt-5.5", &gpt).unwrap();
        assert_eq!(
            endpoint.url,
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses"
        );

        let mut forwarded = anthropic.clone();
        forwarded.credential = Credential::None;
        assert!(matches!(
            Endpoint::resolve(
                ClassifierKind::Llm,
                "anthropic/claude-haiku-4-5",
                &forwarded
            ),
            Err(classify::EndpointError::NoCredential { .. })
        ));
    }

    /// Meta's Messages endpoint takes a bearer token and nothing else; the
    /// call is still a Messages call, so it still names Anthropic's version.
    #[test]
    fn a_bearer_hosts_messages_classifier_sends_a_bearer_and_the_version() {
        let mut meta = bedrock();
        meta.transport = Transport::Http;
        meta.base_url = "https://api.meta.ai".to_string();
        meta.credential = Credential::ApiKey("meta-key".to_string());
        meta.bearer_auth = true;
        let endpoint =
            Endpoint::resolve(ClassifierKind::Llm, "meta/muse-spark-1.3", &meta).unwrap();
        let context = classify::TurnContext {
            repo: None,
            turns: vec![classify::Turn {
                user_text: "plan the cache".to_string(),
                ..classify::Turn::default()
            }],
        };
        let call = endpoint.call(&Question::seed(), &context, 0);
        let header = |name: &str| {
            call.headers
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(header("authorization"), Some("Bearer meta-key"));
        assert_eq!(header("x-api-key"), None);
        assert_eq!(header("anthropic-version"), Some("2023-06-01"));
    }

    /// Responses and chat completions are asked for a strict `json_schema`, so
    /// a model that declares no native structured output is refused where the
    /// classifier is built -- at publish -- not on every call.
    #[test]
    fn a_model_without_structured_output_cannot_classify_over_openais_wires() {
        // Any chat-completions model that declares none; the name is not the
        // point.
        let mut chat = bedrock();
        chat.wire = Wire::OpenaiChatCompletions;
        chat.base_url = "https://bedrock-runtime.us-east-1.amazonaws.com/openai".to_string();
        chat.capabilities.supports_native_structured_output = Some(false);
        assert!(matches!(
            Endpoint::resolve(ClassifierKind::Llm, "bedrock/chat-model", &chat),
            Err(classify::EndpointError::Unsupported { .. })
        ));

        // On Anthropic's wire the answer is a forced tool call, which needs no
        // native structured output.
        let mut haiku = bedrock();
        haiku.capabilities.supports_native_structured_output = Some(false);
        assert!(Endpoint::resolve(ClassifierKind::Llm, "bedrock-claude-haiku-4-5", &haiku).is_ok());
    }

    /// AWS access keys sign the call for Bedrock, rather than being refused as
    /// they were when only a Bedrock API key worked.
    #[test]
    fn an_access_key_signs_the_classifier_call() {
        let mut aws = bedrock();
        aws.credential = Credential::Aws {
            access_key: "AKIA".to_string(),
            secret_key: "secret".to_string(),
            session_token: None,
            region: "us-east-1".to_string(),
        };
        let endpoint =
            Endpoint::resolve(ClassifierKind::Llm, "bedrock-claude-haiku-4-5", &aws).unwrap();
        let call = endpoint.call(
            &Question::seed(),
            &classify::extract(
                Wire::AnthropicMessages,
                |_| None,
                &serde_json::json!({"messages": [{"role": "user", "content": "plan it"}]}),
            )
            .unwrap(),
            1_791_500_000,
        );
        let authorization = call
            .headers
            .iter()
            .find(|(name, _)| name == "authorization")
            .map(|(_, value)| value.as_str())
            .unwrap();
        assert!(
            authorization.starts_with("AWS4-HMAC-SHA256"),
            "{authorization}"
        );
        assert!(
            authorization.contains("/bedrock/aws4_request"),
            "{authorization}"
        );
        assert!(call.headers.iter().any(|(name, _)| name == "x-amz-date"));
    }

    /// A body turn detection called a turn start and the extractor found no ask
    /// in. It must not reach the upstream at all, and it must not be reported
    /// as an upstream failure: no retry helps, and counting it as one would
    /// make a prompt-shape problem look like a provider problem.
    #[tokio::test]
    async fn a_body_with_no_ask_never_reaches_the_upstream() {
        // `base_url` is unroutable on purpose: if this made a call, the test
        // would either hang to the deadline or report `upstream`.
        let mut nowhere = bedrock();
        nowhere.base_url = "http://127.0.0.1:1".to_string();
        let outcome = classifier(&nowhere)
            .classify(
                Wire::AnthropicMessages,
                |_| None,
                &serde_json::json!({ "messages": [] }),
            )
            .await;
        assert_eq!(outcome.status, NOT_EXTRACTABLE);
        assert_eq!(outcome.labels, None);
        assert!(!outcome.timed_out());
        assert!(
            outcome.took < Duration::from_millis(500),
            "it returned without waiting on anything: {:?}",
            outcome.took
        );
    }

    /// The deadline, exercised rather than asserted from the constant. A
    /// fall-through bug does not crash and does not look wrong — it just
    /// reports a flattering number — so the only thing between us and that is a
    /// test that makes the upstream refuse to answer.
    #[tokio::test]
    async fn an_upstream_that_never_answers_costs_the_deadline_and_no_more() {
        // A listener that accepts and then says nothing, which is the shape a
        // timeout has to survive: a refused connection fails fast and would
        // exercise the `upstream` arm instead.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });

        let mut silent = bedrock();
        silent.base_url = format!("http://127.0.0.1:{port}");
        let deadline = Duration::from_millis(300);
        let classifier = Classifier::new(
            crate::client::build(),
            ClassifierKind::Llm,
            "bedrock-claude-haiku-4-5",
            &silent,
            deadline,
            Question::seed(),
        )
        .unwrap();

        let outcome = classifier
            .classify(
                Wire::AnthropicMessages,
                |_| None,
                &serde_json::json!({
                    "messages": [{ "role": "user", "content": "plan the migration" }]
                }),
            )
            .await;

        assert_eq!(outcome.status, TIMEOUT);
        assert!(outcome.timed_out());
        assert_eq!(outcome.labels, None);
        assert!(outcome.error.unwrap().contains("300ms"));
        assert!(
            outcome.took >= deadline && outcome.took < deadline * 4,
            "it waited the deadline and then stopped: {:?}",
            outcome.took
        );
    }

    /// An upstream that refuses is an `upstream` failure, not a timeout. The
    /// two take the same routing branch and must not be counted together: one
    /// says move the deadline, the other says look at the provider.
    #[tokio::test]
    async fn an_upstream_that_refuses_is_not_recorded_as_a_timeout() {
        let mut refused = bedrock();
        // Port 1 on loopback: nothing listens, so the connect fails outright.
        refused.base_url = "http://127.0.0.1:1".to_string();
        let outcome = classifier(&refused)
            .classify(
                Wire::AnthropicMessages,
                |_| None,
                &serde_json::json!({
                    "messages": [{ "role": "user", "content": "plan the migration" }]
                }),
            )
            .await;
        assert_eq!(outcome.status, UPSTREAM);
        assert!(!outcome.timed_out());
        assert!(outcome.cost_usd.is_none());
    }

    /// A custom provider named as the classifier is held to the address rule
    /// its generation requests are: on a hosted gateway a private address is
    /// refused before anything is sent (review on PR #238).
    #[tokio::test]
    async fn a_custom_classifier_on_a_private_address_is_refused_before_sending() {
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let stub = axum::Router::new().fallback(move || {
            let counted = counted.clone();
            async move {
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                axum::Json(serde_json::json!({}))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, stub).await });

        let mut custom = bedrock();
        custom.provider_id = "gw".to_string();
        custom.provider_type = Some(tuneloop_core::catalog::ProviderType::Custom);
        custom.transport = Transport::Http;
        custom.wire = Wire::OpenaiResponses;
        custom.base_url = format!("http://127.0.0.1:{port}");
        custom.credential = Credential::ApiKey("sk-gw".to_string());
        custom.bearer_auth = true;
        custom.upstream_model = "gpt-6-luna".to_string();
        let ask = |reach| {
            Classifier::new(
                crate::client::build_with(reach),
                ClassifierKind::Llm,
                "gw/gpt-6-luna",
                &custom,
                Duration::from_secs(5),
                Question::seed(),
            )
            .unwrap()
        };
        let turn = serde_json::json!({
            "messages": [{ "role": "user", "content": "plan the migration" }]
        });

        let held = ask(crate::client::CustomReach::Public)
            .classify(Wire::AnthropicMessages, |_| None, &turn)
            .await;
        assert_eq!(held.status, UPSTREAM);
        assert!(
            held.error
                .as_deref()
                .unwrap()
                .contains(crate::client::CustomReach::VARIABLE),
            "{:?}",
            held.error
        );
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "nothing was sent"
        );

        ask(crate::client::CustomReach::Any)
            .classify(Wire::AnthropicMessages, |_| None, &turn)
            .await;
        assert!(
            hits.load(std::sync::atomic::Ordering::SeqCst) > 0,
            "lifted, it is asked"
        );
        server.abort();
    }
}
