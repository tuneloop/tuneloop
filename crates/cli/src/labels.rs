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
//! - `definitions`: each signal's description and its values' descriptions,
//!   which the segmenter asks the mining model with, so its task types mean
//!   what the classifier's do under this question;
//! - `sessions`: each session's turns, by the request that opened them, with
//!   their labels or `null` ([`Store::turn_labels`]): a turn's last
//!   classification, which for a turn short of data may be a re-run on one of
//!   its continuations ([`crate::classify::Worker::recheck`]);
//! - `spent_usd`, `labelled`, `failed`: what labelling them did;
//! - `routes`, only with `--drafts`: each turn's list under each draft, by
//!   draft id, as the gateway would route it ([`routes`]). A study compares
//!   each candidate's lists with its baseline's (the base routing's draft, or
//!   a one-model baseline's model) to find the sessions its rule touches
//!   (docs/studies.md). A draft that won't load against the published
//!   configuration is refused before anything is labelled.
//!
//! Or `{"refused": reason}` when the organization can't be labelled for: no
//! published configuration, no classifier, or one that won't build. With no
//! sessions it only states the question, and asks the model nothing.
//!
//! **Imported sessions too** (docs/local-session-import.md). A session the
//! control plane imported from a transcript has no requests to claim, so its
//! turns are the ones its document declares, keyed by the id it names each
//! by (the turn's first message's), and each is read as a captured opener is
//! and asked the same question ([`crate::classify::Worker::label_imported`]).
//! A turn short of data stays as its opener was answered: there are no
//! continuations to re-run it on.
//!
//! **One run per organization at a time** ([`Store::lock_classifier`]), from
//! the sweep that hands back rows a previous run left `running` until its
//! last answer is written, so the sweep never takes rows another run -- a
//! second mining worker, or `router classify` -- is mid-flight on.
//!
//! **The control plane's analysis loop** runs it on one session once it has
//! been idle for half an hour, with three flags, and reads each turn's
//! `task_type` off `sessions`. A study runs it with none, which asks and
//! prints what it always did.
//!
//! - `--main-thread`: the developer's own turns alone (captured `turn_kind`
//!   or imported `turnKind` `user`). A subagent's is neither asked about,
//!   re-run, nor printed.
//! - `--keep-answers`: no turn any question already answered is asked
//!   again, so a republished question costs nothing on turns already
//!   labelled; a turn is printed with its latest answer under any question
//!   ([`Answers::Any`]). `fingerprint` is still the current question's. A
//!   turn this question answered short of data is still re-run.
//! - `--no-wait`: when another run holds the organization's classifier,
//!   `{"busy": reason}` and nothing labelled, rather than waiting for it
//!   ([`Store::try_lock_classifier`]): a study's labelling can take an hour,
//!   and the loop can come back later.

use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use tuneloop_core::blob::AnyBlobStore;
use tuneloop_core::config::{self, Config, Opener};
use tuneloop_core::recheck::Recheck;
use tuneloop_core::routing::Routing;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::signal::{Labels, Method, Signals};
use tuneloop_core::store::{Answers, ClassifyScope, Snapshot, Store};

use crate::classify::{Asking, Pass};
use crate::http;

/// What `--no-wait` prints, labelling nothing, when another run holds the
/// organization's classifier.
const BUSY: &str = "another run is labelling this organization";

/// Each session's turns, by the request that opened them, with their labels.
type SessionLabels = BTreeMap<String, BTreeMap<String, Option<Labels>>>;

/// Each session's turns, by the request that opened them, with the models of
/// the list each draft's routing picks for it, by draft id.
type Routes = BTreeMap<String, BTreeMap<String, BTreeMap<String, Vec<String>>>>;

// Each is one of the command's own flags, passed through as they came.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    store: Arc<Store>,
    blobs: Arc<AnyBlobStore>,
    config_key: ConfigKey,
    org_id: &str,
    sessions: &[String],
    drafts: &[String],
    asking: Asking,
    no_wait: bool,
) -> Result<()> {
    let answer = label(
        &store,
        &blobs,
        &config_key,
        org_id,
        sessions,
        drafts,
        asking,
        no_wait,
    )
    .await?;
    println!("{answer}");
    Ok(())
}

/// The drafts asked for, each built as the gateway serves it
/// ([`tuneloop_core::store::RoutingDraft::build`]) against the published
/// configuration: its signals and its registry. `Err` is the reason to refuse.
async fn built_drafts(
    store: &Store,
    snapshot: &Snapshot,
    config: &Config,
    config_key: &ConfigKey,
    ids: &[String],
) -> Result<Result<Vec<(String, Routing)>, String>> {
    let rows = store.routing_drafts_of(&snapshot.org_id, ids).await?;
    if let Some(missing) = ids.iter().find(|id| !rows.iter().any(|r| &r.id == *id)) {
        return Ok(Err(format!(
            "the organization has no routing draft `{missing}`"
        )));
    }
    // The same opener the gateway reads a snapshot with (`build_worker`).
    let open: Opener<'_> = &config::snapshot_opener(config_key, &snapshot.org_id);
    let providers = match config.clone().resolve(open) {
        Ok(providers) => providers,
        Err(e) => return Ok(Err(format!("its providers will not load: {e}"))),
    };
    let registry = match config.registry(providers) {
        Ok(registry) => registry,
        Err(e) => return Ok(Err(format!("its providers will not load: {e}"))),
    };
    let signals = config.signals();
    let mut built = Vec::with_capacity(ids.len());
    for id in ids {
        let row = rows.iter().find(|r| &r.id == id).expect("checked above");
        match row.build(&signals, &registry) {
            Ok(routing) => built.push((id.clone(), routing)),
            Err(e) => {
                return Ok(Err(format!(
                    "routing draft `{id}` will not load against the published configuration: {e}"
                )))
            }
        }
    }
    Ok(Ok(built))
}

/// Every turn routed by every draft: the models of the list its rules pick
/// for the turn's labels ([`Routing::list_for`]), narrowest match and all.
/// A turn with no labels gets each draft's default, as it would online.
fn routes(drafts: &[(String, Routing)], sessions: &SessionLabels) -> Routes {
    sessions
        .iter()
        .map(|(session, turns)| {
            let turns = turns
                .iter()
                .map(|(request, labels)| {
                    let lists = drafts
                        .iter()
                        .map(|(id, routing)| {
                            let list = routing.list_for(labels.as_ref(), None);
                            (id.clone(), routing.list(list).to_vec())
                        })
                        .collect();
                    (request.clone(), lists)
                })
                .collect();
            (session.clone(), turns)
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn label(
    store: &Arc<Store>,
    blobs: &Arc<AnyBlobStore>,
    config_key: &ConfigKey,
    org_id: &str,
    sessions: &[String],
    drafts: &[String],
    asking: Asking,
    no_wait: bool,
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
    let client = Arc::new(http::Client::from_env()?);
    let worker = match crate::build_worker(&snapshot, config_key, store, &client, blobs) {
        Ok(Some(worker)) => worker,
        Ok(None) => return refused("the organization publishes no classifier"),
        Err(reason) => return refused(&reason),
    };
    // Built before anything is labelled, so a draft that won't load costs no
    // classifier call.
    let routings = if drafts.is_empty() {
        None
    } else {
        match built_drafts(store, &snapshot, &config, config_key, drafts).await? {
            Ok(built) => Some(built),
            Err(reason) => return refused(&reason),
        }
    };

    let mut pass = Pass::default();
    let mut labels = SessionLabels::new();
    if !sessions.is_empty() {
        if no_wait {
            if !store.try_lock_classifier(org_id).await? {
                return Ok(json!({ "busy": BUSY }));
            }
        } else {
            store.lock_classifier(org_id).await?;
        }
        // Rows an interrupted run left claimed, back on the queue so this one
        // can reach them.
        worker.requeue_running().await?;
        let scope = ClassifyScope::Sessions {
            ids: sessions,
            main_thread: asking.main_thread,
        };
        loop {
            let done = worker.run_once(scope, asking.keep_answers).await?;
            if done.claimed == 0 {
                break;
            }
            pass.add(&done);
        }
        // Imported sessions' turns, which have no rows to claim.
        pass.add(&worker.label_imported(sessions, asking).await?);

        // Signals read from a request header: facts about the request, which
        // hold whichever question its turn is asked under.
        let headers: Vec<String> = signals
            .iter()
            .filter(|signal| signal.method == Method::Header)
            .map(|signal| signal.name.clone())
            .collect();

        // A turn short of data, classified again over its continuations at the
        // organization's own schedule.
        if let Some((schedule, short)) = reruns(&config) {
            let done = worker
                .recheck(sessions, &short, &schedule, &headers, asking.main_thread)
                .await?;
            pass.add(&done);
        }
        store.unlock_classifier(org_id).await?;

        let answers = if asking.keep_answers {
            Answers::Any
        } else {
            Answers::Under(worker.fingerprint())
        };
        for session in sessions {
            let turns = match store
                .turn_labels(org_id, session, answers, asking.main_thread, &headers)
                .await
            {
                Ok(turns) => turns,
                // An imported document that won't read declares no turns; the
                // worker said so when it skipped it.
                Err(tuneloop_core::store::StoreError::Document { .. }) => BTreeMap::new(),
                Err(error) => return Err(error.into()),
            };
            labels.insert(session.clone(), turns);
        }
    }
    let routed = routings.map(|built| routes(&built, &labels));
    Ok(render(
        worker.fingerprint(),
        &signals,
        &pass,
        &labels,
        routed.as_ref(),
    ))
}

/// When a turn short of data is classified again, and for which signals: the
/// organization's own schedule, for every `llm` signal it defines. `None`
/// without a classifier, which asks nothing.
///
/// **Every signal, routing or not.** Live routing asks again only while a
/// signal some rule reads is short of data (`Routing::lacks_data`): a signal
/// nothing routes on changes no route. Mining splits tasks on `task_type` and
/// filters datasets on any label, so a label left short is a split missed or
/// a task a filter misses (docs/dataset-builder.md, decision 5).
pub(crate) fn reruns(config: &Config) -> Option<(Recheck, Vec<String>)> {
    let schedule = config.classifier.as_ref()?.recheck;
    let signals = config.signals();
    Some((schedule, signals.llm().map(|s| s.name.clone()).collect()))
}

/// What `router labels` prints when it labelled; with drafts asked for, each
/// turn's lists under them too (`routes`).
fn render(
    fingerprint: &str,
    signals: &Signals,
    pass: &Pass,
    sessions: &SessionLabels,
    routes: Option<&Routes>,
) -> Value {
    let declared: serde_json::Map<String, Value> = signals
        .iter()
        .map(|signal| {
            (
                signal.name.clone(),
                json!(signal.value_names().collect::<Vec<_>>()),
            )
        })
        .collect();
    let definitions: serde_json::Map<String, Value> = signals
        .iter()
        .map(|signal| {
            let values: Vec<Value> = signal
                .values
                .iter()
                .map(|v| json!({ "name": v.name, "description": v.description }))
                .collect();
            (
                signal.name.clone(),
                json!({ "description": signal.description, "values": values }),
            )
        })
        .collect();
    let mut out = json!({
        "fingerprint": fingerprint,
        "signals": declared,
        "definitions": definitions,
        "spent_usd": pass.cost_usd,
        "labelled": pass.labelled,
        "failed": pass.failed,
        "sessions": sessions,
    });
    if let Some(routes) = routes {
        out["routes"] = json!(routes);
    }
    out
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

    /// A published configuration with the seeded signals (`task_type`,
    /// `complexity`), a classifier unless `classifier` is false, and
    /// `routing` with one rule on `task_type` when `routing` is true.
    fn published(classifier: bool, routing: bool) -> Config {
        let mut yaml = "providers: []\n".to_string();
        if classifier {
            yaml.push_str("classifier: {model: anthropic/claude-haiku-4-5}\n");
        }
        if routing {
            yaml.push_str(
                "routing:\n  model_id: tuneloop-auto\n  default: [m]\n  \
                 rules: [{match: {task_type: [coding:review]}, models: [m]}]\n",
            );
        }
        Config::from_yaml(&yaml, "test").unwrap()
    }

    /// Mining asks again for every `llm` signal, not only the ones a rule
    /// reads as live routing does: a task is split on `task_type` and a
    /// dataset filtered on any label, so a label left short of data is a
    /// missed split or a task a filter misses (docs/dataset-builder.md,
    /// decision 5).
    #[test]
    fn a_signal_no_rule_reads_is_asked_again() {
        let (_, short) = reruns(&published(true, true)).expect("a classifier asks again");
        assert_eq!(short, ["task_type", "complexity"]);
    }

    /// An organization that labels without routing has its turns asked
    /// again all the same, at the seeded schedule.
    #[test]
    fn an_organization_without_routing_asks_again() {
        let (schedule, short) = reruns(&published(true, false)).expect("a classifier asks again");
        assert_eq!(schedule, Recheck::default());
        assert_eq!(short, ["task_type", "complexity"]);
    }

    /// With no classifier there is nothing to ask.
    #[test]
    fn without_a_classifier_nothing_is_asked_again() {
        assert!(reruns(&published(false, true)).is_none());
    }

    /// A published configuration's routing, with these rules on `task_type`.
    fn routing_with(rules: &str) -> Routing {
        let yaml = format!(
            "providers: []\nrouting:\n  model_id: tuneloop-auto\n  default: [m]\n  rules: {rules}\n"
        );
        Config::from_yaml(&yaml, "test").unwrap().routing.unwrap()
    }

    fn turn(task_type: &str) -> Option<Labels> {
        Some(Labels::from([(
            "task_type".to_string(),
            task_type.to_string(),
        )]))
    }

    /// A study picks the sessions its rule touches by routing each labelled
    /// turn with each of its drafts (docs/studies.md): every turn gets the
    /// models of the list each draft's own rules pick, narrowest match and
    /// all, and a turn with no labels gets each one's default.
    #[test]
    fn each_turn_is_routed_by_each_draft() {
        let base = routing_with("[{match: {task_type: [coding:review]}, models: [m]}]");
        let draft = routing_with(
            "[{match: {task_type: [coding:review]}, models: [m]}, \
              {match: {task_type: [coding:implement]}, models: [n, m]}]",
        );
        let sessions = SessionLabels::from([(
            "s1".to_string(),
            BTreeMap::from([
                ("r1".to_string(), turn("coding:implement")),
                ("r2".to_string(), None),
                ("r3".to_string(), turn("coding:review")),
            ]),
        )]);
        let drafts = vec![("base".to_string(), base), ("d1".to_string(), draft)];
        let got = routes(&drafts, &sessions);
        let lists = |base: &[&str], d1: &[&str]| {
            BTreeMap::from([
                (
                    "base".to_string(),
                    base.iter().map(|m| m.to_string()).collect(),
                ),
                ("d1".to_string(), d1.iter().map(|m| m.to_string()).collect()),
            ])
        };
        assert_eq!(
            got,
            Routes::from([(
                "s1".to_string(),
                BTreeMap::from([
                    ("r1".to_string(), lists(&["m"], &["n", "m"])),
                    ("r2".to_string(), lists(&["m"], &["m"])),
                    ("r3".to_string(), lists(&["m"], &["m"])),
                ]),
            )])
        );
    }

    /// The routes are a key of their own, printed only when drafts were asked
    /// for: what dataset mining reads (the fixture below) stays as it was.
    #[test]
    fn routes_are_printed_only_when_drafts_are_asked_for() {
        let signals = Signals(vec![signal("task_type", Method::Llm, &["coding:review"])]);
        let pass = Pass::default();
        let sessions = SessionLabels::new();
        assert!(render("fp", &signals, &pass, &sessions, None)
            .get("routes")
            .is_none());
        let routed = Routes::from([("s1".to_string(), BTreeMap::new())]);
        assert_eq!(
            render("fp", &signals, &pass, &sessions, Some(&routed))["routes"],
            serde_json::json!({ "s1": {} })
        );
    }

    /// The mining service's tests read the same file, so a change to what
    /// this prints fails on one side or the other.
    #[test]
    fn what_it_prints_is_what_the_mining_service_reads() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../mining/tests/fixtures/router_labels.json"
        ))
        .unwrap();
        // The segmenter asks the mining model with the question's own
        // definitions, so they are printed beside the values.
        let mut task_type = signal(
            "task_type",
            Method::Llm,
            &["coding:implement", "coding:debug"],
        );
        task_type.description = "the user's goal".into();
        task_type.values[0].description = "new code or changed behavior".into();
        task_type.values[1].description = "why something is broken".into();
        let signals = Signals(vec![
            task_type,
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
        assert_eq!(render("fp_1", &signals, &pass, &sessions, None), fixture);
    }
}
