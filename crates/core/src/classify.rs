//! What kind of work a turn is asking for.
//!
//! One field, `task_type`, from one call. PLAN.md §4's argument for taking
//! `predicted_complexity` and `steering` in the same call still stands and this
//! deliberately does not take them yet: §3's algorithm is defined on
//! `task_type` alone, and the prompt in `classify-turns.ts` has been
//! benchmarked on that field by itself. Adding the other two is a schema change
//! and a re-benchmark, not a code change here.
//!
//! **The prompt is ported nearly verbatim** from `tuneloop-enterprise`'s
//! `processors/classify-turns.ts`, and the enum is ported exactly. That is not
//! laziness about wording: a `task_type` column has no ground truth of its own
//! — nothing in a provider's response says "this was a debug turn" — so
//! agreement with the offline processor is the only external check available,
//! and it only means anything while both ask the same question in the same
//! words.
//!
//! What does *not* transfer is that processor's `extractTurns`, which walks a
//! session store's event log. Here the whole conversation is in the request
//! body we are already holding, which also makes the prompt's first rule —
//! *"CAUSAL: classify each turn using only information from that turn and
//! earlier turns"* — free rather than something to be careful about: a request
//! body cannot contain a turn that has not happened.

use serde_json::{json, Value};

use crate::turn::{is_synthetic, strip_reminders};

/// The enum from `classify-turns.ts`, in its order. Ported exactly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskType {
    CodingPlan,
    CodingImplement,
    CodingDebug,
    CodingReview,
    CodingExplore,
    CodingTesting,
    WritingDoc,
    WritingEmail,
    WritingSummary,
    Other,
}

impl TaskType {
    pub const ALL: [TaskType; 10] = [
        TaskType::CodingPlan,
        TaskType::CodingImplement,
        TaskType::CodingDebug,
        TaskType::CodingReview,
        TaskType::CodingExplore,
        TaskType::CodingTesting,
        TaskType::WritingDoc,
        TaskType::WritingEmail,
        TaskType::WritingSummary,
        TaskType::Other,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            TaskType::CodingPlan => "coding:plan",
            TaskType::CodingImplement => "coding:implement",
            TaskType::CodingDebug => "coding:debug",
            TaskType::CodingReview => "coding:review",
            TaskType::CodingExplore => "coding:explore",
            TaskType::CodingTesting => "coding:testing",
            TaskType::WritingDoc => "writing:doc",
            TaskType::WritingEmail => "writing:email",
            TaskType::WritingSummary => "writing:summary",
            TaskType::Other => "other",
        }
    }

    pub fn parse(text: &str) -> Option<TaskType> {
        TaskType::ALL.into_iter().find(|t| t.as_str() == text)
    }
}

/// The turn to classify, with the context that precedes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnContext {
    /// `classify-turns.ts` leads with this and falls back to `unknown`, so the
    /// prompt keeps its shape whether or not we know the repo.
    pub repo: Option<String>,
    /// Earlier user asks in this conversation, oldest first, already stripped.
    pub prior: Vec<String>,
    /// The ask being classified.
    pub ask: String,
}

/// How much of the ask survives.
///
/// `classify-turns.ts` uses 1,500, which is right for what it reads: messages a
/// human typed into a session store. It is wrong here. A subagent start is a
/// machine-written brief — one captured off the cluster ran 17,911 characters
/// raw and 6,599 after reminders are stripped, with the actual task stated
/// several paragraphs in — so 1,500 would cut it off before it says what the
/// work is, and every subagent would classify on its preamble.
const MAX_ASK: usize = 8_000;

/// Prior asks are context, not the subject, so they are cut much harder. A
/// continuation like "yes, do that" is unclassifiable alone and needs only
/// enough of what came before to be read against.
const MAX_PRIOR: usize = 600;

/// How many earlier asks to carry.
///
/// `classify-turns.ts` replays every turn from the start of the session, which
/// it can afford: it runs offline over a finished transcript. The cluster's
/// measured horizon is a median 3 API calls per decision and a p90 of 16, so
/// six earlier asks covers the great majority of conversations while keeping
/// the call a fixed size rather than one that grows with the session.
const MAX_PRIOR_TURNS: usize = 6;

/// Every real ask in one message, in order.
///
/// Claude Code batches consecutive user-side content into a *single* message as
/// separate text blocks — session reminders, what the developer typed, a slash
/// command's echo, that command's stdout, then what they typed next — and only
/// starts a new message once the assistant has replied. So the unit to filter
/// is the block, not the message.
///
/// Joining the blocks first, which is what this did originally, hands the
/// classifier a mash of history and machinery and calls it one ask. It also
/// puts the real ask at the *end*, where `MAX_ASK` truncates from — so the
/// preamble survives and the question does not.
fn asks_in(message: &Value) -> Vec<String> {
    let blocks: Vec<String> = match message.get("content") {
        Some(Value::String(text)) => vec![text.clone()],
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };

    blocks
        .into_iter()
        .map(|text| strip_reminders(&text))
        .filter(|text| !text.is_empty() && !is_synthetic(text))
        .collect()
}

/// Pull the turn and its context out of an `anthropic_messages` request body.
///
/// Returns `None` when there is nothing a classifier could read: no messages,
/// or a last user message that is entirely reminders and harness machinery. The
/// second case is not hypothetical — a captured turn filtered to nothing and
/// was still handed a confident `coding:plan`, because there was no way for the
/// classifier to say "there was no question here".
pub fn extract(body: &Value) -> Option<TurnContext> {
    let messages = body.get("messages")?.as_array()?;

    let mut asks: Vec<String> = Vec::new();
    for message in messages {
        // Skip `system`-role entries exactly as turn detection does: the
        // mid-conversation-system beta puts them at the tail of 39.7% of
        // captured requests, and reading one as the ask misclassifies the turn.
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        // A tool result is the harness answering the model, not a person
        // asking for something.
        if has_tool_result(message) {
            continue;
        }
        asks.extend(asks_in(message));
    }

    let ask = asks.pop()?;
    let start = asks.len().saturating_sub(MAX_PRIOR_TURNS);
    let prior = asks[start..]
        .iter()
        .map(|t| truncate(t, MAX_PRIOR))
        .collect();

    Some(TurnContext {
        repo: None,
        prior,
        ask: truncate(&ask, MAX_ASK),
    })
}

fn has_tool_result(message: &Value) -> bool {
    message
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks
                .iter()
                .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        })
}

/// Cut on a character boundary, never mid-`char`.
fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// The system prompt, ported from `classify-turns.ts::buildSystem` with the two
/// fields we do not ask for removed and nothing else reworded.
pub fn system_prompt() -> String {
    let values = TaskType::ALL
        .iter()
        .map(|t| t.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "You classify user turns in coding agent sessions. For each turn, assign:

- task_type: the kind of work the user is asking for.
  Values: {values}

Rules:
1. CAUSAL: classify each turn using only information from that turn and earlier turns. Do not let later turns influence earlier classifications.
2. \"yes\", \"ok\", \"continue\", \"looks good\" are continuations, not new work: classify them as the work they continue.
3. For a subagent entry, classify based on the task it was given."
    )
}

/// The user message, following `buildTurnPrompt`'s layout.
pub fn user_prompt(context: &TurnContext) -> String {
    let mut lines = vec![format!(
        "Session repo: {}",
        context.repo.as_deref().unwrap_or("unknown")
    )];
    for (index, prior) in context.prior.iter().enumerate() {
        lines.push(String::new());
        lines.push(format!("=== Turn {index} ==="));
        lines.push(format!("[User]: {prior}"));
    }
    lines.push(String::new());
    lines.push(format!("=== Turn {} ===", context.prior.len()));
    lines.push(format!("[User]: {}", context.ask));
    lines.push(String::new());
    lines.push("Classify the LAST turn only.".to_string());
    lines.join("\n")
}

const TOOL_NAME: &str = "classify_turn";

/// Enough for one forced tool call and nothing else.
const MAX_TOKENS: u64 = 64;

/// The body for a Bedrock `InvokeModel` call.
///
/// `model` and `stream` are absent because Bedrock takes both from the URL, and
/// `anthropic_version` is required — the same three rules the request path's
/// transform follows.
///
/// `tool_choice` forces the tool, which is what makes the answer structured:
/// the enum is enforced by the provider rather than validated afterwards, so an
/// off-enum label is not a state this has to represent.
pub fn invoke_body(context: &TurnContext) -> Value {
    json!({
        "anthropic_version": crate::bedrock::ANTHROPIC_VERSION,
        "max_tokens": MAX_TOKENS,
        "system": system_prompt(),
        "messages": [{ "role": "user", "content": user_prompt(context) }],
        "tools": [{
            "name": TOOL_NAME,
            "description": "Record the classification of the last turn.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "task_type": {
                        "type": "string",
                        "enum": TaskType::ALL.iter().map(|t| t.as_str()).collect::<Vec<_>>(),
                    },
                },
                "required": ["task_type"],
            },
        }],
        "tool_choice": { "type": "tool", "name": TOOL_NAME },
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClassifyError {
    /// The response carried no `tool_use` block for our tool.
    NoToolCall,
    /// The tool call carried a `task_type` outside the enum. Structured output
    /// should make this unreachable; it is an error rather than a coercion to
    /// `other` so that if it ever happens it is visible instead of blended into
    /// a legitimate answer.
    OffEnum(String),
}

impl std::fmt::Display for ClassifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClassifyError::NoToolCall => f.write_str("no tool_use block in the response"),
            ClassifyError::OffEnum(value) => {
                write!(f, "task_type `{value}` is not in the enum")
            }
        }
    }
}

/// Usage as the provider reported it, for pricing the call.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ClassifierUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

/// Read the label out of an Anthropic Messages response.
pub fn task_type_of(response: &Value) -> Result<TaskType, ClassifyError> {
    let block = response
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|b| {
            b.get("type").and_then(Value::as_str) == Some("tool_use")
                && b.get("name").and_then(Value::as_str) == Some(TOOL_NAME)
        })
        .ok_or(ClassifyError::NoToolCall)?;

    let value = block
        .get("input")
        .and_then(|i| i.get("task_type"))
        .and_then(Value::as_str)
        .ok_or(ClassifyError::NoToolCall)?;

    TaskType::parse(value).ok_or_else(|| ClassifyError::OffEnum(value.to_string()))
}

pub fn usage_of(response: &Value) -> ClassifierUsage {
    let usage = response.get("usage");
    let read = |name: &str| {
        usage
            .and_then(|u| u.get(name))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    ClassifierUsage {
        input_tokens: read("input_tokens"),
        output_tokens: read("output_tokens"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(text: &str) -> Value {
        json!({ "role": "user", "content": [{ "type": "text", "text": text }] })
    }

    #[test]
    fn the_last_user_message_is_the_ask() {
        let body = json!({ "messages": [user("first"), user("second")] });
        let context = extract(&body).unwrap();
        assert_eq!(context.ask, "second");
        assert_eq!(context.prior, vec!["first".to_string()]);
    }

    #[test]
    fn a_trailing_system_role_message_is_not_the_ask() {
        // The mid-conversation-system beta puts one at the tail of 39.7% of
        // captured requests. Reading it as the ask classifies the harness's
        // own tool listing instead of the developer's question.
        let body = json!({
            "messages": [
                user("fix the flaky test"),
                { "role": "system", "content": [{ "type": "text", "text": "Available tools: ..." }] },
            ]
        });
        assert_eq!(extract(&body).unwrap().ask, "fix the flaky test");
    }

    #[test]
    fn a_tool_result_is_not_an_ask() {
        let body = json!({
            "messages": [
                user("run the tests"),
                { "role": "user", "content": [{ "type": "tool_result", "content": "ok" }] },
            ]
        });
        let context = extract(&body).unwrap();
        assert_eq!(context.ask, "run the tests");
        assert!(context.prior.is_empty());
    }

    #[test]
    fn reminders_are_stripped_before_anything_else_looks_at_the_text() {
        // A real subagent start is 17,911 characters of which 11,312 are an
        // injected CLAUDE.md. Unstripped, the classifier reads the global
        // instructions rather than the task.
        let body = json!({
            "messages": [user(
                "<system-reminder>Contents of CLAUDE.md: always write tests</system-reminder>\nrefactor the parser"
            )]
        });
        let context = extract(&body).unwrap();
        assert_eq!(context.ask, "refactor the parser");
    }

    #[test]
    fn a_body_whose_only_text_is_a_reminder_is_not_classifiable() {
        let body = json!({
            "messages": [user("<system-reminder>nothing but this</system-reminder>")]
        });
        assert_eq!(extract(&body), None);
    }

    #[test]
    fn a_long_subagent_brief_survives_far_past_the_enterprise_limit() {
        // The captured brief that motivated MAX_ASK: 6,599 characters after
        // stripping, with the task stated well past 1,500.
        let brief = format!("{}\nNOW DO THE THING", "context. ".repeat(700));
        assert!(brief.len() > 6_000);
        let body = json!({ "messages": [user(&brief)] });
        let context = extract(&body).unwrap();
        assert!(
            context.ask.contains("NOW DO THE THING"),
            "the task must survive truncation, or every subagent classifies on its preamble"
        );
    }

    #[test]
    fn only_the_last_few_prior_asks_are_carried() {
        let messages: Vec<Value> = (0..20).map(|i| user(&format!("ask {i}"))).collect();
        let body = json!({ "messages": messages });
        let context = extract(&body).unwrap();
        assert_eq!(context.ask, "ask 19");
        assert_eq!(context.prior.len(), MAX_PRIOR_TURNS);
        assert_eq!(context.prior[0], "ask 13");
    }

    #[test]
    fn a_slash_command_before_a_question_leaves_only_the_question() {
        // The exact shape of a captured turn: the developer typed "hi", ran
        // /model, then typed "hi" again -- and Claude Code batches all of it
        // into ONE message as seven text blocks. Joining them first hands the
        // classifier the command echo and its stdout as though they were the
        // ask, and puts the real ask last, where MAX_ASK truncates from.
        let body = json!({
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": "<system-reminder>CLAUDE.md...</system-reminder>" },
                    { "type": "text", "text": "hi\n" },
                    { "type": "text", "text": "Caveat: The messages below were generated by the user while running local commands." },
                    { "type": "text", "text": "<command-name>/model</command-name>\n<command-args></command-args>" },
                    { "type": "text", "text": "<local-command-stdout>Set model to `Fable 5.1`</local-command-stdout>" },
                    { "type": "text", "text": "what changed in the writer?" },
                ],
            }]
        });
        let context = extract(&body).unwrap();
        assert_eq!(context.ask, "what changed in the writer?");
        assert_eq!(context.prior, vec!["hi".to_string()]);
    }

    #[test]
    fn a_turn_that_is_only_machinery_is_not_classifiable() {
        // One captured turn filtered to nothing and was still handed a
        // confident `coding:plan`. There has to be a way to say "no question
        // was asked here" other than inventing an answer.
        let body = json!({
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": "<command-name>/clear</command-name>" },
                    { "type": "text", "text": "<local-command-stdout>done</local-command-stdout>" },
                ],
            }]
        });
        assert_eq!(extract(&body), None);
    }

    #[test]
    fn an_interrupt_and_a_tool_rejection_are_not_asks() {
        for injected in [
            "[Request interrupted by user]",
            "The user doesn't want to proceed with this tool use",
            "Base directory for this skill: /x/y",
        ] {
            assert!(is_synthetic(injected), "{injected} should be synthetic");
        }
        assert!(!is_synthetic("fix the flaky test in writer.rs"));
    }

    #[test]
    fn a_new_command_tag_variant_does_not_leak_through() {
        // The generic `<...command-*>` match is why this is a port rather than
        // a list of the tags we happen to have seen.
        assert!(is_synthetic(
            "<command-somethingnew>x</command-somethingnew>"
        ));
        assert!(is_synthetic(
            "<local-command-whatever>x</local-command-whatever>"
        ));
    }

    #[test]
    fn content_may_be_a_bare_string() {
        let body = json!({ "messages": [{ "role": "user", "content": "plain" }] });
        assert_eq!(extract(&body).unwrap().ask, "plain");
    }

    #[test]
    fn the_prompt_names_every_enum_value() {
        let system = system_prompt();
        for task in TaskType::ALL {
            assert!(system.contains(task.as_str()), "missing {}", task.as_str());
        }
    }

    #[test]
    fn the_prompt_keeps_the_causal_rule() {
        // The one rule that makes an offline prompt safe to run inline.
        assert!(system_prompt().contains("CAUSAL"));
    }

    #[test]
    fn an_unknown_repo_keeps_the_prompt_shape() {
        let context = TurnContext {
            repo: None,
            prior: vec![],
            ask: "x".into(),
        };
        assert!(user_prompt(&context).starts_with("Session repo: unknown"));
    }

    #[test]
    fn the_prompt_asks_for_the_last_turn_only() {
        let context = TurnContext {
            repo: Some("tuneloop-router".into()),
            prior: vec!["earlier".into()],
            ask: "later".into(),
        };
        let prompt = user_prompt(&context);
        assert!(prompt.contains("Session repo: tuneloop-router"));
        assert!(prompt.contains("=== Turn 0 ===\n[User]: earlier"));
        assert!(prompt.contains("=== Turn 1 ===\n[User]: later"));
        assert!(prompt.ends_with("Classify the LAST turn only."));
    }

    #[test]
    fn the_invoke_body_follows_bedrocks_three_rules() {
        let body = invoke_body(&TurnContext {
            repo: None,
            prior: vec![],
            ask: "x".into(),
        });
        assert_eq!(body["anthropic_version"], crate::bedrock::ANTHROPIC_VERSION);
        assert!(body.get("model").is_none(), "model moves into the URL");
        assert!(body.get("stream").is_none(), "stream moves into the URL");
    }

    #[test]
    fn the_tool_is_forced_so_the_answer_is_structured() {
        let body = invoke_body(&TurnContext {
            repo: None,
            prior: vec![],
            ask: "x".into(),
        });
        assert_eq!(body["tool_choice"]["type"], "tool");
        assert_eq!(body["tool_choice"]["name"], TOOL_NAME);
        let enumerated = body["tools"][0]["input_schema"]["properties"]["task_type"]["enum"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(enumerated, TaskType::ALL.len());
    }

    fn tool_response(task_type: &str) -> Value {
        json!({
            "content": [
                { "type": "text", "text": "" },
                { "type": "tool_use", "name": TOOL_NAME, "input": { "task_type": task_type } },
            ],
            "usage": { "input_tokens": 1200, "output_tokens": 9 },
        })
    }

    #[test]
    fn the_label_is_read_out_of_the_tool_call() {
        assert_eq!(
            task_type_of(&tool_response("coding:debug")),
            Ok(TaskType::CodingDebug)
        );
    }

    #[test]
    fn an_off_enum_label_is_an_error_rather_than_other() {
        // Coercing to `other` would make a schema violation indistinguishable
        // from a legitimate `other`, which is the one thing that would make
        // this column untrustworthy without looking broken.
        assert_eq!(
            task_type_of(&tool_response("coding:refactor")),
            Err(ClassifyError::OffEnum("coding:refactor".into()))
        );
    }

    #[test]
    fn a_response_with_no_tool_call_is_an_error() {
        let response = json!({ "content": [{ "type": "text", "text": "coding:plan" }] });
        assert_eq!(task_type_of(&response), Err(ClassifyError::NoToolCall));
    }

    #[test]
    fn usage_is_read_for_pricing() {
        assert_eq!(
            usage_of(&tool_response("other")),
            ClassifierUsage {
                input_tokens: 1200,
                output_tokens: 9
            }
        );
    }

    #[test]
    fn a_bedrock_classifier_model_prices_under_the_bedrock_key() {
        // The trap this pins: a Bedrock provider's `price_list` resolves to
        // the wire's list (`anthropic`), but an inference-profile id is only
        // unwrapped to its vendor under the literal `bedrock` key. Look it up
        // under the wrong one and there is no error — just no price, and a
        // classifier whose cost silently reads zero.
        const PROFILE: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
        assert!(
            crate::pricing::price_for("bedrock", PROFILE).is_some(),
            "a Bedrock inference-profile id must price under the bedrock key"
        );
        assert!(
            crate::pricing::price_for("anthropic", PROFILE).is_none(),
            "if this ever starts resolving, the worker's price_key comment is stale"
        );
    }

    #[test]
    fn every_enum_value_round_trips() {
        for task in TaskType::ALL {
            assert_eq!(TaskType::parse(task.as_str()), Some(task));
        }
        assert_eq!(TaskType::parse("coding:refactor"), None);
    }
}
