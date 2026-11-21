//! Label captured turns with the classifier prompt before and after the
//! per-signal split, through the production rendering and parsing code.
//!
//! `scripts/classifier-replay.py` feeds this and makes the calls; see it for
//! the plumbing and the report. Three modes, each reading JSONL on stdin:
//!
//! - `turns`: `{"id","wire","headers","body"}` per captured request. Prints
//!   `{"id","turn","ask","turns"}` for each one that is a turn the classifier
//!   would label -- a developer's ask or a subagent's brief -- and that the
//!   extractor can read.
//! - `render`: the same input, for the turns chosen. Prints one
//!   `{"id","arm","classifier","url","headers","body"}` per call, **without
//!   credentials**: the script adds them, so no key passes through here.
//! - `read`: `{"id","arm","classifier","response"}`. Prints
//!   `{"id","arm","classifier","labels"}` or `{..., "error"}`.
//!
//! **The arms.** `before` is the prompt deployed before the split: the frozen
//! template in `classifier-replay/before-system-template.txt` over migration
//! 008's seed, whose `task_type` values had no descriptions. `after` is
//! today's `Question::seed()`. The LLM is asked both; a decision model only
//! `after`, because `before` put the whole system prompt into its `input`,
//! which is the layout the split replaced and no longer exists to render.
//!
//! **The classifiers** are the catalog's own entries, compiled from a typed
//! document exactly as a published snapshot is, so the URL, the wire and the
//! decision API are what the gateway would use.

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use tuneloop_core::classify::{self, ClassifierKind, Endpoint, Question};
use tuneloop_core::config::{Config, Wire};
use tuneloop_core::registry::Registry;
use tuneloop_core::signal::Signals;
use tuneloop_core::turn::{self, Turn};

/// Name in the report, how it is asked, and its gateway model id.
const CLASSIFIERS: [(&str, ClassifierKind, &str); 3] = [
    ("haiku", ClassifierKind::Llm, "bedrock/claude-haiku-4-5"),
    ("gpt-6-luna", ClassifierKind::Decision, "openai/gpt-6-luna"),
    ("jev", ClassifierKind::Decision, "typesafe/jev-1.13"),
];

/// The three providers, typed. Credentials are placeholders: `resolve` is
/// handed a closure rather than a key, and the calls leave here without one.
const DOCUMENT: &str = r#"
providers:
  - type: bedrock
    region: us-east-1
    credential: {kind: bedrock_bearer, token: {nonce: '00', ciphertext: '00'}}
    models: [claude-haiku-4-5]
  - id: openai
    type: openai-platform
    credential: {kind: api_key, key: {nonce: '00', ciphertext: '00'}}
    models: [gpt-6-luna]
  - type: typesafe
    credential: {kind: api_key, key: {nonce: '00', ciphertext: '00'}}
    models: [jev-1.13]
"#;

fn registry() -> Registry {
    let document: Value = serde_yaml::from_str(DOCUMENT).expect("the document parses");
    let compiled = tuneloop_core::compile::compile(document).expect("the document compiles");
    let config = Config::from_json(compiled.document).expect("the compiled document parses");
    let aliases = config.aliases.clone();
    let providers = config
        .resolve(&|_| Ok("placeholder".to_string()))
        .expect("resolves");
    Registry::build_with(providers, aliases.as_deref()).expect("builds")
}

fn before() -> Question {
    let sql = include_str!("../../../control-plane/packages/store/migrations/008_signals.sql");
    let seed = sql.split("$seed$").nth(1).expect("008 carries a seed");
    let signals: Signals = serde_json::from_str(seed).expect("the seed parses");
    Question::new(
        &signals,
        Some(include_str!("classifier-replay/before-system-template.txt")),
        None,
    )
    .expect("the deployed prompt checks out")
}

/// Every (arm, classifier) asked, with its question and endpoint.
fn askers() -> Vec<(&'static str, &'static str, Question, Endpoint)> {
    let registry = registry();
    let mut out = Vec::new();
    for (name, kind, model) in CLASSIFIERS {
        let resolved = registry
            .resolve_for_classifier(model)
            .unwrap_or_else(|e| panic!("{model}: {e}"));
        let endpoint =
            Endpoint::resolve(kind, model, &resolved).unwrap_or_else(|e| panic!("{model}: {e}"));
        if kind == ClassifierKind::Llm {
            out.push(("before", name, before(), endpoint.clone()));
        }
        out.push(("after", name, Question::seed(), endpoint));
    }
    out
}

fn wire_of(line: &Value) -> Wire {
    serde_json::from_value(line["wire"].clone()).expect("a known wire")
}

fn body_of(line: &Value) -> Option<Value> {
    serde_json::from_str(line["body"].as_str()?).ok()
}

fn context_of(line: &Value) -> Option<classify::TurnContext> {
    let headers = &line["headers"];
    let header = |name: &str| headers.get(name).and_then(Value::as_str);
    classify::extract(wire_of(line), header, &body_of(line)?)
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    let askers = (mode != "turns").then(askers);

    for line in stdin.lock().lines() {
        let line: Value = serde_json::from_str(&line.expect("stdin")).expect("a JSON line");
        let id = line["id"].clone();
        match mode.as_str() {
            "turns" => {
                let Some(body) = body_of(&line) else { continue };
                let headers = &line["headers"];
                let header = |name: &str| headers.get(name).and_then(Value::as_str);
                let kind = match turn::read_of(wire_of(&line), header, &body).turn {
                    Turn::User => "user",
                    Turn::Subagent => "subagent",
                    _ => continue,
                };
                let Some(context) = context_of(&line) else {
                    continue;
                };
                let ask = context
                    .turns
                    .last()
                    .map(|t| t.user_text.as_str())
                    .unwrap_or("");
                let row = json!({"id": id, "turn": kind, "ask": ask, "turns": context.turns.len()});
                writeln!(out, "{row}").unwrap();
            }
            "render" => {
                let Some(context) = context_of(&line) else {
                    continue;
                };
                for (arm, classifier, question, endpoint) in askers.as_ref().unwrap() {
                    let call = endpoint.call(question, &context, 0);
                    let headers: serde_json::Map<String, Value> = call
                        .headers
                        .iter()
                        .filter(|(name, _)| {
                            !matches!(name.as_str(), "authorization" | "x-api-key")
                                && call.secret_header.as_deref() != Some(name.as_str())
                        })
                        .map(|(name, value)| (name.to_string(), json!(value)))
                        .collect();
                    let body: Value = serde_json::from_slice(&call.body).expect("a JSON body");
                    let row = json!({"id": id, "arm": arm, "classifier": classifier,
                                     "url": call.url, "headers": headers, "body": body});
                    writeln!(out, "{row}").unwrap();
                }
            }
            "read" => {
                let (arm, classifier) = (line["arm"].as_str(), line["classifier"].as_str());
                let Some((_, _, question, endpoint)) = askers
                    .as_ref()
                    .unwrap()
                    .iter()
                    .find(|(a, c, _, _)| Some(*a) == arm && Some(*c) == classifier)
                else {
                    continue;
                };
                let row = match endpoint.answer(question, &line["response"]) {
                    Ok(answer) => json!({"id": id, "arm": arm, "classifier": classifier,
                                         "labels": answer.labels,
                                         "input_tokens": answer.usage.input_tokens}),
                    Err(error) => json!({"id": id, "arm": arm, "classifier": classifier,
                                         "error": error.to_string()}),
                };
                writeln!(out, "{row}").unwrap();
            }
            other => panic!("unknown mode `{other}`: turns, render or read"),
        }
    }
}
