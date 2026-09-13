//! Replay captured requests through the routing building blocks.
//!
//! `scripts/routing-replay.py` feeds this; see that script for the plumbing.
//! Input is one JSON object per line:
//!
//! ```text
//! {"wire":"anthropic_messages","provider_id":…,"upstream_model":…,"at_ms":…,
//!  "cache_read":…,"cache_creation":…,"headers":{…},"body":"<the request body>"}
//! ```
//!
//! Two questions get answered, both of which only real traffic can answer.
//!
//! **What fraction of requests carry a routing decision**, and what the rest
//! turn out to be. A hand-written fixture has whatever shape its author
//! imagined; the reason the security monitor is matched on its system prompt
//! rather than on `max_tokens` is that a replay found four captured monitor
//! calls that did not have the `max_tokens` the plan recorded.
//!
//! **Whether the shadow table's warm/cold answer matches the provider's**,
//! scored against the cache counts the provider actually reported. False
//! "warm" is called out separately because it is the expensive direction: it
//! prices staying as cheap and switching as costly on exactly the turns where
//! switching was free.

use std::collections::BTreeMap;
use std::io::Read;

use tuneloop_core::cache::{self, CacheScope, ShadowTable};
use tuneloop_core::config::Wire;
use tuneloop_core::turn::{self, Turn};

#[derive(serde::Deserialize)]
struct Row {
    wire: String,
    /// The provider's own identity for the model, not the name the client
    /// asked for — see `CacheScope`. The corpus is one account, so the
    /// replay supplies the self-hosted tenant.
    provider_id: String,
    upstream_model: String,
    at_ms: u64,
    cache_read: u64,
    cache_creation: u64,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    body: String,
}

#[derive(Default)]
struct Score {
    scored: u32,
    correct: u32,
    false_warm: u32,
    false_cold: u32,
    /// A false "cold" on a prefix never seen before is the table starting
    /// empty, not the table being wrong: the provider cached it from traffic
    /// that predates this replay.
    cold_start: u32,
    real_misses: u32,
    misses_caught: u32,
    unmarked: u32,
    probe_digests: Vec<usize>,
}

fn main() {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        eprintln!("could not read stdin");
        std::process::exit(1);
    }

    let mut turns: BTreeMap<String, u32> = BTreeMap::new();
    let mut per_wire: BTreeMap<String, Score> = BTreeMap::new();
    let mut table = ShadowTable::new(100_000);
    let mut seen: std::collections::HashSet<(CacheScope, u64)> = Default::default();
    let mut unreadable = 0u32;

    for line in input.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(row) = serde_json::from_str::<Row>(line) else {
            unreadable += 1;
            continue;
        };
        let Some(wire) = parse_wire(&row.wire) else {
            continue;
        };
        let body = row.body.as_bytes();

        let read = turn::read(wire, |name| row.headers.get(name).map(String::as_str), body);
        *turns.entry(label(&read.turn)).or_default() += 1;

        let anchors = cache::anchors(body, wire);
        let scope = CacheScope::new(
            CacheScope::SELF_HOSTED,
            &row.provider_id,
            &row.upstream_model,
        );
        let score = per_wire.entry(row.wire.clone()).or_default();
        if anchors.is_empty() {
            score.unmarked += 1;
            continue;
        }
        score.probe_digests.push(anchors.probe_len());

        let predicted = table.probe(scope, &anchors, row.at_ms).is_warm();
        let observed = row.cache_read > 0;
        // A prefix this model has never been seen with cannot have an entry,
        // so a "cold" answer for it is the table starting empty rather than
        // the table being wrong.
        let never_seen = anchors.digests().iter().all(|d| seen.insert((scope, *d)));

        score.scored += 1;
        if !observed {
            score.real_misses += 1;
        }
        if predicted == observed {
            score.correct += 1;
            if !observed {
                score.misses_caught += 1;
            }
        } else if predicted {
            score.false_warm += 1;
        } else {
            score.false_cold += 1;
            if never_seen {
                score.cold_start += 1;
            }
        }

        table.observe(
            scope,
            &anchors,
            row.cache_read + row.cache_creation,
            row.at_ms,
        );
    }

    println!("== which requests carry a routing decision");
    let total: u32 = turns.values().sum();
    for (kind, n) in &turns {
        println!(
            "   {kind:<34} {n:5}  {:5.1}%",
            100.0 * *n as f64 / total as f64
        );
    }
    let deciding: u32 = turns
        .iter()
        .filter(|(k, _)| k.starts_with("user") || k.starts_with("subagent"))
        .map(|(_, n)| *n)
        .sum();
    println!(
        "   {:<34} {deciding:5}  {:5.1}%  <- the classifier runs here",
        "(a decision of the developer's)",
        100.0 * deciding as f64 / total as f64
    );

    println!("\n== shadow table, against the cache counts the provider reported");
    for (wire, s) in &per_wire {
        if s.scored == 0 {
            continue;
        }
        let mut probes = s.probe_digests.clone();
        probes.sort_unstable();
        println!(
            "   {wire:<24} n={:<5} accuracy={:6.1}%  false-warm={:<3} false-cold={} (cold-start {})\
             \n   {:<24} misses caught={}/{}  unmarked={}  probe digests p50={}",
            s.scored,
            100.0 * s.correct as f64 / s.scored as f64,
            s.false_warm,
            s.false_cold,
            s.cold_start,
            "",
            s.misses_caught,
            s.real_misses,
            s.unmarked,
            probes.get(probes.len() / 2).copied().unwrap_or(0),
        );
    }
    if unreadable > 0 {
        println!("\n   {unreadable} input lines could not be read");
    }
}

fn label(turn: &Turn) -> String {
    match turn {
        Turn::Harness(prompt) => format!("harness:{}", prompt.as_str()),
        other => other.as_str().to_string(),
    }
}

fn parse_wire(name: &str) -> Option<Wire> {
    match name {
        "anthropic_messages" => Some(Wire::AnthropicMessages),
        "openai_responses" => Some(Wire::OpenaiResponses),
        "openai_chat_completions" => Some(Wire::OpenaiChatCompletions),
        _ => None,
    }
}
