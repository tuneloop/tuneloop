//! What each upstream actually reports about caching, read off the local spool.
//!
//! This exists because the question it answers cannot be answered by grepping.
//! A spool frame holds both the upstream's bytes and the bytes we sent the
//! client, and `translate.rs` emits an `input_tokens_details` of its own when
//! it converts a non-Responses upstream for a Codex client — so a raw grep for
//! `cached_tokens` finds our own output mixed in with the provider's, and the
//! two disagree about exactly the field in question. Decoding frames is what
//! separates them.
//!
//! What it was built to establish: which upstreams report `cached_tokens`
//! without a cache-*write* figure. OpenAI reports both, which makes
//! `cache_read + cache_creation` come to within three tokens of the whole
//! request and hides the difference. `grok-4.6`, `muse-spark-1.3`, `glm-5.3`
//! and `mimo-v2.5-pro` report only what they read, on **both** wires — which is
//! what ruled out keying the fix on [`Wire`]. See §4.9 of
//! `docs/internal/prefix-matching.md`.
//!
//! Read it by chaining a session: what `LIVE` claims one turn is what `READ`
//! should show on the next turn of the same model. `RECORDED` is the old rule,
//! kept alongside so the rows where it was wrong stay visible.
//!
//! Note that `reports_cache_writes` is recomputed here from the upstream bytes
//! rather than read off `record.usage`: frames captured before that field
//! existed deserialize it as `false`, and trusting it would make every one of
//! them look like a silent upstream.
//!
//! ```text
//! cargo run -p tuneloop-core --example spool-cache-usage -- spool/*.tlr
//! ```

use tuneloop_core::{cache::live_tokens, record::Usage, spool::SpoolReader};

fn main() {
    let paths: Vec<String> = std::env::args().skip(1).collect();
    if paths.is_empty() {
        eprintln!("usage: spool-cache-usage <day.tlr> […]");
        std::process::exit(2);
    }

    println!(
        "{:<14} {:<26} {:<21} {:>7} {:>8} {:>7} {:>9} {:>8}  WRITES",
        "PATH", "MODEL", "PROVIDER", "READ", "CREATION", "NEW", "RECORDED", "LIVE"
    );
    let (mut with_key, mut without_key) = (0u32, 0u32);
    for path in &paths {
        let Ok(reader) = SpoolReader::open(path) else {
            eprintln!("{path}: unreadable");
            continue;
        };
        for frame in reader {
            let record = &frame.record;
            // The upstream's own bytes. Not what we relayed to the client,
            // which is the distinction this whole example exists to make.
            let upstream = String::from_utf8_lossy(&frame.response_body);
            if !upstream.contains("cached_tokens") {
                continue;
            }
            let has_write_key = upstream.contains("cache_write_tokens");
            if has_write_key {
                with_key += 1;
            } else {
                without_key += 1;
            }
            // See the module doc: the stored flag predates these frames, so the
            // upstream's own bytes are the only witness to it.
            let usage = Usage {
                reports_cache_writes: has_write_key,
                ..record.usage
            };
            println!(
                "{:<14} {:<26} {:<21} {:>7} {:>8} {:>7} {:>9} {:>8}  {}",
                record.path,
                truncate(&record.model_upstream, 26),
                truncate(&record.provider_id, 21),
                usage.cache_read_tokens,
                usage.cache_creation_tokens,
                usage.input_tokens,
                usage.cache_read_tokens + usage.cache_creation_tokens,
                live_tokens(&usage),
                has_write_key,
            );
        }
    }
    // The split is the finding. A corpus of only the first kind reads as though
    // the two cache counts were the whole request, because for that kind they
    // very nearly are.
    println!("\n{with_key} turns report a cache-write figure, {without_key} do not");
}

fn truncate(text: &str, width: usize) -> String {
    text.chars().take(width).collect()
}
