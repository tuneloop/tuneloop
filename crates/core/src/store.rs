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
use crate::keys::{KeyRecord, Minted};
use crate::record::{CaptureRecord, UsageSource};

const MIGRATIONS: &[(&str, &str)] = &[
    ("001_init", include_str!("../../../migrations/001_init.sql")),
    (
        "002_api_keys",
        include_str!("../../../migrations/002_api_keys.sql"),
    ),
    ("003_cost", include_str!("../../../migrations/003_cost.sql")),
    (
        "004_timings",
        include_str!("../../../migrations/004_timings.sql"),
    ),
    (
        "005_cost_basis",
        include_str!("../../../migrations/005_cost_basis.sql"),
    ),
    (
        "006_routing_shadow",
        include_str!("../../../migrations/006_routing_shadow.sql"),
    ),
    (
        "007_classifier",
        include_str!("../../../migrations/007_classifier.sql"),
    ),
    (
        "008_classifications",
        include_str!("../../../migrations/008_classifications.sql"),
    ),
    ("009_pin", include_str!("../../../migrations/009_pin.sql")),
    (
        "010_route",
        include_str!("../../../migrations/010_route.sql"),
    ),
    (
        "011_predicted",
        include_str!("../../../migrations/011_predicted.sql"),
    ),
    (
        "012_failover",
        include_str!("../../../migrations/012_failover.sql"),
    ),
    (
        "013_complexity",
        include_str!("../../../migrations/013_complexity.sql"),
    ),
    (
        "014_decision_warmth",
        include_str!("../../../migrations/014_decision_warmth.sql"),
    ),
    (
        "015_prefix_tokens_per_key",
        include_str!("../../../migrations/015_prefix_tokens_per_key.sql"),
    ),
    (
        "016_target_prefix_tokens",
        include_str!("../../../migrations/016_target_prefix_tokens.sql"),
    ),
    // 017-019 are reserved for the organization tables themselves. This one is
    // numbered past them because it is independent of all three -- `org_id` is
    // a bare string with no foreign key -- and shipping it first lets the
    // column start filling before anything reads it.
    (
        "020_requests_org",
        include_str!("../../../migrations/020_requests_org.sql"),
    ),
];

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
        let dispatch = record.dispatch_ms.map(|v| v as i64);
        let upstream_ttft = record.upstream_ttft_ms.map(|v| v as i64);
        let classifier = record.classifier_ms.map(|v| v as i64);
        let failover = record.failover_ms.map(|v| v as i64);
        let failover_status = record.failover_status.map(|v| v as i32);
        let classifier_input = record.classifier_input_tokens.map(|v| v as i64);
        let classifier_output = record.classifier_output_tokens.map(|v| v as i64);
        let cost_absent = record.cost.absent.map(|reason| {
            serde_json::to_value(reason)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
        });
        let cost_basis = record.cost.basis.map(|basis| {
            serde_json::to_value(basis)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
        });
        let limits = record
            .anthropic_limits
            .as_ref()
            .and_then(|l| serde_json::to_value(l).ok());
        let cache_prefix_tokens = record.cache_prefix_tokens.map(|v| v as i64);
        let target_prefix_tokens = record.target_prefix_tokens.map(|v| v as i64);
        let params: [&(dyn ToSql + Sync); 34] = [
            &record.id,
            &received_at,
            &record.key_prefix,
            &record.provider_id,
            &record.transport,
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
        all.push(&record.cost.usd);
        all.push(&cost_absent);
        all.push(&record.cost.table_version);
        all.push(&record.credential_mode);
        all.push(&limits);
        all.push(&dispatch);
        all.push(&upstream_ttft);
        all.push(&classifier);
        all.push(&cost_basis);
        all.push(&record.turn_kind);
        all.push(&record.harness_prompt_kind);
        all.push(&record.cache_warmth);
        all.push(&cache_prefix_tokens);
        all.push(&record.turn_id);
        all.push(&record.pin_hit);
        all.push(&record.pin_model);
        all.push(&record.route_tier);
        all.push(&record.route_model);
        all.push(&record.route_reason);
        all.push(&record.predicted_model);
        all.push(&target_prefix_tokens);
        all.push(&record.task_type);
        all.push(&record.predicted_complexity);
        all.push(&record.classifier_status);
        all.push(&record.classifier_error);
        all.push(&record.classifier_model);
        all.push(&classifier_input);
        all.push(&classifier_output);
        all.push(&record.classifier_cost_usd);
        all.push(&failover);
        all.push(&failover_status);
        // $67. Last, matching the column list -- see the comment on `INSERT`.
        all.push(&record.org_id);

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

    // ---- gateway keys ----

    pub async fn create_key(&self, minted: &Minted, name: &str) -> Result<(), StoreError> {
        self.client
            .execute(
                "insert into api_keys (id, name, prefix, hash) values ($1, $2, $3, $4)",
                &[&minted.id, &name, &minted.prefix, &minted.hash],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(())
    }

    pub async fn list_keys(&self) -> Result<Vec<KeyRecord>, StoreError> {
        let rows = self
            .client
            .query(
                "select id, name, prefix, hash,
                        (extract(epoch from created_at) * 1000)::bigint,
                        (extract(epoch from revoked_at) * 1000)::bigint
                 from api_keys order by created_at",
                &[],
            )
            .await
            .map_err(StoreError::Query)?;

        Ok(rows
            .iter()
            .map(|row| KeyRecord {
                id: row.get(0),
                name: row.get(1),
                prefix: row.get(2),
                hash: row.get(3),
                created_at_ms: row.get::<_, i64>(4) as u64,
                revoked_at_ms: row.get::<_, Option<i64>>(5).map(|v| v as u64),
            })
            .collect())
    }

    /// Returns false when no such key exists, or it was already revoked.
    pub async fn revoke_key(&self, id: &str) -> Result<bool, StoreError> {
        let n = self
            .client
            .execute(
                "update api_keys set revoked_at = now() where id = $1 and revoked_at is null",
                &[&id],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(n > 0)
    }

    /// Every hash the gateway should currently accept.
    pub async fn active_key_hashes(&self) -> Result<Vec<String>, StoreError> {
        let rows = self
            .client
            .query("select hash from api_keys where revoked_at is null", &[])
            .await
            .map_err(StoreError::Query)?;
        Ok(rows.iter().map(|row| row.get(0)).collect())
    }

    /// How a key has actually been used, derived from captured requests rather
    /// than from a counter the request path would have to maintain.
    pub async fn key_usage(&self, prefix: &str) -> Result<(i64, Option<i64>), StoreError> {
        let row = self
            .client
            .query_one(
                "select count(*),
                        (extract(epoch from max(received_at)) * 1000)::bigint
                 from requests where key_prefix = $1",
                &[&prefix],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok((row.get(0), row.get(1)))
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
    request_blob, response_blob, record,
    cost_usd, cost_absent, price_table_version, credential_mode, anthropic_limits,
    dispatch_ms, upstream_ttft_ms, classifier_ms,
    cost_basis,
    turn_kind, harness_prompt_kind, cache_warmth, cache_prefix_tokens,
    turn_id, pin_hit, pin_model,
    route_tier, route_model, route_reason, predicted_model, target_prefix_tokens,
    -- Written here only when the **request path** classified this turn. Left
    -- null otherwise, which is exactly what schedules the row for the offline
    -- worker: its claim predicate is `classifier_status is null`. The worker
    -- then fills these same columns by `update`, so one row is never written
    -- twice and one query covers both producers.
    task_type, predicted_complexity, classifier_status, classifier_error, classifier_model,
    classifier_input_tokens, classifier_output_tokens, classifier_cost_usd,
    failover_ms, failover_status,
    -- Appended, not placed beside `key_prefix` where it belongs logically.
    -- The parameter list below is a 34-element array followed by 32 `push`
    -- calls, so a column inserted anywhere but the end renumbers every
    -- placeholder after it by hand -- across a `values` list of 67 that are
    -- matched to their columns by position alone and by nothing the compiler
    -- can check. Append is the one edit that cannot silently shift a value
    -- into the wrong column.
    org_id
) values (
    $1, $2, $3,
    $4, $5, $6, $7, $8, $9,
    $10, $11, $12, $13, $14,
    $15, $16,
    $17, $18, $19, $20,
    $21, $22, $23, $24,
    $25, $26, $27,
    $28, $29, $30, $31, $32,
    $33, $34, $35,
    $36, $37, $38, $39, $40,
    $41, $42, $43,
    $44,
    $45, $46, $47, $48,
    $49, $50, $51,
    $52, $53, $54, $55, $56,
    $57, $58, $59, $60, $61,
    $62, $63, $64,
    $65, $66,
    $67
)
on conflict (id) do nothing
";

#[cfg(test)]
mod tests {
    use super::{INSERT, MIGRATIONS};

    /// A migration file that is not in `MIGRATIONS` never runs, and nothing
    /// says so: `router migrate` reads the versions it knows about, finds them
    /// all applied, and reports the database up to date. The gateway then
    /// writes against a column that does not exist and every insert fails.
    ///
    /// This is the 004 failure again in a different disguise -- a schema the
    /// writer assumes and the migrations do not produce, invisible on a
    /// database that predates the change.
    #[test]
    fn every_migration_file_is_registered() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../migrations");
        let mut on_disk: Vec<String> = std::fs::read_dir(dir)
            .expect("migrations directory")
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.ends_with(".sql"))
            .map(|name| name.trim_end_matches(".sql").to_string())
            .collect();
        on_disk.sort();

        let mut registered: Vec<String> = MIGRATIONS
            .iter()
            .map(|(version, _)| version.to_string())
            .collect();
        registered.sort();

        assert_eq!(
            on_disk, registered,
            "every .sql file in migrations/ must be listed in MIGRATIONS, or it silently never runs"
        );
    }

    /// `INSERT` matches values to columns by **position alone**, over 67 of
    /// them, with nothing the compiler can check in between: `insert` builds a
    /// 34-element array and then pushes 32 more, and the statement lists its
    /// columns in a separate string entirely.
    ///
    /// The failure this guards is quiet. A column added in the middle shifts
    /// every value after it one place, and Postgres raises nothing wherever the
    /// two types agree — `route_model` landing in `route_reason` is two `text`
    /// columns and a successful insert. It is the same shape as the 004 failure
    /// the test above exists for: a writer and a schema that disagree with no
    /// error to read.
    ///
    /// This checks the half that needs no database — the statement has to be
    /// internally consistent before the bindings can be right. It is why
    /// `org_id` is appended rather than placed beside `key_prefix`, where it
    /// belongs logically.
    #[test]
    fn the_insert_binds_one_placeholder_per_column() {
        /// Column and value lists are comma-separated across several lines and
        /// carry `--` comments; neither is valid to parse with a plain split.
        fn items(list: &str) -> Vec<String> {
            list.lines()
                .map(str::trim)
                .filter(|line| !line.starts_with("--"))
                .flat_map(|line| line.split(','))
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect()
        }

        let body = INSERT
            .split_once("insert into requests (")
            .expect("the statement names its columns")
            .1;
        let (columns, rest) = body
            .split_once(") values (")
            .expect("the statement names its values");
        let values = rest.split_once(')').expect("the value list closes").0;

        let columns = items(columns);
        let values = items(values);

        assert_eq!(
            columns.len(),
            values.len(),
            "every column needs exactly one placeholder\ncolumns: {:?}\nvalues: {:?}",
            columns.len(),
            values.len()
        );

        // In order and with no gaps. `$1..=$n` ascending is what makes the
        // positional pairing above mean what it looks like: out of order, the
        // lists could be the same length and still bind every value wrongly.
        let expected: Vec<String> = (1..=columns.len()).map(|n| format!("${n}")).collect();
        assert_eq!(
            values,
            expected,
            "placeholders must run $1..=${} in order, matching the column list",
            columns.len()
        );
    }
}
