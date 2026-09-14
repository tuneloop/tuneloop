//! Replay captured requests through the routing building blocks.
//!
//! `scripts/routing-replay.py` feeds this; see that script for the plumbing.
//! Input is one JSON object per line:
//!
//! ```text
//! {"wire":"anthropic_messages","provider_id":…,"upstream_model":…,"at_ms":…,
//!  "cache_read":…,"cache_creation":…,"ttft_ms":…,"headers":{…},
//!  "body":"<the request body>"}
//! ```
//!
//! Three questions get answered, all of which only real traffic can answer.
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
//!
//! **Whether the pin at turn N names the model that actually served turn N+1**
//! — R1's exit criterion. This is the one question here with a *ground truth*:
//! named traffic was served by whatever the client asked for, so "what really
//! served" is on the row. That makes it a test of the lineage key
//! `(tenant, session_id, agent_id)` before anything depends on it, and a
//! disagreement is a key problem rather than a modelling one.
//!
//! A disagreement is not automatically a bug, and the report separates the two
//! causes it can have. A developer who runs `/model` mid-session genuinely
//! changed models, and the pin is right to be stale until the next seam — that
//! shows up as a disagreement on a row whose *lineage* served more than one
//! model. Two lineages sharing one key is the failure that matters, and it
//! shows up as a disagreement inside a lineage that only ever used one.
//!
//! The excuse is deliberately scoped to the lineage and not the session, since
//! the session is the looser test and would wave through exactly the failure
//! being looked for: two lineages inside one session sharing a key read as a
//! session that simply "used more than one model".

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;

use tuneloop_core::cache::{self, CacheScope, ShadowTable};
use tuneloop_core::config::Wire;
use tuneloop_core::lineage::Lineage;
use tuneloop_core::pin::{pin_ttl_ms, Pin, PinKey, PinStore};
use tuneloop_core::turn::{self, HarnessPrompt, Turn};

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
    /// Arrival to `message_start`, so the pin can be stamped from the moment
    /// the provider reported holding the prefix — the clock R0 moved it to.
    /// Absent on rows captured before that column existed.
    #[serde(default)]
    ttft_ms: Option<u64>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    body: String,
}

/// Does the pin name what actually served?
#[derive(Default)]
struct PinScore {
    /// Rows that did not pin and found a decision waiting.
    scored: u32,
    agreed: u32,
    /// The pin named a different model than the one that served.
    disagreed: u32,
    /// …of which: this lineage really did serve more than one model, so the
    /// client changed its mind and the pin is stale rather than wrong.
    disagreed_after_a_model_change: u32,
    /// Rows that did not pin and found nothing — the pin had expired, or the
    /// lineage's opening turn was never captured.
    missed: u32,
    /// Decisions written.
    written: u32,
    /// Rows skipped because the capture holds no headers for them, so no
    /// lineage can be derived at all.
    ///
    /// These are not scored, and excluding them is the difference between a
    /// measurement and a flattering number. `request_headers` was not captured
    /// whole until partway through this corpus, and a row without them derives
    /// an *empty* lineage — so every one of them keys to the same anonymous
    /// pin, and they would be scored against each other as though they were one
    /// long conversation. On this corpus that is 770 of 1295 rows.
    no_lineage: u32,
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

    // --- the pin replay ---------------------------------------------------
    let mut pins = PinStore::new();
    let mut pin_score = PinScore::default();
    // Which models each *lineage* was ever served by, so a disagreement caused
    // by a developer running `/model` can be told from one caused by two
    // lineages sharing a key. Needs a first pass, because the answer is about
    // the whole lineage and the replay is in arrival order.
    //
    // Keyed on the lineage rather than the session deliberately: a session is
    // the looser test, and it would excuse exactly the failure being looked
    // for — two lineages inside one session sharing a key show up as a session
    // that "used more than one model" and get waved through.
    let mut models_per_lineage: HashMap<String, BTreeSet<String>> = HashMap::new();
    // Every *raw* thread identity seen under each pin key, to catch a
    // derivation that collapses two concurrent lineages into one.
    //
    // The raw identity and not `Lineage::agent_id`, which would be vacuous: the
    // pin key is built *from* `agent_id`, so keyed on that, no key can ever hold
    // two and the check would always pass. Compared against what the harness
    // itself stated — Claude Code's agent header, Codex's `thread_id` — it is a
    // real question, and it is the one that fails if `agent_name` is used, since
    // that names a subagent *kind* and two concurrent spawns of one kind share
    // it. See `Lineage`.
    let mut threads_per_key: HashMap<String, BTreeSet<String>> = HashMap::new();
    let mut rows_with_a_thread = 0u32;
    let mut suggestions_that_would_have_stomped = 0u32;
    let mut disagreements_by_kind: BTreeMap<String, u32> = BTreeMap::new();

    let rows: Vec<Row> = input
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|line| match serde_json::from_str::<Row>(line) {
            Ok(row) => Some(row),
            Err(_) => {
                unreadable += 1;
                None
            }
        })
        .collect();

    for row in &rows {
        let lineage = Lineage::read(|name| row.headers.get(name).map(String::as_str));
        let key = PinKey::new(CacheScope::SELF_HOSTED, &lineage);
        models_per_lineage
            .entry(key.as_str().to_string())
            .or_default()
            .insert(row.upstream_model.clone());
    }

    for row in &rows {
        let Some(wire) = parse_wire(&row.wire) else {
            continue;
        };
        let body = row.body.as_bytes();

        let read = turn::read(wire, |name| row.headers.get(name).map(String::as_str), body);
        *turns.entry(label(&read.turn)).or_default() += 1;

        // --- the pin, on the same pass ------------------------------------
        let lineage = Lineage::read(|name| row.headers.get(name).map(String::as_str));
        let pin_key = PinKey::new(CacheScope::SELF_HOSTED, &lineage);
        if let Some(thread) = raw_thread(&row.headers) {
            rows_with_a_thread += 1;
            threads_per_key
                .entry(pin_key.as_str().to_string())
                .or_default()
                .insert(thread);
        }

        let anchors = cache::anchors(body, wire);
        // No headers, so no lineage — see `PinScore::no_lineage`. Skipped
        // entirely rather than scored against the anonymous key they all share.
        if lineage.session_id.is_none() {
            pin_score.no_lineage += 1;
        } else if read.turn.pins() {
            pins.write(
                &pin_key,
                &Pin {
                    // Named traffic: what actually served is the ground truth
                    // this whole exercise is scored against.
                    model: row.upstream_model.clone(),
                    task_type: None,
                },
                pin_ttl_ms(&anchors),
                // `message_start`, the clock R0 moved observations to, so the
                // pin expires with the prefix it protects.
                row.at_ms + row.ttft_ms.unwrap_or(0),
            );
            pin_score.written += 1;
        } else if inherits(&read.turn) {
            // Only rows that *inherit* are scored. §5's branch table: a
            // continuation, a harness call with no lineage of its own, and an
            // indeterminate body all serve on whatever the turn was decided
            // onto. An own-lineage harness call — the security monitor, a title
            // request, a quota probe — does not inherit; it routes by rules,
            // reads its own prefix, and legitimately runs on another model.
            // Scoring those against the pin measures the harness's model
            // choices, not the key, and on this corpus they are 36% of traffic.
            match pins.read(&pin_key, row.at_ms) {
                Some(pin) => {
                    pin_score.scored += 1;
                    if pin.model == row.upstream_model {
                        pin_score.agreed += 1;
                    } else {
                        pin_score.disagreed += 1;
                        *disagreements_by_kind.entry(label(&read.turn)).or_default() += 1;
                        let changed = models_per_lineage
                            .get(pin_key.as_str())
                            .is_some_and(|models| models.len() > 1);
                        if changed {
                            pin_score.disagreed_after_a_model_change += 1;
                        }
                    }
                }
                None => pin_score.missed += 1,
            }
            // The `NextPromptSuggestion` case the design requires explicitly:
            // it shares the developer's key, so under a `pins()` that let it
            // through it would have overwritten the developer's decision.
        }

        // The `NextPromptSuggestion` case the design requires explicitly. It
        // shares the developer's key, so under a `pins()` that let it through
        // it would have overwritten the developer's decision once per turn.
        // Checked outside the branch above, because what matters is that it
        // found a live decision — not which branch scored it.
        if matches!(
            read.turn,
            Turn::Harness(HarnessPrompt::NextPromptSuggestion)
        ) && pins.read(&pin_key, row.at_ms).is_some()
        {
            suggestions_that_would_have_stomped += 1;
        }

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
    // --- R1's exit criterion ---------------------------------------------
    println!("\n== the pin, against the model that actually served");
    println!(
        "   decisions written        {:5}   lineages holding one at the end: {}",
        pin_score.written,
        pins.len()
    );
    println!(
        "   skipped, no lineage      {:5}   (headers not captured for these rows, so every one \
         would key alike)",
        pin_score.no_lineage
    );
    if pin_score.scored == 0 {
        println!("   nothing to score: no non-pinning row found a decision waiting");
    } else {
        let agreement = 100.0 * pin_score.agreed as f64 / pin_score.scored as f64;
        println!(
            "   scored                   {:5}   agreement={agreement:5.1}%",
            pin_score.scored
        );
        println!(
            "   disagreed                {:5}   of which this lineage really changed model: {}",
            pin_score.disagreed, pin_score.disagreed_after_a_model_change,
        );
        let key_problems = pin_score.disagreed - pin_score.disagreed_after_a_model_change;
        println!(
            "   unexplained disagreement {key_problems:5}   <- a key problem if this is not zero"
        );
        for (kind, n) in &disagreements_by_kind {
            println!("      disagreed as {kind:<32} {n:5}");
        }
        println!(
            "   pin missed               {:5}   (expired, or the lineage's opening turn \
             predates the corpus)",
            pin_score.missed
        );
    }

    // The two cases the design requires be in the replay explicitly, because
    // both are invisible in the aggregate above.
    let shared: Vec<_> = threads_per_key
        .iter()
        .filter(|(_, threads)| threads.len() > 1)
        .collect();
    let distinct_threads: usize = threads_per_key.values().map(BTreeSet::len).sum();
    println!(
        "\n   subagents: {rows_with_a_thread} rows named a thread, {distinct_threads} distinct \
         threads over {} pin keys",
        threads_per_key.len()
    );
    println!(
        "      pin keys holding more than one thread: {} <- must be zero, or the \
         derivation collapsed two lineages",
        shared.len()
    );
    for (key, threads) in shared.iter().take(5) {
        println!("      {key} held {} threads: {threads:?}", threads.len());
    }
    println!(
        "   next_prompt_suggestion: {suggestions_that_would_have_stomped} calls found a live \
         decision on the developer's own key,\n{:<26} and would have overwritten it under a \
         `pins()` that let them through",
        ""
    );

    if unreadable > 0 {
        println!("\n   {unreadable} input lines could not be read");
    }
}

/// The thread identity the *harness itself* stated, independent of how
/// [`Lineage`] derives one.
///
/// This is the ground truth the derivation is checked against, so it reads the
/// headers directly rather than going through `Lineage` — a check that used the
/// derived value to validate the derivation would prove nothing.
///
/// `None` for a request that names no thread, which is the main thread and is
/// not what this is looking for.
fn raw_thread(headers: &BTreeMap<String, String>) -> Option<String> {
    if let Some(agent) = headers.get("x-claude-code-agent-id") {
        return Some(format!("cc:{agent}"));
    }
    let metadata = headers
        .get("x-codex-turn-metadata")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())?;
    let field = |name: &str| {
        metadata
            .get(name)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    let thread = field("thread_id")?;
    // A thread that is its own session is the main thread, not a spawn.
    (Some(&thread) != field("session_id").as_ref()).then(|| format!("codex:{thread}"))
}

/// Whether this request serves on whatever the turn was decided onto.
///
/// §5's branch table, and the distinction it turns on is not
/// named-versus-harness but *whose prefix this call reads*. A continuation is
/// mid-turn. A `NextPromptSuggestion` rides the developer's prefix — 10/10
/// sharing the anchor — so it inherits too, and routing it anywhere else forks
/// the conversation and pays to rebuild it. An `Indeterminate` body inherits
/// because we could not tell, and a switch is worse than a guess.
///
/// An own-lineage harness call does **not** inherit. It reads a prefix of its
/// own, so one rebuild on a cheap model buys every later call, and the rules
/// send it there. Scoring it against the developer's pin would measure the
/// harness's own model choices — 36% of this corpus.
fn inherits(turn: &Turn) -> bool {
    match turn {
        Turn::Continuation | Turn::Indeterminate => true,
        Turn::Harness(prompt) => !prompt.has_own_lineage(),
        Turn::User | Turn::Subagent => false,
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
