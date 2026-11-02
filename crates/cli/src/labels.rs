//! `router labels`: an organization's sessions labelled with its own
//! classifier, for task mining (docs/session-analytics.md, E7), and the labels
//! printed.
//!
//! The mining service (`mining/`) segments a dataset's sessions into tasks on
//! the labels the organization's published question gives their turns, so
//! that a task's slice is the one live routing would put it in. The classifier
//! is the gateway's -- its question, prompt, turn reading, model and sealed
//! credential -- so mining asks this command rather than keeping a second copy
//! of it that could drift without anything failing.
//!
//! It prints one JSON object ([`render`]; `mining/tests/fixtures/
//! router_labels.json` pins it for both sides):
//!
//! - `fingerprint`: the question the labels answer;
//! - `signals`: each signal's declared values, in order (none for a header's),
//!   which a task's majority breaks ties by;
//! - `sessions`: each session's turns, by the request that opened them, with
//!   their labels or `null` ([`Store::turn_labels`]): a turn's last
//!   classification, which for a turn short of data may be a re-run on one of
//!   its continuations ([`crate::classify::Worker::recheck`]);
//! - `spent_usd`, `labelled`, `failed`: what labelling them did.
//!
//! Or `{"refused": reason}` when the organization can't be labelled for: no
//! published configuration, no classifier, or one that won't build. With no
//! sessions it only states the question, and asks the model nothing.
//!
//! **One run per organization at a time** ([`Store::lock_classifier`]), from
//! the sweep that hands back rows a previous run left `running` until its
//! last answer is written, so the sweep never takes rows another run -- a
//! second mining worker, or `router classify` -- is mid-flight on.

use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use tuneloop_core::blob::AnyBlobStore;
use tuneloop_core::config::Config;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::signal::{Labels, Method, Signals};
use tuneloop_core::store::{ClassifyScope, Store};

use crate::classify::Pass;
use crate::http;

/// Each session's turns, by the request that opened them, with their labels.
type SessionLabels = BTreeMap<String, BTreeMap<String, Option<Labels>>>;

pub async fn run(
    store: Arc<Store>,
    blobs: Arc<AnyBlobStore>,
    config_key: ConfigKey,
    org_id: &str,
    sessions: &[String],
) -> Result<()> {
    let answer = label(&store, &blobs, &config_key, org_id, sessions).await?;
    println!("{answer}");
    Ok(())
}

async fn label(
    store: &Arc<Store>,
    blobs: &Arc<AnyBlobStore>,
    config_key: &ConfigKey,
    org_id: &str,
    sessions: &[String],
) -> Result<Value> {
    let refused = |reason: &str| Ok(json!({ "refused": reason }));
    // The organization's published question, model and credential: the
    // classifier its routing would label these turns with.
    let version = store
        .org_pointers()
        .await?
        .into_iter()
        .find(|p| p.org_id == org_id)
        .and_then(|p| p.active_config_version);
    let Some(version) = version else {
        return refused("the organization has published no configuration");
    };
    let snapshot = store
        .snapshots(&[(org_id.to_string(), version)])
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("version {version} is published but not stored"))?;
    let config = Config::from_json(snapshot.compiled.clone())
        .map_err(|e| anyhow!("its published configuration does not read: {e}"))?;
    let signals = config.signals();
    let client = Arc::new(http::Client::new());
    let worker = match crate::build_worker(&snapshot, config_key, store, &client, blobs) {
        Ok(Some(worker)) => worker,
        Ok(None) => return refused("the organization publishes no classifier"),
        Err(reason) => return refused(&reason),
    };

    let mut pass = Pass::default();
    let mut labels = SessionLabels::new();
    if !sessions.is_empty() {
        store.lock_classifier(org_id).await?;
        // Rows an interrupted run left claimed, back on the queue so this one
        // can reach them.
        worker.requeue_running().await?;
        loop {
            let done = worker.run_once(ClassifyScope::Sessions(sessions)).await?;
            if done.claimed == 0 {
                break;
            }
            pass.claimed += done.claimed;
            pass.labelled += done.labelled;
            pass.failed += done.failed;
            pass.cost_usd += done.cost_usd;
        }

        // Signals read from a request header: facts about the request, which
        // hold whichever question its turn is asked under.
        let headers: Vec<String> = signals
            .iter()
            .filter(|signal| signal.method == Method::Header)
            .map(|signal| signal.name.clone())
            .collect();

        // A turn short of data, classified again over its continuations at the
        // organization's own schedule, as its routing would: a dataset slices
        // where live routing does. No `recheck:`, no re-runs, there or here.
        let schedule = config.classifier.as_ref().and_then(|c| c.recheck);
        if let (Some(schedule), Some(routing)) = (schedule, config.routing.as_ref()) {
            let done = worker
                .recheck(sessions, routing, &schedule, &headers)
                .await?;
            pass.claimed += done.claimed;
            pass.labelled += done.labelled;
            pass.failed += done.failed;
            pass.cost_usd += done.cost_usd;
        }
        store.unlock_classifier(org_id).await?;

        for session in sessions {
            let turns = store
                .turn_labels(org_id, session, worker.fingerprint(), &headers)
                .await?;
            labels.insert(session.clone(), turns);
        }
    }
    Ok(render(worker.fingerprint(), &signals, &pass, &labels))
}

/// What `router labels` prints when it labelled.
fn render(fingerprint: &str, signals: &Signals, pass: &Pass, sessions: &SessionLabels) -> Value {
    let declared: serde_json::Map<String, Value> = signals
        .iter()
        .map(|signal| {
            (
                signal.name.clone(),
                json!(signal.value_names().collect::<Vec<_>>()),
            )
        })
        .collect();
    json!({
        "fingerprint": fingerprint,
        "signals": declared,
        "spent_usd": pass.cost_usd,
        "labelled": pass.labelled,
        "failed": pass.failed,
        "sessions": sessions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tuneloop_core::signal::{Signal, SignalValue};

    fn signal(name: &str, method: Method, values: &[&str]) -> Signal {
        Signal {
            name: name.into(),
            method,
            description: String::new(),
            values: values
                .iter()
                .map(|v| SignalValue {
                    name: v.to_string(),
                    description: String::new(),
                })
                .collect(),
        }
    }

    /// The mining service's tests read the same file, so a change to what
    /// this prints fails on one side or the other.
    #[test]
    fn what_it_prints_is_what_the_mining_service_reads() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../mining/tests/fixtures/router_labels.json"
        ))
        .unwrap();
        let signals = Signals(vec![
            signal(
                "task_type",
                Method::Llm,
                &["coding:implement", "coding:debug"],
            ),
            signal("complexity", Method::Llm, &["trivial", "routine"]),
            signal("repo", Method::Header, &[]),
        ]);
        let pass = Pass {
            claimed: 3,
            labelled: 2,
            failed: 1,
            cost_usd: 0.25,
        };
        let opened = Labels::from([
            ("repo".to_string(), "acme/api".to_string()),
            ("task_type".to_string(), "coding:implement".to_string()),
        ]);
        let sessions = SessionLabels::from([(
            "s1".to_string(),
            BTreeMap::from([("r1".to_string(), Some(opened)), ("r2".to_string(), None)]),
        )]);
        assert_eq!(render("fp_1", &signals, &pass, &sessions), fixture);
    }
}
