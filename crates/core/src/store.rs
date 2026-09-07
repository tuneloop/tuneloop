//! Postgres, holding the queryable projection of every captured request.
//!
//! Nothing on the request path touches this. The gateway writes to the spool
//! and returns; a writer drains the spool into here afterwards, which is what
//! lets a Postgres outage cost throughput rather than traces.
//!
//! Inserts are idempotent on `id`. That is what makes replaying a spool safe:
//! a stale checkpoint re-offers records we already have, and re-offering must
//! be free rather than a conflict to handle.

use tokio_postgres::types::ToSql;
use tokio_postgres::{Client, NoTls};

use crate::blob::BlobRef;
use crate::record::{CaptureRecord, UsageSource};

const MIGRATIONS: &[(&str, &str)] =
    &[("001_init", include_str!("../../../migrations/001_init.sql"))];

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("connecting to postgres: {0}")]
    Connect(#[source] tokio_postgres::Error),
    #[error("running migration {version}: {source}")]
    Migrate {
        version: String,
        #[source]
        source: tokio_postgres::Error,
    },
    #[error("writing request {id}: {source}")]
    Insert {
        id: String,
        #[source]
        source: tokio_postgres::Error,
    },
    #[error("serialising request {id}: {source}")]
    Serialise {
        id: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("query: {0}")]
    Query(#[source] tokio_postgres::Error),
}

pub struct Store {
    client: Client,
}

impl Store {
    /// Connect and hold the connection open on a background task.
    pub async fn connect(url: &str) -> Result<Self, StoreError> {
        let (client, connection) = tokio_postgres::connect(url, NoTls)
            .await
            .map_err(StoreError::Connect)?;

        tokio::spawn(async move {
            if let Err(error) = connection.await {
                // The writer will see its next statement fail and retry; the
                // spool means nothing is lost while it does.
                tracing::error!(%error, "postgres connection closed");
            }
        });

        Ok(Self { client })
    }

    /// Apply any migration this database has not seen.
    ///
    /// The statements are themselves idempotent (`if not exists`), so the
    /// ledger is about not re-running work rather than about correctness.
    pub async fn migrate(&self) -> Result<Vec<String>, StoreError> {
        self.client
            .batch_execute(
                "create table if not exists schema_migrations (
                     version text primary key,
                     applied_at timestamptz not null default now())",
            )
            .await
            .map_err(|source| StoreError::Migrate {
                version: "bootstrap".into(),
                source,
            })?;

        let mut applied = Vec::new();
        for (version, sql) in MIGRATIONS {
            let already = self
                .client
                .query_opt(
                    "select 1 from schema_migrations where version = $1",
                    &[version],
                )
                .await
                .map_err(StoreError::Query)?;
            if already.is_some() {
                continue;
            }

            self.client
                .batch_execute(sql)
                .await
                .map_err(|source| StoreError::Migrate {
                    version: (*version).to_string(),
                    source,
                })?;
            self.client
                .execute(
                    "insert into schema_migrations (version) values ($1) on conflict do nothing",
                    &[version],
                )
                .await
                .map_err(StoreError::Query)?;
            applied.push((*version).to_string());
        }
        Ok(applied)
    }

    /// Write one captured request. Re-offering a record we already hold is a
    /// no-op, so a replayed spool costs nothing.
    pub async fn insert(
        &self,
        record: &CaptureRecord,
        request_blob: Option<&BlobRef>,
        response_blob: Option<&BlobRef>,
    ) -> Result<bool, StoreError> {
        let document = serde_json::to_value(record).map_err(|source| StoreError::Serialise {
            id: record.id.clone(),
            source,
        })?;

        let received_at =
            std::time::UNIX_EPOCH + std::time::Duration::from_millis(record.received_at_ms);
        let usage_source = match record.usage.source {
            UsageSource::Reported => "reported",
            UsageSource::Absent => "absent",
        };
        let request_blob = request_blob.map(BlobRef::as_str);
        let response_blob = response_blob.map(BlobRef::as_str);

        let ttft = record.ttft_ms.map(|v| v as i64);
        let params: [&(dyn ToSql + Sync); 34] = [
            &record.id,
            &received_at,
            &record.key_prefix,
            &record.provider_id,
            &record.upstream,
            &record.model_requested,
            &record.model_upstream,
            &record.path,
            &record.unmatched_route,
            &record.stream,
            &(record.status as i32),
            &record.client_aborted,
            &record.stop_reason,
            &record.error_kind,
            &ttft,
            &(record.duration_ms as i64),
            &usage_source,
            &(record.usage.input_tokens as i64),
            &(record.usage.output_tokens as i64),
            &(record.usage.cache_read_tokens as i64),
            &(record.usage.cache_creation_tokens as i64),
            &(record.usage.cache_creation_5m as i64),
            &(record.usage.cache_creation_1h as i64),
            &(record.usage.thinking_tokens as i64),
            &record.harness,
            &record.session_id,
            &record.agent_id,
            &(record.request_bytes as i64),
            &(record.response_bytes as i64),
            &(record.shape.message_count as i32),
            &(record.shape.tool_count as i32),
            &(record.shape.system_bytes as i64),
            &request_blob,
            &response_blob,
        ];

        let mut all: Vec<&(dyn ToSql + Sync)> = params.to_vec();
        all.push(&document);

        let written =
            self.client
                .execute(INSERT, &all)
                .await
                .map_err(|source| StoreError::Insert {
                    id: record.id.clone(),
                    source,
                })?;
        Ok(written > 0)
    }

    pub async fn count(&self) -> Result<i64, StoreError> {
        let row = self
            .client
            .query_one("select count(*) from requests", &[])
            .await
            .map_err(StoreError::Query)?;
        Ok(row.get(0))
    }

    pub fn client(&self) -> &Client {
        &self.client
    }
}

const INSERT: &str = "
insert into requests (
    id, received_at, key_prefix,
    provider_id, upstream, model_requested, model_upstream, path, unmatched_route,
    stream, status, client_aborted, stop_reason, error_kind,
    ttft_ms, duration_ms,
    usage_source, input_tokens, output_tokens, cache_read_tokens,
    cache_creation_tokens, cache_creation_5m, cache_creation_1h, thinking_tokens,
    harness, session_id, agent_id,
    request_bytes, response_bytes, message_count, tool_count, system_bytes,
    request_blob, response_blob, record
) values (
    $1, $2, $3,
    $4, $5, $6, $7, $8, $9,
    $10, $11, $12, $13, $14,
    $15, $16,
    $17, $18, $19, $20,
    $21, $22, $23, $24,
    $25, $26, $27,
    $28, $29, $30, $31, $32,
    $33, $34, $35
)
on conflict (id) do nothing
";
