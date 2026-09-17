//! Gateway entrypoint.

mod app;
mod auth;
mod bedrock;
mod capture;
mod classifier;
mod client;
mod error;
mod forward;
mod headers;
mod orgs;
mod shadow;
mod translate;

use std::sync::Arc;

use anyhow::{bail, Context};
use tuneloop_core::blob::{AnyBlobStore, LocalFs, S3BlobStore};
use tuneloop_core::cache::{LocalTable, PrefixTable};
use tuneloop_core::cache_redis::RedisTable;
use tuneloop_core::constants::DEFAULT_HEALTH_COOLDOWN_MS;
use tuneloop_core::health::LocalHealth;
use tuneloop_core::keys::KeyIdentity;
use tuneloop_core::pin::{LocalPins, PinTable};
use tuneloop_core::pin_redis::RedisPins;
use tuneloop_core::store::Store;
use tuneloop_core::writer::Writer;
use tuneloop_core::{Config, Registry};

const DEFAULT_CONFIG_PATH: &str = "router.config.yaml";
/// The organization this gateway's traffic belongs to, until a gateway key can
/// name one.
///
/// **Not a single-tenant mode and not a fallback.** Nothing reads it as a
/// default: it is set here, once, and threaded by argument into every pin,
/// cache and health key from there, which is what lets R3 replace this one
/// binding with a per-key lookup and change nothing else. A self-hosted
/// deployment is one organization, not an exemption from having one.
///
/// The literal is `self-hosted` because every pin and cache entry already on
/// the cluster was keyed with that string. Changing the value would be a
/// correct but gratuitous cold start: every live pin orphaned and every warm
/// prefix re-read as cold, for a milestone whose whole claim is that it changes
/// no behaviour. R4 replaces it with real org ids, and *that* cutover is worth
/// paying for once.
const BOOTSTRAP_TENANT: &str = "self-hosted";
const DEFAULT_BIND: &str = "127.0.0.1:4318";
const DEFAULT_SPOOL_DIR: &str = "spool";
const DEFAULT_BLOB_DIR: &str = "blobs";
const DRAIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);
const KEY_REFRESH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "tuneloop_gateway=info,warn".into()),
        )
        .init();

    client::install_crypto_provider();

    let config_path =
        std::env::var("ROUTER_CONFIG").unwrap_or_else(|_| DEFAULT_CONFIG_PATH.to_string());
    let config = Config::load(&config_path).with_context(|| format!("loading {config_path}"))?;
    // `resolve` consumes the config and hands back providers, and the model ids
    // it names cannot be checked until those providers are a registry. So the
    // config outlives the call, at the cost of one clone per process start.
    let providers = config
        .clone()
        .resolve(&tuneloop_core::config::env_opener)
        .context("resolving provider credentials")?;

    for provider in &providers {
        tracing::info!(
            id = %provider.id,
            wire = %provider.wire,
            transport = %provider.transport,
            base_url = %provider.base_url,
            "provider configured"
        );
    }

    let base_urls: Vec<String> = providers.iter().map(|p| p.base_url.clone()).collect();
    let routing = config.routing.clone();
    let registry = Registry::build(providers)
        .context("building the model registry")?
        // Advertised, never resolvable: `proxy` replaces the id with a real
        // model before the registry is asked. See `Registry::advertising`.
        .advertising(routing.as_ref().map(|r| r.model_id.clone()));

    // Every model id the config names, checked against the registry that would
    // have to serve it -- `classifier:` and every tier under `routing:`. A tier
    // naming a model nobody serves stops the process here, rather than 404ing
    // the first developer who sends `tuneloop-auto`.
    config
        .check_models(&registry)
        .context("checking the model ids this config names")?;

    match &routing {
        Some(routing) => tracing::info!(
            model_id = %routing.model_id,
            default_tier = %routing.default_tier,
            tiers = routing.tiers.len(),
            "routing configured"
        ),
        None => tracing::info!("no `routing:` section: every request is served the model it names"),
    }

    let client = client::build();
    client::prewarm(&client, &base_urls).await;

    // The request-path classifier, built only when this gateway does both. A
    // `classifier:` section alone belongs to the offline worker and must not
    // start failing a gateway that never routes; `routing:` alone is R3's
    // behaviour, where every decision is the default tier and no call is made.
    //
    // Resolved here rather than on the first request that needs a label,
    // because the alternative is a developer's ask discovering that the
    // classifier provider has no usable credential — 900ms of deadline, a
    // fall-through, and nothing anywhere saying why.
    let classifier = match (&routing, &config.classifier) {
        (Some(_), Some(configured)) => {
            let resolved = registry
                .resolve(
                    &configured.model,
                    tuneloop_core::config::Wire::AnthropicMessages,
                )
                .with_context(|| {
                    format!("resolving the classifier model `{}`", configured.model)
                })?;
            let deadline = std::time::Duration::from_millis(configured.timeout_ms);
            let classifier =
                classifier::Classifier::new(client.clone(), &configured.model, &resolved, deadline)
                    .context("building the request-path classifier")?;
            tracing::info!(
                model = %classifier.model_id(),
                deadline_ms = configured.timeout_ms,
                "classifier on the request path"
            );
            Some(classifier)
        }
        (Some(_), None) => {
            tracing::info!(
                "no `classifier:` section: routed turns take the default tier without a label"
            );
            None
        }
        (None, _) => None,
    };

    // Keys come from the database when there is one, with ROUTER_API_KEYS as an
    // additive escape hatch for CI and first boot. Refusing to start with none
    // is deliberate: an unauthenticated proxy holding provider credentials is
    // worse than a proxy that will not boot.
    let env_keys = env_key_identities();
    let keys = auth::KeySet::default();
    keys.replace(env_keys.clone());

    let prefix_table = open_prefix_table().await?;
    let pin_table = open_pin_table().await?;

    let spool_dir =
        std::env::var("ROUTER_SPOOL_DIR").unwrap_or_else(|_| DEFAULT_SPOOL_DIR.to_string());
    let health = Arc::new(LocalHealth::new());
    // A gateway with no `routing:` section never reads the memo, so the value
    // it would have read is immaterial -- but taking the configured one here
    // keeps the number an operator sets and the number the writer uses the same
    // one, rather than two that agree until someone edits the file.
    let cooldown_ms = routing
        .as_ref()
        .map_or(DEFAULT_HEALTH_COOLDOWN_MS, |routing| {
            routing.health_cooldown_ms
        });
    let (capture, _writer) = capture::start(
        &spool_dir,
        prefix_table.clone(),
        pin_table.clone(),
        health.clone(),
        cooldown_ms,
    )
    .with_context(|| format!("opening the capture spool at {spool_dir}"))?;

    // The writer is optional. Without a database the gateway still captures
    // everything -- the spool is the durable store, and Postgres is the
    // queryable projection of it.
    match std::env::var("DATABASE_URL") {
        Ok(url) => {
            let store = Store::connect(&url)
                .await
                .context("connecting to postgres")?;

            // The keys the database holds, refreshed on a timer so a
            // revocation takes effect without a restart.
            refresh_keys(&store, &keys, &env_keys).await;
            tracing::info!(keys = keys.len(), "gateway keys loaded");

            let key_store = Store::connect(&url)
                .await
                .context("connecting to postgres for key refresh")?;
            let key_set = keys.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(KEY_REFRESH_INTERVAL).await;
                    refresh_keys(&key_store, &key_set, &env_keys).await;
                }
            });

            let blobs = open_blob_store().await?;
            let mut writer = Writer::new(&spool_dir, blobs, store);
            tokio::spawn(async move {
                loop {
                    match writer.drain_once().await {
                        Ok(report) if report.read > 0 => tracing::info!(
                            read = report.read,
                            written = report.written,
                            duplicates = report.duplicates,
                            "drained"
                        ),
                        Ok(_) => {}
                        // The checkpoint did not advance past the failure, so
                        // the next pass retries it. Nothing is lost meanwhile.
                        Err(error) => tracing::error!(%error, "drain failed; will retry"),
                    }
                    tokio::time::sleep(DRAIN_INTERVAL).await;
                }
            });
        }
        Err(_) => tracing::info!("DATABASE_URL unset: capturing to the spool only"),
    }

    if keys.is_empty() {
        bail!(
            "no gateway keys. Run `router keys create --name <name> --org <org>`, or set \
             ROUTER_API_KEYS \
             to one or more comma-separated keys"
        );
    }

    // One organization, holding what the configuration file resolved to.
    //
    // The multi-tenant data path is fully live from here: the extractor
    // resolves a key to an org and an org to this runtime, every pin, cache and
    // health key is scoped by what it found, and the only thing that is
    // single-tenant about any of it is that this map has one entry. R4 fills it
    // from published snapshots and changes nothing else.
    //
    // `version: None` because there is no published version -- an operator
    // edited a file. See `OrgRuntime::version`.
    let orgs = orgs::Orgs::of_one(
        BOOTSTRAP_TENANT,
        orgs::OrgRuntime {
            version: None,
            registry,
            routing,
            classifier,
        },
    );

    let state = app::AppState {
        orgs,
        // The same table the capture task holds. R3 splits the two halves of
        // the pin across the request boundary: the request path reads it, where
        // the decision is acted on, and the capture task writes and refreshes
        // it, which is where §8 requires the write to be -- after a dispatch
        // that actually succeeded.
        pins: pin_table,
        // And the same prefix table, split the same way. The capture task
        // writes an entry from `message_start`; R5 makes the request path a
        // reader of it, because §2 prices a downgrade against the incumbent's
        // live cache and cannot ask that question after the fact.
        prefixes: prefix_table,
        client,
        keys,
        capture: Some(capture),
        // In-process, and shared with the capture task the same way -- but for
        // the opposite reason to the two tables above. Those are shared because
        // they must outlive the pod; this one is deliberately not, because a
        // handful of model ids and an expiry each is not worth a round trip on
        // the path §4 guards most jealously. See `tier-fallback.md` §3.12.
        health,
    };

    tracing::info!(orgs = state.orgs.len(), keys = state.keys.len(), "serving");

    let bind = std::env::var("ROUTER_BIND").unwrap_or_else(|_| DEFAULT_BIND.to_string());
    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .with_context(|| format!("binding {bind}"))?;

    tracing::info!(%bind, "tuneloop-router listening");
    axum::serve(listener, app::router(state))
        .await
        .context("serving")?;
    Ok(())
}

/// `REDIS_URL` selects the shared prefix table; otherwise this pod's own.
///
/// The asymmetry between the two failure cases is deliberate. **Unset** is a
/// choice — local development and single-pod deployments have nothing to share
/// state with, and an in-process table is exactly right there. **Set and
/// unreachable** is a broken deployment, and it is one whose symptom would
/// otherwise be silent: every pod would answer from its own table, warmth would
/// be right about 1/N of the time, and the only visible effect would be a
/// savings figure quietly worse than the one that was measured. So it stops the
/// process, the way a provider credential that was named and not supplied does.
///
/// A connection that drops *later* is not this function's business: it degrades
/// to a logged warning per observation, because a Redis blip must not take a
/// developer's session with it. See `shadow::RoutingShadow::decide`.
async fn open_prefix_table() -> anyhow::Result<Arc<dyn PrefixTable>> {
    match std::env::var("REDIS_URL") {
        Ok(url) => {
            let table = RedisTable::connect(&url).await.with_context(|| {
                "connecting to redis for the cache prefix table. REDIS_URL is set, so this \
                 gateway is part of a replica set that has to share prefix state; unset it to \
                 run on a per-pod table instead"
            })?;
            // Never the URL: it carries the password.
            tracing::info!("prefix table: redis");
            Ok(Arc::new(table))
        }
        Err(_) => {
            tracing::info!(
                "REDIS_URL unset: prefix table is per-pod. Correct for one gateway; with \
                 replicas, cache warmth is right about 1/N of the time"
            );
            Ok(Arc::new(LocalTable::default()))
        }
    }
}

/// `REDIS_URL` selects the shared pin table; otherwise this pod's own.
///
/// The same switch as [`open_prefix_table`], on the same variable and with the
/// same two failure cases, because the two tables share a Redis and a
/// deployment that has one has both. Kept as a separate function rather than
/// folded in so that a per-pod fallback stays legible: a shared *prefix* table
/// with a per-pod *pin* table would be a silent mess, and this is where anyone
/// tempted to configure them apart has to come first.
///
/// The asymmetry is worse here than for the prefix table, which is worth saying
/// plainly. A per-pod prefix table misprices a switch; a per-pod pin table
/// re-decides mid-conversation, because a continuation landing on a pod that
/// did not serve the turn's opening finds no pin at all.
async fn open_pin_table() -> anyhow::Result<Arc<dyn PinTable>> {
    match std::env::var("REDIS_URL") {
        Ok(url) => {
            let pins = RedisPins::connect(&url).await.with_context(|| {
                "connecting to redis for the routing pin table. REDIS_URL is set, so this \
                 gateway is part of a replica set that has to share routing state; unset it to \
                 run on a per-pod table instead"
            })?;
            // Never the URL: it carries the password.
            tracing::info!("pin table: redis");
            Ok(Arc::new(pins))
        }
        Err(_) => {
            tracing::info!(
                "REDIS_URL unset: pin table is per-pod. Correct for one gateway; with replicas, \
                 a continuation landing on another pod finds no decision and re-decides"
            );
            Ok(Arc::new(LocalPins::new()))
        }
    }
}

/// `BLOB_S3_BUCKET` selects S3; otherwise the local filesystem.
async fn open_blob_store() -> anyhow::Result<AnyBlobStore> {
    match std::env::var("BLOB_S3_BUCKET") {
        Ok(bucket) => {
            let prefix = std::env::var("BLOB_S3_PREFIX").unwrap_or_else(|_| "blobs".to_string());
            tracing::info!(%bucket, %prefix, "blob store: s3");
            Ok(AnyBlobStore::S3(S3BlobStore::new(bucket, prefix).await))
        }
        Err(_) => {
            let dir =
                std::env::var("ROUTER_BLOB_DIR").unwrap_or_else(|_| DEFAULT_BLOB_DIR.to_string());
            tracing::info!(path = %dir, "blob store: local filesystem");
            Ok(AnyBlobStore::Local(LocalFs::open(&dir).with_context(
                || format!("opening the blob store at {dir}"),
            )?))
        }
    }
}

/// The keys `ROUTER_API_KEYS` names, as identities belonging to the bootstrap
/// organization.
///
/// This is the second half of the same shim as the YAML config file: a
/// deployment configured by a file and an environment variable has one
/// organization, and this is where that fact is written down. A key from the
/// database names its own org and does not come through here.
///
/// The `key_id` is synthetic because there is no row to take one from. It is
/// shaped to be recognisable in a log line as what it is -- a key the
/// environment supplied, not one anybody minted or can revoke without a
/// redeploy.
fn env_key_identities() -> Vec<(String, KeyIdentity)> {
    std::env::var("ROUTER_API_KEYS")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(|key| {
            let prefix = tuneloop_core::keys::prefix_of(key);
            (
                tuneloop_core::keys::hash_hex(key),
                KeyIdentity {
                    org_id: BOOTSTRAP_TENANT.to_string(),
                    key_id: format!("env_{prefix}"),
                    prefix,
                    // The environment cannot express one, and a key that lives
                    // in a deployment's secret expires when it is removed from
                    // there.
                    expires_at_ms: None,
                },
            )
        })
        .collect()
}

/// Pull the active keys from the database, keeping any supplied by the
/// environment. A failed refresh leaves the previous set in place: a database
/// blip must not lock every developer out mid-session.
///
/// The environment's keys are chained *first*, so that a database row wins a
/// collision -- collecting into a map keeps the last value for a repeated key.
/// A key present in both is one the control plane knows about, and the org it
/// names there is the real answer; the shim's bootstrap org is a stand-in for
/// not knowing.
async fn refresh_keys(store: &Store, keys: &auth::KeySet, env_keys: &[(String, KeyIdentity)]) {
    match store.active_keys().await {
        Ok(rows) => keys.replace(env_keys.iter().cloned().chain(rows)),
        Err(error) => {
            tracing::warn!(%error, "could not refresh gateway keys; keeping the current set")
        }
    }
}
