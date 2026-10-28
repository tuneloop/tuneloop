//! `router mine`: task mining's datasets, labelled and segmented on demand
//! (docs/session-analytics.md, E7).
//!
//! A dataset is created in the control plane as a `queued` row; this worker
//! claims it (`Store::claim_dataset`) and works through it a batch of sessions
//! at a time:
//!
//! 1. pick sessions in the dataset's window and of its owners
//!    (`Store::pick_dataset_sessions`);
//! 2. label their turns with the organization's own classifier, the
//!    `--sessions` path of `router classify`, so a task's slice is the one
//!    live routing would put it in;
//! 3. segment each into candidate tasks (`tuneloop_core::mine::segment`).
//!
//! It stops once the dataset's sessions hold [`OVERSAMPLE`] times as many
//! candidates as the tasks it asked for, or there are no sessions left to
//! pick, and the dataset is `ready`. Drafting and verifying come later and
//! drop candidates, which is why it mines more than it was asked for.
//!
//! **No queue.** The dataset row is the job, claimed with a lease as a session
//! is by `router sessions`. The lease is renewed after every batch, and a
//! worker whose lease lapsed stops without writing: another has the dataset.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use tuneloop_core::blob::AnyBlobStore;
use tuneloop_core::config::Config;
use tuneloop_core::mine::{segment, SEGMENTER_VERSION, TASK_TYPE};
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::signal::Method;
use tuneloop_core::store::{ClaimedDataset, ClassifyScope, DatasetOutcome, Store};

use crate::http;

/// How long a claim holds. Longer than a batch takes: a batch labels every
/// turn of [`BATCH`] sessions one classifier call at a time.
const LEASE: Duration = Duration::from_secs(30 * 60);

/// Tries before a dataset that keeps failing is left failed.
const MAX_ATTEMPTS: i32 = 3;

/// Sessions labelled and segmented between renewals of the lease.
const BATCH: i64 = 5;

/// Candidates mined per task asked for: enterprise's oversampling.
const OVERSAMPLE: f64 = 2.5;

pub struct Options {
    /// How often to look for a dataset when there was none.
    pub interval: Duration,
    /// Mine what is waiting, then exit.
    pub once: bool,
}

pub async fn run(
    store: Arc<Store>,
    blobs: Arc<AnyBlobStore>,
    config_key: ConfigKey,
    options: &Options,
) -> Result<()> {
    let client = Arc::new(http::Client::new());
    loop {
        let mut dataset = match store.claim_dataset(LEASE, MAX_ATTEMPTS).await {
            Ok(Some(dataset)) => dataset,
            Ok(None) if options.once => return Ok(()),
            Ok(None) => {
                tokio::time::sleep(options.interval).await;
                continue;
            }
            Err(error) => {
                eprintln!("claiming a dataset failed, will retry: {error}");
                tokio::time::sleep(options.interval).await;
                continue;
            }
        };
        let name = format!("{} {}", dataset.org_id, dataset.id);
        println!("{name}: mining, attempt {}", dataset.attempts);
        let outcome = match mine(&store, &blobs, &client, &config_key, &mut dataset).await {
            Ok(Some(outcome)) => outcome,
            // The lease lapsed: another worker has it, and this one has no say.
            Ok(None) => {
                eprintln!("{name}: lost its lease");
                continue;
            }
            Err(error) => DatasetOutcome::Failed(format!("{error:#}")),
        };
        match &outcome {
            DatasetOutcome::Ready => println!("{name}: ready"),
            DatasetOutcome::Refused(reason) => eprintln!("{name}: refused: {reason}"),
            DatasetOutcome::Failed(reason) => eprintln!("{name}: failed: {reason}"),
        }
        match store.finish_dataset(&dataset, &outcome, MAX_ATTEMPTS).await {
            Ok(true) => {}
            Ok(false) => eprintln!("{name}: lost its lease before finishing"),
            Err(error) => eprintln!("{name}: recording how it ended failed: {error}"),
        }
    }
}

/// Mine one dataset. `None` when the lease lapsed.
async fn mine(
    store: &Arc<Store>,
    blobs: &Arc<AnyBlobStore>,
    client: &Arc<http::Client>,
    config_key: &ConfigKey,
    dataset: &mut ClaimedDataset,
) -> Result<Option<DatasetOutcome>> {
    // The organization's published question, model and credential: the
    // classifier its routing would label these turns with.
    let version = store
        .org_pointers()
        .await?
        .into_iter()
        .find(|p| p.org_id == dataset.org_id)
        .and_then(|p| p.active_config_version);
    let Some(version) = version else {
        return Ok(Some(DatasetOutcome::Refused(
            "the organization has published no configuration".into(),
        )));
    };
    let snapshot = store
        .snapshots(&[(dataset.org_id.clone(), version)])
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("version {version} is published but not stored"))?;
    let signals = Config::from_json(snapshot.compiled.clone())
        .map_err(|e| anyhow!("its published configuration does not read: {e}"))?
        .signals();
    if signals.get(TASK_TYPE).is_none() {
        return Ok(Some(DatasetOutcome::Refused(format!(
            "its signals have no `{TASK_TYPE}` to split tasks on"
        ))));
    }
    let worker = match crate::build_worker(&snapshot, config_key, store, client, blobs) {
        Ok(Some(worker)) => worker,
        Ok(None) => {
            return Ok(Some(DatasetOutcome::Refused(
                "the organization publishes no classifier".into(),
            )))
        }
        Err(reason) => return Ok(Some(DatasetOutcome::Refused(reason))),
    };
    let fingerprint = worker.fingerprint().to_string();
    if !store
        .dataset_question(dataset, &fingerprint, SEGMENTER_VERSION)
        .await?
    {
        return Ok(None);
    }
    // Rows an interrupted classifier run left claimed, back on the queue so
    // this one can reach them.
    worker.requeue_running().await?;

    // Signals read from a request header: facts about the request, which hold
    // whichever question its turn is asked under (`Store::turn_labels`).
    let headers: Vec<String> = signals
        .iter()
        .filter(|signal| signal.method == Method::Header)
        .map(|signal| signal.name.clone())
        .collect();

    let enough = (f64::from(dataset.size) * OVERSAMPLE).ceil() as i64;
    loop {
        if store.dataset_candidates(dataset).await? >= enough {
            return Ok(Some(DatasetOutcome::Ready));
        }
        let batch = store.pick_dataset_sessions(dataset, BATCH).await?;
        if batch.is_empty() {
            return Ok(Some(DatasetOutcome::Ready));
        }

        let mut spent = 0.0;
        loop {
            let pass = worker.run_once(ClassifyScope::Sessions(&batch)).await?;
            spent += pass.cost_usd;
            if pass.claimed == 0 {
                break;
            }
        }
        for session in &batch {
            // A session picked is one with a document, and documents are
            // replaced rather than removed, so this is a session deleted since.
            if let Some(document) = store.session_document(&dataset.org_id, session).await? {
                let openings = store
                    .turn_labels(&dataset.org_id, session, &fingerprint, &headers)
                    .await?;
                let candidates = segment(&document, &openings, &signals);
                store
                    .replace_candidates(
                        &dataset.org_id,
                        session,
                        &fingerprint,
                        SEGMENTER_VERSION,
                        &candidates,
                    )
                    .await?;
            }
            store.session_segmented(dataset, session).await?;
        }
        if !store.renew_dataset(dataset, spent).await? {
            return Ok(None);
        }
    }
}
