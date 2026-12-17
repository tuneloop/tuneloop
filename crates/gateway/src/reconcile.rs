//! Bringing what this process holds in line with what the database says.
//!
//! One pass every [`crate::RECONCILE_INTERVAL`], three queries, and a hard rule
//! about what a failure is allowed to change.
//!
//! ## The failure policy, and why it is asymmetric
//!
//! **A refresh fails open; a request fails closed.** Nothing here ever removes
//! a working configuration or a working key because a query did not answer — a
//! database blip must not lock a team out mid-session, and the gateway already
//! holds everything it needs to keep serving. But a *request* presenting a key
//! this process does not hold is refused, and an organization with nothing
//! loaded is refused. The two rules point in opposite directions on purpose:
//! the first is about not making an outage worse, the second is about never
//! serving traffic we cannot account for.
//!
//! The consequence worth stating plainly is that **revocation lags**. A key
//! revoked in the database keeps working until the next successful pass, and if
//! the database is unreachable it keeps working for as long as that lasts.
//! Expiry does not share that lag, because expiry is a fact the key itself
//! carries — see `KeyIdentity::has_expired`.
//!
//! ## Why a snapshot failure is per-organization
//!
//! The whole point of the three states in [`crate::orgs`] is that one tenant's
//! bad publish is one tenant's problem. A snapshot that will not parse, will
//! not decrypt or names a model nobody serves marks *that* organization and
//! leaves every other one alone — and marks it `Stale` rather than `Broken` if
//! it has a previous configuration that still works, so the team on it keeps
//! working while somebody fixes the publish.

use std::collections::{HashMap, HashSet};

use tuneloop_core::config::{self, Opener};
use tuneloop_core::keys::KeyIdentity;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::signal::Signals;
use tuneloop_core::store::{OrgPointer, RoutingDraft, Snapshot, Store, StoreError};
use tuneloop_core::{Config, Registry};

use crate::auth::KeySet;
use crate::capture::now_ms;
use crate::client::TransportClient;
use crate::orgs::{Draft, Drafts, OrgRuntime, OrgState, Orgs};

/// Where a reconcile reads from.
///
/// A trait rather than a bare `&Store` so that the failure matrix below can be
/// tested at all. Every branch here is about *which query failed*, and a
/// Postgres that fails the second of three queries on demand is not a thing a
/// test can arrange.
pub trait ConfigSource {
    async fn org_pointers(&self) -> Result<Vec<OrgPointer>, StoreError>;
    async fn snapshots(&self, pairs: &[(String, i64)]) -> Result<Vec<Snapshot>, StoreError>;
    async fn active_keys(&self) -> Result<Vec<(String, KeyIdentity)>, StoreError>;
    async fn routing_drafts(&self) -> Result<Vec<RoutingDraft>, StoreError>;
}

impl ConfigSource for Store {
    async fn org_pointers(&self) -> Result<Vec<OrgPointer>, StoreError> {
        Store::org_pointers(self).await
    }
    async fn snapshots(&self, pairs: &[(String, i64)]) -> Result<Vec<Snapshot>, StoreError> {
        Store::snapshots(self, pairs).await
    }
    async fn active_keys(&self) -> Result<Vec<(String, KeyIdentity)>, StoreError> {
        Store::active_keys(self).await
    }
    async fn routing_drafts(&self) -> Result<Vec<RoutingDraft>, StoreError> {
        Store::live_routing_drafts(self).await
    }
}

/// What one pass did. Logged, and asserted on by the tests.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    /// Snapshots fetched and successfully compiled into a runtime.
    pub loaded: usize,
    /// Organizations now serving a configuration older than the one they point
    /// at, because the newer one would not load.
    pub stale: usize,
    /// Organizations with nothing servable at all.
    pub broken: usize,
    /// Organizations that no longer exist and were forgotten.
    pub dropped: usize,
    /// How many keys the set now holds, or `None` if the key query failed and
    /// the previous set was kept.
    pub keys: Option<usize>,
    pub pointers_failed: bool,
    pub snapshots_failed: bool,
    /// Routing drafts that would not build against their organization's
    /// configuration on a runtime built this pass, so are not served.
    pub drafts_refused: usize,
    /// The draft query did not answer, so every organization kept the drafts
    /// it had.
    pub drafts_failed: bool,
}

/// One pass: what each organization should be running, what it is running, and
/// which keys reach it.
pub async fn reconcile<S: ConfigSource>(
    source: &S,
    orgs: &Orgs,
    keys: &KeySet,
    config_key: &ConfigKey,
    client: &TransportClient,
) -> Outcome {
    let mut outcome = Outcome::default();

    // The two halves are independent on purpose. A failure fetching
    // configuration must not also stop a revocation taking effect, and a
    // failure fetching keys must not stop a publish landing.
    reconcile_orgs(source, orgs, config_key, client, &mut outcome).await;
    reconcile_keys(source, keys, &mut outcome).await;
    outcome
}

/// Handle held by the HTTP layer to ask the reconcile loop for an immediate
/// pass, without putting `Store` or `ConfigKey` into `AppState`.
#[derive(Clone)]
pub struct ReconcileTrigger {
    tx: tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<()>>,
}

pub type ReconcileReceiver = tokio::sync::mpsc::Receiver<tokio::sync::oneshot::Sender<()>>;

pub fn channel() -> (ReconcileTrigger, ReconcileReceiver) {
    let (tx, rx) = tokio::sync::mpsc::channel(32);
    (ReconcileTrigger { tx }, rx)
}

impl ReconcileTrigger {
    /// Wake the reconcile loop and wait until a pass that began *after* this
    /// call arrived has finished. Returns `false` only when the loop has shut
    /// down.
    pub async fn now(&self) -> bool {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        if self.tx.send(done_tx).await.is_err() {
            return false;
        }
        done_rx.await.is_ok()
    }
}

/// Run the periodic + on-demand reconcile loop until `rx` closes.
///
/// Waiters drained *before* a pass starts were all queued after their callers'
/// database writes committed, so that pass sees every one of their writes and
/// answers them all together. A waiter arriving *while* the pass is running may
/// have committed after `org_pointers` or `active_keys` ran, so it stays in the
/// channel and triggers an immediate follow-up pass on the next iteration.
pub async fn run_loop<S: ConfigSource>(
    source: S,
    orgs: Orgs,
    keys: KeySet,
    config_key: ConfigKey,
    client: TransportClient,
    interval: std::time::Duration,
    mut rx: ReconcileReceiver,
) {
    loop {
        let mut waiters = Vec::new();
        tokio::select! {
            _ = tokio::time::sleep(interval) => {}
            msg = rx.recv() => match msg {
                Some(waiter) => waiters.push(waiter),
                None => break,
            },
        }
        while let Ok(waiter) = rx.try_recv() {
            waiters.push(waiter);
        }
        reconcile(&source, &orgs, &keys, &config_key, &client).await;
        for waiter in waiters {
            let _ = waiter.send(());
        }
    }
}

async fn reconcile_orgs<S: ConfigSource>(
    source: &S,
    orgs: &Orgs,
    config_key: &ConfigKey,
    client: &TransportClient,
    outcome: &mut Outcome,
) {
    let pointers = match source.org_pointers().await {
        Ok(pointers) => pointers,
        Err(error) => {
            // Everything stays exactly as it is. Without this list there is no
            // diff to take, and an empty one would read as "every organization
            // was deleted" -- which would drop every runtime this process holds
            // over a query that timed out.
            tracing::warn!(%error, "could not read organizations; keeping every configuration");
            outcome.pointers_failed = true;
            return;
        }
    };

    // Which organizations still exist. Done before anything is fetched, so an
    // organization deleted in the control plane stops being served on this pass
    // rather than on the one after its snapshot fails to load.
    let live: HashSet<String> = pointers.iter().map(|p| p.org_id.clone()).collect();
    outcome.dropped = orgs.retain(&live);

    // Routing drafts, read on every pass: one appearing or retiring changes
    // what an organization serves without its pointer moving. A failure here
    // fails open like every other refresh, and it must not hold a publish
    // back either -- so with no answer, each organization is built with the
    // drafts it already has.
    let live_drafts: Option<HashMap<String, Vec<RoutingDraft>>> =
        match source.routing_drafts().await {
            Ok(rows) => {
                let mut by_org: HashMap<String, Vec<RoutingDraft>> = HashMap::new();
                for row in rows {
                    by_org.entry(row.org_id.clone()).or_default().push(row);
                }
                for rows in by_org.values_mut() {
                    rows.sort_by(|a, b| a.id.cmp(&b.id));
                }
                Some(by_org)
            }
            Err(error) => {
                tracing::warn!(%error, "could not read routing drafts; keeping the ones loaded");
                outcome.drafts_failed = true;
                None
            }
        };
    let drafts_for = |org_id: &str, current: Option<&std::sync::Arc<OrgRuntime>>| match &live_drafts
    {
        Some(by_org) => by_org.get(org_id).cloned().unwrap_or_default(),
        None => current.map_or_else(Vec::new, |runtime| runtime.drafts.rows().to_vec()),
    };

    // Only what changed. In steady state this is empty and the second query
    // never runs -- which is the property that makes a 30-second poll against a
    // shared database reasonable at all.
    let mut wanted: Vec<(String, i64)> = Vec::new();
    let mut wanted_drafts: HashMap<String, Vec<RoutingDraft>> = HashMap::new();
    for pointer in &pointers {
        match pointer.active_config_version {
            None => {
                // Exists, has published nothing. Not a load failure and not a
                // candidate for `Stale`: an organization whose pointer is null
                // has either never published or has been deliberately
                // unpublished, and in both cases serving something it is no
                // longer pointing at would be serving a decision nobody made.
                if orgs.servable(&pointer.org_id).is_some() || !orgs.holds(&pointer.org_id) {
                    orgs.set(
                        &pointer.org_id,
                        OrgState::Broken {
                            wanted: None,
                            // A whole sentence, because nothing wraps it: see
                            // `Unavailable`'s `Display`.
                            error: "this organization has no published configuration on this \
                                    gateway yet. Publish one and it is picked up within 30 \
                                    seconds"
                                .to_string(),
                        },
                    );
                }
                outcome.broken += 1;
            }
            Some(version) => {
                let current = orgs.servable(&pointer.org_id);
                let drafts = drafts_for(&pointer.org_id, current.as_ref());
                if current
                    .as_ref()
                    .is_some_and(|r| r.version == Some(version) && r.drafts.rows() == drafts)
                {
                    // Already running it. This also covers the rollback case:
                    // an organization held `Stale` on version 3 while pointing
                    // at a broken 4 becomes `Live` again the moment the pointer
                    // goes back to 3, with no fetch and no rebuild.
                    if current.is_some() {
                        orgs.mark_live(&pointer.org_id);
                    }
                    continue;
                }
                // A version to load, or the same version with different
                // drafts: a draft is built against its organization's
                // registry, so either way the runtime is built again. A
                // `Stale` organization's drafts change once its publish loads.
                wanted.push((pointer.org_id.clone(), version));
                wanted_drafts.insert(pointer.org_id.clone(), drafts);
            }
        }
    }

    if wanted.is_empty() {
        return;
    }

    let fetched = match source.snapshots(&wanted).await {
        Ok(fetched) => fetched,
        Err(error) => {
            // Wholesale failure: every `Arc` is kept, and every organization
            // keeps serving whatever it was serving. Nothing is marked, because
            // nothing has been learned about any particular organization.
            tracing::warn!(
                %error,
                wanted = wanted.len(),
                "could not read published configuration; keeping what is loaded"
            );
            outcome.snapshots_failed = true;
            return;
        }
    };

    let mut by_pair: HashMap<(&str, i64), &Snapshot> = HashMap::new();
    for snapshot in &fetched {
        by_pair.insert((snapshot.org_id.as_str(), snapshot.version), snapshot);
    }

    for (org_id, version) in &wanted {
        let drafts = wanted_drafts.remove(org_id).unwrap_or_default();
        let outcome_of = match by_pair.get(&(org_id.as_str(), *version)) {
            Some(snapshot) => build(org_id, *version, snapshot, drafts, config_key, client),
            // The pointer names a version the table does not hold. The
            // composite foreign key makes this impossible to *write*, so it
            // means the row was deleted between the two queries -- rare, and
            // worth saying rather than retrying silently.
            None => Err(format!(
                "version {version} was not found for this organization"
            )),
        };

        match outcome_of {
            Ok(runtime) => {
                let drafts = runtime.drafts.served().len();
                outcome.drafts_refused += runtime.drafts.rows().len() - drafts;
                orgs.set(org_id, OrgState::Live(std::sync::Arc::new(runtime)));
                outcome.loaded += 1;
                tracing::info!(org_id = %org_id, version, drafts, "configuration loaded");
            }
            Err(error) => match orgs.servable(org_id) {
                Some(runtime) => {
                    // Once per *failure*, not once per pass. An organization
                    // whose publish stays broken over a weekend would otherwise
                    // log the identical warning some five thousand times, and
                    // the first one -- the only one anybody needed -- would be
                    // the hardest to find.
                    let already = orgs.stale_since(org_id, Some(*version));
                    match already {
                        None => tracing::warn!(
                            org_id = %org_id,
                            wanted = version,
                            serving = ?runtime.version,
                            %error,
                            "published configuration will not load; serving the previous one"
                        ),
                        Some(since_ms) => tracing::debug!(
                            org_id = %org_id,
                            wanted = version,
                            stale_for_ms = now_ms().saturating_sub(since_ms),
                            "still serving the previous configuration"
                        ),
                    }
                    orgs.set(
                        org_id,
                        OrgState::Stale {
                            runtime,
                            wanted: Some(*version),
                            // Preserved across a repeat, so "stale since" means
                            // when it first went wrong rather than when it was
                            // last looked at.
                            since_ms: already.unwrap_or_else(now_ms),
                        },
                    );
                    outcome.stale += 1;
                }
                None => {
                    tracing::error!(
                        org_id = %org_id,
                        wanted = version,
                        %error,
                        "published configuration will not load and there is nothing to fall back to"
                    );
                    orgs.set(
                        org_id,
                        OrgState::Broken {
                            wanted: Some(*version),
                            error,
                        },
                    );
                    outcome.broken += 1;
                }
            },
        }
    }
}

async fn reconcile_keys<S: ConfigSource>(source: &S, keys: &KeySet, outcome: &mut Outcome) {
    match source.active_keys().await {
        Ok(rows) => {
            keys.replace(rows);
            outcome.keys = Some(keys.len());
        }
        Err(error) => {
            tracing::warn!(%error, "could not refresh gateway keys; keeping the current set");
        }
    }
}

/// One snapshot into something that can serve traffic.
///
/// Every step that can fail is a string rather than a typed error, because
/// there is exactly one consumer: the reason an operator reads next to an
/// organization that is not serving. What distinguishes the failures is the
/// text, not a branch anybody takes.
fn build(
    org_id: &str,
    version: i64,
    snapshot: &Snapshot,
    drafts: Vec<RoutingDraft>,
    config_key: &ConfigKey,
    client: &TransportClient,
) -> Result<OrgRuntime, String> {
    let config = Config::from_json(snapshot.compiled.clone()).map_err(|e| e.to_string())?;

    let open: Opener<'_> = &config::snapshot_opener(config_key, org_id);
    let providers = config.clone().resolve(open).map_err(|e| e.to_string())?;

    let routing = config.routing.clone();
    let registry = config.registry(providers).map_err(|e| e.to_string())?;

    // The same check the file path runs at boot, moved to where a multi-tenant
    // gateway can survive it failing: a tier naming a model nobody serves marks
    // one organization instead of stopping the process.
    config.check_models(&registry).map_err(|e| e.to_string())?;

    let drafts = build_drafts(org_id, drafts, &config.signals(), &registry);

    // Built for anything that routes: the published routing, or a served
    // draft, which routes with this classifier and has none of its own. With
    // neither, nothing would ask it.
    let routes = routing.is_some() || !drafts.served().is_empty();
    let classifier = match &config.classifier {
        Some(configured) if routes => {
            let resolved = registry
                .resolve_for_classifier(&configured.model)
                .map_err(|e| {
                    format!("resolving the classifier model `{}`: {e}", configured.model)
                })?;
            let deadline = std::time::Duration::from_millis(configured.timeout_ms);
            let question = config
                .question()
                .map_err(|e| e.to_string())?
                .expect("a classifier section asks a question");
            let classifier = crate::classifier::Classifier::new(
                client.clone(),
                configured.kind,
                &configured.model,
                &resolved,
                deadline,
                question,
            )
            .map_err(|e| format!("building the classifier: {e}"))?
            .with_recheck(configured.recheck);
            // Resolved here rather than on the first request that needs a
            // label, because the alternative is a developer's ask discovering
            // that the classifier provider has no usable credential -- 900ms of
            // deadline, a fall-through, and nothing anywhere saying why.
            tracing::info!(
                org_id = %org_id,
                model = %classifier.model_id(),
                deadline_ms = configured.timeout_ms,
                "classifier on the request path"
            );
            Some(classifier)
        }
        _ => None,
    };

    Ok(OrgRuntime {
        version: Some(version),
        registry,
        routing,
        classifier,
        drafts,
    })
}

/// Each draft against the configuration it is served with. One that fails is
/// logged and left out: there is no older version of a draft to fall back to,
/// and one bad draft is not a reason to stop serving anything else.
///
/// Logged once per build rather than once per pass, since a build happens
/// only when the snapshot or the drafts change.
fn build_drafts(
    org_id: &str,
    rows: Vec<RoutingDraft>,
    signals: &Signals,
    registry: &Registry,
) -> Drafts {
    let mut served = Vec::new();
    for row in &rows {
        match row.build(signals, registry) {
            Ok(routing) => served.push(Draft {
                id: row.id.clone(),
                key_id: row.key_id.clone(),
                routing,
            }),
            Err(error) => tracing::warn!(
                org_id = %org_id,
                draft = %row.id,
                %error,
                "routing draft will not load against this configuration; not serving it"
            ),
        }
    }
    Drafts::new(rows, served)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tuneloop_core::keys::hash_hex;

    const ORG: &str = "org_alpha";

    /// A source whose every query can be made to fail independently, which is
    /// the only way to test a failure policy written in terms of which query
    /// failed.
    #[derive(Default)]
    struct Faked {
        pointers: Option<Vec<OrgPointer>>,
        snapshots: Vec<Snapshot>,
        keys: Option<Vec<(String, KeyIdentity)>>,
        fail_snapshots: bool,
        drafts: Vec<RoutingDraft>,
        fail_drafts: bool,
        /// How many times the snapshot query ran, to tell a rebuild from a
        /// pass that changed nothing.
        snapshot_reads: std::sync::atomic::AtomicUsize,
    }

    fn failure() -> StoreError {
        // Any `StoreError` will do; the branch under test is which query it
        // came out of, not what it says.
        StoreError::Serialise {
            id: "n/a".into(),
            source: serde_json::from_str::<serde_json::Value>("{").unwrap_err(),
        }
    }

    impl ConfigSource for Faked {
        async fn org_pointers(&self) -> Result<Vec<OrgPointer>, StoreError> {
            self.pointers.clone().ok_or_else(failure)
        }
        async fn snapshots(&self, pairs: &[(String, i64)]) -> Result<Vec<Snapshot>, StoreError> {
            self.snapshot_reads
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if self.fail_snapshots {
                return Err(failure());
            }
            Ok(self
                .snapshots
                .iter()
                .filter(|s| {
                    pairs
                        .iter()
                        .any(|(org, version)| org == &s.org_id && *version == s.version)
                })
                .cloned()
                .collect())
        }
        async fn active_keys(&self) -> Result<Vec<(String, KeyIdentity)>, StoreError> {
            self.keys.clone().ok_or_else(failure)
        }
        async fn routing_drafts(&self) -> Result<Vec<RoutingDraft>, StoreError> {
            if self.fail_drafts {
                return Err(failure());
            }
            Ok(self.drafts.clone())
        }
    }

    fn key() -> ConfigKey {
        ConfigKey::from_hex(
            "0000000000000000000000000000000000000000000000000000000000000001",
            1,
        )
        .expect("a test key")
    }

    /// A snapshot naming one provider, with its credential sealed for `org_id`.
    fn snapshot(org_id: &str, version: i64, model: &str) -> Snapshot {
        snapshot_of(org_id, version, &[model])
    }

    /// The same, with the provider serving every model in `models`.
    fn snapshot_of(org_id: &str, version: i64, models: &[&str]) -> Snapshot {
        let sealed = key().seal("test-credential", org_id).expect("seals");
        Snapshot {
            org_id: org_id.to_string(),
            version,
            compiled: serde_json::json!({
                "providers": [{
                    "id": "anthropic",
                    "wire": "anthropic_messages",
                    "base_url": "https://api.anthropic.com",
                    "credential": { "kind": "api_key", "key": sealed },
                    "models": models,
                }]
            }),
        }
    }

    const MINING_KEY: &str = "k_mining";

    /// A draft of `ORG`'s on the Mining key, routing everything to `models`,
    /// shaped as the control plane writes one: served as `<model_id>-<id>`,
    /// ranked, and with subscription-first off.
    fn draft(id: &str, models: &[&str]) -> RoutingDraft {
        let ranks: serde_json::Map<String, serde_json::Value> = models
            .iter()
            .map(|model| (model.to_string(), serde_json::json!(25.0)))
            .collect();
        RoutingDraft {
            org_id: ORG.to_string(),
            id: id.to_string(),
            key_id: MINING_KEY.to_string(),
            routing: serde_json::json!({
                "model_id": format!("tuneloop-auto-{id}"),
                "default": models,
                "rank_prices": ranks,
                "use_subscription_models_first": false,
            }),
        }
    }

    /// The ids of the drafts `ORG` is serving, sorted.
    fn served_drafts(orgs: &Orgs) -> Vec<String> {
        let runtime = orgs.runtime(ORG).expect("serving");
        let mut ids: Vec<String> = runtime
            .drafts
            .served()
            .iter()
            .map(|d| d.id.clone())
            .collect();
        ids.sort();
        ids
    }

    fn reads(source: &Faked) -> usize {
        source
            .snapshot_reads
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    fn pointer(org_id: &str, version: Option<i64>) -> OrgPointer {
        OrgPointer {
            org_id: org_id.to_string(),
            active_config_version: version,
        }
    }

    fn identity(org_id: &str) -> (String, KeyIdentity) {
        (
            hash_hex("tl_sk_test"),
            KeyIdentity {
                org_id: org_id.to_string(),
                key_id: "k_test".into(),
                prefix: "tl_sk_test".into(),
                expires_at_ms: None,
            },
        )
    }

    async fn pass(source: &Faked, orgs: &Orgs, keys: &KeySet) -> Outcome {
        reconcile(source, orgs, keys, &key(), &crate::client::build()).await
    }

    #[tokio::test]
    async fn a_published_snapshot_becomes_something_that_can_serve() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 1);
        assert_eq!(outcome.keys, Some(1));

        let runtime = orgs.runtime(ORG).expect("serving");
        assert_eq!(runtime.version, Some(1));
        assert_eq!(runtime.registry.advertised_models(), vec!["claude-opus-5"]);
    }

    /// A snapshot compiled from typed providers carries `aliases:`, and loads
    /// namespaced: the bare name reaches the model only through its alias.
    #[tokio::test]
    async fn a_snapshot_with_aliases_loads_namespaced() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut namespaced = snapshot(ORG, 1, "claude-opus-5");
        namespaced.compiled["aliases"] = serde_json::json!([
            { "id": "opus", "options": [{ "model": "anthropic/claude-opus-5" }] },
        ]);
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![namespaced],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        assert_eq!(pass(&source, &orgs, &keys).await.loaded, 1);

        let runtime = orgs.runtime(ORG).expect("serving");
        assert_eq!(
            runtime.registry.advertised_models(),
            vec!["anthropic/claude-opus-5", "opus"]
        );
        let resolved = runtime
            .registry
            .resolve("opus", config::Wire::AnthropicMessages)
            .expect("the alias resolves");
        assert_eq!(resolved.upstream_model, "claude-opus-5");
    }

    #[tokio::test]
    async fn a_second_pass_that_changes_nothing_fetches_nothing() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&source, &orgs, &keys).await;

        // The steady state, and the reason a 30-second poll against a shared
        // database is affordable: the expensive query is not made at all.
        let stopped = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: Vec::new(),
            keys: Some(vec![identity(ORG)]),
            fail_snapshots: true,
            ..Default::default()
        };
        let outcome = pass(&stopped, &orgs, &keys).await;
        assert!(
            !outcome.snapshots_failed,
            "nothing changed, so the snapshot query should never have been made"
        );
        assert_eq!(outcome.loaded, 0);
        assert!(orgs.runtime(ORG).is_ok());
    }

    #[tokio::test]
    async fn a_snapshot_that_will_not_load_leaves_the_previous_one_serving() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;

        let mut broken = snapshot(ORG, 2, "claude-opus-5");
        broken.compiled = serde_json::json!({ "providers": "not a list" });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            snapshots: vec![broken],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.stale, 1);
        assert_eq!(outcome.broken, 0);
        let runtime = orgs
            .runtime(ORG)
            .expect("a bad publish must not stop traffic");
        assert_eq!(runtime.version, Some(1), "still the one that worked");
    }

    #[tokio::test]
    async fn rolling_the_pointer_back_recovers_without_a_fetch() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut broken = snapshot(ORG, 2, "claude-opus-5");
        broken.compiled = serde_json::json!({ "providers": "not a list" });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5"), broken],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&source, &orgs, &keys).await;

        let forward = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            snapshots: source.snapshots.clone(),
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        assert_eq!(pass(&forward, &orgs, &keys).await.stale, 1);
        assert_eq!(orgs.counts().stale, 1);

        // The rollback drill: put the pointer back and the organization is Live
        // again on the configuration it never stopped serving.
        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 0, "nothing had to be fetched");
        assert_eq!(orgs.counts().stale, 0);
        assert_eq!(orgs.counts().live, 1);
    }

    #[tokio::test]
    async fn a_first_publish_that_will_not_load_leaves_nothing_to_serve() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut broken = snapshot(ORG, 1, "claude-opus-5");
        broken.compiled = serde_json::json!({ "providers": [] });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![broken],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.broken, 1);
        assert_eq!(outcome.stale, 0);
        assert!(orgs.runtime(ORG).is_err());
    }

    #[tokio::test]
    async fn an_organization_that_has_published_nothing_is_refusable_not_absent() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, None)]),
            keys: Some(Vec::new()),
            ..Default::default()
        };

        assert_eq!(pass(&source, &orgs, &keys).await.broken, 1);
        // Present and refusing, rather than missing. The extractor's answer is
        // the same either way today; the log line and `/healthz` are not.
        assert_eq!(orgs.counts().broken, 1);
    }

    #[tokio::test]
    async fn one_organizations_bad_publish_is_not_another_organizations_problem() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut broken = snapshot("org_beta", 1, "glm-5.3");
        broken.compiled = serde_json::json!({ "providers": [] });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1)), pointer("org_beta", Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5"), broken],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 1);
        assert_eq!(outcome.broken, 1);
        assert!(orgs.runtime(ORG).is_ok(), "alpha published something valid");
        assert!(orgs.runtime("org_beta").is_err());
    }

    #[tokio::test]
    async fn a_credential_sealed_for_another_organization_does_not_open() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        // Sealed for beta, published under alpha's id. The AAD is the whole
        // defence against a row being lifted between tenants.
        let mut stolen = snapshot("org_beta", 1, "claude-opus-5");
        stolen.org_id = ORG.to_string();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![stolen],
            keys: Some(Vec::new()),
            ..Default::default()
        };

        assert_eq!(pass(&source, &orgs, &keys).await.broken, 1);
        assert!(orgs.runtime(ORG).is_err());
    }

    #[tokio::test]
    async fn a_snapshot_naming_an_environment_variable_will_not_even_parse() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut env_named = snapshot(ORG, 1, "claude-opus-5");
        env_named.compiled = serde_json::json!({
            "providers": [{
                "id": "anthropic",
                "wire": "anthropic_messages",
                "base_url": "https://api.anthropic.com",
                "api_key_env": "ANTHROPIC_API_KEY",
                "models": ["claude-opus-5"],
            }]
        });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![env_named],
            keys: Some(Vec::new()),
            ..Default::default()
        };

        // R5 deleted the fields that could name a variable, so this is now
        // refused one step earlier and more bluntly: `Provider` denies unknown
        // fields, so the snapshot does not parse at all. That is the stronger
        // form of the guarantee — there is no longer a document the opener can
        // be handed that would read this process's environment — and the
        // refusal still names the field, which is what an operator needs.
        assert_eq!(pass(&source, &orgs, &keys).await.broken, 1);
        let error = orgs.runtime(ORG).expect_err("refused");
        assert!(
            error.to_string().contains("api_key_env"),
            "the reason has to name what was refused: {error}"
        );
    }

    #[tokio::test]
    async fn a_deleted_organization_stops_being_served() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&source, &orgs, &keys).await;

        let gone = Faked {
            pointers: Some(Vec::new()),
            keys: Some(Vec::new()),
            ..Default::default()
        };
        let outcome = pass(&gone, &orgs, &keys).await;
        assert_eq!(outcome.dropped, 1);
        assert_eq!(orgs.len(), 0);
    }

    // --- routing drafts (docs/internal/draft-routing-configs.md) ---------------------

    #[tokio::test]
    async fn a_live_draft_is_built_beside_the_published_configuration() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot_of(ORG, 1, &["claude-opus-5", "claude-haiku-4-5"])],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![draft("x7k2m9qd", &["claude-haiku-4-5"])],
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 1);
        assert_eq!(outcome.drafts_refused, 0);
        assert_eq!(served_drafts(&orgs), ["x7k2m9qd"]);
        let runtime = orgs.runtime(ORG).expect("serving");
        let built = &runtime.drafts.served()[0];
        assert_eq!(built.key_id, MINING_KEY);
        assert_eq!(built.routing.model_id, "tuneloop-auto-x7k2m9qd");
        assert_eq!(built.routing.default, ["claude-haiku-4-5"]);
    }

    /// A draft has no signals of its own: its rules are checked against, and
    /// later matched on, the organization's.
    #[tokio::test]
    async fn a_draft_is_checked_against_the_organizations_signals() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut declared = snapshot_of(ORG, 1, &["claude-opus-5", "claude-haiku-4-5"]);
        declared.compiled["signals"] = serde_json::json!([{ "name": "repo", "method": "header" }]);
        let mut on_repo = draft("r3p0r3p0", &["claude-opus-5"]);
        on_repo.routing["rules"] = serde_json::json!([
            { "match": { "repo": ["acme/web"] }, "models": ["claude-haiku-4-5"] },
        ]);
        on_repo.routing["rank_prices"]["claude-haiku-4-5"] = serde_json::json!(5.0);
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![declared],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![on_repo],
            ..Default::default()
        };

        pass(&source, &orgs, &keys).await;
        assert_eq!(
            served_drafts(&orgs),
            ["r3p0r3p0"],
            "`repo` is not a seed signal, so only the organization's list knows it"
        );
    }

    /// A draft routes with the organization's classifier, so a configuration
    /// that classifies routes through drafts alone gets one: without it a
    /// draft's rule on an `llm` signal never fires, and every candidate in a
    /// study lands on its default list. With nothing routing at all, still
    /// none, since nothing would ask.
    #[tokio::test]
    async fn a_classifier_is_built_when_only_drafts_route() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut classifying = snapshot_of(ORG, 1, &["claude-opus-5", "claude-haiku-4-5"]);
        classifying.compiled["classifier"] = serde_json::json!({ "model": "claude-haiku-4-5" });

        let unrouted = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![classifying.clone()],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        assert_eq!(pass(&unrouted, &orgs, &keys).await.loaded, 1);
        assert!(orgs.runtime(ORG).unwrap().classifier.is_none());

        let drafted = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![classifying],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![draft("x7k2m9qd", &["claude-opus-5"])],
            ..Default::default()
        };
        pass(&drafted, &orgs, &keys).await;
        assert_eq!(served_drafts(&orgs), ["x7k2m9qd"]);
        assert!(
            orgs.runtime(ORG).unwrap().classifier.is_some(),
            "the draft asks the organization's classifier"
        );
    }

    #[tokio::test]
    async fn a_draft_that_will_not_build_is_refused_alone() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let mut subscription_first = draft("subfirst", &["claude-opus-5"]);
        subscription_first.routing["use_subscription_models_first"] = serde_json::json!(true);
        let mut misnamed = draft("misname1", &["claude-opus-5"]);
        misnamed.routing["model_id"] = serde_json::json!("tuneloop-auto-someoneelse");
        let mut collides = draft("collide1", &["claude-opus-5"]);
        collides.routing["model_id"] = serde_json::json!("claude-opus-5-collide1");
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot_of(
                ORG,
                1,
                &[
                    "claude-opus-5",
                    "claude-haiku-4-5",
                    "claude-opus-5-collide1",
                ],
            )],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![
                draft("good0001", &["claude-opus-5"]),
                // Names a model the organization does not serve.
                draft("glm00001", &["glm-5.3"]),
                // Unranked: compile wrote no price for it.
                RoutingDraft {
                    routing: serde_json::json!({
                        "model_id": "tuneloop-auto-unranked",
                        "default": ["claude-opus-5"],
                    }),
                    ..draft("unranked", &[])
                },
                // Would climb to the Mining key owner's subscription.
                subscription_first,
                // Served as something other than its own id.
                misnamed,
                // Served as an id a provider already serves.
                collides,
                // A list with nothing in it, which only `check` refuses.
                draft("empty001", &[]),
                // Not a routing block at all.
                RoutingDraft {
                    routing: serde_json::json!({ "tiers": [] }),
                    ..draft("garbage1", &[])
                },
            ],
            ..Default::default()
        };

        let outcome = pass(&source, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 1, "a bad draft is not a bad publish");
        assert_eq!(outcome.drafts_refused, 7);
        assert_eq!(served_drafts(&orgs), ["good0001"]);
    }

    #[tokio::test]
    async fn a_draft_on_an_unchanged_version_is_picked_up_and_retired() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let before = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&before, &orgs, &keys).await;
        assert!(served_drafts(&orgs).is_empty());

        let made = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![draft("x7k2m9qd", &["claude-opus-5"])],
            ..Default::default()
        };
        let outcome = pass(&made, &orgs, &keys).await;
        assert_eq!(
            outcome.loaded, 1,
            "rebuilt with the draft, on the same version"
        );
        assert_eq!(served_drafts(&orgs), ["x7k2m9qd"]);
        assert_eq!(orgs.runtime(ORG).unwrap().version, Some(1));

        // Steady state again: the same drafts and the same version fetch
        // nothing, a refused draft included -- it was seen, so it is not new.
        let both = || {
            vec![
                draft("x7k2m9qd", &["claude-opus-5"]),
                draft("glm00001", &["glm-5.3"]),
            ]
        };
        let refused = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            drafts: both(),
            ..Default::default()
        };
        assert_eq!(pass(&refused, &orgs, &keys).await.drafts_refused, 1);
        let unchanged = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            keys: Some(vec![identity(ORG)]),
            fail_snapshots: true,
            drafts: both(),
            ..Default::default()
        };
        let outcome = pass(&unchanged, &orgs, &keys).await;
        assert_eq!(
            reads(&unchanged),
            0,
            "nothing changed, so nothing is fetched"
        );
        assert!(!outcome.snapshots_failed);
        assert_eq!(served_drafts(&orgs), ["x7k2m9qd"]);

        let retired = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&retired, &orgs, &keys).await;
        assert!(
            served_drafts(&orgs).is_empty(),
            "a retired draft stops being served"
        );
    }

    /// A publish that drops a model a draft names orphans the draft. It is
    /// refused against the new registry, and the publish still lands.
    #[tokio::test]
    async fn a_publish_rebuilds_every_draft_against_the_new_registry() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let drafts = vec![
            draft("onhaiku1", &["claude-haiku-4-5"]),
            draft("onopus01", &["claude-opus-5"]),
        ];
        let first = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot_of(ORG, 1, &["claude-opus-5", "claude-haiku-4-5"])],
            keys: Some(vec![identity(ORG)]),
            drafts: drafts.clone(),
            ..Default::default()
        };
        pass(&first, &orgs, &keys).await;
        assert_eq!(served_drafts(&orgs), ["onhaiku1", "onopus01"]);

        let dropped = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            snapshots: vec![snapshot(ORG, 2, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            drafts,
            ..Default::default()
        };
        let outcome = pass(&dropped, &orgs, &keys).await;
        assert_eq!(outcome.loaded, 1);
        assert_eq!(outcome.drafts_refused, 1);
        assert_eq!(orgs.runtime(ORG).unwrap().version, Some(2));
        assert_eq!(served_drafts(&orgs), ["onopus01"]);
    }

    /// A failed draft query is a refresh failing, so it fails open: every
    /// organization keeps the drafts it has, and a publish that lands on the
    /// same pass is built with them.
    #[tokio::test]
    async fn a_failed_draft_query_keeps_every_draft_and_lets_a_publish_land() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let first = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            drafts: vec![draft("x7k2m9qd", &["claude-opus-5"])],
            ..Default::default()
        };
        pass(&first, &orgs, &keys).await;

        let down = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            keys: Some(vec![identity(ORG)]),
            fail_drafts: true,
            fail_snapshots: true,
            ..Default::default()
        };
        let outcome = pass(&down, &orgs, &keys).await;
        assert!(outcome.drafts_failed);
        assert_eq!(reads(&down), 0, "not knowing the drafts is not a change");
        assert_eq!(served_drafts(&orgs), ["x7k2m9qd"]);

        let published = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            snapshots: vec![snapshot(ORG, 2, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            fail_drafts: true,
            ..Default::default()
        };
        let outcome = pass(&published, &orgs, &keys).await;
        assert_eq!(
            outcome.loaded, 1,
            "the draft query must not hold a publish back"
        );
        assert_eq!(orgs.runtime(ORG).unwrap().version, Some(2));
        assert_eq!(
            served_drafts(&orgs),
            ["x7k2m9qd"],
            "carried onto the new version"
        );
    }

    // --- the failure matrix ------------------------------------------------

    #[tokio::test]
    async fn a_failed_pointer_query_changes_nothing_at_all() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;

        let down = Faked {
            pointers: None,
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        let outcome = pass(&down, &orgs, &keys).await;

        assert!(outcome.pointers_failed);
        assert_eq!(outcome.dropped, 0, "an empty answer is not 'all deleted'");
        assert!(
            orgs.runtime(ORG).is_ok(),
            "a database blip must not stop a team working"
        );
    }

    #[tokio::test]
    async fn a_failed_snapshot_query_keeps_every_running_configuration() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;

        let down = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            keys: Some(vec![identity(ORG)]),
            fail_snapshots: true,
            ..Default::default()
        };
        let outcome = pass(&down, &orgs, &keys).await;

        assert!(outcome.snapshots_failed);
        assert_eq!(
            outcome.stale, 0,
            "nothing was learned about this organization, so it must not be marked"
        );
        let runtime = orgs.runtime(ORG).expect("still serving");
        assert_eq!(runtime.version, Some(1));
    }

    #[tokio::test]
    async fn a_failed_key_query_keeps_the_keys_that_were_working() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;
        assert!(keys.identify("tl_sk_test").is_some());

        let down = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            keys: None,
            ..Default::default()
        };
        let outcome = pass(&down, &orgs, &keys).await;

        assert_eq!(outcome.keys, None);
        assert!(
            keys.identify("tl_sk_test").is_some(),
            "dropping the set on a failed query locks every developer out at once"
        );
    }

    #[tokio::test]
    async fn a_configuration_failure_does_not_stop_a_revocation() {
        // The two halves are independent, and this is why it matters: a tenant
        // whose publish is broken must still have a revoked key stop working.
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;

        let revoked = Faked {
            pointers: None,
            keys: Some(Vec::new()),
            ..Default::default()
        };
        let outcome = pass(&revoked, &orgs, &keys).await;

        assert!(outcome.pointers_failed);
        assert_eq!(outcome.keys, Some(0));
        assert!(keys.identify("tl_sk_test").is_none());
    }

    /// `Arc` sharing, asserted rather than assumed: a `Stale` organization must
    /// hold the *same* runtime it was serving, not a rebuild of it.
    #[tokio::test]
    async fn going_stale_keeps_the_arc_the_requests_in_flight_are_holding() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let good = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(Vec::new()),
            ..Default::default()
        };
        pass(&good, &orgs, &keys).await;
        let before = orgs.runtime(ORG).expect("serving");

        let mut broken = snapshot(ORG, 2, "claude-opus-5");
        broken.compiled = serde_json::json!({ "providers": [] });
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(2))]),
            snapshots: vec![broken],
            keys: Some(Vec::new()),
            ..Default::default()
        };
        pass(&source, &orgs, &keys).await;
        let after = orgs.runtime(ORG).expect("still serving");

        assert!(Arc::ptr_eq(&before, &after));
    }

    #[tokio::test]
    async fn triggering_the_loop_runs_a_pass_without_waiting_out_the_interval() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };
        let (trigger, rx) = channel();
        let task = tokio::spawn(run_loop(
            source,
            orgs.clone(),
            keys.clone(),
            key(),
            crate::client::build(),
            std::time::Duration::from_secs(3600),
            rx,
        ));

        let ok = tokio::time::timeout(std::time::Duration::from_secs(2), trigger.now())
            .await
            .expect("returns promptly instead of sleeping an hour");
        assert!(ok, "reconcile loop answered");
        assert!(orgs.runtime(ORG).is_ok(), "snapshot is live immediately");
        assert!(
            keys.identify("tl_sk_test").is_some(),
            "key is live immediately"
        );

        drop(trigger);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(1), task).await;
    }

    /// A caller whose database commit finished while a pass was already in
    /// flight must not be answered by that earlier pass, which queried Postgres
    /// before the commit. Its waiter stays queued for a follow-up pass.
    #[tokio::test]
    async fn a_trigger_arriving_mid_pass_waits_for_a_fresh_pass_after_it() {
        struct Gated {
            state: std::sync::Mutex<Faked>,
            entered_first: tokio::sync::Notify,
            release_first: tokio::sync::Notify,
            passes: std::sync::atomic::AtomicUsize,
        }
        impl ConfigSource for Arc<Gated> {
            async fn org_pointers(&self) -> Result<Vec<OrgPointer>, StoreError> {
                let n = self
                    .passes
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let res = self
                    .state
                    .lock()
                    .unwrap()
                    .pointers
                    .clone()
                    .ok_or_else(failure);
                if n == 0 {
                    // Read pointers BEFORE the caller mutates state, then pause.
                    self.entered_first.notify_one();
                    self.release_first.notified().await;
                }
                res
            }
            async fn snapshots(
                &self,
                pairs: &[(String, i64)],
            ) -> Result<Vec<Snapshot>, StoreError> {
                let snapshots = self.state.lock().unwrap().snapshots.clone();
                Ok(snapshots
                    .into_iter()
                    .filter(|s| pairs.iter().any(|(o, v)| o == &s.org_id && *v == s.version))
                    .collect())
            }
            async fn active_keys(&self) -> Result<Vec<(String, KeyIdentity)>, StoreError> {
                self.state.lock().unwrap().keys.clone().ok_or_else(failure)
            }
            async fn routing_drafts(&self) -> Result<Vec<RoutingDraft>, StoreError> {
                Ok(self.state.lock().unwrap().drafts.clone())
            }
        }

        let gated = Arc::new(Gated {
            state: std::sync::Mutex::new(Faked {
                pointers: Some(Vec::new()),
                snapshots: Vec::new(),
                keys: Some(Vec::new()),
                ..Default::default()
            }),
            entered_first: tokio::sync::Notify::new(),
            release_first: tokio::sync::Notify::new(),
            passes: std::sync::atomic::AtomicUsize::new(0),
        });
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let (trigger, rx) = channel();
        let loop_task = tokio::spawn(run_loop(
            gated.clone(),
            orgs.clone(),
            keys.clone(),
            key(),
            crate::client::build(),
            std::time::Duration::from_secs(3600),
            rx,
        ));

        let t1 = trigger.clone();
        let first_call = tokio::spawn(async move { t1.now().await });
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            gated.entered_first.notified(),
        )
        .await
        .expect("first pass started");

        // Commit new state while pass 1 has already read the empty pointers,
        // then ask for a reconcile before pass 1 finishes.
        {
            let mut st = gated.state.lock().unwrap();
            st.pointers = Some(vec![pointer(ORG, Some(1))]);
            st.snapshots = vec![snapshot(ORG, 1, "claude-opus-5")];
            st.keys = Some(vec![identity(ORG)]);
        }
        let t2 = trigger.clone();
        let second_call = tokio::spawn(async move { t2.now().await });
        tokio::task::yield_now().await;

        gated.release_first.notify_one();
        assert!(first_call.await.unwrap());
        assert!(second_call.await.unwrap());
        assert!(
            orgs.runtime(ORG).is_ok(),
            "second caller only returned once a pass started after its commit finished"
        );
        assert!(keys.identify("tl_sk_test").is_some());

        drop(trigger);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(1), loop_task).await;
    }
}
