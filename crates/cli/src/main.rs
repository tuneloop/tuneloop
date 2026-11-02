//! `router` — look at what the gateway captured.
//!
//! This is the answer to "what does the data actually look like". It reads the
//! spool directly, so it works whether or not anything downstream of the spool
//! is running.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use tuneloop_core::blob::AnyBlobStore;
use tuneloop_core::config::{self, Opener};
use tuneloop_core::record::CaptureRecord;
use tuneloop_core::sealed::{ConfigKey, CONFIG_KEY_ENV};
use tuneloop_core::spool::{Frame, Spool, SpoolReader};
use tuneloop_core::store::{ClassifyScope, Snapshot, Store};
use tuneloop_core::Config;

mod classify;
// The App's calls and the repo mirror have no caller until `router mine`
// resolves tasks' starting commits (docs/session-analytics.md, E7).
#[allow(dead_code)]
mod github;
mod http;
mod labels;
#[allow(dead_code)]
mod mirror;
mod publish;
mod sessions;

#[derive(Parser)]
#[command(name = "router", about = "Inspect captured gateway traffic")]
struct Cli {
    /// Where the gateway writes its spool.
    #[arg(long, global = true, default_value = "spool", env = "ROUTER_SPOOL_DIR")]
    spool: PathBuf,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// One line per captured request, most recent last.
    Tail {
        /// How many to show.
        #[arg(short = 'n', long, default_value_t = 20)]
        count: usize,
        /// Only requests whose model contains this.
        #[arg(long)]
        model: Option<String>,
        /// Only requests that were aborted by the client.
        #[arg(long)]
        aborted: bool,
        /// One JSON record per line, for piping into jq.
        #[arg(long)]
        json: bool,
    },
    /// Everything recorded about one request.
    Show {
        /// Record id, or a unique prefix of one.
        id: String,
        /// Print the request body only.
        #[arg(long, conflicts_with_all = ["response", "raw"])]
        request: bool,
        /// Print the response body only.
        #[arg(long, conflicts_with_all = ["request", "raw"])]
        response: bool,
        /// Print the raw response bytes, SSE framing and all.
        #[arg(long, conflicts_with_all = ["request", "response"])]
        raw: bool,
        /// Print every header the client sent and the upstream returned.
        #[arg(long)]
        headers: bool,
    },
    /// Aggregate what has been captured.
    Stats {
        /// Dimension to group by.
        #[arg(long, default_value = "model")]
        by: String,
    },
    /// What the gateway itself cost, split from what the upstream cost.
    ///
    /// `ttft` is what the client felt and is mostly the provider. This is the
    /// other number -- the one a team evaluating a proxy asks for, and the one
    /// the product publishes.
    Latency {
        /// Dimension to group by.
        #[arg(long, default_value = "transport")]
        by: String,
    },
    /// Compile a configuration file into a snapshot and publish it.
    ///
    /// The gateway reads published snapshots and never a file. This seals every
    /// credential the file names, validates the result with the same functions
    /// the gateway runs when it loads one, inserts an immutable version and
    /// points the organization at it. Picked up within one reconcile interval.
    ///
    /// The file is a *source* format: it may name environment variables, which
    /// are read here and sealed, and which no published configuration can
    /// express. See `publish.rs`.
    Publish {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// Whose configuration this is.
        #[arg(long)]
        org: String,
        /// The configuration to compile.
        ///
        /// Required, with no default. There was one -- `router.config.yaml`,
        /// the configuration this repository used to ship -- and R5 deleted
        /// that file along with the idea that a deployment's configuration is
        /// something the repository owns. A default naming a path that does not
        /// exist would fail with `No such file or directory` where the real
        /// answer is "say which configuration".
        #[arg(long)]
        config: PathBuf,
        /// A note shown beside the version.
        #[arg(long)]
        label: Option<String>,
        /// Compile, validate and print, without writing anything.
        #[arg(long)]
        dry_run: bool,
    },
    /// Point an organization back at a version it already published.
    ///
    /// The rollback. One update, no rebuild, in force within one reconcile
    /// interval.
    Rollback {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        #[arg(long)]
        org: String,
        #[arg(long)]
        version: i64,
    },
    /// Apply any database migration this database has not seen.
    Migrate {
        /// Postgres connection string.
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
    },
    /// Write everything the spool holds that Postgres does not, and stop.
    ///
    /// The gateway does this continuously when DATABASE_URL is set. This is
    /// for backfilling a spool captured before the database existed.
    Drain {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// Where compressed bodies go.
        #[arg(long, env = "ROUTER_BLOB_DIR", default_value = "blobs")]
        blobs: PathBuf,
    },
    /// Label the last day's unlabelled turns, once, and route nothing.
    ///
    /// Shadow mode: this fills the `signals` labels on traffic that was already
    /// served, offline, for when someone wants the distribution. Every
    /// organization that publishes a `classifier:` section is labelled on its
    /// own model, then the command exits.
    ///
    /// A one-off rather than a worker: run continuously, it was the only
    /// classifier spend there was, on labels nothing read back. See
    /// `classify.rs`.
    Classify {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// Where compressed bodies live, when not using S3.
        #[arg(long, env = "ROUTER_BLOB_DIR", default_value = "blobs")]
        blobs: PathBuf,
        /// How far back to label, in hours. Every turn inside the window costs
        /// one classifier call.
        #[arg(long, default_value_t = 24)]
        hours: u64,
        /// Label these sessions instead, however old, comma-separated: what
        /// task mining segments on. A turn another question answered is asked
        /// again, and its row keeps what routing was told.
        #[arg(long, value_delimiter = ',', conflicts_with = "hours")]
        sessions: Vec<String>,
    },
    /// Rebuild sessions from capture once they go quiet, and keep doing it.
    ///
    /// Any number can run at once: each session goes to one of them. See
    /// `sessions.rs`.
    Sessions {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// Where compressed bodies live, when not using S3.
        #[arg(long, env = "ROUTER_BLOB_DIR", default_value = "blobs")]
        blobs: PathBuf,
        /// How long a session must have been quiet before it is rebuilt. There
        /// is no end event; a session that resumes is rebuilt again.
        #[arg(long, default_value_t = 30)]
        idle_minutes: u64,
        /// How often to look for sessions that have gone quiet.
        #[arg(long, default_value_t = 60)]
        interval_seconds: u64,
        /// Rebuild what is due now, then exit.
        #[arg(long)]
        once: bool,
    },
    /// Bring one organization's repo mirrors up to date through its GitHub
    /// App, and say what each holds: what `router mine` reads history from.
    /// See `mirror.rs`.
    Mirror {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// The organization whose GitHub App to use.
        #[arg(long)]
        org: String,
        /// Where the mirrors live.
        #[arg(long, env = "ROUTER_MIRROR_DIR", default_value = "mirrors")]
        mirrors: PathBuf,
        /// Also say which repo holds this commit: a full hash, a short one, or
        /// a ref.
        #[arg(long)]
        commit: Option<String>,
    },
    /// Print an installation token for one organization's GitHub App, as
    /// JSON (`{token, expires_at}`): for the mining service, whose git calls
    /// fetch from the mirrors. See `github.rs`.
    GithubToken {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// The organization whose GitHub App to use.
        #[arg(long)]
        org: String,
    },
    /// Label one organization's sessions with its own classifier and print
    /// the labels as JSON: what the mining service segments a dataset's
    /// sessions on. With no sessions, only the question. See `labels.rs`.
    Labels {
        #[arg(long, env = "DATABASE_URL")]
        database_url: String,
        /// Where compressed bodies live, when not using S3.
        #[arg(long, env = "ROUTER_BLOB_DIR", default_value = "blobs")]
        blobs: PathBuf,
        /// The organization whose classifier to ask.
        #[arg(long)]
        org: String,
        /// Its sessions to label, comma-separated.
        #[arg(long, value_delimiter = ',')]
        sessions: Vec<String>,
    },
    /// Delete spool day-files already written durably to Postgres and blobs.
    ///
    /// Not retention: a drained spool file is a redundant copy, and the spool
    /// holds bodies uncompressed while the blob store compresses them, so the
    /// write-ahead log runs several times the size of what it backs up.
    ///
    /// Prints what it would remove and changes nothing unless `--apply`.
    Prune {
        /// Drained day-files to keep anyway, newest first, as insurance for
        /// rebuilding Postgres.
        #[arg(long, default_value_t = 1)]
        keep: usize,
        /// Actually delete. Without this the command only reports.
        #[arg(long)]
        apply: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();

    // The database commands touch no spool, so they are handled before one is
    // loaded.
    if let Command::Publish {
        database_url,
        org,
        config,
        label,
        dry_run,
    } = &cli.command
    {
        let key = tuneloop_core::sealed::ConfigKey::from_env().with_context(|| {
            format!(
                "{} must hold the same master key the gateway holds, or what this publishes \
                 will not open there",
                tuneloop_core::sealed::CONFIG_KEY_ENV
            )
        })?;
        let yaml = std::fs::read_to_string(config)
            .with_context(|| format!("reading {}", config.display()))?;
        // Validated against the same functions the gateway runs, so a publish
        // that succeeds here is one that loads there.
        let compiled = publish::compile(&yaml, org, &key)?;

        if *dry_run {
            println!("{}", serde_json::to_string_pretty(&compiled)?);
            eprintln!();
            eprintln!("  Valid. Nothing was written.");
            return Ok(());
        }

        let store = tuneloop_core::store::Store::connect(database_url).await?;
        let version = store.publish(org, &compiled, label.as_deref()).await?;
        println!("{version}");
        eprintln!();
        eprintln!("  org      {org}");
        eprintln!("  version  {version}");
        eprintln!();
        eprintln!("  Every gateway picks this up within 30 seconds.");
        return Ok(());
    }

    if let Command::Rollback {
        database_url,
        org,
        version,
    } = &cli.command
    {
        let store = tuneloop_core::store::Store::connect(database_url).await?;
        store.roll_back_to(org, *version).await.with_context(|| {
            format!(
                "`{org}` has no version {version}; \
                 `select version from org_config_versions where org_id = '{org}'` lists them"
            )
        })?;
        eprintln!("  {org} is now serving version {version}.");
        return Ok(());
    }

    if let Command::Migrate { database_url } = &cli.command {
        let store = tuneloop_core::store::Store::connect(database_url).await?;
        let applied = store.migrate().await?;
        if applied.is_empty() {
            println!("database is already up to date");
        } else {
            for version in &applied {
                println!("applied {version}");
            }
        }
        println!("{} requests stored", store.count().await?);
        return Ok(());
    }

    if let Command::Classify {
        database_url,
        blobs,
        hours,
        sessions,
    } = &cli.command
    {
        return run_classifier(database_url, blobs, *hours, sessions).await;
    }

    if let Command::Sessions {
        database_url,
        blobs,
        idle_minutes,
        interval_seconds,
        once,
    } = &cli.command
    {
        let store = Store::connect(database_url).await?;
        let blobs = open_blobs(blobs).await?;
        let options = sessions::Options {
            idle: std::time::Duration::from_secs(idle_minutes * 60),
            interval: std::time::Duration::from_secs(*interval_seconds),
            once: *once,
        };
        return sessions::run(&store, &blobs, &options).await;
    }

    if let Command::Mirror {
        database_url,
        org,
        mirrors,
        commit,
    } = &cli.command
    {
        return run_mirror(database_url, org, mirrors, commit.as_deref()).await;
    }

    if let Command::GithubToken { database_url, org } = &cli.command {
        return run_github_token(database_url, org).await;
    }

    if let Command::Labels {
        database_url,
        blobs,
        org,
        sessions,
    } = &cli.command
    {
        // Required, as for `classify`: the classifier credentials labelling
        // spends are sealed with it.
        let config_key = ConfigKey::from_env().with_context(|| {
            format!("{CONFIG_KEY_ENV} is required: the provider credentials this command spends are sealed with it")
        })?;
        let store = Arc::new(Store::connect(database_url).await?);
        let blobs = Arc::new(open_blobs(blobs).await?);
        return labels::run(store, blobs, config_key, org, sessions).await;
    }

    if let Command::Prune { keep, apply } = &cli.command {
        let today = format!("{}.tlr", tuneloop_core::time::date_of(now_ms()));
        let report = tuneloop_core::writer::reclaimable(&cli.spool, &today, *keep)?;

        if report.files.is_empty() {
            println!(
                "nothing to reclaim · {} drained file(s) kept as insurance · {} not yet durable",
                report.retained, report.undrained
            );
            return Ok(());
        }

        for path in &report.files {
            println!("  {}", path.display());
        }
        println!(
            "{} file(s), {} · {} kept as insurance · {} not yet durable",
            report.files.len(),
            human_bytes(report.bytes),
            report.retained,
            report.undrained
        );

        if *apply {
            let freed = tuneloop_core::writer::reclaim(&report)?;
            println!("removed · {} freed", human_bytes(freed));
        } else {
            println!("(dry run — pass --apply to delete)");
        }
        return Ok(());
    }

    if let Command::Drain {
        database_url,
        blobs,
    } = &cli.command
    {
        let store = tuneloop_core::store::Store::connect(database_url).await?;
        let blob_store = open_blobs(blobs).await?;
        let mut writer = tuneloop_core::writer::Writer::new(&cli.spool, blob_store, store);
        let report = writer.drain_once().await?;
        println!(
            "read {} · written {} · already present {}",
            report.read, report.written, report.duplicates
        );
        return Ok(());
    }

    let frames = load(&cli.spool)?;

    match cli.command {
        Command::Tail {
            count,
            model,
            aborted,
            json,
        } => tail(&frames, count, model.as_deref(), aborted, json),
        Command::Show {
            id,
            request,
            response,
            raw,
            headers,
        } => show(&frames, &id, request, response, raw, headers)?,
        Command::Stats { by } => stats(&frames, &by)?,
        Command::Latency { by } => latency(&frames, &by)?,
        Command::Publish { .. }
        | Command::Rollback { .. }
        | Command::Migrate { .. }
        | Command::Drain { .. }
        | Command::Prune { .. }
        | Command::Classify { .. }
        | Command::Sessions { .. }
        | Command::Labels { .. }
        | Command::Mirror { .. }
        | Command::GithubToken { .. } => {
            unreachable!("handled above")
        }
    }
    Ok(())
}

/// The blob store: S3 when `BLOB_S3_BUCKET` is set, as the gateway decides,
/// otherwise `dir`.
async fn open_blobs(dir: &PathBuf) -> Result<AnyBlobStore> {
    Ok(match std::env::var("BLOB_S3_BUCKET") {
        Ok(bucket) => {
            let prefix = std::env::var("BLOB_S3_PREFIX").unwrap_or_else(|_| "blobs".to_string());
            AnyBlobStore::S3(tuneloop_core::blob::S3BlobStore::new(bucket, prefix).await)
        }
        Err(_) => AnyBlobStore::Local(tuneloop_core::blob::LocalFs::open(dir)?),
    })
}

fn load(dir: &PathBuf) -> Result<Vec<Frame>> {
    let spool = Spool::open(dir).with_context(|| format!("opening spool at {}", dir.display()))?;
    let mut frames = Vec::new();
    for path in spool.files()? {
        frames.extend(
            SpoolReader::open(&path).with_context(|| format!("reading {}", path.display()))?,
        );
    }
    frames.sort_by(|a, b| a.record.id.cmp(&b.record.id));
    Ok(frames)
}

fn tail(frames: &[Frame], count: usize, model: Option<&str>, aborted_only: bool, json: bool) {
    let selected: Vec<&Frame> = frames
        .iter()
        .filter(|f| {
            model.is_none_or(|needle| {
                f.record
                    .model_requested
                    .as_deref()
                    .is_some_and(|m| m.contains(needle))
            })
        })
        .filter(|f| !aborted_only || f.record.client_aborted)
        .collect();

    if selected.is_empty() {
        println!("no captured requests match");
        return;
    }

    for frame in selected.iter().rev().take(count).rev() {
        if json {
            match serde_json::to_string(&frame.record) {
                Ok(line) => println!("{line}"),
                Err(error) => eprintln!("skipping {}: {error}", frame.record.id),
            }
        } else {
            println!("{}", summary_line(&frame.record));
        }
    }
}

fn summary_line(r: &CaptureRecord) -> String {
    let mode = if r.stream { "stream" } else { "single" };
    let model = r.model_requested.as_deref().unwrap_or("-");

    let mut tokens = format!("in {}", human(r.usage.input_tokens));
    if r.usage.cache_read_tokens > 0 {
        tokens.push_str(&format!(" (cache-r {})", human(r.usage.cache_read_tokens)));
    }
    if r.usage.cache_creation_tokens > 0 {
        // Name the bucket the tokens actually landed in. Claude Code writes 1h
        // caches, and 1h costs 2x input against 5m's 1.25x, so a line that
        // labels the wrong bucket is a line that misprices the turn.
        let ttl = match (r.usage.cache_creation_1h, r.usage.cache_creation_5m) {
            (h, 0) if h > 0 => "1h",
            (0, m) if m > 0 => "5m",
            _ => "mixed",
        };
        tokens.push_str(&format!(
            " (cache-w{ttl} {})",
            human(r.usage.cache_creation_tokens)
        ));
    }
    tokens.push_str(&format!(" out {}", human(r.usage.output_tokens)));

    let ttft = r
        .ttft_ms
        .map(|ms| format!("ttft {:.1}s", ms as f64 / 1000.0))
        .unwrap_or_else(|| "         ".to_string());

    let money = match (&r.cost.usd, &r.cost.absent) {
        (Some(usd), _) => format!("${usd:.4}"),
        // Never a zero: an absent price is a different fact from a free one.
        (None, Some(reason)) => format!("{:>8}", short_absent(reason)),
        (None, None) => "        ".to_string(),
    };

    let flag = if r.client_aborted {
        "  ABORTED"
    } else if r.status >= 400 {
        "  ERROR"
    } else {
        ""
    };

    format!(
        "{}  {:<10}  {:<18} {mode}  {:<34} {ttft}  {:.1}s  {money:>9}  {}{flag}",
        clock(r.received_at_ms),
        short_id(&r.id),
        model,
        tokens,
        r.duration_ms as f64 / 1000.0,
        r.status,
    )
}

fn show(
    frames: &[Frame],
    id: &str,
    request: bool,
    response: bool,
    raw: bool,
    headers: bool,
) -> Result<()> {
    let matches: Vec<&Frame> = frames.iter().filter(|f| f.record.id.contains(id)).collect();

    let frame = match matches.as_slice() {
        [] => anyhow::bail!("no captured request matching `{id}`"),
        [one] => *one,
        many => anyhow::bail!("`{id}` matches {} requests; be more specific", many.len()),
    };

    if headers {
        // Credential values were reduced to their shape at capture time, so
        // what prints here is what is stored: never the material.
        println!("── request headers ─────────────────────────────────");
        for (name, value) in &frame.record.request_headers {
            println!("  {name}: {value}");
        }
        println!("── response headers ────────────────────────────────");
        for (name, value) in &frame.record.response_headers {
            println!("  {name}: {value}");
        }
        return Ok(());
    }

    if request {
        print_json_or_raw(&frame.request_body);
        return Ok(());
    }
    if response || raw {
        if raw || frame.record.stream {
            print!("{}", String::from_utf8_lossy(&frame.response_body));
        } else {
            print_json_or_raw(&frame.response_body);
        }
        return Ok(());
    }

    let r = &frame.record;
    println!("── request ─────────────────────────────────────────");
    println!("  id          {}", r.id);
    println!("  at          {} UTC", clock(r.received_at_ms));
    println!("  key         {}", r.key_prefix);
    println!("  {} {}", r.method, r.path);
    if r.unmatched_route {
        println!("  (unmatched route: forwarded by the catch-all)");
    }
    println!(
        "  model       {} -> {}",
        r.model_requested.as_deref().unwrap_or("-"),
        r.model_upstream
    );
    println!(
        "  provider    {} ({} over {})",
        r.provider_id, r.wire, r.transport
    );
    println!("  upstream    {}", r.upstream_url);
    if let Some(harness) = &r.harness {
        println!(
            "  harness     {harness} {}",
            r.harness_version.as_deref().unwrap_or("")
        );
    }
    if let Some(session) = &r.session_id {
        println!("  session     {session}");
    }
    if !r.betas.is_empty() {
        println!("  betas       {}", r.betas.join(", "));
    }
    println!(
        "  shape       {} messages · {} tools · system {} · images {} · thinking {}",
        r.shape.message_count,
        r.shape.tool_count,
        human(r.shape.system_bytes),
        r.shape.has_images,
        r.shape.thinking_enabled
    );
    println!("  body        {} bytes", human(r.request_bytes));

    println!("── response ────────────────────────────────────────");
    println!(
        "  status      {}{}",
        r.status,
        if r.client_aborted {
            "  (client aborted mid-stream)"
        } else {
            ""
        }
    );
    if let Some(reason) = &r.stop_reason {
        println!("  stop        {reason}");
    }
    if let Some(kind) = &r.error_kind {
        println!("  error       {kind}");
    }
    if r.stream {
        println!("  sse         {} events", r.sse_event_count);
    }
    if let Some(id) = &r.upstream_message_id {
        println!("  message id  {id}");
    }
    println!(
        "  timing      {}{:.2}s total",
        r.ttft_ms
            .map(|ms| format!("ttft {:.2}s · ", ms as f64 / 1000.0))
            .unwrap_or_default(),
        r.duration_ms as f64 / 1000.0
    );
    // The line above is what the client felt, and it is mostly the upstream.
    // This one is what we cost, which is the number anyone evaluating a gateway
    // actually asks for. Absent on rows captured before the split existed.
    if let Some(dispatch) = r.dispatch_ms {
        let ours = match (r.ttft_ms, r.upstream_ttft_ms) {
            (Some(ttft), Some(upstream)) => format!("{}ms gateway", ttft.saturating_sub(upstream)),
            _ => format!("{dispatch}ms gateway"),
        };
        println!(
            "  overhead    {ours}  ({}ms to dispatch{}{}{})",
            dispatch,
            r.upstream_ttft_ms
                .map(|ms| format!(", {ms}ms upstream"))
                .unwrap_or_default(),
            r.classifier_ms
                .map(|ms| format!(", {ms}ms classifier"))
                .unwrap_or_default(),
            // Named here as a share of dispatch, beside the classifier's wait,
            // because that is exactly what it is. Without it this row looks like
            // a gateway that took two seconds to hand a request over.
            r.failover_ms
                .map(|ms| format!(", {ms}ms failover"))
                .unwrap_or_default()
        );
    }
    // Who refused, and with what. The row names the model that *answered*, so
    // this is the only place the attempt that did not appears -- and `route`
    // above already prints `fell_back_in_tier` beside the option stepped over.
    if let Some(status) = r.failover_status {
        println!(
            "  failover    {} refused with {status}; served by {}",
            r.predicted_model.as_deref().unwrap_or("a tier option"),
            r.route_model.as_deref().unwrap_or(&r.model_upstream),
        );
    }
    println!(
        "  body        {} bytes{}",
        human(r.response_bytes),
        if r.response_truncated {
            "  (TRUNCATED at the capture cap)"
        } else {
            ""
        }
    );

    println!("── cost ────────────────────────────────────────────");
    match (&r.cost.usd, &r.cost.absent) {
        (Some(usd), _) => println!("  ${usd:.6}   (rates {})", r.cost.table_version),
        (None, Some(reason)) => println!("  no figure: {}", explain_absent(reason)),
        (None, None) => println!("  no figure"),
    }
    if let Some(limits) = &r.anthropic_limits {
        print_limits(limits);
    }

    println!("── usage ───────────────────────────────────────────");
    if matches!(r.usage.source, tuneloop_core::UsageSource::Absent) {
        println!("  not reported by the upstream");
    } else {
        println!(
            "  in {} · out {}{} · cache read {} · cache write {} (5m {} / 1h {})",
            human(r.usage.input_tokens),
            human(r.usage.output_tokens),
            if r.usage.thinking_tokens > 0 {
                format!(" ({} thinking)", human(r.usage.thinking_tokens))
            } else {
                String::new()
            },
            human(r.usage.cache_read_tokens),
            human(r.usage.cache_creation_tokens),
            human(r.usage.cache_creation_5m),
            human(r.usage.cache_creation_1h),
        );
    }
    println!();
    println!("  --request / --response / --raw for the bodies, --headers for headers");
    Ok(())
}

fn explain_absent(reason: &tuneloop_core::pricing::CostAbsent) -> &'static str {
    use tuneloop_core::pricing::CostAbsent::*;
    match reason {
        ClientCredential => {
            "the caller's own credential paid. A subscription bills against \
                             rolling quota, so there is no per-token price"
        }
        UnknownModel => {
            "no entry in the price table for this model. Add it rather than \
                         reading this as free"
        }
        UsageAbsent => "the upstream reported no usage, so there is nothing to price",
    }
}

/// Anthropic's rate-limit state. For a subscription this is the unit that
/// replaces cost, so it is printed where a dollar figure would be.
fn print_limits(limits: &tuneloop_core::record::AnthropicLimits) {
    use tuneloop_core::record::AnthropicLimits::*;
    match limits {
        Subscription {
            five_hour_utilization,
            seven_day_utilization,
            binding_window,
            overage_status,
            ..
        } => {
            let pct = |v: &Option<f64>| {
                v.map(|v| format!("{:.0}%", v * 100.0))
                    .unwrap_or_else(|| "-".into())
            };
            println!(
                "  quota       5h {} · 7d {}{}{}",
                pct(five_hour_utilization),
                pct(seven_day_utilization),
                binding_window
                    .as_deref()
                    .map(|w| format!(" · binding {w}"))
                    .unwrap_or_default(),
                overage_status
                    .as_deref()
                    .map(|s| format!(" · overage {s}"))
                    .unwrap_or_default(),
            );
        }
        ApiKey {
            requests_remaining,
            requests_limit,
            tokens_remaining,
            tokens_limit,
            ..
        } => {
            let of = |r: &Option<u64>, l: &Option<u64>| match (r, l) {
                (Some(r), Some(l)) => format!("{r}/{l}"),
                _ => "-".into(),
            };
            println!(
                "  limits      requests {} · tokens {}",
                of(requests_remaining, requests_limit),
                of(tokens_remaining, tokens_limit)
            );
        }
    }
}

/// Percentile by nearest rank. Small samples are the normal case here, and an
/// interpolated percentile over nine requests would invent precision the data
/// does not have.
fn pct(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 * p).ceil() as usize).saturating_sub(1);
    sorted[idx.min(sorted.len() - 1)]
}

/// The gateway's own contribution, split out from the upstream's.
///
/// Grouped by transport by default because §5 requires it: a verbatim byte
/// relay and a Bedrock frame decode are different proxies, and one averaged
/// figure covering both would be true of neither.
fn latency(frames: &[Frame], by: &str) -> Result<()> {
    let key = |r: &CaptureRecord| -> String {
        match by {
            "transport" => r.transport.clone(),
            "model" => r.model_requested.clone().unwrap_or_else(|| "-".into()),
            "provider" => r.provider_id.clone(),
            "harness" => r.harness.clone().unwrap_or_else(|| "-".into()),
            _ => "-".into(),
        }
    };
    if !matches!(by, "transport" | "model" | "provider" | "harness") {
        anyhow::bail!("unknown dimension `{by}`: try transport, model, provider, harness");
    }

    #[derive(Default)]
    struct Row {
        gateway: Vec<u64>,
        dispatch: Vec<u64>,
        upstream: Vec<u64>,
        classifier: Vec<u64>,
        unmeasured: u64,
    }
    // Reported under the table rather than as a seventh column. A failover is
    // meant to be rare -- the memo sends the request after it around at decision
    // time -- so a percentile over these would be `-` on nearly every row, which
    // is a lot of width to spend on saying nothing. But when one does happen it
    // lands inside `dispatch`, where it reads as unexplained gateway overhead;
    // leaving it unnamed is the silent failure §8 rules out.
    let mut failovers: Vec<u64> = Vec::new();

    let mut rows: BTreeMap<String, Row> = BTreeMap::new();
    for frame in frames {
        let r = &frame.record;
        let row = rows.entry(key(r)).or_default();
        let Some(dispatch) = r.dispatch_ms else {
            // Captured before the split existed. Counted rather than dropped:
            // a percentile over a filtered sample should say what it filtered.
            row.unmeasured += 1;
            continue;
        };
        row.dispatch.push(dispatch);
        if let (Some(ttft), Some(upstream)) = (r.ttft_ms, r.upstream_ttft_ms) {
            row.gateway.push(ttft.saturating_sub(upstream));
            row.upstream.push(upstream);
        }
        if let Some(ms) = r.classifier_ms {
            row.classifier.push(ms);
        }
        if let Some(ms) = r.failover_ms {
            failovers.push(ms);
        }
    }
    failovers.sort_unstable();
    for row in rows.values_mut() {
        row.gateway.sort_unstable();
        row.dispatch.sort_unstable();
        row.upstream.sort_unstable();
        row.classifier.sort_unstable();
    }

    println!(
        "{:<20} {:>6} {:>15} {:>15} {:>17} {:>15}",
        by.to_uppercase(),
        "N",
        "GATEWAY p50/p90",
        "DISPATCH p50/p90",
        "UPSTREAM p50/p90",
        "CLASSIFIER p50/p90",
    );
    let span = |v: &[u64]| -> String {
        if v.is_empty() {
            "-".to_string()
        } else {
            format!("{}/{}ms", pct(v, 0.5), pct(v, 0.9))
        }
    };
    let mut unmeasured = 0;
    for (name, row) in &rows {
        unmeasured += row.unmeasured;
        if row.dispatch.is_empty() {
            continue;
        }
        println!(
            "{:<20} {:>6} {:>15} {:>15} {:>17} {:>15}",
            truncate(name, 20),
            row.dispatch.len(),
            span(&row.gateway),
            span(&row.dispatch),
            span(&row.upstream),
            span(&row.classifier),
        );
    }
    if unmeasured > 0 {
        println!("\n{unmeasured} requests captured before timings were split, and excluded.");
    }
    if !failovers.is_empty() {
        println!(
            "\n{} of these fell back within their tier, spending {}/{}ms (p50/p90) on the \
             option that refused. That time is inside DISPATCH.",
            failovers.len(),
            pct(&failovers, 0.5),
            pct(&failovers, 0.9),
        );
    }
    println!("\nGATEWAY is ttft minus upstream: what this proxy added.");
    Ok(())
}

fn stats(frames: &[Frame], by: &str) -> Result<()> {
    let key = |r: &CaptureRecord| -> String {
        match by {
            "model" => r.model_requested.clone().unwrap_or_else(|| "-".into()),
            "harness" => r.harness.clone().unwrap_or_else(|| "-".into()),
            "path" => r.path.clone(),
            "status" => r.status.to_string(),
            "provider" => r.provider_id.clone(),
            "session" => r.session_id.clone().unwrap_or_else(|| "-".into()),
            _ => "-".into(),
        }
    };
    if !matches!(
        by,
        "model" | "harness" | "path" | "status" | "provider" | "session"
    ) {
        anyhow::bail!(
            "unknown dimension `{by}`: try model, harness, path, status, provider, session"
        );
    }

    #[derive(Default)]
    struct Row {
        count: u64,
        input: u64,
        output: u64,
        cache_read: u64,
        cost: f64,
        unpriced: u64,
        aborted: u64,
        errors: u64,
    }

    let mut rows: BTreeMap<String, Row> = BTreeMap::new();
    for frame in frames {
        let r = &frame.record;
        let row = rows.entry(key(r)).or_default();
        row.count += 1;
        row.input += r.usage.input_tokens;
        row.output += r.usage.output_tokens;
        row.cache_read += r.usage.cache_read_tokens;
        match r.cost.usd {
            Some(usd) => row.cost += usd,
            // Counted, not silently folded into the total as zero.
            None => row.unpriced += 1,
        }
        row.aborted += u64::from(r.client_aborted);
        row.errors += u64::from(r.status >= 400);
    }

    println!(
        "{:<26} {:>6} {:>9} {:>9} {:>9} {:>10} {:>9} {:>7}",
        by.to_uppercase(),
        "COUNT",
        "IN",
        "OUT",
        "CACHE-R",
        "COST",
        "UNPRICED",
        "ERRORS"
    );
    for (name, row) in &rows {
        println!(
            "{:<26} {:>6} {:>9} {:>9} {:>9} {:>10} {:>9} {:>7}",
            truncate(name, 26),
            row.count,
            human(row.input),
            human(row.output),
            human(row.cache_read),
            format!("${:.2}", row.cost),
            row.unpriced,
            row.errors
        );
    }
    println!("\n{} requests captured", frames.len());
    Ok(())
}

fn print_json_or_raw(bytes: &[u8]) {
    match serde_json::from_slice::<serde_json::Value>(bytes) {
        Ok(value) => println!(
            "{}",
            serde_json::to_string_pretty(&value).unwrap_or_default()
        ),
        Err(_) => print!("{}", String::from_utf8_lossy(bytes)),
    }
}

/// Label every organization's unlabelled turns from the last `hours`, once.
///
/// Each organization is labelled on the classifier it published, for the same
/// reason the gateway reads published snapshots: the classifier model, the
/// credential that reaches it and the price list it is charged against are all
/// per-organization facts.
///
/// An organization whose snapshot will not build is *skipped* and the rest
/// carry on, because nothing is being served and the only cost of skipping is
/// that its turns stay unlabelled. Not being able to read the organizations at
/// all is an error: a one-off that labels nothing should say so.
/// `router mirror`: one organization's mirrors, synced through its App.
async fn run_mirror(
    database_url: &str,
    org_id: &str,
    root: &std::path::Path,
    commit: Option<&str>,
) -> Result<()> {
    let config_key = ConfigKey::from_env().with_context(|| {
        format!("{CONFIG_KEY_ENV} is required: the GitHub App's key is sealed with it")
    })?;
    let store = Store::connect(database_url).await?;
    let app = store
        .github_app(org_id)
        .await?
        .with_context(|| format!("{org_id} has not connected GitHub (Settings → GitHub)"))?;
    let client = http::Client::new();
    let github = github::Github::new(&client, &app, &config_key, org_id)?;
    let token = github.token().await?;
    let repos = github.repos(&token).await?;
    println!(
        "{org_id}: GitHub App `{}` on {} reaches {} repo(s)",
        app.app_slug,
        app.owner_login,
        repos.len()
    );

    let mirrors = mirror::Mirrors::new(root);
    let mut ready = Vec::new();
    for (repo, synced) in mirror::sync(&mirrors, org_id, &repos, Some(&token.token)).await {
        match synced {
            Ok(m) => {
                let branch = m
                    .default_branch()
                    .await?
                    .unwrap_or(repo.default_branch.clone());
                let tip = m.commit(&branch).await?.unwrap_or_else(|| "(empty)".into());
                println!(
                    "  {}  {branch} at {tip}  {}",
                    repo.full_name,
                    m.path().display()
                );
                ready.push(m);
            }
            Err(error) => println!("  {}  not mirrored: {error:#}", repo.full_name),
        }
    }

    if let Some(rev) = commit {
        match mirror::holding(&ready, rev).await? {
            Some((m, sha)) => println!("{rev} is {sha}, in {}", m.path().display()),
            None => println!("{rev}: no mirrored repo holds it"),
        }
    }
    Ok(())
}

async fn run_github_token(database_url: &str, org_id: &str) -> Result<()> {
    let config_key = ConfigKey::from_env().with_context(|| {
        format!("{CONFIG_KEY_ENV} is required: the GitHub App's key is sealed with it")
    })?;
    let store = Store::connect(database_url).await?;
    let app = store
        .github_app(org_id)
        .await?
        .with_context(|| format!("{org_id} has not connected GitHub (Settings → GitHub)"))?;
    let client = http::Client::new();
    let token = github::Github::new(&client, &app, &config_key, org_id)?
        .token()
        .await?;
    println!("{}", github::token_json(&token));
    Ok(())
}

async fn run_classifier(
    database_url: &str,
    blobs: &PathBuf,
    hours: u64,
    sessions: &[String],
) -> Result<()> {
    // Required, exactly as it is for the gateway: every published credential is
    // sealed with it, so a run without it could open nothing and would find
    // every organization unbuildable.
    let config_key = ConfigKey::from_env().with_context(|| {
        format!("{CONFIG_KEY_ENV} is required: the provider credentials this command spends are sealed with it")
    })?;

    // Fixed once, so every organization is labelled over the same window
    // however long the ones before it took.
    let since = std::time::SystemTime::now() - std::time::Duration::from_secs(hours * 3600);
    let (scope, over) = if sessions.is_empty() {
        (ClassifyScope::Since(since), format!("the last {hours}h"))
    } else {
        (
            ClassifyScope::Sessions(sessions),
            format!("{} session(s)", sessions.len()),
        )
    };

    let store = Arc::new(Store::connect(database_url).await?);
    let blob_store = Arc::new(open_blobs(blobs).await?);
    let client = Arc::new(http::Client::new());

    let published: Vec<(String, i64)> = store
        .org_pointers()
        .await
        .context("reading organizations")?
        .into_iter()
        .filter_map(|p| p.active_config_version.map(|v| (p.org_id, v)))
        .collect();
    let snapshots = store
        .snapshots(&published)
        .await
        .context("reading published configuration")?;

    // Sequential across organizations, for the same reason each worker is
    // sequential within one: parallel bursts into one Bedrock account earn a
    // throttle, and nobody is waiting on a one-off.
    let mut total = classify::Pass::default();
    for snapshot in &snapshots {
        let worker = match build_worker(snapshot, &config_key, &store, &client, &blob_store) {
            Ok(Some(worker)) => worker,
            // No `classifier:` section. Not a failure: most organizations
            // publish none.
            Ok(None) => continue,
            Err(error) => {
                eprintln!(
                    "{}  version {} will not build a classifier: {error}",
                    snapshot.org_id, snapshot.version
                );
                continue;
            }
        };
        println!(
            "{}  classifying {over} with {} (version {})",
            snapshot.org_id,
            worker.model_id(),
            snapshot.version
        );
        // One run per organization at a time: task mining's `router labels`
        // may be labelling its sessions, and the sweep below would hand back
        // the rows it is mid-flight on.
        if let Err(error) = store.lock_classifier(&snapshot.org_id).await {
            eprintln!(
                "{}  could not take its classifier: {error}",
                snapshot.org_id
            );
            continue;
        }
        // Rows an interrupted run claimed and never finished. Back on the
        // queue first, so this run can reach them.
        match worker.requeue_running().await {
            Ok(n) if n > 0 => println!("{}  requeued {n} row(s) left running", snapshot.org_id),
            Ok(_) => {}
            Err(error) => eprintln!("{}  requeue failed: {error:#}", snapshot.org_id),
        }

        // Until a claim comes back empty. Every claimed row gets a status,
        // failures included, so nothing is claimed twice and this ends.
        let mut org = classify::Pass::default();
        loop {
            match worker.run_once(scope).await {
                Ok(pass) if pass.claimed == 0 => break,
                Ok(pass) => {
                    org.claimed += pass.claimed;
                    org.labelled += pass.labelled;
                    org.failed += pass.failed;
                    org.cost_usd += pass.cost_usd;
                }
                // Usually the database. Stop this organization rather than
                // spin on it; what it claimed is requeued on the next run.
                Err(error) => {
                    eprintln!("{}  pass failed: {error:#}", snapshot.org_id);
                    break;
                }
            }
        }
        if let Err(error) = store.unlock_classifier(&snapshot.org_id).await {
            eprintln!(
                "{}  could not let go of its classifier: {error}",
                snapshot.org_id
            );
        }
        println!(
            "{}  {} claimed · {} labelled · {} failed · ${:.4}",
            snapshot.org_id, org.claimed, org.labelled, org.failed, org.cost_usd
        );
        total.claimed += org.claimed;
        total.labelled += org.labelled;
        total.failed += org.failed;
        total.cost_usd += org.cost_usd;
    }

    println!(
        "{} labelled · {} failed · ${:.4}",
        total.labelled, total.failed, total.cost_usd
    );
    Ok(())
}

/// One published snapshot into one organization's classifier.
///
/// `Ok(None)` is an organization that published no `classifier:` section, which
/// is every deployment that has not opted in. Everything that can actually go
/// wrong — a snapshot that will not parse, a credential that will not open, a
/// classifier model no provider serves — is an error naming that one
/// organization and nobody else.
///
/// A `String` rather than a typed error, on `reconcile::build`'s precedent and
/// for the same reason: there is exactly one consumer, the line an operator
/// reads beside an organization that is not being classified. What
/// distinguishes these failures is the text, not a branch anybody takes. It is
/// also why the message is composed here rather than layered with `context` —
/// every error in this repository inlines its own source, so a chain-rendered
/// one prints the reason twice.
///
/// The model is resolved here rather than on the first row off the queue, so a
/// worker that cannot reach it says so at build time instead of claiming a row
/// and failing on it.
fn build_worker(
    snapshot: &Snapshot,
    config_key: &ConfigKey,
    store: &Arc<Store>,
    client: &Arc<http::Client>,
    blobs: &Arc<AnyBlobStore>,
) -> Result<Option<classify::Worker<AnyBlobStore>>, String> {
    let config = Config::from_json(snapshot.compiled.clone()).map_err(|e| e.to_string())?;
    let Some(classifier) = config.classifier.clone() else {
        return Ok(None);
    };

    // The same opener the gateway reads a snapshot with, so a credential sealed
    // for another organization fails here too, and a snapshot naming an
    // environment variable is refused rather than handed this pod's own.
    let open: Opener<'_> = &config::snapshot_opener(config_key, &snapshot.org_id);
    let providers = config.clone().resolve(open).map_err(|e| e.to_string())?;
    let registry = config.registry(providers).map_err(|e| e.to_string())?;

    // Every model id the configuration names, checked in one place rather than
    // here alone — `routing:` included, which this binary never reads.
    config.check_models(&registry).map_err(|e| e.to_string())?;

    let question = config
        .question()
        .map_err(|e| e.to_string())?
        .expect("a classifier section asks a question");
    // Every signal this organization defines is a header: there is nothing
    // for a model to answer, so there is no worker, the same as having no
    // `classifier:` at all.
    if !question.asks_anything() {
        return Ok(None);
    }

    let resolved = registry
        .resolve_for_classifier(&classifier.model)
        .map_err(|e| format!("resolving the classifier model `{}`: {e}", classifier.model))?;

    classify::Worker::new(
        snapshot.org_id.clone(),
        store.clone(),
        blobs.clone(),
        client.clone(),
        resolved,
        classifier.kind,
        classifier.model,
        question,
    )
    .map(Some)
    .map_err(|e| e.to_string())
}

/// `HH:MM:SS` in UTC. Deliberately not local time: traces get compared across
/// machines and a local-time column is a lie the moment they do.
fn clock(millis: u64) -> String {
    let secs = (millis / 1000) % 86_400;
    format!(
        "{:02}:{:02}:{:02}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    )
}

/// The tail of an id: enough to name a record to `router show`, short enough
/// to sit in a column.
/// A short label for why there is no price. Never blank and never zero: the
/// reader must be able to tell "no charge" from "we cannot say".
fn short_absent(reason: &tuneloop_core::pricing::CostAbsent) -> &'static str {
    use tuneloop_core::pricing::CostAbsent::*;
    match reason {
        ClientCredential => "quota",
        UnknownModel => "no-price",
        UsageAbsent => "no-usage",
    }
}

fn short_id(id: &str) -> &str {
    // Eight characters: the process salt plus the counter. Six showed only the
    // counter, which is identical across runs.
    let start = id.len().saturating_sub(8);
    &id[start..]
}

fn human(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

/// Bytes at the granularity a human reads them at.
fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max - 1).collect::<String>() + "…"
    }
}
