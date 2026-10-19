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
//! A disagreement is not automatically a bug, and it is attributed by **cache
//! prefix** rather than by model. A row that shares a prefix with the row that
//! pinned is continuing that conversation, so one conversation was served by two
//! models: the client changed its mind and the pin is stale, not wrong. A row
//! that shares none is a different conversation on the same key, which is what a
//! collision looks like — and also what one session starting something new looks
//! like, so it is printed for inspection rather than asserted to be zero.
//!
//! Attributing it by model instead is the trap, and this file fell into it: the
//! first version asked whether the lineage had ever been served more than one
//! model. Both models in a disagreement are by construction in that set — the
//! row contributes one and the pin carries the other — so the answer was always
//! yes and "unexplained disagreement" was identically zero **for any corpus**.
//! It reported zero because it could report nothing else. The anchors digest
//! content and say nothing about the model, which is what makes them an
//! independent signal.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;

use tuneloop_core::cache::{self, CacheScope, ShadowTable};
use tuneloop_core::config::Wire;
use tuneloop_core::lineage::Lineage;
use tuneloop_core::pin::{pin_ttl_ms, Pin, PinKey, PinStore};
use tuneloop_core::turn::{self, HarnessPrompt, Turn};

/// The organization this corpus belongs to.
///
/// A replay scores one captured account against itself, so every row shares a
/// tenant and the partition does nothing here — which is the one place that is
/// still true. It is a literal rather than a read of `requests.org_id` because
/// the corpus predates that column: rows captured before it existed carry no
/// org, and inventing per-row tenants would split pin and cache scopes that
/// were one scope when the traffic actually ran.
const TENANT: &str = "org_replay";

#[derive(serde::Deserialize)]
struct Row {
    wire: String,
    /// The provider's own identity for the model, not the name the client
    /// asked for — see `CacheScope`. The corpus is one account, so the
    /// replay supplies [`TENANT`] for every row.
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
    /// …of which: this row continues the same conversation the pin was written
    /// for — it shares a cache prefix with it — so one conversation was served
    /// by two models and the pin is stale rather than wrong.
    disagreed_after_a_model_change: u32,
    /// …and of the rest: the pinning row and this one carry unrelated
    /// conversations. Two lineages on one key would look like this — and so
    /// would one session whose developer started something genuinely new, which
    /// is why this is reported for inspection rather than asserted to be zero.
    disagreed_no_shared_prefix: u32,
    /// …and: the pinning row anchored nothing, so there is no prefix to compare
    /// and the question cannot be answered for this row at all.
    disagreed_unattributable: u32,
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
    /// long conversation. On this corpus that is 841 of 1,294 rows.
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
    // The cache anchors of the row that last wrote each key's pin, so a
    // disagreement can be attributed without circularity. See the disagreement
    // branch below for why this and not the models the lineage was served by:
    // that answer is derived from the same two facts as the disagreement, so it
    // is always "yes" and the check can never fail.
    let mut digests_at_pin: HashMap<String, BTreeSet<u64>> = HashMap::new();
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
        let Some(wire) = parse_wire(&row.wire) else {
            continue;
        };
        let body = row.body.as_bytes();

        let read = turn::read(wire, |name| row.headers.get(name).map(String::as_str), body);
        *turns.entry(label(&read.turn)).or_default() += 1;

        // --- the pin, on the same pass ------------------------------------
        let lineage = Lineage::read(|name| row.headers.get(name).map(String::as_str));
        let pin_key = PinKey::new(TENANT, &lineage);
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
                    signals: Default::default(),
                    // Left unrecorded rather than approximated. A row carries
                    // `cache_read` and `cache_creation` but not `input_tokens`,
                    // so the sum the gateway writes cannot be reconstructed
                    // here — and nothing in this harness scores sizes, so a
                    // floor built from two thirds of the number would only be a
                    // number that looks answered. Recording it would mean
                    // adding the column to the extract first.
                    context_tokens: None,
                    // The extract carries no reasoning rungs, and nothing here
                    // scores them.
                    effort_asked: None,
                    effort_applied: None,
                },
                pin_ttl_ms(&anchors),
                // `message_start`, the clock R0 moved observations to, so the
                // pin expires with the prefix it protects.
                row.at_ms + row.ttft_ms.unwrap_or(0),
            );
            pin_score.written += 1;
            // What conversation this decision was taken for, so a later
            // disagreement can be attributed to a model change or to a
            // collision without reasoning in a circle.
            // What this row LEFT BEHIND, not what it probed for. The next turn
            // of the same conversation probes for exactly these, which is the
            // pairing `ShadowTable::observe`/`probe` already use -- intersecting
            // two probe sets instead would ask whether both rows were looking
            // for the same thing rather than whether one continues the other.
            digests_at_pin.insert(
                pin_key.as_str().to_string(),
                anchors.stores().map(|(digest, _)| digest).collect(),
            );
        } else if read.turn.inherits() {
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
                        // Does this row continue the conversation that wrote the
                        // pin, or a different one that landed on the same key?
                        //
                        // Answered by the cache anchors, which digest *content*
                        // and say nothing about the model — so they are
                        // independent of the disagreement itself. Sharing a
                        // prefix with the pinning row means one conversation
                        // served by two models, which is the client changing its
                        // mind and is the pin being stale rather than wrong.
                        // Sharing no prefix means two conversations under one
                        // key, which is the failure the key exists to prevent.
                        let written: Option<&BTreeSet<u64>> = digests_at_pin
                            .get(pin_key.as_str())
                            .filter(|written| !written.is_empty());
                        match written {
                            // The pinning row anchored nothing (`Warmth::
                            // Unmarked`), so there is no prefix to share and the
                            // test says nothing either way. Counted apart rather
                            // than as a key problem: an inconclusive check that
                            // reports as a failure is as useless as one that
                            // reports as a pass.
                            None => pin_score.disagreed_unattributable += 1,
                            Some(written) => {
                                if anchors.digests().iter().any(|d| written.contains(d)) {
                                    pin_score.disagreed_after_a_model_change += 1;
                                } else {
                                    pin_score.disagreed_no_shared_prefix += 1;
                                }
                            }
                        }
                    }
                    // Refresh, exactly as the gateway does, and on agreement or
                    // not: the prefix this request probes is re-dated by its own
                    // response, so the pin protecting it has to be too, or it
                    // expires part-way through a long tool loop. A replay that
                    // skipped this would be measuring a router nobody deployed.
                    pins.write(
                        &pin_key,
                        &pin,
                        pin_ttl_ms(&anchors),
                        row.at_ms + row.ttft_ms.unwrap_or(0),
                    );
                }
                None => pin_score.missed += 1,
            }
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

        let scope = CacheScope::new(TENANT, &row.provider_id, &row.upstream_model);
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
        println!("   disagreed                {:5}", pin_score.disagreed);
        println!(
            "      same conversation, two models  {:5}   client changed model; the pin is stale, \
             not wrong",
            pin_score.disagreed_after_a_model_change
        );
        println!(
            "      unrelated conversations        {:5}   <- inspect: a key collision looks like \
             this,",
            pin_score.disagreed_no_shared_prefix
        );
        println!("{:<41}and so does one session starting something new", "");
        println!(
            "      cannot attribute               {:5}   the pinning row anchored nothing",
            pin_score.disagreed_unattributable
        );
        for (kind, n) in &disagreements_by_kind {
            println!("      disagreed as {kind:<32} {n:5}");
        }
        let inheriting = pin_score.scored + pin_score.missed;
        println!(
            "   pin missed               {:5}   {:.1}% of the {inheriting} inheriting rows found \
             nothing",
            pin_score.missed,
            100.0 * pin_score.missed as f64 / inheriting as f64,
        );
        println!(
            "\n   NOTE: agreement is over rows that FOUND a pin, so a key that is too *fine*\n                hides in `pin missed` rather than lowering it. Read the two together."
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
