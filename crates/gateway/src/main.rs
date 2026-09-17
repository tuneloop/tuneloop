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
mod reconcile;
mod shadow;
mod translate;

use std::sync::Arc;

use anyhow::Context;
use tuneloop_core::blob::{AnyBlobStore, LocalFs, S3BlobStore};
use tuneloop_core::cache::{LocalTable, PrefixTable};
use tuneloop_core::cache_redis::RedisTable;
use tuneloop_core::health::LocalHealth;
use tuneloop_core::keys::KeyIdentity;
use tuneloop_core::pin::{LocalPins, PinTable};
use tuneloop_core::pin_redis::RedisPins;
use tuneloop_core::sealed::{ConfigKey, CONFIG_KEY_ENV};
use tuneloop_core::store::Store;
use tuneloop_core::writer::Writer;

/// The organization the `ROUTER_API_KEYS` shim's keys belong to.
///
/// **Not a single-tenant mode and not a fallback.** Nothing reaches for it as a
/// default; it is the organization a key supplied by the environment says it
/// is, and if no organization by that id has published a configuration then
/// those keys get the same 503 as any other key naming an organization this
/// gateway cannot serve.
///
/// The literal is `self-hosted` because every pin and cache entry already on the
/// cluster was keyed with that string. A deployment crossing this cutover
/// creates an organization with exactly this id, publishes its configuration,
/// and its existing keys keep working against warm caches and live pins. Choosing
/// a prettier id would orphan every pin and cold-start every prefix.
///
/// Deleted with the rest of the shim in R5.
const BOOTSTRAP_TENANT: &str = "self-hosted";
const DEFAULT_BIND: &str = "127.0.0.1:4318";
const DEFAULT_SPOOL_DIR: &str = "spool";
const DEFAULT_BLOB_DIR: &str = "blobs";
const DRAIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);
/// How long a publish or a revocation takes to reach this process.
const RECONCILE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "tuneloop_gateway=info,warn".into()),
        )
        .init();

    client::install_crypto_provider();

    // Both required, and the process will not start without them.
    //
    // Configuration and keys live in Postgres, and `org_id` -- which every pin,
    // cache and health key is built from and which every captured request
    // carries -- has no source but the key-to-organization map. A gateway that
    // started without a database would have nothing to serve and no way to say
    // whose traffic it was not serving, so it says so here instead of answering
    // 503 to everything.
    //
    // **The spool does not go away.** It is still the durable buffer in front of
    // the writer, and a Postgres outage *while running* still degrades to
    // spooling rather than dropping traces. What goes away is the database-less
    // start. The cost is real and worth naming: an outage at boot is now fatal
    // where it used to degrade.
    let database_url = std::env::var("DATABASE_URL").context(
        "DATABASE_URL is required. Configuration and gateway keys live in Postgres; \
         a gateway with no database has nothing to serve and no way to say whose \
         traffic it is refusing",
    )?;
    let config_key = ConfigKey::from_env().with_context(|| {
        format!(
            "{CONFIG_KEY_ENV} is required: published provider credentials are sealed with it, \
             and without it every organization's configuration would fail to load"
        )
    })?;

    let store = Store::connect(&database_url)
        .await
        .context("connecting to postgres")?;

    let client = client::build();
    let orgs = orgs::Orgs::default();
    let keys = auth::KeySet::default();
    let env_keys = env_key_identities();

    // The first pass runs before the listener binds, so a gateway that comes up
    // healthy is one that has configuration. Its failures are not fatal, though:
    // an organization that cannot load is refused per-organization, and that is
    // as true of the first pass as of every one after it.
    let first = reconcile::reconcile(&store, &orgs, &keys, &config_key, &client, &env_keys).await;
    if first.pointers_failed {
        anyhow::bail!(
            "could not read organizations from {database_url_redacted}. The gateway needs its \
             configuration to start; a database that goes away later degrades instead",
            database_url_redacted = "the configured database"
        );
    }
    tracing::info!(
        orgs = orgs.len(),
        loaded = first.loaded,
        broken = first.broken,
        keys = keys.len(),
        "configuration loaded"
    );

    // Warm a TLS session to every upstream any organization configures. Per-org
    // now, and deduplicated, because two tenants pointing at the same provider
    // should cost one handshake rather than two.
    client::prewarm(&client, &orgs.base_urls()).await;

    let prefix_table = open_prefix_table().await?;
    let pin_table = open_pin_table().await?;

    let spool_dir =
        std::env::var("ROUTER_SPOOL_DIR").unwrap_or_else(|_| DEFAULT_SPOOL_DIR.to_string());
    let health = Arc::new(LocalHealth::new());
    let (capture, _writer) = capture::start(
        &spool_dir,
        prefix_table.clone(),
        pin_table.clone(),
        health.clone(),
    )
    .with_context(|| format!("opening the capture spool at {spool_dir}"))?;

    // One pass every interval, for as long as the process runs. A publish or a
    // revocation reaches this gateway here and nowhere else.
    {
        let store = Store::connect(&database_url)
            .await
            .context("connecting to postgres for the reconcile loop")?;
        let orgs = orgs.clone();
        let keys = keys.clone();
        let client = client.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(RECONCILE_INTERVAL).await;
                reconcile::reconcile(&store, &orgs, &keys, &config_key, &client, &env_keys).await;
            }
        });
    }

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
                // The checkpoint did not advance past the failure, so the next
                // pass retries it. Nothing is lost meanwhile.
                Err(error) => tracing::error!(%error, "drain failed; will retry"),
            }
            tokio::time::sleep(DRAIN_INTERVAL).await;
        }
    });

    let state = app::AppState {
        orgs,
        // The same table the capture task holds. The two halves of the pin are
        // split across the request boundary: the request path reads it, where
        // the decision is acted on, and the capture task writes and refreshes
        // it, which is where §8 requires the write to be -- after a dispatch
        // that actually succeeded.
        pins: pin_table,
        // And the same prefix table, split the same way.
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

    // No `bail!` on an empty key set, and that is the zero-organization
    // behaviour rather than an oversight. A gateway nobody has signed up on yet
    // holds no keys, `identify` returns `None`, and the extractor's existing 401
    // answers everything -- which is exactly right, and needs no code.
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
