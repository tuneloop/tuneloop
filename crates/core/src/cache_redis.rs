//! The prefix table, out of process.
//!
//! Redis rather than Postgres, and the reason is the shape of the data rather
//! than a preference: every entry here is TTL-native. An entry's expiry *is*
//! its lifetime, so `ShadowTable::sweep` — a pass over the whole table looking
//! for things to forget — disappears into `SET … PX` and becomes the server's
//! job.
//!
//! That is a claim about *storage*, not about answers. Which entries exist is
//! Redis's business; whether one was live at the moment being asked about is
//! this module's, and the two are not the same question. See below.
//!
//! ## The key
//!
//! ```text
//! key    cache:{scope_hex}:{prefix_digest_hex}
//! value  {tokens}:{created_at_ms}:{expires_at_ms}
//! TTL    the anchor's — 5m, 1h, or 24h implicit
//! ```
//!
//! The scope is all 128 bits of [`CacheScope`] and the digest all 64 of the
//! prefix's, so two requests share a key exactly when `ShadowTable` would have
//! shared a map entry. Nothing about the key is new; only where it lives is.
//!
//! ## Why the value carries both bounds Redis appears to know
//!
//! An entry is live over `[created, expires)` and a probe asks about a
//! *specific moment*, which is not necessarily now — the writer drains in
//! completion order and probes with the request's arrival. Redis expiry cannot
//! answer that question: it says whether a key is live **now**, on the server's
//! clock, and "now" is not what was asked.
//!
//! Both halves of that gap are real, and a cross-backend test found the second
//! one rather than this comment predicting it:
//!
//! - Without `created_at_ms`, a probe finds an entry written *after* the moment
//!   it is asking about. That is the whole of the thirteen false warms; see
//!   `cache::Entry`.
//! - Without `expires_at_ms`, a probe about a moment *past* an entry's lifetime
//!   still finds it, because Redis is holding the key on a TTL that started
//!   when the key was written rather than when the anchor says the prefix
//!   began. Asked for a moment twenty minutes after a five-minute prefix was
//!   recorded, Redis answered warm where the in-memory table correctly said
//!   cold.
//!
//! So the stored bounds are the authority and Redis expiry is a garbage
//! collector: it keeps the keyspace bounded by live prefixes rather than by
//! traffic, which is the job `ShadowTable::sweep` does in memory, and it
//! decides nothing. That is what makes the two backends answer identically —
//! the property `redis_and_memory_answer_a_session_identically` exists to hold
//! them to.

use redis::AsyncCommands;

use crate::cache::{Anchors, CacheScope, PrefixTable, TableError, Warmth};

/// The prefix table held in Redis, where every pod sees the same entries.
pub struct RedisTable {
    connection: redis::aio::ConnectionManager,
    /// Cached by its SHA so the body travels once rather than per observation.
    /// `redis::Script` keeps that bookkeeping; this holds it so the script is
    /// compiled once rather than per call.
    write_newer: redis::Script,
}

impl RedisTable {
    /// Connect, and prove it before returning.
    ///
    /// The `PING` is the point. `ConnectionManager` reconnects in the
    /// background, so constructing one against a host that does not exist
    /// succeeds and fails later, one request at a time — which is the failure
    /// mode a gateway must never have on a dependency it was explicitly
    /// configured with. A URL that was set and does not work stops the process
    /// here, the way a missing provider credential does.
    pub async fn connect(url: &str) -> Result<Self, TableError> {
        let client = redis::Client::open(url).map_err(|error| TableError(error.to_string()))?;
        let mut connection = redis::aio::ConnectionManager::new(client)
            .await
            .map_err(|error| TableError(error.to_string()))?;

        redis::cmd("PING")
            .query_async::<()>(&mut connection)
            .await
            .map_err(|error| TableError(error.to_string()))?;

        Ok(Self {
            connection,
            write_newer: redis::Script::new(WRITE_NEWER),
        })
    }

    fn key(scope: CacheScope, digest: u64) -> String {
        format!("cache:{}:{digest:016x}", scope.to_hex())
    }
}

/// Write this observation unless a newer one is already there.
///
/// The guard is the same rule `ShadowTable::observe` applies in memory, and it
/// is here for the same reason: the writer hands observations over in
/// completion order, so an older reading can arrive after a newer one. Letting
/// it win would expire the entry early — a false cold rather than a false warm,
/// but still an answer that depends on the order writes happen to reach the
/// table.
///
/// Read-and-write has to be one step or two writers racing would defeat the
/// comparison, which is what makes this a script rather than a `GET` and a
/// `SET`.
///
/// The pattern names the shape it expects rather than hunting for a delimiter,
/// and that is not style. A value has three fields, so "everything after the
/// first colon" is `created:expires` — which `tonumber` reads as nil, so the
/// guard never fires and an older reading silently wins. That is exactly what
/// this did until the round-trip test against a real server caught it.
const WRITE_NEWER: &str = r#"
local current = redis.call('GET', KEYS[1])
if current then
  local created = tonumber(string.match(current, '^%d+:(%d+):%d+$'))
  if created and created > tonumber(ARGV[2]) then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
return 1
"#;

#[async_trait::async_trait]
impl PrefixTable for RedisTable {
    async fn probe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        now_ms: u64,
    ) -> Result<Warmth, TableError> {
        if anchors.is_empty() {
            return Ok(Warmth::Unmarked);
        }
        let keys: Vec<String> = anchors
            .digests()
            .iter()
            .map(|digest| Self::key(scope, *digest))
            .collect();

        // One round trip for the whole probe. The median walk is two digests
        // and the tail is a conversation's worth, so asking key by key would
        // put a network hop on each — and this runs before a request is
        // dispatched.
        let mut connection = self.connection.clone();
        let found: Vec<Option<String>> = connection
            .mget(&keys)
            .await
            .map_err(|error| TableError(error.to_string()))?;

        // `Anchors` is ordered longest prefix first, so the first live entry is
        // the best one — the same rule the in-memory table follows, and for the
        // same reason: a shorter live prefix understates what is at stake by
        // exactly the amount that decides the switch.
        for entry in found.into_iter().flatten() {
            if let Some(entry) = parse_entry(&entry) {
                // Both bounds from the value. Redis expiry is a sweeper here,
                // not an authority — see the module doc.
                if entry.created_at_ms <= now_ms && now_ms < entry.expires_at_ms {
                    return Ok(Warmth::Warm {
                        tokens: entry.tokens,
                    });
                }
            }
        }
        Ok(Warmth::Cold)
    }

    async fn observe(
        &self,
        scope: CacheScope,
        anchors: &Anchors,
        live_tokens: u64,
        now_ms: u64,
    ) -> Result<(), TableError> {
        // Nothing is cached, so recording an entry would assert warmth that
        // does not exist — the one error class this design has none of.
        if live_tokens == 0 {
            return Ok(());
        }
        let mut connection = self.connection.clone();

        for (digest, ttl_ms) in anchors.stores() {
            let expires_at_ms = now_ms.saturating_add(ttl_ms);
            self.write_newer
                .key(Self::key(scope, digest))
                .arg(format!("{live_tokens}:{now_ms}:{expires_at_ms}"))
                .arg(now_ms)
                .arg(ttl_ms)
                .invoke_async::<i64>(&mut connection)
                .await
                .map_err(|error| TableError(error.to_string()))?;
        }
        Ok(())
    }
}

/// One stored entry: what the provider held, and over what interval.
struct StoredEntry {
    tokens: u64,
    created_at_ms: u64,
    expires_at_ms: u64,
}

/// `{tokens}:{created_at_ms}:{expires_at_ms}`, or `None` for anything else.
///
/// A value this cannot read is treated as absent rather than as zero tokens: a
/// stray key in the namespace, or one written by a build that spelled the value
/// differently, must not be reported as a prefix worth nothing. That covers the
/// two-field values an earlier build wrote, which is the shape a rolling deploy
/// leaves behind — they read as absent and are replaced on the next
/// observation, rather than being read with the expiry field missing.
fn parse_entry(value: &str) -> Option<StoredEntry> {
    let mut fields = value.split(':');
    let entry = StoredEntry {
        tokens: fields.next()?.parse().ok()?,
        created_at_ms: fields.next()?.parse().ok()?,
        expires_at_ms: fields.next()?.parse().ok()?,
    };
    fields.next().is_none().then_some(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_names_the_whole_scope_and_the_whole_digest() {
        let scope = CacheScope::new(CacheScope::SELF_HOSTED, "bedrock", "claude-opus-5");
        let key = RedisTable::key(scope, 0x0123_4567_89ab_cdef);
        assert!(key.starts_with("cache:"));
        assert!(
            key.ends_with(":0123456789abcdef"),
            "the digest is zero-padded to its full width, or two prefixes \
             differing only in leading zeroes share a key: {key}"
        );
        assert_eq!(
            key.len(),
            "cache:".len() + 32 + 1 + 16,
            "128 bits of scope and 64 of digest, both in full: {key}"
        );
    }

    #[test]
    fn two_scopes_that_differ_get_different_keys() {
        let acme = CacheScope::new("acme", "anthropic", "claude-opus-5");
        let globex = CacheScope::new("globex", "anthropic", "claude-opus-5");
        assert_ne!(RedisTable::key(acme, 7), RedisTable::key(globex, 7));
    }

    #[test]
    fn a_value_round_trips() {
        let entry = parse_entry("41928:1757000000000:1757000300000").expect("a readable entry");
        assert_eq!(entry.tokens, 41_928);
        assert_eq!(entry.created_at_ms, 1_757_000_000_000);
        assert_eq!(entry.expires_at_ms, 1_757_000_300_000);
    }

    /// Absent, not zero. A prefix reported as worth nothing is a claim; a key
    /// we cannot read is the absence of one.
    ///
    /// `41928:1757000000000` is in that list on purpose: it is what an earlier
    /// build wrote, and a rolling deploy leaves those behind. Reading one with
    /// the expiry field missing would be the very error this format exists to
    /// prevent, so it reads as absent and the next observation replaces it.
    #[test]
    fn a_value_we_cannot_read_is_not_a_prefix_worth_nothing() {
        for junk in [
            "",
            "41928",
            "41928:1757000000000",
            "abc:123:456",
            "41928::456",
            "41928:1:2:3",
            "41928:1:x",
        ] {
            assert!(parse_entry(junk).is_none(), "{junk:?} became a token count");
        }
    }
}

/// The same contract as the in-memory table, checked against a real server.
///
/// Ignored by default because it needs one. The point of running them is that
/// the two implementations are interchangeable by design — a probe that meant
/// something different depending on which backend answered would make every
/// measurement taken against one unusable against the other — and the only way
/// to know that holds is to ask both the same questions.
///
/// ```text
/// redis-server --port 6399 --daemonize yes
/// TUNELOOP_TEST_REDIS_URL=redis://127.0.0.1:6399 cargo test -p tuneloop-core redis_backed -- --ignored
/// ```
#[cfg(test)]
mod redis_backed {
    use super::*;
    use crate::cache::{anchors, LocalTable, PrefixTable, ShadowTable};
    use crate::config::Wire;

    const MINUTE: u64 = 60 * 1000;

    async fn table() -> RedisTable {
        let url = std::env::var("TUNELOOP_TEST_REDIS_URL")
            .expect("TUNELOOP_TEST_REDIS_URL must name a server for these tests");
        RedisTable::connect(&url).await.expect("connecting")
    }

    /// A scope nothing else will use, so repeated runs do not read each
    /// other's entries and no test needs to flush a database it does not own.
    fn fresh_scope(name: &str) -> CacheScope {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        CacheScope::new(&format!("{name}-{unique}"), "anthropic", "claude-opus-5")
    }

    /// One turn of a Claude Code session, spelled the way Claude Code spells
    /// it: a fixed breakpoint on the system prompt, and a sliding one on the
    /// last message — which is the only place a count gets stored.
    ///
    /// Earlier messages go out as bare strings, the marked one as a
    /// one-element content array. That difference is the client's, not the
    /// conversation's, and `cache::anchors` has to hash through it.
    fn session(turns: &[&str]) -> Anchors {
        let last = turns.len() - 1;
        let messages = turns
            .iter()
            .enumerate()
            .map(|(index, text)| {
                let role = if index % 2 == 0 { "user" } else { "assistant" };
                if index == last {
                    format!(
                        r#"{{"role":"{role}","content":[{{"text":"{text}","cache_control":{{"type":"ephemeral"}}}}]}}"#
                    )
                } else {
                    format!(r#"{{"role":"{role}","content":"{text}"}}"#)
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        anchors(
            format!(
                r#"{{"model":"claude-opus-5",
                    "system":[{{"type":"text","text":"billing"}},
                              {{"type":"text","text":"You are Claude Code.","cache_control":{{"type":"ephemeral"}}}}],
                    "messages":[{messages}]}}"#
            )
            .as_bytes(),
            Wire::AnthropicMessages,
        )
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_prefix_written_here_reads_warm_from_here() {
        let table = table().await;
        let scope = fresh_scope("round-trip");
        let first = session(&["first"]);

        assert_eq!(
            table.probe(scope, &first, 0).await.unwrap(),
            Warmth::Cold,
            "nothing has been written for this scope"
        );

        table.observe(scope, &first, 41_928, MINUTE).await.unwrap();
        assert_eq!(
            table
                .probe(scope, &session(&["first", "sure", "second"]), 2 * MINUTE)
                .await
                .unwrap(),
            Warmth::Warm { tokens: 41_928 },
            "the tip moved on with the ask, so the next turn has to walk back \
             to the breakpoint this one left — and read the count for that \
             prefix, not for the turn that wrote it"
        );
    }

    /// The interval, out of process. Redis holds the upper bound for us; the
    /// lower one is in the value, and it is what keeps a probe from finding an
    /// entry written after the moment it is asking about.
    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_probe_cannot_find_an_entry_written_after_it() {
        let table = table().await;
        let scope = fresh_scope("inversion");
        let anchors = session(&["hello"]);

        table
            .observe(scope, &anchors, 41_928, 13 * MINUTE)
            .await
            .unwrap();

        assert_eq!(
            table.probe(scope, &anchors, 0).await.unwrap(),
            Warmth::Cold,
            "the entry did not exist yet at the moment being asked about"
        );
        assert!(table
            .probe(scope, &anchors, 14 * MINUTE)
            .await
            .unwrap()
            .is_warm());
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn an_older_observation_does_not_overwrite_a_newer_one() {
        let table = table().await;
        let scope = fresh_scope("out-of-order");
        let anchors = session(&["hello"]);

        table
            .observe(scope, &anchors, 41_928, 10 * MINUTE)
            .await
            .unwrap();
        // Reached the provider earlier, scored afterwards.
        table
            .observe(scope, &anchors, 30_000, 2 * MINUTE)
            .await
            .unwrap();

        assert_eq!(
            table.probe(scope, &anchors, 12 * MINUTE).await.unwrap(),
            Warmth::Warm { tokens: 41_928 },
            "the later reading is the current one, whichever order they arrive in"
        );
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_response_that_cached_nothing_leaves_nothing_behind() {
        let table = table().await;
        let scope = fresh_scope("zero");
        let anchors = session(&["hello"]);

        table.observe(scope, &anchors, 0, MINUTE).await.unwrap();
        assert_eq!(
            table.probe(scope, &anchors, 2 * MINUTE).await.unwrap(),
            Warmth::Cold
        );
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn one_tenant_never_reads_anothers_cache() {
        let table = table().await;
        let anchors = session(&["hello"]);
        let (acme, globex) = (fresh_scope("acme"), fresh_scope("globex"));

        table.observe(acme, &anchors, 41_928, MINUTE).await.unwrap();

        assert!(table
            .probe(acme, &anchors, 2 * MINUTE)
            .await
            .unwrap()
            .is_warm());
        assert_eq!(
            table.probe(globex, &anchors, 2 * MINUTE).await.unwrap(),
            Warmth::Cold,
            "identical prefix, different account: nothing of theirs is cached"
        );
    }

    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn a_request_that_marks_nothing_says_so_rather_than_reading_cold() {
        let table = table().await;
        let unmarked = anchors(
            br#"{"model":"claude-opus-5","system":"you are helpful",
                 "messages":[{"role":"user","content":"one"}]}"#,
            Wire::AnthropicMessages,
        );
        assert_eq!(
            table
                .probe(fresh_scope("unmarked"), &unmarked, MINUTE)
                .await
                .unwrap(),
            Warmth::Unmarked,
            "different from cold: nothing to learn and nothing to lose"
        );
    }

    /// The property that makes the trait worth having: ask both backends the
    /// same sequence and get the same answers out.
    ///
    /// The session *grows*, which is the part worth having out of process. Each
    /// turn's tip is a key neither backend has seen, so a warm answer can only
    /// come from walking back to an earlier turn's — and the two reach it by
    /// different means, one `MGET` over the whole candidate list against a map
    /// lookup per digest. They have to land on the same entry.
    #[tokio::test]
    #[ignore = "needs a redis server; see the module doc"]
    async fn redis_and_memory_answer_a_session_identically() {
        let redis = table().await;
        let local = LocalTable::new(64);
        let scope = fresh_scope("agreement");

        // Arrival, message_start, tokens -- a developer turn, a subagent
        // scored out of order, and a turn after the prefix has expired.
        let timeline: [(u64, u64, u64); 4] = [
            (0, 500, 41_928),
            (10 * MINUTE, 10 * MINUTE + 3_000, 44_000),
            (2 * MINUTE, 22 * MINUTE, 44_500),
            (30 * MINUTE, 30 * MINUTE + 400, 45_000),
        ];

        let mut turns: Vec<&str> = Vec::new();
        for (turn, (arrived, answered, tokens)) in timeline.into_iter().enumerate() {
            turns.extend(["and then?", "here you go"]);
            let anchors = session(&turns);
            let from_redis = redis.probe(scope, &anchors, arrived).await.unwrap();
            let from_memory = local.probe(scope, &anchors, arrived).await.unwrap();
            assert_eq!(
                from_redis, from_memory,
                "turn {turn} disagreed: redis {from_redis:?} vs memory {from_memory:?}"
            );

            redis
                .observe(scope, &anchors, tokens, answered)
                .await
                .unwrap();
            local
                .observe(scope, &anchors, tokens, answered)
                .await
                .unwrap();
        }
    }

    /// `ShadowTable` is the structure the replay harness runs on, so it has to
    /// keep answering without a lock or a runtime around it.
    #[test]
    fn the_in_memory_structure_is_still_usable_on_its_own() {
        let mut table = ShadowTable::new(8);
        let anchors = session(&["hello"]);
        let scope = fresh_scope("bare");
        table.observe(scope, &anchors, 41_928, 0);
        assert!(table.probe(scope, &anchors, MINUTE).is_warm());
    }
}
