//! The classifier: label turns after they were served, offline.
//!
//! **Why this is a command and not part of the gateway.** The capture task is a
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
//! that queue. `for update skip locked` is the ordinary idiom, an interrupted
//! run resumes wherever it stopped, and a failure marks one row.
//!
//! It costs a re-read of the request body from the blob store, which the
//! capture task had in memory and threw away.
//!
//! **This is shadow mode.** Nothing here changes what was served. The columns
//! record what a router would have been told, so that the distribution exists
//! before a rule is written against it.
//!
//! **A one-off, not a worker.** It ran as a Deployment draining the queue
//! continuously until October 2026, when it was the only classifier spend in
//! production — Haiku calls on named traffic, labels nothing read back. So
//! `router classify` labels a window (the last day, by default) and exits, and
//! the window is a bound on the claim itself: the queue is every unlabelled
//! turn ever captured, and an unbounded run would start on the oldest.
//!
//! **Or named sessions** (`--sessions`), however old, as task mining labels
//! the sessions it picks (`router labels`, the same worker). Mining segments
//! on the labels this question gives, so that a task's slice is the
//! one live routing would put that turn in. A turn answered under another
//! question (the org has republished its signals since) or under none (a live
//! timeout) is asked again. Its row keeps what routing was told, and the new
//! answer is recorded in `classifications` alone (`Store::turn_labels` reads
//! both). An imported session's turns have no rows at all, so theirs are
//! recorded there alone too ([`Worker::label_imported`]).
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
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result};
use tuneloop_core::blob::{BlobRef, BlobStore};
use tuneloop_core::classify::{self, Question};
use tuneloop_core::config::Wire;
use tuneloop_core::pricing::{cost_of, Tokens};
use tuneloop_core::registry::Resolved;
use tuneloop_core::session::imported;
use tuneloop_core::signal::{Labels, NOT_ENOUGH_DATA};
use tuneloop_core::store::{Answers, ClaimedTurn, ClassifyScope, Store};

/// Rows claimed per pass. Small, because a smaller batch means an interrupted
/// run leaves less claimed and unfinished.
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

    /// What every write of an outcome records beside its status.
    fn columns(&self) -> Columns {
        match self {
            Outcome::Ok {
                labels,
                input_tokens,
                output_tokens,
                cost_usd,
                took,
            } => Columns {
                signals: Some(serde_json::json!(labels)),
                input_tokens: Some(*input_tokens as i64),
                output_tokens: Some(*output_tokens as i64),
                cost_usd: *cost_usd,
                ms: Some(took.as_millis() as i64),
            },
            _ => Columns::default(),
        }
    }
}

/// An outcome's answer and what asking cost, as the statements bind them:
/// all `None` on a failure.
#[derive(Default)]
struct Columns {
    signals: Option<serde_json::Value>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cost_usd: Option<f64>,
    ms: Option<i64>,
}

/// What a run over named sessions asks (`router labels --main-thread
/// --keep-answers`). The default asks what a run always did.
#[derive(Debug, Clone, Copy, Default)]
pub struct Asking {
    /// The developer's own turns alone: a subagent's is neither asked about
    /// nor read back.
    pub main_thread: bool,
    /// No turn any question already answered is asked again, and each turn
    /// is read back with its latest answer under any question.
    pub keep_answers: bool,
}

#[derive(Debug, Default)]
pub struct Pass {
    pub claimed: usize,
    pub labelled: usize,
    pub failed: usize,
    pub cost_usd: f64,
}

impl Pass {
    /// Another pass's counts and spend, added to these.
    pub fn add(&mut self, other: &Pass) {
        self.claimed += other.claimed;
        self.labelled += other.labelled;
        self.failed += other.failed;
        self.cost_usd += other.cost_usd;
    }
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

/// Whether any of `signals` came back [`NOT_ENOUGH_DATA`]: a turn
/// [`Worker::recheck`] asks again.
fn short_on_any(labels: &Labels, signals: &[String]) -> bool {
    signals
        .iter()
        .any(|signal| labels.get(signal).map(String::as_str) == Some(NOT_ENOUGH_DATA))
}

/// How a row's turn is read: an opener as asked, a continuation re-run with
/// what the agent has done since ([`classify::extract_so_far`]).
#[derive(Clone, Copy)]
enum Reading {
    AsAsked,
    SoFar,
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

    /// Which question this worker asks: what its labels are read back under.
    pub fn fingerprint(&self) -> &str {
        self.question.fingerprint()
    }

    /// Hand back rows a previous run of this organization's worker claimed and
    /// did not finish.
    ///
    /// Correct for one run at a time. Two at once would steal rows the other
    /// is mid-flight on — which the conditional update in `record` makes
    /// harmless, but at the price of a second model call per stolen row.
    pub async fn requeue_running(&self) -> Result<u64> {
        self.store
            .requeue_classifier_running(&self.org_id)
            .await
            .context("requeueing rows left running by a previous worker")
    }

    async fn classify(&self, claimed: &ClaimedTurn, evidence: &mut Evidence) -> Outcome {
        match self.read(claimed, Reading::AsAsked).await {
            Ok(context) => self.ask(&context, evidence).await,
            Err(outcome) => outcome,
        }
    }

    /// The turn a row's body holds, as the classifier reads it -- or why there
    /// is none.
    async fn read(
        &self,
        claimed: &ClaimedTurn,
        reading: Reading,
    ) -> Result<classify::TurnContext, Outcome> {
        let Some(reference) = claimed.blob.as_ref() else {
            return Err(Outcome::NoBody);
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
            Err(error) => {
                return Err(Outcome::Upstream(format!(
                    "reading the request body: {error}"
                )))
            }
        };
        let Ok(body) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return Err(Outcome::NotExtractable);
        };
        // The catch-all forwarded something whose shape we never knew. That is
        // not a turn we can read, and guessing at the shape is how the first
        // port came to treat every OpenAI-wire turn as unreadable.
        let Some(wire) = Wire::of_path(&claimed.path) else {
            return Err(Outcome::NotExtractable);
        };
        let headers = &claimed.headers;
        let header = |name: &str| headers.get(name).and_then(serde_json::Value::as_str);
        match reading {
            Reading::AsAsked => classify::extract(wire, header, &body),
            Reading::SoFar => classify::extract_so_far(wire, header, &body),
        }
        .ok_or(Outcome::NotExtractable)
    }

    /// One call on a turn already read.
    async fn ask(&self, context: &classify::TurnContext, evidence: &mut Evidence) -> Outcome {
        // Recorded before the call, so a request that never comes back still
        // leaves behind what was asked.
        evidence.prompt_system = Some(self.question.system_prompt().to_string());
        evidence.prompt_user = Some(self.question.user_prompt(context));

        let started = Instant::now();
        let now = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let call = self.endpoint.call(&self.question, context, now);
        // A custom provider's address is its author's, held to the rule the
        // gateway holds its requests to.
        let sent = if self.resolved.is_custom() {
            self.client.post_custom(&call).await
        } else {
            self.client.post(&call).await
        };
        let response = match sent {
            Ok(response) => response,
            Err(error) => return Outcome::Upstream(error.to_string()),
        };
        let took = started.elapsed();
        evidence.response = Some(response.clone());

        let answer = match self.endpoint.answer(&self.question, &response) {
            Ok(answer) => answer,
            Err(error) => return Outcome::Parse(error.to_string()),
        };
        let labels = answer.labels;

        let usage = answer.usage;
        // Priced through the same table as served traffic, keyed on the
        // provider's list and the upstream id -- or the `decisions` list for a
        // decision call -- so the classifier's own spend is measured the way
        // everything else is.
        let tokens = Tokens {
            input: usage.input_tokens,
            output: usage.output_tokens,
            ..Default::default()
        };
        let cost = match self.endpoint.rates(&self.resolved) {
            Some(rates) => tuneloop_core::pricing::cost_at_rates(&rates, tokens, true),
            None => {
                let (price_list, price_model) = self.endpoint.price_key(&self.resolved);
                cost_of(
                    &price_list,
                    &price_model,
                    tokens,
                    // The provider reported usage, this is our own credential, and the
                    // charge is metered rather than a subscription.
                    true,
                    false,
                    false,
                )
            }
        };

        Outcome::Ok {
            labels,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cost_usd: cost.usd,
            took,
        }
    }

    /// Write the outcome back, but only if nothing else got there first.
    ///
    /// The `classifier_status = 'running'` predicate is what makes a duplicate
    /// classification harmless: two workers racing the same row both call the
    /// model, and the second write lands on nothing. It is also what keeps a
    /// turn asked again under this question from rewriting its row: it was
    /// never claimed, so only the evidence is written.
    async fn record(&self, id: &str, outcome: &Outcome, evidence: &Evidence) -> Result<()> {
        self.record_with(
            tuneloop_core::store::RECORD_CLASSIFICATION,
            id,
            outcome,
            evidence,
        )
        .await
    }

    /// [`Worker::record`], with the statement that writes the row: the claim's
    /// write-back, or a re-run's.
    async fn record_with(
        &self,
        statement: &str,
        id: &str,
        outcome: &Outcome,
        evidence: &Evidence,
    ) -> Result<()> {
        let Columns {
            signals,
            input_tokens: input,
            output_tokens: output,
            cost_usd: cost,
            ms,
        } = outcome.columns();
        // Which question was asked, on success and failure alike: a `parse`
        // failure under an edited prompt is a fact about that prompt.
        let fingerprint = self.question.fingerprint();

        self.store
            .client()
            .execute(
                statement,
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

        // Unconditionally: the summary above is the latest answer, this is
        // every answer.
        self.store
            .client()
            .execute(
                tuneloop_core::store::RECORD_EVIDENCE,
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

    /// An imported turn's answer, recorded as evidence alone: there is no
    /// row to write back to. Under the organization and the session, since
    /// the turn's id is the harness's (073).
    async fn record_imported(
        &self,
        session: &str,
        id: &str,
        outcome: &Outcome,
        evidence: &Evidence,
    ) -> Result<()> {
        let Columns {
            signals,
            input_tokens: input,
            output_tokens: output,
            cost_usd: cost,
            ms,
        } = outcome.columns();
        self.store
            .client()
            .execute(
                tuneloop_core::store::RECORD_IMPORTED_EVIDENCE,
                &[
                    &id,
                    &self.model_id.as_str(),
                    &signals,
                    &self.question.fingerprint(),
                    &outcome.status(),
                    &outcome.error(),
                    &evidence.prompt_system,
                    &evidence.prompt_user,
                    &evidence.response,
                    &input,
                    &output,
                    &cost,
                    &ms,
                    &self.org_id.as_str(),
                    &session,
                ],
            )
            .await
            .with_context(|| format!("recording the evidence for {session}'s {id}"))?;
        Ok(())
    }

    /// Classify the turns of these sessions that came back short of data
    /// again, on their continuations, with live routing's procedure
    /// (docs/internal/classifier-not-enough-data.md §5).
    ///
    /// A turn with any of `signals` at `not-enough-data` is asked again on
    /// every `every`th continuation, counted from each body's rounds, at most
    /// `max` times, until none of them is. A continuation this question has
    /// already answered -- a live re-run, or an earlier pass -- is not asked
    /// again: its answer counts as the attempt it was. A turn's label is then
    /// its last classification ([`tuneloop_core::store::StoredTurn::label`]).
    ///
    /// Which signals is the caller's: `router labels` passes every `llm`
    /// signal (`labels::reruns`), where live routing asks again only for one a
    /// rule reads.
    ///
    /// Run after the claim loop, so every opener has its label. With
    /// `main_thread`, a subagent's turn is not re-run either. An imported
    /// session's turns have no continuations, so nothing here asks about
    /// one again.
    pub async fn recheck(
        &self,
        sessions: &[String],
        signals: &[String],
        schedule: &tuneloop_core::recheck::Recheck,
        headers: &[String],
        main_thread: bool,
    ) -> Result<Pass> {
        let mut pass = Pass::default();
        let last_round = schedule.every.get().saturating_mul(schedule.max.get());
        for session in sessions {
            let turns = self
                .store
                .labelled_turns(
                    &self.org_id,
                    session,
                    Answers::Under(self.fingerprint()),
                    headers,
                )
                .await
                .context("reading a session's turns")?;
            for turn in turns {
                if main_thread && turn.kind != "user" {
                    continue;
                }
                let Some(mut current) = turn.labels.clone() else {
                    continue;
                };
                let mut attempts = 0;
                for continuation in &turn.continuations {
                    if !short_on_any(&current, signals) {
                        break;
                    }
                    let Ok(context) = self.read(&continuation.row, Reading::SoFar).await else {
                        continue;
                    };
                    let rounds = context.turns.last().map_or(0, |t| t.rounds());
                    if rounds > last_round {
                        break;
                    }
                    let Some(attempt) = schedule.due(rounds, attempts) else {
                        continue;
                    };
                    attempts = attempt;
                    if continuation.asked {
                        if let Some(labels) = &continuation.labels {
                            current.extend(labels.clone());
                        }
                    } else {
                        let mut evidence = Evidence::default();
                        let outcome = self.ask(&context, &mut evidence).await;
                        pass.claimed += 1;
                        match &outcome {
                            Outcome::Ok {
                                labels, cost_usd, ..
                            } => {
                                pass.labelled += 1;
                                pass.cost_usd += cost_usd.unwrap_or(0.0);
                                current.extend(labels.clone());
                            }
                            other => {
                                pass.failed += 1;
                                eprintln!(
                                    "  {} {} (re-run {attempt}): {}",
                                    continuation.row.id,
                                    other.status(),
                                    other.error().unwrap_or("-")
                                );
                            }
                        }
                        self.record_with(
                            tuneloop_core::store::RECORD_RERUN,
                            &continuation.row.id,
                            &outcome,
                            &evidence,
                        )
                        .await?;
                    }
                    if schedule.is_last(attempt) {
                        break;
                    }
                }
            }
        }
        Ok(pass)
    }

    /// Take a batch of this organization's turns in `scope`, classify them,
    /// record them. Returns what it did.
    ///
    /// Over sessions, the unlabelled turns are claimed first, then the turns
    /// another question answered are asked again -- unless `keep_answers`,
    /// which asks about none that any question has answered.
    pub async fn run_once(&self, scope: ClassifyScope<'_>, keep_answers: bool) -> Result<Pass> {
        let mut claimed = self
            .store
            .claim_for_classification(&self.org_id, scope, BATCH)
            .await
            .context("claiming a batch of rows to classify")?;
        if let (true, false, ClassifyScope::Sessions { ids, main_thread }) =
            (claimed.is_empty(), keep_answers, scope)
        {
            claimed = self
                .store
                .answered_under_another_question(
                    &self.org_id,
                    ids,
                    main_thread,
                    self.question.fingerprint(),
                    BATCH,
                )
                .await
                .context("selecting turns another question answered")?;
        }
        let mut pass = Pass {
            claimed: claimed.len(),
            ..Default::default()
        };

        // Sequential on purpose. Nobody is waiting on a one-off, and a burst of
        // parallel calls into one Bedrock account is the kind of thing that
        // earns a throttle.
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

    /// Classify the turns of whichever of these sessions were imported from
    /// a transcript (docs/internal/local-session-import.md), which have no requests to
    /// claim: each turn its document declares, read as a captured opener is
    /// ([`imported::conversation`], then [`classify::extract`]), asked with
    /// this worker's question, model and credential, and recorded as
    /// evidence alone.
    ///
    /// **No claim.** `router labels` holds the organization's classifier for
    /// its whole run ([`Store::lock_classifier`]), and the gateway never
    /// classifies an imported turn, so nothing else is asking about these.
    /// A turn already answered (`ok`) under this question is not asked again,
    /// nor, with `keep_answers`, one answered under any; one that failed is
    /// asked again on the next run.
    ///
    /// **No re-run** for a turn short of data: there are no continuations to
    /// re-run it on, so its label is its opener's answer.
    ///
    /// **A document that won't read** costs its own session its labels, and
    /// is said on stderr: the run's other sessions are labelled all the same.
    pub async fn label_imported(&self, sessions: &[String], asking: Asking) -> Result<Pass> {
        let mut pass = Pass::default();
        let answers = if asking.keep_answers {
            Answers::Any
        } else {
            Answers::Under(self.fingerprint())
        };
        for session in sessions {
            let events = match self.store.imported_document(&self.org_id, session).await {
                Ok(Some(events)) => events,
                Ok(None) => continue,
                Err(error @ tuneloop_core::store::StoreError::Document { .. }) => {
                    eprintln!("  {session}: {error}");
                    continue;
                }
                Err(error) => return Err(error).context("reading an imported session's document"),
            };
            let answered = self
                .store
                .imported_answers(&self.org_id, session, answers)
                .await
                .context("reading an imported session's answers")?;
            for opener in imported::openers(&events) {
                if (asking.main_thread && opener.kind != "user")
                    || answered.contains_key(&opener.request_id)
                {
                    continue;
                }
                // No headers: an import recorded none.
                let body = imported::conversation(&events, &opener);
                let mut evidence = Evidence::default();
                let outcome = match classify::extract(Wire::AnthropicMessages, |_| None, &body) {
                    Some(context) => self.ask(&context, &mut evidence).await,
                    None => Outcome::NotExtractable,
                };
                pass.claimed += 1;
                match &outcome {
                    Outcome::Ok { cost_usd, .. } => {
                        pass.labelled += 1;
                        pass.cost_usd += cost_usd.unwrap_or(0.0);
                    }
                    other => {
                        pass.failed += 1;
                        eprintln!(
                            "  {session} {} {}: {}",
                            opener.request_id,
                            other.status(),
                            other.error().unwrap_or("-")
                        );
                    }
                }
                self.record_imported(session, &opener.request_id, &outcome, &evidence)
                    .await?;
            }
        }
        Ok(pass)
    }
}

/// The re-run pass, against a real Postgres and a classifier that answers
/// over HTTP. Ignored by default because it needs the database:
///
/// ```text
/// TUNELOOP_TEST_DATABASE_URL=postgres://$USER@127.0.0.1:5432/tuneloop_check \
///     cargo test -p tuneloop-cli -- --ignored
/// ```
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tuneloop_core::blob::LocalFs;
    use tuneloop_core::config::{Billing, Credential, Transport};

    /// A classifier upstream answering every call with the next of `answers`
    /// (the last repeating), as Anthropic's Messages API would.
    async fn classifier(answers: Vec<serde_json::Value>) -> (u16, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut buffer = [0u8; 8192];
                loop {
                    let read = socket.read(&mut buffer).await.unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text[..end]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                let call = counted.fetch_add(1, Ordering::SeqCst);
                let labels = answers[call.min(answers.len() - 1)].clone();
                let body = serde_json::json!({
                    "content": [{"type": "tool_use", "id": "tu", "name": "classify_turn", "input": labels}],
                    "usage": {"input_tokens": 900, "output_tokens": 20},
                })
                .to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        (port, calls)
    }

    fn resolved(port: u16) -> Resolved {
        Resolved {
            gateway_model: "anthropic/claude-haiku-4-5".to_string(),
            price: None,
            capabilities: tuneloop_core::capability::Capabilities::default(),
            provider_id: "anthropic".to_string(),
            wire: Wire::AnthropicMessages,
            transport: Transport::Http,
            base_url: format!("http://127.0.0.1:{port}"),
            credential: Credential::ApiKey("test-key".to_string()),
            price_list: "anthropic".to_string(),
            billing: Billing::Metered,
            credential_absent: false,
            allow_client_credential: false,
            provider_type: None,
            strip_path_prefix: None,
            refused_betas: Vec::new(),
            bearer_auth: false,
            upstream_model: "claude-haiku-4-5".to_string(),
            translate: None,
            custom: Default::default(),
        }
    }

    /// A store in a schema nobody else is using, migrated.
    async fn store() -> Arc<Store> {
        let url = std::env::var("TUNELOOP_TEST_DATABASE_URL")
            .expect("TUNELOOP_TEST_DATABASE_URL must name a database for these tests");
        let store = Store::connect(&url).await.expect("connecting");
        let unique = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let schema = format!("cli_t{unique}_{:x}", std::process::id());
        store
            .client()
            .batch_execute(&format!(
                "create schema {schema}; set search_path to {schema}"
            ))
            .await
            .unwrap();
        store.migrate().await.expect("migrating");
        store
            .client()
            .execute(
                "insert into organizations (id, name, slug) values ('org_alpha', 'a', 'a')",
                &[],
            )
            .await
            .unwrap();
        Arc::new(store)
    }

    /// A row of session `s1`, `age_s` seconds old, its body in `blobs`.
    async fn row(store: &Store, blobs: &LocalFs, id: &str, kind: &str, age_s: u64, body: &str) {
        let blob = blobs.put(body.as_bytes()).await.unwrap();
        let received_at = SystemTime::now() - Duration::from_secs(age_s);
        store
            .client()
            .execute(
                "insert into requests (
                     id, received_at, key_prefix, provider_id, upstream, model_upstream,
                     path, stream, status, duration_ms, usage_source, request_bytes,
                     response_bytes, record, turn_kind, org_id, session_id, request_blob
                 ) values ($1, $2, 'tl_sk_test', 'p', 'http', 'm',
                     '/v1/messages', false, 200, 1, 'absent', 0, 0,
                     '{\"request_headers\": {}}'::jsonb, $3, 'org_alpha', 's1', $4)",
                &[&id, &received_at, &kind, &blob.as_str()],
            )
            .await
            .unwrap();
    }

    /// The conversation `rounds` tool results into the turn.
    fn rounds_into(rounds: usize) -> String {
        let mut messages = vec![serde_json::json!({"role": "user", "content": "review PR 85"})];
        for round in 0..rounds {
            messages.push(serde_json::json!({"role": "assistant", "content": [
                {"type": "tool_use", "id": format!("t{round}"), "name": "Bash", "input": {"command": "gh pr diff 85"}}
            ]}));
            messages.push(serde_json::json!({"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": format!("t{round}"), "content": "diff --git a/pin.rs"}
            ]}));
        }
        serde_json::json!({"model": "tuneloop-auto", "messages": messages}).to_string()
    }

    /// The seeded `llm` signals, every one of which a turn is asked again for.
    fn every_signal() -> Vec<String> {
        vec!["task_type".to_string(), "complexity".to_string()]
    }

    /// A session whose opening ask was labelled short of data on `task_type`,
    /// with `count` continuations after it, and a worker asking `answers`.
    async fn short_of_data(
        count: usize,
        answers: Vec<serde_json::Value>,
    ) -> (Arc<Store>, Worker<LocalFs>, Arc<AtomicUsize>) {
        let opener = serde_json::json!({"task_type": "not-enough-data", "complexity": "routine"});
        opened_as(opener, count, answers).await
    }

    /// A session whose opening ask was labelled `opener`, with `count`
    /// continuations after it, and a worker asking `answers`.
    async fn opened_as(
        opener: serde_json::Value,
        count: usize,
        answers: Vec<serde_json::Value>,
    ) -> (Arc<Store>, Worker<LocalFs>, Arc<AtomicUsize>) {
        opened_as_with(opener, count, answers, |_| {}).await
    }

    /// [`opened_as`], with the classifier's resolution edited first.
    async fn opened_as_with(
        opener: serde_json::Value,
        count: usize,
        answers: Vec<serde_json::Value>,
        edit: impl FnOnce(&mut Resolved),
    ) -> (Arc<Store>, Worker<LocalFs>, Arc<AtomicUsize>) {
        let store = store().await;
        let dir = std::env::temp_dir().join(format!(
            "tuneloop-recheck-{}-{:x}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            std::process::id()
        ));
        let blobs = Arc::new(LocalFs::open(dir).unwrap());
        let (port, calls) = classifier(answers).await;
        let mut resolution = resolved(port);
        edit(&mut resolution);
        let worker = Worker::new(
            "org_alpha".to_string(),
            store.clone(),
            blobs.clone(),
            Arc::new(crate::http::Client::new()),
            resolution,
            classify::ClassifierKind::Llm,
            "anthropic/claude-haiku-4-5".to_string(),
            Question::seed(),
        )
        .unwrap();
        let base = 1_000;
        row(&store, &blobs, "pointer", "user", base, &rounds_into(0)).await;
        for n in 1..=count {
            row(
                &store,
                &blobs,
                &format!("c{n}"),
                "continuation",
                base - n as u64,
                &rounds_into(n),
            )
            .await;
        }
        store
            .client()
            .execute(
                "update requests set classifier_status = 'ok', classifier_fingerprint = $1,
                     signals = $2 where id = 'pointer'",
                &[&worker.fingerprint(), &opener],
            )
            .await
            .unwrap();
        (store, worker, calls)
    }

    async fn status_of(store: &Store, id: &str) -> Option<String> {
        store
            .client()
            .query_one(
                "select classifier_status from requests where id = $1",
                &[&id],
            )
            .await
            .unwrap()
            .get(0)
    }

    /// A custom provider named as the classifier is held to the address rule
    /// here too: `router labels` on a hosted deployment refuses its private
    /// address before anything is sent (review on PR #238).
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_custom_classifier_on_a_private_address_is_never_asked() {
        let opener = serde_json::json!({"task_type": "not-enough-data", "complexity": "routine"});
        let answer = serde_json::json!({"task_type": "coding:review", "complexity": "substantial"});
        let (store, worker, calls) = opened_as_with(opener, 5, vec![answer], |r| {
            r.provider_type = Some(tuneloop_core::catalog::ProviderType::Custom);
        })
        .await;
        worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0, "nothing was sent");
        assert_eq!(status_of(&store, "c2").await.as_deref(), Some("upstream"));
    }

    /// The second continuation is the first re-run, and it resolves the turn:
    /// one call, on that row, and the turn is labelled with its answer.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turn_short_of_data_is_labelled_by_the_rerun_that_resolves_it() {
        let resolved =
            serde_json::json!({"task_type": "coding:review", "complexity": "substantial"});
        let (store, worker, calls) = short_of_data(5, vec![resolved]).await;
        let pass = worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!((pass.claimed, pass.labelled), (1, 1));
        assert_eq!(status_of(&store, "c1").await, None, "the first is not due");
        assert_eq!(status_of(&store, "c2").await.as_deref(), Some("ok"));
        assert_eq!(
            status_of(&store, "c4").await,
            None,
            "resolved: nothing more is asked"
        );

        let labels = store
            .turn_labels(
                "org_alpha",
                "s1",
                Answers::Under(worker.fingerprint()),
                false,
                &[],
            )
            .await
            .unwrap();
        assert_eq!(
            labels["pointer"]
                .as_ref()
                .and_then(|l| l.get("task_type"))
                .map(String::as_str),
            Some("coding:review")
        );

        // A second pass finds it resolved and asks nothing.
        worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    /// A turn that stays short is asked `max` times, on the schedule, and no
    /// more -- and a continuation a live re-run already answered counts as
    /// its attempt rather than being asked again.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turn_that_stays_short_is_asked_on_schedule_up_to_the_cap() {
        let short = serde_json::json!({"task_type": "not-enough-data", "complexity": "routine"});
        let (store, worker, calls) = short_of_data(8, vec![short.clone()]).await;
        store
            .client()
            .execute(
                "update requests set classifier_status = 'ok', classifier_fingerprint = $1,
                     signals = $2 where id = 'c2'",
                &[&worker.fingerprint(), &short],
            )
            .await
            .unwrap();
        worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2, "c4 and c6; c2 was live");
        for (id, asked) in [
            ("c1", false),
            ("c3", false),
            ("c4", true),
            ("c5", false),
            ("c6", true),
            ("c8", false),
        ] {
            assert_eq!(status_of(&store, id).await.is_some(), asked, "{id}");
        }
    }

    /// A turn short of data only on `complexity`, in an organization whose
    /// one rule reads `task_type`, is asked again when `router labels` labels
    /// it for mining (`labels::reruns`). Live routing would leave it: a
    /// signal nothing routes on changes no route. Mining splits and filters
    /// tasks on every label.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turn_short_on_a_signal_no_rule_reads_is_asked_again_for_mining() {
        let config = tuneloop_core::config::Config::from_yaml(
            "providers: []\nclassifier: {model: anthropic/claude-haiku-4-5}\nrouting:\n  \
             model_id: tuneloop-auto\n  default: [m]\n  \
             rules: [{match: {task_type: [coding:review]}, models: [m]}]\n",
            "test",
        )
        .unwrap();
        let (schedule, short) = crate::labels::reruns(&config).expect("a classifier asks again");
        let opener =
            serde_json::json!({"task_type": "coding:review", "complexity": "not-enough-data"});
        let answer = serde_json::json!({"task_type": "coding:review", "complexity": "substantial"});
        let (store, worker, calls) = opened_as(opener, 5, vec![answer]).await;

        worker
            .recheck(&["s1".to_string()], &short, &schedule, &[], false)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1, "c2 is the first re-run");
        let labels = store
            .turn_labels(
                "org_alpha",
                "s1",
                Answers::Under(worker.fingerprint()),
                false,
                &[],
            )
            .await
            .unwrap();
        assert_eq!(
            labels["pointer"]
                .as_ref()
                .and_then(|l| l.get("complexity"))
                .map(String::as_str),
            Some("substantial")
        );
    }

    /// A worker asking `answers`, over a store with no rows yet.
    async fn worker_asking(
        answers: Vec<serde_json::Value>,
    ) -> (Arc<Store>, Worker<LocalFs>, Arc<AtomicUsize>, Arc<LocalFs>) {
        let store = store().await;
        let blobs = Arc::new(LocalFs::open(scratch_dir("labels")).unwrap());
        let (port, calls) = classifier(answers).await;
        let worker = Worker::new(
            "org_alpha".to_string(),
            store.clone(),
            blobs.clone(),
            Arc::new(crate::http::Client::new()),
            resolved(port),
            classify::ClassifierKind::Llm,
            "anthropic/claude-haiku-4-5".to_string(),
            Question::seed(),
        )
        .unwrap();
        (store, worker, calls, blobs)
    }

    fn scratch_dir(what: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "tuneloop-{what}-{}-{:x}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            std::process::id()
        ))
    }

    /// A session imported into `org_alpha` as `session`, its document holding
    /// `events`, gzipped as `session_blobs` keeps it.
    async fn imported(store: &Store, session: &str, events: serde_json::Value) {
        use std::io::Write;
        let document = serde_json::json!({
            "id": format!("claude-code:{session}"), "sessionId": session,
            "source": "claude-code", "events": events,
        });
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(document.to_string().as_bytes()).unwrap();
        let gz = gz.finish().unwrap();
        store
            .client()
            .execute(
                "insert into sessions (org_id, session_id, source, first_request_at,
                                       last_request_at, cost_source)
                 values ('org_alpha', $1, 'claude-code', now() - interval '2 hours',
                         now() - interval '1 hour', 'import')",
                &[&session],
            )
            .await
            .unwrap();
        store
            .client()
            .execute(
                "insert into session_blobs (org_id, session_id, gz) values ('org_alpha', $1, $2)",
                &[&session, &gz],
            )
            .await
            .unwrap();
    }

    /// The developer asks `u1`, the agent spawns a subagent whose brief is
    /// `b1`, and the developer then asks `u2`: as the import marks them.
    fn three_turns() -> serde_json::Value {
        let usage = serde_json::json!({"input": 0, "output": 0, "cacheCreate5m": 0, "cacheCreate1h": 0, "cacheRead": 0});
        let sent = |id: &str, kind: &str, text: &str, agent: Option<&str>| {
            let mut message = serde_json::json!({
                "kind": "user", "isSidechain": agent.is_some(), "requestId": id,
                "turnKind": kind, "text": text, "blocks": [{"type": "text", "text": text}],
            });
            if let Some(agent) = agent {
                message["agentId"] = serde_json::json!(agent);
            }
            message
        };
        let reply = |text: &str, agent: Option<&str>| {
            let mut message = serde_json::json!({
                "kind": "assistant", "isSidechain": agent.is_some(), "usage": usage,
                "blocks": [{"type": "text", "text": text}],
            });
            if let Some(agent) = agent {
                message["agentId"] = serde_json::json!(agent);
            }
            message
        };
        serde_json::json!([
            sent("u1", "user", "fix the login bug", None),
            reply("spawning a search", None),
            sent("b1", "subagent", "find where login fails", Some("a1")),
            reply("found it in auth.rs", Some("a1")),
            reply("fixed", None),
            sent("u2", "user", "now add a test for it", None),
        ])
    }

    /// What was recorded about an imported session's turns: each turn's
    /// id, the question, its status and the prompt it was asked with.
    async fn imported_rows(
        store: &Store,
        session: &str,
    ) -> Vec<(String, String, String, Option<String>)> {
        store
            .client()
            .query(
                "select request_id, fingerprint, status, prompt_user from classifications
                  where org_id = 'org_alpha' and session_id = $1 order by id",
                &[&session],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| (row.get(0), row.get(1), row.get(2), row.get(3)))
            .collect()
    }

    /// An imported session has no requests, so each turn its document
    /// declares is asked about once, read as the request that opened it
    /// would have carried it, and recorded under its organization and
    /// session alone. A second run finds each answered under this question
    /// and asks nothing.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn an_imported_sessions_turns_are_each_asked_once() {
        let answer = serde_json::json!({"task_type": "coding:debug", "complexity": "routine"});
        let (store, worker, calls, _blobs) = worker_asking(vec![answer]).await;
        imported(&store, "s_imp", three_turns()).await;
        let sessions = ["s_imp".to_string()];

        let pass = worker
            .label_imported(&sessions, Asking::default())
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!((pass.claimed, pass.labelled, pass.failed), (3, 3, 0));
        let rows = imported_rows(&store, "s_imp").await;
        let asked: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(asked, ["u1", "b1", "u2"]);
        assert!(rows
            .iter()
            .all(|r| r.1 == worker.fingerprint() && r.2 == "ok"));
        // The main thread's turn is read with the main thread before it, and
        // the subagent's with its own thread alone.
        let prompt = |n: usize| rows[n].3.as_deref().unwrap_or_default();
        assert!(
            prompt(2).contains("now add a test for it") && prompt(2).contains("fix the login bug")
        );
        assert!(
            prompt(1).contains("find where login fails")
                && !prompt(1).contains("fix the login bug")
        );

        let labels = store
            .turn_labels(
                "org_alpha",
                "s_imp",
                Answers::Under(worker.fingerprint()),
                false,
                &[],
            )
            .await
            .unwrap();
        assert_eq!(labels.len(), 3);
        assert!(labels.values().all(|l| l
            .as_ref()
            .is_some_and(|l| l.get("task_type").map(String::as_str) == Some("coding:debug"))));

        worker
            .label_imported(&sessions, Asking::default())
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3, "nothing asked twice");
    }

    /// A document that won't read costs its own session its labels, not the
    /// run's other sessions: a study labels many at once.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn an_unreadable_imported_document_costs_only_its_own_session() {
        use std::io::Write;
        let answer = serde_json::json!({"task_type": "coding:debug", "complexity": "routine"});
        let (store, worker, calls, _blobs) = worker_asking(vec![answer]).await;
        imported(&store, "s_imp", three_turns()).await;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(b"{\"events\": [{\"kind\": \"user\"}]}")
            .unwrap();
        let gz = gz.finish().unwrap();
        store
            .client()
            .execute(
                "insert into sessions (org_id, session_id, source, first_request_at,
                                       last_request_at, cost_source)
                 values ('org_alpha', 's_bad', 'claude-code', now(), now(), 'import')",
                &[],
            )
            .await
            .unwrap();
        store
            .client()
            .execute(
                "insert into session_blobs (org_id, session_id, gz) values ('org_alpha', 's_bad', $1)",
                &[&gz],
            )
            .await
            .unwrap();

        let sessions = ["s_bad".to_string(), "s_imp".to_string()];
        let pass = worker
            .label_imported(&sessions, Asking::default())
            .await
            .expect("the readable session is labelled");
        assert_eq!((pass.claimed, pass.labelled), (3, 3));
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    /// What the control plane's analysis loop asks with: the main thread
    /// alone, and no turn asked again that some question answered. Without
    /// `--keep-answers`, a turn another question answered is asked again; a
    /// subagent's turn is never asked under `--main-thread`.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_analysis_loop_asks_an_imported_main_thread_turn_once() {
        let answer = serde_json::json!({"task_type": "coding:debug", "complexity": "routine"});
        let (store, worker, calls, _blobs) = worker_asking(vec![answer]).await;
        imported(&store, "s_imp", three_turns()).await;
        let earlier = serde_json::json!({"task_type": "coding:plan"});
        let none = (None::<String>, None::<i64>, None::<f64>);
        store
            .client()
            .execute(
                tuneloop_core::store::RECORD_IMPORTED_EVIDENCE,
                &[
                    &"u1",
                    &"haiku",
                    &Some(earlier),
                    &"fp_before",
                    &"ok",
                    &none.0,
                    &none.0,
                    &none.0,
                    &None::<serde_json::Value>,
                    &none.1,
                    &none.1,
                    &none.2,
                    &none.1,
                    &"org_alpha",
                    &"s_imp",
                ],
            )
            .await
            .unwrap();
        let sessions = ["s_imp".to_string()];
        let analysis = Asking {
            main_thread: true,
            keep_answers: true,
        };

        worker.label_imported(&sessions, analysis).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1, "u2 alone");
        let labels = store
            .turn_labels("org_alpha", "s_imp", Answers::Any, false, &[])
            .await
            .unwrap();
        let task_type = |id: &str| {
            labels[id]
                .as_ref()
                .and_then(|l| l.get("task_type").cloned())
        };
        assert_eq!(task_type("u1").as_deref(), Some("coding:plan"));
        assert_eq!(task_type("u2").as_deref(), Some("coding:debug"));
        assert_eq!(task_type("b1"), None);

        let main_thread = Asking {
            main_thread: true,
            keep_answers: false,
        };
        worker.label_imported(&sessions, main_thread).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2, "u1 under this question");
        let asked: Vec<String> = imported_rows(&store, "s_imp")
            .await
            .into_iter()
            .map(|r| r.0)
            .collect();
        assert_eq!(asked, ["u1", "u2", "u1"]);
    }

    /// `--keep-answers` on captured turns: only those never labelled are
    /// claimed, and one another question answered is not asked again.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn keep_answers_asks_no_captured_turn_another_question_answered() {
        let answer = serde_json::json!({"task_type": "coding:debug", "complexity": "routine"});
        let (store, worker, calls, blobs) = worker_asking(vec![answer]).await;
        row(&store, &blobs, "answered", "user", 200, &rounds_into(0)).await;
        row(&store, &blobs, "fresh", "user", 100, &rounds_into(0)).await;
        store
            .client()
            .execute(
                "update requests set classifier_status = 'ok', classifier_fingerprint = 'fp_before',
                     signals = '{\"task_type\": \"coding:plan\"}' where id = 'answered'",
                &[],
            )
            .await
            .unwrap();
        let sessions = ["s1".to_string()];
        let scope = ClassifyScope::Sessions {
            ids: &sessions,
            main_thread: false,
        };
        while worker.run_once(scope, true).await.unwrap().claimed > 0 {}
        assert_eq!(calls.load(Ordering::SeqCst), 1, "the fresh turn alone");
        let any = store
            .turn_labels("org_alpha", "s1", Answers::Any, false, &[])
            .await
            .unwrap();
        assert_eq!(
            any["answered"]
                .as_ref()
                .and_then(|l| l.get("task_type"))
                .map(String::as_str),
            Some("coding:plan")
        );

        while worker.run_once(scope, false).await.unwrap().claimed > 0 {}
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "asked again under this question"
        );
    }

    /// `--main-thread` asks about no subagent's turn, a re-run on one's
    /// continuations included.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_main_thread_recheck_reruns_no_subagents_turn() {
        let resolved =
            serde_json::json!({"task_type": "coding:review", "complexity": "substantial"});
        let (store, worker, calls) = short_of_data(5, vec![resolved]).await;
        store
            .client()
            .execute(
                "update requests set turn_kind = 'subagent' where id = 'pointer'",
                &[],
            )
            .await
            .unwrap();
        worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                true,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        worker
            .recheck(
                &["s1".to_string()],
                &every_signal(),
                &Default::default(),
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    /// `org_alpha`'s published configuration: one Anthropic provider at the
    /// fake classifier on `port`, its key sealed for the organization, and
    /// the seeded question asked of its Haiku.
    async fn published(store: &Store, port: u16, key: &tuneloop_core::sealed::ConfigKey) {
        let sealed = key.seal("test-key", "org_alpha").unwrap();
        let compiled = serde_json::json!({
            "providers": [{
                "id": "anthropic",
                "wire": "anthropic_messages",
                "base_url": format!("http://127.0.0.1:{port}"),
                "credential": { "kind": "api_key", "key": sealed },
                "models": ["claude-haiku-4-5"],
            }],
            "classifier": { "model": "claude-haiku-4-5" },
        });
        store
            .client()
            .execute(
                "insert into org_config_versions (org_id, version, compiled) values ('org_alpha', 1, $1)",
                &[&compiled],
            )
            .await
            .unwrap();
        store
            .client()
            .execute(
                "update organizations set active_config_version = 1 where id = 'org_alpha'",
                &[],
            )
            .await
            .unwrap();
    }

    /// The control plane's idle pass, end to end: `router labels --org
    /// org_alpha --sessions s_imp --keep-answers --main-thread --no-wait`
    /// prints the session's main-thread turns, each by its opening id, with
    /// its labels; and `{"busy": ...}`, asking nothing, while another run
    /// holds the organization's classifier.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_idle_pass_prints_an_imported_sessions_main_thread_labels() {
        let answer = serde_json::json!({"task_type": "coding:debug", "complexity": "routine"});
        let store = store().await;
        let (port, calls) = classifier(vec![answer.clone()]).await;
        let key = tuneloop_core::sealed::ConfigKey::from_hex(
            "0000000000000000000000000000000000000000000000000000000000000001",
            1,
        )
        .unwrap();
        published(&store, port, &key).await;
        imported(&store, "s_imp", three_turns()).await;
        let blobs = Arc::new(tuneloop_core::blob::AnyBlobStore::Local(
            LocalFs::open(scratch_dir("idle")).unwrap(),
        ));
        let sessions = ["s_imp".to_string()];
        let analysis = Asking {
            main_thread: true,
            keep_answers: true,
        };

        let printed = crate::labels::label(
            &store,
            &blobs,
            &key,
            "org_alpha",
            &sessions,
            &[],
            analysis,
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "u1 and u2; never b1: {printed}"
        );
        assert_eq!(
            printed["sessions"],
            serde_json::json!({ "s_imp": { "u1": answer, "u2": answer } })
        );
        assert_eq!(printed["labelled"], 2);

        // Another run holds the organization's classifier: one on another
        // connection, as a study's `router labels` would.
        let url = std::env::var("TUNELOOP_TEST_DATABASE_URL").unwrap();
        let other = Store::connect(&url).await.unwrap();
        other.lock_classifier("org_alpha").await.unwrap();
        let printed = crate::labels::label(
            &store,
            &blobs,
            &key,
            "org_alpha",
            &sessions,
            &[],
            analysis,
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            printed,
            serde_json::json!({ "busy": "another run is labelling this organization" })
        );
        other.unlock_classifier("org_alpha").await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
