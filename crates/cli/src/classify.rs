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
//!
//! **One worker per organization.** The model that answers a classification is
//! the one that organization published, reached on the credential it sealed, and
//! priced against its own provider's list. So the organization is not a filter
//! applied to a queue this worker drains — it is what the worker *is*, fixed
//! when the worker is built from one snapshot, and the claim asks for it first.
//! A single worker sweeping the table would spend one tenant's Bedrock account
//! labelling another tenant's prompts and write the answer into a column the
//! second tenant reads as their own.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tuneloop_core::blob::{BlobRef, BlobStore};
use tuneloop_core::classify::{self, Question};
use tuneloop_core::config::Wire;
use tuneloop_core::pricing::{cost_of, Tokens};
use tuneloop_core::registry::Resolved;
use tuneloop_core::signal::Labels;
use tuneloop_core::store::{ClaimedTurn, Store};

/// Rows claimed per pass. Small: the queue is polled on a timer, and a smaller
/// batch means a crash re-runs less work.
const BATCH: i64 = 20;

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
        labels: Labels,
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
    /// Whose traffic this worker labels, and whose alone.
    ///
    /// Held rather than passed, because it is not a parameter of the work — it
    /// is what selects the model, the credential and the price list this worker
    /// was built with, and a claim under a different one would label rows with
    /// a model their organization never published.
    org_id: String,
    /// Shared: one connection and one blob store serve every organization's
    /// worker, and the workers run one after another rather than at once.
    store: Arc<Store>,
    blobs: Arc<B>,
    client: Arc<crate::http::Client>,
    resolved: Resolved,
    /// Where the call goes and what authenticates it, decided once at startup.
    /// Shared with the request-path classifier so that "Bedrock only, bearer
    /// only" is stated in one place rather than checked in two — the gateway
    /// grew a second caller at R4, and two copies of that rule is how one of
    /// them ends up supporting a transport the other does not.
    endpoint: classify::Endpoint,
    /// The gateway model id, recorded as-is so a re-pointed config shows up as
    /// a change in the column rather than being folded into the upstream name.
    model_id: String,
    /// What this organization asks: its `llm` signals and its templates.
    question: Question,
}

impl<B: BlobStore> Worker<B> {
    // One more since the classifier took a kind; each is a distinct thing the
    // worker holds, and a struct for them would only rename the list.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        org_id: String,
        store: Arc<Store>,
        blobs: Arc<B>,
        client: Arc<crate::http::Client>,
        resolved: Resolved,
        kind: classify::ClassifierKind,
        model_id: String,
        question: Question,
    ) -> Result<Self> {
        let endpoint = classify::Endpoint::resolve(kind, &model_id, &resolved)?;
        Ok(Self {
            org_id,
            store,
            blobs,
            client,
            resolved,
            endpoint,
            model_id,
            question,
        })
    }

    pub fn model_id(&self) -> &str {
        &self.model_id
    }

    /// Hand back rows a previous run of this organization's worker claimed and
    /// did not finish.
    ///
    /// Correct for one worker per organization, which is what runs today. With
    /// two, this would steal rows the other is mid-flight on — at which point
    /// the fix is a claim timestamp rather than a startup sweep, and the
    /// conditional update in `record` already makes the duplicate harmless.
    pub async fn requeue_running(&self) -> Result<u64> {
        self.store
            .requeue_classifier_running(&self.org_id)
            .await
            .context("requeueing rows left running by a previous worker")
    }

    async fn classify(&self, claimed: &ClaimedTurn, evidence: &mut Evidence) -> Outcome {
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
        evidence.prompt_system = Some(self.question.system_prompt().to_string());
        evidence.prompt_user = Some(self.question.user_prompt(&context));

        let started = Instant::now();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let call = self.endpoint.call(&self.question, &context, now);
        let response = match self.client.post(&call).await {
            Ok(response) => response,
            Err(error) => return Outcome::Upstream(error.to_string()),
        };
        let took = started.elapsed();
        evidence.response = Some(response.clone());

        let answer = match self.endpoint.answer(&self.question, &response) {
            Ok(answer) => answer,
            Err(error) => return Outcome::Parse(error.to_string()),
        };
        let labels = match answer.starts_new_task {
            // A continuation is labelled as the task it continues, which is
            // what the request path routes it on. Without this a decision
            // model -- which labels each message by its own ask -- would file
            // "ok, go on" as `other`, and the `task_type` breakdown would read
            // differently under it than under an LLM classifier.
            Some(p) if p < 0.5 => self
                .continued_labels(&claimed.id)
                .await
                .unwrap_or(answer.labels),
            _ => answer.labels,
        };

        let usage = answer.usage;
        // Priced through the same table as served traffic, keyed on the
        // provider's list and the upstream id -- or the `decisions` list for a
        // decision call -- so the classifier's own spend is measured the way
        // everything else is.
        let (price_list, price_model) = self.endpoint.price_key(&self.resolved);
        let cost = cost_of(
            &price_list,
            &price_model,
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
            labels,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cost_usd: cost.usd,
            took,
        }
    }

    /// The previous labelled turn's value for every signal this question
    /// asks, or `None` -- and the turn's own labels stand -- when there is no
    /// such turn, it lacks one of them, or the lookup fails. A header signal
    /// the earlier row carried is not copied: those are read off each
    /// request, and the merge in `RECORD_CLASSIFICATION` keeps this row's own.
    async fn continued_labels(&self, request_id: &str) -> Option<Labels> {
        let prior = match self.store.previous_labels(&self.org_id, request_id).await {
            Ok(prior) => prior?,
            Err(error) => {
                eprintln!("  {request_id}: reading the previous turn's labels: {error}");
                return None;
            }
        };
        self.question
            .signal_names()
            .map(|name| {
                let value = prior.get(name)?.as_str()?;
                Some((name.to_string(), value.to_string()))
            })
            .collect()
    }

    /// Write the outcome back, but only if nothing else got there first.
    ///
    /// The `classifier_status = 'running'` predicate is what makes a duplicate
    /// classification harmless: two workers racing the same row both call the
    /// model, and the second write lands on nothing.
    async fn record(&self, id: &str, outcome: &Outcome, evidence: &Evidence) -> Result<()> {
        let (signals, input, output, cost, ms) = match outcome {
            Outcome::Ok {
                labels,
                input_tokens,
                output_tokens,
                cost_usd,
                took,
            } => (
                Some(serde_json::json!(labels)),
                Some(*input_tokens as i64),
                Some(*output_tokens as i64),
                *cost_usd,
                Some(took.as_millis() as i64),
            ),
            _ => (None, None, None, None, None),
        };
        // Which question was asked, on success and failure alike: a `parse`
        // failure under an edited prompt is a fact about that prompt.
        let fingerprint = self.question.fingerprint();

        self.store
            .client()
            .execute(
                tuneloop_core::store::RECORD_CLASSIFICATION,
                &[
                    &id,
                    &signals,
                    &fingerprint,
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
                     request_id, model, signals, fingerprint, status, error,
                     prompt_system, prompt_user, response,
                     input_tokens, output_tokens, cost_usd, took_ms
                 ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
                &[
                    &id,
                    &self.model_id.as_str(),
                    &signals,
                    &fingerprint,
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

    /// Claim a batch of this organization's turns, classify them, record them.
    /// Returns what it did.
    pub async fn run_once(&self) -> Result<Pass> {
        let claimed = self
            .store
            .claim_for_classification(&self.org_id, BATCH)
            .await
            .context("claiming a batch of rows to classify")?;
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
