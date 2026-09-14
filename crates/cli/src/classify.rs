//! The classifier worker: label the turns that carry a decision.
//!
//! **Why this is a worker and not part of the gateway.** The capture task is a
//! single sequential consumer of a bounded channel (`gateway/src/capture.rs`),
//! so an `await` on a ~1s model call inside it drains that channel slower than
//! traffic fills it, and a full channel drops traces — the one failure the
//! whole pipeline exists to prevent. The spool→Postgres writer is no better: it
//! has one consumer and one checkpoint, so a slow call there blocks every row
//! behind it and a persistent failure stalls the drain rather than setting one
//! row aside.
//!
//! What the classifier wants is what neither of those is: an independent
//! consumer with its own concurrency and per-row retry. Postgres already is
//! that queue. `for update skip locked` is the ordinary idiom, a restart
//! resumes wherever it stopped, a failure marks one row, and a second replica
//! can join without coordination.
//!
//! It costs a re-read of the request body from the blob store, which the
//! capture task had in memory and threw away. At the measured rate — about
//! 11% of requests carry a decision, some tens a day — that is not a cost
//! worth designing around.
//!
//! **This is shadow mode.** Nothing here changes what was served. The columns
//! record what a router would have been told, so that the distribution exists
//! before a rule is written against it, and so the savings figure the product
//! publishes is computed from real counterfactuals.

use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tuneloop_core::blob::{BlobRef, BlobStore};
use tuneloop_core::classify::{self, TaskType};
use tuneloop_core::config::{Credential, Transport, Wire};
use tuneloop_core::pricing::{cost_of, Tokens};
use tuneloop_core::registry::Resolved;
use tuneloop_core::store::Store;

/// Rows claimed per pass. Small: the queue is polled on a timer, and a smaller
/// batch means a crash re-runs less work.
const BATCH: i64 = 20;

/// A row waiting to be labelled.
struct Claimed {
    id: String,
    blob: Option<String>,
    /// The route that served it, which is what says the body's shape.
    path: String,
    /// The headers the client sent, as captured. The classifier reads the repo
    /// out of these rather than out of the body — see `classify::extract`.
    headers: serde_json::Value,
}

/// The exact call, kept so a label that looks wrong can be traced to what was
/// asked rather than argued about from the request body it came from.
///
/// `None` when the run never got as far as building a prompt.
#[derive(Default)]
struct Evidence {
    prompt_system: Option<String>,
    prompt_user: Option<String>,
    response: Option<serde_json::Value>,
}

/// What happened to one row. Every variant ends up in `classifier_status`, so
/// a missing label always says why it is missing.
enum Outcome {
    Ok {
        task_type: TaskType,
        input_tokens: u64,
        output_tokens: u64,
        cost_usd: Option<f64>,
        took: Duration,
    },
    /// The row has no stored request body, so there is nothing to read.
    NoBody,
    /// A body that is not a conversation a classifier can read: no messages, or
    /// nothing left of the ask once reminders are stripped.
    NotExtractable,
    /// The model refused, errored, or could not be reached.
    Upstream(String),
    /// The model answered in a shape we could not read.
    Parse(String),
}

impl Outcome {
    fn status(&self) -> &'static str {
        match self {
            Outcome::Ok { .. } => "ok",
            Outcome::NoBody => "no_body",
            Outcome::NotExtractable => "not_extractable",
            Outcome::Upstream(_) => "upstream",
            Outcome::Parse(_) => "parse",
        }
    }

    fn error(&self) -> Option<&str> {
        match self {
            Outcome::Upstream(message) | Outcome::Parse(message) => Some(message),
            _ => None,
        }
    }
}

#[derive(Debug, Default)]
pub struct Pass {
    pub claimed: usize,
    pub labelled: usize,
    pub failed: usize,
    pub cost_usd: f64,
}

pub struct Worker<B: BlobStore> {
    store: Store,
    blobs: B,
    client: crate::http::Client,
    resolved: Resolved,
    /// The gateway model id, recorded as-is so a re-pointed config shows up as
    /// a change in the column rather than being folded into the upstream name.
    model_id: String,
}

impl<B: BlobStore> Worker<B> {
    pub fn new(
        store: Store,
        blobs: B,
        client: crate::http::Client,
        resolved: Resolved,
        model_id: String,
    ) -> Result<Self> {
        // Bedrock only, for now. The classifier body is an Anthropic Messages
        // body either way, but the URL and the auth differ per transport, and
        // guessing at an untested one would fail on the first call rather than
        // at startup.
        anyhow::ensure!(
            resolved.transport == Transport::Bedrock,
            "the classifier model `{model_id}` resolves to a `{:?}` transport; only bedrock is implemented",
            resolved.transport
        );
        Ok(Self {
            store,
            blobs,
            client,
            resolved,
            model_id,
        })
    }

    /// Which price list to look this model up in.
    ///
    /// A Bedrock provider prices under the literal `bedrock` key rather than
    /// under its `price_list`, because `price_for` uses that key to recognise
    /// an inference-profile id and unwrap it to the vendor and model it is
    /// really charging for. Handing it the wire's list instead looks up
    /// `us.anthropic.claude-haiku-4-5-20251001-v1:0` in the `anthropic` table,
    /// which holds `claude-haiku-4-5` — no exact hit, no date-stripped hit and
    /// no prefix hit, so it silently returns no price at all. This is the same
    /// rule `InFlight::price_key` applies on the request path.
    fn price_key(&self) -> &str {
        match self.resolved.transport {
            Transport::Bedrock => "bedrock",
            _ => &self.resolved.price_list,
        }
    }

    /// Hand back rows a previous run claimed and did not finish.
    ///
    /// Correct for one worker, which is what runs today. With two, this would
    /// steal rows the other is mid-flight on — at which point the fix is a
    /// claim timestamp rather than a startup sweep, and the conditional update
    /// in `record` already makes the duplicate harmless.
    pub async fn requeue_running(&self) -> Result<u64> {
        let updated = self
            .store
            .client()
            .execute(
                "update requests set classifier_status = null where classifier_status = 'running'",
                &[],
            )
            .await
            .context("requeueing rows left running by a previous worker")?;
        Ok(updated)
    }

    /// Claim a batch in one short transaction.
    ///
    /// The lock is held only for this statement — the model call happens after
    /// it commits — because a transaction held open across a second of network
    /// I/O is what turns a queue into an incident.
    async fn claim(&self) -> Result<Vec<Claimed>> {
        let rows = self
            .store
            .client()
            .query(
                "update requests set classifier_status = 'running'
                 where id in (
                     select id from requests
                     where classifier_status is null
                       and turn_kind in ('user', 'subagent')
                     order by received_at
                     limit $1
                     for update skip locked
                 )
                 returning id, request_blob, path, record -> 'request_headers'",
                &[&BATCH],
            )
            .await
            .context("claiming a batch of rows to classify")?;

        Ok(rows
            .into_iter()
            .map(|row| Claimed {
                id: row.get(0),
                blob: row.get(1),
                path: row.get(2),
                headers: row
                    .get::<_, Option<serde_json::Value>>(3)
                    .unwrap_or(serde_json::Value::Null),
            })
            .collect())
    }

    async fn classify(&self, claimed: &Claimed, evidence: &mut Evidence) -> Outcome {
        let Some(reference) = claimed.blob.as_ref() else {
            return Outcome::NoBody;
        };
        let bytes = match self
            .blobs
            .get(&BlobRef::from_digest(reference.clone()))
            .await
        {
            Ok(bytes) => bytes,
            // The row names a blob the store does not have. That is a capture
            // problem, not a classifier one, so it is reported as its own
            // status rather than retried forever.
            Err(error) => return Outcome::Upstream(format!("reading the request body: {error}")),
        };
        let Ok(body) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return Outcome::NotExtractable;
        };
        // The catch-all forwarded something whose shape we never knew. That is
        // not a turn we can read, and guessing at the shape is how the first
        // port came to treat every OpenAI-wire turn as unreadable.
        let Some(wire) = Wire::of_path(&claimed.path) else {
            return Outcome::NotExtractable;
        };
        let headers = &claimed.headers;
        let Some(context) = classify::extract(
            wire,
            |name| headers.get(name).and_then(serde_json::Value::as_str),
            &body,
        ) else {
            return Outcome::NotExtractable;
        };

        // Recorded before the call, so a request that never comes back still
        // leaves behind what was asked.
        evidence.prompt_system = Some(classify::system_prompt());
        evidence.prompt_user = Some(classify::user_prompt(&context));

        let started = Instant::now();
        let response = match self.invoke(&classify::invoke_body(&context)).await {
            Ok(response) => response,
            Err(error) => return Outcome::Upstream(error.to_string()),
        };
        let took = started.elapsed();
        evidence.response = Some(response.clone());

        let task_type = match classify::task_type_of(&response) {
            Ok(task_type) => task_type,
            Err(error) => return Outcome::Parse(error.to_string()),
        };

        let usage = classify::usage_of(&response);
        // Priced through the same table as served traffic, keyed on the
        // provider's list and the upstream id, so the classifier's own spend is
        // measured the way everything else is.
        let cost = cost_of(
            self.price_key(),
            &self.resolved.upstream_model,
            Tokens {
                input: usage.input_tokens,
                output: usage.output_tokens,
                ..Default::default()
            },
            // The provider reported usage, this is our own credential, and the
            // charge is metered rather than a subscription.
            true,
            false,
            false,
        );

        Outcome::Ok {
            task_type,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cost_usd: cost.usd,
            took,
        }
    }

    /// One non-streaming Bedrock `InvokeModel` call.
    ///
    /// Deliberately not through this gateway's own inbound route. That would be
    /// tempting — the credentials are already configured — but each
    /// classification would then arrive as a captured request that satisfies
    /// the queue's own predicate and schedules another classification. It is
    /// 1:1 rather than exponential, so it would not blow up; it would simply
    /// never stop.
    async fn invoke(&self, body: &serde_json::Value) -> Result<serde_json::Value> {
        let path = tuneloop_core::bedrock::upstream_path(&self.resolved.upstream_model, false);
        let url = format!("{}{path}", self.resolved.base_url);

        let Credential::BedrockBearer(token) = &self.resolved.credential else {
            anyhow::bail!(
                "provider `{}` has no Bedrock API key; SigV4 for the classifier is not implemented",
                self.resolved.provider_id
            );
        };

        let payload = serde_json::to_vec(body)?;
        let response = self.client.post_json(&url, token, payload).await?;
        Ok(response)
    }

    /// Write the outcome back, but only if nothing else got there first.
    ///
    /// The `classifier_status = 'running'` predicate is what makes a duplicate
    /// classification harmless: two workers racing the same row both call the
    /// model, and the second write lands on nothing.
    async fn record(&self, id: &str, outcome: &Outcome, evidence: &Evidence) -> Result<()> {
        let (task_type, input, output, cost, ms) = match outcome {
            Outcome::Ok {
                task_type,
                input_tokens,
                output_tokens,
                cost_usd,
                took,
            } => (
                Some(task_type.as_str()),
                Some(*input_tokens as i64),
                Some(*output_tokens as i64),
                *cost_usd,
                Some(took.as_millis() as i64),
            ),
            _ => (None, None, None, None, None),
        };

        self.store
            .client()
            .execute(
                "update requests set
                     task_type = $2,
                     classifier_status = $3,
                     classifier_error = $4,
                     classifier_model = $5,
                     classifier_input_tokens = $6,
                     classifier_output_tokens = $7,
                     classifier_cost_usd = $8,
                     classifier_ms = $9
                 where id = $1 and classifier_status = 'running'",
                &[
                    &id,
                    &task_type,
                    &outcome.status(),
                    &outcome.error(),
                    &self.model_id.as_str(),
                    &input,
                    &output,
                    &cost,
                    &ms,
                ],
            )
            .await
            .with_context(|| format!("recording the classification of {id}"))?;

        // Append the evidence, unconditionally: the summary above is the latest
        // answer, this is every answer. A re-run after an extractor change is
        // only interpretable if the previous prompt and response survive it.
        self.store
            .client()
            .execute(
                "insert into classifications (
                     request_id, model, task_type, status, error,
                     prompt_system, prompt_user, response,
                     input_tokens, output_tokens, cost_usd, took_ms
                 ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
                &[
                    &id,
                    &self.model_id.as_str(),
                    &task_type,
                    &outcome.status(),
                    &outcome.error(),
                    &evidence.prompt_system,
                    &evidence.prompt_user,
                    &evidence.response,
                    &input,
                    &output,
                    &cost,
                    &ms,
                ],
            )
            .await
            .with_context(|| format!("recording the evidence for {id}"))?;
        Ok(())
    }

    /// Claim a batch, classify it, record it. Returns what it did.
    pub async fn run_once(&self) -> Result<Pass> {
        let claimed = self.claim().await?;
        let mut pass = Pass {
            claimed: claimed.len(),
            ..Default::default()
        };

        // Sequential on purpose. At the measured rate the queue is tens of rows
        // a day, so concurrency would buy nothing and a burst of parallel calls
        // into one Bedrock account is the kind of thing that earns a throttle.
        for row in &claimed {
            let mut evidence = Evidence::default();
            let outcome = self.classify(row, &mut evidence).await;
            match &outcome {
                Outcome::Ok { cost_usd, .. } => {
                    pass.labelled += 1;
                    pass.cost_usd += cost_usd.unwrap_or(0.0);
                }
                other => {
                    pass.failed += 1;
                    eprintln!(
                        "  {} {}: {}",
                        row.id,
                        other.status(),
                        other.error().unwrap_or("-")
                    );
                }
            }
            self.record(&row.id, &outcome, &evidence).await?;
        }

        Ok(pass)
    }
}
