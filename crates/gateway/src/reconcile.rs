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

use tuneloop_core::config::{self, CredentialRef, Opener};
use tuneloop_core::keys::KeyIdentity;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::store::{OrgPointer, Snapshot, Store, StoreError};
use tuneloop_core::{Config, Registry};

use crate::auth::KeySet;
use crate::capture::now_ms;
use crate::client::TransportClient;
use crate::orgs::{OrgRuntime, OrgState, Orgs};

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
}

/// One pass: what each organization should be running, what it is running, and
/// which keys reach it.
pub async fn reconcile<S: ConfigSource>(
    source: &S,
    orgs: &Orgs,
    keys: &KeySet,
    config_key: &ConfigKey,
    client: &TransportClient,
    env_keys: &[(String, KeyIdentity)],
) -> Outcome {
    let mut outcome = Outcome::default();

    // The two halves are independent on purpose. A failure fetching
    // configuration must not also stop a revocation taking effect, and a
    // failure fetching keys must not stop a publish landing.
    reconcile_orgs(source, orgs, config_key, client, &mut outcome).await;
    reconcile_keys(source, keys, env_keys, &mut outcome).await;
    outcome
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

    // Only what changed. In steady state this is empty and the second query
    // never runs -- which is the property that makes a 30-second poll against a
    // shared database reasonable at all.
    let mut wanted: Vec<(String, i64)> = Vec::new();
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
                if current.as_ref().is_some_and(|r| r.version == Some(version)) {
                    // Already running it. This also covers the rollback case:
                    // an organization held `Stale` on version 3 while pointing
                    // at a broken 4 becomes `Live` again the moment the pointer
                    // goes back to 3, with no fetch and no rebuild.
                    if current.is_some() {
                        orgs.mark_live(&pointer.org_id);
                    }
                    continue;
                }
                wanted.push((pointer.org_id.clone(), version));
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
        let outcome_of = match by_pair.get(&(org_id.as_str(), *version)) {
            Some(snapshot) => build(org_id, *version, snapshot, config_key, client),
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
                orgs.set(org_id, OrgState::Live(std::sync::Arc::new(runtime)));
                outcome.loaded += 1;
                tracing::info!(org_id = %org_id, version, "configuration loaded");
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

async fn reconcile_keys<S: ConfigSource>(
    source: &S,
    keys: &KeySet,
    env_keys: &[(String, KeyIdentity)],
    outcome: &mut Outcome,
) {
    match source.active_keys().await {
        Ok(rows) => {
            keys.replace(env_keys.iter().cloned().chain(rows));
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
    config_key: &ConfigKey,
    client: &TransportClient,
) -> Result<OrgRuntime, String> {
    let config = Config::from_json(snapshot.compiled.clone()).map_err(|e| e.to_string())?;

    let open: Opener<'_> = &|reference| snapshot_opener(org_id, config_key, reference);
    let providers = config.clone().resolve(open).map_err(|e| e.to_string())?;

    let routing = config.routing.clone();
    let registry = Registry::build(providers)
        .map_err(|e| e.to_string())?
        .advertising(routing.as_ref().map(|r| r.model_id.clone()));

    // The same check the file path runs at boot, moved to where a multi-tenant
    // gateway can survive it failing: a tier naming a model nobody serves marks
    // one organization instead of stopping the process.
    config.check_models(&registry).map_err(|e| e.to_string())?;

    let classifier = match (&routing, &config.classifier) {
        (Some(_), Some(configured)) => {
            let resolved = registry
                .resolve(&configured.model, config::Wire::AnthropicMessages)
                .map_err(|e| {
                    format!("resolving the classifier model `{}`: {e}", configured.model)
                })?;
            let deadline = std::time::Duration::from_millis(configured.timeout_ms);
            let classifier = crate::classifier::Classifier::new(
                client.clone(),
                &configured.model,
                &resolved,
                deadline,
            )
            .map_err(|e| format!("building the classifier: {e}"))?;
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
    })
}

/// Opens sealed material, and **refuses a named environment variable**.
///
/// This is a security boundary, not a format preference. The `*_env` fields
/// survive on `Provider` as a shim for the configuration *file*, and honouring
/// them here would let any tenant publish `api_key_env: ANTHROPIC_API_KEY` and
/// have the gateway hand them whatever its own process environment holds. One
/// organization's publish must never be able to read another's credential, or
/// the platform's.
fn snapshot_opener(
    org_id: &str,
    config_key: &ConfigKey,
    reference: CredentialRef<'_>,
) -> Result<String, config::OpenError> {
    match reference {
        // The AAD is the organization id, so a row lifted from one tenant and
        // dropped into another's snapshot does not open.
        CredentialRef::Sealed(sealed) => config_key
            .open(sealed, org_id)
            .map_err(|e| config::OpenError::Failed(e.to_string())),
        CredentialRef::Env(var) => Err(config::OpenError::Failed(format!(
            "this provider names the environment variable `{var}`. A published configuration \
             must carry a sealed credential; naming a variable would read the gateway's own \
             environment, which belongs to no organization"
        ))),
    }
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
                    "models": [model],
                }]
            }),
        }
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
        reconcile(source, orgs, keys, &key(), &crate::client::build(), &[]).await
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
            fail_snapshots: true,
            ..Faked {
                pointers: Some(vec![pointer(ORG, Some(1))]),
                snapshots: Vec::new(),
                keys: Some(vec![identity(ORG)]),
                fail_snapshots: true,
            }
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
            ..Faked {
                pointers: None,
                snapshots: source.snapshots.clone(),
                keys: Some(vec![identity(ORG)]),
                fail_snapshots: false,
            }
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
    async fn a_snapshot_naming_an_environment_variable_is_refused() {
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

        // Not a format complaint. A tenant who could name a variable could name
        // the platform's own, and be handed it.
        assert_eq!(pass(&source, &orgs, &keys).await.broken, 1);
        let error = orgs.runtime(ORG).expect_err("refused");
        assert!(
            error.to_string().contains("ANTHROPIC_API_KEY"),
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

    #[tokio::test]
    async fn the_environment_shim_survives_a_refresh() {
        let orgs = Orgs::default();
        let keys = KeySet::default();
        let env = vec![(
            hash_hex("tl_sk_from_env"),
            KeyIdentity {
                org_id: ORG.to_string(),
                key_id: "env_tl_sk_from_e".into(),
                prefix: "tl_sk_from_e".into(),
                expires_at_ms: None,
            },
        )];
        let source = Faked {
            pointers: Some(vec![pointer(ORG, Some(1))]),
            snapshots: vec![snapshot(ORG, 1, "claude-opus-5")],
            keys: Some(vec![identity(ORG)]),
            ..Default::default()
        };

        reconcile(&source, &orgs, &keys, &key(), &crate::client::build(), &env).await;
        assert!(keys.identify("tl_sk_from_env").is_some());
        assert!(keys.identify("tl_sk_test").is_some());
    }

    #[test]
    fn the_snapshot_opener_refuses_material_it_cannot_authenticate() {
        let config_key = key();
        let sealed = config_key.seal("secret", ORG).expect("seals");

        assert_eq!(
            snapshot_opener(ORG, &config_key, CredentialRef::Sealed(&sealed)),
            Ok("secret".to_string())
        );
        assert!(
            snapshot_opener("org_beta", &config_key, CredentialRef::Sealed(&sealed)).is_err(),
            "the organization id is the AAD; another org's must not open it"
        );

        // `Failed`, never `Absent`. `optional` tolerates a credential that was
        // never set and must never tolerate one that is set and will not open.
        let Err(config::OpenError::Failed(_)) =
            snapshot_opener("org_beta", &config_key, CredentialRef::Sealed(&sealed))
        else {
            panic!("a credential that will not open is a deployment fault, not an absence");
        };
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
}
