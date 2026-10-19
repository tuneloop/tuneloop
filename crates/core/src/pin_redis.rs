//! The pin table, out of process.
//!
//! The same argument as [`crate::cache_redis`], and the same Redis: an entry's
//! expiry *is* its lifetime, so a sweep is the server's job rather than a pass
//! over the table. What differs is how much of the answer Redis is allowed to
//! give.
//!
//! For the prefix table, Redis expiry decides nothing — the value carries both
//! bounds, because a probe asks about a specific *past* moment and a false warm
//! is the expensive direction. A pin read is not that question. It is asked at
//! the moment the request is being routed, about a lineage whose requests are
//! serial, so "is this live now" is exactly what is being asked and Redis's own
//! expiry answers it.
//!
//! The value carries `expires_at_ms` anyway, for two reasons that are not
//! symmetry. It makes the replay harness able to ask about a historical moment
//! against the same encoder production uses — which is what R1's exit criterion
//! does. And it makes [`crate::pin::decode`] total: a key that outlived its
//! expiry by any margin (a clock skew, a restored snapshot) reads as a miss
//! rather than as a stale routing decision.
//!
//! ## Why a plain `SET` where the prefix table needed a script
//!
//! [`crate::cache_redis`] guards its write with a Lua compare-and-set, because
//! observations arrive in completion order and an older one must not overwrite
//! a newer. Pins have no such ordering problem: one key is one lineage, and
//! within a lineage an agent's next call waits for the previous answer. The
//! last write really is the current decision. See [`crate::pin`] for the full
//! argument and for the assumption it rests on.

use redis::AsyncCommands;

use crate::cache::TableError;
use crate::pin::{decode, encode, Pin, PinKey, PinTable};

/// The pin table held in Redis, where every pod sees the same decisions.
///
/// Sharing a connection pool with [`crate::cache_redis::RedisTable`] would be a
/// reasonable optimization and is deliberately not done yet: the two tables are
/// configured by the same `REDIS_URL` but are otherwise independent, and
/// nothing has measured the connection count as a problem.
pub struct RedisPins {
    connection: redis::aio::ConnectionManager,
}

impl RedisPins {
    /// Connect, and prove it before returning.
    ///
    /// The `PING` is the point, for the reason `RedisTable::connect` gives:
    /// `ConnectionManager` reconnects in the background, so constructing one
    /// against a host that does not exist succeeds and then fails one request
    /// at a time.
    pub async fn connect(url: &str) -> Result<Self, TableError> {
        let client = redis::Client::open(url).map_err(|error| TableError(error.to_string()))?;
        let mut connection = redis::aio::ConnectionManager::new(client)
            .await
            .map_err(|error| TableError(error.to_string()))?;

        redis::cmd("PING")
            .query_async::<()>(&mut connection)
            .await
            .map_err(|error| TableError(error.to_string()))?;

        Ok(Self { connection })
    }
}

#[async_trait::async_trait]
impl PinTable for RedisPins {
    async fn read(&self, key: &PinKey, now_ms: u64) -> Result<Option<Pin>, TableError> {
        let mut connection = self.connection.clone();
        let found: Option<String> = connection
            .get(key.as_str())
            .await
            .map_err(|error| TableError(error.to_string()))?;
        Ok(found.as_deref().and_then(|value| decode(value, now_ms)))
    }

    async fn write(
        &self,
        key: &PinKey,
        pin: &Pin,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Result<(), TableError> {
        let expires_at_ms = now_ms.saturating_add(ttl_ms);
        let mut connection = self.connection.clone();
        let _: () = connection
            .set_ex(
                key.as_str(),
                encode(pin, expires_at_ms),
                // Redis takes seconds here and rounds toward zero, so a TTL
                // under a second would become a key that expires immediately.
                // The floor in `pin_ttl_ms` is five minutes, so this cannot
                // happen today; `max(1)` keeps it from becoming possible by
                // accident if that floor is ever lowered.
                (ttl_ms / 1000).max(1),
            )
            .await
            .map_err(|error| TableError(error.to_string()))?;
        Ok(())
    }
}

/// The same contract as the in-memory table, checked against a real server.
///
/// Ignored by default because it needs one. These exist for the reason the
/// prefix table's do: the two implementations are interchangeable by design,
/// and a replay is only evidence about production if the backend it ran on
/// answers the way production's does.
///
/// ```text
/// redis-server --port 6399 --daemonize yes
/// TUNELOOP_TEST_REDIS_URL=redis://127.0.0.1:6399 cargo test -p tuneloop-core pin_redis -- --ignored
/// ```
#[cfg(test)]
mod redis_backed {
    use super::*;
    use crate::lineage::Lineage;
    use crate::pin::LocalPins;

    const MINUTE: u64 = 60 * 1000;

    async fn table() -> RedisPins {
        let url = std::env::var("TUNELOOP_TEST_REDIS_URL")
            .expect("TUNELOOP_TEST_REDIS_URL must name a server for these tests");
        RedisPins::connect(&url).await.expect("connecting")
    }

    /// A session nothing else will use, so repeated runs do not read each
    /// other's pins and no test flushes a database it does not own.
    fn fresh(name: &str, agent: Option<&str>) -> PinKey {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        PinKey::new(
            "self",
            &Lineage {
                session_id: Some(format!("{name}-{unique}")),
                agent_id: agent.map(str::to_string),
            },
        )
    }

    fn pin(model: &str) -> Pin {
        Pin {
            model: model.to_string(),
            signals: [("task_type", "coding:plan"), ("complexity", "routine")]
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .into(),
            context_tokens: Some(184_320),
            effort_asked: Some(crate::translate::Effort::XHigh),
            effort_applied: Some(crate::translate::Effort::High),
        }
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_decision_written_here_reads_back_here() {
        let pins = table().await;
        let key = fresh("round-trip", None);
        let now = now_ms();

        assert_eq!(pins.read(&key, now).await.unwrap(), None);
        pins.write(&key, &pin("bedrock-claude-opus-5"), 5 * MINUTE, now)
            .await
            .unwrap();
        assert_eq!(
            pins.read(&key, now + MINUTE).await.unwrap(),
            Some(pin("bedrock-claude-opus-5")),
            "including the task type, which a later decision compares against"
        );
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn an_expired_decision_reads_as_a_miss_rather_than_a_stale_route() {
        let pins = table().await;
        let key = fresh("expiry", None);
        let now = now_ms();

        pins.write(&key, &pin("bedrock-claude-opus-5"), 5 * MINUTE, now)
            .await
            .unwrap();
        // The key is still in Redis -- its own TTL is five minutes -- but the
        // moment being asked about is past the lifetime in the value.
        assert_eq!(pins.read(&key, now + 6 * MINUTE).await.unwrap(), None);
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_subagent_cannot_reach_its_parents_decision() {
        let pins = table().await;
        let now = now_ms();
        let parent = fresh("lineage", None);
        // Same session, different thread: built from the parent's key so the
        // two genuinely differ only in the agent.
        let child = PinKey::new(
            "self",
            &Lineage {
                session_id: Some(parent.as_str().to_string()),
                agent_id: Some("thread-2".to_string()),
            },
        );

        pins.write(&parent, &pin("bedrock-claude-opus-5"), 5 * MINUTE, now)
            .await
            .unwrap();
        pins.write(&child, &pin("bedrock-claude-haiku-4-5"), 5 * MINUTE, now)
            .await
            .unwrap();

        assert_eq!(
            pins.read(&parent, now + 1).await.unwrap().map(|p| p.model),
            Some("bedrock-claude-opus-5".to_string()),
            "the spawn must not have moved the developer's thread"
        );
    }

    /// The property that makes the trait worth having: ask both backends the
    /// same sequence and get the same answers out.
    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn redis_and_memory_answer_a_lineage_identically() {
        let redis = table().await;
        let local = LocalPins::new();
        let key = fresh("agreement", None);
        let t0 = now_ms();

        // A turn decided, continuations inheriting, a re-decision, then a gap
        // long enough that the prefix it protected has gone cold.
        let timeline: [(u64, Option<&str>); 5] = [
            (0, Some("bedrock-claude-opus-5")),
            (MINUTE, None),
            (2 * MINUTE, Some("bedrock-claude-sonnet-5")),
            (3 * MINUTE, None),
            (9 * MINUTE, None),
        ];

        for (step, (offset, decision)) in timeline.into_iter().enumerate() {
            let at = t0 + offset;
            let from_redis = redis.read(&key, at).await.unwrap();
            let from_memory = local.read(&key, at).await.unwrap();
            assert_eq!(
                from_redis, from_memory,
                "step {step} disagreed: redis {from_redis:?} vs memory {from_memory:?}"
            );

            if let Some(model) = decision {
                redis
                    .write(&key, &pin(model), 5 * MINUTE, at)
                    .await
                    .unwrap();
                local
                    .write(&key, &pin(model), 5 * MINUTE, at)
                    .await
                    .unwrap();
            }
        }
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}
