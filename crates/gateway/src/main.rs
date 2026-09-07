//! Gateway entrypoint.

mod app;
mod auth;
mod capture;
mod client;
mod error;
mod forward;
mod headers;

use std::sync::Arc;

use anyhow::{bail, Context};
use tuneloop_core::blob::LocalFs;
use tuneloop_core::store::Store;
use tuneloop_core::writer::Writer;
use tuneloop_core::{Config, Registry};

const DEFAULT_CONFIG_PATH: &str = "router.config.yaml";
const DEFAULT_BIND: &str = "127.0.0.1:4318";
const DEFAULT_SPOOL_DIR: &str = "spool";
const DEFAULT_BLOB_DIR: &str = "blobs";
const DRAIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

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
    let providers = Config::load(&config_path)
        .with_context(|| format!("loading {config_path}"))?
        .resolve(&|name| std::env::var(name).ok())
        .context("resolving provider credentials")?;

    for provider in &providers {
        tracing::info!(
            id = %provider.id,
            upstream = %provider.upstream,
            base_url = %provider.base_url,
            "provider configured"
        );
    }

    let base_urls: Vec<String> = providers.iter().map(|p| p.base_url.clone()).collect();
    let registry = Registry::build(providers).context("building the model registry")?;

    // Keys come from the environment until the `router keys` CLI and its
    // Postgres-backed set land. Refusing to start without one is deliberate:
    // an unauthenticated proxy holding provider credentials is worse than a
    // proxy that will not boot.
    let keys = auth::KeySet::from_raw_keys(
        std::env::var("ROUTER_API_KEYS")
            .unwrap_or_default()
            .split(',')
            .filter(|key| !key.trim().is_empty())
            .collect::<Vec<_>>(),
    );
    if keys.is_empty() {
        bail!("set ROUTER_API_KEYS to one or more comma-separated gateway keys before starting");
    }

    let client = client::build();
    client::prewarm(&client, &base_urls).await;

    let spool_dir =
        std::env::var("ROUTER_SPOOL_DIR").unwrap_or_else(|_| DEFAULT_SPOOL_DIR.to_string());
    let (capture, _writer) = capture::start(&spool_dir)
        .with_context(|| format!("opening the capture spool at {spool_dir}"))?;

    // The writer is optional. Without a database the gateway still captures
    // everything -- the spool is the durable store, and Postgres is the
    // queryable projection of it.
    match std::env::var("DATABASE_URL") {
        Ok(url) => {
            let store = Store::connect(&url)
                .await
                .context("connecting to postgres")?;
            let blob_dir =
                std::env::var("ROUTER_BLOB_DIR").unwrap_or_else(|_| DEFAULT_BLOB_DIR.to_string());
            let blobs = LocalFs::open(&blob_dir)
                .with_context(|| format!("opening the blob store at {blob_dir}"))?;
            let mut writer = Writer::new(&spool_dir, blobs, store);
            tracing::info!(blobs = %blob_dir, "draining the spool into postgres");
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

    let state = app::AppState {
        registry: Arc::new(registry),
        client,
        keys,
        capture: Some(capture),
    };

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
