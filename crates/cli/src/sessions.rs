//! `router sessions`: rebuild sessions from capture once they go quiet.
//!
//! **A worker, not part of the gateway.** A rebuild reads every body in a
//! session from the blob store, and a long session's bodies add up to far more
//! than a gateway pod's memory budget can spare beside the traffic it serves.
//! Run apart, it can be sized for the sessions and fail without taking serving
//! with it.
//!
//! There is no end event, so a session is rebuilt once it has been quiet for
//! `--idle-minutes`, and again whenever it resumes and goes quiet again. The
//! queue is the `sessions` table: the capture writer keeps each row's newest
//! request current, and `Store::claim_sessions` hands out the ones that are
//! due, to any number of workers at once (docs/internal/session-analytics.md, E2).

use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use bytes::Bytes;
use tuneloop_core::blob::{AnyBlobStore, BlobRef, BlobStore};
use tuneloop_core::session::{Rebuilder, PARSE_VERSION};
use tuneloop_core::store::{ClaimedSession, SessionClaim, SessionOutcome, Store};

/// How long a claim holds. Long enough for the longest session's blobs to
/// load; a worker that dies holding one costs that session this much delay.
const LEASE: Duration = Duration::from_secs(10 * 60);

/// Sessions claimed per pass.
const BATCH: i64 = 20;

/// Failures before a session is left alone until it has new requests.
const MAX_ATTEMPTS: i32 = 5;

pub struct Options {
    pub idle: Duration,
    pub interval: Duration,
    /// Rebuild what is due now, then exit.
    pub once: bool,
}

pub async fn run(store: &Store, blobs: &AnyBlobStore, options: &Options) -> Result<()> {
    let claim = SessionClaim {
        idle: options.idle,
        lease: LEASE,
        max_attempts: MAX_ATTEMPTS,
        parse_version: PARSE_VERSION,
        limit: BATCH,
    };

    loop {
        let claimed = match store.claim_sessions(&claim).await {
            Ok(claimed) => claimed,
            Err(error) if options.once => return Err(error.into()),
            // A database that blinked is waited out, not exited over: the
            // claims are in the table, and nothing is lost meanwhile.
            Err(error) => {
                eprintln!("claiming sessions failed, will retry: {error}");
                tokio::time::sleep(options.interval).await;
                continue;
            }
        };

        for session in &claimed {
            let outcome = rebuild(store, blobs, session).await;
            report(session, &outcome);
            match store.finish_session(session, PARSE_VERSION, &outcome).await {
                Ok(true) => {}
                Ok(false) => eprintln!(
                    "  {}: the claim lapsed before the rebuild finished; another worker has it",
                    session.session_id
                ),
                Err(error) => eprintln!(
                    "  {}: recording the rebuild failed, retried when the claim lapses: {error}",
                    session.session_id
                ),
            }
        }

        if options.once && claimed.is_empty() {
            return Ok(());
        }
        // A full batch means more are waiting.
        if (claimed.len() as i64) < BATCH {
            tokio::time::sleep(if options.once {
                Duration::ZERO
            } else {
                options.interval
            })
            .await;
        }
    }
}

/// One session's document, rebuilt now from what capture holds, gzipped as
/// `session_blobs` keeps it, and written nowhere: `router session-doc`. A
/// replay reads its candidate's session this way after each agent run
/// (docs/internal/task-replay.md §5.6), without waiting for the session to go quiet or
/// taking a claim from the workers that rebuild it for good.
pub async fn document(
    store: &Store,
    blobs: &AnyBlobStore,
    org_id: &str,
    session_id: &str,
) -> Result<Vec<u8>> {
    let source = store
        .session_source(org_id, session_id)
        .await?
        .ok_or_else(|| anyhow!("no session {session_id} in {org_id}"))?;
    let now = std::time::SystemTime::now();
    let claimed = ClaimedSession {
        org_id: org_id.to_string(),
        session_id: session_id.to_string(),
        source,
        through: now,
        captures: 0,
        claimed_at: now,
    };
    match rebuild(store, blobs, &claimed).await {
        SessionOutcome::Rebuilt(rebuilt) => Ok(rebuilt.gz),
        SessionOutcome::Refused(why) => bail!("{session_id} is not rebuilt by this version: {why}"),
        SessionOutcome::Failed(why) => bail!("{session_id} could not be rebuilt: {why}"),
    }
}

/// Read one session's turns and rebuild it, loading each body it reads only
/// while it is being read.
async fn rebuild(store: &Store, blobs: &AnyBlobStore, claimed: &ClaimedSession) -> SessionOutcome {
    let turns = match store
        .session_turns(&claimed.org_id, &claimed.session_id, claimed.through)
        .await
    {
        Ok(turns) => turns,
        Err(error) => return SessionOutcome::Failed(format!("reading its requests: {error}")),
    };

    let mut rebuilder = Rebuilder::new(&claimed.source, &claimed.session_id);
    for mut turn in turns {
        if turn.is_read() {
            turn.request_body = match load(blobs, &turn.request_blob).await {
                Ok(body) => body,
                Err(error) => return SessionOutcome::Failed(format!("a request body: {error}")),
            };
            turn.response_body = match load(blobs, &turn.response_blob).await {
                Ok(body) => body,
                Err(error) => return SessionOutcome::Failed(format!("a response body: {error}")),
            };
        }
        if let Err(error) = rebuilder.push(&turn) {
            return SessionOutcome::Refused(error.to_string());
        }
    }
    rebuilder.outcome()
}

async fn load(blobs: &AnyBlobStore, reference: &Option<String>) -> std::io::Result<Bytes> {
    match reference {
        Some(digest) => blobs.get(&BlobRef::from_digest(digest.clone())).await,
        None => Ok(Bytes::new()),
    }
}

fn report(session: &ClaimedSession, outcome: &SessionOutcome) {
    let id = &session.session_id;
    match outcome {
        SessionOutcome::Rebuilt(rebuilt) => eprintln!(
            "  {id}: rebuilt · {} · {} tool calls · {} bytes",
            session.source,
            rebuilt.n_tool_calls,
            rebuilt.gz.len()
        ),
        SessionOutcome::Refused(reason) => {
            eprintln!("  {id}: not rebuilt by this version: {reason}")
        }
        SessionOutcome::Failed(reason) => eprintln!("  {id}: failed: {reason}"),
    }
}
