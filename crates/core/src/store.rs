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
use crate::keys::KeyIdentity;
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
    // 017 and 018 must stay adjacent and in this order: the reference between
    // `organizations` and `org_config_versions` is circular, so the table is
    // created first and the composite foreign key added second.
    (
        "017_organizations",
        include_str!("../../../migrations/017_organizations.sql"),
    ),
    (
        "018_org_config_versions",
        include_str!("../../../migrations/018_org_config_versions.sql"),
    ),
    (
        "019_api_keys_org",
        include_str!("../../../migrations/019_api_keys_org.sql"),
    ),
    // Numbered past 017-019 but shipped before them, because it is independent
    // of all three -- `org_id` on `requests` is a bare string with no foreign
    // key -- and shipping it first let the column start filling before
    // anything read it. A database that took 020 already runs 017-019 after
    // it, which is fine for the same reason: nothing here depends on that.
    (
        "020_requests_org",
        include_str!("../../../migrations/020_requests_org.sql"),
    ),
    (
        "021_classifier_queue_org",
        include_str!("../../../migrations/021_classifier_queue_org.sql"),
    ),
    (
        "022_requests_org_usage",
        include_str!("../../../migrations/022_requests_org_usage.sql"),
    ),
    (
        "023_signals",
        include_str!("../../../migrations/023_signals.sql"),
    ),
    (
        "024_drop_label_columns",
        include_str!("../../../migrations/024_drop_label_columns.sql"),
    ),
    (
        "025_remedies_applied",
        include_str!("../../../migrations/025_remedies_applied.sql"),
    ),
    (
        "026_api_keys_user",
        include_str!("../../../migrations/026_api_keys_user.sql"),
    ),
    (
        "027_requests_key_id",
        include_str!("../../../migrations/027_requests_key_id.sql"),
    ),
    (
        "028_sessions",
        include_str!("../../../migrations/028_sessions.sql"),
    ),
    (
        "029_datasets",
        include_str!("../../../migrations/029_datasets.sql"),
    ),
    (
        "030_github",
        include_str!("../../../migrations/030_github.sql"),
    ),
    (
        "031_github_links",
        include_str!("../../../migrations/031_github_links.sql"),
    ),
    (
        "032_session_start",
        include_str!("../../../migrations/032_session_start.sql"),
    ),
    (
        "033_snapshots",
        include_str!("../../../migrations/033_snapshots.sql"),
    ),
    (
        "034_drafts",
        include_str!("../../../migrations/034_drafts.sql"),
    ),
    (
        "035_verify_freeze",
        include_str!("../../../migrations/035_verify_freeze.sql"),
    ),
    (
        "036_modal_registry_secret",
        include_str!("../../../migrations/036_modal_registry_secret.sql"),
    ),
    (
        "038_side_call_sessions",
        include_str!("../../../migrations/038_side_call_sessions.sql"),
    ),
];

/// The queue worker's write-back of one classification, conditional on the
/// row still being its claim.
///
/// `$1` id, `$2` signals (jsonb, null on a failure), `$3` fingerprint, `$4`
/// status, `$5` error, `$6` model, `$7`/`$8` tokens, `$9` cost, `$10` ms.
///
/// **`signals` is merged, not replaced.** A turn the request path skipped
/// (signals.md §8) already carries its header signals, and they are the one
/// part of the row the worker cannot reproduce -- it reads the body from the
/// blob store, not the request's headers. Here rather than beside the worker
/// so the merge is tested against a real Postgres.
pub const RECORD_CLASSIFICATION: &str = "update requests set
     signals = case when $2::jsonb is null then signals
                    else coalesce(signals, '{}'::jsonb) || $2::jsonb end,
     classifier_fingerprint = $3,
     classifier_status = $4,
     classifier_error = $5,
     classifier_model = $6,
     classifier_input_tokens = $7,
     classifier_output_tokens = $8,
     classifier_cost_usd = $9,
     classifier_ms = $10
 where id = $1 and classifier_status = 'running'";

/// Append what a classification asked and got back: the summary above is the
/// latest answer, this is every answer. A re-run after an extractor change is
/// only interpretable if the previous prompt and response survive it.
///
/// `$1` request id, `$2` model, `$3` signals, `$4` fingerprint, `$5` status,
/// `$6` error, `$7`/`$8` the prompt's system and user halves, `$9` the
/// response, `$10`/`$11` tokens, `$12` cost, `$13` ms.
pub const RECORD_EVIDENCE: &str = "insert into classifications (
     request_id, model, signals, fingerprint, status, error,
     prompt_system, prompt_user, response,
     input_tokens, output_tokens, cost_usd, took_ms
 ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)";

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
    #[error("reading {what}: {source}")]
    Sealed {
        what: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("reading the document of session {id}: {source}")]
    Document {
        id: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("reading the labels of request {id}: {source}")]
    Labels {
        id: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("query: {0}")]
    Query(#[source] tokio_postgres::Error),
}

/// One organization and the snapshot it should be running.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgPointer {
    pub org_id: String,
    /// None means the organization exists but has published nothing.
    pub active_config_version: Option<i64>,
}

/// One published configuration snapshot.
///
/// `compiled` is left as JSON here rather than parsed into a `Config`, because
/// the store's job is to fetch rows and a snapshot that does not parse is a
/// per-organization failure the caller has to handle -- one org's malformed
/// publish must not fail the query that fetched everyone else's.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    pub org_id: String,
    pub version: i64,
    pub compiled: serde_json::Value,
}

/// One captured turn waiting to be labelled.
///
/// Shaped by what the classifier reads rather than by the table: the route that
/// served it says the body's shape, and the repo comes out of the captured
/// headers rather than the body -- see `classify::extract`.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaimedTurn {
    pub id: String,
    /// `None` when the row has no stored request body, so there is nothing to
    /// read and nothing to retry.
    pub blob: Option<String>,
    pub path: String,
    pub headers: serde_json::Value,
}

/// Whether the request `requests` names is part of the session it names: a
/// session belongs to the person whose key opened it, so a request on another
/// person's key that names it is not. The same person on a rotated key is, and
/// so is a request from before keys were recorded (027), which carries none.
///
/// One definition for everything that reads a session's requests, so that
/// what is labelled for a session is what its transcript holds.
fn part_of_its_session(requests: &str) -> String {
    format!(
        "({requests}.key_id is null
          or exists (select 1
                       from sessions s
                       left join api_keys ours
                              on ours.id = s.key_id and ours.org_id = s.org_id
                       left join api_keys theirs
                              on theirs.id = {requests}.key_id and theirs.org_id = s.org_id
                      where s.org_id = {requests}.org_id
                        and s.session_id = {requests}.session_id
                        and (s.key_id is null
                             or s.key_id = {requests}.key_id
                             or theirs.user_id = ours.user_id)))"
    )
}

fn claimed_turn(row: &tokio_postgres::Row) -> ClaimedTurn {
    ClaimedTurn {
        id: row.get(0),
        blob: row.get(1),
        path: row.get(2),
        headers: row
            .get::<_, Option<serde_json::Value>>(3)
            .unwrap_or(serde_json::Value::Null),
    }
}

/// Which turns a classification run reaches.
#[derive(Debug, Clone, Copy)]
pub enum ClassifyScope<'a> {
    /// Those received since then: the occasional run over recent traffic.
    Since(std::time::SystemTime),
    /// Those of these sessions, however old: what task mining labels before
    /// it segments them.
    Sessions(&'a [String]),
}

/// A session a worker has claimed (`Store::claim_sessions`).
#[derive(Debug, Clone)]
pub struct ClaimedSession {
    pub org_id: String,
    pub session_id: String,
    pub source: String,
    /// The newest request when it was claimed: what this rebuild covers.
    pub through: std::time::SystemTime,
    /// The captures noted when it was claimed: what this rebuild covers, and
    /// what it is recorded as having covered.
    pub captures: i64,
    /// The lease. Finishing presents it, and is refused once it has lapsed.
    pub claimed_at: std::time::SystemTime,
}

/// Which sessions a sweep claims.
#[derive(Debug, Clone)]
pub struct SessionClaim {
    /// How long a session must have been quiet. There is no end event.
    pub idle: std::time::Duration,
    /// How long a claim holds before another worker may take the session.
    pub lease: std::time::Duration,
    /// Failures after which a session is left alone until it has new requests.
    pub max_attempts: i32,
    /// A session rebuilt by an older version is due again.
    pub parse_version: i32,
    pub limit: i64,
}

/// What a rebuild came to.
#[derive(Debug, Clone)]
pub enum SessionOutcome {
    /// Boxed: the summary and the gzipped document are most of its size.
    Rebuilt(Box<RebuiltSession>),
    /// Will fail the same way until the code changes: a wire not decoded yet,
    /// a body that is not a request. Not retried until a new parse version or
    /// new requests.
    Refused(String),
    /// Might not happen again: a blob that would not load. Retried.
    Failed(String),
}

/// A dataset a mining worker has claimed (`Store::claim_dataset`).
#[derive(Debug, Clone)]
pub struct ClaimedDataset {
    pub org_id: String,
    pub id: String,
    /// Tasks asked for.
    pub size: i32,
    /// The sessions it may pick: started in `[since, until)`, on the keys of
    /// `owners` when there are any.
    pub since: Option<std::time::SystemTime>,
    pub until: Option<std::time::SystemTime>,
    pub owners: Option<Vec<String>>,
    /// Tries so far, this one included.
    pub attempts: i32,
    /// The lease. Every write presents it, and is refused once it has lapsed;
    /// renewing moves it.
    pub claimed_at: std::time::SystemTime,
}

/// An organization's GitHub App (`org_github`), as `router mine` reads it.
#[derive(Debug, Clone)]
pub struct GithubApp {
    pub app_id: i64,
    pub app_slug: String,
    /// The JWT issuer.
    pub client_id: String,
    pub owner_login: String,
    /// Null until GitHub has confirmed the App's installation.
    pub installation_id: Option<i64>,
    /// Sealed under the organization's id; open with `ConfigKey::open`.
    pub private_key: crate::sealed::Sealed,
}

/// What mining a dataset came to.
#[derive(Debug, Clone)]
pub enum DatasetOutcome {
    /// Its sessions hold enough candidates, or there are no more to pick.
    Ready,
    /// Will fail the same way however often it is tried: the organization
    /// publishes no classifier, or one with no `task_type`.
    Refused(String),
    /// Might not happen again: a database error, a session that would not
    /// load. Back on the queue until it has been tried `max_attempts` times.
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct RebuiltSession {
    pub provider: String,
    pub started_at: Option<std::time::SystemTime>,
    pub ended_at: Option<std::time::SystemTime>,
    pub n_tool_calls: i32,
    pub models: Vec<String>,
    pub tokens: crate::session::model::TokenUsage,
    pub cost_usd: Option<f64>,
    pub content_hash: String,
    /// The developer's first real prompt on the main thread: what the list
    /// shows a session by until it has a title.
    pub first_prompt: Option<String>,
    /// Where it started, as the wire showed it: the document's `git` start
    /// and `project`.
    pub start: SessionStart,
    /// The session document, gzipped.
    pub gz: Vec<u8>,
}

/// Where a session started, as its summary row keeps it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionStart {
    pub cwd: Option<String>,
    /// `owner/name` when its remote parses as one, else the remote as given.
    pub repo: Option<String>,
    pub branch: Option<String>,
    /// As the evidence gave it: short for Claude Code.
    pub commit: Option<String>,
    /// What it was read from (a `GitSource`, snake case).
    pub source: Option<String>,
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
        // Null rather than `{}` on the rows nothing was applied to (025).
        let remedies_applied =
            (!record.remedies_applied.is_empty()).then_some(record.remedies_applied.as_slice());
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

        // jsonb, like `record`. Folded through `labels` so a frame spooled
        // before signals existed still lands its two labels.
        let signals = record.labels().map(|labels| serde_json::json!(labels));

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
        all.push(&signals);
        all.push(&record.classifier_fingerprint);
        all.push(&record.classifier_status);
        all.push(&record.classifier_error);
        all.push(&record.classifier_model);
        all.push(&classifier_input);
        all.push(&classifier_output);
        all.push(&record.classifier_cost_usd);
        all.push(&failover);
        all.push(&failover_status);
        // $67 and on: appended, matching the column list -- see the comment on
        // `INSERT`.
        all.push(&record.org_id);
        all.push(&remedies_applied);
        all.push(&record.key_id);

        let written =
            self.client
                .execute(INSERT, &all)
                .await
                .map_err(|source| StoreError::Insert {
                    id: record.id.clone(),
                    source,
                })?;
        self.touch_session(record).await?;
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

    // ---- the classification queue ----

    /// Claim a batch of one organization's unlabelled turns.
    ///
    /// **Scoped to one organization, because the worker is.** Each org's
    /// classifier is its own published model, spending its own credential, and a
    /// claim that swept the whole table would label one tenant's traffic with
    /// another's model and bill it to them. The org is the first thing this
    /// asks, not a filter applied to what came back.
    ///
    /// The lock is held only for this statement -- the model call happens after
    /// it commits -- because a transaction held open across a second of network
    /// I/O is what turns a queue into an incident. `for update skip locked` is
    /// the ordinary Postgres-as-queue idiom: a restart resumes where it stopped
    /// and a second consumer can join without coordination.
    ///
    /// **Bounded by its scope.** The queue is every unlabelled turn ever
    /// captured, and with no worker draining it continuously that is most of
    /// the table, so a run says what it means to pay for: a window, or the
    /// sessions a dataset picked. Rows outside it are left null rather than
    /// marked, so a wider run can still reach them.
    pub async fn claim_for_classification(
        &self,
        org_id: &str,
        scope: ClassifyScope<'_>,
        limit: i64,
    ) -> Result<Vec<ClaimedTurn>, StoreError> {
        let claim = |bound: &str| {
            format!(
                "update requests set classifier_status = 'running'
                 where id in (
                     select q.id from requests q
                     where q.classifier_status is null
                       and q.turn_kind in ('user', 'subagent')
                       and q.org_id = $1
                       and {bound}
                     order by q.received_at
                     limit $2
                     for update skip locked
                 )
                 returning id, request_blob, path, record -> 'request_headers'"
            )
        };
        let rows = match scope {
            ClassifyScope::Since(since) => {
                self.client
                    .query(&claim("q.received_at >= $3"), &[&org_id, &limit, &since])
                    .await
            }
            ClassifyScope::Sessions(sessions) => {
                let bound = format!("q.session_id = any($3) and {}", part_of_its_session("q"));
                self.client
                    .query(&claim(&bound), &[&org_id, &limit, &sessions])
                    .await
            }
        }
        .map_err(StoreError::Query)?;
        Ok(rows.iter().map(claimed_turn).collect())
    }

    /// Turns of these sessions that a question other than `fingerprint`'s
    /// answered, or that were asked and got no answer that names one: a live
    /// timeout, a body the gateway could not read.
    ///
    /// **Not claimed, because the row is not this run's to write.** On a
    /// routed turn the row records what routing was told and acted on, so it
    /// keeps that answer. What this question says is recorded as evidence
    /// alone (`RECORD_EVIDENCE`), and `RECORD_CLASSIFICATION` lands on
    /// nothing for a row with no `running` claim. Once a row is recorded under
    /// `fingerprint`, ok or not, it is not offered again, so a run ends. Two
    /// runs at once may each ask about the same turn; that costs a call and
    /// writes a second row of evidence, nothing more.
    pub async fn answered_under_another_question(
        &self,
        org_id: &str,
        sessions: &[String],
        fingerprint: &str,
        limit: i64,
    ) -> Result<Vec<ClaimedTurn>, StoreError> {
        let rows = self
            .client
            .query(
                &format!(
                    "select r.id, r.request_blob, r.path, r.record -> 'request_headers'
                       from requests r
                      where r.org_id = $1
                        and r.session_id = any($2)
                        and {}
                        and r.turn_kind in ('user', 'subagent')
                        and r.classifier_status is not null
                        and r.classifier_status <> 'running'
                        and r.classifier_fingerprint is distinct from $3
                        and not exists (select 1 from classifications c
                                         where c.request_id = r.id and c.fingerprint = $3)
                      order by r.received_at
                      limit $4",
                    part_of_its_session("r")
                ),
                &[&org_id, &sessions, &fingerprint, &limit],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(rows.iter().map(claimed_turn).collect())
    }

    /// Every turn of a session, by the request that opened it, with its
    /// labels under this question: what task mining segments on.
    ///
    /// The question's answers are the row's own when it was answered under
    /// `fingerprint`, which is what routing saw, and otherwise the latest
    /// answer recorded as evidence under it. Beside them go the values of the
    /// `headers` signals, read off the request: a fact about it, which holds
    /// whichever question was asked, and which evidence (the classifier's
    /// answer alone) does not carry. A turn with none of these has no label
    /// (`None`).
    pub async fn turn_labels(
        &self,
        org_id: &str,
        session_id: &str,
        fingerprint: &str,
        headers: &[String],
    ) -> Result<std::collections::BTreeMap<String, Option<crate::signal::Labels>>, StoreError> {
        let rows = self
            .client
            .query(
                &format!(
                    "select r.id,
                            nullif(
                                coalesce(
                                    case when r.classifier_fingerprint = $3
                                              and r.classifier_status = 'ok'
                                         then r.signals end,
                                    (select c.signals from classifications c
                                      where c.request_id = r.id and c.fingerprint = $3
                                        and c.status = 'ok'
                                      order by c.created_at desc, c.id desc
                                      limit 1),
                                    '{{}}'::jsonb)
                                || coalesce((select jsonb_object_agg(h.key, h.value)
                                               from jsonb_each(r.signals) h
                                              where h.key = any($4)),
                                            '{{}}'::jsonb),
                                '{{}}'::jsonb)
                       from requests r
                      where r.org_id = $1
                        and r.session_id = $2
                        and {}
                        and r.turn_kind in ('user', 'subagent')",
                    part_of_its_session("r")
                ),
                &[&org_id, &session_id, &fingerprint, &headers],
            )
            .await
            .map_err(StoreError::Query)?;
        let mut labels = std::collections::BTreeMap::new();
        for row in &rows {
            let signals =
                match row.get::<_, Option<serde_json::Value>>(1) {
                    Some(signals) => Some(serde_json::from_value(signals).map_err(|source| {
                        StoreError::Labels {
                            id: row.get(0),
                            source,
                        }
                    })?),
                    None => None,
                };
            labels.insert(row.get(0), signals);
        }
        Ok(labels)
    }

    /// Hand back rows a previous run of *this organization's* worker claimed
    /// and did not finish.
    ///
    /// The org filter is what makes this safe to call while other workers are
    /// running: a republish rebuilds one organization's worker mid-pass, and a
    /// sweep without the filter would hand back rows another organization's
    /// worker had in flight -- which the conditional write in `record` makes
    /// harmless but duplicated, at the cost of a model call nobody needed.
    ///
    /// Still only correct for one worker *per organization*, which is what runs
    /// today. Going past that means a claim timestamp rather than a startup
    /// sweep.
    pub async fn requeue_classifier_running(&self, org_id: &str) -> Result<u64, StoreError> {
        self.client
            .execute(
                "update requests set classifier_status = null
                 where classifier_status = 'running' and org_id = $1",
                &[&org_id],
            )
            .await
            .map_err(StoreError::Query)
    }

    // ---- gateway keys ----

    /// Every key the gateway should currently hold, with the organization each
    /// one authenticates as.
    ///
    /// Two filters, for two different reasons. `revoked_at is null` is
    /// authoritative: a revoked key is gone, and the only lag is how long until
    /// the next refresh. `expires_at` is **not** enforced here -- the window
    /// deliberately reaches a day past expiry, because the check that matters
    /// happens in process when a key is presented, where it can be exact rather
    /// than granular to a refresh interval. The bound exists only so the
    /// payload does not grow forever with keys that expired last year.
    pub async fn active_keys(&self) -> Result<Vec<(String, KeyIdentity)>, StoreError> {
        let rows = self
            .client
            .query(
                "select hash, org_id, id, prefix,
                        (extract(epoch from expires_at) * 1000)::bigint
                 from api_keys
                 where revoked_at is null
                   and (expires_at is null or expires_at > now() - interval '1 day')",
                &[],
            )
            .await
            .map_err(StoreError::Query)?;

        Ok(rows
            .iter()
            .map(|row| {
                (
                    row.get(0),
                    KeyIdentity {
                        org_id: row.get(1),
                        key_id: row.get(2),
                        prefix: row.get(3),
                        expires_at_ms: row.get::<_, Option<i64>>(4).map(|v| v as u64),
                    },
                )
            })
            .collect())
    }

    // ---- organizations and published configuration ----

    /// Insert a new configuration version and point the organization at it.
    ///
    /// One statement, not three, because the two writes must not be separable:
    /// a version inserted without the pointer moving is a publish that silently
    /// did nothing, and a pointer moved to a version that failed to insert is
    /// refused by the composite foreign key but only after the damage would
    /// have been visible. The version number is `max + 1` computed inside the
    /// same statement, so two concurrent publishes collide on the primary key
    /// and one of them is told to try again -- rather than both deciding they
    /// are version 8 and one overwriting the other.
    pub async fn publish(
        &self,
        org_id: &str,
        compiled: &serde_json::Value,
        label: Option<&str>,
    ) -> Result<i64, StoreError> {
        let row = self
            .client
            .query_one(
                "with next as (
                     select coalesce(max(version), 0) + 1 as version
                     from org_config_versions where org_id = $1
                 ), inserted as (
                     insert into org_config_versions (org_id, version, compiled, label)
                     select $1, next.version, $2::jsonb, $3 from next
                     returning version
                 )
                 update organizations
                    set active_config_version = (select version from inserted)
                  where id = $1
                 returning active_config_version",
                &[&org_id, compiled, &label],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(row.get::<_, Option<i64>>(0).unwrap_or_default())
    }

    /// Point an organization at a version it has already published.
    ///
    /// The rollback: one `update`, no rebuild, and the gateway is back on the
    /// previous configuration within one reconcile interval. Refused by the
    /// composite foreign key if that version was never published *by this
    /// organization*.
    pub async fn roll_back_to(&self, org_id: &str, version: i64) -> Result<(), StoreError> {
        self.client
            .execute(
                "update organizations set active_config_version = $2 where id = $1",
                &[&org_id, &version],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(())
    }

    /// Which snapshot each organization should be running.
    ///
    /// The cheap half of a reconcile: every org, and the version it points at.
    /// A null pointer is an org that exists and has published nothing, which is
    /// a state the gateway must refuse explicitly rather than read as absent.
    pub async fn org_pointers(&self) -> Result<Vec<OrgPointer>, StoreError> {
        let rows = self
            .client
            .query(
                "select id, active_config_version from organizations order by id",
                &[],
            )
            .await
            .map_err(StoreError::Query)?;

        Ok(rows
            .iter()
            .map(|row| OrgPointer {
                org_id: row.get(0),
                active_config_version: row.get(1),
            })
            .collect())
    }

    /// The expensive half, asked only for the pairs that actually changed.
    ///
    /// Takes `(org_id, version)` pairs rather than a list of orgs so that an
    /// org already running the version it points at costs nothing: in steady
    /// state this is called with an empty slice and returns without a query.
    /// The pair is also what makes the answer unambiguous -- asking for an org
    /// would race a publish and return a version the caller never asked for.
    pub async fn snapshots(&self, pairs: &[(String, i64)]) -> Result<Vec<Snapshot>, StoreError> {
        if pairs.is_empty() {
            return Ok(Vec::new());
        }
        let org_ids: Vec<&str> = pairs.iter().map(|(org, _)| org.as_str()).collect();
        let versions: Vec<i64> = pairs.iter().map(|(_, version)| *version).collect();

        let rows = self
            .client
            .query(
                "select org_id, version, compiled
                 from org_config_versions
                 where (org_id, version) in (
                     select * from unnest($1::text[], $2::bigint[]))",
                &[&org_ids, &versions],
            )
            .await
            .map_err(StoreError::Query)?;

        Ok(rows
            .iter()
            .map(|row| Snapshot {
                org_id: row.get(0),
                version: row.get(1),
                compiled: row.get(2),
            })
            .collect())
    }

    // ---- sessions ----

    /// Note a request against its session: create the row, or move its newest
    /// request forward. Called by `insert`, on every attempt rather than only
    /// the first, so a write retried after this failed still lands it.
    ///
    /// A session is the person's whose key opened it, and that never changes:
    /// whose it is decides who may read it, and its id is no secret (the usage
    /// list shows it to every member, and a client puts it on a header). A
    /// request on another person's key that names it leaves the row alone, as
    /// `session_turns` leaves it out of the transcript. The same person on
    /// another key -- one rotated mid-session -- is still the session.
    ///
    /// A side call, one of the harness's own calls (`harness_prompt_kind`),
    /// counts toward a session already open and never opens one. Harnesses
    /// often send them under an id of their own -- Codex its titles, Claude
    /// Code its rate-limit probes -- and each became a session of one request
    /// that the rebuild could only refuse, with no main thread to read. Under
    /// the session's own id, as opencode's titles and Claude Code's captions
    /// arrive, a side call is part of the session like any request.
    async fn touch_session(&self, record: &CaptureRecord) -> Result<(), StoreError> {
        let (Some(org_id), Some(session_id)) =
            (record.org_id.as_deref(), record.session_id.as_deref())
        else {
            return Ok(());
        };
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(record.received_at_ms);
        let source = crate::session::source_of(record.harness.as_deref());
        let side_call = record.harness_prompt_kind.is_some();
        // `least` and `greatest`, because the writer drains in completion order
        // and several gateways drain their own spools: a request can land after
        // a newer one. A session with a new request -- however late, since it
        // still makes the session due -- gets its failure count back, since
        // whatever failed may not be what the new request hits.
        //
        // The same disorder can write a side call before the request that
        // opens its session. It opens nothing then, and the rebuild still
        // reads it, since that reads the session's requests by id rather than
        // what was counted here -- unless it is the newest of them, when it
        // waits for a later request to move `last_request_at` past it.
        //
        // A side call is offered as a row only when the session has one, so
        // that it reaches the conflict and its update, never an insert.
        self.client
            .execute(
                "insert into sessions
                     (org_id, session_id, source, key_id, first_request_at, last_request_at, captures)
                 select $1, $2, $3, $4, $5, $5, 1
                  where not $6
                     or exists (select 1 from sessions where org_id = $1 and session_id = $2)
                 on conflict (org_id, session_id) do update set
                     captures = sessions.captures + 1,
                     first_request_at = least(sessions.first_request_at, excluded.first_request_at),
                     last_request_at = greatest(sessions.last_request_at, excluded.last_request_at),
                     rebuild_attempts = 0
                 where sessions.key_id is null
                    or excluded.key_id is null
                    or excluded.key_id = sessions.key_id
                    or exists (select 1
                                 from api_keys theirs
                                 join api_keys ours on ours.user_id = theirs.user_id
                                where theirs.id = excluded.key_id and theirs.org_id = sessions.org_id
                                  and ours.id = sessions.key_id and ours.org_id = sessions.org_id)",
                &[
                    &org_id,
                    &session_id,
                    &source,
                    &record.key_id,
                    &at,
                    &side_call,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(())
    }

    /// Claim sessions that have gone quiet and have requests not yet rebuilt.
    ///
    /// The claim is a lease written in this one statement, not a lock held
    /// across the rebuild: a rebuild reads blobs, and a transaction held open
    /// across that I/O is what turns a queue into an incident. `skip locked`
    /// keeps two workers sweeping at once off each other's rows, and the lease
    /// keeps them off once the claim has committed.
    pub async fn claim_sessions(
        &self,
        claim: &SessionClaim,
    ) -> Result<Vec<ClaimedSession>, StoreError> {
        let rows = self
            .client
            .query(
                "update sessions s set claimed_at = now()
                 from (
                     select org_id, session_id from sessions
                     where last_request_at < now() - $1::double precision * interval '1 second'
                       and (rebuilt_captures is null
                            or rebuilt_captures < captures
                            or parse_version is distinct from $2)
                       and (claimed_at is null
                            or claimed_at < now() - $3::double precision * interval '1 second')
                       and rebuild_attempts < $4
                     order by last_request_at
                     limit $5
                     for update skip locked
                 ) due
                 where s.org_id = due.org_id and s.session_id = due.session_id
                 returning s.org_id, s.session_id, s.source, s.last_request_at, s.claimed_at, s.captures",
                &[
                    &claim.idle.as_secs_f64(),
                    &claim.parse_version,
                    &claim.lease.as_secs_f64(),
                    &claim.max_attempts,
                    &claim.limit,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(rows
            .iter()
            .map(|row| ClaimedSession {
                org_id: row.get(0),
                session_id: row.get(1),
                source: row.get(2),
                through: row.get(3),
                claimed_at: row.get(4),
                captures: row.get(5),
            })
            .collect())
    }

    /// Every request in a session up to `through`, in the order received, with
    /// empty bodies: the caller reads the blobs it needs.
    ///
    /// Only the session owner's requests, by the rule `touch_session` keeps: a
    /// request on another person's key that names this session is not part of
    /// it (`part_of_its_session`).
    pub async fn session_turns(
        &self,
        org_id: &str,
        session_id: &str,
        through: std::time::SystemTime,
    ) -> Result<Vec<crate::session::Turn>, StoreError> {
        let rows = self
            .client
            .query(
                &format!(
                    "select received_at, duration_ms, status,
                            record ->> 'inbound_protocol', record ->> 'wire', upstream,
                            agent_id, turn_kind, model_upstream,
                            input_tokens, output_tokens, cache_read_tokens,
                            cache_creation_tokens, cache_creation_5m, cache_creation_1h,
                            cost_usd, request_blob, response_blob, provider_id,
                            record -> 'request_headers', harness_prompt_kind, path, id
                       from requests
                      where org_id = $1 and session_id = $2 and received_at <= $3
                        and {}
                      order by received_at, id",
                    part_of_its_session("requests")
                ),
                &[&org_id, &session_id, &through],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(rows
            .iter()
            .map(|row| {
                let tokens = |n: usize| row.get::<_, i64>(n).max(0) as u64;
                let (total, five, hour) = (tokens(12), tokens(13), tokens(14));
                crate::session::Turn {
                    received_at_ms: row
                        .get::<_, std::time::SystemTime>(0)
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0),
                    duration_ms: row.get::<_, i64>(1).max(0) as u64,
                    status: row.get::<_, i32>(2) as u16,
                    inbound_protocol: row.get::<_, Option<String>>(3).unwrap_or_default(),
                    wire: row.get::<_, Option<String>>(4).unwrap_or_default(),
                    transport: row.get(5),
                    agent_id: row.get(6),
                    turn_kind: row.get(7),
                    model_upstream: row.get(8),
                    usage: crate::session::model::TokenUsage {
                        input: tokens(9),
                        output: tokens(10),
                        cache_read: tokens(11),
                        // A provider that reports no TTL split reports its
                        // whole write as the 5m bucket, as enterprise's model
                        // asks.
                        cache_create_5m: if five + hour == 0 { total } else { five },
                        cache_create_1h: hour,
                    },
                    cost_usd: row.get(15),
                    request_blob: row.get(16),
                    response_blob: row.get(17),
                    provider_id: row.get(18),
                    request_headers: row
                        .get::<_, Option<serde_json::Value>>(19)
                        .unwrap_or_default(),
                    harness_prompt_kind: row.get(20),
                    path: row.get(21),
                    id: row.get(22),
                    ..Default::default()
                }
            })
            .collect())
    }

    /// Record what a rebuild came to. False when the claim had lapsed and
    /// another worker may have the session: nothing is written then.
    pub async fn finish_session(
        &self,
        claimed: &ClaimedSession,
        parse_version: i32,
        outcome: &SessionOutcome,
    ) -> Result<bool, StoreError> {
        let key: [&(dyn ToSql + Sync); 3] =
            [&claimed.org_id, &claimed.session_id, &claimed.claimed_at];
        let written = match outcome {
            // One statement, so the summary and the document land together or
            // not at all, and only while the claim is still this worker's.
            SessionOutcome::Rebuilt(rebuilt) => {
                let tokens = |n: u64| n as i64;
                let t = &rebuilt.tokens;
                let rest: [&(dyn ToSql + Sync); 22] = [
                    &rebuilt.provider,
                    &rebuilt.started_at,
                    &rebuilt.ended_at,
                    &rebuilt.n_tool_calls,
                    &rebuilt.models,
                    &tokens(t.input),
                    &tokens(t.output),
                    &tokens(t.cache_create_5m),
                    &tokens(t.cache_create_1h),
                    &tokens(t.cache_read),
                    &rebuilt.cost_usd,
                    &rebuilt.content_hash,
                    &parse_version,
                    &claimed.through,
                    &rebuilt.gz,
                    &rebuilt.first_prompt,
                    &claimed.captures,
                    &rebuilt.start.cwd,
                    &rebuilt.start.repo,
                    &rebuilt.start.branch,
                    &rebuilt.start.commit,
                    &rebuilt.start.source,
                ];
                let params: Vec<&(dyn ToSql + Sync)> = key.iter().chain(&rest).copied().collect();
                self.client
                    .execute(
                        "with done as (
                             update sessions set
                                 provider = $4, started_at = $5, ended_at = $6,
                                 n_tool_calls = $7, models = $8,
                                 tok_input = $9, tok_output = $10,
                                 tok_cache_create_5m = $11, tok_cache_create_1h = $12,
                                 tok_cache_read = $13, cost_usd = $14,
                                 content_hash = $15, parse_version = $16,
                                 rebuilt_through = $17, first_prompt = $19,
                                 rebuilt_captures = $20,
                                 cwd = $21, repo = $22, branch = $23,
                                 start_commit = $24, start_source = $25,
                                 claimed_at = null,
                                 rebuild_attempts = 0, rebuild_error = null
                             where org_id = $1 and session_id = $2 and claimed_at = $3
                             returning org_id, session_id
                         )
                         insert into session_blobs (org_id, session_id, gz)
                         select org_id, session_id, $18 from done
                         on conflict (org_id, session_id) do update set gz = excluded.gz",
                        &params,
                    )
                    .await
            }
            // Done with, as far as this version can tell: the document from any
            // earlier rebuild stays.
            SessionOutcome::Refused(reason) => {
                let rest: [&(dyn ToSql + Sync); 4] =
                    [&claimed.through, &parse_version, reason, &claimed.captures];
                let params: Vec<&(dyn ToSql + Sync)> = key.iter().chain(&rest).copied().collect();
                self.client
                    .execute(
                        "update sessions set
                             rebuilt_through = $4, parse_version = $5, rebuild_error = $6,
                             rebuilt_captures = $7,
                             claimed_at = null, rebuild_attempts = 0
                         where org_id = $1 and session_id = $2 and claimed_at = $3",
                        &params,
                    )
                    .await
            }
            SessionOutcome::Failed(reason) => {
                let rest: [&(dyn ToSql + Sync); 1] = [reason];
                let params: Vec<&(dyn ToSql + Sync)> = key.iter().chain(&rest).copied().collect();
                self.client
                    .execute(
                        "update sessions set
                             rebuild_attempts = rebuild_attempts + 1, rebuild_error = $4,
                             claimed_at = null
                         where org_id = $1 and session_id = $2 and claimed_at = $3",
                        &params,
                    )
                    .await
            }
        }
        .map_err(StoreError::Query)?;
        Ok(written > 0)
    }

    // ---- an organization's GitHub App (migrations/030_github.sql) ----

    /// The organization's GitHub App, if it has connected one.
    pub async fn github_app(&self, org_id: &str) -> Result<Option<GithubApp>, StoreError> {
        let Some(row) = self
            .client
            .query_opt(
                "select app_id, app_slug, client_id, owner_login, installation_id, private_key
                   from org_github where org_id = $1",
                &[&org_id],
            )
            .await
            .map_err(StoreError::Query)?
        else {
            return Ok(None);
        };
        let private_key =
            serde_json::from_value(row.get(5)).map_err(|source| StoreError::Sealed {
                what: format!("the GitHub App key of {org_id}"),
                source,
            })?;
        Ok(Some(GithubApp {
            app_id: row.get(0),
            app_slug: row.get(1),
            client_id: row.get(2),
            owner_login: row.get(3),
            installation_id: row.get(4),
            private_key,
        }))
    }

    // ---- task mining's datasets (migrations/029_datasets.sql) ----

    /// Claim the oldest dataset waiting to be mined: one queued, or one whose
    /// worker's lease lapsed, tried fewer than `max_attempts` times.
    ///
    /// An attempt is counted when it is claimed, not when it fails, so that a
    /// dataset that kills its worker every time cannot do so forever. A last
    /// attempt that never said how it ended has then left nothing to claim
    /// the dataset with, so a lapsed lease with no tries left is a failure,
    /// recorded here.
    pub async fn claim_dataset(
        &self,
        lease: std::time::Duration,
        max_attempts: i32,
    ) -> Result<Option<ClaimedDataset>, StoreError> {
        self.client
            .execute(
                "update datasets set status = 'failed', claimed_at = null, finished_at = now(),
                     error = 'the last of its ' || attempts || ' attempts stopped without finishing'
                 where status = 'running'
                   and claimed_at < now() - $1::double precision * interval '1 second'
                   and attempts >= $2",
                &[&lease.as_secs_f64(), &max_attempts],
            )
            .await
            .map_err(StoreError::Query)?;
        let row = self
            .client
            .query_opt(
                "update datasets d set status = 'running', claimed_at = now(),
                     attempts = attempts + 1
                 from (
                     select org_id, id from datasets
                     where (status = 'queued'
                            or (status = 'running'
                                and claimed_at < now() - $1::double precision * interval '1 second'))
                       and attempts < $2
                     order by created_at
                     limit 1
                     for update skip locked
                 ) due
                 where d.org_id = due.org_id and d.id = due.id
                 returning d.org_id, d.id, d.size, d.since, d.until, d.owners, d.attempts, d.claimed_at",
                &[&lease.as_secs_f64(), &max_attempts],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(row.map(|row| ClaimedDataset {
            org_id: row.get(0),
            id: row.get(1),
            size: row.get(2),
            since: row.get(3),
            until: row.get(4),
            owners: row.get(5),
            attempts: row.get(6),
            claimed_at: row.get(7),
        }))
    }

    /// Move the lease on, and add what the batch since the last renewal
    /// spent. False when the lease had lapsed: another worker may have the
    /// dataset, and this one stops.
    pub async fn renew_dataset(
        &self,
        dataset: &mut ClaimedDataset,
        spent_usd: f64,
    ) -> Result<bool, StoreError> {
        let row = self
            .client
            .query_opt(
                "update datasets set claimed_at = now(), spent_usd = spent_usd + $4
                 where org_id = $1 and id = $2 and claimed_at = $3
                 returning claimed_at",
                &[
                    &dataset.org_id,
                    &dataset.id,
                    &dataset.claimed_at,
                    &spent_usd,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        match row {
            Some(row) => {
                dataset.claimed_at = row.get(0);
                Ok(true)
            }
            None => Ok(false),
        }
    }

    /// Record the question and segmenter the dataset is mined under. Its
    /// candidates are the ones both name.
    ///
    /// When either differs from what an earlier attempt recorded -- the
    /// organization republished its signals, a deploy brought a new
    /// segmenter -- what that attempt cut no longer counts, so the sessions it
    /// finished are done again: labelled under this question (no calls where
    /// the question is the same) and segmented again. The sample is kept.
    pub async fn dataset_question(
        &self,
        dataset: &ClaimedDataset,
        fingerprint: &str,
        segmenter_version: i32,
    ) -> Result<bool, StoreError> {
        let row = self
            .client
            .query_one(
                // One snapshot: `before` reads the pair as it was, while the
                // update writes the new one.
                "with before as (
                     select fingerprint, segmenter_version from datasets
                      where org_id = $1 and id = $2 and claimed_at = $3
                 ),
                 recorded as (
                     update datasets set fingerprint = $4, segmenter_version = $5
                      where org_id = $1 and id = $2 and claimed_at = $3
                     returning 1
                 ),
                 reopened as (
                     update dataset_sessions set segmented_at = null
                      where org_id = $1 and dataset_id = $2
                        and exists (select 1 from before
                                     where fingerprint is distinct from $4
                                        or segmenter_version is distinct from $5)
                     returning 1
                 )
                 select count(*) from recorded",
                &[
                    &dataset.org_id,
                    &dataset.id,
                    &dataset.claimed_at,
                    &fingerprint,
                    &segmenter_version,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(row.get::<_, i64>(0) > 0)
    }

    /// Up to `limit` sessions for the dataset to label and segment next.
    ///
    /// Sessions an earlier attempt picked and did not finish come first.
    /// Otherwise new ones, at random: rebuilt, started in the dataset's
    /// window, on its owners' keys when it names any, and not picked before.
    /// Owner is the person whose key opened the session, as the Sessions tab
    /// has it.
    pub async fn pick_dataset_sessions(
        &self,
        dataset: &ClaimedDataset,
        limit: i64,
    ) -> Result<Vec<String>, StoreError> {
        let in_hand = self
            .client
            .query(
                "select session_id from dataset_sessions
                  where org_id = $1 and dataset_id = $2 and segmented_at is null
                  order by picked_at, session_id
                  limit $3",
                &[&dataset.org_id, &dataset.id, &limit],
            )
            .await
            .map_err(StoreError::Query)?;
        if !in_hand.is_empty() {
            return Ok(in_hand.iter().map(|row| row.get(0)).collect());
        }
        let picked = self
            .client
            .query(
                "insert into dataset_sessions (org_id, dataset_id, session_id)
                 select s.org_id, $2, s.session_id
                   from sessions s
                  where s.org_id = $1
                    and exists (select 1 from session_blobs b
                                 where b.org_id = s.org_id and b.session_id = s.session_id)
                    and ($3::timestamptz is null or s.started_at >= $3)
                    and ($4::timestamptz is null or s.started_at < $4)
                    and ($5::text[] is null
                         or exists (select 1 from api_keys k
                                     where k.id = s.key_id and k.org_id = s.org_id
                                       and k.user_id = any($5)))
                    -- The mining model's own sessions, on the Mining key: mining, not a developer.
                    and not exists (select 1 from org_sandbox m
                                     where m.org_id = s.org_id and m.mining_key_id = s.key_id)
                    and not exists (select 1 from dataset_sessions d
                                     where d.org_id = s.org_id and d.dataset_id = $2
                                       and d.session_id = s.session_id)
                  order by random()
                  limit $6
                 returning session_id",
                &[
                    &dataset.org_id,
                    &dataset.id,
                    &dataset.since,
                    &dataset.until,
                    &dataset.owners,
                    &limit,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(picked.iter().map(|row| row.get(0)).collect())
    }

    /// A session's document, as the rebuild wrote it.
    pub async fn session_document(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Option<crate::session::model::Session>, StoreError> {
        let Some(row) = self
            .client
            .query_opt(
                "select gz from session_blobs where org_id = $1 and session_id = $2",
                &[&org_id, &session_id],
            )
            .await
            .map_err(StoreError::Query)?
        else {
            return Ok(None);
        };
        let gz: Vec<u8> = row.get(0);
        let document = serde_json::from_reader(flate2::read::GzDecoder::new(gz.as_slice()))
            .map_err(|source| StoreError::Document {
                id: session_id.to_string(),
                source,
            })?;
        Ok(Some(document))
    }

    /// Replace a session's candidates under one question and segmenter with
    /// `candidates`, in one statement.
    pub async fn replace_candidates(
        &self,
        org_id: &str,
        session_id: &str,
        fingerprint: &str,
        segmenter_version: i32,
        candidates: &[crate::mine::Candidate],
    ) -> Result<(), StoreError> {
        let column = |f: fn(&crate::mine::Candidate) -> String| -> Vec<String> {
            candidates.iter().map(f).collect()
        };
        let agents = column(|c| c.agent_id.clone());
        let firsts = column(|c| c.first_request_id.clone());
        let lasts = column(|c| c.last_request_id.clone());
        let task_types = column(|c| c.task_type.clone());
        let turns: Vec<i32> = candidates.iter().map(|c| c.turns as i32).collect();
        let labels: Vec<serde_json::Value> = candidates
            .iter()
            .map(|c| serde_json::json!(c.labels))
            .collect();
        let prompts: Vec<Option<String>> =
            candidates.iter().map(|c| c.first_prompt.clone()).collect();
        // The rows it no longer has go, and the rest are written over: two
        // sets that do not meet, so one statement can do both.
        self.client
            .execute(
                "with fresh as (
                     select * from unnest($5::text[], $6::text[], $7::text[], $8::int[],
                                          $9::text[], $10::jsonb[], $11::text[])
                         as f(agent_id, first_request_id, last_request_id, turns,
                              task_type, labels, first_prompt)
                 ),
                 gone as (
                     delete from tr_candidates c
                      where c.org_id = $1 and c.session_id = $2
                        and c.fingerprint = $3 and c.segmenter_version = $4
                        and not exists (select 1 from fresh f
                                         where f.agent_id = c.agent_id
                                           and f.first_request_id = c.first_request_id)
                 )
                 insert into tr_candidates (org_id, session_id, agent_id, first_request_id,
                                            last_request_id, turns, task_type, labels,
                                            first_prompt, fingerprint, segmenter_version)
                 select $1, $2, agent_id, first_request_id, last_request_id, turns,
                        task_type, labels, first_prompt, $3, $4
                   from fresh
                 on conflict (org_id, session_id, fingerprint, segmenter_version,
                              agent_id, first_request_id)
                 do update set last_request_id = excluded.last_request_id,
                               turns = excluded.turns,
                               task_type = excluded.task_type,
                               labels = excluded.labels,
                               first_prompt = excluded.first_prompt,
                               created_at = now()",
                &[
                    &org_id,
                    &session_id,
                    &fingerprint,
                    &segmenter_version,
                    &agents,
                    &firsts,
                    &lasts,
                    &turns,
                    &task_types,
                    &labels,
                    &prompts,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(())
    }

    /// The dataset is done with this session.
    pub async fn session_segmented(
        &self,
        dataset: &ClaimedDataset,
        session_id: &str,
    ) -> Result<(), StoreError> {
        self.client
            .execute(
                "update dataset_sessions set segmented_at = now()
                  where org_id = $1 and dataset_id = $2 and session_id = $3",
                &[&dataset.org_id, &dataset.id, &session_id],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(())
    }

    /// How many candidates the dataset's sessions hold, under its question
    /// and segmenter.
    pub async fn dataset_candidates(&self, dataset: &ClaimedDataset) -> Result<i64, StoreError> {
        let row = self
            .client
            .query_one(
                "select count(*)
                   from datasets ds
                   join dataset_sessions d on d.org_id = ds.org_id and d.dataset_id = ds.id
                   join tr_candidates c on c.org_id = d.org_id and c.session_id = d.session_id
                                       and c.fingerprint = ds.fingerprint
                                       and c.segmenter_version = ds.segmenter_version
                  where ds.org_id = $1 and ds.id = $2",
                &[&dataset.org_id, &dataset.id],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(row.get(0))
    }

    /// Record what mining the dataset came to, while the lease is still this
    /// worker's. False when it had lapsed.
    pub async fn finish_dataset(
        &self,
        dataset: &ClaimedDataset,
        outcome: &DatasetOutcome,
        max_attempts: i32,
    ) -> Result<bool, StoreError> {
        let (status, error): (&str, Option<&str>) = match outcome {
            DatasetOutcome::Ready => ("ready", None),
            DatasetOutcome::Refused(reason) => ("failed", Some(reason)),
            DatasetOutcome::Failed(reason) if dataset.attempts >= max_attempts => {
                ("failed", Some(reason))
            }
            DatasetOutcome::Failed(reason) => ("queued", Some(reason)),
        };
        let written = self
            .client
            .execute(
                "update datasets set status = $4, error = $5, claimed_at = null,
                     finished_at = case when $4 = 'queued' then null else now() end
                 where org_id = $1 and id = $2 and claimed_at = $3",
                &[
                    &dataset.org_id,
                    &dataset.id,
                    &dataset.claimed_at,
                    &status,
                    &error,
                ],
            )
            .await
            .map_err(StoreError::Query)?;
        Ok(written > 0)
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
    signals, classifier_fingerprint, classifier_status, classifier_error, classifier_model,
    classifier_input_tokens, classifier_output_tokens, classifier_cost_usd,
    failover_ms, failover_status,
    -- Appended, not placed beside `key_prefix` where it belongs logically.
    -- The parameter list below is a 34-element array followed by 35 `push`
    -- calls, so a column inserted anywhere but the end renumbers every
    -- placeholder after it by hand -- across a `values` list of 69 that are
    -- matched to their columns by position alone and by nothing the compiler
    -- can check. Append is the one edit that cannot silently shift a value
    -- into the wrong column; every column since has been added here.
    org_id,
    remedies_applied,
    key_id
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
    $67,
    $68,
    $69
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

    /// `INSERT` matches values to columns by **position alone**, over 69 of
    /// them, with nothing the compiler can check in between: `insert` builds a
    /// 34-element array and then pushes 35 more, and the statement lists its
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

/// Queries checked against a real Postgres.
///
/// Ignored by default, on the same footing as the Redis-backed tests: they need
/// a server, and a suite that silently skips its only coverage of a surface is
/// worse than one that says it has none. Each test runs in a schema of its own,
/// so they are safe to run in parallel and none of them owns the database.
///
/// ```text
/// docker run -d --rm --name tuneloop-test-pg -p 5433:5432 \
///     -e POSTGRES_PASSWORD=test -e POSTGRES_DB=tuneloop_test postgres:17-alpine
/// TUNELOOP_TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:5433/tuneloop_test \
///     cargo test -p tuneloop-core postgres_backed -- --ignored
/// ```
///
/// This is where the milestone that made every key belong to an organization
/// gets its coverage. `019` deletes rows, the composite foreign key between
/// `organizations` and `org_config_versions` is circular, and neither is a
/// thing a unit test over Rust can have an opinion about.
#[cfg(test)]
mod postgres_backed {
    use super::*;
    use crate::keys::{hash_hex, prefix_of};

    /// The constraint a failure names, which is the only part of a Postgres
    /// error that says *which* rule was broken -- `Display` renders every one
    /// of them as "db error".
    fn violated(error: &tokio_postgres::Error) -> &str {
        error
            .as_db_error()
            .and_then(|db| db.constraint())
            .unwrap_or_else(|| panic!("expected a constraint violation, got: {error:?}"))
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    /// A connection whose every unqualified name resolves into a schema nobody
    /// else is using.
    async fn scratch() -> (Store, String) {
        let url = std::env::var("TUNELOOP_TEST_DATABASE_URL")
            .expect("TUNELOOP_TEST_DATABASE_URL must name a database for these tests");
        let store = Store::connect(&url).await.expect("connecting");

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let schema = format!("t{unique}_{:x}", std::process::id());
        store
            .client
            .batch_execute(&format!(
                "create schema {schema}; set search_path to {schema}"
            ))
            .await
            .expect("a schema of our own");
        (store, schema)
    }

    async fn migrated() -> (Store, String) {
        let (store, schema) = scratch().await;
        store.migrate().await.expect("migrating");
        (store, schema)
    }

    async fn org(store: &Store, id: &str) {
        store
            .client
            .execute(
                "insert into organizations (id, name, slug) values ($1, $1, $1)",
                &[&id],
            )
            .await
            .expect("creating an organization");
    }

    /// A gateway key, inserted the way the control plane mints one. The gateway
    /// only reads `api_keys`; `keys.ts` is the one writer.
    struct TestKey {
        id: String,
        hash: String,
        prefix: String,
    }

    async fn key(
        store: &Store,
        org_id: &str,
        name: &str,
    ) -> Result<TestKey, tokio_postgres::Error> {
        let raw = format!("tl_sk_{org_id}_{name}");
        let key = TestKey {
            id: format!("k_{name}"),
            hash: hash_hex(&raw),
            prefix: prefix_of(&raw),
        };
        store
            .client
            .execute(
                "insert into api_keys (id, org_id, user_id, name, prefix, hash)
                 values ($1, $2, 'u_test', $3, $4, $5)",
                &[&key.id, &org_id, &name, &key.prefix, &key.hash],
            )
            .await?;
        Ok(key)
    }

    async fn publish(store: &Store, org_id: &str, version: i64, compiled: serde_json::Value) {
        store
            .client
            .execute(
                "insert into org_config_versions (org_id, version, compiled)
                 values ($1, $2, $3)",
                &[&org_id, &version, &compiled],
            )
            .await
            .expect("publishing");
    }

    /// The upgrade as it actually happens: a database that has been running
    /// this gateway, with keys in it, meeting 017-019 for the first time.
    ///
    /// Constructed by applying everything *before* those three and recording it
    /// as done. Everything after them used to be applied too, but `026` reads
    /// `api_keys.org_id`, which a database without `019` does not have; real
    /// deployments met the later migrations in order.
    /// The assertion is the destructive one -- keys that predate organizations
    /// are deleted rather than assigned one -- and it is the only statement in
    /// the whole milestone that cannot be undone by deploying the old binary.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn keys_that_predate_organizations_are_deleted_by_the_upgrade() {
        let (store, _schema) = scratch().await;

        store
            .client
            .batch_execute(
                "create table if not exists schema_migrations (
                     version text primary key,
                     applied_at timestamptz not null default now())",
            )
            .await
            .expect("the ledger");
        let before = |version: &str| version < "017";
        for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| before(v)) {
            store.client.batch_execute(sql).await.expect(version);
            store
                .client
                .execute(
                    "insert into schema_migrations (version) values ($1)",
                    &[version],
                )
                .await
                .expect("recording");
        }

        store
            .client
            .execute(
                "insert into api_keys (id, name, prefix, hash)
                 values ('k_old', 'laptop', 'tl_sk_oldkey', 'deadbeef')",
                &[],
            )
            .await
            .expect("a key from before organizations existed");

        let applied = store.migrate().await.expect("the upgrade");
        let outstanding: Vec<String> = MIGRATIONS
            .iter()
            .map(|(v, _)| v.to_string())
            .filter(|v| !before(v))
            .collect();
        assert_eq!(
            applied, outstanding,
            "everything from the organization migrations on should have been outstanding"
        );

        let remaining: i64 = store
            .client
            .query_one("select count(*) from api_keys", &[])
            .await
            .expect("counting")
            .get(0);
        assert_eq!(
            remaining, 0,
            "a key with no organization cannot be given one, so it goes"
        );

        // And the column it could not satisfy is now mandatory, which is what
        // makes the deletion a one-off rather than a thing that recurs.
        let nullable: String = store
            .client
            .query_one(
                "select is_nullable from information_schema.columns
                 where table_schema = current_schema()
                   and table_name = 'api_keys' and column_name = 'org_id'",
                &[],
            )
            .await
            .expect("describing api_keys")
            .get(0);
        assert_eq!(nullable, "NO");
    }

    /// Running the whole set twice must be a no-op the second time. The two
    /// `add constraint` statements have no `if not exists` form and are guarded
    /// by hand, which is exactly the kind of guard that is wrong until it runs.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn migrating_twice_changes_nothing_the_second_time() {
        let (store, _schema) = migrated().await;
        let again = store.migrate().await.expect("migrating again");
        assert!(again.is_empty(), "nothing should have been outstanding");

        // The ledger is not the only thing being asserted: run the two guarded
        // files' statements directly, as a database with a wiped ledger would.
        for (version, sql) in MIGRATIONS {
            if version.starts_with("018") || version.starts_with("019") {
                store
                    .client
                    .batch_execute(sql)
                    .await
                    .unwrap_or_else(|error| panic!("re-running {version}: {error}"));
            }
        }
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_key_cannot_name_an_organization_that_does_not_exist() {
        let (store, _schema) = migrated().await;
        let error = key(&store, "org_nobody", "laptop")
            .await
            .err()
            .expect("a key must not hang from nothing");
        assert_eq!(violated(&error), "api_keys_org_id_fkey");
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn every_key_answers_with_its_own_organization() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;

        let alpha = key(&store, "org_alpha", "alpha").await.unwrap();
        let beta = key(&store, "org_beta", "beta").await.unwrap();

        let active = store.active_keys().await.expect("reading the set");
        let found = |hash: &str| {
            active
                .iter()
                .find(|(h, _)| h == hash)
                .map(|(_, identity)| identity.clone())
        };
        let alpha_identity = found(&alpha.hash).expect("alpha's key");
        let beta_identity = found(&beta.hash).expect("beta's key");

        assert_eq!(alpha_identity.org_id, "org_alpha");
        assert_eq!(alpha_identity.key_id, alpha.id);
        assert_eq!(alpha_identity.prefix, alpha.prefix);
        assert_eq!(alpha_identity.expires_at_ms, None);
        assert_eq!(beta_identity.org_id, "org_beta");
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_revoked_key_leaves_the_set_and_a_lately_expired_one_does_not() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;

        let revoked = key(&store, "org_alpha", "revoked").await.unwrap();
        let lately = key(&store, "org_alpha", "lately").await.unwrap();
        let ancient = key(&store, "org_alpha", "ancient").await.unwrap();
        store
            .client
            .batch_execute(&format!(
                "update api_keys set revoked_at = now() where id = '{}';
                 update api_keys set expires_at = now() - interval '1 hour' where id = '{}';
                 update api_keys set expires_at = now() - interval '30 days' where id = '{}'",
                revoked.id, lately.id, ancient.id
            ))
            .await
            .unwrap();

        let active = store.active_keys().await.expect("reading the set");
        let holds = |hash: &str| active.iter().any(|(h, _)| h == hash);

        assert!(!holds(&revoked.hash), "revocation is authoritative");
        // Still held, deliberately: the request path refuses it exactly, and
        // the query's job is only to stop the payload growing forever.
        assert!(
            holds(&lately.hash),
            "a key that expired an hour ago is still loaded, and refused in process"
        );
        assert!(!holds(&ancient.hash), "and one from last month is not");

        let lately_identity = active
            .iter()
            .find(|(h, _)| h == &lately.hash)
            .map(|(_, i)| i.clone())
            .unwrap();
        assert!(
            lately_identity.has_expired(now_ms()),
            "the expiry has to survive the round trip, or the in-process check has nothing to read"
        );
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn an_organization_that_has_published_nothing_points_at_nothing() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        publish(&store, "org_beta", 1, serde_json::json!({"providers": []})).await;
        store
            .client
            .execute(
                "update organizations set active_config_version = 1 where id = 'org_beta'",
                &[],
            )
            .await
            .unwrap();

        let pointers = store.org_pointers().await.expect("reading pointers");
        assert_eq!(
            pointers,
            vec![
                OrgPointer {
                    org_id: "org_alpha".into(),
                    active_config_version: None
                },
                OrgPointer {
                    org_id: "org_beta".into(),
                    active_config_version: Some(1)
                },
            ]
        );
    }

    /// The composite key, which is the whole reason 018 exists as its own file.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_pointer_cannot_name_another_organizations_version() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        publish(&store, "org_beta", 7, serde_json::json!({"providers": []})).await;

        let error = store
            .client
            .execute(
                "update organizations set active_config_version = 7 where id = 'org_alpha'",
                &[],
            )
            .await
            .expect_err("alpha has published no version 7");
        assert_eq!(violated(&error), "organizations_active_config_version_fkey");

        // And a version nobody published at all is refused the same way.
        assert!(store
            .client
            .execute(
                "update organizations set active_config_version = 99 where id = 'org_beta'",
                &[],
            )
            .await
            .is_err());
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn snapshots_answers_exactly_the_pairs_it_was_asked_for() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        publish(&store, "org_alpha", 1, serde_json::json!({"n": "alpha-1"})).await;
        publish(&store, "org_alpha", 2, serde_json::json!({"n": "alpha-2"})).await;
        publish(&store, "org_beta", 1, serde_json::json!({"n": "beta-1"})).await;

        // In steady state nothing has changed and this is the call that gets
        // made, so it must cost nothing rather than fetch everything.
        assert!(store.snapshots(&[]).await.unwrap().is_empty());

        let mut found = store
            .snapshots(&[("org_alpha".into(), 2), ("org_beta".into(), 1)])
            .await
            .expect("fetching");
        found.sort_by(|a, b| a.org_id.cmp(&b.org_id));

        assert_eq!(found.len(), 2);
        assert_eq!(found[0].org_id, "org_alpha");
        assert_eq!(found[0].version, 2);
        assert_eq!(found[0].compiled["n"], "alpha-2");
        assert_eq!(found[1].compiled["n"], "beta-1");

        // The pair is what is matched, not either half of it: asking for a
        // version one org has and another does not must not cross the wires.
        let crossed = store
            .snapshots(&[("org_beta".into(), 2)])
            .await
            .expect("fetching");
        assert!(crossed.is_empty(), "beta has no version 2: {crossed:?}");
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn deleting_an_organization_takes_its_keys_and_its_versions_with_it() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        publish(&store, "org_alpha", 1, serde_json::json!({"providers": []})).await;
        store
            .client
            .execute(
                "update organizations set active_config_version = 1 where id = 'org_alpha'",
                &[],
            )
            .await
            .unwrap();
        key(&store, "org_alpha", "laptop").await.unwrap();

        // Including while the circular pointer is set, which is the case that
        // would deadlock a naive pair of constraints.
        store
            .client
            .execute("delete from organizations where id = 'org_alpha'", &[])
            .await
            .expect("an organization can be deleted");

        assert!(store.active_keys().await.unwrap().is_empty());
        assert!(store.org_pointers().await.unwrap().is_empty());
        let versions: i64 = store
            .client
            .query_one("select count(*) from org_config_versions", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(versions, 0);
    }

    /// A turn on the classification queue, inserted directly.
    ///
    /// Not through `Store::insert`: what the queue selects on is four columns,
    /// and building a whole `CaptureRecord` to exercise them would tie this
    /// test to every future change of that struct.
    async fn queued(store: &Store, id: &str, org_id: &str, age_s: i64) {
        let received_at =
            std::time::SystemTime::now() - std::time::Duration::from_secs(age_s as u64);
        store
            .client
            .execute(
                "insert into requests (
                     id, received_at, key_prefix, provider_id, upstream, model_upstream,
                     path, stream, status, duration_ms, usage_source, request_bytes,
                     response_bytes, record, turn_kind, org_id
                 ) values ($1, $2, 'tl_sk_test', 'p', 'http', 'http',
                     '/v1/messages', false, 200, 1, 'absent', 0, 0,
                     '{\"request_headers\": {\"x-test\": \"1\"}}'::jsonb, 'user', $3)",
                &[&id, &received_at, &org_id],
            )
            .await
            .expect("queueing a turn");
    }

    /// 025's column, written by `insert` from the record: what was applied, in
    /// order, and null -- not `{}` -- on the row nothing was applied to, which
    /// is nearly every row.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_remedies_applied_land_in_their_column() {
        let (store, _schema) = migrated().await;
        let mut reshaped = crate::spool::tests::record("reshaped", 1_791_564_306_159);
        reshaped.remedies_applied = vec![
            "legacy_thinking:4096".to_string(),
            "system_as_user_turn".to_string(),
        ];
        let untouched = crate::spool::tests::record("untouched", 1_791_564_306_160);
        for record in [&reshaped, &untouched] {
            assert!(store.insert(record, None, None).await.expect("inserts"));
        }

        let column = |row: tokio_postgres::Row| row.get::<_, Option<Vec<String>>>(0);
        let select = "select remedies_applied from requests where id = $1";
        assert_eq!(
            column(
                store
                    .client
                    .query_one(select, &[&"reshaped"])
                    .await
                    .unwrap()
            ),
            Some(reshaped.remedies_applied.clone())
        );
        assert_eq!(
            column(
                store
                    .client
                    .query_one(select, &[&"untouched"])
                    .await
                    .unwrap()
            ),
            None
        );
    }

    /// 027's column, written by `insert` from the record: the key a request
    /// authenticated with, and null for a frame spooled before the gateway
    /// recorded one.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_key_id_lands_in_its_column() {
        let (store, _schema) = migrated().await;
        let keyed = crate::spool::tests::record("keyed", 1_791_564_306_159);
        let mut older = crate::spool::tests::record("older", 1_791_564_306_160);
        older.key_id = None;
        for record in [&keyed, &older] {
            assert!(store.insert(record, None, None).await.expect("inserts"));
        }

        let select = "select key_id from requests where id = $1";
        let key_id = |row: tokio_postgres::Row| row.get::<_, Option<String>>(0);
        assert_eq!(
            key_id(store.client.query_one(select, &[&"keyed"]).await.unwrap()).as_deref(),
            Some("k_test")
        );
        assert_eq!(
            key_id(store.client.query_one(select, &[&"older"]).await.unwrap()),
            None
        );
    }

    // ---- sessions ----

    /// A captured request in session `session`, `age_s` seconds old.
    fn in_session(id: &str, session: &str, age_s: u64) -> CaptureRecord {
        let mut record = crate::spool::tests::record(id, now_ms() - age_s * 1000);
        record.session_id = Some(session.to_string());
        record
    }

    /// One of the harness's own calls in session `session`, tagged as the
    /// routing shadow tags it.
    fn side_call(id: &str, session: &str, age_s: u64, kind: &str) -> CaptureRecord {
        let mut record = in_session(id, session, age_s);
        record.turn_kind = Some("harness".into());
        record.harness_prompt_kind = Some(kind.into());
        record
    }

    /// The session's `captures`, or `None` when it has no row.
    async fn captures_of(store: &Store, session: &str) -> Option<i64> {
        store
            .client
            .query_opt(
                "select captures from sessions where org_id = 'org_test' and session_id = $1",
                &[&session],
            )
            .await
            .unwrap()
            .map(|row| row.get(0))
    }

    fn claim() -> SessionClaim {
        SessionClaim {
            idle: std::time::Duration::from_secs(600),
            lease: std::time::Duration::from_secs(300),
            max_attempts: 3,
            parse_version: 1,
            limit: 10,
        }
    }

    fn rebuilt() -> SessionOutcome {
        SessionOutcome::Rebuilt(Box::new(RebuiltSession {
            provider: "anthropic".into(),
            started_at: None,
            ended_at: None,
            n_tool_calls: 0,
            models: vec!["claude-opus-5".into()],
            tokens: Default::default(),
            cost_usd: Some(0.5),
            content_hash: "hash".into(),
            first_prompt: Some("fix the flaky test".into()),
            start: SessionStart {
                cwd: Some("/Users/b/router".into()),
                repo: Some("tuneloop/router".into()),
                branch: Some("main".into()),
                commit: Some("6c66040".into()),
                source: Some("claude_code_git_status".into()),
            },
            gz: vec![1, 2, 3],
        }))
    }

    async fn insert(store: &Store, record: CaptureRecord) {
        store.insert(&record, None, None).await.expect("inserts");
    }

    async fn claimed_ids(store: &Store) -> Vec<String> {
        let mut ids: Vec<String> = store
            .claim_sessions(&claim())
            .await
            .expect("claims")
            .into_iter()
            .map(|c| c.session_id)
            .collect();
        ids.sort();
        ids
    }

    /// A second connection onto the same scratch schema: another worker.
    async fn another_worker(schema: &str) -> Store {
        let url = std::env::var("TUNELOOP_TEST_DATABASE_URL").unwrap();
        let store = Store::connect(&url).await.expect("connecting");
        store
            .client
            .batch_execute(&format!("set search_path to {schema}"))
            .await
            .unwrap();
        store
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_captured_request_keeps_its_session_current() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 3600)).await;
        insert(&store, in_session("r0", "s1", 7200)).await;

        let row = store
            .client
            .query_one(
                "select source, key_id, first_request_at, last_request_at
                   from sessions where org_id = 'org_test' and session_id = 's1'",
                &[],
            )
            .await
            .expect("the session has a row");
        assert_eq!(row.get::<_, String>(0), "claude-code");
        assert_eq!(row.get::<_, Option<String>>(1).as_deref(), Some("k_test"));
        let first: std::time::SystemTime = row.get(2);
        let last: std::time::SystemTime = row.get(3);
        // An older request arriving late moves the start back, not the end.
        assert!(last.duration_since(first).unwrap() >= std::time::Duration::from_secs(3599));

        // A request with no session is no session's.
        let mut loose = crate::spool::tests::record("r2", now_ms());
        loose.session_id = None;
        insert(&store, loose).await;
        let count: i64 = store
            .client
            .query_one("select count(*) from sessions", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(count, 1);
    }

    /// A harness's housekeeping under an id of its own -- Codex naming a
    /// thread, Claude Code reading its rate limits -- is no session of the
    /// developer's, and a row for it is one the rebuild can only refuse: there
    /// is no request on the main thread to rebuild. The request itself is
    /// still written.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_side_call_alone_opens_no_session() {
        let (store, _schema) = migrated().await;
        insert(
            &store,
            side_call("title", "s_title", 3600, "conversation_title"),
        )
        .await;
        insert(&store, side_call("probe", "s_probe", 3600, "quota_probe")).await;

        assert_eq!(captures_of(&store, "s_title").await, None);
        assert_eq!(captures_of(&store, "s_probe").await, None);
        assert!(claimed_ids(&store).await.is_empty());
        assert_eq!(store.count().await.unwrap(), 2, "both requests are kept");
    }

    /// Some harnesses send their side calls under the session's own id:
    /// opencode titles the conversation inside it, and Claude Code's caption
    /// and suggestion calls ride on the main thread. Those count toward the
    /// session as any request does, so one written after a rebuild makes the
    /// session due again and its cost reaches the totals. One written before
    /// the session's first real request -- the writer drains in completion
    /// order -- opens nothing, and that request opens the session for both.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_side_call_counts_toward_a_session_already_open() {
        let (store, _schema) = migrated().await;
        insert(&store, side_call("title", "s1", 7190, "conversation_title")).await;
        assert_eq!(captures_of(&store, "s1").await, None, "nothing open yet");
        insert(&store, in_session("ask", "s1", 7200)).await;
        assert_eq!(captures_of(&store, "s1").await, Some(1));

        let claimed = store.claim_sessions(&claim()).await.unwrap();
        assert!(store
            .finish_session(&claimed[0], 1, &rebuilt())
            .await
            .unwrap());
        assert!(claimed_ids(&store).await.is_empty(), "rebuilt and quiet");

        insert(
            &store,
            side_call("suggest", "s1", 3600, "next_prompt_suggestion"),
        )
        .await;
        assert_eq!(captures_of(&store, "s1").await, Some(2));
        let claimed = store.claim_sessions(&claim()).await.unwrap();
        assert_eq!(claimed.len(), 1, "due again");
        let turns = store
            .session_turns("org_test", "s1", claimed[0].through)
            .await
            .unwrap();
        let ids: Vec<&str> = turns.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["ask", "title", "suggest"]);
    }

    /// A side call keeps the rule every request keeps: on another person's
    /// key it leaves the session alone, and on the owner's rotated key it
    /// counts.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_side_call_on_another_persons_key_leaves_the_session_alone() {
        let (store, _schema) = migrated().await;
        alice_rotates_and_bob_names_her_session(&store).await;
        assert_eq!(
            captures_of(&store, "s1").await,
            Some(2),
            "Bob's ask is not hers"
        );

        let on = |id: &str, key: &str| {
            let mut record = side_call(id, "s1", 6000, "activity_summary");
            record.key_id = Some(key.to_string());
            record
        };
        insert(&store, on("bobs", "k_bob")).await;
        assert_eq!(captures_of(&store, "s1").await, Some(2));
        insert(&store, on("alices", "k_alice2")).await;
        assert_eq!(captures_of(&store, "s1").await, Some(3));
    }

    /// 038: the sessions a side call opened before the capture writer stopped
    /// opening them go, and nothing that is anyone's work goes with them. A
    /// session rebuilt or picked for a dataset is kept whatever its requests,
    /// as is one with no requests to judge it by; requests are never touched.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_sessions_only_side_calls_opened_are_deleted() {
        let (store, _schema) = migrated().await;
        insert(
            &store,
            side_call("title", "s_title", 3600, "conversation_title"),
        )
        .await;
        insert(&store, side_call("probe", "s_probe", 3600, "quota_probe")).await;
        insert(&store, side_call("probe2", "s_probe", 3500, "quota_probe")).await;
        insert(&store, in_session("ask", "s_work", 3600)).await;
        insert(
            &store,
            side_call("suggest", "s_work", 3500, "next_prompt_suggestion"),
        )
        .await;
        insert(
            &store,
            side_call("rebuilt", "s_rebuilt", 3600, "quota_probe"),
        )
        .await;
        insert(&store, side_call("picked", "s_picked", 3600, "quota_probe")).await;
        // The same id in another organization, where it is real work: only
        // the organization's own requests judge a session.
        let mut elsewhere = in_session("elsewhere", "s_title", 3600);
        elsewhere.org_id = Some("org_other".into());
        insert(&store, elsewhere).await;

        // The rows the capture writer used to open for side calls, and one
        // with no requests at all.
        for session in ["s_title", "s_probe", "s_rebuilt", "s_picked", "s_empty"] {
            store
                .client
                .execute(
                    "insert into sessions (org_id, session_id, source, key_id,
                                           first_request_at, last_request_at, captures)
                     values ('org_test', $1, 'claude-code', 'k_test', now(), now(), 1)
                     on conflict do nothing",
                    &[&session],
                )
                .await
                .expect("a session as the writer used to open it");
        }
        store
            .client
            .batch_execute(
                "insert into session_blobs (org_id, session_id, gz)
                     values ('org_test', 's_rebuilt', '\\x00')",
            )
            .await
            .unwrap();
        dataset_row(&store, "org_test", "d1", None, None).await;
        store
            .client
            .batch_execute(
                "insert into dataset_sessions (org_id, dataset_id, session_id)
                     values ('org_test', 'd1', 's_picked')",
            )
            .await
            .unwrap();
        let requests = store.count().await.unwrap();

        let (_, sql) = MIGRATIONS
            .iter()
            .find(|(v, _)| v.starts_with("038"))
            .expect("registered");
        store.client.batch_execute(sql).await.expect("038");

        let mut left: Vec<(String, String)> = store
            .client
            .query("select org_id, session_id from sessions", &[])
            .await
            .unwrap()
            .iter()
            .map(|row| (row.get(0), row.get(1)))
            .collect();
        left.sort();
        let expected: Vec<(String, String)> = [
            ("org_other", "s_title"),
            ("org_test", "s_empty"),
            ("org_test", "s_picked"),
            ("org_test", "s_rebuilt"),
            ("org_test", "s_work"),
        ]
        .iter()
        .map(|(org, session)| (org.to_string(), session.to_string()))
        .collect();
        assert_eq!(left, expected);
        assert_eq!(store.count().await.unwrap(), requests);
    }

    /// Every client's sessions are rebuilt, not a list of known ones: a client
    /// with no tool vocabulary still has a conversation.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_session_from_any_client_is_claimed() {
        let (store, _schema) = migrated().await;
        let mut record = in_session("r1", "s1", 3600);
        record.harness = Some("hermes".into());
        insert(&store, record).await;
        assert_eq!(claimed_ids(&store).await, ["s1"]);
    }

    /// The exit criterion: two workers, and each idle session goes to exactly
    /// one of them. Still-active sessions go to neither.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn each_idle_session_is_claimed_by_exactly_one_worker() {
        let (store, schema) = migrated().await;
        for n in 0..6 {
            insert(&store, in_session(&format!("r{n}"), &format!("s{n}"), 3600)).await;
        }
        insert(&store, in_session("active", "busy", 5)).await;
        let other = another_worker(&schema).await;

        let rules = claim();
        let (a, b) = tokio::join!(store.claim_sessions(&rules), other.claim_sessions(&rules));
        let mut all: Vec<String> = a
            .unwrap()
            .into_iter()
            .chain(b.unwrap())
            .map(|c| c.session_id)
            .collect();
        all.sort();
        assert_eq!(all, ["s0", "s1", "s2", "s3", "s4", "s5"]);
        // And nothing more for anyone while the claims hold.
        assert!(claimed_ids(&store).await.is_empty());
        assert!(claimed_ids(&other).await.is_empty());
    }

    /// A session belongs to the person whose key opened it. Its id is no
    /// secret -- the usage list shows it to every member -- so a request on
    /// someone else's key that names it must neither take the session over
    /// (whose it is decides who may read it) nor join its transcript. The
    /// same person on a second key, rotated mid-session, is still the session.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_request_on_another_persons_key_neither_takes_a_session_nor_joins_it() {
        let (store, _schema) = migrated().await;
        alice_rotates_and_bob_names_her_session(&store).await;

        let row = store
            .client
            .query_one(
                "select key_id, last_request_at from sessions where session_id = 's1'",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, Option<String>>(0).as_deref(), Some("k_alice"));
        let last: std::time::SystemTime = row.get(1);
        let r2_at =
            std::time::UNIX_EPOCH + std::time::Duration::from_millis(now_ms() - 7100 * 1000);
        let skew = last.duration_since(r2_at).unwrap_or_else(|e| e.duration());
        assert!(
            skew < std::time::Duration::from_secs(5),
            "Bob's request did not move it"
        );

        let turns = store
            .session_turns("org_test", "s1", std::time::SystemTime::now())
            .await
            .unwrap();
        let ids: Vec<&str> = turns.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["r1", "r2"]);
    }

    /// Labelling a session reads the session `session_turns` reads. Bob's
    /// request names Alice's session and is not part of it, so it is not
    /// labelled on her session's account nor read back as one of its turns.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn labelling_a_session_reaches_only_the_requests_that_are_part_of_it() {
        let (store, _schema) = migrated().await;
        alice_rotates_and_bob_names_her_session(&store).await;
        let sessions = ["s1".to_string()];

        let mut claimed = ids(store
            .claim_for_classification("org_test", ClassifyScope::Sessions(&sessions), 20)
            .await
            .expect("claiming"));
        claimed.sort();
        assert_eq!(claimed, ["r1", "r2"]);
        assert_eq!(status_of(&store, "r3").await, None);

        let plan = serde_json::json!({"task_type": "coding:plan"});
        for id in ["r1", "r2", "r3"] {
            answered(&store, id, "ok", Some("fp_before"), Some(plan.clone())).await;
        }
        let offered = store
            .answered_under_another_question("org_test", &sessions, "fp_now", 20)
            .await
            .expect("selecting");
        assert_eq!(ids(offered), ["r1", "r2"]);

        for id in ["r1", "r2", "r3"] {
            evidence(&store, id, "fp_now", "ok", Some(plan.clone())).await;
        }
        let labels = store
            .turn_labels("org_test", "s1", "fp_now", &[])
            .await
            .expect("reading labels");
        assert_eq!(labels.keys().collect::<Vec<_>>(), ["r1", "r2"]);
    }

    /// Alice opens `s1` on one key and goes on with it on a second, and Bob's
    /// newest request names it: `r1`, `r2` and `r3`, each a developer's turn.
    async fn alice_rotates_and_bob_names_her_session(store: &Store) {
        org(store, "org_test").await;
        for (id, user) in [
            ("k_alice", "u_alice"),
            ("k_alice2", "u_alice"),
            ("k_bob", "u_bob"),
        ] {
            store
                .client
                .execute(
                    "insert into api_keys (id, org_id, user_id, name, prefix, hash)
                     values ($1, 'org_test', $2, $1, $1, $1)",
                    &[&id, &user],
                )
                .await
                .unwrap();
        }
        let on = |id: &str, age_s: u64, key: &str| {
            let mut record = in_session(id, "s1", age_s);
            record.key_id = Some(key.to_string());
            record.turn_kind = Some("user".into());
            record
        };
        insert(store, on("r1", 7200, "k_alice")).await;
        insert(store, on("r2", 7100, "k_alice2")).await;
        // The newest request, from someone else.
        insert(store, on("r3", 7000, "k_bob")).await;
    }

    /// A request written after its session was rebuilt, though received before
    /// the session's newest -- a long one that finished late, a spool drained
    /// after an outage -- makes the session due again. Judged by received
    /// time it changed nothing, and was left out of the session for good.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_request_written_late_makes_a_rebuilt_session_due_again() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 7200)).await;
        insert(&store, in_session("r3", "s1", 3600)).await;
        let claimed = store.claim_sessions(&claim()).await.unwrap();
        assert!(store
            .finish_session(&claimed[0], 1, &rebuilt())
            .await
            .unwrap());
        assert!(claimed_ids(&store).await.is_empty(), "rebuilt and quiet");

        // Received between the two, written only now.
        insert(&store, in_session("r2", "s1", 5400)).await;
        assert_eq!(claimed_ids(&store).await, ["s1"]);
    }

    /// A late request also earns back a session's tries, as a newer one
    /// does: whatever failed may not be what it brings. Otherwise a session
    /// out of tries stays out though it now has requests it never saw.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_request_written_late_gives_a_failing_session_its_tries_back() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 7200)).await;
        insert(&store, in_session("r3", "s1", 3600)).await;
        store
            .client
            .execute("update sessions set rebuild_attempts = 5", &[])
            .await
            .unwrap();
        assert!(claimed_ids(&store).await.is_empty(), "out of tries");

        // Received between the two, written only now.
        insert(&store, in_session("r2", "s1", 5400)).await;
        assert_eq!(claimed_ids(&store).await, ["s1"]);
    }

    /// The other exit criterion: a session rebuilt and then resumed is due
    /// again, once it has gone quiet again.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_session_that_resumes_is_rebuilt_again() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 7200)).await;
        let claimed = store.claim_sessions(&claim()).await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert!(store
            .finish_session(&claimed[0], 1, &rebuilt())
            .await
            .unwrap());
        let gz: Vec<u8> = store
            .client
            .query_one("select gz from session_blobs where session_id = 's1'", &[])
            .await
            .expect("the document is stored")
            .get(0);
        assert_eq!(gz, [1, 2, 3]);
        let first_prompt: Option<String> = store
            .client
            .query_one(
                "select first_prompt from sessions where session_id = 's1'",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(first_prompt.as_deref(), Some("fix the flaky test"));
        let start = store
            .client
            .query_one(
                "select cwd, repo, branch, start_commit, start_source from sessions where session_id = 's1'",
                &[],
            )
            .await
            .unwrap();
        let column = |i: usize| start.get::<_, Option<String>>(i);
        assert_eq!(
            (column(0), column(1), column(2), column(3), column(4)),
            (
                Some("/Users/b/router".into()),
                Some("tuneloop/router".into()),
                Some("main".into()),
                Some("6c66040".into()),
                Some("claude_code_git_status".into())
            )
        );
        assert!(claimed_ids(&store).await.is_empty(), "rebuilt and quiet");

        // Resumed, but still active: not yet.
        insert(&store, in_session("r2", "s1", 5)).await;
        assert!(claimed_ids(&store).await.is_empty());
        // Quiet again.
        insert(&store, in_session("r3", "s1", 3600)).await;
        store
            .client
            .execute(
                "update sessions set last_request_at = now() - interval '1 hour'",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(claimed_ids(&store).await, ["s1"]);
    }

    /// A worker that died holding a claim loses it when the lease lapses, and
    /// cannot then overwrite whoever took the session over.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_lapsed_claim_is_taken_over_and_cannot_finish() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 7200)).await;
        let stale = store.claim_sessions(&claim()).await.unwrap().remove(0);
        store
            .client
            .execute(
                "update sessions set claimed_at = now() - interval '1 hour'",
                &[],
            )
            .await
            .unwrap();
        let fresh = store.claim_sessions(&claim()).await.unwrap();
        assert_eq!(fresh.len(), 1, "taken over");
        assert!(!store.finish_session(&stale, 1, &rebuilt()).await.unwrap());
        assert!(store
            .finish_session(&fresh[0], 1, &rebuilt())
            .await
            .unwrap());
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn failures_are_retried_and_then_left_alone() {
        let (store, _schema) = migrated().await;
        insert(&store, in_session("r1", "s1", 7200)).await;
        for _ in 0..3 {
            let claimed = store.claim_sessions(&claim()).await.unwrap();
            assert_eq!(claimed.len(), 1);
            let failed = SessionOutcome::Failed("blob unavailable".into());
            assert!(store.finish_session(&claimed[0], 1, &failed).await.unwrap());
        }
        assert!(claimed_ids(&store).await.is_empty(), "three strikes");

        // A refusal is not retried at all until something changes.
        insert(&store, in_session("r2", "s2", 7200)).await;
        let claimed = store.claim_sessions(&claim()).await.unwrap();
        let refused = SessionOutcome::Refused("not decoded yet".into());
        assert!(store
            .finish_session(&claimed[0], 1, &refused)
            .await
            .unwrap());
        assert!(claimed_ids(&store).await.is_empty());
        // A new version of the rebuild is something changing.
        let mut next = claim();
        next.parse_version = 2;
        let again = store.claim_sessions(&next).await.unwrap();
        let ids: Vec<&str> = again.iter().map(|c| c.session_id.as_str()).collect();
        assert!(ids.contains(&"s2"), "{ids:?}");
    }

    /// Every request up to the claim, in order, with what the rebuild reads.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_sessions_turns_are_read_in_order_up_to_the_claim() {
        let (store, _schema) = migrated().await;
        let mut first = in_session("r1", "s1", 7200);
        first.usage.cache_creation_tokens = 40;
        first.turn_kind = Some("user".into());
        insert(&store, first).await;
        let mut side = in_session("r2", "s1", 7100);
        side.turn_kind = Some("harness".into());
        insert(&store, side).await;
        let claimed = store.claim_sessions(&claim()).await.unwrap().remove(0);
        // After the claim: not part of this rebuild.
        insert(&store, in_session("r3", "s1", 1)).await;

        let turns = store
            .session_turns("org_test", "s1", claimed.through)
            .await
            .unwrap();
        assert_eq!(turns.len(), 2);
        assert!(turns[0].is_read());
        assert!(!turns[1].is_read());
        assert_eq!(turns[0].wire, "anthropic_messages");
        assert_eq!(turns[0].transport, "http");
        // No TTL split reported: the whole write is the 5m bucket.
        assert_eq!(turns[0].usage.cache_create_5m, 40);
    }

    async fn status_of(store: &Store, id: &str) -> Option<String> {
        store
            .client
            .query_one(
                "select classifier_status from requests where id = $1",
                &[&id],
            )
            .await
            .unwrap()
            .get(0)
    }

    /// The whole of R6 in one assertion: one organization's classifier cannot
    /// reach another organization's traffic.
    ///
    /// The consequence of getting this wrong is not a mislabelled row. Each
    /// worker calls the model *its* organization published, on *its*
    /// credential, so an unscoped claim spends one tenant's Bedrock account
    /// labelling another tenant's prompts -- and writes the answer into a
    /// column the second tenant reads as their own.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn one_organizations_classifier_cannot_claim_anothers_turns() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        queued(&store, "req_alpha", "org_alpha", 60).await;
        queued(&store, "req_beta", "org_beta", 3600).await;

        let claimed = store
            .claim_for_classification("org_alpha", ClassifyScope::Since(std::time::UNIX_EPOCH), 20)
            .await
            .expect("claiming");
        assert_eq!(
            claimed.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["req_alpha"],
            "beta's row is older, so an unscoped claim ordered by received_at takes it first"
        );
        assert_eq!(claimed[0].path, "/v1/messages");
        assert_eq!(claimed[0].headers["x-test"], "1");

        // And the other organization's row is untouched -- still null, not
        // `running`, so its own worker will still find it.
        assert_eq!(
            status_of(&store, "req_alpha").await.as_deref(),
            Some("running")
        );
        assert_eq!(status_of(&store, "req_beta").await, None);

        // Claimed rows leave the queue, which is what stops a second pass
        // re-classifying what the first one is still working on.
        assert!(store
            .claim_for_classification("org_alpha", ClassifyScope::Since(std::time::UNIX_EPOCH), 20)
            .await
            .expect("claiming")
            .is_empty());
    }

    /// The startup sweep is scoped too, and for a sharper reason than the
    /// claim: a republish rebuilds one organization's worker while the others
    /// are mid-pass, and an unscoped sweep would hand back rows they are
    /// holding.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn requeueing_hands_back_only_the_organizations_own_rows() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        queued(&store, "req_alpha", "org_alpha", 60).await;
        queued(&store, "req_beta", "org_beta", 3600).await;
        store
            .claim_for_classification("org_alpha", ClassifyScope::Since(std::time::UNIX_EPOCH), 20)
            .await
            .unwrap();
        store
            .claim_for_classification("org_beta", ClassifyScope::Since(std::time::UNIX_EPOCH), 20)
            .await
            .unwrap();

        let handed_back = store
            .requeue_classifier_running("org_alpha")
            .await
            .expect("requeueing");
        assert_eq!(handed_back, 1);
        assert_eq!(status_of(&store, "req_alpha").await, None);
        assert_eq!(
            status_of(&store, "req_beta").await.as_deref(),
            Some("running"),
            "beta's worker is mid-flight on this row; sweeping it would pay for a \
             second classification of it"
        );
    }

    /// The claim reaches back only as far as it is told to. The queue is every
    /// unlabelled turn ever captured, so an unbounded claim on an occasional
    /// run labels the whole history, oldest first, at full price.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_claim_reaches_back_only_as_far_as_it_is_told() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        queued(&store, "req_recent", "org_alpha", 60).await;
        queued(&store, "req_old", "org_alpha", 2 * 86_400).await;

        let since = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
        let claimed = store
            .claim_for_classification("org_alpha", ClassifyScope::Since(since), 20)
            .await
            .expect("claiming");
        assert_eq!(
            claimed.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["req_recent"],
            "the old row is first by received_at, so a claim ignoring `since` takes it"
        );
        assert_eq!(
            status_of(&store, "req_old").await,
            None,
            "left on the queue, not marked: a wider run later can still reach it"
        );
    }

    /// A turn of `session` on the queue, `age_s` seconds old.
    async fn queued_in(store: &Store, id: &str, org_id: &str, session: &str, age_s: i64) {
        queued(store, id, org_id, age_s).await;
        store
            .client
            .execute(
                "update requests set session_id = $2 where id = $1",
                &[&id, &session],
            )
            .await
            .expect("into its session");
    }

    /// What a question left on a turn's row.
    async fn answered(
        store: &Store,
        id: &str,
        status: &str,
        fingerprint: Option<&str>,
        signals: Option<serde_json::Value>,
    ) {
        store
            .client
            .execute(
                "update requests set classifier_status = $2, classifier_fingerprint = $3,
                     signals = $4
                 where id = $1",
                &[&id, &status, &fingerprint, &signals],
            )
            .await
            .expect("answering");
    }

    /// An answer recorded as evidence, the way the worker records one.
    async fn evidence(
        store: &Store,
        id: &str,
        fingerprint: &str,
        status: &str,
        signals: Option<serde_json::Value>,
    ) {
        let none = (
            None::<&str>,
            None::<String>,
            None::<serde_json::Value>,
            None::<i64>,
            None::<f64>,
        );
        store
            .client
            .execute(
                RECORD_EVIDENCE,
                &[
                    &id,
                    &"haiku",
                    &signals,
                    &fingerprint,
                    &status,
                    &none.0,
                    &none.1,
                    &none.1,
                    &none.2,
                    &none.3,
                    &none.3,
                    &none.4,
                    &none.3,
                ],
            )
            .await
            .expect("recording evidence");
    }

    fn ids(turns: Vec<ClaimedTurn>) -> Vec<String> {
        turns.into_iter().map(|t| t.id).collect()
    }

    /// Task mining labels the sessions a dataset picked, however long ago they
    /// ran: the sessions bound the claim, not a window. Still one
    /// organization's, whose classifier is the one spending.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_session_claim_reaches_its_sessions_turns_at_any_age_and_no_others() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        queued_in(&store, "req_old", "org_alpha", "s1", 30 * 86_400).await;
        queued_in(&store, "req_elsewhere", "org_alpha", "s2", 120).await;
        queued_in(&store, "req_new", "org_alpha", "s1", 60).await;
        queued_in(&store, "req_beta", "org_beta", "s1", 90).await;

        let sessions = ["s1".to_string()];
        let claimed = store
            .claim_for_classification("org_alpha", ClassifyScope::Sessions(&sessions), 20)
            .await
            .expect("claiming");
        // An update returns its rows in no particular order.
        let mut claimed = ids(claimed);
        claimed.sort();
        assert_eq!(claimed, ["req_new", "req_old"]);
        assert_eq!(status_of(&store, "req_elsewhere").await, None);
        assert_eq!(
            status_of(&store, "req_beta").await,
            None,
            "another organization's session with the same id"
        );
    }

    /// A turn another question answered keeps that answer on its row: on a
    /// routed turn, routing acted on it. It is asked again, and the answer
    /// goes to `classifications` alone.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turn_answered_under_another_question_is_asked_again_without_rewriting_its_row() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        let plan = serde_json::json!({"task_type": "coding:plan"});
        for (id, age) in [
            ("same", 600),
            ("stale", 500),
            ("timed_out", 400),
            ("unasked", 300),
            ("running", 200),
            ("tool_loop", 100),
        ] {
            queued_in(&store, id, "org_alpha", "s1", age).await;
        }
        queued_in(&store, "beta_stale", "org_beta", "s1", 700).await;
        answered(&store, "same", "ok", Some("fp_now"), Some(plan.clone())).await;
        answered(&store, "stale", "ok", Some("fp_before"), Some(plan.clone())).await;
        answered(
            &store,
            "beta_stale",
            "ok",
            Some("fp_before"),
            Some(plan.clone()),
        )
        .await;
        // A live timeout names no question.
        answered(&store, "timed_out", "timeout", None, None).await;
        answered(&store, "running", "running", None, None).await;
        answered(
            &store,
            "tool_loop",
            "ok",
            Some("fp_before"),
            Some(plan.clone()),
        )
        .await;
        store
            .client
            .execute(
                "update requests set turn_kind = 'continuation' where id = 'tool_loop'",
                &[],
            )
            .await
            .unwrap();

        let sessions = ["s1".to_string()];
        let offered = store
            .answered_under_another_question("org_alpha", &sessions, "fp_now", 20)
            .await
            .expect("selecting");
        assert_eq!(ids(offered), ["stale", "timed_out"]);

        // Recorded the way the worker records it: the row stays as routing
        // left it, and the answer is evidence.
        let doc = serde_json::json!({"task_type": "writing:doc"});
        let updated = store
            .client
            .execute(
                RECORD_CLASSIFICATION,
                &[
                    &"stale",
                    &Some(doc.clone()),
                    &"fp_now",
                    &"ok",
                    &None::<&str>,
                    &"haiku",
                    &Some(10i64),
                    &Some(2i64),
                    &Some(0.001f64),
                    &Some(5i64),
                ],
            )
            .await
            .unwrap();
        assert_eq!(
            updated, 0,
            "no claim on the row, so the summary lands on nothing"
        );
        let row = store
            .client
            .query_one(
                "select signals, classifier_fingerprint from requests where id = 'stale'",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, Option<serde_json::Value>>(0), Some(plan));
        assert_eq!(
            row.get::<_, Option<String>>(1).as_deref(),
            Some("fp_before")
        );
        evidence(&store, "stale", "fp_now", "ok", Some(doc)).await;

        // Asked once under this question, answered or not, so a run ends.
        evidence(&store, "timed_out", "fp_now", "upstream", None).await;
        assert!(store
            .answered_under_another_question("org_alpha", &sessions, "fp_now", 20)
            .await
            .expect("selecting")
            .is_empty());
    }

    /// A turn's label is what this question answered: on its row when routing
    /// or a claim asked it, else the latest answer recorded for it. A turn no
    /// answer under this question covers is still a turn, with no label rather
    /// than another question's: the segmenter needs it for a task's span.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turns_label_is_what_this_question_answered() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        let label = |task_type: &str| serde_json::json!({ "task_type": task_type });
        for (id, age) in [
            ("routed", 500),
            ("asked_again", 400),
            ("failed_again", 300),
            ("not_asked_again", 200),
            ("tool_loop", 100),
        ] {
            queued_in(&store, id, "org_alpha", "s1", age).await;
        }
        queued_in(&store, "elsewhere", "org_alpha", "s2", 50).await;
        queued_in(&store, "beta_s1", "org_beta", "s1", 50).await;
        answered(
            &store,
            "routed",
            "ok",
            Some("fp_now"),
            Some(label("coding:plan")),
        )
        .await;
        for id in ["asked_again", "failed_again", "not_asked_again"] {
            answered(&store, id, "ok", Some("fp_before"), Some(label("other"))).await;
        }
        evidence(
            &store,
            "asked_again",
            "fp_now",
            "ok",
            Some(label("coding:explore")),
        )
        .await;
        evidence(
            &store,
            "asked_again",
            "fp_now",
            "ok",
            Some(label("coding:debug")),
        )
        .await;
        evidence(&store, "failed_again", "fp_now", "parse", None).await;
        for id in ["tool_loop", "elsewhere", "beta_s1"] {
            answered(&store, id, "ok", Some("fp_now"), Some(label("coding:plan"))).await;
        }
        store
            .client
            .execute(
                "update requests set turn_kind = 'continuation' where id = 'tool_loop'",
                &[],
            )
            .await
            .unwrap();

        let labels = store
            .turn_labels("org_alpha", "s1", "fp_now", &[])
            .await
            .expect("reading labels");
        let expected: std::collections::BTreeMap<String, Option<crate::signal::Labels>> = [
            ("routed", Some("coding:plan")),
            ("asked_again", Some("coding:debug")),
            ("failed_again", None),
            ("not_asked_again", None),
        ]
        .into_iter()
        .map(|(id, task_type)| {
            (
                id.to_string(),
                task_type.map(|t| [("task_type".to_string(), t.to_string())].into()),
            )
        })
        .collect();
        assert_eq!(labels, expected);
    }

    /// A header signal's value is a fact about the request, not an answer to a
    /// question: it holds whichever question a turn was asked again under. A
    /// turn's labels are its request's header values and this question's
    /// answers beside them, never an older question's answers.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_turns_header_values_hold_whichever_question_answered_it() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        let labels = |pairs: &[(&str, &str)]| -> serde_json::Value {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), serde_json::json!(v)))
                .collect()
        };
        let read = |pairs: &[(&str, &str)]| -> Option<crate::signal::Labels> {
            Some(
                pairs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            )
        };

        // An organization whose `repo` comes from a header.
        for (id, age) in [
            ("asked_again", 400),
            ("not_yet", 300),
            ("current", 200),
            ("unanswered", 100),
        ] {
            queued_in(&store, id, "org_alpha", "s1", age).await;
        }
        let old = labels(&[("task_type", "other"), ("repo", "acme/api")]);
        answered(
            &store,
            "asked_again",
            "ok",
            Some("fp_before"),
            Some(old.clone()),
        )
        .await;
        evidence(
            &store,
            "asked_again",
            "fp_now",
            "ok",
            Some(labels(&[("task_type", "coding:debug")])),
        )
        .await;
        answered(&store, "not_yet", "ok", Some("fp_before"), Some(old)).await;
        let now = labels(&[("task_type", "coding:explore"), ("repo", "acme/cli")]);
        answered(&store, "current", "ok", Some("fp_now"), Some(now)).await;
        answered(&store, "unanswered", "timeout", None, None).await;
        let got = store
            .turn_labels("org_alpha", "s1", "fp_now", &["repo".to_string()])
            .await
            .unwrap();
        assert_eq!(
            got["asked_again"],
            read(&[("task_type", "coding:debug"), ("repo", "acme/api")])
        );
        assert_eq!(
            got["not_yet"],
            read(&[("repo", "acme/api")]),
            "the header, not the old answer"
        );
        assert_eq!(
            got["current"],
            read(&[("task_type", "coding:explore"), ("repo", "acme/cli")])
        );
        assert_eq!(got["unanswered"], None);

        // One whose `task_type` does: a header type is enough to segment on.
        queued_in(&store, "typed_by_header", "org_alpha", "s2", 50).await;
        let old = labels(&[("task_type", "coding:plan"), ("complexity", "substantial")]);
        answered(
            &store,
            "typed_by_header",
            "ok",
            Some("fp_before"),
            Some(old),
        )
        .await;
        evidence(
            &store,
            "typed_by_header",
            "fp_now",
            "ok",
            Some(labels(&[("complexity", "routine")])),
        )
        .await;
        let got = store
            .turn_labels("org_alpha", "s2", "fp_now", &["task_type".to_string()])
            .await
            .unwrap();
        assert_eq!(
            got["typed_by_header"],
            read(&[("task_type", "coding:plan"), ("complexity", "routine")])
        );
    }

    /// The distribution the typed columns answered, and the one `signals`
    /// answers, as comparable rows.
    async fn distribution(store: &Store, over: &str) -> Vec<(Option<String>, Option<String>, i64)> {
        let sql = match over {
            "columns" => {
                "select task_type, predicted_complexity, count(*) from requests
                 group by 1, 2 order by 1, 2"
            }
            _ => {
                "select signals->>'task_type', signals->>'complexity', count(*) from requests
                 group by 1, 2 order by 1, 2"
            }
        };
        store
            .client
            .query(sql, &[])
            .await
            .expect("the distribution")
            .iter()
            .map(|row| (row.get(0), row.get(1), row.get(2)))
            .collect()
    }

    /// signals.md §12's S2 criterion, and the only thing that makes 024's drop
    /// safe to take: the distribution over the backfilled `signals` reads the
    /// same counts as the distribution over the columns, row for row.
    ///
    /// Rows are written the way the previous build wrote them -- typed columns
    /// set, `signals` absent -- and 023 and 024 are run over them: the first
    /// proves 023 is safe to re-run, the second that 024 re-backfills what a
    /// rolling deploy wrote before it drops anything.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_backfill_reads_the_same_distribution_as_the_columns() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        let rows: [(&str, Option<&str>, Option<&str>); 6] = [
            ("r1", Some("coding:plan"), Some("substantial")),
            ("r2", Some("coding:plan"), Some("substantial")),
            ("r3", Some("coding:debug"), Some("trivial")),
            // A row labelled before R6, which had no complexity.
            ("r4", Some("other"), None),
            // Never labelled: must stay null rather than become `{}`.
            ("r5", None, None),
            ("r6", Some("writing:doc"), Some("open-ended")),
        ];
        // 024 has dropped the columns; put them back as the previous build
        // had them, so rows can be written the way it wrote them.
        store
            .client
            .batch_execute(
                "alter table requests add column task_type text,
                     add column predicted_complexity text;
                 alter table classifications add column task_type text,
                     add column predicted_complexity text",
            )
            .await
            .expect("the columns as they were");
        for (id, task_type, complexity) in rows {
            queued(&store, id, "org_alpha", 60).await;
            store
                .client
                .execute(
                    "update requests set task_type = $2, predicted_complexity = $3,
                         signals = null where id = $1",
                    &[&id, &task_type, &complexity],
                )
                .await
                .expect("labelling the old way");
        }
        let before = distribution(&store, "columns").await;

        for version in ["023_signals", "024_drop_label_columns"] {
            let (_, sql) = MIGRATIONS
                .iter()
                .find(|(v, _)| *v == version)
                .expect("registered");
            if version.starts_with("024") {
                // Rows an old pod wrote after 023 ran: labels in the columns
                // only. 024 has to carry them over before it drops anything.
                store
                    .client
                    .batch_execute("update requests set signals = null where id in ('r1', 'r3')")
                    .await
                    .unwrap();
            }
            store.client.batch_execute(sql).await.expect(version);
            // Both must leave the distribution as the columns had it; 024 is
            // also the one that removes them, so it is checked on what is left.
            assert_eq!(
                distribution(&store, "signals").await,
                before,
                "after {version}"
            );
        }
        let unlabelled: Option<serde_json::Value> = store
            .client
            .query_one("select signals from requests where id = 'r5'", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(
            unlabelled, None,
            "an unlabelled row is null, not an empty object"
        );
        let partial: serde_json::Value = store
            .client
            .query_one("select signals from requests where id = 'r4'", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(partial, serde_json::json!({ "task_type": "other" }));
    }

    /// signals.md §12's S4 exit, on the database side: a turn the request path
    /// skipped carries its header labels and a null status, and the worker's
    /// later answer lands *beside* them rather than over them. A failure
    /// leaves them alone too.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn the_workers_labels_join_a_skipped_turns_header_labels() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        for id in ["skipped", "failed"] {
            queued(&store, id, "org_alpha", 60).await;
            store
                .client
                .execute(
                    "update requests set signals = '{\"repo\": \"acme/api\"}'::jsonb,
                         classifier_status = 'running' where id = $1",
                    &[&id],
                )
                .await
                .unwrap();
        }
        let record =
            |id: &'static str, signals: Option<serde_json::Value>, status: &'static str| {
                let store = &store;
                async move {
                    store
                        .client
                        .execute(
                            RECORD_CLASSIFICATION,
                            &[
                                &id,
                                &signals,
                                &"f00d",
                                &status,
                                &None::<String>,
                                &"m",
                                &Some(1_i64),
                                &Some(1_i64),
                                &Some(0.0_f64),
                                &Some(1_i64),
                            ],
                        )
                        .await
                        .unwrap()
                }
            };
        record(
            "skipped",
            Some(serde_json::json!({ "task_type": "coding:plan", "complexity": "routine" })),
            "ok",
        )
        .await;
        record("failed", None, "parse").await;

        let signals = |id: &'static str| {
            let store = &store;
            async move {
                store
                    .client
                    .query_one("select signals from requests where id = $1", &[&id])
                    .await
                    .unwrap()
                    .get::<_, serde_json::Value>(0)
            }
        };
        assert_eq!(
            signals("skipped").await,
            serde_json::json!({
                "repo": "acme/api", "task_type": "coding:plan", "complexity": "routine"
            })
        );
        assert_eq!(
            signals("failed").await,
            serde_json::json!({ "repo": "acme/api" })
        );
    }

    // ---- task mining's datasets ----

    async fn dataset_row(
        store: &Store,
        org_id: &str,
        id: &str,
        since_days: Option<u64>,
        owners: Option<&[&str]>,
    ) {
        let since = since_days
            .map(|d| std::time::SystemTime::now() - std::time::Duration::from_secs(d * 86_400));
        let owners: Option<Vec<String>> = owners.map(|o| o.iter().map(|s| s.to_string()).collect());
        store
            .client
            .execute(
                "insert into datasets (org_id, id, name, created_by, size, since, owners)
                 values ($1, $2, $2, 'u_owner', 10, $3, $4)",
                &[&org_id, &id, &since, &owners],
            )
            .await
            .expect("a dataset");
    }

    async fn key_of(store: &Store, org_id: &str, id: &str, user: &str) {
        store
            .client
            .execute(
                "insert into api_keys (id, org_id, user_id, name, prefix, hash)
                 values ($1, $2, $3, $1, $1, $1)",
                &[&id, &org_id, &user],
            )
            .await
            .expect("a key");
    }

    /// A session as the rebuild leaves it, `days` old, opened on `key`.
    /// `doc` is its document; a session without one is still waiting.
    async fn rebuilt_session(
        store: &Store,
        org_id: &str,
        id: &str,
        key: &str,
        days: u64,
        doc: Option<&crate::session::model::Session>,
    ) {
        let started = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 86_400);
        store
            .client
            .execute(
                "insert into sessions (org_id, session_id, source, key_id, first_request_at,
                                       last_request_at, started_at)
                 values ($1, $2, 'claude-code', $3, $4, $4, $4)",
                &[&org_id, &id, &key, &started],
            )
            .await
            .expect("a session");
        let Some(doc) = doc else { return };
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        serde_json::to_writer(&mut gz, doc).unwrap();
        let gz = gz.finish().unwrap();
        store
            .client
            .execute(
                "insert into session_blobs (org_id, session_id, gz) values ($1, $2, $3)",
                &[&org_id, &id, &gz],
            )
            .await
            .expect("its document");
    }

    fn document(id: &str) -> crate::session::model::Session {
        crate::session::model::Session {
            id: format!("claude-code:{id}"),
            session_id: id.into(),
            source: "claude-code".into(),
            provider: "anthropic".into(),
            project: Default::default(),
            started_at: None,
            ended_at: None,
            models: vec![],
            tokens: Default::default(),
            events: vec![],
            tool_calls: vec![],
            subagents: None,
            git: None,
            raw: crate::session::model::Raw {
                path: "gateway".into(),
                content_hash: "h".into(),
            },
        }
    }

    async fn dataset_status(store: &Store, id: &str) -> (String, Option<String>, f64, bool) {
        let row = store
            .client
            .query_one(
                "select status, error, spent_usd, finished_at is not null from datasets where id = $1",
                &[&id],
            )
            .await
            .unwrap();
        (row.get(0), row.get(1), row.get(2), row.get(3))
    }

    /// One worker has a dataset at a time. A worker whose lease lapsed has
    /// lost it, and cannot renew it or say how it ended.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_dataset_is_claimed_once_and_a_lapsed_claim_is_taken_over_and_cannot_write() {
        let (store, _schema) = migrated().await;
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;
        let lease = std::time::Duration::from_secs(300);

        let mut first = store
            .claim_dataset(lease, 3)
            .await
            .unwrap()
            .expect("claimed");
        assert_eq!(
            (first.id.as_str(), first.size, first.attempts),
            ("ds_1", 10, 1)
        );
        assert!(
            store.claim_dataset(lease, 3).await.unwrap().is_none(),
            "the lease holds"
        );

        // A lease of nothing has lapsed at once: another worker takes it over.
        let mut second = store
            .claim_dataset(std::time::Duration::ZERO, 3)
            .await
            .unwrap()
            .expect("taken over");
        assert_eq!(second.attempts, 2);
        assert!(!store.renew_dataset(&mut first, 0.5).await.unwrap());
        assert!(!store
            .finish_dataset(&first, &DatasetOutcome::Ready, 3)
            .await
            .unwrap());

        assert!(store.renew_dataset(&mut second, 0.25).await.unwrap());
        assert!(
            store.renew_dataset(&mut second, 0.5).await.unwrap(),
            "a renewal moves the lease it holds"
        );
        assert!(store
            .finish_dataset(&second, &DatasetOutcome::Ready, 3)
            .await
            .unwrap());
        assert_eq!(
            dataset_status(&store, "ds_1").await,
            ("ready".to_string(), None, 0.75, true)
        );
        assert!(
            store
                .claim_dataset(std::time::Duration::ZERO, 3)
                .await
                .unwrap()
                .is_none(),
            "a dataset that is ready is done"
        );
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_failed_attempt_is_retried_until_its_tries_run_out_and_a_refusal_is_not() {
        let (store, _schema) = migrated().await;
        let lease = std::time::Duration::from_secs(300);
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;

        let claimed = store.claim_dataset(lease, 2).await.unwrap().unwrap();
        let failed = DatasetOutcome::Failed("connection reset".into());
        assert!(store.finish_dataset(&claimed, &failed, 2).await.unwrap());
        assert_eq!(dataset_status(&store, "ds_1").await.0, "queued");

        let again = store.claim_dataset(lease, 2).await.unwrap().unwrap();
        assert_eq!(again.attempts, 2);
        assert!(store.finish_dataset(&again, &failed, 2).await.unwrap());
        assert_eq!(
            dataset_status(&store, "ds_1").await,
            (
                "failed".to_string(),
                Some("connection reset".to_string()),
                0.0,
                true
            )
        );

        dataset_row(&store, "org_alpha", "ds_2", None, None).await;
        let claimed = store.claim_dataset(lease, 2).await.unwrap().unwrap();
        assert_eq!(claimed.id, "ds_2");
        let refused = DatasetOutcome::Refused("no classifier is published".into());
        assert!(store.finish_dataset(&claimed, &refused, 2).await.unwrap());
        assert_eq!(dataset_status(&store, "ds_2").await.0, "failed");
    }

    /// A last attempt whose worker never said how it ended -- killed, or cut
    /// off before `finish_dataset` -- leaves no attempt to claim the dataset
    /// with. Once its lease lapses it has failed, rather than reading as
    /// running for good.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_dataset_whose_last_attempt_never_finished_fails_when_its_lease_lapses() {
        let (store, _schema) = migrated().await;
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;
        let lease = std::time::Duration::from_secs(300);
        let _gone = store
            .claim_dataset(lease, 1)
            .await
            .unwrap()
            .expect("claimed");

        // Its worker may still be on it while the lease holds.
        assert!(store.claim_dataset(lease, 1).await.unwrap().is_none());
        assert_eq!(dataset_status(&store, "ds_1").await.0, "running");

        assert!(store
            .claim_dataset(std::time::Duration::ZERO, 1)
            .await
            .unwrap()
            .is_none());
        let (status, error, _, finished) = dataset_status(&store, "ds_1").await;
        assert_eq!(status, "failed");
        assert_eq!(
            error.as_deref(),
            Some("the last of its 1 attempts stopped without finishing")
        );
        assert!(finished);
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_dataset_picks_rebuilt_sessions_in_its_window_on_its_owners_keys_once() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        org(&store, "org_beta").await;
        key_of(&store, "org_alpha", "k_alice", "u_alice").await;
        key_of(&store, "org_alpha", "k_bob", "u_bob").await;
        key_of(&store, "org_beta", "k_beta", "u_alice").await;
        let doc = document("s");
        rebuilt_session(&store, "org_alpha", "s_in", "k_alice", 1, Some(&doc)).await;
        rebuilt_session(&store, "org_alpha", "s_in2", "k_alice", 2, Some(&doc)).await;
        rebuilt_session(&store, "org_alpha", "s_old", "k_alice", 40, Some(&doc)).await;
        rebuilt_session(&store, "org_alpha", "s_bob", "k_bob", 1, Some(&doc)).await;
        rebuilt_session(&store, "org_alpha", "s_waiting", "k_alice", 1, None).await;
        rebuilt_session(&store, "org_beta", "s_beta", "k_beta", 1, Some(&doc)).await;
        dataset_row(&store, "org_alpha", "ds_1", Some(30), Some(&["u_alice"])).await;
        let claimed = store
            .claim_dataset(std::time::Duration::from_secs(300), 3)
            .await
            .unwrap()
            .unwrap();

        let sorted = |mut v: Vec<String>| {
            v.sort();
            v
        };
        let picked = sorted(store.pick_dataset_sessions(&claimed, 10).await.unwrap());
        assert_eq!(picked, ["s_in", "s_in2"]);
        // Not done with yet, so an attempt that lapsed would pick them up again.
        let again = sorted(store.pick_dataset_sessions(&claimed, 10).await.unwrap());
        assert_eq!(again, ["s_in", "s_in2"]);
        for session in &picked {
            store.session_segmented(&claimed, session).await.unwrap();
        }
        assert!(store
            .pick_dataset_sessions(&claimed, 10)
            .await
            .unwrap()
            .is_empty());
    }

    /// The mining model's own calls, on the organization's Mining key, are
    /// rebuilt into sessions like anyone's (the verifier's are many turns
    /// long). A dataset never picks them: they are mining, not a developer.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_dataset_never_picks_the_mining_models_own_sessions() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        key_of(&store, "org_alpha", "k_alice", "u_alice").await;
        key_of(&store, "org_alpha", "k_mining", "u_alice").await;
        store
            .client
            .execute(
                "insert into org_sandbox (org_id, provider, mining_model, mining_key_id, updated_by)
                 values ('org_alpha', 'docker', 'bedrock/claude-opus-5-5', 'k_mining', 'u_alice')",
                &[],
            )
            .await
            .unwrap();
        let doc = document("s");
        rebuilt_session(&store, "org_alpha", "s_dev", "k_alice", 1, Some(&doc)).await;
        rebuilt_session(&store, "org_alpha", "s_verifier", "k_mining", 1, Some(&doc)).await;
        dataset_row(&store, "org_alpha", "ds_1", None, Some(&["u_alice"])).await;
        let claimed = store
            .claim_dataset(std::time::Duration::from_secs(300), 3)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            store.pick_dataset_sessions(&claimed, 10).await.unwrap(),
            ["s_dev"]
        );
    }

    /// A span the verifier asked for is a task of its own (`tr_fix_spans`,
    /// migration 035), but not a candidate the segmenter cut: oversampling
    /// counts only those.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_fix_span_is_not_a_candidate_oversampling_counts() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        key_of(&store, "org_alpha", "k_alice", "u_alice").await;
        rebuilt_session(
            &store,
            "org_alpha",
            "s1",
            "k_alice",
            1,
            Some(&document("s1")),
        )
        .await;
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;
        let claimed = store
            .claim_dataset(std::time::Duration::from_secs(300), 3)
            .await
            .unwrap()
            .unwrap();
        store.pick_dataset_sessions(&claimed, 10).await.unwrap();
        assert!(store.dataset_question(&claimed, "fp", 1).await.unwrap());
        let candidate = crate::mine::Candidate {
            agent_id: crate::mine::MAIN.into(),
            first_request_id: "r1".into(),
            last_request_id: "r3".into(),
            turns: 3,
            task_type: "coding:implement".into(),
            labels: [("task_type".to_string(), "coding:implement".to_string())].into(),
            first_prompt: None,
        };
        store
            .replace_candidates("org_alpha", "s1", "fp", 1, &[candidate])
            .await
            .unwrap();
        store
            .client
            .execute(
                "insert into tr_fix_spans (org_id, task_key, session_id, agent_id, first_request_id,
                                           last_request_id, turns, task_type, labels, fingerprint,
                                           segmenter_version, derived_from, fix_version, fix_root,
                                           supersedes)
                 values ('org_alpha', 'span', 's1', 'main', 'r1', 'r2', 2, 'coding:implement', '{}',
                         'fp', 1, 'root', 1, 'root', '{}'), ('org_alpha', 'split', 's1', 'main', 'r3',
                         'r3', 1, 'coding:implement', '{}', 'fp', 1, 'root', 1, 'root', '{}')",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(store.dataset_candidates(&claimed).await.unwrap(), 1);
        let mining: i64 = store
            .client
            .query_one("select count(*) from tr_mining_candidates", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(mining, 3, "the claims see the candidate and both spans");
    }

    /// A dataset's candidates are those of its question and segmenter. A retry
    /// under another of either cannot count what an earlier attempt cut, so
    /// the sessions it finished are done again; under the same pair, nothing.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_dataset_mined_under_a_new_question_or_segmenter_does_its_sessions_again() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        key_of(&store, "org_alpha", "k_alice", "u_alice").await;
        rebuilt_session(
            &store,
            "org_alpha",
            "s1",
            "k_alice",
            1,
            Some(&document("s1")),
        )
        .await;
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;
        let claimed = store
            .claim_dataset(std::time::Duration::from_secs(300), 3)
            .await
            .unwrap()
            .unwrap();
        let done_again = |fingerprint: &'static str, version: i32| {
            let (store, claimed) = (&store, &claimed);
            async move {
                assert!(store
                    .dataset_question(claimed, fingerprint, version)
                    .await
                    .unwrap());
                let again = store.pick_dataset_sessions(claimed, 10).await.unwrap();
                store.session_segmented(claimed, "s1").await.unwrap();
                again
            }
        };

        assert_eq!(done_again("fp1", 1).await, ["s1"], "picked the first time");
        assert!(
            done_again("fp1", 1).await.is_empty(),
            "the same pair: nothing to redo"
        );
        assert_eq!(done_again("fp2", 1).await, ["s1"], "a new question");
        assert_eq!(done_again("fp2", 2).await, ["s1"], "a new segmenter");
    }

    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn a_sessions_candidates_are_replaced_whole_and_counted_under_the_datasets_question() {
        let (store, _schema) = migrated().await;
        org(&store, "org_alpha").await;
        key_of(&store, "org_alpha", "k_alice", "u_alice").await;
        let doc = document("s1");
        rebuilt_session(&store, "org_alpha", "s1", "k_alice", 1, Some(&doc)).await;
        dataset_row(&store, "org_alpha", "ds_1", None, None).await;
        let claimed = store
            .claim_dataset(std::time::Duration::from_secs(300), 3)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            store.pick_dataset_sessions(&claimed, 10).await.unwrap(),
            ["s1"]
        );
        assert_eq!(
            store.session_document("org_alpha", "s1").await.unwrap(),
            Some(doc)
        );
        assert_eq!(
            store.session_document("org_alpha", "nope").await.unwrap(),
            None
        );

        let candidate = |first: &str, turns: usize| crate::mine::Candidate {
            agent_id: crate::mine::MAIN.into(),
            first_request_id: first.into(),
            last_request_id: first.into(),
            turns,
            task_type: "coding:implement".into(),
            labels: [("task_type".to_string(), "coding:implement".to_string())].into(),
            first_prompt: Some("add the endpoint".into()),
        };
        store
            .replace_candidates(
                "org_alpha",
                "s1",
                "fp",
                1,
                &[candidate("r1", 2), candidate("r3", 1)],
            )
            .await
            .unwrap();
        store
            .replace_candidates("org_alpha", "s1", "fp_other", 1, &[candidate("r1", 1)])
            .await
            .unwrap();
        assert!(store.dataset_question(&claimed, "fp", 1).await.unwrap());
        assert_eq!(
            store.dataset_candidates(&claimed).await.unwrap(),
            2,
            "another question's candidates are not this dataset's"
        );

        // Segmented again after the session grew: r3 is gone and r1 longer.
        store
            .replace_candidates("org_alpha", "s1", "fp", 1, &[candidate("r1", 3)])
            .await
            .unwrap();
        assert_eq!(store.dataset_candidates(&claimed).await.unwrap(), 1);
        let row = store
            .client
            .query_one(
                "select turns, labels, first_prompt from tr_candidates
                  where session_id = 's1' and fingerprint = 'fp'",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, i32>(0), 3);
        assert_eq!(
            row.get::<_, serde_json::Value>(1),
            serde_json::json!({"task_type": "coding:implement"})
        );
        assert_eq!(
            row.get::<_, Option<String>>(2).as_deref(),
            Some("add the endpoint")
        );
    }

    /// The App as the control plane stores it: its key sealed under the
    /// organization, opened back to what was sealed, and absent for an
    /// organization that connected none.
    #[tokio::test]
    #[ignore = "needs a postgres; see the module doc"]
    async fn an_organizations_github_app_reads_back_with_its_key_sealed_under_it() {
        let (store, _schema) = migrated().await;
        let key = crate::sealed::ConfigKey::from_hex(&"ab".repeat(32), 1).unwrap();
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\n";
        let sealed =
            |plain: &str| serde_json::to_value(key.seal(plain, "org_alpha").unwrap()).unwrap();
        store
            .client
            .execute(
                "insert into org_github (org_id, app_id, app_slug, client_id, owner_login,
                                         owner_type, private_key, client_secret, installation_id,
                                         created_by)
                 values ('org_alpha', 123, 'tuneloop-acme', 'Iv23liTest', 'acme', 'Organization',
                         $1, $2, 456, 'u_owner')",
                &[&sealed(pem), &sealed("client-secret")],
            )
            .await
            .unwrap();

        let app = store
            .github_app("org_alpha")
            .await
            .unwrap()
            .expect("connected");
        assert_eq!(
            (
                app.app_id,
                app.app_slug.as_str(),
                app.client_id.as_str(),
                app.owner_login.as_str()
            ),
            (123, "tuneloop-acme", "Iv23liTest", "acme")
        );
        assert_eq!(app.installation_id, Some(456));
        assert_eq!(key.open(&app.private_key, "org_alpha").unwrap(), pem);
        assert!(
            key.open(&app.private_key, "org_beta").is_err(),
            "sealed under its own organization"
        );
        assert!(store.github_app("org_beta").await.unwrap().is_none());
    }
}
