//! Print the cache anchors a captured request produces.
//!
//! Two jobs, and they are the same command run at two moments.
//!
//! **P1's exit criterion.** Per-block segmentation has to reproduce the digests
//! the old per-message code produced at the anchors that survive, or the change
//! silently takes the deployed table cold. Run this before the change, run it
//! after, and diff — a claim a unit test cannot make on its own, because the
//! fixtures in `cache.rs` are the shapes we imagined rather than the ones
//! Claude Code sends.
//!
//! **P4's measurement.** `anchors_of` used to say the median probe was 2
//! digests, counted at message granularity against a design that dropped the
//! message tail. Both halves of that changed, so the figure needs re-counting
//! rather than adjusting.
//!
//! ```text
//! cargo run -p tuneloop-core --example prefix-anchors -- body.json [more.json …]
//! ```
//!
//! Bodies come from `scripts/show-body.py <id> --raw`.

use tuneloop_core::cache;
use tuneloop_core::config::Wire;

/// One captured request, reduced to what the walkback question needs: where it
/// came from, what it would probe, and what it would store.
type Turn<'a> = (&'a String, Vec<u64>, Vec<u64>);

fn main() {
    let paths: Vec<String> = std::env::args().skip(1).collect();
    if paths.is_empty() {
        eprintln!("usage: prefix-anchors <body.json> [body.json …]");
        std::process::exit(2);
    }

    let mut widths: Vec<usize> = Vec::new();
    println!(
        "{:<24} {:>6} {:>6}  {:<18} STORED (digest/ttl_ms)",
        "BODY", "PROBE", "STORE", "TIP"
    );
    for path in &paths {
        let Ok(body) = std::fs::read(path) else {
            eprintln!("{path}: unreadable");
            continue;
        };
        let anchors = cache::anchors(&body, Wire::AnthropicMessages);
        let probe = anchors.digests();
        widths.push(probe.len());

        let name = std::path::Path::new(path)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone());
        let tip = probe
            .first()
            .map(|d| format!("{d:016x}"))
            .unwrap_or_else(|| "-".into());
        let stored: Vec<String> = anchors
            .stores()
            .map(|(digest, ttl)| format!("{digest:016x}/{ttl}"))
            .collect();
        println!(
            "{:<24} {:>6} {:>6}  {:<18} {}",
            &name[name.len().saturating_sub(24)..],
            probe.len(),
            stored.len(),
            tip,
            stored.join(" ")
        );
    }

    if !widths.is_empty() {
        let mut sorted = widths.clone();
        sorted.sort_unstable();
        let median = sorted[sorted.len() / 2];
        let max = sorted[sorted.len() - 1];
        println!(
            "\nprobe width: median {median}, max {max}, over {} bodies",
            sorted.len()
        );
    }

    // P3's exit criterion, and the only one that matters: does turn N's
    // walkback reach what turn N-1 stored? Grouped by model, because that is
    // part of the scope and two models interleaved are two sessions.
    println!("\n=== does turn N find what turn N-1 left? ===");
    let mut by_model: std::collections::BTreeMap<String, Vec<Turn<'_>>> =
        std::collections::BTreeMap::new();
    for path in &paths {
        let Ok(body) = std::fs::read(path) else {
            continue;
        };
        let model = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v.get("model").and_then(|m| m.as_str()).map(String::from))
            .unwrap_or_else(|| "?".into());
        let anchors = cache::anchors(&body, Wire::AnthropicMessages);
        let stored: Vec<u64> = anchors.stores().map(|(digest, _)| digest).collect();
        by_model
            .entry(model)
            .or_default()
            .push((path, anchors.digests().to_vec(), stored));
    }

    let (mut hits, mut misses) = (0, 0);
    for (model, turns) in &by_model {
        for pair in turns.windows(2) {
            let (before, after) = (&pair[0], &pair[1]);
            let name = |p: &str| {
                std::path::Path::new(p)
                    .file_stem()
                    .map(|s| s.to_string_lossy()[s.to_string_lossy().len() - 4..].to_string())
                    .unwrap_or_default()
            };
            for digest in &before.2 {
                match after.1.iter().position(|d| d == digest) {
                    Some(rank) => {
                        hits += 1;
                        println!(
                            "{} -> {}  {:<22} {:016x} found at candidate {rank}",
                            name(before.0),
                            name(after.0),
                            &model[..model.len().min(22)],
                            digest
                        );
                    }
                    None => {
                        misses += 1;
                        println!(
                            "{} -> {}  {:<22} {:016x} MISS",
                            name(before.0),
                            name(after.0),
                            &model[..model.len().min(22)],
                            digest
                        );
                    }
                }
            }
        }
    }
    println!("\n{hits} hit, {misses} miss");
}
