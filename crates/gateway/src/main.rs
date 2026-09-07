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
use tuneloop_core::{Config, Registry};

const DEFAULT_CONFIG_PATH: &str = "router.config.yaml";
const DEFAULT_BIND: &str = "127.0.0.1:4318";
const DEFAULT_SPOOL_DIR: &str = "spool";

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
