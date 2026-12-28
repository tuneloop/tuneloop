//! Converting between an inbound protocol and one an upstream speaks.
//!
//! One conversion exists: OpenAI's Responses API in, Anthropic Messages out —
//! which is Codex talking to a Claude model. It is written as a direct adapter
//! rather than through a neutral intermediate representation. LiteLLM routes
//! Responses through chat-completions on the way to Anthropic, which is what
//! lets one bridge serve every provider they support; we serve coding agents
//! only, so that generality is not ours to want, and each hop is somewhere
//! fidelity leaks.
//!
//! **This path is not passthrough**, and the guarantees in `app.rs` about byte
//! relay do not hold here. The body is rebuilt, so it is parsed on the request
//! path — the one place in the gateway that happens, and unavoidable, since we
//! cannot emit Anthropic Messages without reading what came in.
//!
//! What does not survive the conversion, stated rather than discovered:
//!
//! * **Codex's `exec` grammar.** Its primary tool is `type: "custom"` carrying
//!   a Lark grammar that constrains the model's freeform output to parseable
//!   JavaScript. Anthropic has no grammar-constrained tool, so `exec` becomes an
//!   ordinary schema tool taking a code string. The 13KB of semantics in its
//!   description survives verbatim — including the prose documentation of every
//!   nested tool — and only the 249-character syntactic constraint is lost. A
//!   model that emits unparseable JavaScript gets a tool error and retries,
//!   which is a cost the agent already knows how to absorb.
//! * **Foreign reasoning.** OpenAI's `encrypted_content` is decryptable only by
//!   OpenAI, and is in fact bound to the originating organization's key. It is
//!   dropped rather than forwarded as bytes Anthropic would reject.

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::config::Wire;

/// A conversion between the protocol a client speaks and the one an upstream
/// serves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Translation {
    pub from: Wire,
    pub to: Wire,
}

impl Translation {
    pub fn new(from: Wire, to: Wire) -> Self {
        Self { from, to }
    }
}

/// Who a translated request goes to: the configured provider and the model
/// name it is sent as.
///
/// Also who may be shown a reasoning item again. A Responses upstream's
/// reasoning item can be ciphertext bound to the credential that produced
/// it, and nothing says another model of the same host reads one, so it goes
/// back to this exact pair or not at all. See [`AnthropicEncoder`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upstream {
    pub provider: String,
    pub model: String,
}

impl Upstream {
    pub fn new(provider: &str, model: &str) -> Self {
        Self {
            provider: provider.to_string(),
            model: model.to_string(),
        }
    }
}

/// Whether this build can convert `from` into `to`.
///
/// Deliberately a function rather than configuration. A provider should not
/// have to declare itself translatable — it does not know what conversions
/// exist — and a config list would drift from the code that implements them.
pub fn adapter_exists(from: Wire, to: Wire) -> bool {
    matches!(
        (from, to),
        (Wire::OpenaiResponses, Wire::AnthropicMessages)
            | (Wire::AnthropicMessages, Wire::OpenaiResponses)
            | (Wire::AnthropicMessages, Wire::OpenaiChatCompletions)
            | (Wire::OpenaiResponses, Wire::OpenaiChatCompletions)
            | (Wire::GeminiGenerateContent, Wire::AnthropicMessages)
            | (Wire::GeminiGenerateContent, Wire::OpenaiResponses)
            | (Wire::GeminiGenerateContent, Wire::OpenaiChatCompletions)
    )
}

/// Convert a request from one format into another.
///
/// Keyed on the *pair*, not the destination. Dispatching on the target alone
/// reads fine while every target has one possible source, and stops being true
/// the moment a third wire exists -- at which point the wrong reader runs on a
/// body it half-understands and produces a plausible request rather than an
/// error. An unsupported pair is refused here instead.
pub fn request(
    body: &[u8],
    conversion: Translation,
    upstream: &Upstream,
) -> Result<Translated, TranslateError> {
    match (conversion.from, conversion.to) {
        (Wire::OpenaiResponses, Wire::AnthropicMessages) => {
            responses_to_anthropic(body, &upstream.model)
        }
        (Wire::AnthropicMessages, Wire::OpenaiResponses) => anthropic_to_responses(body, upstream),
        (Wire::AnthropicMessages, Wire::OpenaiChatCompletions) => {
            anthropic_to_chat_completions(body, &upstream.model)
        }
        (Wire::OpenaiResponses, Wire::OpenaiChatCompletions) => {
            responses_to_chat_completions(body, &upstream.model)
        }
        (Wire::GeminiGenerateContent, Wire::AnthropicMessages) => {
            crate::translate_gemini::gemini_to_anthropic(body, upstream)
        }
        (Wire::GeminiGenerateContent, Wire::OpenaiResponses) => {
            crate::translate_gemini::gemini_to_responses(body, upstream)
        }
        (Wire::GeminiGenerateContent, Wire::OpenaiChatCompletions) => {
            crate::translate_gemini::gemini_to_chat_completions(body, &upstream.model)
        }
        (from, to) => Err(TranslateError::Unsupported { from, to }),
    }
}

/// The path a converted request goes to on the target provider.
pub fn upstream_path(to: Wire) -> &'static str {
    match to {
        Wire::AnthropicMessages => "/v1/messages",
        Wire::OpenaiResponses => "/v1/responses",
        Wire::OpenaiChatCompletions => "/v1/chat/completions",
        Wire::GeminiGenerateContent => "/v1beta/models",
    }
}

/// Anthropic requires `max_tokens`; the Responses API has no equivalent field
/// and Codex sends none. Generous enough not to truncate a real coding turn.
pub(crate) const DEFAULT_MAX_TOKENS: u64 = 32000;

#[derive(Debug, thiserror::Error)]
pub enum TranslateError {
    #[error("request body is not a JSON object")]
    NotAnObject,
    #[error("no conversion from {from} to {to}")]
    Unsupported { from: Wire, to: Wire },
}

/// What a conversion changed, for the record rather than for the client.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Translated {
    pub body: Vec<u8>,
    /// Whether the client asked for a stream.
    pub stream: bool,
    /// Things the upstream will not be told about, named so a capability going
    /// missing shows up in a query rather than nowhere.
    pub dropped: Vec<String>,
    /// What the response side needs to know about the request's tools, which
    /// an upstream's tool call carries no trace of.
    pub client_tools: ClientTools,
}

/// How a Responses client declared its tools, for the response side.
///
/// An Anthropic `tool_use` or a chat `tool_call` names a function and nothing
/// else, and Codex refuses a call that comes back in the wrong shape --
/// `unsupported call: spawn_agent` for one missing its namespace. So the
/// request-side conversion records what the flattening lost.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ClientTools {
    /// Declared freeform (`type: custom`): returned as a `custom_tool_call`
    /// with its one-field wrapper unwrapped, not as JSON arguments.
    pub freeform: Vec<String>,
    /// A function declared inside a `namespace` group, by the flat name the
    /// upstream sees, to that namespace: returned with `namespace` set.
    pub namespaces: std::collections::BTreeMap<String, String>,
    /// `tool_search` was declared. A call to it is returned as a
    /// `tool_search_call`, which Codex answers with the tools it found.
    pub tool_search: bool,
    /// An Anthropic client's own search tool, declared upstream as a
    /// client-executed `tool_search`: the name its `tool_search_call` is
    /// returned under.
    pub search_tool: Option<String>,
}

impl ClientTools {
    fn is_freeform(&self, name: &str) -> bool {
        self.freeform.iter().any(|tool| tool == name)
    }

    fn namespace(&self, name: &str) -> Option<&str> {
        self.namespaces.get(name).map(String::as_str)
    }

    fn searches(&self, name: &str) -> bool {
        self.tool_search && name == TOOL_SEARCH
    }
}

/// The name a client-executed `tool_search` is declared under once flattened.
/// Codex declares it with `type: tool_search` and no name at all.
const TOOL_SEARCH: &str = "tool_search";

/// The tool Claude Code loads its deferred tools with. Anthropic marks no tool
/// as a client's search: it is whichever tool answers with `tool_reference`
/// blocks, and a first turn has no answers yet. So it is known by name.
const CLAUDE_CODE_TOOL_SEARCH: &str = "ToolSearch";

/// The reasoning intent a request carries, normalised across vocabularies.
///
/// Anthropic states it as `output_config.effort`, with `thinking` saying
/// whether to think at all. OpenAI states it as one `reasoning_effort` (or
/// `reasoning.effort` on Responses) where `none` means don't. Normalising to a
/// single ladder is what lets a conversion carry the intent rather than drop
/// it -- and a dropped effort is not a neutral loss: it silently hands the
/// upstream its own default, which is a different request than the client made.
/// **The declaration order is the ladder**, and `Max` sits above `XHigh`.
///
/// That is settled from this file rather than chosen: [`Effort::from_thinking_budget`]
/// puts `Max` in a higher band than `XHigh` (16,384 against 8,192), and
/// [`Effort::openai_label`] clamps `Max` *down* to `xhigh` for a vocabulary that
/// has no `max`. Both only make sense one way round.
///
/// It is worth writing down because LiteLLM disagrees with itself here: its
/// Bedrock effort ceiling orders `low < medium < high < max < xhigh`
/// (`bedrock/common_utils.py:82-88`), the opposite pair. We align to their
/// *budget thresholds* deliberately (see `from_thinking_budget`) and not to that
/// table — so adopting a ceiling value from it verbatim would invert two rungs.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    XHigh,
    Max,
}

impl Effort {
    /// Ordered cheapest first, for the control plane's capability form:
    /// `reasoning_effort_levels` is a subset of this and nothing else.
    pub const ALL: [Effort; 7] = [
        Effort::None,
        Effort::Minimal,
        Effort::Low,
        Effort::Medium,
        Effort::High,
        Effort::XHigh,
        Effort::Max,
    ];

    /// The serde spelling. `from_label` is the inverse and the two are checked
    /// against each other in `validate`'s vocabulary test.
    pub fn as_str(self) -> &'static str {
        match self {
            Effort::None => "none",
            Effort::Minimal => "minimal",
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::XHigh => "xhigh",
            Effort::Max => "max",
        }
    }

    pub fn from_label(label: &str) -> Option<Self> {
        Some(match label {
            "none" => Effort::None,
            "minimal" => Effort::Minimal,
            "low" => Effort::Low,
            "medium" => Effort::Medium,
            "high" => Effort::High,
            "xhigh" => Effort::XHigh,
            "max" => Effort::Max,
            _ => return None,
        })
    }

    /// Bucketed on the thresholds LiteLLM publishes, so a gateway chained in
    /// front of or behind one lands on the same label for the same budget.
    pub fn from_thinking_budget(budget: u64) -> Self {
        match budget {
            b if b >= 16384 => Effort::Max,
            b if b >= 8192 => Effort::XHigh,
            b if b >= 4096 => Effort::High,
            b if b >= 2048 => Effort::Medium,
            b if b >= 1024 => Effort::Low,
            _ => Effort::Minimal,
        }
    }

    /// The budget that means this rung — the floor of its band above, so the
    /// round trip through [`Effort::from_thinking_budget`] returns the same rung.
    ///
    /// `None` has no budget: Anthropic says "do not think" with
    /// `thinking: {type: "disabled"}` rather than with a number, which is the
    /// same asymmetry [`Effort::anthropic_label`] already carries.
    pub fn to_thinking_budget(self) -> Option<u64> {
        Some(match self {
            Effort::None => return None,
            Effort::Minimal => 512,
            Effort::Low => 1024,
            Effort::Medium => 2048,
            Effort::High => 4096,
            Effort::XHigh => 8192,
            Effort::Max => 16384,
        })
    }

    /// OpenAI's vocabulary. It has no `max`, so that clamps to the level below.
    pub(crate) fn openai_label(self) -> &'static str {
        match self {
            Effort::None => "none",
            Effort::Minimal => "minimal",
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::XHigh | Effort::Max => "xhigh",
        }
    }

    /// Anthropic's vocabulary. It has no `minimal`, and not thinking at all is
    /// said with `thinking: {type: "disabled"}` rather than an effort label --
    /// which is why this returns `None` for `Effort::None`.
    pub fn anthropic_label(self) -> Option<&'static str> {
        Some(match self {
            Effort::None => return None,
            Effort::Minimal | Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::XHigh => "xhigh",
            Effort::Max => "max",
        })
    }
}

/// Convert a Responses request into a chat-completions one.
///
/// Direct, not composed. Routing a Responses body through the Anthropic shape
/// to get here would lose whatever Anthropic has no word for even when both
/// ends can carry it, and would make a change to either neighbouring adapter
/// able to alter this pair without touching it.
///
/// The two are closer to each other than either is to Anthropic: both put the
/// system prompt in the message list, both carry tool arguments as a JSON
/// string, both name a tool call by id. What differs is the shape around them.
/// Responses emits a flat item stream where chat-completions wants messages
/// with roles, and a tool result is its own item here and its own message
/// there.
pub fn responses_to_chat_completions(
    body: &[u8],
    upstream_model: &str,
) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let mut client_tools = ClientTools::default();
    let mut messages: Vec<Value> = Vec::new();

    if let Some(text) = request
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        messages.push(json!({"role": "system", "content": text}));
    }

    let items = match request.get("input") {
        Some(Value::String(text)) => vec![json!({"role": "user", "content": text})],
        Some(Value::Array(list)) => list.clone(),
        _ => Vec::new(),
    };

    // Consecutive tool calls belong to one assistant message, the way a model
    // emitted them; splitting them teaches it not to call tools in parallel.
    let mut pending_calls: Vec<Value> = Vec::new();
    let flush_calls = |messages: &mut Vec<Value>, calls: &mut Vec<Value>| {
        if !calls.is_empty() {
            messages.push(json!({
                "role": "assistant",
                "content": "",
                "tool_calls": Value::Array(std::mem::take(calls)),
            }));
        }
    };
    // Images and files from tool outputs, which a `role: "tool"` message
    // cannot carry. They follow the whole run of results in a user message,
    // the way they leave a Messages request: nothing may come between
    // parallel calls' results.
    let mut pending_attachments: Vec<Value> = Vec::new();
    let flush_attachments = |messages: &mut Vec<Value>, attachments: &mut Vec<Value>| {
        if !attachments.is_empty() {
            messages.push(
                json!({"role": "user", "content": Value::Array(std::mem::take(attachments))}),
            );
        }
    };

    for item in &items {
        let kind = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("message");
        if !matches!(
            kind,
            "function_call_output" | "custom_tool_call_output" | "tool_search_output"
        ) {
            flush_attachments(&mut messages, &mut pending_attachments);
        }
        match kind {
            // Collected below, after the messages, so the tool list is built
            // in one place.
            "additional_tools" => {}
            // Reasoning we did not write, and cannot re-issue: OpenAI's items
            // are ciphertext bound to the issuing organisation.
            "reasoning" => note_once("reasoning.encrypted_content", &mut dropped),
            "tool_search_call" => {
                let arguments = match item.get("arguments") {
                    Some(Value::String(text)) => text.clone(),
                    Some(other) => other.to_string(),
                    None => "{}".to_string(),
                };
                pending_calls.push(json!({
                    "id": item.get("call_id").or_else(|| item.get("id"))
                        .and_then(Value::as_str).unwrap_or(""),
                    "type": "function",
                    "function": {"name": TOOL_SEARCH, "arguments": arguments},
                }));
            }
            "tool_search_output" => {
                flush_calls(&mut messages, &mut pending_calls);
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": item.get("call_id").or_else(|| item.get("id"))
                        .and_then(Value::as_str).unwrap_or(""),
                    "content": found_tools_summary(item.get("tools")),
                }));
            }
            "function_call" | "custom_tool_call" => {
                let arguments = if kind == "function_call" {
                    item.get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("{}")
                        .to_string()
                } else {
                    // A freeform call has no arguments object. Wrap it in the
                    // one-field schema the tool conversion declared for it.
                    let raw = item.get("input").and_then(Value::as_str).unwrap_or("");
                    json!({ CUSTOM_TOOL_FIELD: raw }).to_string()
                };
                pending_calls.push(json!({
                    "id": item.get("call_id").or_else(|| item.get("id"))
                        .and_then(Value::as_str).unwrap_or(""),
                    "type": "function",
                    "function": {
                        "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                        "arguments": arguments,
                    }
                }));
            }
            "function_call_output" | "custom_tool_call_output" => {
                flush_calls(&mut messages, &mut pending_calls);
                let (text, attachments) = chat_tool_output(item, kind, &mut dropped);
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": item.get("call_id").or_else(|| item.get("id"))
                        .and_then(Value::as_str).unwrap_or(""),
                    "content": text,
                }));
                pending_attachments.extend(attachments);
            }
            _ => {
                flush_calls(&mut messages, &mut pending_calls);
                let role = match item.get("role").and_then(Value::as_str).unwrap_or("user") {
                    // Responses calls it developer; chat-completions calls the
                    // same thing system.
                    "developer" => "system",
                    other => other,
                };
                let mut text_parts: Vec<String> = Vec::new();
                let mut attachments: Vec<Value> = Vec::new();
                match item.get("content") {
                    Some(Value::String(text)) => text_parts.push(text.clone()),
                    Some(Value::Array(parts)) => {
                        for part in parts {
                            match part_type(part) {
                                "input_text" | "output_text" | "text" => {
                                    text_parts.push(
                                        part.get("text")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_string(),
                                    );
                                }
                                other => match chat_attachment(part) {
                                    Some(attachment) => attachments.push(attachment),
                                    None => note_once(other, &mut dropped),
                                },
                            }
                        }
                    }
                    _ => {}
                }
                if text_parts.is_empty() && attachments.is_empty() {
                    continue;
                }
                let content = if attachments.is_empty() {
                    json!(text_parts.join("\n"))
                } else {
                    let mut parts: Vec<Value> = text_parts
                        .iter()
                        .map(|text| json!({"type": "text", "text": text}))
                        .collect();
                    parts.extend(attachments);
                    Value::Array(parts)
                };
                messages.push(json!({"role": role, "content": content}));
            }
        }
    }
    flush_calls(&mut messages, &mut pending_calls);
    flush_attachments(&mut messages, &mut pending_attachments);
    // Codex keeps no Gemini signature (its reasoning items are OpenAI's), so a
    // Gemini turn reached from Codex always takes the documented stand-in.
    if is_gemini(upstream_model) {
        sign_gemini_turn(&mut messages);
    }

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream_model));
    out.insert("messages".into(), Value::Array(messages));

    // Declared up front, grouped into an `additional_tools` item, or loaded
    // mid-conversation by a `tool_search` whose output carries their
    // definitions: a model can only call what the request declares, and
    // Codex defers its subagent tools behind the search.
    let mut tools: Vec<Value> = Vec::new();
    collect_chat_tools(
        request.get("tools"),
        &mut tools,
        &mut dropped,
        &mut client_tools,
    );
    for item in &items {
        if matches!(
            item.get("type").and_then(Value::as_str),
            Some("additional_tools" | "tool_search_output")
        ) {
            collect_chat_tools(
                item.get("tools"),
                &mut tools,
                &mut dropped,
                &mut client_tools,
            );
        }
    }
    if !tools.is_empty() {
        out.insert("tools".into(), Value::Array(tools));
    }

    if let Some(effort) = effort_from_openai(request) {
        out.insert("reasoning_effort".into(), json!(effort.openai_label()));
    }
    if let Some(choice) = request.get("tool_choice") {
        match tool_choice_to_anthropic(choice)
            .as_ref()
            .and_then(|anthropic| tool_choice_to_openai(anthropic, true))
        {
            Some(converted) => {
                out.insert("tool_choice".into(), converted);
            }
            None => note_once("tool_choice", &mut dropped),
        }
    }
    if let Some(format) = format_from_openai(request, chat_response_format, &mut dropped) {
        out.insert("response_format".into(), format);
    }
    if let Some(max) = request.get("max_output_tokens").and_then(Value::as_u64) {
        out.insert("max_tokens".into(), json!(max));
    }
    for field in ["temperature", "top_p"] {
        if let Some(value) = request.get(field) {
            out.insert(field.into(), value.clone());
        }
    }

    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    out.insert("stream".into(), json!(stream));
    if stream {
        out.insert("stream_options".into(), json!({"include_usage": true}));
    }

    for field in [
        "store",
        "previous_response_id",
        "include",
        "client_metadata",
    ] {
        if request.contains_key(field) {
            note_once(field, &mut dropped);
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream,
        dropped,
        client_tools,
    })
}

/// A Responses image or file as a chat-completions part.
fn chat_attachment(part: &Value) -> Option<Value> {
    match part_type(part) {
        "input_image" => {
            let url = part.get("image_url").and_then(Value::as_str)?;
            Some(json!({"type": "image_url", "image_url": {"url": url}}))
        }
        // A PDF, by its bytes only: chat completions' file part takes no
        // other type and has no URL form, and an id in OpenAI's file store
        // means nothing to the hosts this reaches.
        "input_file" => {
            let data = part
                .get("file_data")
                .and_then(Value::as_str)
                .filter(|data| holds_pdf(data))?;
            let name = part
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or(UNNAMED_FILE);
            Some(json!({"type": "file", "file": {"filename": name, "file_data": data}}))
        }
        _ => None,
    }
}

/// A tool output as chat completions carries it: its text, for the
/// `role: "tool"` message, which takes nothing else, and its images and files
/// apart, for a user message to carry. A part that is none of these is named
/// under `kind`.
fn chat_tool_output(item: &Value, kind: &str, dropped: &mut Vec<String>) -> (String, Vec<Value>) {
    let parts = match item.get("output") {
        Some(Value::String(text)) => return (text.clone(), Vec::new()),
        Some(Value::Array(parts)) => parts,
        Some(other) => return (other.to_string(), Vec::new()),
        None => return (String::new(), Vec::new()),
    };
    let mut text: Vec<&str> = Vec::new();
    let mut attachments: Vec<Value> = Vec::new();
    for part in parts {
        match part_type(part) {
            "input_text" | "output_text" | "text" => {
                text.push(part.get("text").and_then(Value::as_str).unwrap_or(""))
            }
            other => match chat_attachment(part) {
                Some(attachment) => attachments.push(attachment),
                None => note_once(&format!("{kind}.{other}"), dropped),
            },
        }
    }
    (text.join("\n"), attachments)
}

/// What a `tool_search` found, as the text of its tool result.
///
/// The definitions themselves join the request's tool list, which is the only
/// place a model reads a callable tool from; the result tells the model which
/// of them its search just made available.
fn found_tools_summary(tools: Option<&Value>) -> String {
    let names = found_tool_names(tools);
    if names.is_empty() {
        "No tools matched.".to_string()
    } else {
        format!("Tools now available: {}", names.join(", "))
    }
}

/// The tools a `tool_search_output` loaded, by their flat names.
fn found_tool_names(tools: Option<&Value>) -> Vec<&str> {
    let mut names = Vec::new();
    for group in tools.and_then(Value::as_array).into_iter().flatten() {
        match group.get("tools").and_then(Value::as_array) {
            Some(nested) => names.extend(
                nested
                    .iter()
                    .filter_map(|t| t.get("name").and_then(Value::as_str)),
            ),
            None => names.extend(group.get("name").and_then(Value::as_str)),
        }
    }
    names
}

/// The single field a freeform tool's text is carried in once it has been
/// projected onto a chat-completions function schema. Named once so the wrap
/// and the unwrap ([`freeform_text`]) cannot drift apart.
pub(crate) const CUSTOM_TOOL_FIELD: &str = "input";

/// The same, in the Anthropic tool schema.
const CUSTOM_TOOL_FIELD_ANTHROPIC: &str = "code";

/// A freeform tool's text, out of the one-field object its schema declared:
/// either wire's field, since the encoder that reads the answer serves both.
///
/// A model that ignored the schema still gets its output through, as the raw
/// JSON, rather than an empty call.
fn freeform_text(arguments: String) -> String {
    serde_json::from_str::<Value>(&arguments)
        .ok()
        .and_then(|v| {
            [CUSTOM_TOOL_FIELD, CUSTOM_TOOL_FIELD_ANTHROPIC]
                .iter()
                .find_map(|field| v.get(field)?.as_str().map(str::to_string))
        })
        .unwrap_or(arguments)
}

pub(crate) fn note_once(field: &str, dropped: &mut Vec<String>) {
    if !dropped.iter().any(|seen| seen == field) {
        dropped.push(field.to_string());
    }
}

/// Responses tool declarations as chat-completions functions.
///
/// A freeform tool has no parameter schema, so it becomes a function with one
/// string field and is flagged; the caller strips the flag and keeps the name.
fn collect_chat_tools(
    tools: Option<&Value>,
    out: &mut Vec<Value>,
    dropped: &mut Vec<String>,
    client: &mut ClientTools,
) {
    let Some(groups) = tools.and_then(Value::as_array) else {
        return;
    };
    for group in groups {
        let namespace = namespace_of(group);
        let candidates = match group.get("tools").and_then(Value::as_array) {
            Some(nested) => nested.clone(),
            None => vec![group.clone()],
        };
        for tool in candidates {
            // Chat completions has no provider-run search to carry one as.
            if crate::capability::is_hosted_search(&tool) {
                note_once("tools.web_search", dropped);
                continue;
            }
            let Some(name) = tool_name(&tool, client) else {
                continue;
            };
            let name = name.as_str();
            // One definition per name: a tool declared up front and loaded
            // again by a search is the same tool.
            if out
                .iter()
                .any(|seen| seen.pointer("/function/name").and_then(Value::as_str) == Some(name))
            {
                continue;
            }
            if let Some(namespace) = &namespace {
                client
                    .namespaces
                    .insert(name.to_string(), namespace.clone());
            }
            let description = tool
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            let freeform = tool.get("type").and_then(Value::as_str) == Some("custom");
            if freeform {
                client.freeform.push(name.to_string());
                if tool.get("format").is_some() {
                    dropped.push(format!("tools.{name}.format"));
                }
            }
            let parameters = if freeform {
                json!({
                    "type": "object",
                    "properties": {CUSTOM_TOOL_FIELD: {"type": "string", "description":
                        "The tool input, exactly as this tool's description specifies."}},
                    "required": [CUSTOM_TOOL_FIELD],
                })
            } else {
                tool.get("parameters")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}))
            };
            out.push(json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": description,
                    "parameters": parameters,
                }
            }));
        }
    }
}

/// The namespace a tool group declares, when it is one.
fn namespace_of(group: &Value) -> Option<String> {
    (group.get("type").and_then(Value::as_str) == Some("namespace"))
        .then(|| {
            group
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .flatten()
}

/// A tool's flat name: its own, or [`TOOL_SEARCH`] for the client-executed
/// search Codex declares with no name. `None` is a tool nothing can call --
/// hosted tools such as `web_search` -- which is dropped.
fn tool_name(tool: &Value, client: &mut ClientTools) -> Option<String> {
    if tool.get("type").and_then(Value::as_str) == Some("tool_search") {
        client.tool_search = true;
        return Some(TOOL_SEARCH.to_string());
    }
    tool.get("name").and_then(Value::as_str).map(str::to_string)
}

/// Anthropic caches only what a request marks, at no more than four points.
const ANTHROPIC_CACHE_BREAKPOINTS: usize = 4;

/// Mark a converted Anthropic request for prompt caching.
///
/// This exists because the omission is invisible. A Responses client has no
/// `cache_control` to carry -- OpenAI caches automatically and offers no
/// breakpoints -- so a faithfully converted body arrives at Anthropic marked
/// nowhere, and Anthropic caches nothing it was not asked to. Nothing errors.
/// Every turn simply pays full input price, and the capture records that
/// larger number as though it were the only one available. On this repo's own
/// traffic the native path reads roughly thirty cached tokens for every one it
/// writes, so the loss is most of the input bill rather than a rounding error.
///
/// Two breakpoints, on the two prefixes a coding agent actually reuses: the end
/// of the system prompt, which is stable for a session, and the end of the
/// conversation so far, which is the prefix the *next* turn will replay.
/// Client-set breakpoints are counted first and never rewritten -- only spare
/// capacity is used, because exceeding four is a 400 rather than a degradation.
pub(crate) fn mark_anthropic_cache_points(out: &mut Map<String, Value>) {
    let mut spare = ANTHROPIC_CACHE_BREAKPOINTS.saturating_sub(anthropic_breakpoints(out));
    if spare == 0 {
        return;
    }

    if let Some(Value::Array(blocks)) = out.get_mut("system") {
        if let Some(last) = blocks.last_mut().and_then(Value::as_object_mut) {
            if !last.contains_key("cache_control") {
                last.insert("cache_control".into(), json!({"type": "ephemeral"}));
                spare -= 1;
            }
        }
    }
    if spare == 0 {
        return;
    }
    if let Some(Value::Array(messages)) = out.get_mut("messages") {
        if let Some(Value::Array(blocks)) = messages
            .last_mut()
            .and_then(|message| message.get_mut("content"))
        {
            if let Some(last) = blocks.last_mut().and_then(Value::as_object_mut) {
                if !last.contains_key("cache_control") {
                    last.insert("cache_control".into(), json!({"type": "ephemeral"}));
                }
            }
        }
    }
}

/// Breakpoints already present, wherever Anthropic accepts one.
fn anthropic_breakpoints(out: &Map<String, Value>) -> usize {
    let marked = |blocks: &Value| {
        blocks.as_array().map_or(0, |blocks| {
            blocks
                .iter()
                .filter(|block| block.get("cache_control").is_some())
                .count()
        })
    };
    let mut total = out.get("system").map_or(0, marked);
    for message in out
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        total += message.get("content").map_or(0, marked);
    }
    total
}

/// Anthropic's tool choice in OpenAI's vocabulary.
///
/// The two agree on the idea and disagree on every spelling: `any` means
/// `required`, a named tool is nested under `function` on chat-completions but
/// flat on Responses, and "at most one call" is stated as
/// `disable_parallel_tool_use` on one side and `parallel_tool_calls: false` on
/// the other. Dropping it is not the safe default it looks like -- a *forced*
/// call silently becomes an optional one.
fn tool_choice_to_openai(choice: &Value, nest_function: bool) -> Option<Value> {
    match choice.get("type").and_then(Value::as_str)? {
        "auto" => Some(json!("auto")),
        "any" => Some(json!("required")),
        "none" => Some(json!("none")),
        "tool" => {
            let name = choice.get("name").and_then(Value::as_str)?;
            Some(if nest_function {
                json!({"type": "function", "function": {"name": name}})
            } else {
                json!({"type": "function", "name": name})
            })
        }
        _ => None,
    }
}

/// The same journey back. OpenAI states the bare cases as strings.
fn tool_choice_to_anthropic(choice: &Value) -> Option<Value> {
    if let Some(label) = choice.as_str() {
        return match label {
            "auto" => Some(json!({"type": "auto"})),
            "required" => Some(json!({"type": "any"})),
            "none" => Some(json!({"type": "none"})),
            _ => None,
        };
    }
    // Named, in either spelling: flat on Responses, nested on chat-completions.
    let name = choice
        .get("name")
        .or_else(|| choice.pointer("/function/name"))
        .and_then(Value::as_str)?;
    Some(json!({"type": "tool", "name": name}))
}

/// Read the reasoning intent out of an Anthropic request.
fn effort_from_anthropic(request: &Map<String, Value>) -> Option<Effort> {
    let kind = request
        .get("thinking")
        .and_then(|thinking| thinking.get("type"))
        .and_then(Value::as_str);
    if kind == Some("disabled") {
        return Some(Effort::None);
    }
    if let Some(effort) = request
        .get("output_config")
        .and_then(|config| config.get("effort"))
        .and_then(Value::as_str)
        .and_then(Effort::from_label)
    {
        return Some(effort);
    }
    // Older clients state depth as a token budget. Current Anthropic models
    // reject it outright, but a client built against an older one still sends
    // it, and it is the same intent in a different unit.
    if kind == Some("enabled") {
        if let Some(budget) = request
            .get("thinking")
            .and_then(|thinking| thinking.get("budget_tokens"))
            .and_then(Value::as_u64)
        {
            return Some(Effort::from_thinking_budget(budget));
        }
    }
    None
}

/// Read it out of an OpenAI-shaped request, in either spelling.
fn effort_from_openai(request: &Map<String, Value>) -> Option<Effort> {
    request
        .get("reasoning")
        .and_then(|reasoning| reasoning.get("effort"))
        .or_else(|| request.get("reasoning_effort"))
        .and_then(Value::as_str)
        .and_then(Effort::from_label)
}

/// The name a schema is sent under where OpenAI requires one and Anthropic has
/// none. LiteLLM's, so a gateway chained with one names it the same.
const STRUCTURED_OUTPUT_NAME: &str = "structured_output";

/// Anthropic's `output_config.format` as a Responses `text.format`, or named
/// as dropped when it is one this has no reading of.
///
/// Strict, because Anthropic's is: the answer is decoded against the schema,
/// not asked to follow it. A schema OpenAI's strict mode refuses -- one with an
/// optional property -- comes back as the host's 400, not as prose.
fn format_from_anthropic(request: &Map<String, Value>, dropped: &mut Vec<String>) -> Option<Value> {
    let format = request.get("output_config")?.get("format")?;
    let converted = format
        .get("schema")
        .filter(|_| format.get("type").and_then(Value::as_str) == Some("json_schema"))
        .map(|schema| {
            json!({
                "type": "json_schema",
                "name": STRUCTURED_OUTPUT_NAME,
                "schema": portable_patterns(schema.clone()),
                "strict": true,
            })
        });
    if converted.is_none() {
        note_once("output_config.format", dropped);
    }
    converted
}

/// A Responses request's `text`: the answer's format, converted for the target
/// by `convert`, with every other key (`verbosity`) named as dropped, since
/// neither target has a word for one. A plain-text format is every wire's
/// default, so it is neither carried nor dropped.
fn format_from_openai(
    request: &Map<String, Value>,
    convert: fn(&Value) -> Option<Value>,
    dropped: &mut Vec<String>,
) -> Option<Value> {
    let mut converted = None;
    for (key, value) in request.get("text")?.as_object()? {
        if key != "format" {
            note_once(&format!("text.{key}"), dropped);
        } else if value.get("type").and_then(Value::as_str) != Some("text") {
            converted = convert(value);
            if converted.is_none() {
                note_once("text.format", dropped);
            }
        }
    }
    converted
}

/// A Responses `text.format` as chat completions' `response_format`: the same
/// fields, a JSON schema's nested one level down.
fn chat_response_format(format: &Value) -> Option<Value> {
    match format.get("type").and_then(Value::as_str)? {
        "json_object" => Some(json!({"type": "json_object"})),
        "json_schema" => {
            let mut schema = format.as_object()?.clone();
            schema.remove("type");
            Some(json!({"type": "json_schema", "json_schema": schema}))
        }
        _ => None,
    }
}

/// A Responses `text.format` as Anthropic's `output_config.format`, which is a
/// JSON schema and nothing else: no JSON mode, and no name.
fn anthropic_output_format(format: &Value) -> Option<Value> {
    if format.get("type").and_then(Value::as_str) != Some("json_schema") {
        return None;
    }
    Some(json!({"type": "json_schema", "schema": format.get("schema")?}))
}

/// Convert a Responses request into an Anthropic Messages request.
pub fn responses_to_anthropic(
    body: &[u8],
    upstream_model: &str,
) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let mut system: Vec<Value> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();
    let mut tools: Vec<Value> = Vec::new();
    let mut client_tools = ClientTools::default();

    // `instructions` is the shape's dedicated system field. Codex sends none
    // and uses developer-role items instead, so both feed the same place.
    if let Some(text) = request.get("instructions").and_then(Value::as_str) {
        system.push(json!({"type": "text", "text": text}));
    }

    let items = match request.get("input") {
        // A bare string is a single user turn.
        Some(Value::String(text)) => vec![json!({"role": "user", "content": text})],
        Some(Value::Array(list)) => list.clone(),
        _ => Vec::new(),
    };

    // Tools arrive in two places and both are real. Codex declares them at the
    // top level; an older shape groups them into an `additional_tools` input
    // item. Reading only the second is how every Codex turn reached the
    // upstream with no tools, while the check script -- whose fixture used that
    // shape -- stayed green.
    collect_tools(
        request.get("tools"),
        &mut tools,
        &mut dropped,
        &mut client_tools,
    );

    let mut pending: Vec<Value> = Vec::new();
    let mut pending_role = "user";

    for item in &items {
        let kind = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("message");
        let role = item.get("role").and_then(Value::as_str).unwrap_or("user");

        match kind {
            "additional_tools" => {
                collect_tools(
                    item.get("tools"),
                    &mut tools,
                    &mut dropped,
                    &mut client_tools,
                );
            }
            // Codex's deferred tools: the model searches, Codex answers with
            // the definitions it found. Anthropic has the same search for a
            // client to run: the call is an ordinary tool call, the answer a
            // result of `tool_reference` blocks, and each tool it names is
            // declared deferred, which Anthropic expands where it is named.
            "tool_search_call" => {
                flush(&mut messages, &mut pending, &mut pending_role, "assistant");
                let input = match item.get("arguments") {
                    Some(Value::String(text)) => {
                        serde_json::from_str(text).unwrap_or_else(|_| json!({}))
                    }
                    Some(other) => other.clone(),
                    None => json!({}),
                };
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                pending.push(
                    json!({"type": "tool_use", "id": id, "name": TOOL_SEARCH, "input": input}),
                );
            }
            "tool_search_output" => {
                flush(&mut messages, &mut pending, &mut pending_role, "user");
                let id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                collect_tools(
                    item.get("tools"),
                    &mut tools,
                    &mut dropped,
                    &mut client_tools,
                );
                // Only what was declared: a reference to anything else is a 400.
                let references: Vec<Value> = found_tool_names(item.get("tools"))
                    .into_iter()
                    .filter(|name| tools.iter().any(|tool| tool["name"] == *name))
                    .map(|name| json!({"type": "tool_reference", "tool_name": name}))
                    .collect();
                let content = if references.is_empty() {
                    json!(found_tools_summary(item.get("tools")))
                } else {
                    Value::Array(references)
                };
                pending.push(json!({"type": "tool_result", "tool_use_id": id, "content": content}));
            }
            // A search Anthropic would need back as the blocks it issued, with
            // their ciphertext, which a Responses item does not carry. Left out
            // without ending the turn it sits in.
            "web_search_call" => note_once("web_search_history", &mut dropped),
            // Reasoning we did not write. See the module docs.
            "reasoning" => {
                if !dropped.iter().any(|d| d == "reasoning.encrypted_content") {
                    dropped.push("reasoning.encrypted_content".to_string());
                }
            }
            "custom_tool_call" | "function_call" => {
                flush(&mut messages, &mut pending, &mut pending_role, "assistant");
                pending.push(tool_use_block(item, kind));
            }
            "custom_tool_call_output" | "function_call_output" => {
                flush(&mut messages, &mut pending, &mut pending_role, "user");
                pending.push(tool_result_block(item, kind, &mut dropped));
            }
            _ if role == "system" || role == "developer" => {
                for block in text_blocks(item.get("content")) {
                    system.push(block);
                }
            }
            _ => {
                let target = if role == "assistant" {
                    "assistant"
                } else {
                    "user"
                };
                flush(&mut messages, &mut pending, &mut pending_role, target);
                for block in content_blocks(item.get("content"), &mut dropped) {
                    pending.push(block);
                }
            }
        }
    }
    flush(&mut messages, &mut pending, &mut pending_role, "");

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream_model));
    out.insert(
        "max_tokens".into(),
        request
            .get("max_output_tokens")
            .and_then(Value::as_u64)
            .map(Value::from)
            .unwrap_or_else(|| json!(DEFAULT_MAX_TOKENS)),
    );
    if !system.is_empty() {
        out.insert("system".into(), Value::Array(system));
    }
    out.insert("messages".into(), Value::Array(messages));
    let searches_web = tools.iter().any(|tool| tool["name"] == WEB_SEARCH);
    if !tools.is_empty() {
        out.insert("tools".into(), Value::Array(tools));
    }

    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    out.insert("stream".into(), json!(stream));

    if let Some(temp) = request.get("temperature") {
        out.insert("temperature".into(), temp.clone());
    }

    // Fields with no Anthropic equivalent. Named so a capability going missing
    // is queryable rather than invisible.
    // Codex states depth in `reasoning.effort`; an Anthropic upstream reads it
    // from `output_config`, or from `thinking` when the answer is "don't".
    let mut output_config = Map::new();
    if let Some(effort) = effort_from_openai(request) {
        match effort.anthropic_label() {
            Some(label) => {
                output_config.insert("effort".into(), json!(label));
            }
            None => {
                out.insert("thinking".into(), json!({"type": "disabled"}));
            }
        }
    }
    // The answer's schema shares the container with effort.
    if let Some(format) = format_from_openai(request, anthropic_output_format, &mut dropped) {
        output_config.insert("format".into(), format);
    }
    if !output_config.is_empty() {
        out.insert("output_config".into(), Value::Object(output_config));
    }

    if let Some(choice) = request.get("tool_choice") {
        // A search is forced by its type on Responses and by its name here --
        // when there is one to name: a cached search was not carried.
        let converted = match choice.get("type").and_then(Value::as_str) {
            Some(kind) if kind.starts_with(WEB_SEARCH) => {
                searches_web.then(|| json!({"type": "tool", "name": WEB_SEARCH}))
            }
            _ => tool_choice_to_anthropic(choice),
        };
        if let Some(converted) = converted {
            out.insert("tool_choice".into(), converted);
        }
    }

    mark_anthropic_cache_points(&mut out);

    for field in [
        "store",
        "previous_response_id",
        "include",
        "prompt_cache_key",
        "parallel_tool_calls",
        "client_metadata",
    ] {
        if request.contains_key(field) {
            dropped.push(field.to_string());
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream,
        dropped,
        client_tools,
    })
}

/// Close the run of blocks accumulated for one role and start the next.
///
/// Anthropic wants one message per role turn with its blocks inside, where the
/// Responses shape emits a flat item stream. Consecutive items of the same role
/// therefore merge rather than becoming separate messages.
fn flush<'a>(
    messages: &mut Vec<Value>,
    pending: &mut Vec<Value>,
    current: &mut &'a str,
    next: &'a str,
) {
    if *current != next && !pending.is_empty() {
        messages.push(json!({"role": *current, "content": std::mem::take(pending)}));
    }
    if !next.is_empty() {
        *current = next;
    }
}

/// A tool call, as an Anthropic `tool_use` block.
///
/// A custom tool's input is freeform text rather than JSON arguments, so it is
/// wrapped in the one-field object the translated tool schema declares.
fn tool_use_block(item: &Value, kind: &str) -> Value {
    let id = item
        .get("call_id")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let name = item.get("name").and_then(Value::as_str).unwrap_or("tool");
    let raw = item
        .get("input")
        .or_else(|| item.get("arguments"))
        .and_then(Value::as_str)
        .unwrap_or("");

    let input = if kind == "function_call" {
        // Function arguments are a JSON string; a body we cannot parse becomes
        // an empty object rather than failing the whole turn.
        serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
    } else {
        json!({ CUSTOM_TOOL_FIELD_ANTHROPIC: raw })
    };

    json!({"type": "tool_use", "id": id, "name": name, "input": input})
}

/// A tool result, as an Anthropic `tool_result` block.
///
/// An output is a string or a list of parts, which become blocks one by one:
/// an image in a list sent on as a string reaches the model as base64 text.
/// A part with no block to become is named under the item's `kind`.
fn tool_result_block(item: &Value, kind: &str, dropped: &mut Vec<String>) -> Value {
    let id = item
        .get("call_id")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let output = match item.get("output") {
        Some(Value::String(text)) => json!(text),
        Some(Value::Array(parts)) => {
            let mut blocks = Vec::new();
            for part in parts {
                match convert_block(part) {
                    // Anthropic refuses an empty text block.
                    Some(block) if block["type"] == "text" && block["text"] == "" => {}
                    Some(block) => blocks.push(block),
                    None => note_once(&format!("{kind}.{}", part_type(part)), dropped),
                }
            }
            if blocks.is_empty() {
                json!("")
            } else {
                Value::Array(blocks)
            }
        }
        Some(other) => json!(other.to_string()),
        None => json!(""),
    };
    json!({"type": "tool_result", "tool_use_id": id, "content": output})
}

/// A part's or block's `type`, for naming one that was left out.
fn part_type(part: &Value) -> &str {
    part.get("type")
        .and_then(Value::as_str)
        .unwrap_or("untyped")
}

/// Content blocks in Anthropic's vocabulary, from a Responses item's content.
/// A part with no block to become is named by its type.
fn content_blocks(content: Option<&Value>, dropped: &mut Vec<String>) -> Vec<Value> {
    match content {
        Some(Value::String(text)) => vec![json!({"type": "text", "text": text})],
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                let block = convert_block(part);
                if block.is_none() {
                    note_once(part_type(part), dropped);
                }
                block
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Text-only blocks, for the system prompt, which takes no other kind.
fn text_blocks(content: Option<&Value>) -> Vec<Value> {
    content_blocks(content, &mut Vec::new())
        .into_iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .collect()
}

fn convert_block(block: &Value) -> Option<Value> {
    match block.get("type").and_then(Value::as_str) {
        Some("input_text") | Some("output_text") | Some("text") => Some(json!({
            "type": "text",
            "text": block.get("text").and_then(Value::as_str).unwrap_or(""),
        })),
        Some("input_image") | Some("image_url") => image_block(block),
        Some("input_file") => document_block(block),
        _ => None,
    }
}

/// A Responses file as an Anthropic `document`, when it is a PDF's bytes: the
/// one kind a document carries as bytes. An id in OpenAI's file store names a
/// file only OpenAI can read. A URL says nothing of its file's type, while a
/// document by URL must be a PDF, and Claude on Bedrock and Vertex takes no
/// document by URL at all.
fn document_block(part: &Value) -> Option<Value> {
    let data_url = part
        .get("file_data")
        .and_then(Value::as_str)
        .filter(|data_url| holds_pdf(data_url))?;
    let (media_type, data) = data_url.strip_prefix("data:")?.split_once(";base64,")?;
    let mut document = json!({
        "type": "document",
        "source": {"type": "base64", "media_type": media_type, "data": data},
    });
    if let Some(name) = part.get("filename").and_then(Value::as_str) {
        document["title"] = json!(name);
    }
    Some(document)
}

const PDF: &str = "application/pdf";

/// Whether a `file_data` data URL holds a PDF. A bare base64 string says
/// nothing of its type, so it is not taken for one.
fn holds_pdf(data_url: &str) -> bool {
    data_url
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .is_some_and(|(media_type, _)| media_type == PDF)
}

/// What a file is called on a wire that wants a name, when the client gave
/// none: Claude Code's `document` carries no `title`. A document sent as bytes
/// is a PDF, the only kind Anthropic takes that way.
const UNNAMED_FILE: &str = "document.pdf";

/// An image, which both shapes carry as a data URL but describe differently.
fn image_block(block: &Value) -> Option<Value> {
    let url = block.get("image_url").and_then(|v| {
        v.as_str()
            .map(str::to_string)
            .or_else(|| v.get("url").and_then(Value::as_str).map(str::to_string))
    })?;
    let rest = url.strip_prefix("data:")?;
    let (media_type, data) = rest.split_once(";base64,")?;
    Some(json!({
        "type": "image",
        "source": {"type": "base64", "media_type": media_type, "data": data},
    }))
}

/// Flatten Codex's grouped tool declarations into Anthropic's flat array.
fn collect_tools(
    tools: Option<&Value>,
    out: &mut Vec<Value>,
    dropped: &mut Vec<String>,
    client: &mut ClientTools,
) {
    let Some(groups) = tools.and_then(Value::as_array) else {
        return;
    };
    for group in groups {
        let namespace = namespace_of(group);
        let candidates = match group.get("tools").and_then(Value::as_array) {
            Some(nested) => nested.clone(),
            // A group naming no nested tools is itself the tool.
            None => vec![group.clone()],
        };
        for tool in candidates {
            if crate::capability::is_hosted_search(&tool) {
                if let Some(search) = anthropic_web_search(&tool, dropped) {
                    if !out.iter().any(|seen| seen["name"] == WEB_SEARCH) {
                        out.push(search);
                    }
                }
                continue;
            }
            let Some(converted) = convert_tool(&tool, dropped, client) else {
                continue;
            };
            let name = converted["name"].as_str().unwrap_or_default().to_string();
            // One definition per name: a tool declared up front and loaded
            // again by a search is the same tool, and Anthropic refuses two.
            if out
                .iter()
                .any(|seen| seen["name"].as_str() == Some(name.as_str()))
            {
                continue;
            }
            if let Some(namespace) = &namespace {
                client.namespaces.insert(name, namespace.clone());
            }
            out.push(converted);
        }
    }
}

fn convert_tool(
    tool: &Value,
    dropped: &mut Vec<String>,
    client: &mut ClientTools,
) -> Option<Value> {
    let name = tool_name(tool, client)?;
    let name = name.as_str();
    let description = tool
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");

    let schema = match tool.get("type").and_then(Value::as_str) {
        // A custom tool takes freeform text under a grammar Anthropic cannot
        // express. The grammar is what is lost; the description, which carries
        // every nested tool's documentation, is not.
        Some("custom") => {
            client.freeform.push(name.to_string());
            if tool.get("format").is_some() {
                dropped.push(format!("tools.{name}.format"));
            }
            json!({
                "type": "object",
                "properties": {CUSTOM_TOOL_FIELD_ANTHROPIC: {"type": "string", "description":
                    "The tool input, exactly as this tool's description specifies."}},
                "required": [CUSTOM_TOOL_FIELD_ANTHROPIC],
            })
        }
        _ => tool
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
    };

    let mut converted = json!({
        "name": name,
        "description": description,
        "input_schema": schema,
    });
    // Anthropic defers a tool the same way, and keeps it out of the prompt's
    // prefix until a `tool_reference` names it.
    if tool.get("defer_loading").and_then(Value::as_bool) == Some(true) {
        converted["defer_loading"] = json!(true);
    }
    Some(converted)
}

/// Whichever response encoder a conversion needs.
///
/// The body that drives these does not care which direction it is running in —
/// it splits SSE events and feeds them one at a time either way.
pub enum Encoder {
    ToResponses(Box<ResponsesEncoder>),
    ToAnthropic(Box<AnthropicEncoder>),
    ChatToAnthropic(Box<ChatEncoder>),
    ChatToResponses(Box<ResponsesEncoder>),
    ToGemini(Box<crate::translate_gemini::GeminiEncoder>),
}

impl Encoder {
    /// Build the encoder for a conversion, chosen by the pair.
    ///
    /// The client's wire decides what to emit and the upstream's decides what
    /// to read, so neither alone is enough once a third wire exists. `None`
    /// means no adapter covers this pair, which is a routing question rather
    /// than a failure to encode.
    ///
    /// `model` is the name the client is told answered; `upstream` is who
    /// actually did, which is what a carried reasoning item is tagged with.
    pub fn for_conversion(
        conversion: Translation,
        model: &str,
        id: String,
        created_at: u64,
        client_tools: &ClientTools,
        upstream: &Upstream,
    ) -> Option<Self> {
        match (conversion.from, conversion.to) {
            // A Responses client reading an Anthropic upstream.
            (Wire::OpenaiResponses, Wire::AnthropicMessages) => {
                Some(Encoder::ToResponses(Box::new(ResponsesEncoder::new(
                    model,
                    format!("resp_{id}"),
                    created_at,
                    client_tools,
                ))))
            }
            // An Anthropic client reading a Responses upstream.
            (Wire::AnthropicMessages, Wire::OpenaiResponses) => {
                Some(Encoder::ToAnthropic(Box::new(
                    AnthropicEncoder::new(model, format!("msg_{id}"), upstream.clone())
                        .with_search_tool(client_tools.search_tool.clone()),
                )))
            }
            // An Anthropic client reading a chat-completions upstream.
            (Wire::AnthropicMessages, Wire::OpenaiChatCompletions) => Some(
                Encoder::ChatToAnthropic(Box::new(ChatEncoder::new(model, format!("msg_{id}")))),
            ),
            // A Responses client reading a chat-completions upstream.
            (Wire::OpenaiResponses, Wire::OpenaiChatCompletions) => {
                Some(Encoder::ChatToResponses(Box::new(ResponsesEncoder::new(
                    model,
                    format!("resp_{id}"),
                    created_at,
                    client_tools,
                ))))
            }
            // A Gemini `v1beta` client reading an Anthropic, Responses, or Chat upstream.
            (
                Wire::GeminiGenerateContent,
                to
                @ (Wire::AnthropicMessages | Wire::OpenaiResponses | Wire::OpenaiChatCompletions),
            ) => Some(Encoder::ToGemini(Box::new(
                crate::translate_gemini::GeminiEncoder::new(
                    to,
                    model,
                    format!("resp_{id}"),
                    upstream.clone(),
                ),
            ))),
            _ => None,
        }
    }

    pub fn push(&mut self, event: &Value) -> Vec<u8> {
        match self {
            Encoder::ToResponses(e) => e.push(event),
            Encoder::ToAnthropic(e) => e.push(event),
            Encoder::ChatToAnthropic(e) => e.push(event),
            Encoder::ChatToResponses(e) => e.push_chat(event),
            Encoder::ToGemini(e) => e.push(event),
        }
    }

    pub fn finish(&mut self) -> Vec<u8> {
        match self {
            Encoder::ToResponses(e) => e.finish(),
            Encoder::ToAnthropic(e) => e.finish(),
            Encoder::ChatToAnthropic(e) => e.finish(),
            Encoder::ChatToResponses(e) => e.finish(),
            Encoder::ToGemini(e) => e.finish(),
        }
    }

    /// Why the translated stream failed, if it did.
    pub fn failure(&self) -> Option<&StreamFailure> {
        match self {
            Encoder::ToResponses(e) | Encoder::ChatToResponses(e) => e.failure(),
            Encoder::ToAnthropic(e) => e.failure(),
            Encoder::ChatToAnthropic(e) => e.failure(),
            Encoder::ToGemini(e) => e.failure(),
        }
    }
}

// ---------------------------------------------------------------------------
// The response direction: chat-completions SSE back into Anthropic SSE.
// ---------------------------------------------------------------------------

/// The marker on a thinking block that carries a Gemini thought signature
/// rather than reasoning. See [`ChatEncoder`]'s tool calls and
/// [`crate::peek::GATEWAY_SIGNATURE_PREFIX`], which it extends.
const GEMINI_SIGNATURE_PREFIX: &str = "tuneloop:gemini:";

/// What Gemini accepts in place of a thought signature it issued, for a tool
/// call whose real one was never seen -- history from another model, or from a
/// client that did not keep it. Documented by Google as the escape hatch, at
/// some cost to the model's reasoning, and the only alternative to a 400.
pub(crate) const GEMINI_UNSIGNED: &str = "skip_thought_signature_validator";

/// Whether the upstream model is a Gemini, by name: AI Studio's `gemini-*`
/// and Vertex's `google/gemini-*` alike. The one place a conversion asks who
/// it is talking to, because the thought-signature contract is Gemini's alone
/// and an `extra_content` sent to another host is an unknown field it may
/// refuse.
pub(crate) fn is_gemini(upstream_model: &str) -> bool {
    upstream_model
        .rsplit('/')
        .next()
        .is_some_and(|name| name.starts_with("gemini-"))
}

/// Give every tool-call step of the current turn the thought signature Gemini
/// requires.
///
/// Gemini 3 refuses a request whose current turn -- the steps after the last
/// user message -- has a tool call without one: "Function call is missing a
/// thought_signature". The real signature is restored where the conversation
/// kept it (see [`ChatEncoder`]); a step that never had one, because another
/// model produced it or a client dropped the block, gets
/// [`GEMINI_UNSIGNED`] on its first call. Earlier turns are not checked.
pub(crate) fn sign_gemini_turn(messages: &mut [Value]) {
    let turn_start = messages
        .iter()
        .rposition(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        .map_or(0, |i| i + 1);
    for message in &mut messages[turn_start..] {
        let Some(calls) = message.get_mut("tool_calls").and_then(Value::as_array_mut) else {
            continue;
        };
        let signed = calls.iter().any(|c| {
            c.pointer("/extra_content/google/thought_signature")
                .is_some()
        });
        if let (false, Some(first)) = (signed, calls.first_mut()) {
            first["extra_content"] = json!({"google": {"thought_signature": GEMINI_UNSIGNED}});
        }
    }
}

/// Whether a chat-completions tool-call id only numbers the calls within one
/// response, by the call's own tool name: `Read_0`, `Read_1`, `Edit_2`.
///
/// Kimi K3 on Together starts again on every response, so a conversation
/// relayed with those ids holds several calls with the same id, and the client
/// pairs results to the wrong call. Such an id is still what matches a call's
/// deltas to each other, but the client is shown one minted from this
/// response's own id. Anything else is kept as sent -- Kimi's
/// `functions.Read:0`, which its model is trained to read back, and `call_<n>`,
/// whose only known per-response numberer was Grok on Bedrock Mantle.
fn numbered_per_response(id: &str, name: &str) -> bool {
    id.strip_prefix(name)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|index| !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit()))
}

/// A Responses `function_call` item, carrying the namespace its tool was
/// declared under when there was one.
fn function_call_item(
    item_id: &str,
    status: &str,
    call_id: &str,
    name: &str,
    arguments: &str,
    namespace: Option<&str>,
) -> Value {
    let mut item = json!({"id": item_id, "type": "function_call", "status": status,
                          "call_id": call_id, "name": name, "arguments": arguments});
    if let Some(namespace) = namespace {
        item["namespace"] = json!(namespace);
    }
    item
}

/// Which of an encoder's tool slots a chat tool-call delta belongs to.
///
/// By `index` when the host sends one, which is the spec and nearly everyone.
/// Gemini sends none: each call arrives whole in a chunk of its own, so a delta
/// with an id this stream has not seen is a new call rather than more of the
/// last one -- reading the missing index as 0 merged parallel calls into one
/// block whose arguments were two JSON objects end to end. A delta with neither
/// continues whatever came last.
fn chat_tool_slot(
    call: &Value,
    tools: &std::collections::BTreeMap<u64, ToolIdentity>,
    last: &mut Option<u64>,
) -> u64 {
    let slot = if let Some(index) = call.get("index").and_then(Value::as_u64) {
        index
    } else if let Some(id) = call
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        match tools.iter().find(|(_, tool)| tool.id == id) {
            Some((slot, _)) => *slot,
            None => tools.keys().next_back().map_or(0, |max| max + 1),
        }
    } else {
        last.unwrap_or(0)
    };
    *last = Some(slot);
    slot
}

/// Rebuilds an Anthropic event stream from a chat-completions one.
///
/// Four things make this harder than the Responses conversion, and all four
/// were learned from providers rather than from a specification:
///
/// * **Reasoning arrives under two different keys.** DeepSeek, Qwen and GLM
///   send `delta.reasoning_content`; OpenRouter sends `delta.reasoning`. Read
///   neither and the model's private reasoning is rendered to the user as
///   though it were the answer.
/// * **A whitespace-only delta is not text yet.** DeepSeek emits a bare
///   `"\n\n"` between its reasoning and its tool calls, and opening a text
///   block for it renders an empty block. Whitespace is held until real text
///   follows it, and dropped if none does.
/// * **Tool calls are identified by index, never by id.** Providers omit the
///   id on later deltas and some reuse one id across parallel calls, so the
///   first id seen for an index is the one the client is told and a later one
///   cannot invalidate a block already emitted.
/// * **Usage arrives after the end.** With `stream_options.include_usage` the
///   final chunk carries `usage` and no choices, *after* the chunk carrying
///   `finish_reason`. Terminal frames therefore wait for the end of the
///   stream rather than firing on the finish reason.
///
/// And one thing about how it ends: **only a `finish_reason` finishes a turn.**
/// A stream that errors, or stops before any chunk carried a finish reason,
/// did not answer — it is told to the client as an Anthropic `error` event, not
/// dressed up as `end_turn`. An agent reads `end_turn` as "the task is done",
/// so a Fireworks stream cut off mid-task used to end the whole session with
/// nothing written; as an error, the client retries the step (opencode does,
/// up to five times) and the capture records why. See [`StreamFailure`].
pub struct ChatEncoder {
    model: String,
    message_id: String,
    index: u32,
    open: Option<ChatBlock>,
    usage: Usage,
    stop_reason: Option<String>,
    /// Set when the upstream reported an error inside the stream, or — at
    /// `finish` — when it ended without a finish reason.
    failure: Option<StreamFailure>,
    started: bool,
    finished: bool,
    saw_tool_call: bool,
    /// Whitespace-only content, held back until real text follows.
    pending_ws: String,
    /// Tool-call index to the identity we gave the client for it.
    tools: std::collections::BTreeMap<u64, ToolIdentity>,
    /// The slot the last tool-call delta landed in. See [`chat_tool_slot`].
    last_tool_slot: Option<u64>,
}

/// Why a translated stream did not end the way an answer ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamFailure {
    /// The Anthropic error type the client is told (`api_error`,
    /// `overloaded_error`, `rate_limit_error`, ...): clients decide whether to
    /// retry on it.
    pub kind: &'static str,
    /// The upstream's own message when it sent one, verbatim.
    pub message: String,
    /// What the capture records as the request's `error_kind`.
    pub error_kind: &'static str,
    /// The status this failure would have had if it had come before the
    /// stream started, which is what health judges it by.
    ///
    /// Not the same question as `kind`. A `server_error` is told to the client
    /// as `overloaded_error` so that it retries, but it is still the 500 it
    /// was, and a 500 does not mark a model down whether it arrives in the
    /// headers or inside the stream. See `health::worth_avoiding`.
    pub status: u16,
}

impl StreamFailure {
    /// The error the upstream reported inside the stream, if this chunk is one.
    ///
    /// OpenAI-compatible providers put a failure after the headers (so after
    /// the 200) into the stream itself: `{"error": {"message", "type", "code"}}`,
    /// sometimes a bare string, never with `choices` — which is why a reader
    /// that only looks at `choices` drops it without a trace.
    fn from_chunk(chunk: &Value) -> Option<Self> {
        chunk
            .get("error")
            .filter(|e| !e.is_null())
            .map(Self::from_error)
    }

    /// An error object the upstream sent, whichever wire it came on: a chat
    /// chunk's `error`, a Responses `response.failed`'s `response.error`, or a
    /// Responses `error` event, whose fields sit at the top level. Public for
    /// the Bedrock relay, which has no encoder to see the failure for it.
    pub fn from_error(error: &Value) -> Self {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| error.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| error.to_string());
        let label = |key: &str| {
            error
                .get(key)
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| v.to_string())
                })
                .unwrap_or_default()
                .to_ascii_lowercase()
        };
        let status = ["code", "status"]
            .iter()
            .find_map(|key| {
                let v = error.get(*key)?;
                v.as_u64().or_else(|| v.as_str()?.parse().ok())
            })
            .unwrap_or(0);
        let words = format!(
            "{} {} {}",
            label("type"),
            label("code"),
            message.to_ascii_lowercase()
        );
        // The message is checked before the type: Fireworks has sent a rate
        // limit typed as `invalid_request_error`.
        let (kind, equivalent) = if status == 429
            || words.contains("rate_limit")
            || words.contains("rate limit")
            || words.contains("too_many_requests")
        {
            ("rate_limit_error", 429)
        } else if matches!(status, 503 | 529)
            || words.contains("overloaded")
            || words.contains("unavailable")
        {
            ("overloaded_error", 503)
        } else if status == 400 || words.contains("invalid_request") {
            ("invalid_request_error", 400)
        } else {
            // Not `api_error`: a stream that broke after its 200 is transient
            // by construction, and clients treat the two differently —
            // opencode retries `overloaded_error` whatever the message says,
            // but gives up on an `api_error` unless the text happens to match
            // its retry list, which an upstream's own wording rarely does.
            // For health it is still the 500 it was.
            ("overloaded_error", 500)
        };
        Self {
            kind,
            message,
            error_kind: "upstream_stream_error",
            status: equivalent,
        }
    }

    /// A stream the upstream marked failed without an error to say why: a
    /// finish reason of "error", or a `response.failed` with no error object.
    /// `how` is the marker, as the message names it.
    fn unexplained(model: &str, how: &str) -> Self {
        Self {
            kind: "overloaded_error",
            message: format!("{model} ended the response with {how}"),
            error_kind: "upstream_stream_error",
            // Failed, and said no more: the 500 an unexplained failure is.
            status: 500,
        }
    }

    /// A stream that ended before any chunk said why it stopped. `missing` is
    /// what an answer on that wire would have carried: `finish_reason`, or a
    /// terminal Responses event.
    ///
    /// There is no upstream message to pass on — the connection closed — so
    /// the wording is ours. The kind is what makes a client retry; "connection
    /// lost" is on opencode's list too, for a client that reads only the text.
    /// For health it is a 502, the status the gateway gives when it cannot
    /// reach an upstream at all.
    fn truncated(model: &str, missing: &str) -> Self {
        Self {
            kind: "overloaded_error",
            message: format!(
                "upstream connection lost before the response completed \
                 ({model} sent no {missing})"
            ),
            error_kind: "upstream_stream_truncated",
            status: 502,
        }
    }
}

#[derive(PartialEq, Eq)]
enum ChatBlock {
    Thinking,
    Text,
    Tool(u64),
}

/// The first id and name seen for a tool index; later deltas usually carry
/// neither.
struct ToolIdentity {
    id: String,
    name: String,
    /// Argument fragments that arrived before the name did. A block cannot be
    /// opened without a name, so these are held rather than emitted into
    /// nothing, and flushed when the name turns up.
    held: String,
}

impl ChatEncoder {
    pub fn new(model: &str, message_id: String) -> Self {
        Self {
            model: model.to_string(),
            message_id,
            index: 0,
            open: None,
            usage: Usage::default(),
            stop_reason: None,
            failure: None,
            started: false,
            finished: false,
            saw_tool_call: false,
            pending_ws: String::new(),
            tools: std::collections::BTreeMap::new(),
            last_tool_slot: None,
        }
    }

    /// Why the stream failed, once it has; `None` for a stream that answered.
    pub fn failure(&self) -> Option<&StreamFailure> {
        self.failure.as_ref()
    }

    /// Feed one decoded chat-completions chunk; get the Anthropic frames it
    /// produces.
    pub fn push(&mut self, chunk: &Value) -> Vec<u8> {
        let mut out = self.start();

        if let Some(usage) = chunk.get("usage") {
            self.absorb_usage(usage);
        }

        // The first error wins: it is the cause, anything after it an echo.
        if let Some(failure) = StreamFailure::from_chunk(chunk) {
            self.failure.get_or_insert(failure);
            return out;
        }

        let Some(choice) = chunk.pointer("/choices/0") else {
            return out;
        };

        if let Some(delta) = choice.get("delta") {
            if let Some(reasoning) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                out.extend(self.thinking(reasoning));
            }
            if let Some(text) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                out.extend(self.text(text));
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    out.extend(self.tool_call(call));
                }
            }
        }

        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            // Some providers end a failed generation with a finish reason of
            // "error" and no error object. That is a failure too, not a stop.
            if reason == "error" {
                self.failure.get_or_insert(StreamFailure::unexplained(
                    &self.model,
                    "finish_reason \"error\"",
                ));
                return out;
            }
            self.stop_reason = Some(
                match reason {
                    "tool_calls" => "tool_use",
                    "length" => "max_tokens",
                    _ => "end_turn",
                }
                .to_string(),
            );
        }
        out
    }

    pub fn finish(&mut self) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;

        // A stream that produced nothing still owes the client a message.
        let mut out = self.start();

        // No finish reason means no answer: the upstream failed, or stopped
        // mid-stream. Say so. Anthropic itself ends a failed stream with a bare
        // `error` event — no block stops, no `message_stop` — so this does too.
        let reason = match (self.failure.clone(), self.stop_reason.clone()) {
            (None, Some(reason)) => reason,
            (failure, _) => {
                let failure = failure
                    .unwrap_or_else(|| StreamFailure::truncated(&self.model, "finish_reason"));
                out.extend(sse(
                    "error",
                    json!({"type": "error",
                           "error": {"type": failure.kind, "message": failure.message}}),
                ));
                self.failure = Some(failure);
                return out;
            }
        };

        out.extend(self.close_open());
        // Whitespace that never became text is dropped rather than emitted as
        // a block of its own.
        self.pending_ws.clear();

        // A model can report `tool_calls` and produce nothing usable -- no call
        // at all, or only nameless ones. Repeating that claim would tell the
        // client to wait for a tool result that is never coming, so the reason
        // is demoted to what actually happened.
        //
        // The other way round too: Gemini finishes a streamed turn that called
        // tools with `stop`, not `tool_calls`. A client told `end_turn` after a
        // `tool_use` block never runs the tool, so the calls decide.
        let stop = match reason.as_str() {
            "tool_use" if !self.saw_tool_call => "end_turn".to_string(),
            "end_turn" if self.saw_tool_call => "tool_use".to_string(),
            _ => reason,
        };
        out.extend(sse(
            "message_delta",
            json!({"type": "message_delta",
                   "delta": {"stop_reason": stop, "stop_sequence": null},
                   "usage": self.usage.anthropic()}),
        ));
        out.extend(sse("message_stop", json!({"type": "message_stop"})));
        out
    }

    fn start(&mut self) -> Vec<u8> {
        if self.started {
            return Vec::new();
        }
        self.started = true;
        sse(
            "message_start",
            json!({"type": "message_start", "message": {
                "id": self.message_id,
                "type": "message",
                "role": "assistant",
                "model": self.model,
                "content": [],
                "stop_reason": null,
                "stop_sequence": null,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }}),
        )
    }

    fn close_open(&mut self) -> Vec<u8> {
        if self.open.take().is_none() {
            return Vec::new();
        }
        let out = sse(
            "content_block_stop",
            json!({"type": "content_block_stop", "index": self.index}),
        );
        self.index += 1;
        out
    }

    fn thinking(&mut self, text: &str) -> Vec<u8> {
        let mut out = Vec::new();
        if self.open != Some(ChatBlock::Thinking) {
            out.extend(self.close_open());
            self.open = Some(ChatBlock::Thinking);
            out.extend(sse(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
            ));
        }
        out.extend(sse(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "thinking_delta", "thinking": text}}),
        ));
        out
    }

    fn text(&mut self, text: &str) -> Vec<u8> {
        if self.open != Some(ChatBlock::Text) && text.trim().is_empty() {
            self.pending_ws.push_str(text);
            return Vec::new();
        }
        let mut out = Vec::new();
        if self.open != Some(ChatBlock::Text) {
            out.extend(self.close_open());
            self.open = Some(ChatBlock::Text);
            out.extend(sse(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "text", "text": ""}}),
            ));
        }
        let held = std::mem::take(&mut self.pending_ws);
        let body = if held.is_empty() {
            text.to_string()
        } else {
            format!("{held}{text}")
        };
        out.extend(sse(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "text_delta", "text": body}}),
        ));
        out
    }

    fn tool_call(&mut self, call: &Value) -> Vec<u8> {
        let slot = chat_tool_slot(call, &self.tools, &mut self.last_tool_slot);
        // Gemini signs the first call of a step, and wants the signature back
        // on it next turn. Anthropic's shape has one place a client keeps an
        // opaque string and returns it -- a thinking block's signature -- so it
        // travels there, marked as ours so no Anthropic upstream is shown it.
        let mut out = Vec::new();
        if let Some(signature) = call
            .pointer("/extra_content/google/thought_signature")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.extend(self.close_open());
            out.extend(sse(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
            ));
            out.extend(sse(
                "content_block_delta",
                json!({"type": "content_block_delta", "index": self.index,
                       "delta": {"type": "signature_delta",
                                 "signature": format!("{GEMINI_SIGNATURE_PREFIX}{signature}")}}),
            ));
            out.extend(sse(
                "content_block_stop",
                json!({"type": "content_block_stop", "index": self.index}),
            ));
            self.index += 1;
        }
        out.extend(self.tool_call_block(call, slot));
        out
    }

    fn tool_call_block(&mut self, call: &Value, slot: u64) -> Vec<u8> {
        let entry = self.tools.entry(slot).or_insert_with(|| ToolIdentity {
            id: String::new(),
            name: String::new(),
            held: String::new(),
        });
        if entry.id.is_empty() {
            if let Some(id) = call
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                entry.id = id.to_string();
            }
        }
        if entry.name.is_empty() {
            if let Some(name) = call
                .pointer("/function/name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
            {
                entry.name = name.to_string();
            }
        }
        let arguments = call
            .pointer("/function/arguments")
            .and_then(Value::as_str)
            .unwrap_or("");

        // Without a name the call cannot be acted on: a `tool_use` block naming
        // nothing leaves the client waiting for a result for a tool it was
        // never told about, which hangs the turn rather than failing it. Hold
        // the fragments in case the name is simply late; drop them at the end
        // if it never comes.
        if entry.name.is_empty() {
            entry.held.push_str(arguments);
            return Vec::new();
        }

        let name = entry.name.clone();
        let id = if entry.id.is_empty() || numbered_per_response(&entry.id, &name) {
            format!("toolu_{}_{slot}", self.message_id)
        } else {
            entry.id.clone()
        };
        let held = std::mem::take(&mut entry.held);

        let mut out = Vec::new();
        if self.open != Some(ChatBlock::Tool(slot)) {
            out.extend(self.close_open());
            self.open = Some(ChatBlock::Tool(slot));
            self.saw_tool_call = true;
            out.extend(sse(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "tool_use", "id": id, "name": name, "input": {}}}),
            ));
        }
        let partial = format!("{held}{arguments}");
        if !partial.is_empty() {
            out.extend(sse(
                "content_block_delta",
                json!({"type": "content_block_delta", "index": self.index,
                       "delta": {"type": "input_json_delta", "partial_json": partial}}),
            ));
        }
        out
    }

    /// chat-completions reports prompt tokens inclusive of the cached ones;
    /// Anthropic wants the three disjoint, which is what makes a client's own
    /// token display add up.
    fn absorb_usage(&mut self, usage: &Value) {
        let n = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
        let cached = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let prompt = n("prompt_tokens");
        let completion = crate::openai::chat_output_tokens(usage);
        if prompt > 0 || completion > 0 {
            self.usage = Usage {
                input: prompt.saturating_sub(cached),
                cache_read: cached,
                cache_write: 0,
                output: completion,
                reported: true,
            };
        }
    }
}

// ---------------------------------------------------------------------------
// The response direction: Anthropic SSE back into Responses SSE.
// ---------------------------------------------------------------------------

/// Rebuilds a Responses event stream from an Anthropic one, statefully.
///
/// Two things are worth knowing about the conversion:
///
/// * **Tool input cannot stream.** Anthropic sends a tool call's arguments as
///   partial JSON (`input_json_delta`), and the string Codex wants is one field
///   inside it — which cannot be unwrapped until the JSON closes. So the input
///   is buffered and emitted whole at the end of the block. Codex renders a
///   command once it is complete anyway; what is lost is the typewriter effect,
///   not the content.
/// * **Extended thinking is not requested on this path**, because the
///   `reasoning` field is dropped on the way out. Anthropic therefore returns no
///   thinking blocks, and there is nothing to carry back. If that changes, the
///   blocks would need wrapping so Codex can replay them — see the notes on
///   `encrypted_content` in `docs/internal/litellm-notes.md`.
///
/// And, as for [`ChatEncoder`], **an error inside the stream fails the
/// response**: Anthropic's `error` event, or a chat `error` chunk or finish
/// reason, ends it in `response.failed`. Dropped, it ended in
/// `response.completed` with nothing in it, which Codex took as the turn's
/// end: Bedrock overloaded on an Opus call, and a review stopped mid-way.
/// See [`StreamFailure`].
pub struct ResponsesEncoder {
    /// How the request declared its tools. An upstream's tool call says none
    /// of it -- freeform or function, which namespace, a search -- and each is
    /// a different item on the way back, so the request has to tell us.
    client_tools: ClientTools,
    response_id: String,
    model: String,
    created_at: u64,
    sequence: u64,
    output_index: u32,
    open: Option<OpenItem>,
    usage: Value,
    stop_reason: Option<String>,
    started: bool,
    finished: bool,
    /// Only the chat reader uses these: whitespace held back until real text
    /// follows, and tool identity keyed by the chunk's index rather than its
    /// id, because providers omit the id on later deltas.
    pending_text: String,
    chat_tools: std::collections::BTreeMap<u64, ToolIdentity>,
    /// The slot the last chat tool-call delta landed in.
    last_chat_tool_slot: Option<u64>,
    /// Set when the upstream reported an error inside the stream.
    failure: Option<StreamFailure>,
}

enum OpenItem {
    Text {
        item_id: String,
        text: String,
        /// The sources Anthropic cited for this block, as `url_citation`s
        /// spanning it: Anthropic attaches a citation to a whole block.
        annotations: Vec<Value>,
    },
    /// A search the upstream ran, reported to the client as one. Its input
    /// streams as `json`, or arrives whole in the block's own `input`.
    WebSearch {
        item_id: String,
        json: String,
        input: Value,
    },
    Tool {
        item_id: String,
        call_id: String,
        name: String,
        json: String,
        /// Declared freeform, so it goes back as a `custom_tool_call` with its
        /// one-field wrapper unwrapped rather than as JSON arguments.
        freeform: bool,
        /// Declared inside this namespace, which the call carries back.
        namespace: Option<String>,
        /// The client's `tool_search`, returned as a `tool_search_call`.
        search: bool,
    },
    /// A block shape we do not emit — thinking, or anything added later.
    Ignored,
}

impl ResponsesEncoder {
    pub fn new(
        model: &str,
        response_id: String,
        created_at: u64,
        client_tools: &ClientTools,
    ) -> Self {
        Self {
            client_tools: client_tools.clone(),
            pending_text: String::new(),
            chat_tools: std::collections::BTreeMap::new(),
            last_chat_tool_slot: None,
            response_id,
            model: model.to_string(),
            created_at,
            sequence: 0,
            output_index: 0,
            open: None,
            usage: json!({}),
            stop_reason: None,
            started: false,
            finished: false,
            failure: None,
        }
    }

    /// Why the stream failed, once it has; `None` for a stream that answered.
    pub fn failure(&self) -> Option<&StreamFailure> {
        self.failure.as_ref()
    }

    fn next_seq(&mut self) -> u64 {
        self.sequence += 1;
        self.sequence
    }

    /// The `response` object every lifecycle event carries.
    fn envelope(&self, status: &str) -> Value {
        let mut response = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created_at,
            "status": status,
            "model": self.model,
            "output": [],
            "error": null,
            "incomplete_details": null,
        });
        if status == "completed" || status == "incomplete" {
            response["usage"] = self.usage.clone();
        }
        response
    }

    fn frame(&mut self, kind: &str, mut body: Value) -> Vec<u8> {
        let seq = self.next_seq();
        body["type"] = json!(kind);
        body["sequence_number"] = json!(seq);
        format!(
            "event: {kind}\ndata: {}\n\n",
            serde_json::to_string(&body).unwrap_or_else(|_| "{}".into())
        )
        .into_bytes()
    }

    /// Feed one decoded Anthropic SSE event; get the Responses frames it
    /// produces. An event we do not map produces nothing rather than an error —
    /// the raw Anthropic bytes are what capture stores, so nothing is lost.
    pub fn push(&mut self, event: &Value) -> Vec<u8> {
        // The terminal frames have gone out — an answer's or a failure's — and
        // nothing may follow them.
        if self.finished {
            return Vec::new();
        }
        let mut out = Vec::new();
        match event.get("type").and_then(Value::as_str).unwrap_or("") {
            "message_start" => {
                if !self.started {
                    self.started = true;
                    if let Some(usage) = event.pointer("/message/usage") {
                        self.absorb_usage(usage);
                    }
                    let created = self.envelope("in_progress");
                    out.extend(
                        self.frame("response.created", json!({"response": created.clone()})),
                    );
                    out.extend(self.frame("response.in_progress", json!({"response": created})));
                }
            }
            "content_block_start" => out.extend(self.open_block(event)),
            "content_block_delta" => out.extend(self.delta(event)),
            "content_block_stop" => out.extend(self.close_block()),
            "message_delta" => {
                if let Some(usage) = event.get("usage") {
                    self.absorb_usage(usage);
                }
                if let Some(reason) = event.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(reason.to_string());
                }
            }
            "message_stop" => out.extend(self.finish()),
            // Anthropic's word that the stream failed after its 200, the cause
            // in `error`. It ends the stream: no `message_stop` follows.
            "error" => {
                let error = event.get("error").filter(|e| !e.is_null()).unwrap_or(event);
                self.failure
                    .get_or_insert_with(|| StreamFailure::from_error(error));
                out.extend(self.finish());
            }
            _ => {}
        }
        out
    }

    fn open_block(&mut self, event: &Value) -> Vec<u8> {
        let block = event.get("content_block").cloned().unwrap_or_default();
        match block.get("type").and_then(Value::as_str) {
            Some("text") => self.open_text(),
            Some("tool_use") => {
                let call_id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                self.open_tool(&call_id, &name)
            }
            // A search the upstream runs is the client's to see, not to run.
            // Its result block has no item of its own and is ignored below.
            Some("server_tool_use")
                if block.get("name").and_then(Value::as_str) == Some(WEB_SEARCH) =>
            {
                let index = self.output_index;
                let item_id = format!(
                    "ws_{}",
                    block.get("id").and_then(Value::as_str).unwrap_or("")
                );
                self.open = Some(OpenItem::WebSearch {
                    item_id: item_id.clone(),
                    json: String::new(),
                    input: block.get("input").cloned().unwrap_or_default(),
                });
                self.frame(
                    "response.output_item.added",
                    json!({"output_index": index, "item": {
                        "id": item_id, "type": "web_search_call", "status": "in_progress"}}),
                )
            }
            _ => {
                self.open = Some(OpenItem::Ignored);
                Vec::new()
            }
        }
    }

    /// Open an assistant message item. The reader's vocabulary stops here --
    /// everything below is the Responses shape, shared by both readers.
    fn open_text(&mut self) -> Vec<u8> {
        let index = self.output_index;
        let item_id = format!("msg_{}_{index}", self.response_id);
        self.open = Some(OpenItem::Text {
            item_id: item_id.clone(),
            text: String::new(),
            annotations: Vec::new(),
        });
        let mut out = self.frame(
            "response.output_item.added",
            json!({"output_index": index, "item": {
                "id": item_id, "type": "message", "status": "in_progress",
                "role": "assistant", "content": []}}),
        );
        out.extend(self.frame(
            "response.content_part.added",
            json!({"output_index": index, "item_id": item_id, "content_index": 0,
                   "part": {"type": "output_text", "text": "", "annotations": []}}),
        ));
        out
    }

    fn open_tool(&mut self, call_id: &str, name: &str) -> Vec<u8> {
        let index = self.output_index;
        {
            let call_id = call_id.to_string();
            let name = name.to_string();
            let search = self.client_tools.searches(&name);
            let freeform = !search && self.client_tools.is_freeform(&name);
            let namespace = self.client_tools.namespace(&name).map(str::to_string);
            let item_id = if search {
                format!("tsc_{call_id}")
            } else if freeform {
                format!("ctc_{call_id}")
            } else {
                format!("fc_{call_id}")
            };
            self.open = Some(OpenItem::Tool {
                item_id: item_id.clone(),
                call_id: call_id.clone(),
                name: name.clone(),
                json: String::new(),
                freeform,
                namespace: namespace.clone(),
                search,
            });
            let item = if search {
                json!({"id": item_id, "type": "tool_search_call", "status": "in_progress",
                           "call_id": call_id, "execution": "client", "arguments": {}})
            } else if freeform {
                json!({"id": item_id, "type": "custom_tool_call", "status": "in_progress",
                           "call_id": call_id, "name": name, "input": ""})
            } else {
                function_call_item(
                    &item_id,
                    "in_progress",
                    &call_id,
                    &name,
                    "",
                    namespace.as_deref(),
                )
            };
            self.frame(
                "response.output_item.added",
                json!({"output_index": index, "item": item}),
            )
        }
    }

    /// Feed one chat-completions chunk. The other reader for the same writer.
    ///
    /// Direct rather than routed through the Anthropic shape: the two OpenAI
    /// formats agree about more than either agrees with Anthropic, and a middle
    /// hop would drop whatever Anthropic has no word for while making this pair
    /// answerable to a neighbouring adapter's edits.
    pub fn push_chat(&mut self, chunk: &Value) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        let mut out = self.start_chat();

        if let Some(usage) = chunk.get("usage") {
            self.absorb_chat_usage(usage);
        }

        // An error chunk carries no `choices`; see `StreamFailure::from_chunk`.
        if let Some(failure) = StreamFailure::from_chunk(chunk) {
            self.failure.get_or_insert(failure);
            out.extend(self.finish());
            return out;
        }

        let Some(choice) = chunk.pointer("/choices/0") else {
            return out;
        };

        if let Some(delta) = choice.get("delta") {
            if let Some(text) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                out.extend(self.chat_text(text));
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    out.extend(self.chat_tool_call(call));
                }
            }
        }

        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            // A failure that gave no error object, as `ChatEncoder` reads it.
            if reason == "error" {
                self.failure.get_or_insert(StreamFailure::unexplained(
                    &self.model,
                    "finish_reason \"error\"",
                ));
                out.extend(self.finish());
                return out;
            }
            // Stated in Anthropic's vocabulary because `finish()` reads it
            // there; the envelope turns it back into an OpenAI status.
            self.stop_reason = Some(
                match reason {
                    "tool_calls" => "tool_use",
                    "length" => "max_tokens",
                    _ => "end_turn",
                }
                .to_string(),
            );
        }
        out
    }

    fn start_chat(&mut self) -> Vec<u8> {
        if self.started {
            return Vec::new();
        }
        self.started = true;
        let created = self.envelope("in_progress");
        let mut out = self.frame("response.created", json!({"response": created.clone()}));
        out.extend(self.frame("response.in_progress", json!({"response": created})));
        out
    }

    fn chat_text(&mut self, text: &str) -> Vec<u8> {
        // A whitespace-only delta before any real text is not a message yet:
        // some providers emit a bare newline between reasoning and tool calls,
        // and opening an item for it renders an empty one.
        if !matches!(self.open, Some(OpenItem::Text { .. })) && text.trim().is_empty() {
            self.pending_text.push_str(text);
            return Vec::new();
        }
        let mut out = Vec::new();
        if !matches!(self.open, Some(OpenItem::Text { .. })) {
            out.extend(self.close_block());
            out.extend(self.open_text());
        }
        let held = std::mem::take(&mut self.pending_text);
        let body = if held.is_empty() {
            text.to_string()
        } else {
            format!("{held}{text}")
        };
        let index = self.output_index;
        if let Some(OpenItem::Text {
            item_id, text: acc, ..
        }) = self.open.as_mut()
        {
            acc.push_str(&body);
            let item_id = item_id.clone();
            out.extend(self.frame(
                "response.output_text.delta",
                json!({"output_index": index, "item_id": item_id,
                       "content_index": 0, "delta": body}),
            ));
        }
        out
    }

    fn chat_tool_call(&mut self, call: &Value) -> Vec<u8> {
        let slot = chat_tool_slot(call, &self.chat_tools, &mut self.last_chat_tool_slot);
        let entry = self.chat_tools.entry(slot).or_insert_with(|| ToolIdentity {
            id: String::new(),
            name: String::new(),
            held: String::new(),
        });
        if entry.id.is_empty() {
            if let Some(id) = call
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                entry.id = id.to_string();
            }
        }
        if entry.name.is_empty() {
            if let Some(name) = call
                .pointer("/function/name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
            {
                entry.name = name.to_string();
            }
        }
        let arguments = call
            .pointer("/function/arguments")
            .and_then(Value::as_str)
            .unwrap_or("");

        // No name, no usable call: an item naming nothing leaves the client
        // waiting for a result for a tool it was never told about.
        if entry.name.is_empty() {
            entry.held.push_str(arguments);
            return Vec::new();
        }
        let name = entry.name.clone();
        let id = if entry.id.is_empty() || numbered_per_response(&entry.id, &name) {
            format!("call_{}_{slot}", self.response_id)
        } else {
            entry.id.clone()
        };
        let held = std::mem::take(&mut entry.held);

        let mut out = Vec::new();
        let already_open = matches!(
            self.open.as_ref(),
            Some(OpenItem::Tool { call_id, .. }) if *call_id == id
        );
        if !already_open {
            out.extend(self.close_block());
            out.extend(self.open_tool(&id, &name));
        }
        if let Some(OpenItem::Tool { json: buffer, .. }) = self.open.as_mut() {
            buffer.push_str(&held);
            buffer.push_str(arguments);
        }
        out
    }

    /// chat-completions reports prompt tokens inclusive of the cached ones.
    fn absorb_chat_usage(&mut self, usage: &Value) {
        let n = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
        let cached = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let prompt = n("prompt_tokens");
        let completion = crate::openai::chat_output_tokens(usage);
        if prompt > 0 || completion > 0 {
            self.usage = json!({
                "input_tokens": prompt,
                "input_tokens_details": {"cached_tokens": cached},
                "output_tokens": completion,
                "total_tokens": prompt + completion,
            });
        }
    }

    fn delta(&mut self, event: &Value) -> Vec<u8> {
        let index = self.output_index;
        let delta = event.get("delta").cloned().unwrap_or_default();
        match self.open.as_mut() {
            Some(OpenItem::Text {
                item_id,
                text,
                annotations,
            }) => {
                if delta.get("type").and_then(Value::as_str) == Some("citations_delta") {
                    if let Some(citation) = delta.get("citation") {
                        annotations.push(json!({
                            "type": "url_citation",
                            "url": citation.get("url"),
                            "title": citation.get("title"),
                        }));
                    }
                    return Vec::new();
                }
                let Some(chunk) = delta.get("text").and_then(Value::as_str) else {
                    return Vec::new();
                };
                text.push_str(chunk);
                let item_id = item_id.clone();
                let chunk = chunk.to_string();
                self.frame(
                    "response.output_text.delta",
                    json!({"output_index": index, "item_id": item_id,
                           "content_index": 0, "delta": chunk}),
                )
            }
            Some(OpenItem::Tool { json: buffer, .. }) => {
                // Buffered, not forwarded: the string Codex wants is a field
                // inside JSON that is not valid until the block closes.
                if let Some(chunk) = delta.get("partial_json").and_then(Value::as_str) {
                    buffer.push_str(chunk);
                }
                Vec::new()
            }
            Some(OpenItem::WebSearch { json: buffer, .. }) => {
                if let Some(chunk) = delta.get("partial_json").and_then(Value::as_str) {
                    buffer.push_str(chunk);
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn close_block(&mut self) -> Vec<u8> {
        let index = self.output_index;
        let Some(open) = self.open.take() else {
            return Vec::new();
        };
        // A block with no item -- thinking, a search's result -- takes no index.
        if matches!(open, OpenItem::Ignored) {
            return Vec::new();
        }
        self.output_index += 1;

        match open {
            OpenItem::Text {
                item_id,
                text,
                annotations,
            } => {
                let end = text.chars().count();
                let annotations: Vec<Value> = annotations
                    .into_iter()
                    .map(|mut annotation| {
                        annotation["start_index"] = json!(0);
                        annotation["end_index"] = json!(end);
                        annotation
                    })
                    .collect();
                let mut out = Vec::new();
                for (at, annotation) in annotations.iter().enumerate() {
                    out.extend(self.frame(
                        "response.output_text.annotation.added",
                        json!({"output_index": index, "item_id": item_id, "content_index": 0,
                               "annotation_index": at, "annotation": annotation}),
                    ));
                }
                out.extend(self.frame(
                    "response.output_text.done",
                    json!({"output_index": index, "item_id": item_id, "content_index": 0,
                           "text": text}),
                ));
                out.extend(self.frame(
                    "response.content_part.done",
                    json!({"output_index": index, "item_id": item_id, "content_index": 0,
                           "part": {"type": "output_text", "text": text,
                                    "annotations": annotations}}),
                ));
                out.extend(self.frame(
                    "response.output_item.done",
                    json!({"output_index": index, "item": {
                        "id": item_id, "type": "message", "status": "completed",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": text,
                                     "annotations": annotations}]}}),
                ));
                out
            }
            OpenItem::WebSearch {
                item_id,
                json,
                input,
            } => {
                // Anthropic streams the input; Meta states it in the block and
                // sends no delta, so the streamed form wins only when there is one.
                let input = serde_json::from_str::<Value>(&json)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or(input);
                // A search can go on to open or read a page it found, which
                // Responses calls by the same names; whatever the input states
                // goes across as stated.
                let action = search_action(Some(&input));
                self.frame(
                    "response.output_item.done",
                    json!({"output_index": index, "item": {
                        "id": item_id, "type": "web_search_call", "status": "completed",
                        "action": action}}),
                )
            }
            OpenItem::Tool {
                item_id,
                call_id,
                name,
                json: buffer,
                freeform,
                namespace,
                search,
            } => {
                if search {
                    // Codex reads the search from the finished item and runs
                    // it itself; the arguments are an object, not a string.
                    let arguments = serde_json::from_str::<Value>(&buffer)
                        .ok()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({}));
                    return self.frame(
                        "response.output_item.done",
                        json!({"output_index": index, "item": {
                            "id": item_id, "type": "tool_search_call", "status": "completed",
                            "call_id": call_id, "execution": "client", "arguments": arguments}}),
                    );
                }
                if !freeform {
                    // A function tool's arguments are a JSON string and travel
                    // as one. Unwrapping anything here is what handed the
                    // client a freeform string where it declared parameters.
                    let arguments = buffer;
                    let mut out = self.frame(
                        "response.function_call_arguments.delta",
                        json!({"output_index": index, "item_id": item_id,
                               "delta": arguments}),
                    );
                    out.extend(self.frame(
                        "response.function_call_arguments.done",
                        json!({"output_index": index, "item_id": item_id,
                               "arguments": arguments}),
                    ));
                    out.extend(self.frame(
                        "response.output_item.done",
                        json!({"output_index": index, "item": function_call_item(
                            &item_id, "completed", &call_id, &name, &arguments,
                            namespace.as_deref())}),
                    ));
                    return out;
                }

                let input = freeform_text(buffer);

                let mut out = self.frame(
                    "response.custom_tool_call_input.delta",
                    json!({"output_index": index, "item_id": item_id, "delta": input}),
                );
                out.extend(self.frame(
                    "response.custom_tool_call_input.done",
                    json!({"output_index": index, "item_id": item_id, "input": input}),
                ));
                out.extend(self.frame(
                    "response.output_item.done",
                    json!({"output_index": index, "item": {
                        "id": item_id, "type": "custom_tool_call", "status": "completed",
                        "call_id": call_id, "name": name, "input": input}}),
                ));
                out
            }
            OpenItem::Ignored => Vec::new(),
        }
    }

    /// Emit the terminal event. Idempotent, so a stream that ends twice — or
    /// one flushed at end-of-body after `message_stop` already arrived — does
    /// not tell the client the turn finished twice.
    pub fn finish(&mut self) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;

        // A failed stream ends in `response.failed`, which Codex retries, not
        // in `response.completed`, which it reads as the turn's end. The item
        // it cut short stays open: Codex records an item at
        // `output_item.done`, and runs a tool call there.
        if let Some(failure) = &self.failure {
            let mut response = self.envelope("failed");
            // A string `code` Codex has no rule for is retried with backoff.
            // `server_is_overloaded` would not be: over SSE, with no
            // Retry-After, Codex treats it as terminal.
            response["error"] = json!({"code": failure.kind, "message": failure.message});
            self.pending_text.clear();
            let mut out = self.frame("response.failed", json!({"response": response}));
            out.extend_from_slice(b"data: [DONE]\n\n");
            return out;
        }

        // The Anthropic reader closes an item on `content_block_stop`; the chat
        // reader has no such event, so a tool call's buffered arguments would
        // still be held here. A no-op when nothing is open.
        let mut out = self.close_block();
        // Whitespace that never became text is dropped rather than opening an
        // item of its own.
        self.pending_text.clear();

        // Anthropic's `max_tokens` stop is the Responses `incomplete` status;
        // everything else that reached a stop reason completed.
        let status = match self.stop_reason.as_deref() {
            Some("max_tokens") => "incomplete",
            _ => "completed",
        };
        let response = self.envelope(status);
        let kind = if status == "incomplete" {
            "response.incomplete"
        } else {
            "response.completed"
        };
        out.extend(self.frame(kind, json!({"response": response})));
        out.extend_from_slice(b"data: [DONE]\n\n");
        out
    }

    /// Anthropic reports its token counts disjoint; the Responses shape reports
    /// `input_tokens` inclusive of what was cached and written. This is the
    /// inverse of what `openai::usage_from_responses_object` undoes on capture,
    /// and getting it backwards would show a Codex user a number that does not
    /// match their bill.
    fn absorb_usage(&mut self, usage: &Value) {
        let n = |key: &str| usage.get(key).and_then(Value::as_u64);
        let read = n("cache_read_input_tokens").unwrap_or(0);
        let written = n("cache_creation_input_tokens").unwrap_or(0);

        if let Some(input) = n("input_tokens") {
            self.usage["input_tokens"] = json!(input + read + written);
            self.usage["input_tokens_details"] =
                json!({"cached_tokens": read, "cache_write_tokens": written});
        }
        if let Some(output) = n("output_tokens") {
            self.usage["output_tokens"] = json!(output);
            self.usage["output_tokens_details"] = json!({"reasoning_tokens": 0});
        }
        let total = self
            .usage
            .get("input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            + self
                .usage
                .get("output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
        self.usage["total_tokens"] = json!(total);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Responses upstream as the tests name one.
    fn openai(model: &str) -> Upstream {
        Upstream::new("openai-platform", model)
    }

    fn translate(body: &str) -> Translated {
        responses_to_anthropic(body.as_bytes(), "claude-haiku-4-5").unwrap()
    }

    fn parse(t: &Translated) -> Value {
        serde_json::from_slice(&t.body).unwrap()
    }

    #[test]
    fn developer_items_become_the_system_prompt() {
        // Codex sends no `instructions` at all, so this is where its whole
        // system prompt lives.
        let out = parse(&translate(
            r#"{"input":[
                {"role":"developer","content":[{"type":"input_text","text":"be terse"}]},
                {"role":"user","content":[{"type":"input_text","text":"hi"}]}]}"#,
        ));
        assert_eq!(out["system"][0]["text"], "be terse");
        assert_eq!(out["messages"].as_array().unwrap().len(), 1);
        assert_eq!(out["messages"][0]["role"], "user");
        assert_eq!(out["messages"][0]["content"][0]["text"], "hi");
    }

    #[test]
    fn instructions_and_developer_items_both_reach_the_system_prompt() {
        let out = parse(&translate(
            r#"{"instructions":"first","input":[
                {"role":"developer","content":[{"type":"input_text","text":"second"}]}]}"#,
        ));
        assert_eq!(out["system"][0]["text"], "first");
        assert_eq!(out["system"][1]["text"], "second");
    }

    #[test]
    fn a_custom_tool_call_round_trips_as_tool_use() {
        let out = parse(&translate(
            r#"{"input":[
                {"type":"custom_tool_call","call_id":"call_1","name":"exec",
                 "input":"await tools.exec_command({\"cmd\":\"ls\"})"},
                {"type":"custom_tool_call_output","call_id":"call_1","output":"a.txt"}]}"#,
        ));
        let assistant = &out["messages"][0];
        assert_eq!(assistant["role"], "assistant");
        assert_eq!(assistant["content"][0]["type"], "tool_use");
        assert_eq!(assistant["content"][0]["id"], "call_1");
        assert_eq!(assistant["content"][0]["name"], "exec");
        assert_eq!(
            assistant["content"][0]["input"]["code"], "await tools.exec_command({\"cmd\":\"ls\"})",
            "a custom tool's freeform input is wrapped, not parsed"
        );

        let user = &out["messages"][1];
        assert_eq!(user["role"], "user");
        assert_eq!(user["content"][0]["type"], "tool_result");
        assert_eq!(user["content"][0]["tool_use_id"], "call_1");
        assert_eq!(user["content"][0]["content"], "a.txt");
    }

    #[test]
    fn a_function_call_has_its_json_arguments_parsed() {
        let out = parse(&translate(
            r#"{"input":[{"type":"function_call","call_id":"c2","name":"wait",
                 "arguments":"{\"cell_id\":\"x\"}"}]}"#,
        ));
        assert_eq!(out["messages"][0]["content"][0]["input"]["cell_id"], "x");
    }

    #[test]
    fn unparseable_arguments_do_not_fail_the_turn() {
        let out = parse(&translate(
            r#"{"input":[{"type":"function_call","call_id":"c3","name":"wait","arguments":"{oops"}]}"#,
        ));
        assert_eq!(out["messages"][0]["content"][0]["input"], json!({}));
    }

    #[test]
    fn consecutive_items_of_one_role_merge_into_one_message() {
        // Anthropic wants blocks inside a message; the Responses shape emits a
        // flat item stream. Two tool calls in a row are one assistant turn.
        let out = parse(&translate(
            r#"{"input":[
                {"type":"custom_tool_call","call_id":"a","name":"exec","input":"1"},
                {"type":"custom_tool_call","call_id":"b","name":"exec","input":"2"}]}"#,
        ));
        assert_eq!(out["messages"].as_array().unwrap().len(), 1);
        assert_eq!(out["messages"][0]["content"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn codex_tool_groups_flatten_and_custom_tools_get_a_code_schema() {
        let out = parse(&translate(
            r#"{"input":[{"type":"additional_tools","tools":[
                {"name":"functions","tools":[
                    {"name":"exec","type":"custom","description":"run js",
                     "format":{"type":"grammar","definition":"start: x"}},
                    {"name":"wait","type":"function","description":"wait",
                     "parameters":{"type":"object","properties":{"cell_id":{"type":"string"}}}}]}]}]}"#,
        ));
        let tools = out["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], "exec");
        assert_eq!(
            tools[0]["description"], "run js",
            "the description carries the nested tool documentation and must survive whole"
        );
        assert_eq!(
            tools[0]["input_schema"]["properties"]["code"]["type"],
            "string"
        );
        assert_eq!(
            tools[1]["input_schema"]["properties"]["cell_id"]["type"],
            "string"
        );
    }

    /// Codex 0.162's tools on a non-OpenAI slug, as captured: a nameless
    /// client-executed `tool_search`, the hosted `web_search`, and the subagent
    /// tools in a `multi_agent_v1` namespace -- deferred, so they arrive
    /// mid-conversation in a `tool_search_output`.
    const CODEX_DEFERRED: &str = r#"{"tools":[
        {"type":"function","name":"exec_command","parameters":{"type":"object","properties":{"cmd":{"type":"string"}}}},
        {"type":"tool_search","execution":"client","description":"Searches over deferred tool metadata",
         "parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"number"}},"required":["query"]}},
        {"type":"web_search","external_web_access":false,"search_content_types":["text","image"]}],
      "input":[
        {"type":"message","role":"user","content":[{"type":"input_text","text":"count lines with a subagent"}]},
        {"type":"tool_search_call","call_id":"call_s1","status":"completed","execution":"client",
         "arguments":{"query":"spawn_agent","limit":5}},
        {"type":"tool_search_output","call_id":"call_s1","status":"completed","execution":"client",
         "tools":[{"type":"namespace","name":"multi_agent_v1","description":"Sub-agents.","tools":[
            {"type":"function","name":"spawn_agent","defer_loading":true,"description":"Spawn",
             "parameters":{"type":"object","properties":{"message":{"type":"string"}}}},
            {"type":"function","name":"wait_agent","defer_loading":true,"description":"Wait",
             "parameters":{"type":"object","properties":{"targets":{"type":"array"}}}}]}]},
        {"type":"function_call","call_id":"call_f1","name":"spawn_agent","namespace":"multi_agent_v1",
         "arguments":"{\"message\":\"count\"}"},
        {"type":"function_call_output","call_id":"call_f1","output":"{\"agent_id\":\"a1\"}"}]}"#;

    #[test]
    fn codex_deferred_tools_reach_an_anthropic_model() {
        let t = translate(CODEX_DEFERRED);
        let out = parse(&t);
        let names: Vec<&str> = out["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            ["exec_command", "tool_search", "spawn_agent", "wait_agent"]
        );
        assert_eq!(
            out["tools"][1]["input_schema"]["required"],
            json!(["query"])
        );

        assert!(t.client_tools.tool_search);
        assert_eq!(
            t.client_tools.namespace("spawn_agent"),
            Some("multi_agent_v1")
        );
        assert_eq!(t.client_tools.namespace("exec_command"), None);

        // What a search loads stays deferred, as Codex declared it: Anthropic
        // keeps a deferred tool out of the prompt's prefix, so loading one
        // mid-conversation does not rewrite the whole cache.
        assert!(out["tools"][0].get("defer_loading").is_none());
        assert!(out["tools"][1].get("defer_loading").is_none());
        assert_eq!(out["tools"][2]["defer_loading"], true);
        assert_eq!(out["tools"][3]["defer_loading"], true);

        // The search round trip, as a call to the search tool and a result
        // that references what it found, which Anthropic expands in place.
        let messages = out["messages"].as_array().unwrap();
        let search = &messages[1]["content"][0];
        assert_eq!(search["type"], "tool_use");
        assert_eq!(search["name"], "tool_search");
        assert_eq!(search["input"], json!({"query": "spawn_agent", "limit": 5}));
        let found = &messages[2]["content"][0];
        assert_eq!(found["tool_use_id"], "call_s1");
        assert_eq!(
            found["content"],
            json!([{"type": "tool_reference", "tool_name": "spawn_agent"},
                   {"type": "tool_reference", "tool_name": "wait_agent"}])
        );
    }

    /// A search that found nothing has nothing to reference, and says so.
    #[test]
    fn a_codex_search_that_found_nothing_says_so() {
        let out = parse(&translate(
            r#"{"tools":[{"type":"tool_search","execution":"client"}],
                "input":[
                  {"type":"tool_search_call","call_id":"s","execution":"client","arguments":{"query":"x"}},
                  {"type":"tool_search_output","call_id":"s","execution":"client","tools":[]}]}"#,
        ));
        assert_eq!(
            out["messages"][1]["content"][0]["content"],
            "No tools matched."
        );
    }

    #[test]
    fn codex_deferred_tools_reach_a_chat_model() {
        let t = responses_to_chat_completions(CODEX_DEFERRED.as_bytes(), "kimi-k3").unwrap();
        let out = parse(&t);
        let names: Vec<&str> = out["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["function"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            ["exec_command", "tool_search", "spawn_agent", "wait_agent"]
        );
        assert!(out["tools"][0].get("__freeform").is_none());
        assert!(t.client_tools.tool_search);
        assert_eq!(
            t.client_tools.namespace("wait_agent"),
            Some("multi_agent_v1")
        );

        let messages = out["messages"].as_array().unwrap();
        let call = &messages[1]["tool_calls"][0];
        assert_eq!(call["function"]["name"], "tool_search");
        assert_eq!(
            serde_json::from_str::<Value>(call["function"]["arguments"].as_str().unwrap()).unwrap(),
            json!({"query": "spawn_agent", "limit": 5})
        );
        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["tool_call_id"], "call_s1");
    }

    #[test]
    fn a_tool_declared_twice_is_sent_once() {
        let out = parse(&translate(
            r#"{"tools":[{"type":"function","name":"spawn_agent","parameters":{"type":"object"}}],
                "input":[{"type":"tool_search_output","call_id":"s","tools":[
                  {"type":"namespace","name":"multi_agent_v1","tools":[
                    {"type":"function","name":"spawn_agent","parameters":{"type":"object"}}]}]}]}"#,
        ));
        assert_eq!(out["tools"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_lost_grammar_is_named_rather_than_silently_gone() {
        let t = translate(
            r#"{"input":[{"type":"additional_tools","tools":[{"name":"g","tools":[
                {"name":"exec","type":"custom","format":{"definition":"start: x"}}]}]}]}"#,
        );
        assert!(
            t.dropped.iter().any(|d| d == "tools.exec.format"),
            "a capability we cannot express must show up in a query: {:?}",
            t.dropped
        );
    }

    #[test]
    fn foreign_reasoning_is_dropped_and_recorded() {
        // OpenAI's ciphertext is bound to the originating org's key. Anthropic
        // could not read it even if it accepted the item type.
        let t = translate(
            r#"{"input":[
                {"type":"reasoning","encrypted_content":"gAAAAAB...","summary":[]},
                {"role":"user","content":[{"type":"input_text","text":"hi"}]}]}"#,
        );
        let out = parse(&t);
        assert_eq!(out["messages"].as_array().unwrap().len(), 1);
        assert!(t.dropped.iter().any(|d| d == "reasoning.encrypted_content"));
    }

    #[test]
    fn an_image_becomes_an_anthropic_source_block() {
        let out = parse(&translate(
            r#"{"input":[{"role":"user","content":[
                {"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}]}"#,
        ));
        let block = &out["messages"][0]["content"][0];
        assert_eq!(block["type"], "image");
        assert_eq!(block["source"]["media_type"], "image/png");
        assert_eq!(block["source"]["data"], "AAAA");
    }

    /// opencode's `read` of a PNG, and Codex's `view_image` inside `exec`.
    /// Stringified, the image reached a Claude model as base64 text, which it
    /// was billed for and could not see.
    #[test]
    fn an_image_in_a_tool_output_reaches_anthropic_as_an_image() {
        for (call, output) in [
            ("function_call", "function_call_output"),
            ("custom_tool_call", "custom_tool_call_output"),
        ] {
            let body = json!({"input": [
                {"type": call, "call_id": "call_1", "name": "read", "arguments": "{}", "input": ""},
                {"type": output, "call_id": "call_1", "output": [
                    {"type": "input_text", "text": "Image read successfully"},
                    {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="}]}]});
            let out = parse(&translate(&body.to_string()));
            let result = &out["messages"][1]["content"][0];
            assert_eq!(result["type"], "tool_result", "{output}");
            assert_eq!(
                result["content"],
                json!([
                    {"type": "text", "text": "Image read successfully"},
                    {"type": "image", "source":
                        {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}},
                ]),
                "{output}"
            );
        }
    }

    /// A PDF attached to a message: opencode and pi on Responses, talking to a
    /// Claude model. Left out, the model answered as if no file had been sent.
    #[test]
    fn a_pdf_becomes_an_anthropic_document() {
        let body = json!({"input": [{"role": "user", "content": [
            {"type": "input_text", "text": "summarize this"},
            {"type": "input_file", "filename": "spec.pdf",
             "file_data": "data:application/pdf;base64,JVBERi0="}]}]})
        .to_string();
        let t = translate(&body);
        let content = parse(&t)["messages"][0]["content"].clone();
        assert_eq!(content[0]["text"], "summarize this");
        let document = &content[1];
        assert_eq!(document["type"], "document");
        assert_eq!(document["title"], "spec.pdf");
        assert_eq!(
            document["source"],
            json!({"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="})
        );
        assert!(t.dropped.is_empty(), "{:?}", t.dropped);

        let chat = responses_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap();
        assert_eq!(
            parse(&chat)["messages"][0]["content"],
            json!([
                {"type": "text", "text": "summarize this"},
                {"type": "file", "file":
                    {"filename": "spec.pdf", "file_data": "data:application/pdf;base64,JVBERi0="}},
            ])
        );
        assert!(chat.dropped.is_empty(), "{:?}", chat.dropped);
    }

    /// A PDF a tool read. On Anthropic it stays inside the result; chat
    /// completions' `role: "tool"` takes text only, so there it follows the
    /// tool messages in a user message, as an image does.
    #[test]
    fn a_pdf_in_a_tool_output_is_carried_not_dropped() {
        let body = json!({"input": [
            {"type": "function_call", "call_id": "call_1", "name": "read", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call_1", "output": [
                {"type": "input_text", "text": "PDF read successfully"},
                {"type": "input_file", "filename": "spec.pdf",
                 "file_data": "data:application/pdf;base64,JVBERi0="}]}]})
        .to_string();

        let anthropic = translate(&body);
        assert_eq!(
            parse(&anthropic)["messages"][1]["content"][0]["content"],
            json!([
                {"type": "text", "text": "PDF read successfully"},
                {"type": "document", "title": "spec.pdf", "source":
                    {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}},
            ])
        );
        assert!(anthropic.dropped.is_empty(), "{:?}", anthropic.dropped);

        let chat = responses_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap();
        let messages = parse(&chat)["messages"].clone();
        assert_eq!(messages[1]["role"], "tool");
        assert_eq!(messages[1]["content"], "PDF read successfully");
        assert_eq!(messages[2]["role"], "user");
        assert_eq!(
            messages[2]["content"],
            json!([{"type": "file", "file":
                {"filename": "spec.pdf", "file_data": "data:application/pdf;base64,JVBERi0="}}])
        );
        assert!(chat.dropped.is_empty(), "{:?}", chat.dropped);
    }

    /// A file that is not a PDF's bytes is left out and named on both wires,
    /// never sent on as text. An Anthropic document and a chat-completions
    /// file part take a PDF only. An id in OpenAI's file store is readable by
    /// OpenAI alone. A URL says nothing of its file's type, and Claude on
    /// Bedrock and Vertex takes no document by URL at all.
    #[test]
    fn a_file_a_wire_cannot_carry_is_named_not_stringified() {
        for file in [
            json!({"type": "input_file", "file_id": "file-abc123"}),
            json!({"type": "input_file", "file_url": "https://example.com/spec.pdf"}),
            json!({"type": "input_file", "filename": "notes.txt",
                "file_data": "data:text/plain;base64,aGk="}),
        ] {
            let body = json!({"input": [
                {"role": "user", "content": [{"type": "input_text", "text": "see"}, file]},
                {"type": "function_call", "call_id": "call_1", "name": "read", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "call_1", "output": [
                    {"type": "input_text", "text": "PDF read successfully"}, file]}]})
            .to_string();
            let named = |dropped: &[String]| {
                ["input_file", "function_call_output.input_file"]
                    .iter()
                    .all(|field| dropped.iter().any(|d| d == field))
            };

            let anthropic = translate(&body);
            let out = parse(&anthropic);
            let parts = |value: &Value| value.as_array().map_or(0, Vec::len);
            assert_eq!(parts(&out["messages"][0]["content"]), 1, "{file}");
            assert_eq!(
                parts(&out["messages"][2]["content"][0]["content"]),
                1,
                "{file}"
            );
            assert!(named(&anthropic.dropped), "{file}: {:?}", anthropic.dropped);

            let chat = responses_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap();
            let out = parse(&chat);
            let messages = out["messages"].as_array().unwrap();
            assert_eq!(messages[0]["content"], "see", "{file}");
            assert_eq!(messages[2]["content"], "PDF read successfully", "{file}");
            // No user message after the result: nothing followed it there.
            assert_eq!(messages.len(), 3, "{file}");
            assert!(named(&chat.dropped), "{file}: {:?}", chat.dropped);
        }
    }

    #[test]
    fn max_tokens_is_supplied_because_anthropic_requires_one() {
        let out = parse(&translate(r#"{"input":"hi"}"#));
        assert_eq!(out["max_tokens"], DEFAULT_MAX_TOKENS);
        let out = parse(&translate(r#"{"input":"hi","max_output_tokens":128}"#));
        assert_eq!(out["max_tokens"], 128);
    }

    #[test]
    fn the_model_is_the_resolved_upstream_name_not_the_clients() {
        let out = parse(&translate(r#"{"model":"gpt-5.6-sol","input":"hi"}"#));
        assert_eq!(out["model"], "claude-haiku-4-5");
    }

    #[test]
    fn fields_with_no_equivalent_are_named() {
        let t = translate(
            r#"{"input":"hi","store":false,"previous_response_id":"r",
                "include":["reasoning.encrypted_content"],"prompt_cache_key":"k",
                "reasoning":{"effort":"high"},"text":{"verbosity":"low"}}"#,
        );
        for field in ["store", "previous_response_id", "include", "text.verbosity"] {
            assert!(t.dropped.iter().any(|d| d == field), "missing {field}");
        }
        assert!(
            !t.dropped.iter().any(|d| d == "reasoning"),
            "reasoning is carried onto output_config now, not dropped"
        );
    }

    #[test]
    fn junk_is_refused_rather_than_forwarded_as_an_empty_turn() {
        assert!(responses_to_anthropic(b"not json", "m").is_err());
        assert!(responses_to_anthropic(b"[1,2]", "m").is_err());
    }

    // ---- Anthropic in, Responses out ----

    fn to_responses(body: &str) -> Value {
        let t = anthropic_to_responses(body.as_bytes(), &openai("gpt-5.6-sol")).unwrap();
        serde_json::from_slice(&t.body).unwrap()
    }

    #[test]
    fn a_system_prompt_leads_the_input_as_a_developer_item() {
        let out = to_responses(
            r#"{"system":"be terse","max_tokens":100,
                "messages":[{"role":"user","content":"hi"}]}"#,
        );
        // OpenAI never caches `instructions` from GPT-6.2 on.
        assert!(out.get("instructions").is_none());
        assert_eq!(
            out["input"],
            json!([
                {"role": "developer", "content": [{"type": "input_text", "text": "be terse"}]},
                {"role": "user", "content": [{"type": "input_text", "text": "hi"}]},
            ])
        );
        assert_eq!(out["max_output_tokens"], 100);
    }

    #[test]
    fn system_blocks_are_joined_rather_than_dropped() {
        let out = to_responses(
            r#"{"system":[{"type":"text","text":"one"},{"type":"text","text":"two"}],
                "messages":[]}"#,
        );
        assert_eq!(out["input"][0]["content"][0]["text"], "one\n\ntwo");
    }

    #[test]
    fn tool_calls_are_lifted_out_of_the_message_that_held_them() {
        // The exact inverse of the other direction: Anthropic nests these as
        // blocks, the Responses shape wants them as top-level items.
        let out = to_responses(
            r#"{"messages":[
                {"role":"assistant","content":[
                    {"type":"text","text":"checking"},
                    {"type":"tool_use","id":"toolu_1","name":"ls","input":{"path":"/"}}]},
                {"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"toolu_1","content":"a.txt"}]}]}"#,
        );
        let items = out["input"].as_array().unwrap();
        assert_eq!(items.len(), 3, "message, call, result");
        assert_eq!(items[0]["role"], "assistant");
        assert_eq!(items[0]["content"][0]["type"], "output_text");
        assert_eq!(items[1]["type"], "function_call");
        assert_eq!(items[1]["call_id"], "toolu_1");
        assert_eq!(
            items[1]["arguments"], r#"{"path":"/"}"#,
            "Responses carries arguments as a JSON string"
        );
        assert_eq!(items[2]["type"], "function_call_output");
        assert_eq!(items[2]["output"], "a.txt");
    }

    /// Results answer the previous assistant turn, so they come before any text
    /// the same user message carries -- the order the chat-completions side
    /// already used, and Anthropic's own rule for a user turn. Meta 400s when
    /// the text sits between *parallel* calls and their outputs; a single call
    /// it lets through, which is how the old order went unnoticed.
    #[test]
    fn tool_results_precede_the_text_that_follows_them() {
        let out = to_responses(
            r#"{"messages":[
                {"role":"assistant","content":[
                    {"type":"text","text":"checking both"},
                    {"type":"tool_use","id":"toolu_1","name":"ls","input":{}},
                    {"type":"tool_use","id":"toolu_2","name":"ls","input":{}}]},
                {"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"toolu_1","content":"a"},
                    {"type":"tool_result","tool_use_id":"toolu_2","content":"b"},
                    {"type":"text","text":"now summarise"}]}]}"#,
        );
        let shape: Vec<&str> = out["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["type"].as_str().or(item["role"].as_str()).unwrap())
            .collect();
        assert_eq!(
            shape,
            [
                "assistant",
                "function_call",
                "function_call",
                "function_call_output",
                "function_call_output",
                "user"
            ]
        );
    }

    /// Text an assistant wrote before calling a tool is a preamble, and the
    /// Responses shape says so with `phase: "commentary"`. Sent back without
    /// it, the text reads as a final answer: Meta's Muse then writes its next
    /// preamble as one and ends the turn there, about one Claude Code turn in
    /// fifty on 2026-10-13. A message with no `phase` is a final answer, so an
    /// answer gets none rather than a value some upstream might refuse.
    #[test]
    fn a_preamble_goes_back_as_commentary_and_an_answer_as_itself() {
        let out = to_responses(
            r#"{"messages":[
                {"role":"user","content":"look"},
                {"role":"assistant","content":[
                    {"type":"text","text":"Checking the config:"},
                    {"type":"tool_use","id":"toolu_1","name":"ls","input":{}}]},
                {"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"toolu_1","content":"a"}]},
                {"role":"assistant","content":[{"type":"text","text":"It holds a."}]}]}"#,
        );
        let items = out["input"].as_array().unwrap();
        assert_eq!(items[1]["role"], "assistant");
        assert_eq!(items[1]["phase"], "commentary");
        assert_eq!(items[2]["type"], "function_call");
        let answer = items.last().unwrap();
        assert_eq!(answer["content"][0]["text"], "It holds a.");
        assert!(answer.get("phase").is_none(), "{answer}");
        assert!(
            items[0].get("phase").is_none(),
            "phase is not used on user messages"
        );
    }

    #[test]
    fn a_tool_only_assistant_turn_emits_no_empty_message() {
        let out = to_responses(
            r#"{"messages":[{"role":"assistant","content":[
                {"type":"tool_use","id":"t","name":"ls","input":{}}]}]}"#,
        );
        let items = out["input"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["type"], "function_call");
    }

    /// Claude Code with tool search on, trimmed from a capture of 2026-10-15:
    /// Bash declared outright; NotebookEdit loaded by an earlier search, so
    /// declared deferred; the placeholder Claude Code keeps deferred loading
    /// on with; and the search tool itself. The search answered with a
    /// reference to each tool it matched, and nothing else.
    const CC_TOOL_SEARCH: &str = r#"{
        "tools":[
          {"name":"Bash","description":"Run a command",
           "input_schema":{"type":"object","properties":{"command":{"type":"string"}}}},
          {"name":"NotebookEdit","description":"Edit a notebook cell","defer_loading":true,
           "input_schema":{"type":"object","properties":{"cell":{"type":"number"}}}},
          {"name":"ToolSearch","description":"Fetches full schema definitions for deferred tools.",
           "input_schema":{"type":"object","properties":{"query":{"type":"string"},
             "max_results":{"type":"number"}},"required":["query","max_results"]}},
          {"name":"DeferredToolPlaceholder","description":"Never call this tool.","defer_loading":true,
           "input_schema":{"type":"object","properties":{}}}],
        "messages":[
          {"role":"user","content":"Set cell 0 to print(1)."},
          {"role":"assistant","content":[
            {"type":"tool_use","id":"toolu_s1","name":"ToolSearch",
             "input":{"query":"select:NotebookEdit,Bash","max_results":5}}]},
          {"role":"user","content":[
            {"type":"tool_result","tool_use_id":"toolu_s1","content":[
              {"type":"tool_reference","tool_name":"NotebookEdit"},
              {"type":"tool_reference","tool_name":"Bash"}]},
            {"type":"text","text":"Tool loaded."}]}]}"#;

    fn fireworks_muse() -> Upstream {
        Upstream::new("fireworks", "accounts/fireworks/models/muse-spark-open")
    }

    /// Claude Code's search tool is the client-executed `tool_search` the
    /// Responses API defines, and a deferred tool stays deferred: the upstream
    /// is told what to load and how, rather than handed everything up front
    /// with a prompt insisting some of it is not there.
    #[test]
    fn claude_codes_tool_search_is_declared_as_a_client_tool_search() {
        let t = anthropic_to_responses(CC_TOOL_SEARCH.as_bytes(), &fireworks_muse()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let tools = out["tools"].as_array().unwrap();

        let search = tools
            .iter()
            .find(|tool| tool["type"] == "tool_search")
            .expect("a tool_search");
        assert_eq!(search["execution"], "client");
        assert_eq!(
            search["description"],
            "Fetches full schema definitions for deferred tools."
        );
        assert_eq!(
            search["parameters"]["required"],
            json!(["query", "max_results"])
        );
        assert!(!tools.iter().any(|tool| tool["name"] == "ToolSearch"));

        let named = |name: &str| tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert!(named("Bash").get("defer_loading").is_none());
        assert_eq!(named("NotebookEdit")["defer_loading"], true);
        assert_eq!(named("DeferredToolPlaceholder")["defer_loading"], true);
        assert_eq!(t.client_tools.search_tool.as_deref(), Some("ToolSearch"));
    }

    /// A search Claude Code ran goes back as the call and output the Responses
    /// API defines, the output carrying the definitions its references name.
    /// Read as text, the references were nothing: Muse Spark Open got an empty
    /// result each time, and searched 146 times in a row for tools it had.
    #[test]
    fn a_tool_search_goes_back_as_a_search_call_and_the_tools_it_loaded() {
        let t = anthropic_to_responses(CC_TOOL_SEARCH.as_bytes(), &fireworks_muse()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let items = out["input"].as_array().unwrap();
        let shape: Vec<&str> = items
            .iter()
            .map(|item| item["type"].as_str().or(item["role"].as_str()).unwrap())
            .collect();
        assert_eq!(
            shape,
            ["user", "tool_search_call", "tool_search_output", "user"]
        );

        assert_eq!(
            items[1],
            json!({"type": "tool_search_call", "call_id": "toolu_s1", "execution": "client",
                   "status": "completed",
                   "arguments": {"query": "select:NotebookEdit,Bash", "max_results": 5}})
        );
        let output = &items[2];
        assert_eq!(output["call_id"], "toolu_s1");
        assert_eq!(output["execution"], "client");
        assert_eq!(output["status"], "completed");
        // Each loaded tool exactly as the request declares it.
        let declared = |name: &str| {
            out["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()
                .clone()
        };
        assert_eq!(
            output["tools"],
            json!([declared("NotebookEdit"), declared("Bash")])
        );
        assert_eq!(items[3]["content"][0]["text"], "Tool loaded.");
    }

    /// Claude Code answers a search that matched nothing in text, which a
    /// `tool_search_output` has no field for. Loading nothing is that answer.
    #[test]
    fn a_tool_search_that_found_nothing_loads_nothing() {
        let body = CC_TOOL_SEARCH.replace(
            r#"[
              {"type":"tool_reference","tool_name":"NotebookEdit"},
              {"type":"tool_reference","tool_name":"Bash"}]"#,
            r#""No matching deferred tools found""#,
        );
        assert_ne!(body, CC_TOOL_SEARCH);
        let t = anthropic_to_responses(body.as_bytes(), &fireworks_muse()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let output = out["input"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["type"] == "tool_search_output")
            .expect("the search is still answered");
        assert_eq!(output["tools"], json!([]));
    }

    /// A model's search comes back as a call to Claude Code's search tool.
    /// Fireworks adds the call with empty arguments and fills them in at
    /// `done`; Meta has them whole at both. Neither streams a delta. Both
    /// streams are as the hosts sent them on 2026-10-15, less the reasoning.
    #[test]
    fn a_client_tool_search_call_comes_back_as_a_call_to_the_search_tool() {
        let fireworks = [
            r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#,
            r#"{"type":"response.output_item.added","output_index":2,"item":{"type":"tool_search_call",
                "id":"tsc_80eb","status":"in_progress","call_id":"chatcmpl-tool-903a",
                "arguments":{},"execution":"client"}}"#,
            r#"{"type":"response.output_item.done","output_index":2,"item":{"type":"tool_search_call",
                "id":"tsc_80eb","status":"completed","call_id":"chatcmpl-tool-903a",
                "arguments":{"query":"select:Read","max_results":5},"execution":"client"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed",
                "usage":{"input_tokens":2176,"output_tokens":203}}}"#,
        ];
        let meta = [
            r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#,
            r#"{"type":"response.output_item.added","output_index":2,"item":{
                "arguments":{"max_results":5.0,"query":"select:Read"},"call_id":"chatcmpl-tool-903a",
                "execution":"client","id":"tsc_call_01a1","status":"completed","type":"tool_search_call"}}"#,
            r#"{"type":"response.output_item.done","output_index":2,"item":{
                "arguments":{"max_results":5.0,"query":"select:Read"},"call_id":"chatcmpl-tool-903a",
                "execution":"client","id":"tsc_call_01a1","status":"completed","type":"tool_search_call"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed",
                "usage":{"input_tokens":3071,"output_tokens":138}}}"#,
        ];
        for events in [&fireworks, &meta] {
            let mut enc = AnthropicEncoder::new("m", "msg_test".into(), fireworks_muse())
                .with_search_tool(Some("ToolSearch".into()));
            let mut sse = Vec::new();
            for raw in events {
                sse.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
            }
            sse.extend(enc.finish());
            let message = crate::fold::anthropic_message(&sse).expect("an answered stream");
            assert_eq!(message["stop_reason"], "tool_use");
            assert_eq!(message["content"].as_array().unwrap().len(), 1, "{message}");
            let call = &message["content"][0];
            assert_eq!(call["type"], "tool_use");
            assert_eq!(call["id"], "chatcmpl-tool-903a");
            assert_eq!(call["name"], "ToolSearch");
            assert_eq!(call["input"]["query"], "select:Read");
            assert_eq!(call["input"]["max_results"].as_f64(), Some(5.0));
        }
    }

    #[test]
    fn thinking_blocks_are_dropped_and_named() {
        // Their signature is verified by Anthropic and by nobody else, and the
        // Responses shape has nowhere to put one.
        let t = anthropic_to_responses(
            br#"{"messages":[{"role":"assistant","content":[
                {"type":"thinking","thinking":"hmm","signature":"EqQBCg"},
                {"type":"text","text":"done"}]}]}"#,
            &openai("gpt-5.6-sol"),
        )
        .unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        assert!(!serde_json::to_string(&out).unwrap().contains("EqQBCg"));
        assert!(t.dropped.iter().any(|d| d == "thinking_blocks"));
    }

    /// This previously asserted the opposite -- that a budget is not an effort
    /// level and must not be guessed at. Dropping it turned out not to be the
    /// neutral choice it looked like: the upstream then reasons at its own
    /// default, which is a different request than the client made, and says so
    /// nowhere. Bucketing is an approximation; silence was a misstatement.
    #[test]
    fn a_thinking_budget_becomes_the_nearest_effort_level() {
        let t = anthropic_to_responses(
            br#"{"messages":[],"thinking":{"type":"enabled","budget_tokens":10000}}"#,
            &openai("gpt-5.6-sol"),
        )
        .unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        assert_eq!(out["reasoning"]["effort"], "xhigh");
        assert!(!t.dropped.iter().any(|d| d == "thinking"));
    }

    #[test]
    fn tools_carry_their_schema_across() {
        let out = to_responses(
            r#"{"messages":[],"tools":[{"name":"ls","description":"list",
                "input_schema":{"type":"object","properties":{"path":{"type":"string"}}}}]}"#,
        );
        assert_eq!(out["tools"][0]["type"], "function");
        assert_eq!(out["tools"][0]["name"], "ls");
        assert_eq!(
            out["tools"][0]["parameters"]["properties"]["path"]["type"],
            "string"
        );
    }

    /// Claude Code's Artifact tool, as it sends it. Meta answers the whole
    /// request with `"^[^\\0]*$" is not a "regex"`.
    const NUL_PATTERN_TOOL: &str = r#"{"messages":[],"tools":[{"name":"Artifact",
        "input_schema":{"type":"object","properties":{"file_paths":{"type":"array",
            "items":{"type":"string","minLength":1,"pattern":"^[^\\0]*$"}}}}}]}"#;

    #[test]
    fn a_nul_escape_reaches_a_responses_upstream_spelled_out() {
        let out = to_responses(NUL_PATTERN_TOOL);
        assert_eq!(
            out["tools"][0]["parameters"]["properties"]["file_paths"]["items"]["pattern"],
            r"^[^\x00]*$"
        );
    }

    #[test]
    fn only_a_nul_escape_is_respelled() {
        let respelled = |regex: &str| {
            portable_patterns(json!({"pattern": regex}))["pattern"]
                .as_str()
                .unwrap()
                .to_string()
        };
        assert_eq!(respelled(r"^[^\0]*$"), r"^[^\x00]*$");
        assert_eq!(respelled(r"a\0"), r"a\x00", "at the very end");
        assert_eq!(respelled(r"\\0"), r"\\0", "an escaped backslash, then a 0");
        assert_eq!(
            respelled(r"\\\0"),
            r"\\\x00",
            "an escaped backslash, then NUL"
        );
        assert_eq!(respelled(r"\012"), r"\012", "legacy octal is not NUL");
        assert_eq!(respelled(r"^\d+$"), r"^\d+$");
    }

    #[test]
    fn every_regex_in_a_schema_is_respelled_and_nothing_else() {
        let out = portable_patterns(json!({
            "type": "object",
            // Grep's own argument is *named* pattern; its value is a schema.
            "properties": {"pattern": {"type": "string", "description": r"like \0"}},
            "patternProperties": {r"^[^\0]+$": {"type": "string", "pattern": r"\0"}},
            "anyOf": [{"pattern": r"x\0"}],
        }));
        assert_eq!(out["properties"]["pattern"]["description"], r"like \0");
        let props = out["patternProperties"].as_object().unwrap();
        assert_eq!(props.keys().collect::<Vec<_>>(), [r"^[^\x00]+$"]);
        assert_eq!(props[r"^[^\x00]+$"]["pattern"], r"\x00");
        assert_eq!(out["anyOf"][0]["pattern"], r"x\x00");
    }

    #[test]
    fn an_image_survives_the_change_of_spelling() {
        let out = to_responses(
            r#"{"messages":[{"role":"user","content":[
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}}]}]}"#,
        );
        assert_eq!(out["input"][0]["content"][0]["type"], "input_image");
        assert_eq!(
            out["input"][0]["content"][0]["image_url"],
            "data:image/png;base64,AAAA"
        );
    }

    fn read_result(content: Value) -> String {
        json!({"messages": [
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"file_path": "a.png"}}]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": content}]}]})
        .to_string()
    }

    /// Claude Code's Read of a screenshot, routed to a Responses model. Cut
    /// down to its text, the image was gone; a `function_call_output` takes a
    /// list of parts.
    #[test]
    fn an_image_in_a_tool_result_reaches_responses_as_an_input_image() {
        let out = to_responses(&read_result(json!([
            {"type": "text", "text": "a.png"},
            {"type": "image", "source":
                {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}])));
        let result = &out["input"][1];
        assert_eq!(result["type"], "function_call_output");
        assert_eq!(
            result["output"],
            json!([
                {"type": "input_text", "text": "a.png"},
                {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="},
            ])
        );

        let out = to_responses(&read_result(json!([
            {"type": "text", "text": "a"}, {"type": "text", "text": "b"}])));
        assert_eq!(
            out["input"][1]["output"], "a\nb",
            "a result with no image is still its text"
        );
    }

    /// Chat completions' `role: "tool"` content is text only, so the image
    /// rides in a user message after it.
    #[test]
    fn an_image_in_a_tool_result_reaches_chat_beside_its_text() {
        let (out, _) = to_chat(&read_result(json!([
            {"type": "text", "text": "a.png"},
            {"type": "image", "source":
                {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}])));
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[1]["role"], "tool");
        assert_eq!(messages[1]["content"], "a.png");
        assert_eq!(messages[2]["role"], "user");
        assert_eq!(
            messages[2]["content"],
            json!([{"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}])
        );
    }

    /// Claude Code's Read of a PDF of ten pages or fewer: a line of text, then
    /// the file as a `document`. Cut down to the text, the model was told a
    /// file had been read and shown nothing of it.
    #[test]
    fn a_pdf_in_a_tool_result_reaches_responses_as_an_input_file() {
        let t = anthropic_to_responses(
            read_result(json!([
                {"type": "text", "text": "PDF file read: /repo/spec.pdf (1.2KB)"},
                {"type": "document", "source":
                    {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}}]))
            .as_bytes(),
            &openai("gpt-5.6-sol"),
        )
        .unwrap();
        assert_eq!(
            parse(&t)["input"][1]["output"],
            json!([
                {"type": "input_text", "text": "PDF file read: /repo/spec.pdf (1.2KB)"},
                // Claude Code names no title, and a Responses file needs a name.
                {"type": "input_file", "filename": "document.pdf",
                 "file_data": "data:application/pdf;base64,JVBERi0="},
            ])
        );
        assert!(t.dropped.is_empty(), "{:?}", t.dropped);
    }

    #[test]
    fn a_pdf_in_a_tool_result_reaches_chat_beside_its_text() {
        let (out, dropped) = to_chat(&read_result(json!([
            {"type": "text", "text": "PDF file read: /repo/spec.pdf (1.2KB)"},
            {"type": "document", "source":
                {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}}])));
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[1]["role"], "tool");
        assert_eq!(
            messages[1]["content"],
            "PDF file read: /repo/spec.pdf (1.2KB)"
        );
        assert_eq!(messages[2]["role"], "user");
        assert_eq!(
            messages[2]["content"],
            json!([{"type": "file", "file":
                {"filename": "document.pdf", "file_data": "data:application/pdf;base64,JVBERi0="}}])
        );
        assert!(dropped.is_empty(), "{dropped:?}");
    }

    /// A PDF attached to the message itself, with the title it was given.
    #[test]
    fn a_pdf_survives_the_change_of_spelling() {
        let body = r#"{"messages":[{"role":"user","content":[
            {"type":"document","title":"spec.pdf","source":
                {"type":"base64","media_type":"application/pdf","data":"JVBERi0="}},
            {"type":"text","text":"summarize this"}]}]}"#;

        let t = anthropic_to_responses(body.as_bytes(), &openai("gpt-5.6-sol")).unwrap();
        assert_eq!(
            parse(&t)["input"][0]["content"],
            json!([
                {"type": "input_file", "filename": "spec.pdf",
                 "file_data": "data:application/pdf;base64,JVBERi0="},
                {"type": "input_text", "text": "summarize this"},
            ])
        );
        assert!(t.dropped.is_empty(), "{:?}", t.dropped);

        let (out, dropped) = to_chat(body);
        assert_eq!(
            out["messages"][0]["content"],
            json!([
                {"type": "text", "text": "summarize this"},
                {"type": "file", "file":
                    {"filename": "spec.pdf", "file_data": "data:application/pdf;base64,JVBERi0="}},
            ])
        );
        assert!(dropped.is_empty(), "{dropped:?}");

        let by_url = to_responses(
            r#"{"messages":[{"role":"user","content":[{"type":"document","source":
                {"type":"url","url":"https://example.com/spec.pdf"}}]}]}"#,
        );
        assert_eq!(
            by_url["input"][0]["content"],
            json!([{"type": "input_file", "file_url": "https://example.com/spec.pdf"}])
        );
    }

    /// What a wire has no shape for is left out and named, on both wires, in
    /// a result and in a message: a document in Anthropic's file store, one
    /// written out as text, bytes that are not a PDF -- the one kind a
    /// document carries as bytes, and a chat file part takes -- and on chat
    /// completions a URL.
    #[test]
    fn a_document_a_wire_cannot_carry_is_named() {
        // The source, and whether Responses carries it. Chat carries none.
        for (source, to_responses) in [
            (
                json!({"type": "url", "url": "https://example.com/spec.pdf"}),
                true,
            ),
            (json!({"type": "file", "file_id": "file_011abc"}), false),
            (
                json!({"type": "text", "media_type": "text/plain", "data": "hi"}),
                false,
            ),
            (
                json!({"type": "base64", "media_type": "text/plain", "data": "aGk="}),
                false,
            ),
        ] {
            let document = json!({"type": "document", "source": source});
            let body = json!({"messages": [
                {"role": "user", "content": [{"type": "text", "text": "see"}, document]},
                {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": [
                        {"type": "text", "text": "spec.pdf"}, document]}]}]})
            .to_string();
            let named = |dropped: &[String]| {
                ["document", "tool_result.document"]
                    .iter()
                    .all(|field| dropped.iter().any(|d| d == field))
            };

            let responses =
                anthropic_to_responses(body.as_bytes(), &openai("gpt-5.6-sol")).unwrap();
            let out = parse(&responses);
            let carried = if to_responses { 2 } else { 1 };
            let parts = |value: &Value| value.as_array().map_or(0, Vec::len);
            assert_eq!(parts(&out["input"][0]["content"]), carried, "{source}");
            assert_eq!(out["input"][0]["content"][0]["text"], "see", "{source}");
            if to_responses {
                assert_eq!(parts(&out["input"][2]["output"]), 2, "{source}");
            } else {
                assert_eq!(out["input"][2]["output"], "spec.pdf", "{source}");
            }
            assert_eq!(
                named(&responses.dropped),
                !to_responses,
                "{source}: {:?}",
                responses.dropped
            );

            let (out, dropped) = to_chat(&body);
            assert_eq!(out["messages"][0]["content"], "see", "{source}");
            assert_eq!(out["messages"][2]["content"], "spec.pdf", "{source}");
            assert!(named(&dropped), "{source}: {dropped:?}");
        }
    }

    #[test]
    fn nothing_is_persisted_at_the_provider() {
        let out = to_responses(r#"{"messages":[{"role":"user","content":"hi"}]}"#);
        assert_eq!(
            out["store"], false,
            "the gateway is what holds the conversation"
        );
    }

    fn encode_anthropic(events: &[&str]) -> String {
        encode_anthropic_from(openai("gpt-5.6-sol"), events)
    }

    fn encode_anthropic_from(upstream: Upstream, events: &[&str]) -> String {
        let model = upstream.model.clone();
        let mut enc = AnthropicEncoder::new(&model, "msg_test".into(), upstream);
        let mut out = Vec::new();
        for raw in events {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn a_responses_stream_becomes_anthropic_events() {
        let sse = encode_anthropic(&[
            r#"{"type":"response.created","response":{"id":"resp_1","model":"gpt-5.6-sol"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.output_text.delta","delta":"hel"}"#,
            r#"{"type":"response.output_text.delta","delta":"lo"}"#,
            r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed","usage":{
                "input_tokens":1000,"input_tokens_details":{"cached_tokens":900,"cache_write_tokens":40},
                "output_tokens":12}}}"#,
        ]);
        assert_eq!(
            events_in(&sse),
            vec![
                "message_start",
                "content_block_start",
                "content_block_delta",
                "content_block_delta",
                "content_block_stop",
                "message_delta",
                "message_stop",
            ]
        );
        let delta = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "message_delta")
            .unwrap();
        assert_eq!(delta["delta"]["stop_reason"], "end_turn");
        assert_eq!(
            delta["usage"]["input_tokens"], 60,
            "1000 total less 900 cached and 40 written"
        );
        assert_eq!(delta["usage"]["cache_read_input_tokens"], 900);
        assert_eq!(delta["usage"]["cache_creation_input_tokens"], 40);
        assert_eq!(delta["usage"]["output_tokens"], 12);
    }

    #[test]
    fn a_tool_call_reports_tool_use_as_the_stop_reason() {
        let sse = encode_anthropic(&[
            r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,
                "item":{"type":"function_call","call_id":"call_1","name":"ls"}}"#,
            r#"{"type":"response.function_call_arguments.delta","delta":"{\"path\":"}"#,
            r#"{"type":"response.function_call_arguments.delta","delta":"\"/\"}"}"#,
            r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2}}}"#,
        ]);
        let start = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "content_block_start")
            .unwrap();
        assert_eq!(start["content_block"]["type"], "tool_use");
        assert_eq!(start["content_block"]["id"], "call_1");
        assert_eq!(start["content_block"]["name"], "ls");

        let deltas: Vec<String> = payloads(&sse)
            .iter()
            .filter(|v| v["type"] == "content_block_delta")
            .map(|v| v["delta"]["partial_json"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(deltas.concat(), r#"{"path":"/"}"#);

        let delta = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "message_delta")
            .unwrap();
        assert_eq!(delta["delta"]["stop_reason"], "tool_use");
    }

    #[test]
    fn reasoning_items_leave_no_gap_in_the_block_indices() {
        // An item that is done with no ciphertext -- a host that returns none,
        // or only on `added` -- has nothing to carry, so it is skipped, and
        // skipping must not consume an index, or the client sees
        // content_block_start at 0 then 2.
        let sse = encode_anthropic(&[
            r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,
                "item":{"type":"reasoning","encrypted_content":"gAAAAAB"}}"#,
            r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning"}}"#,
            r#"{"type":"response.output_item.added","output_index":1,"item":{"type":"message"}}"#,
            r#"{"type":"response.output_text.delta","delta":"hi"}"#,
            r#"{"type":"response.output_item.done","output_index":1,"item":{"type":"message"}}"#,
            r#"{"type":"response.completed","response":{"status":"completed"}}"#,
        ]);
        assert!(
            !sse.contains("gAAAAAB"),
            "ciphertext must not reach an Anthropic client"
        );
        let indices: Vec<u64> = payloads(&sse)
            .iter()
            .filter(|v| v["type"] == "content_block_start")
            .map(|v| v["index"].as_u64().unwrap())
            .collect();
        assert_eq!(indices, vec![0], "the skipped item consumed no index");
    }

    // ---- reasoning, carried through the client and back ----

    /// Muse Wonder's item as Meta sent it on 2026-10-13, ciphertext shortened.
    /// Its id holds a colon, which is why the carrier is JSON and not a list.
    const MUSE_REASONING: &str = r#"{"encrypted_content":"Q-PaDgFpK9EUTAWBuey5","id":"rs_6ace93c5ed25f5308b784c8a:rs_01a136f13adc7383b818dc8cf1e6d19a","status":"completed","summary":[],"type":"reasoning"}"#;

    fn muse_wonder() -> Upstream {
        Upstream::new("meta", "muse-wonder-1.0")
    }

    /// A Muse turn as Claude Code keeps it: what the encoder streamed, folded
    /// into the one message Claude Code sends back as history.
    fn muse_turn(events: &[String]) -> Value {
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(muse_wonder(), &events);
        crate::fold::anthropic_message(sse.as_bytes()).expect("a whole message")["content"].clone()
    }

    fn reasoning_events(index: u32, item: &str) -> Vec<String> {
        vec![
            format!(
                r#"{{"type":"response.output_item.added","output_index":{index},
                    "item":{{"type":"reasoning","id":"rs_x","summary":[]}}}}"#
            ),
            format!(
                r#"{{"type":"response.output_item.done","output_index":{index},"item":{item}}}"#
            ),
        ]
    }

    fn call_events(index: u32, call_id: &str) -> Vec<String> {
        bash_call(index, call_id, "ls")
    }

    fn bash_call(index: u32, call_id: &str, command: &str) -> Vec<String> {
        vec![
            format!(
                r#"{{"type":"response.output_item.added","output_index":{index},
                    "item":{{"type":"function_call","call_id":"{call_id}","name":"Bash"}}}}"#
            ),
            format!(
                r#"{{"type":"response.function_call_arguments.delta","output_index":{index},
                    "delta":"{{\"command\":\"{command}\"}}"}}"#
            ),
            format!(
                r#"{{"type":"response.output_item.done","output_index":{index},
                    "item":{{"type":"function_call"}}}}"#
            ),
        ]
    }

    fn text_events(index: u32, text: &str) -> Vec<String> {
        vec![
            format!(
                r#"{{"type":"response.output_item.added","output_index":{index},
                    "item":{{"type":"message"}}}}"#
            ),
            format!(
                r#"{{"type":"response.output_text.delta","output_index":{index},"delta":"{text}"}}"#
            ),
            format!(
                r#"{{"type":"response.output_item.done","output_index":{index},
                    "item":{{"type":"message"}}}}"#
            ),
        ]
    }

    fn stream(parts: Vec<Vec<String>>) -> Vec<String> {
        let mut events =
            vec![r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#.to_string()];
        events.extend(parts.into_iter().flatten());
        events.push(r#"{"type":"response.completed","response":{"status":"completed"}}"#.into());
        events
    }

    /// The request Claude Code sends next: the turn, then the tool's result.
    fn next_request(turn: Value) -> String {
        json!({"messages": [
            {"role": "user", "content": "look"},
            {"role": "assistant", "content": turn},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "call_1", "content": "a"}]},
        ]})
        .to_string()
    }

    /// Meta and OpenAI return each reasoning item's ciphertext unasked, and
    /// read it back on a later call. Dropped, the model starts every call
    /// without its own earlier reasoning: Muse Wonder ran one grep 130 times in
    /// a row on 2026-10-13. The client keeps a thinking block's signature and
    /// returns it untouched, so the item travels there.
    #[test]
    fn a_reasoning_item_reaches_the_client_as_a_thinking_block() {
        let events = stream(vec![
            reasoning_events(0, MUSE_REASONING),
            call_events(1, "call_1"),
        ]);
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(muse_wonder(), &events);

        let starts: Vec<Value> = payloads(&sse)
            .into_iter()
            .filter(|v| v["type"] == "content_block_start")
            .collect();
        assert_eq!(starts.len(), 2, "{sse}");
        assert_eq!(starts[0]["index"], 0);
        assert_eq!(starts[0]["content_block"]["type"], "thinking");
        assert_eq!(starts[1]["index"], 1);
        assert_eq!(starts[1]["content_block"]["type"], "tool_use");

        let turn = crate::fold::anthropic_message(sse.as_bytes()).unwrap();
        let signature = turn["content"][0]["signature"].as_str().unwrap();
        let carried: Value =
            serde_json::from_str(signature.strip_prefix("tuneloop:responses:").unwrap()).unwrap();
        assert_eq!(carried["provider"], "meta");
        assert_eq!(carried["model"], "muse-wonder-1.0");
        assert_eq!(
            carried["item"],
            serde_json::from_str::<Value>(MUSE_REASONING).unwrap(),
            "the item exactly as the upstream returned it"
        );
        assert_eq!(turn["content"][0]["thinking"], "");
        assert_eq!(turn["stop_reason"], "tool_use");
    }

    #[test]
    fn carried_reasoning_goes_back_to_the_model_that_issued_it() {
        let turn = muse_turn(&stream(vec![
            reasoning_events(0, MUSE_REASONING),
            call_events(1, "call_1"),
        ]));
        let t = anthropic_to_responses(next_request(turn).as_bytes(), &muse_wonder()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let items = out["input"].as_array().unwrap();
        assert_eq!(items.len(), 4, "{items:?}");
        assert_eq!(
            items[1],
            serde_json::from_str::<Value>(MUSE_REASONING).unwrap()
        );
        assert_eq!(items[2]["type"], "function_call");
        assert_eq!(items[3]["type"], "function_call_output");
        assert!(
            !t.dropped.iter().any(|d| d == "thinking_blocks"),
            "{:?}",
            t.dropped
        );
    }

    /// Ciphertext is bound to the credential that produced it, and nothing
    /// says a sibling model reads it, so anywhere else it is left out -- as
    /// all reasoning was before -- rather than risk a refused request.
    #[test]
    fn carried_reasoning_is_shown_to_no_other_model_or_provider() {
        let turn = muse_turn(&stream(vec![
            reasoning_events(0, MUSE_REASONING),
            call_events(1, "call_1"),
        ]));
        let body = next_request(turn);
        for other in [
            Upstream::new("meta", "muse-spark-1.3"),
            Upstream::new("openai-platform", "muse-wonder-1.0"),
        ] {
            let t = anthropic_to_responses(body.as_bytes(), &other).unwrap();
            let text = String::from_utf8(t.body.clone()).unwrap();
            assert!(!text.contains("Q-PaDg"), "{other:?}: {text}");
            assert!(
                t.dropped.iter().any(|d| d == "thinking_blocks"),
                "{other:?}"
            );
        }
    }

    /// A reasoning item precedes what it led to, and a host may check that.
    /// The turn's text still goes first among its calls, as a preamble.
    #[test]
    fn carried_reasoning_keeps_its_place_in_the_turn() {
        let second = MUSE_REASONING.replace("rs_01a136f13adc", "rs_02b247f24bed");
        let turn = muse_turn(&stream(vec![
            reasoning_events(0, MUSE_REASONING),
            text_events(1, "Checking the config:"),
            reasoning_events(2, &second),
            call_events(3, "call_1"),
        ]));
        let t = anthropic_to_responses(next_request(turn).as_bytes(), &muse_wonder()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let shape: Vec<String> = out["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| {
                i["type"]
                    .as_str()
                    .or(i["role"].as_str())
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(
            shape,
            [
                "user",
                "reasoning",
                "assistant",
                "reasoning",
                "function_call",
                "function_call_output"
            ]
        );
        assert_eq!(out["input"][2]["phase"], "commentary");
        assert_eq!(
            out["input"][3],
            serde_json::from_str::<Value>(&second).unwrap()
        );
    }

    /// Anthropic verifies every signature it is sent and refuses ours, and a
    /// chat-completions host has no reasoning items at all. The block is
    /// stripped before the one and ignored by the other.
    #[test]
    fn carried_reasoning_reaches_no_other_wire() {
        let turn = muse_turn(&stream(vec![
            reasoning_events(0, MUSE_REASONING),
            call_events(1, "call_1"),
        ]));
        let body = next_request(turn);

        let stripped = crate::peek::strip_unverifiable_thinking(body.as_bytes())
            .expect("an Anthropic upstream is not sent the block");
        assert!(!String::from_utf8(stripped).unwrap().contains("Q-PaDg"));

        let chat = anthropic_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap();
        assert!(!String::from_utf8(chat.body).unwrap().contains("Q-PaDg"));
    }

    fn fireworks_glm() -> Upstream {
        Upstream::new("fireworks", "accounts/fireworks/models/glm-5p3")
    }

    /// A reasoning item streamed the way Fireworks streams one: readable
    /// summary parts, delta by delta, and no ciphertext anywhere.
    fn summary_events(index: u32, parts: &[&[&str]], done_item: &str) -> Vec<String> {
        let mut events = vec![format!(
            r#"{{"type":"response.output_item.added","output_index":{index},
                "item":{{"type":"reasoning","id":"rs_062a","status":"in_progress","summary":[]}}}}"#
        )];
        for (part, deltas) in parts.iter().enumerate() {
            events.push(format!(
                r#"{{"type":"response.reasoning_summary_part.added","item_id":"rs_062a",
                    "output_index":{index},"summary_index":{part},
                    "part":{{"type":"summary_text","text":""}}}}"#
            ));
            for delta in *deltas {
                events.push(format!(
                    r#"{{"type":"response.reasoning_summary_text.delta","item_id":"rs_062a",
                        "output_index":{index},"summary_index":{part},"delta":"{delta}"}}"#
                ));
            }
            events.push(format!(
                r#"{{"type":"response.reasoning_summary_part.done","item_id":"rs_062a",
                    "output_index":{index},"summary_index":{part}}}"#
            ));
        }
        events.push(format!(
            r#"{{"type":"response.output_item.done","output_index":{index},"item":{done_item}}}"#
        ));
        events
    }

    /// GLM 5.3 on Fireworks, 2026-10-12, with a second part added: its whole
    /// chain of thought, as summary text.
    const GLM_REASONING: &str = r#"{"type":"reasoning","id":"rs_062a","status":"completed","summary":[{"type":"summary_text","text":"Committed. Now summarize the fixes."},{"type":"summary_text","text":"Then stop."}]}"#;

    /// Readable reasoning is the model's to show, as the chat path already
    /// shows `reasoning_content`, and it goes back like ciphertext does: the
    /// item as returned, to the model that wrote it. Fireworks' GLM and
    /// DeepSeek sessions never had their reasoning back before.
    #[test]
    fn readable_reasoning_is_shown_and_carried() {
        let events = stream(vec![
            summary_events(
                0,
                &[
                    &["Committed. ", "Now summarize ", "the fixes."],
                    &["Then stop."],
                ],
                GLM_REASONING,
            ),
            call_events(1, "call_1"),
        ]);
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(fireworks_glm(), &events);

        let shown: String = payloads(&sse)
            .iter()
            .filter(|v| {
                v["type"] == "content_block_delta" && v["delta"]["type"] == "thinking_delta"
            })
            .map(|v| v["delta"]["thinking"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(shown, "Committed. Now summarize the fixes.\n\nThen stop.");

        let turn = crate::fold::anthropic_message(sse.as_bytes()).unwrap()["content"].clone();
        assert_eq!(turn[0]["type"], "thinking");
        assert_eq!(turn[0]["thinking"], shown.as_str());
        assert_eq!(turn[1]["type"], "tool_use");

        let t = anthropic_to_responses(next_request(turn).as_bytes(), &fireworks_glm()).unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        assert_eq!(
            out["input"][1],
            serde_json::from_str::<Value>(GLM_REASONING).unwrap(),
            "the item exactly as Fireworks returned it"
        );
        assert_eq!(out["input"][2]["type"], "function_call");
    }

    /// A host that sends no summary deltas still finishes the item with its
    /// text, and that is shown rather than lost.
    #[test]
    fn readable_reasoning_sent_only_whole_is_still_shown() {
        let events = stream(vec![
            vec![format!(
                r#"{{"type":"response.output_item.done","output_index":0,"item":{GLM_REASONING}}}"#
            )],
            call_events(1, "call_1"),
        ]);
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(fireworks_glm(), &events);
        let turn = crate::fold::anthropic_message(sse.as_bytes()).unwrap()["content"].clone();
        assert_eq!(turn[0]["type"], "thinking");
        assert_eq!(
            turn[0]["thinking"],
            "Committed. Now summarize the fixes.\n\nThen stop."
        );
        assert!(turn[0]["signature"]
            .as_str()
            .unwrap()
            .starts_with("tuneloop:responses:"));
    }

    // ---- output items that overlap ----
    //
    // A Responses stream may open an item before the one ahead of it is done.
    // Fireworks does it on every turn with more than one item: it streams each
    // item's content in order and sends all the `done` events at the end.
    // Meta does it with parallel calls. Anthropic streams one block at a time,
    // and Claude Code keeps the last block it saw at an index, so overlapping
    // items that shared one cost GLM 5.3 every reasoning item, preamble and
    // all but the last parallel call on 2026-10-14.

    /// Anthropic's order: each block starts after the one before it stopped,
    /// numbered from 0, and every block that starts stops.
    fn assert_one_block_at_a_time(sse: &str) {
        let mut open: Option<u64> = None;
        let mut next = 0;
        for v in payloads(sse) {
            let index = v["index"].as_u64();
            match v["type"].as_str().unwrap_or("") {
                "content_block_start" => {
                    assert_eq!(open, None, "block {index:?} started inside another\n{sse}");
                    assert_eq!(index, Some(next), "{sse}");
                    open = index;
                    next += 1;
                }
                "content_block_delta" => assert_eq!(index, open, "{sse}"),
                "content_block_stop" => {
                    assert_eq!(index, open, "{sse}");
                    open = None;
                }
                _ => {}
            }
        }
        assert_eq!(open, None, "a block never stopped\n{sse}");
    }

    /// The events of `items`, each one's content in turn and then every
    /// `done` together, the way Fireworks streams them.
    fn dones_last(items: Vec<Vec<String>>) -> Vec<String> {
        let mut dones = Vec::new();
        let mut events = Vec::new();
        for mut item in items {
            dones.push(item.pop().expect("an item ends with its done"));
            events.extend(item);
        }
        events.extend(dones);
        stream(vec![events])
    }

    fn fireworks_turn(events: &[String]) -> (String, Value) {
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(fireworks_glm(), &events);
        let turn = crate::fold::anthropic_message(sse.as_bytes()).unwrap()["content"].clone();
        (sse, turn)
    }

    #[test]
    fn reasoning_still_open_when_the_call_starts_is_carried() {
        let (sse, turn) = fireworks_turn(&dones_last(vec![
            summary_events(
                0,
                &[
                    &["Committed. ", "Now summarize ", "the fixes."],
                    &["Then stop."],
                ],
                GLM_REASONING,
            ),
            call_events(1, "call_1"),
        ]));
        assert_one_block_at_a_time(&sse);
        assert_eq!(turn.as_array().unwrap().len(), 2, "{turn}");
        assert_eq!(
            turn[0]["thinking"],
            "Committed. Now summarize the fixes.\n\nThen stop."
        );
        let signature = turn[0]["signature"].as_str().unwrap();
        let carried: Value =
            serde_json::from_str(signature.strip_prefix("tuneloop:responses:").unwrap()).unwrap();
        assert_eq!(
            carried["item"],
            serde_json::from_str::<Value>(GLM_REASONING).unwrap()
        );
        assert_eq!(turn[1]["type"], "tool_use");
        assert_eq!(turn[1]["input"], json!({"command": "ls"}));
    }

    #[test]
    fn a_preamble_still_open_when_the_call_starts_is_kept() {
        let (sse, turn) = fireworks_turn(&dones_last(vec![
            text_events(0, "Checking the config:"),
            call_events(1, "call_1"),
        ]));
        assert_one_block_at_a_time(&sse);
        assert_eq!(turn.as_array().unwrap().len(), 2, "{turn}");
        assert_eq!(turn[0]["text"], "Checking the config:");
        assert_eq!(turn[1]["input"], json!({"command": "ls"}));
    }

    /// Meta, 2026-10-14: the second of two parallel calls opened before the
    /// first was done. Only the second ran, and the model asked for the pair
    /// again on the next turn.
    #[test]
    fn parallel_calls_opened_together_are_both_kept() {
        let mut first = bash_call(0, "call_1", "cat a");
        let mut second = bash_call(1, "call_2", "cat b");
        let (first_done, second_done) = (first.pop().unwrap(), second.pop().unwrap());
        let events = stream(vec![first, second, vec![first_done, second_done]]);
        let events: Vec<&str> = events.iter().map(String::as_str).collect();
        let sse = encode_anthropic_from(muse_wonder(), &events);
        assert_one_block_at_a_time(&sse);

        let turn = crate::fold::anthropic_message(sse.as_bytes()).unwrap()["content"].clone();
        assert_eq!(turn.as_array().unwrap().len(), 2, "{turn}");
        assert_eq!(turn[0]["id"], "call_1");
        assert_eq!(turn[0]["input"], json!({"command": "cat a"}));
        assert_eq!(turn[1]["id"], "call_2");
        assert_eq!(turn[1]["input"], json!({"command": "cat b"}));
    }

    /// GLM 5.3, 2026-10-14: reasoning, a preamble and two reads, all four open
    /// before the first was done. The client kept the second read alone.
    #[test]
    fn every_overlapping_item_is_kept_in_order() {
        let (sse, turn) = fireworks_turn(&dones_last(vec![
            summary_events(0, &[&["Read both."]], GLM_REASONING),
            text_events(1, "Reading the two files."),
            bash_call(2, "call_1", "cat a"),
            bash_call(3, "call_2", "cat b"),
        ]));
        assert_one_block_at_a_time(&sse);
        let kinds: Vec<&str> = turn
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["type"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["thinking", "text", "tool_use", "tool_use"]);
        assert_eq!(turn[0]["thinking"], "Read both.");
        assert!(turn[0]["signature"]
            .as_str()
            .unwrap()
            .starts_with("tuneloop:responses:"));
        assert_eq!(turn[1]["text"], "Reading the two files.");
        assert_eq!(turn[2]["input"], json!({"command": "cat a"}));
        assert_eq!(turn[3]["input"], json!({"command": "cat b"}));
    }

    #[test]
    fn hitting_the_ceiling_maps_to_the_anthropic_stop_reason() {
        let sse = encode_anthropic(&[
            r#"{"type":"response.created","response":{"id":"r","model":"m"}}"#,
            r#"{"type":"response.incomplete","response":{"status":"incomplete",
                "incomplete_details":{"reason":"max_output_tokens"},
                "usage":{"input_tokens":9,"output_tokens":3}}}"#,
        ]);
        let delta = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "message_delta")
            .unwrap();
        assert_eq!(delta["delta"]["stop_reason"], "max_tokens");
    }

    #[test]
    fn the_anthropic_stream_cannot_finish_twice() {
        let mut enc = AnthropicEncoder::new("m", "msg_x".into(), openai("m"));
        let done: Value = serde_json::from_str(
            r#"{"type":"response.completed","response":{"status":"completed"}}"#,
        )
        .unwrap();
        assert!(!enc.push(&done).is_empty());
        assert!(enc.finish().is_empty());
    }

    // ---- a Responses stream that fails is not a turn that ended ----

    fn anthropic_encoder(events: &[&str]) -> (String, AnthropicEncoder) {
        let mut enc =
            AnthropicEncoder::new("qwen3.8-max", "msg_test".into(), openai("qwen3.8-max"));
        let mut out = Vec::new();
        for raw in events {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        (String::from_utf8(out).unwrap(), enc)
    }

    /// The 2026-09-25 incident as Fireworks actually sent it: Qwen reasoned,
    /// then the provider lost its own backend and said so with
    /// `response.failed`. Reasoning is dropped on this path, so the client saw
    /// nothing but an `end_turn` and opencode exited mid-task.
    #[test]
    fn a_failed_responses_stream_is_an_error_not_end_turn() {
        let (sse, enc) = anthropic_encoder(&[
            r#"{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}"#,
            r#"{"type":"response.in_progress","response":{"id":"resp_1","status":"in_progress"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning"}}"#,
            r#"{"type":"response.reasoning_summary_text.delta","delta":"Next I will read"}"#,
            r#"{"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{
                "type":"server_error","code":"server_error",
                "message":"Response payload is not completed. ConnectionResetError(104, 'Connection reset by peer')"}}}"#,
        ]);
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(!sse.contains("event: message_delta"), "{sse}");
        assert!(!sse.contains("event: message_stop"), "{sse}");
        assert!(sse.contains("event: error"), "{sse}");
        assert!(
            sse.contains("Connection reset by peer"),
            "the upstream's own message: {sse}"
        );
        assert!(
            sse.contains(r#""type":"overloaded_error""#),
            "a kind clients retry: {sse}"
        );
        assert_eq!(enc.failure().unwrap().error_kind, "upstream_stream_error");
    }

    /// The type decides whether a client retries, so it follows the upstream's
    /// own classification. The first is what Claude Code met on 2026-09-23.
    #[test]
    fn a_failed_responses_stream_keeps_its_kind() {
        let kind = |error: &str| {
            let failed = format!(
                r#"{{"type":"response.failed","response":{{"status":"failed","error":{error}}}}}"#
            );
            let (_, enc) = anthropic_encoder(&[&failed]);
            enc.failure().unwrap().kind
        };
        assert_eq!(
            kind(
                r#"{"type":"invalid_request_error","code":"invalid_request_error","message":"jinja template rendering failed. System message must be at the beginning."}"#
            ),
            "invalid_request_error"
        );
        assert_eq!(
            kind(r#"{"code":"rate_limit_exceeded","message":"slow down"}"#),
            "rate_limit_error"
        );
        assert_eq!(
            kind(r#"{"code":"server_error","message":"x"}"#),
            "overloaded_error"
        );
    }

    /// A `response.failed` with no error object is still a failure.
    #[test]
    fn a_failed_responses_stream_without_an_error_object_is_still_an_error() {
        let (sse, enc) =
            anthropic_encoder(&[r#"{"type":"response.failed","response":{"status":"failed"}}"#]);
        assert!(sse.contains("event: error"), "{sse}");
        assert!(!sse.contains("end_turn"), "{sse}");
        assert_eq!(enc.failure().unwrap().error_kind, "upstream_stream_error");
    }

    /// The Responses stream's own `error` event carries its fields at the top
    /// level. It used to be ignored; nothing after it may reach the client.
    #[test]
    fn a_responses_error_event_is_passed_on_and_ends_the_stream() {
        let (sse, enc) = anthropic_encoder(&[
            r#"{"type":"response.created","response":{"id":"r","status":"in_progress"}}"#,
            r#"{"type":"error","code":"rate_limit_exceeded","message":"slow down","param":null}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}"#,
            r#"{"type":"response.output_text.delta","delta":"late"}"#,
            r#"{"type":"response.failed","response":{"status":"failed","error":{"message":"second"}}}"#,
        ]);
        assert!(sse.contains("slow down"), "{sse}");
        assert!(
            !sse.contains("late") && !sse.contains("second"),
            "nothing after the first failure: {sse}"
        );
        assert_eq!(sse.matches("event: error").count(), 1, "{sse}");
        assert_eq!(enc.failure().unwrap().kind, "rate_limit_error");
    }

    /// The other shape on prod: Qwen reasons for minutes and the stream simply
    /// stops, with no terminal event at all.
    #[test]
    fn a_responses_stream_cut_off_before_a_terminal_event_is_an_error() {
        let (sse, enc) = anthropic_encoder(&[
            r#"{"type":"response.created","response":{"id":"r","status":"in_progress"}}"#,
            r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"bash"}}"#,
            r#"{"type":"response.function_call_arguments.delta","delta":"{\"comm"}"#,
        ]);
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(
            !sse.contains(r#""stop_reason":"tool_use""#),
            "half a call is not a call: {sse}"
        );
        assert!(!sse.contains("event: message_stop"), "{sse}");
        assert!(sse.contains("event: error"), "{sse}");
        assert!(sse.contains(r#""type":"overloaded_error""#), "{sse}");
        assert!(
            sse.contains("connection lost"),
            "the phrase opencode retries on: {sse}"
        );
        assert_eq!(
            enc.failure().unwrap().error_kind,
            "upstream_stream_truncated"
        );
    }

    #[test]
    fn a_responses_stream_with_no_events_is_an_error_too() {
        let (sse, enc) = anthropic_encoder(&[]);
        assert!(sse.contains("event: error"), "{sse}");
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(enc.failure().is_some());
    }

    /// A stream that answered, or stopped at the ceiling, reports no failure.
    #[test]
    fn a_finished_responses_stream_reports_no_failure() {
        for terminal in [
            r#"{"type":"response.completed","response":{"status":"completed"}}"#,
            r#"{"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}"#,
        ] {
            let (sse, enc) = anthropic_encoder(&[
                r#"{"type":"response.created","response":{"id":"r","status":"in_progress"}}"#,
                terminal,
            ]);
            assert!(sse.contains("event: message_stop"), "{sse}");
            assert!(!sse.contains("event: error"), "{sse}");
            assert!(enc.failure().is_none());
        }
    }

    /// Health judges an in-stream failure by the status it would have had
    /// before the stream started, which is not always what the client is told:
    /// a `server_error` is retried as `overloaded_error` but counts as a 500.
    #[test]
    fn a_failure_carries_the_status_it_would_have_had_before_the_stream() {
        let chat = |chunks: &[&str]| {
            let (_, enc) = chat_encoder(chunks);
            let failure = enc.failure().unwrap();
            (failure.kind, failure.status)
        };
        let responses = |events: &[&str]| {
            let (_, enc) = anthropic_encoder(events);
            let failure = enc.failure().unwrap();
            (failure.kind, failure.status)
        };
        assert_eq!(
            chat(&[r#"{"error":{"message":"slow down","code":429}}"#]),
            ("rate_limit_error", 429)
        );
        assert_eq!(
            chat(&[r#"{"error":{"message":"model is overloaded"}}"#]),
            ("overloaded_error", 503)
        );
        assert_eq!(
            chat(&[r#"{"error":{"message":"bad","type":"invalid_request_error"}}"#]),
            ("invalid_request_error", 400)
        );
        assert_eq!(
            chat(&[r#"{"error":{"message":"The server had an error","code":500}}"#]),
            ("overloaded_error", 500)
        );
        assert_eq!(
            chat(&[r#"{"choices":[{"finish_reason":"error","delta":{}}]}"#]),
            ("overloaded_error", 500)
        );
        assert_eq!(
            chat(&[r#"{"choices":[{"delta":{"content":"partial"}}]}"#]),
            ("overloaded_error", 502),
            "a lost connection is the 502 the gateway gives when it cannot reach one"
        );
        // Fireworks, 2026-09-25: a rate limit typed as a bad request. The
        // message is the truth, and it is not the request's fault.
        assert_eq!(
            responses(&[
                r#"{"type":"response.failed","response":{"status":"failed","error":{"type":"invalid_request_error","code":"invalid_request_error","message":"rate limit exceeded, please try again later"}}}"#
            ]),
            ("rate_limit_error", 429)
        );
        assert_eq!(
            responses(&[
                r#"{"type":"response.failed","response":{"status":"failed","error":{"type":"server_error","code":"server_error","message":"Connection reset by peer"}}}"#
            ]),
            ("overloaded_error", 500)
        );
        assert_eq!(
            responses(&[r#"{"type":"response.failed","response":{"status":"failed"}}"#]),
            ("overloaded_error", 500)
        );
        assert_eq!(
            responses(&[r#"{"type":"response.created","response":{"id":"r"}}"#]),
            ("overloaded_error", 502)
        );
    }

    /// The gateway asks the `Encoder`, not the concrete type, whether the
    /// stream failed; that is what puts `error_kind` on the record.
    #[test]
    fn the_encoder_reports_a_failed_responses_stream() {
        let mut enc = Encoder::for_conversion(
            Translation::new(Wire::AnthropicMessages, Wire::OpenaiResponses),
            "m",
            "x".into(),
            0,
            &ClientTools::default(),
            &openai("m"),
        )
        .unwrap();
        enc.push(
            &serde_json::from_str::<Value>(
                r#"{"type":"response.failed","response":{"status":"failed"}}"#,
            )
            .unwrap(),
        );
        assert_eq!(enc.failure().unwrap().error_kind, "upstream_stream_error");
    }

    /// A direction is a pair, not a destination.
    ///
    /// Dispatching on the target alone is sound only while each target has one
    /// possible source. A third wire breaks that, and it breaks silently: a
    /// chat-completions body handed to the Responses reader yields a
    /// plausible-looking Anthropic request rather than an error, and the fault
    /// then looks like a translation bug rather than a routing one.
    #[test]
    fn a_pair_with_no_adapter_is_refused_rather_than_mis_dispatched() {
        let body = br#"{"model":"m","messages":[{"role":"user","content":"hi"}]}"#;
        let result = request(
            body,
            Translation::new(Wire::OpenaiChatCompletions, Wire::AnthropicMessages),
            &openai("m"),
        );
        assert!(
            matches!(result, Err(TranslateError::Unsupported { .. })),
            "a pair with no adapter must error rather than fall through to the Responses reader"
        );
    }

    /// Same argument for the response half: which encoder to build is a fact
    /// about the pair, and inferring it from the target is the same latent bug.
    #[test]
    fn the_encoder_is_chosen_by_the_pair_not_the_target() {
        let enc = |from, to| {
            Encoder::for_conversion(
                Translation::new(from, to),
                "m",
                "x".into(),
                0,
                &ClientTools::default(),
                &openai("m"),
            )
        };

        assert!(matches!(
            enc(Wire::OpenaiResponses, Wire::AnthropicMessages),
            Some(Encoder::ToResponses(_))
        ));
        assert!(matches!(
            enc(Wire::AnthropicMessages, Wire::OpenaiResponses),
            Some(Encoder::ToAnthropic(_))
        ));
        assert!(
            enc(Wire::OpenaiChatCompletions, Wire::AnthropicMessages).is_none(),
            "no adapter for this pair yet, so there is no encoder to build"
        );
    }

    #[test]
    fn every_conversion_is_registered_and_no_others() {
        assert!(adapter_exists(
            Wire::OpenaiResponses,
            Wire::AnthropicMessages
        ));
        assert!(adapter_exists(
            Wire::AnthropicMessages,
            Wire::OpenaiResponses
        ));
        assert!(adapter_exists(
            Wire::AnthropicMessages,
            Wire::OpenaiChatCompletions
        ));
        // The reverse has no caller: no client we serve speaks
        // chat-completions, since Codex dropped it in v0.153.4.
        assert!(!adapter_exists(
            Wire::OpenaiChatCompletions,
            Wire::AnthropicMessages
        ));
        assert!(adapter_exists(
            Wire::OpenaiResponses,
            Wire::OpenaiChatCompletions
        ));
        assert_eq!(upstream_path(Wire::AnthropicMessages), "/v1/messages");
        assert_eq!(upstream_path(Wire::OpenaiResponses), "/v1/responses");
        assert_eq!(
            upstream_path(Wire::OpenaiChatCompletions),
            "/v1/chat/completions"
        );
    }

    // ---- Anthropic -> chat completions ----

    const CC_TURN: &str = r#"{
        "model": "ours", "max_tokens": 100, "stream": true,
        "system": [{"type":"text","text":"You are Claude Code.","cache_control":{"type":"ephemeral"}}],
        "tools": [{"name":"Bash","description":"Run a command","input_schema":{"type":"object"}}],
        "messages": [
          {"role":"user","content":[{"type":"text","text":"List files."}]},
          {"role":"assistant","content":[
            {"type":"thinking","thinking":"I should run ls.","signature":"sig"},
            {"type":"text","text":"Running it."},
            {"type":"tool_use","id":"toolu_01","name":"Bash","input":{"command":"ls"}}]},
          {"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01","content":"a.txt"}]}
        ]}"#;

    fn to_chat(body: &str) -> (Value, Vec<String>) {
        let out = anthropic_to_chat_completions(body.as_bytes(), "glm-5.3")
            .expect("a well-formed Anthropic request must convert");
        (serde_json::from_slice(&out.body).unwrap(), out.dropped)
    }

    #[test]
    fn the_system_prompt_becomes_a_leading_message() {
        let (out, _) = to_chat(CC_TURN);
        let messages = out["messages"].as_array().unwrap();
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "You are Claude Code.");
        assert_eq!(out["model"], "glm-5.3", "the upstream's own name, not ours");
    }

    #[test]
    fn a_tool_use_block_becomes_a_tool_call_carrying_arguments_as_a_string() {
        let (out, _) = to_chat(CC_TURN);
        let assistant = out["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "assistant")
            .expect("an assistant message");
        let call = &assistant["tool_calls"][0];
        assert_eq!(call["id"], "toolu_01");
        assert_eq!(call["type"], "function");
        assert_eq!(call["function"]["name"], "Bash");
        assert_eq!(
            call["function"]["arguments"], "{\"command\":\"ls\"}",
            "chat-completions carries arguments as a JSON string, not an object"
        );
        assert_eq!(assistant["content"], "Running it.");
    }

    #[test]
    fn a_nul_escape_reaches_a_chat_upstream_spelled_out() {
        let (out, _) = to_chat(NUL_PATTERN_TOOL);
        assert_eq!(
            out["tools"][0]["function"]["parameters"]["properties"]["file_paths"]["items"]
                ["pattern"],
            r"^[^\x00]*$"
        );
    }

    /// Chat completions has no tool search, so a search's references reach the
    /// model as the text Claude Code's search tool promises it: each named
    /// tool's definition, in a `<functions>` block. Read as text, a reference
    /// was nothing at all, and the result arrived empty.
    #[test]
    fn a_tool_search_reaches_a_chat_upstream_as_the_definitions_it_loaded() {
        let (out, _) = to_chat(CC_TOOL_SEARCH);
        let result = out["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "tool")
            .expect("the search's result");
        let declared = |name: &str| {
            let tool = &out["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["function"]["name"] == name)
                .unwrap()["function"];
            serde_json::to_string(&json!({"description": tool["description"],
                "name": name, "parameters": tool["parameters"]}))
            .unwrap()
        };
        assert_eq!(
            result["content"],
            format!(
                "<functions>\n<function>{}</function>\n<function>{}</function>\n</functions>",
                declared("NotebookEdit"),
                declared("Bash")
            )
        );
    }

    /// Anthropic puts tool results in a *user* message; chat-completions wants
    /// them as their own `role: "tool"` messages, following the assistant turn
    /// that called them.
    #[test]
    fn a_tool_result_becomes_its_own_tool_message() {
        let (out, _) = to_chat(CC_TURN);
        let messages = out["messages"].as_array().unwrap();
        let last = messages.last().unwrap();
        assert_eq!(last["role"], "tool");
        assert_eq!(last["tool_call_id"], "toolu_01");
        assert_eq!(last["content"], "a.txt");

        let roles: Vec<&str> = messages
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();
        let assistant = roles.iter().position(|r| *r == "assistant").unwrap();
        let tool = roles.iter().position(|r| *r == "tool").unwrap();
        assert!(tool > assistant, "a tool result cannot precede its call");
    }

    /// Not fidelity -- correctness. DeepSeek V4 in thinking mode answers 400 on
    /// the next tool-calling turn when an assistant message is replayed without
    /// the reasoning it produced, and Claude Code enables thinking.
    #[test]
    fn thinking_blocks_are_replayed_as_reasoning_content() {
        let (out, dropped) = to_chat(CC_TURN);
        let assistant = out["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "assistant")
            .unwrap()
            .clone();
        assert_eq!(assistant["reasoning_content"], "I should run ls.");
        assert!(
            !dropped.iter().any(|d| d == "thinking_blocks"),
            "thinking is carried here, not dropped"
        );
    }

    /// Without `stream_options`, an OpenAI-compatible stream carries no usage
    /// at all, and every turn on this path would record `UsageAbsent`.
    #[test]
    fn a_streamed_request_asks_for_usage() {
        let (out, _) = to_chat(CC_TURN);
        assert_eq!(out["stream"], true);
        assert_eq!(out["stream_options"]["include_usage"], true);
        assert_eq!(out["max_tokens"], 100);
    }

    /// Claude Code's fallback when a stream fails is the same request with
    /// `stream: false`. The upstream streams anyway -- only a stream is read
    /// back, and the gateway folds it into the one body the client asked for --
    /// but `stream` on the result still says what the client asked.
    #[test]
    fn a_request_that_will_not_stream_still_streams_upstream() {
        for body in [
            r#"{"model":"m","max_tokens":100,"stream":false,
                "messages":[{"role":"user","content":"hi"}]}"#,
            r#"{"model":"m","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}"#,
        ] {
            let chat = anthropic_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap();
            let sent: Value = serde_json::from_slice(&chat.body).unwrap();
            assert_eq!(sent["stream"], true, "{body}");
            assert_eq!(sent["stream_options"]["include_usage"], true, "{body}");
            assert!(!chat.stream, "the client did not ask to stream: {body}");

            let responses =
                anthropic_to_responses(body.as_bytes(), &openai("gpt-5.6-sol")).unwrap();
            let sent: Value = serde_json::from_slice(&responses.body).unwrap();
            assert_eq!(sent["stream"], true, "{body}");
            assert!(
                !responses.stream,
                "the client did not ask to stream: {body}"
            );
        }
    }

    #[test]
    fn cache_control_is_dropped_and_said_so() {
        let (_, dropped) = to_chat(CC_TURN);
        assert!(dropped.iter().any(|d| d == "cache_control"), "{dropped:?}");
    }

    // ---- prompt caching on a converted Anthropic request ----

    const CODEX_TURN: &str = r#"{"instructions":"be brief","input":[
        {"role":"user","content":[{"type":"input_text","text":"hello"}]},
        {"role":"assistant","content":[{"type":"output_text","text":"hi"}]},
        {"role":"user","content":[{"type":"input_text","text":"again"}]}]}"#;

    fn breakpoints(value: &Value) -> usize {
        let in_blocks = |blocks: Option<&Vec<Value>>| {
            blocks.map_or(0, |b| {
                b.iter()
                    .filter(|x| x.get("cache_control").is_some())
                    .count()
            })
        };
        let mut total = in_blocks(value.get("system").and_then(Value::as_array));
        for message in value["messages"].as_array().into_iter().flatten() {
            total += in_blocks(message.get("content").and_then(Value::as_array));
        }
        total
    }

    /// Anthropic caches nothing unless the request says where to, and a
    /// Responses client has no breakpoints to carry -- OpenAI caches on its
    /// own. Convert naively and every turn pays full input price, with nothing
    /// erroring and the capture faithfully recording the larger bill.
    #[test]
    fn a_converted_request_asks_anthropic_to_cache() {
        let out = responses_to_anthropic(CODEX_TURN.as_bytes(), "claude-opus-5").unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();

        assert_eq!(
            value["system"][0]["cache_control"]["type"], "ephemeral",
            "the system prompt is the prefix every turn reuses: {value}"
        );
        let last = value["messages"].as_array().unwrap().last().unwrap();
        let block = last["content"].as_array().unwrap().last().unwrap();
        assert_eq!(
            block["cache_control"]["type"], "ephemeral",
            "and the conversation so far is what the *next* turn reuses: {value}"
        );
    }

    /// Anthropic allows four. Going over is a 400, so spare capacity is what
    /// gets used -- client breakpoints are counted first and never rewritten.
    #[test]
    fn injected_breakpoints_stay_within_anthropics_capacity() {
        let out = responses_to_anthropic(CODEX_TURN.as_bytes(), "claude-opus-5").unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert!(breakpoints(&value) <= 4, "{}", breakpoints(&value));
        assert_eq!(breakpoints(&value), 2, "one on system, one on the tail");
    }

    /// A turn with nothing to cache must not grow a breakpoint out of nothing.
    #[test]
    fn an_empty_conversation_gets_no_breakpoints() {
        let out = responses_to_anthropic(br#"{"input":[]}"#, "claude-opus-5").unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(breakpoints(&value), 0, "{value}");
    }

    /// Codex declares its tools at the **top level** of the request. An older
    /// shape nested them in an `additional_tools` input item, and the check
    /// script's fixture used that one -- so the script stayed green while every
    /// real Codex turn went upstream with no tools at all. The model then
    /// described the call it wanted in prose, the turn ended with `end_turn`,
    /// and nothing ran.
    ///
    /// Note the tools carry no `type` field. Codex 0.153.4 sends them bare.
    #[test]
    fn top_level_tools_reach_the_upstream() {
        let out = responses_to_anthropic(
            br#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}],
                 "tools":[{"name":"exec_command","description":"Run a command",
                           "parameters":{"type":"object",
                                         "properties":{"cmd":{"type":"string"}}}}]}"#,
            "claude-sonnet-5",
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        let tools = value["tools"].as_array().expect("tools must survive");
        assert_eq!(tools.len(), 1, "{value}");
        assert_eq!(tools[0]["name"], "exec_command");
        assert_eq!(
            tools[0]["input_schema"]["properties"]["cmd"]["type"], "string",
            "the schema moves to input_schema intact"
        );
    }

    /// Both shapes at once, because a request may carry either or both.
    #[test]
    fn nested_and_top_level_tools_are_both_collected() {
        let out = responses_to_anthropic(
            br#"{"tools":[{"name":"top","parameters":{"type":"object"}}],
                 "input":[{"type":"additional_tools","role":"developer",
                           "tools":[{"name":"grouped","tools":[
                               {"name":"nested","parameters":{"type":"object"}}]}]}]}"#,
            "claude-sonnet-5",
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        let names: Vec<&str> = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"top"), "{names:?}");
        assert!(names.contains(&"nested"), "{names:?}");
    }

    // ---- function vs custom tool calls on the way back ----

    fn responses_sse(custom: &[String], events: &[&str]) -> String {
        let tools = ClientTools {
            freeform: custom.to_vec(),
            ..ClientTools::default()
        };
        let mut enc = ResponsesEncoder::new("claude-sonnet-5", "resp_x".into(), 0, &tools);
        let mut out = Vec::new();
        for raw in events {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        String::from_utf8(out).unwrap()
    }

    const TOOL_CALL: [&str; 3] = [
        r#"{"type":"content_block_start","index":0,
            "content_block":{"type":"tool_use","id":"toolu_1","name":"exec_command","input":{}}}"#,
        r#"{"type":"content_block_delta","index":0,
            "delta":{"type":"input_json_delta","partial_json":"{\"cmd\":\"ls\"}"}}"#,
        r#"{"type":"content_block_stop","index":0}"#,
    ];

    /// Codex declares `exec_command` as an ordinary function tool, so the call
    /// has to come back as a `function_call` carrying `arguments`. Returning a
    /// `custom_tool_call` hands it a freeform string where it expects declared
    /// parameters -- which it reports as a call with the wrong parameter name.
    #[test]
    fn a_function_tool_comes_back_as_a_function_call() {
        let sse = responses_sse(&[], &TOOL_CALL);
        assert!(sse.contains(r#""type":"function_call""#), "{sse}");
        assert!(
            sse.contains("response.function_call_arguments.done"),
            "{sse}"
        );
        assert!(
            sse.contains(r#"{\"cmd\":\"ls\"}"#),
            "arguments ride as the JSON string, unwrapped by nobody: {sse}"
        );
        assert!(!sse.contains("custom_tool_call"), "{sse}");
    }

    /// A tool the request declared custom keeps the freeform shape, and the
    /// one-field wrapper the request-side conversion put around it is unwrapped
    /// again here.
    #[test]
    fn a_declared_custom_tool_still_comes_back_as_one() {
        let custom = vec!["exec".to_string()];
        let sse = responses_sse(
            &custom,
            &[
                r#"{"type":"content_block_start","index":0,
                    "content_block":{"type":"tool_use","id":"toolu_1","name":"exec","input":{}}}"#,
                r#"{"type":"content_block_delta","index":0,
                    "delta":{"type":"input_json_delta","partial_json":"{\"code\":\"await tools.x()\"}"}}"#,
                r#"{"type":"content_block_stop","index":0}"#,
            ],
        );
        assert!(sse.contains("custom_tool_call"), "{sse}");
        assert!(sse.contains("await tools.x()"), "{sse}");
        assert!(!sse.contains(r#""type":"function_call""#), "{sse}");
    }

    /// The same tool over chat completions, whose field is not named as the
    /// Messages one is. Answered in the field the request declared, the call
    /// must reach the client as the bare text: Codex refuses a patch that is
    /// still in its wrapper, and the model then copies the wrapper from its
    /// history, one layer deeper each time.
    #[test]
    fn a_custom_tool_comes_back_bare_over_chat_completions() {
        let request = |input: Value| {
            let body = json!({
                "model": "m",
                "input": input,
                "tools": [{"type": "custom", "name": "apply_patch", "description": "d"}],
            });
            responses_to_chat_completions(body.to_string().as_bytes(), "m").unwrap()
        };
        let asked = request(json!("hi"));
        let body: Value = serde_json::from_slice(&asked.body).unwrap();
        let field = body
            .pointer("/tools/0/function/parameters/required/0")
            .and_then(Value::as_str)
            .unwrap()
            .to_string();

        let patch = "*** Begin Patch\n*** End Patch";
        let arguments = json!({ field: patch }).to_string();
        let mut enc = ResponsesEncoder::new("m", "resp_x".into(), 0, &asked.client_tools);
        let mut out = enc.push_chat(&json!({"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "id": "c", "function": {"name": "apply_patch", "arguments": arguments}}
        ]}}]}));
        out.extend(enc.push_chat(
            &json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
        ));
        out.extend(enc.finish());
        let call = done_items(&String::from_utf8(out).unwrap()).remove(0);
        assert_eq!(call["type"], "custom_tool_call");
        assert_eq!(call["input"], patch);

        // Sent back as history, it is in one wrapper again, not two.
        let again = request(json!([call]));
        let body: Value = serde_json::from_slice(&again.body).unwrap();
        assert_eq!(
            body.pointer("/messages/0/tool_calls/0/function/arguments"),
            Some(&json!(arguments))
        );
    }

    /// The request side is what knows which tools were custom, so it has to say.
    #[test]
    fn the_request_conversion_reports_which_tools_were_custom() {
        let out = responses_to_anthropic(
            br#"{"input":[],"tools":[
                {"name":"plain","type":"function","parameters":{"type":"object"}},
                {"name":"freeform","type":"custom","description":"d"}]}"#,
            "claude-sonnet-5",
        )
        .unwrap();
        assert_eq!(out.client_tools.freeform, vec!["freeform".to_string()]);
    }

    // ---- Responses <-> chat completions, composed from the other two ----

    /// opencode speaks Responses, and eleven OpenCode Go models speak only
    /// chat-completions. Without this pair they resolve, fall through to the
    /// wire's default provider, and reach an upstream that has never heard of
    /// them.
    #[test]
    fn a_responses_request_converts_to_chat_completions() {
        let out = responses_to_chat_completions(
            br#"{"instructions":"Be brief.",
                 "input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}],
                 "tools":[{"type":"function","name":"exec_command","description":"Run",
                           "parameters":{"type":"object","properties":{"cmd":{"type":"string"}}}}],
                 "reasoning":{"effort":"high"},"stream":true}"#,
            "glm-5.3",
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();

        assert_eq!(value["model"], "glm-5.3");
        assert_eq!(value["messages"][0]["role"], "system");
        assert_eq!(value["messages"][1]["role"], "user");
        assert_eq!(value["tools"][0]["function"]["name"], "exec_command");
        assert_eq!(
            value["reasoning_effort"], "high",
            "effort survives both hops: reasoning.effort -> output_config -> reasoning_effort"
        );
        assert_eq!(value["stream_options"]["include_usage"], true);
    }

    /// Chat completions' `role: "tool"` content is text only. Stringified, the
    /// image was base64 text. It follows the run of tool messages in a user
    /// message, since nothing may come between parallel calls' results.
    #[test]
    fn an_image_in_a_tool_output_follows_the_tool_messages_to_chat() {
        let calls = json!([
            {"type": "function_call", "call_id": "call_1", "name": "read", "arguments": "{}"},
            {"type": "function_call", "call_id": "call_2", "name": "read", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call_1", "output": [
                {"type": "input_text", "text": "Image read successfully"},
                {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="}]},
            {"type": "function_call_output", "call_id": "call_2", "output": "b.txt"}]);
        let next_call = json!({"type": "function_call", "call_id": "call_3", "name": "read", "arguments": "{}"});

        for (input, roles) in [
            (calls.clone(), vec!["assistant", "tool", "tool", "user"]),
            (
                json!([calls.as_array().unwrap().clone(), vec![next_call]].concat()),
                vec!["assistant", "tool", "tool", "user", "assistant"],
            ),
        ] {
            let body = json!({"input": input}).to_string();
            let out = parse(&responses_to_chat_completions(body.as_bytes(), "glm-5.3").unwrap());
            let messages = out["messages"].as_array().unwrap();
            let got: Vec<&str> = messages
                .iter()
                .map(|m| m["role"].as_str().unwrap())
                .collect();
            assert_eq!(got, roles);
            assert_eq!(messages[1]["content"], "Image read successfully");
            assert_eq!(
                messages[3]["content"],
                json!([{"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}])
            );
        }
    }

    /// The response half, composed the same way.
    #[test]
    fn a_chat_completions_stream_comes_back_as_responses_events() {
        let mut enc = ResponsesEncoder::new("glm-5.3", "resp_x".into(), 0, &ClientTools::default());
        let mut out = Vec::new();
        for raw in [
            r#"{"choices":[{"delta":{"content":"Hello"}}]}"#,
            r#"{"choices":[{"finish_reason":"stop","delta":{}}]}"#,
            r#"{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}"#,
        ] {
            out.extend(enc.push_chat(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        let sse = String::from_utf8(out).unwrap();

        for expected in [
            "event: response.created",
            "event: response.output_item.added",
            "event: response.output_text.delta",
            "event: response.completed",
        ] {
            assert!(sse.contains(expected), "missing {expected}: {sse}");
        }
        assert!(sse.contains("Hello"), "{sse}");
    }

    /// A tool call has to survive both hops and land as a function_call.
    #[test]
    fn a_tool_call_survives_the_chat_to_responses_path() {
        let mut enc = ResponsesEncoder::new("glm-5.3", "resp_x".into(), 0, &ClientTools::default());
        let mut out = Vec::new();
        for raw in [
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"exec_command","arguments":"{\"cmd\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"ls\"}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ] {
            out.extend(enc.push_chat(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        let sse = String::from_utf8(out).unwrap();
        assert!(sse.contains(r#""type":"function_call""#), "{sse}");
        assert!(sse.contains("exec_command"), "{sse}");
        assert!(
            sse.contains(r#"{\"cmd\":\"ls\"}"#),
            "arguments accumulate: {sse}"
        );
    }

    #[test]
    fn the_fourth_pair_is_registered() {
        assert!(adapter_exists(
            Wire::OpenaiResponses,
            Wire::OpenaiChatCompletions
        ));
    }

    // ---- reasoning effort, carried rather than dropped ----

    /// What Claude Code actually sends, from a real capture:
    /// `{"thinking":{"type":"adaptive"},"output_config":{"effort":"xhigh"}}`.
    #[test]
    fn anthropic_effort_reaches_a_chat_completions_upstream() {
        let (out, dropped) = to_chat(
            r#"{"model":"m","max_tokens":8,"thinking":{"type":"adaptive"},
                "output_config":{"effort":"xhigh"},"messages":[]}"#,
        );
        assert_eq!(out["reasoning_effort"], "xhigh");
        assert!(!dropped.iter().any(|d| d == "thinking"), "{dropped:?}");
        assert!(!dropped.iter().any(|d| d == "output_config"), "{dropped:?}");
    }

    /// Thinking off has to survive, or the upstream reasons anyway: tokens
    /// spent against a subscription and blocks the client never asked for.
    #[test]
    fn thinking_disabled_becomes_effort_none() {
        let (out, _) =
            to_chat(r#"{"model":"m","max_tokens":8,"thinking":{"type":"disabled"},"messages":[]}"#);
        assert_eq!(out["reasoning_effort"], "none");
    }

    /// Older clients still send a budget. Bucketed on the thresholds LiteLLM
    /// publishes so two gateways in a chain agree on the label.
    #[test]
    fn a_thinking_budget_buckets_into_an_effort() {
        for (budget, expected) in [
            (512u64, "minimal"),
            (1024, "low"),
            (2048, "medium"),
            (4096, "high"),
            (8192, "xhigh"),
            // OpenAI's ladder stops at xhigh, so `max` clamps to it. The
            // distinction survives in the other direction, where Anthropic
            // does have `max`.
            (32000, "xhigh"),
        ] {
            let (out, _) = to_chat(&format!(
                r#"{{"model":"m","max_tokens":40000,
                     "thinking":{{"type":"enabled","budget_tokens":{budget}}},"messages":[]}}"#
            ));
            assert_eq!(out["reasoning_effort"], expected, "budget {budget}");
        }
    }

    #[test]
    fn anthropic_effort_reaches_a_responses_upstream() {
        let out = anthropic_to_responses(
            br#"{"model":"m","max_tokens":8,"thinking":{"type":"adaptive"},
                 "output_config":{"effort":"high"},"messages":[]}"#,
            &openai("gpt-5.6-luna"),
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(value["reasoning"]["effort"], "high");
        assert!(
            !out.dropped.iter().any(|d| d == "thinking"),
            "{:?}",
            out.dropped
        );
    }

    /// The other direction: Codex states effort, and a Claude upstream reads it
    /// from `output_config` rather than from `reasoning`.
    #[test]
    fn codex_effort_reaches_an_anthropic_upstream() {
        let out = responses_to_anthropic(
            br#"{"model":"m","input":[],"reasoning":{"effort":"high"}}"#,
            "claude-opus-5",
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(value["output_config"]["effort"], "high");
        assert!(
            !out.dropped.iter().any(|d| d == "reasoning"),
            "reasoning is carried now: {:?}",
            out.dropped
        );
    }

    #[test]
    fn effort_none_from_codex_disables_thinking_on_anthropic() {
        let out = responses_to_anthropic(
            br#"{"model":"m","input":[],"reasoning":{"effort":"none"}}"#,
            "claude-opus-5",
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(value["thinking"]["type"], "disabled");
    }

    // ---- tool choice, carried rather than dropped ----

    /// Dropping this is not neutral either: a *forced* call becomes an
    /// optional one, and the model is free to answer in prose instead.
    #[test]
    fn tool_choice_reaches_a_chat_completions_upstream() {
        let choice = |json_text: &str| {
            let (out, dropped) = to_chat(&format!(
                r#"{{"model":"m","max_tokens":8,"messages":[],"tool_choice":{json_text}}}"#
            ));
            assert!(!dropped.iter().any(|d| d == "tool_choice"), "{dropped:?}");
            out["tool_choice"].clone()
        };
        assert_eq!(choice(r#"{"type":"auto"}"#), "auto");
        assert_eq!(choice(r#"{"type":"any"}"#), "required");
        assert_eq!(choice(r#"{"type":"none"}"#), "none");
        assert_eq!(
            choice(r#"{"type":"tool","name":"Bash"}"#),
            serde_json::json!({"type": "function", "function": {"name": "Bash"}})
        );
    }

    /// The Responses API spells a named tool differently from chat-completions:
    /// the name sits on the choice, not inside a nested `function`.
    #[test]
    fn tool_choice_reaches_a_responses_upstream() {
        let out = anthropic_to_responses(
            br#"{"messages":[],"tool_choice":{"type":"tool","name":"Bash"}}"#,
            &openai("gpt-5.6-luna"),
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(
            value["tool_choice"],
            serde_json::json!({"type": "function", "name": "Bash"})
        );
        assert!(!out.dropped.iter().any(|d| d == "tool_choice"));
    }

    #[test]
    fn tool_choice_reaches_an_anthropic_upstream() {
        let choice = |json_text: &str| {
            let out = responses_to_anthropic(
                format!(r#"{{"input":[],"tool_choice":{json_text}}}"#).as_bytes(),
                "claude-opus-5",
            )
            .unwrap();
            let value: Value = serde_json::from_slice(&out.body).unwrap();
            value["tool_choice"].clone()
        };
        assert_eq!(choice(r#""required""#), serde_json::json!({"type": "any"}));
        assert_eq!(choice(r#""auto""#), serde_json::json!({"type": "auto"}));
        assert_eq!(
            choice(r#"{"type":"function","name":"Bash"}"#),
            serde_json::json!({"type": "tool", "name": "Bash"})
        );
    }

    /// Anthropic and OpenAI disagree about the polarity of this one.
    #[test]
    fn one_call_at_a_time_survives_the_conversion() {
        let (out, _) = to_chat(
            r#"{"model":"m","max_tokens":8,"messages":[],
                "tool_choice":{"type":"auto","disable_parallel_tool_use":true}}"#,
        );
        assert_eq!(out["parallel_tool_calls"], false);
    }

    // ---- structured output, carried rather than dropped ----

    /// Claude Code's conversation-title call, from the capability corpus.
    const TITLE_CALL: &str = r#"{"model":"m","max_tokens":8,"messages":[],
        "thinking":{"type":"adaptive"},
        "output_config":{"effort":"high","format":{"type":"json_schema","schema":
            {"type":"object","properties":{"title":{"type":"string"}},
             "required":["title"],"additionalProperties":false}}}}"#;

    fn title_schema() -> Value {
        serde_json::from_str::<Value>(TITLE_CALL).unwrap()["output_config"]["format"]["schema"]
            .clone()
    }

    /// Dropping the schema is not neutral: the model answers in prose where
    /// the client parses JSON, and nothing says why.
    #[test]
    fn a_json_schema_reaches_a_responses_upstream() {
        let out = anthropic_to_responses(TITLE_CALL.as_bytes(), &openai("gpt-5.6-luna")).unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(
            value["text"]["format"],
            json!({"type": "json_schema", "name": "structured_output",
                   "schema": title_schema(), "strict": true})
        );
        assert_eq!(
            value["reasoning"]["effort"], "high",
            "effort is the other slot"
        );
        assert!(out.dropped.is_empty(), "{:?}", out.dropped);
    }

    #[test]
    fn a_json_schema_reaches_a_chat_completions_upstream() {
        let (out, dropped) = to_chat(TITLE_CALL);
        assert_eq!(
            out["response_format"],
            json!({"type": "json_schema", "json_schema": {
                "name": "structured_output", "schema": title_schema(), "strict": true}})
        );
        assert_eq!(out["reasoning_effort"], "high", "effort is the other slot");
        assert!(dropped.is_empty(), "{dropped:?}");
    }

    /// The host that reads a tool's regexes reads this schema's too.
    #[test]
    fn a_json_schema_has_its_patterns_made_portable() {
        let out = to_responses(
            r#"{"messages":[],"output_config":{"format":{"type":"json_schema",
                "schema":{"type":"string","pattern":"^[^\\0]*$"}}}}"#,
        );
        assert_eq!(out["text"]["format"]["schema"]["pattern"], r"^[^\x00]*$");
    }

    /// A format OpenAI has no spelling for is named, never sent half-read.
    #[test]
    fn a_format_with_no_openai_spelling_is_named_as_dropped() {
        let body = br#"{"messages":[],"output_config":{"format":{"type":"xml"}}}"#;
        let responses = anthropic_to_responses(body, &openai("gpt-5.6-luna")).unwrap();
        assert!(responses
            .dropped
            .contains(&"output_config.format".to_string()));
        let value: Value = serde_json::from_slice(&responses.body).unwrap();
        assert!(value.get("text").is_none(), "{value}");
        let (chat, dropped) = to_chat(std::str::from_utf8(body).unwrap());
        assert!(dropped.contains(&"output_config.format".to_string()));
        assert!(chat.get("response_format").is_none(), "{chat}");
    }

    /// `codex exec --output-schema`, beside the effort Codex always sends: both
    /// land in the one `output_config`.
    const CODEX_SCHEMA: &str = r#"{"input":"hi","reasoning":{"effort":"high"},
        "text":{"verbosity":"low","format":{"type":"json_schema","name":"codex_output_schema",
            "strict":true,"schema":{"type":"object","properties":{"ok":{"type":"boolean"}},
                "required":["ok"],"additionalProperties":false}}}}"#;

    #[test]
    fn a_json_schema_reaches_an_anthropic_upstream() {
        let out = responses_to_anthropic(CODEX_SCHEMA.as_bytes(), "claude-opus-5").unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        let schema =
            &serde_json::from_str::<Value>(CODEX_SCHEMA).unwrap()["text"]["format"]["schema"];
        assert_eq!(
            value["output_config"],
            json!({"effort": "high", "format": {"type": "json_schema", "schema": schema}})
        );
        // Verbosity has no Anthropic word; the format does now.
        assert_eq!(out.dropped, vec!["text.verbosity".to_string()]);
    }

    /// Chat completions nests the same fields one level down.
    #[test]
    fn a_json_schema_reaches_a_chat_completions_upstream_from_codex() {
        let out = responses_to_chat_completions(CODEX_SCHEMA.as_bytes(), "glm-5.3").unwrap();
        let value: Value = serde_json::from_slice(&out.body).unwrap();
        let format = &serde_json::from_str::<Value>(CODEX_SCHEMA).unwrap()["text"]["format"];
        assert_eq!(
            value["response_format"],
            json!({"type": "json_schema", "json_schema": {
                "name": "codex_output_schema", "strict": true, "schema": format["schema"]}})
        );
        assert_eq!(out.dropped, vec!["text.verbosity".to_string()]);
    }

    /// JSON mode without a schema: chat completions has it, Anthropic does not.
    /// `text` is the default on every wire, so it is neither sent nor dropped.
    #[test]
    fn json_mode_reaches_chat_completions_and_is_named_on_anthropic() {
        let body = br#"{"input":"hi","text":{"format":{"type":"json_object"}}}"#;
        let chat = responses_to_chat_completions(body, "glm-5.3").unwrap();
        let value: Value = serde_json::from_slice(&chat.body).unwrap();
        assert_eq!(value["response_format"], json!({"type": "json_object"}));
        assert!(chat.dropped.is_empty(), "{:?}", chat.dropped);

        let anthropic = responses_to_anthropic(body, "claude-opus-5").unwrap();
        let value: Value = serde_json::from_slice(&anthropic.body).unwrap();
        assert!(value.get("output_config").is_none(), "{value}");
        assert_eq!(anthropic.dropped, vec!["text.format".to_string()]);

        let plain = br#"{"input":"hi","text":{"format":{"type":"text"}}}"#;
        for t in [
            responses_to_chat_completions(plain, "glm-5.3").unwrap(),
            responses_to_anthropic(plain, "claude-opus-5").unwrap(),
        ] {
            let value: Value = serde_json::from_slice(&t.body).unwrap();
            assert!(value.get("response_format").is_none(), "{value}");
            assert!(value.get("output_config").is_none(), "{value}");
            assert!(t.dropped.is_empty(), "{:?}", t.dropped);
        }
    }

    // ---- chat completions -> Anthropic (response direction) ----

    fn chat_stream(chunks: &[&str]) -> String {
        let mut enc = ChatEncoder::new("glm-5.3", "msg_test".into());
        let mut out = Vec::new();
        for raw in chunks {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        String::from_utf8(out).unwrap()
    }

    /// DeepSeek, Qwen and GLM stream chain-of-thought in `reasoning_content`.
    /// Read it as ordinary content and the model's private reasoning is
    /// rendered to the user as if it were the answer.
    #[test]
    fn reasoning_content_becomes_a_thinking_block_not_visible_text() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"reasoning_content":"Let me think."}}]}"#,
            r#"{"choices":[{"delta":{"content":"Hello."}}]}"#,
        ]);
        assert!(sse.contains(r#""type":"thinking""#), "{sse}");
        assert!(sse.contains(r#""thinking_delta""#), "{sse}");
        assert!(sse.contains("Let me think."));
        // and the visible text is still its own block
        assert!(sse.contains(r#""text_delta""#), "{sse}");
        let thinking_at = sse.find("Let me think.").unwrap();
        let text_at = sse.find("Hello.").unwrap();
        assert!(thinking_at < text_at, "reasoning precedes the answer");
    }

    /// OpenRouter spells the same field `reasoning`.
    #[test]
    fn the_other_spelling_of_reasoning_also_lands_in_thinking() {
        let sse = chat_stream(&[r#"{"choices":[{"delta":{"reasoning":"Hmm."}}]}"#]);
        assert!(sse.contains(r#""thinking_delta""#), "{sse}");
        assert!(sse.contains("Hmm."));
    }

    /// DeepSeek-v4 emits a bare "\n\n" between its reasoning and its tool
    /// calls. Opening a text block for it renders an empty block in the client.
    #[test]
    fn a_whitespace_only_delta_does_not_open_an_empty_text_block() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"reasoning_content":"thinking"}}]}"#,
            r#"{"choices":[{"delta":{"content":"\n\n"}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{}"}}]}}]}"#,
        ]);
        assert!(
            !sse.contains(r#""type":"text""#),
            "no text block should have been opened: {sse}"
        );
        assert!(sse.contains(r#""type":"tool_use""#), "{sse}");
    }

    /// Whitespace that *is* followed by real text must not be swallowed.
    #[test]
    fn buffered_whitespace_is_flushed_once_real_text_arrives() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"content":"  "}}]}"#,
            r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
        ]);
        assert!(sse.contains(r#""text":"  hi""#), "{sse}");
    }

    /// Providers omit the id on later deltas and some reuse one across parallel
    /// calls, so the index is the identity and the first id seen is the one the
    /// client is told.
    #[test]
    fn tool_calls_are_keyed_by_index_and_arguments_accumulate() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\"com"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"mand\":\"ls\"}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        assert_eq!(
            sse.matches(r#""type":"tool_use""#).count(),
            1,
            "one block, not one per delta: {sse}"
        );
        assert!(sse.contains(r#""id":"call_1""#), "{sse}");
        assert!(sse.contains(r#""name":"Bash""#), "{sse}");
        assert!(sse.contains(r#"{\"com"#), "{sse}");
        assert!(sse.contains(r#"mand\":\"ls\"}"#), "{sse}");
        assert!(sse.contains(r#""stop_reason":"tool_use""#), "{sse}");
    }

    /// Gemini, captured 2026-10-08: parallel calls arrive whole, one per chunk,
    /// with no `index`, and the turn finishes `stop`. Reading the missing index
    /// as 0 merged them into one block with `{"city":"Paris"}{"city":"Tokyo"}`
    /// as its input, and `stop` read as `end_turn` left Claude Code never
    /// running either.
    #[test]
    fn gemini_parallel_calls_stay_apart_and_end_the_turn_as_tool_use() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"role":"assistant","tool_calls":[{"id":"fc_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"},"extra_content":{"google":{"thought_signature":"CiQBsig"}}}]}}]}"#,
            r#"{"choices":[{"delta":{"role":"assistant","tool_calls":[{"id":"fc_2","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"stop","delta":{"role":"assistant"}}],"usage":{"prompt_tokens":40,"completion_tokens":20,"total_tokens":95}}"#,
        ]);
        assert_eq!(sse.matches(r#""type":"tool_use""#).count(), 2, "{sse}");
        assert!(
            sse.contains(r#""id":"fc_1""#) && sse.contains(r#""id":"fc_2""#),
            "{sse}"
        );
        assert!(!sse.contains(r#"Paris\"}{\"city"#), "merged: {sse}");
        assert!(sse.contains(r#""stop_reason":"tool_use""#), "{sse}");
        // Thought tokens are in the total and nowhere else.
        assert!(sse.contains(r#""output_tokens":55"#), "{sse}");
        // The signature rides in a thinking block ahead of the call it signs.
        let signature_at = sse
            .find(r#""signature":"tuneloop:gemini:CiQBsig""#)
            .expect(&sse);
        assert!(signature_at < sse.find(r#""id":"fc_1""#).unwrap(), "{sse}");
    }

    /// Kimi K3 on Together, captured: every response numbers its calls by tool
    /// from `<name>_0`. Relayed as sent, a later turn's call has an earlier
    /// turn's id. Such an id is shown to the client as one of this response's
    /// own; anything else -- `call_<n>` included, since D5 -- is kept as sent.
    #[test]
    fn a_call_numbered_per_response_by_tool_gets_an_id_of_its_own() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"Read_0","function":{"name":"Read","arguments":"{}"}},{"index":1,"id":"Bash_1","function":{"name":"Bash","arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        assert!(!sse.contains(r#""id":"Read_0""#), "{sse}");
        assert!(sse.contains(r#""id":"toolu_msg_test_0""#), "{sse}");
        assert!(sse.contains(r#""id":"toolu_msg_test_1""#), "{sse}");
        assert!(numbered_per_response("spawn_agent_12", "spawn_agent"));
        assert!(!numbered_per_response("Read_0", "Edit"));
        assert!(!numbered_per_response("Read_x1", "Read"));
        assert!(!numbered_per_response("Read_", "Read"));
        assert!(!numbered_per_response("functions.Read:0", "Read"));
        assert!(!numbered_per_response("call_0", "Read"));
        assert!(!numbered_per_response("7", "Read"));
    }

    /// The block the client kept comes back as the signature on the call it
    /// preceded; a step with none takes the documented stand-in, and only in
    /// the current turn.
    #[test]
    fn a_gemini_signature_returns_on_its_call_and_a_missing_one_is_stood_in_for() {
        let body = json!({
            "model": "g", "stream": true, "max_tokens": 64,
            "messages": [
                {"role": "user", "content": "old"},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "old_1", "name": "f", "input": {}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "old_1", "content": "x"}, {"type": "text", "text": "now"}]},
                {"role": "assistant", "content": [
                    {"type": "thinking", "thinking": "", "signature": "tuneloop:gemini:REAL"},
                    {"type": "tool_use", "id": "a", "name": "f", "input": {}},
                    {"type": "tool_use", "id": "b", "name": "f", "input": {}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "a", "content": "1"}, {"type": "tool_result", "tool_use_id": "b", "content": "2"}]},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "c", "name": "f", "input": {}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "c", "content": "3"}]},
            ]
        });
        let gemini =
            anthropic_to_chat_completions(body.to_string().as_bytes(), "gemini-3.8-flash").unwrap();
        let out: Value = serde_json::from_slice(&gemini.body).unwrap();
        let calls = |id: &str| -> Value {
            out["messages"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|m| m["tool_calls"].as_array().cloned().unwrap_or_default())
                .find(|c| c["id"] == id)
                .unwrap()
        };
        let signature = |id: &str| {
            calls(id)
                .pointer("/extra_content/google/thought_signature")
                .cloned()
        };
        assert_eq!(signature("a"), Some(json!("REAL")));
        assert_eq!(
            signature("b"),
            None,
            "only the first call of a step is signed"
        );
        assert_eq!(signature("c"), Some(json!(GEMINI_UNSIGNED)));
        assert_eq!(signature("old_1"), None, "an earlier turn is not checked");
        assert!(out["messages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m.get("reasoning_content").is_none()));

        // Another host is never sent Gemini's field.
        let glm = anthropic_to_chat_completions(body.to_string().as_bytes(), "glm-5.3").unwrap();
        assert!(!String::from_utf8_lossy(&glm.body).contains("extra_content"));
    }

    /// With `stream_options.include_usage` the counts arrive in a final chunk
    /// carrying no choices, *after* the one that carried the finish reason.
    #[test]
    fn usage_arrives_after_the_finish_reason_and_still_lands() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
            r#"{"choices":[{"finish_reason":"stop","delta":{}}]}"#,
            r#"{"choices":[],"usage":{"prompt_tokens":27079,"completion_tokens":48,"prompt_tokens_details":{"cached_tokens":50}}}"#,
        ]);
        assert!(sse.contains(r#""output_tokens":48"#), "{sse}");
        assert!(sse.contains(r#""cache_read_input_tokens":50"#), "{sse}");
        // prompt_tokens is inclusive of the cached ones; Anthropic wants them disjoint.
        assert!(sse.contains(r#""input_tokens":27029"#), "{sse}");
        assert!(sse.contains(r#""stop_reason":"end_turn""#), "{sse}");
    }

    #[test]
    fn a_length_finish_maps_to_max_tokens() {
        let sse =
            chat_stream(&[r#"{"choices":[{"finish_reason":"length","delta":{"content":"x"}}]}"#]);
        assert!(sse.contains(r#""stop_reason":"max_tokens""#), "{sse}");
    }

    #[test]
    fn the_stream_is_well_formed_anthropic_sse() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
            r#"{"choices":[{"finish_reason":"stop","delta":{}}]}"#,
        ]);
        for expected in [
            "event: message_start",
            "event: content_block_start",
            "event: content_block_delta",
            "event: content_block_stop",
            "event: message_delta",
            "event: message_stop",
        ] {
            assert!(sse.contains(expected), "missing {expected}: {sse}");
        }
    }

    // ---- a stream that fails is not a turn that ended ----

    fn chat_encoder(chunks: &[&str]) -> (String, ChatEncoder) {
        let mut enc = ChatEncoder::new("qwen3.8-max", "msg_test".into());
        let mut out = Vec::new();
        for raw in chunks {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        (String::from_utf8(out).unwrap(), enc)
    }

    /// The 2026-09-25 incident: Fireworks closed Qwen streams mid-task, with no
    /// finish reason and no usage. Told `end_turn`, opencode took the task as
    /// done and exited with nothing written. It has to be an error, so the
    /// client retries the step instead.
    #[test]
    fn a_stream_cut_off_before_a_finish_reason_is_an_error_not_end_turn() {
        let (sse, enc) = chat_encoder(&[
            r#"{"choices":[{"delta":{"reasoning_content":"Next I will read"}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"Bash","arguments":"{\"comm"}}]}}]}"#,
        ]);
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(
            !sse.contains(r#""stop_reason":"tool_use""#),
            "half a call is not a call: {sse}"
        );
        assert!(!sse.contains("event: message_stop"), "{sse}");
        assert!(sse.contains("event: error"), "{sse}");
        assert!(
            sse.contains(r#""type":"overloaded_error""#),
            "a kind clients retry: {sse}"
        );
        assert!(
            sse.contains("connection lost"),
            "the phrase opencode retries on: {sse}"
        );
        assert_eq!(
            enc.failure().unwrap().error_kind,
            "upstream_stream_truncated"
        );
    }

    /// The degenerate end of the same thing: headers, then nothing at all.
    #[test]
    fn a_stream_with_no_chunks_is_an_error_too() {
        let (sse, enc) = chat_encoder(&[]);
        assert!(sse.contains("event: message_start"), "{sse}");
        assert!(sse.contains("event: error"), "{sse}");
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(enc.failure().is_some());
    }

    /// An error the upstream sends inside the stream carries no `choices`, so
    /// it used to be skipped and the stream "ended" instead. Its own message
    /// is what the client should see.
    #[test]
    fn an_upstream_error_in_the_stream_is_passed_on_with_its_own_message() {
        let (sse, enc) = chat_encoder(&[
            r#"{"choices":[{"delta":{"content":"partial"}}]}"#,
            r#"{"error":{"message":"The server had an error while processing your request","type":"internal_server_error","code":500}}"#,
        ]);
        assert!(
            sse.contains("The server had an error while processing your request"),
            "{sse}"
        );
        // A 500 inside a 200 stream is still worth another try.
        assert!(sse.contains(r#""type":"overloaded_error""#), "{sse}");
        assert!(!sse.contains("end_turn"), "{sse}");
        assert_eq!(enc.failure().unwrap().error_kind, "upstream_stream_error");
    }

    /// The type decides whether a client retries, so it follows the upstream's
    /// own classification.
    #[test]
    fn an_upstream_error_keeps_its_kind() {
        let kind = |raw: &str| {
            let (_, enc) = chat_encoder(&[raw]);
            enc.failure().unwrap().kind
        };
        assert_eq!(
            kind(r#"{"error":{"message":"slow down","code":429}}"#),
            "rate_limit_error"
        );
        assert_eq!(
            kind(r#"{"error":{"message":"x","type":"rate_limit_exceeded"}}"#),
            "rate_limit_error"
        );
        assert_eq!(
            kind(r#"{"error":{"message":"Service Unavailable","code":"503"}}"#),
            "overloaded_error"
        );
        assert_eq!(
            kind(r#"{"error":{"message":"model is overloaded"}}"#),
            "overloaded_error"
        );
        assert_eq!(
            kind(r#"{"error":{"message":"bad","type":"invalid_request_error"}}"#),
            "invalid_request_error"
        );
        assert_eq!(kind(r#"{"error":"something broke"}"#), "overloaded_error");
    }

    /// The first error is the cause; a second one after it does not replace it.
    #[test]
    fn the_first_upstream_error_wins() {
        let (sse, _) = chat_encoder(&[
            r#"{"error":{"message":"first","code":503}}"#,
            r#"{"error":{"message":"second"}}"#,
        ]);
        assert!(sse.contains("first") && !sse.contains("second"), "{sse}");
        assert_eq!(sse.matches("event: error").count(), 1, "{sse}");
    }

    /// Some providers end a failed generation with `finish_reason: "error"`.
    #[test]
    fn a_finish_reason_of_error_is_a_failure_not_a_stop() {
        let (sse, enc) = chat_encoder(&[r#"{"choices":[{"finish_reason":"error","delta":{}}]}"#]);
        assert!(sse.contains("event: error"), "{sse}");
        assert!(!sse.contains("end_turn"), "{sse}");
        assert!(enc.failure().is_some());
    }

    /// A stream that answered reports no failure — nothing for the capture to record.
    #[test]
    fn a_finished_stream_reports_no_failure() {
        let (sse, enc) = chat_encoder(&[
            r#"{"choices":[{"delta":{"content":"done"}}]}"#,
            r#"{"choices":[{"finish_reason":"stop","delta":{}}]}"#,
        ]);
        assert!(sse.contains(r#""stop_reason":"end_turn""#), "{sse}");
        assert!(enc.failure().is_none());
    }

    // ---- degenerate tool calls ----

    /// A call with no name is unusable: Claude Code would be handed a
    /// `tool_use` block naming nothing, and then wait for a result for a tool
    /// that was never identified. The turn hangs rather than erroring.
    #[test]
    fn a_nameless_tool_call_is_dropped_rather_than_emitted_unusable() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        assert!(!sse.contains(r#""type":"tool_use""#), "{sse}");
        assert!(
            sse.contains(r#""stop_reason":"end_turn""#),
            "a turn with no usable call must not claim it stopped for a tool: {sse}"
        );
    }

    #[test]
    fn a_named_call_survives_alongside_a_nameless_one() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","function":{"name":"Bash","arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        assert_eq!(sse.matches(r#""type":"tool_use""#).count(), 1, "{sse}");
        assert!(sse.contains(r#""name":"Bash""#), "{sse}");
        assert!(sse.contains(r#""stop_reason":"tool_use""#), "{sse}");
    }

    /// Some models answer in prose and still report `tool_calls`.
    #[test]
    fn a_tool_calls_finish_with_no_calls_at_all_is_demoted() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"content":"here you go"}}]}"#,
            r#"{"choices":[{"finish_reason":"tool_calls","delta":{}}]}"#,
        ]);
        assert!(sse.contains(r#""stop_reason":"end_turn""#), "{sse}");
    }

    /// The name can arrive on a later delta than the first arguments, so the
    /// early fragments have to be held rather than emitted into no block.
    #[test]
    fn arguments_arriving_before_the_name_are_not_lost() {
        let sse = chat_stream(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"Bash","arguments":"1}"}}]}}]}"#,
        ]);
        assert!(sse.contains(r#""name":"Bash""#), "{sse}");
        assert!(
            sse.contains(r#"{\"a\":"#),
            "held fragments must be flushed: {sse}"
        );
        assert!(sse.contains("1}"), "{sse}");
    }

    // ---- Codex's deferred tools on the way back ----

    fn codex_tools() -> ClientTools {
        ClientTools {
            tool_search: true,
            namespaces: [("spawn_agent".to_string(), "multi_agent_v1".to_string())].into(),
            ..ClientTools::default()
        }
    }

    fn done_items(sse: &str) -> Vec<Value> {
        sse.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|data| serde_json::from_str::<Value>(data).ok())
            .filter(|event| event["type"] == "response.output_item.done")
            .map(|event| event["item"].clone())
            .collect()
    }

    /// Codex refused the flattened call: `unsupported call: spawn_agent`. It
    /// dispatches a namespaced tool only with its namespace on the call.
    #[test]
    fn a_namespaced_tool_call_comes_back_with_its_namespace() {
        let mut enc = ResponsesEncoder::new("claude-opus-5-5", "resp_x".into(), 0, &codex_tools());
        let mut out = Vec::new();
        for raw in [
            r#"{"type":"message_start","message":{"usage":{"input_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"spawn_agent","input":{}}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"message\":\"count\"}"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"}}"#,
            r#"{"type":"message_stop"}"#,
        ] {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        let items = done_items(&String::from_utf8(out).unwrap());
        assert_eq!(items[0]["type"], "function_call");
        assert_eq!(items[0]["name"], "spawn_agent");
        assert_eq!(items[0]["namespace"], "multi_agent_v1");
        assert_eq!(items[0]["arguments"], "{\"message\":\"count\"}");
    }

    #[test]
    fn a_search_call_comes_back_as_codex_runs_it() {
        let mut enc = ResponsesEncoder::new("kimi-k3", "resp_x".into(), 0, &codex_tools());
        let mut out = Vec::new();
        for raw in [
            r#"{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tool_search_0","type":"function","function":{"name":"tool_search","arguments":"{\"query\":\"spawn"}}]}}]}"#,
            r#"{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" agent\"}"}}]}}]}"#,
            r#"{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#,
        ] {
            out.extend(enc.push_chat(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        let items = done_items(&String::from_utf8(out).unwrap());
        assert_eq!(items[0]["type"], "tool_search_call");
        assert_eq!(items[0]["execution"], "client");
        assert_eq!(items[0]["arguments"], json!({"query": "spawn agent"}));
        // Kimi's per-response `tool_search_0` is replaced, so the next
        // response's `tool_search_0` cannot collide with it.
        assert_eq!(items[0]["call_id"], "call_resp_x_0");
    }

    // ---- the response direction ----

    /// `exec` is declared freeform, which is what Codex's custom tool is called
    /// in these fixtures. A tool not named here is an ordinary function and
    /// comes back as a `function_call`.
    fn encode(events: &[&str]) -> String {
        let tools = ClientTools {
            freeform: vec!["exec".to_string()],
            ..ClientTools::default()
        };
        let mut enc =
            ResponsesEncoder::new("claude-haiku-4-5", "resp_test".into(), 1700000000, &tools);
        let mut out = Vec::new();
        for raw in events {
            let event: Value = serde_json::from_str(raw).unwrap();
            out.extend(enc.push(&event));
        }
        out.extend(enc.finish());
        String::from_utf8(out).unwrap()
    }

    fn events_in(sse: &str) -> Vec<String> {
        sse.lines()
            .filter_map(|l| l.strip_prefix("event: "))
            .map(str::to_string)
            .collect()
    }

    fn payloads(sse: &str) -> Vec<Value> {
        sse.lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter(|s| *s != "[DONE]")
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }

    #[test]
    fn a_text_turn_becomes_the_frames_codex_expects() {
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hel"}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}"#,
            r#"{"type":"message_stop"}"#,
        ]);

        assert_eq!(
            events_in(&sse),
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.content_part.added",
                "response.output_text.delta",
                "response.output_text.delta",
                "response.output_text.done",
                "response.content_part.done",
                "response.output_item.done",
                "response.completed",
            ]
        );
        assert!(sse.ends_with("data: [DONE]\n\n"));

        let done = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "response.output_text.done")
            .unwrap();
        assert_eq!(done["text"], "hello", "deltas must reassemble");
    }

    #[test]
    fn a_tool_call_is_unwrapped_from_the_schema_we_declared() {
        // The request direction wraps a custom tool's freeform input as
        // `{"code": ...}`; this is the other half of that.
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"exec","input":{}}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"code\":\"await too"}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"ls.exec_command()\"}"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_stop"}"#,
        ]);

        assert_eq!(
            events_in(&sse),
            vec![
                "response.created",
                "response.in_progress",
                "response.output_item.added",
                "response.custom_tool_call_input.delta",
                "response.custom_tool_call_input.done",
                "response.output_item.done",
                "response.completed",
            ]
        );

        let done = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "response.custom_tool_call_input.done")
            .unwrap();
        assert_eq!(done["input"], "await tools.exec_command()");

        let item = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "response.output_item.done")
            .unwrap();
        assert_eq!(item["item"]["call_id"], "toolu_1");
        assert_eq!(item["item"]["name"], "exec");
        assert_eq!(item["item"]["type"], "custom_tool_call");
    }

    #[test]
    fn a_model_that_ignored_the_schema_still_gets_its_output_through() {
        // Better a tool call the agent can fail on than an empty one it
        // cannot see at all.
        let sse = encode(&[
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"exec"}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"not json at all"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
        ]);
        let done = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "response.custom_tool_call_input.done")
            .unwrap();
        assert_eq!(done["input"], "not json at all");
    }

    #[test]
    fn usage_is_made_inclusive_again_on_the_way_back() {
        // Anthropic reports the three disjoint; the Responses shape reports
        // input_tokens inclusive. Getting this backwards would show a Codex
        // user a number that does not match their bill.
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":100,
                 "cache_read_input_tokens":900,"cache_creation_input_tokens":50,"output_tokens":1}}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}"#,
            r#"{"type":"message_stop"}"#,
        ]);
        let completed = payloads(&sse)
            .into_iter()
            .find(|v| v["type"] == "response.completed")
            .unwrap();
        let usage = &completed["response"]["usage"];
        assert_eq!(usage["input_tokens"], 1050, "100 + 900 read + 50 written");
        assert_eq!(usage["input_tokens_details"]["cached_tokens"], 900);
        assert_eq!(usage["input_tokens_details"]["cache_write_tokens"], 50);
        assert_eq!(
            usage["output_tokens"], 7,
            "the final count, not the placeholder"
        );
        assert_eq!(usage["total_tokens"], 1057);
    }

    #[test]
    fn hitting_the_token_ceiling_reports_incomplete_not_completed() {
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":9}}"#,
            r#"{"type":"message_stop"}"#,
        ]);
        assert!(events_in(&sse).contains(&"response.incomplete".to_string()));
        let v = payloads(&sse).pop().unwrap();
        assert_eq!(v["response"]["status"], "incomplete");
    }

    #[test]
    fn a_stream_cannot_finish_twice() {
        // `finish` is called both on message_stop and at end-of-body, because
        // an upstream that dies mid-turn sends no message_stop at all.
        let mut enc = ResponsesEncoder::new("m", "resp_x".into(), 0, &ClientTools::default());
        let stop: Value = serde_json::from_str(r#"{"type":"message_stop"}"#).unwrap();
        assert!(!enc.push(&stop).is_empty());
        assert!(enc.finish().is_empty(), "the client must not be told twice");
    }

    /// Feed Anthropic events, then end the body; the frames and the encoder.
    fn encode_keeping(events: &[&str]) -> (String, ResponsesEncoder) {
        let mut enc = ResponsesEncoder::new("claude-opus-5-5", "resp_x".into(), 0, &codex_tools());
        let mut out = Vec::new();
        for raw in events {
            out.extend(enc.push(&serde_json::from_str::<Value>(raw).unwrap()));
        }
        out.extend(enc.finish());
        (String::from_utf8(out).unwrap(), enc)
    }

    /// The call that ended a Codex review mid-sentence (AL-248): Bedrock
    /// started an Opus turn, opened an empty thinking block, and said it was
    /// overloaded. Told as `response.completed`, Codex took the empty answer
    /// as the end of its turn; as `response.failed` it retries.
    #[test]
    fn an_anthropic_error_event_fails_the_response() {
        let (sse, enc) = encode_keeping(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":3}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}"#,
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        ]);

        assert_eq!(
            events_in(&sse),
            vec![
                "response.created",
                "response.in_progress",
                "response.failed"
            ]
        );
        let failed = payloads(&sse).pop().unwrap();
        assert_eq!(failed["response"]["status"], "failed");
        assert_eq!(failed["response"]["id"], "resp_x");
        assert_eq!(
            failed["response"]["error"],
            json!({"code": "overloaded_error", "message": "Overloaded"})
        );
        assert_eq!(
            enc.failure(),
            Some(&StreamFailure {
                kind: "overloaded_error",
                message: "Overloaded".into(),
                error_kind: "upstream_stream_error",
                status: 503,
            })
        );
    }

    /// Codex records an item, and runs a tool call, at `output_item.done`.
    /// A block the error cut short is not done, so it is never closed.
    #[test]
    fn a_failure_closes_no_item_it_cut_short() {
        for open in [
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"exec","input":{}}}"#,
        ] {
            let (sse, _) = encode_keeping(&[
                r#"{"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":1}}}"#,
                open,
                r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Tests pass"}}"#,
                r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"code\":\"git dif"}}"#,
                r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
            ]);
            let events = events_in(&sse);
            assert_eq!(events.last().unwrap(), "response.failed", "{sse}");
            for done in [
                "response.output_text.done",
                "response.content_part.done",
                "response.custom_tool_call_input.done",
                "response.output_item.done",
            ] {
                assert!(!events.iter().any(|e| e == done), "{done}: {sse}");
            }
        }
    }

    /// Codex drops a stored failure when a `response.completed` follows it,
    /// so nothing may: not the upstream's own end, nor the end of the body.
    #[test]
    fn nothing_follows_a_failure() {
        let mut enc = ResponsesEncoder::new("m", "resp_x".into(), 0, &ClientTools::default());
        let push = |enc: &mut ResponsesEncoder, raw: &str| {
            enc.push(&serde_json::from_str::<Value>(raw).unwrap())
        };
        push(&mut enc, r#"{"type":"message_start","message":{}}"#);
        let failed = push(
            &mut enc,
            r#"{"type":"error","error":{"type":"api_error","message":"Internal server error"}}"#,
        );
        assert!(String::from_utf8(failed)
            .unwrap()
            .contains("response.failed"));
        for raw in [
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}"#,
            r#"{"type":"error","error":{"type":"overloaded_error","message":"an echo"}}"#,
            r#"{"type":"message_stop"}"#,
        ] {
            assert!(push(&mut enc, raw).is_empty(), "{raw}");
        }
        assert!(enc.finish().is_empty());
        assert_eq!(
            enc.failure().map(|f| f.message.as_str()),
            Some("Internal server error"),
            "the first error is the cause"
        );
    }

    /// An answer is not a failure, however it stopped.
    #[test]
    fn an_answered_stream_reports_no_failure() {
        for (stop, terminal) in [
            ("end_turn", "response.completed"),
            ("tool_use", "response.completed"),
            ("max_tokens", "response.incomplete"),
        ] {
            let (sse, enc) = encode_keeping(&[
                r#"{"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}"#,
                &format!(
                    r#"{{"type":"message_delta","delta":{{"stop_reason":"{stop}"}},"usage":{{"output_tokens":9}}}}"#
                ),
                r#"{"type":"message_stop"}"#,
            ]);
            assert_eq!(events_in(&sse).last().unwrap(), terminal, "{stop}");
            assert_eq!(enc.failure(), None, "{stop}");
        }
    }

    /// The chat reader into Responses has the same two ways to fail as
    /// [`ChatEncoder`]: an `error` chunk, which has no `choices` to read, and a
    /// finish reason of "error".
    #[test]
    fn a_chat_stream_that_fails_fails_the_response() {
        for (chunks, says) in [
            (
                [
                    r#"{"choices":[{"delta":{"content":"Hel"}}]}"#,
                    r#"{"error":{"message":"Service Unavailable","type":"server_error","code":503}}"#,
                ],
                "Service Unavailable",
            ),
            (
                [
                    r#"{"choices":[{"delta":{"content":"Hel"}}]}"#,
                    r#"{"choices":[{"finish_reason":"error","delta":{}}]}"#,
                ],
                r#"glm-5.3 ended the response with finish_reason \"error\""#,
            ),
        ] {
            let mut enc =
                ResponsesEncoder::new("glm-5.3", "resp_x".into(), 0, &ClientTools::default());
            let mut out = Vec::new();
            for raw in chunks {
                out.extend(enc.push_chat(&serde_json::from_str::<Value>(raw).unwrap()));
            }
            out.extend(
                enc.push_chat(
                    &serde_json::from_str::<Value>(
                        r#"{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}"#,
                    )
                    .unwrap(),
                ),
            );
            out.extend(enc.finish());
            let sse = String::from_utf8(out).unwrap();
            let events = events_in(&sse);
            assert_eq!(events.last().unwrap(), "response.failed", "{sse}");
            assert!(!events.iter().any(|e| e == "response.completed"), "{sse}");
            assert!(
                !events.iter().any(|e| e == "response.output_item.done"),
                "{sse}"
            );
            assert!(sse.contains(says), "{sse}");
            assert_eq!(
                enc.failure().map(|f| (f.kind, f.error_kind)),
                Some(("overloaded_error", "upstream_stream_error"))
            );
        }
    }

    /// The gateway records a stream's failure through [`Encoder::failure`],
    /// whichever reader fed the Responses writer.
    #[test]
    fn the_encoder_reports_a_responses_failure() {
        let upstream = Upstream::new("bedrock", "claude-opus-5-5");
        for wire in [Wire::AnthropicMessages, Wire::OpenaiChatCompletions] {
            let mut enc = Encoder::for_conversion(
                Translation::new(Wire::OpenaiResponses, wire),
                "m",
                "x".into(),
                0,
                &ClientTools::default(),
                &upstream,
            )
            .unwrap();
            let error = match wire {
                Wire::AnthropicMessages => {
                    r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#
                }
                _ => r#"{"error":{"message":"Overloaded","type":"overloaded"}}"#,
            };
            enc.push(&serde_json::from_str::<Value>(error).unwrap());
            enc.finish();
            assert_eq!(enc.failure().map(|f| f.status), Some(503), "{wire:?}");
        }
    }

    #[test]
    fn sequence_numbers_are_strictly_increasing() {
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text"}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"message_stop"}"#,
        ]);
        let seqs: Vec<u64> = payloads(&sse)
            .iter()
            .map(|v| v["sequence_number"].as_u64().unwrap())
            .collect();
        assert!(seqs.windows(2).all(|w| w[1] > w[0]), "{seqs:?}");
    }

    #[test]
    fn two_output_items_get_distinct_indices() {
        let sse = encode(&[
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text"}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t2","name":"exec"}}"#,
            r#"{"type":"content_block_stop","index":1}"#,
        ]);
        let indices: Vec<u64> = payloads(&sse)
            .iter()
            .filter(|v| v["type"] == "response.output_item.done")
            .map(|v| v["output_index"].as_u64().unwrap())
            .collect();
        assert_eq!(indices, vec![0, 1]);
    }

    // ---- hosted web search, both ways ----

    /// Claude Code 2.1.303's WebSearch request, captured against a mock.
    const CLAUDE_CODE_WEB_SEARCH: &str = r#"{
        "model": "m", "max_tokens": 64000, "stream": true,
        "thinking": {"type": "disabled"}, "output_config": {"effort": "high"},
        "tool_choice": {"type": "tool", "name": "web_search"},
        "tools": [{"type": "web_search_20250305", "name": "web_search", "max_uses": 8}],
        "messages": [{"role": "user", "content": "Perform a web search for the query: latest rust"}]}"#;

    /// The search is the upstream's own tool on both wires, so it goes across
    /// as one: not as an empty function the model can only pretend to call.
    /// Responses has no per-request cap, so `max_uses` is named as dropped.
    #[test]
    fn claude_codes_web_search_reaches_a_responses_model_as_its_hosted_search() {
        let t = anthropic_to_responses(CLAUDE_CODE_WEB_SEARCH.as_bytes(), &openai("gpt-6-luna"))
            .unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        assert_eq!(out["tools"], json!([{"type": "web_search"}]));
        assert_eq!(out["tool_choice"], "required", "forced, and not a function");
        assert!(
            out["include"]
                .as_array()
                .unwrap()
                .contains(&json!("web_search_call.action.sources")),
            "{out}"
        );
        assert!(
            t.dropped.contains(&"tools.web_search.max_uses".to_string()),
            "{:?}",
            t.dropped
        );

        let located = to_responses(
            r#"{"messages":[{"role":"user","content":"coffee near me"}],
                "tools":[{"type":"web_search_20250305","name":"web_search",
                          "user_location":{"type":"approximate","city":"London","country":"GB"}}]}"#,
        );
        assert_eq!(
            located["tools"],
            json!([{"type": "web_search",
                    "user_location": {"type": "approximate", "city": "London", "country": "GB"}}])
        );
    }

    /// OpenAI's stream for one search, as gpt-6-luna sent it on 2026-10-19,
    /// trimmed: the call opens, reports progress, and finishes with its query
    /// and sources; the answer cites one of them.
    const OPENAI_WEB_SEARCH: [&str; 11] = [
        r#"{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}"#,
        r#"{"type":"response.output_item.added","output_index":0,"item":{"id":"ws_1","type":"web_search_call","status":"in_progress"}}"#,
        r#"{"type":"response.web_search_call.in_progress","item_id":"ws_1","output_index":0}"#,
        r#"{"type":"response.web_search_call.searching","item_id":"ws_1","output_index":0}"#,
        r#"{"type":"response.web_search_call.completed","item_id":"ws_1","output_index":0}"#,
        r#"{"type":"response.output_item.done","output_index":0,"item":{"id":"ws_1","type":"web_search_call","status":"completed",
            "action":{"type":"search","query":"latest rust","queries":["latest rust"],
                      "sources":[{"type":"url","url":"https://blog.rust-lang.org/"}]}}}"#,
        r#"{"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","status":"in_progress","content":[],"role":"assistant"}}"#,
        r#"{"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"Rust 1.99 is out."}"#,
        r#"{"type":"response.output_text.annotation.added","item_id":"msg_1","output_index":1,"content_index":0,"annotation_index":0,
            "annotation":{"type":"url_citation","start_index":0,"end_index":17,"title":"Rust Blog","url":"https://blog.rust-lang.org/"}}"#,
        r#"{"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","status":"completed","role":"assistant",
            "content":[{"type":"output_text","text":"Rust 1.99 is out.","annotations":[]}]}}"#,
        r#"{"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":20,"output_tokens":5}}}"#,
    ];

    /// What Claude Code's WebSearch reads: a `server_tool_use` naming the
    /// query, then a `web_search_tool_result` listing what was found. The
    /// answer keeps its citation. A server tool is not the client's to run, so
    /// the turn ends on `end_turn`, not `tool_use`.
    #[test]
    fn a_responses_web_search_comes_back_as_anthropic_server_tool_blocks() {
        let sse = encode_anthropic_from(openai("gpt-6-luna"), &OPENAI_WEB_SEARCH);
        let message = crate::fold::anthropic_message(sse.as_bytes()).expect("a whole message");
        let content = message["content"].as_array().unwrap();
        assert_eq!(
            content[0],
            json!({"type": "server_tool_use", "id": "ws_1", "name": "web_search",
                   "input": {"type": "search", "query": "latest rust", "queries": ["latest rust"]}})
        );
        assert_eq!(content[1]["type"], "web_search_tool_result");
        assert_eq!(content[1]["tool_use_id"], "ws_1");
        assert_eq!(
            content[1]["content"][0]["url"], "https://blog.rust-lang.org/",
            "{message}"
        );
        assert_eq!(content[1]["content"][0]["type"], "web_search_result");
        assert_eq!(content[2]["type"], "text");
        assert_eq!(content[2]["text"], "Rust 1.99 is out.");
        assert_eq!(
            content[2]["citations"],
            json!([{"type": "web_search_result_location", "url": "https://blog.rust-lang.org/",
                    "title": "Rust Blog", "cited_text": "Rust 1.99 is out.", "encrypted_index": ""}])
        );
        assert_eq!(message["stop_reason"], "end_turn");
    }

    /// A search this upstream ran goes back to it as the call it was, ahead
    /// of the answer it informed. One Anthropic ran has nothing on this wire
    /// to become, and is named as dropped rather than invented.
    #[test]
    fn a_web_search_in_history_goes_back_as_the_call_it_was() {
        let t = anthropic_to_responses(
            br#"{"messages":[
                {"role":"user","content":"latest rust?"},
                {"role":"assistant","content":[
                    {"type":"server_tool_use","id":"ws_1","name":"web_search","input":{"query":"latest rust"}},
                    {"type":"web_search_tool_result","tool_use_id":"ws_1","content":[
                        {"type":"web_search_result","url":"https://blog.rust-lang.org/","title":"x","encrypted_content":""}]},
                    {"type":"text","text":"Rust 1.99."}]},
                {"role":"assistant","content":[
                    {"type":"server_tool_use","id":"srvtoolu_9","name":"web_search","input":{"query":"q"}},
                    {"type":"web_search_tool_result","tool_use_id":"srvtoolu_9","content":[]},
                    {"type":"text","text":"From Claude."}]},
                {"role":"user","content":"thanks"}]}"#,
            &openai("gpt-6-luna"),
        )
        .unwrap();
        let out: Value = serde_json::from_slice(&t.body).unwrap();
        let input = out["input"].as_array().unwrap();
        assert_eq!(
            input[1],
            json!({"type": "web_search_call", "id": "ws_1", "status": "completed",
                   "action": {"type": "search", "query": "latest rust"}})
        );
        assert_eq!(input[2]["role"], "assistant");
        assert!(
            !input.iter().any(|item| item["id"] == "srvtoolu_9"),
            "{input:?}"
        );
        assert!(
            t.dropped.contains(&"web_search_history".to_string()),
            "{:?}",
            t.dropped
        );
    }

    /// Codex declares Responses' search; an Anthropic model gets its own. A
    /// forced choice stays forced. Codex's cached-only search has no Anthropic
    /// equivalent -- live search is not what was asked for -- so it is named
    /// as dropped. Its earlier calls cannot be rebuilt into blocks Anthropic
    /// accepts, and are left out without touching the turns around them.
    #[test]
    fn codexs_web_search_reaches_an_anthropic_model_as_its_server_tool() {
        let out = translate(
            r#"{"input":[
                {"role":"user","content":[{"type":"input_text","text":"latest rust?"}]},
                {"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"latest rust"}},
                {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Rust 1.99."}]},
                {"role":"user","content":[{"type":"input_text","text":"thanks"}]}],
                "tools":[{"type":"web_search","external_web_access":true},
                         {"type":"function","name":"exec","parameters":{"type":"object"}}],
                "tool_choice":{"type":"web_search"}}"#,
        );
        let body: Value = serde_json::from_slice(&out.body).unwrap();
        assert_eq!(
            body["tools"][0],
            json!({"type": "web_search_20250305", "name": "web_search"})
        );
        assert_eq!(
            body["tool_choice"],
            json!({"type": "tool", "name": "web_search"})
        );
        let roles: Vec<&str> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["user", "assistant", "user"]);
        assert!(
            out.dropped.contains(&"web_search_history".to_string()),
            "{:?}",
            out.dropped
        );

        let cached = translate(
            r#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}],
                "tools":[{"type":"web_search","external_web_access":false}]}"#,
        );
        let body: Value = serde_json::from_slice(&cached.body).unwrap();
        assert!(body.get("tools").is_none(), "{body}");
        assert!(
            cached
                .dropped
                .contains(&"tools.web_search.external_web_access".to_string()),
            "{:?}",
            cached.dropped
        );
    }

    /// An Anthropic search, as Codex reads one: a `web_search_call` naming the
    /// query, never a function call for Codex to run. The cited answer keeps
    /// its source as a `url_citation`.
    #[test]
    fn an_anthropic_web_search_comes_back_to_codex_as_a_web_search_call() {
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}"#,
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"latest rust\"}"}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[
                {"type":"web_search_result","url":"https://blog.rust-lang.org/","title":"Rust Blog","encrypted_content":"e"}]}}"#,
            r#"{"type":"content_block_stop","index":1}"#,
            r#"{"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}"#,
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location",
                "url":"https://blog.rust-lang.org/","title":"Rust Blog","cited_text":"Rust 1.99 is out","encrypted_index":"i"}}}"#,
            r#"{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Rust 1.99."}}"#,
            r#"{"type":"content_block_stop","index":2}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}"#,
            r#"{"type":"message_stop"}"#,
        ]);
        let events = payloads(&sse);
        let done: Vec<&Value> = events
            .iter()
            .filter(|e| e["type"] == "response.output_item.done")
            .collect();
        assert_eq!(
            done[0]["item"],
            json!({"id": "ws_srvtoolu_1", "type": "web_search_call", "status": "completed",
                   "action": {"type": "search", "query": "latest rust"}})
        );
        assert_eq!(done[0]["output_index"], 0);
        assert_eq!(done[1]["output_index"], 1, "the result opens no item");
        assert_eq!(
            done[1]["item"]["content"][0]["annotations"],
            json!([{"type": "url_citation", "url": "https://blog.rust-lang.org/",
                    "title": "Rust Blog", "start_index": 0, "end_index": 10}])
        );
        assert!(
            !events.iter().any(|e| e["item"]["type"] == "function_call"),
            "{sse}"
        );
    }

    /// Meta's Messages endpoint, 2026-10-19: the query arrives whole in the
    /// block's own `input`, with no delta after it, and a search can go on to
    /// open a page it found. Each is the call Codex knows it as.
    #[test]
    fn a_search_stated_up_front_or_opening_a_page_reaches_codex_as_such() {
        let sse = encode(&[
            r#"{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"s1","name":"web_search",
                "input":{"queries":["latest rust"],"query":"latest rust"}}}"#,
            r#"{"type":"content_block_stop","index":0}"#,
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"s2","name":"web_search",
                "input":{"type":"open_page","url":"https://blog.rust-lang.org/"}}}"#,
            r#"{"type":"content_block_stop","index":1}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}"#,
            r#"{"type":"message_stop"}"#,
        ]);
        let actions: Vec<Value> = payloads(&sse)
            .iter()
            .filter(|e| e["type"] == "response.output_item.done")
            .map(|e| e["item"]["action"].clone())
            .collect();
        assert_eq!(
            actions,
            vec![
                json!({"type": "search", "query": "latest rust", "queries": ["latest rust"]}),
                json!({"type": "open_page", "url": "https://blog.rust-lang.org/"}),
            ]
        );
    }

    /// Both wires restrict a search the same two ways, one at a time: Anthropic
    /// with `allowed_domains` or `blocked_domains` on the tool, Responses with
    /// the same lists under `filters`. Dropped, a restricted search would come
    /// back unrestricted -- reading what the client excluded.
    #[test]
    fn a_restricted_search_stays_restricted_across_the_wires() {
        for list in ["allowed_domains", "blocked_domains"] {
            let t = anthropic_to_responses(
                format!(
                    r#"{{"messages":[{{"role":"user","content":"rust"}}],
                        "tools":[{{"type":"web_search_20250305","name":"web_search","{list}":["docs.rs"]}}]}}"#
                )
                .as_bytes(),
                &openai("gpt-6-luna"),
            )
            .unwrap();
            let out: Value = serde_json::from_slice(&t.body).unwrap();
            assert_eq!(
                out["tools"],
                json!([{"type": "web_search", "filters": {list: ["docs.rs"]}}]),
                "{list}"
            );
            assert!(
                t.dropped.iter().all(|d| !d.contains(list)),
                "{:?}",
                t.dropped
            );

            let back = translate(&format!(
                r#"{{"input":[{{"role":"user","content":[{{"type":"input_text","text":"rust"}}]}}],
                    "tools":[{{"type":"web_search","filters":{{"{list}":["docs.rs"]}}}}]}}"#
            ));
            let body: Value = serde_json::from_slice(&back.body).unwrap();
            assert_eq!(
                body["tools"][0],
                json!({"type": "web_search_20250305", "name": "web_search", list: ["docs.rs"]}),
                "{list}"
            );
            assert!(
                back.dropped.iter().all(|d| !d.contains("filters")),
                "{:?}",
                back.dropped
            );
        }
    }

    /// A search that opened a page, or looked for a pattern in one, comes back
    /// to the client and goes back upstream as exactly that -- not as a
    /// search for a query it never had.
    #[test]
    fn a_search_action_survives_the_round_trip() {
        let find =
            r#"{"type":"find_in_page","url":"https://blog.rust-lang.org/","pattern":"1.99"}"#;
        let sse = encode_anthropic_from(
            openai("gpt-6-luna"),
            &[
                r#"{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}"#,
                r#"{"type":"response.output_item.added","output_index":0,"item":{"id":"ws_7","type":"web_search_call","status":"in_progress"}}"#,
                &format!(
                    r#"{{"type":"response.output_item.done","output_index":0,"item":{{"id":"ws_7","type":"web_search_call","status":"completed","action":{find}}}}}"#
                ),
                r#"{"type":"response.completed","response":{"id":"resp_1","status":"completed"}}"#,
            ],
        );
        let message = crate::fold::anthropic_message(sse.as_bytes()).unwrap();
        let action: Value = serde_json::from_str(find).unwrap();
        assert_eq!(message["content"][0]["input"], action);

        let history = json!({"messages": [
            {"role": "user", "content": "find it"},
            {"role": "assistant", "content": message["content"]},
            {"role": "user", "content": "thanks"},
        ]});
        let out = to_responses(&history.to_string());
        assert_eq!(
            out["input"][1],
            json!({"type": "web_search_call", "id": "ws_7", "status": "completed", "action": action})
        );
    }

    /// Chat completions has no provider-run search, so there is nothing to
    /// carry it as. It is named as dropped -- never sent as a function the
    /// model would call and nothing would answer.
    #[test]
    fn hosted_search_has_no_chat_completions_equivalent() {
        let (out, dropped) = to_chat(CLAUDE_CODE_WEB_SEARCH);
        assert!(out.get("tools").is_none(), "{out}");
        assert!(out.get("tool_choice").is_none(), "{out}");
        assert!(
            dropped.contains(&"tools.web_search".to_string()),
            "{dropped:?}"
        );

        let codex = responses_to_chat_completions(
            br#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hi"}]}],
                 "tools":[{"type":"web_search","external_web_access":true}]}"#,
            "glm-5.3",
        )
        .unwrap();
        let out: Value = serde_json::from_slice(&codex.body).unwrap();
        assert!(out.get("tools").is_none(), "{out}");
        assert!(
            codex.dropped.contains(&"tools.web_search".to_string()),
            "{:?}",
            codex.dropped
        );
    }

    #[test]
    fn gemini_converts_requests_and_encodes_streams_across_all_three_target_wires() {
        assert!(adapter_exists(
            Wire::GeminiGenerateContent,
            Wire::AnthropicMessages
        ));
        assert!(adapter_exists(
            Wire::GeminiGenerateContent,
            Wire::OpenaiResponses
        ));
        assert!(adapter_exists(
            Wire::GeminiGenerateContent,
            Wire::OpenaiChatCompletions
        ));

        let gemini_req = json!({
            "systemInstruction": {
                "parts": [{"text": "You are Antigravity.\n<user_information>\nConversation ID: c1\n</user_information>"}]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": "Read /a.png"},
                        {"inlineData": {"mimeType": "image/png", "data": "iVBORw=="}}
                    ]
                },
                {
                    "role": "model",
                    "parts": [
                        {"thought": true, "text": "Reading file."},
                        {"functionCall": {"name": "read_file", "args": {"Path": "/a.png"}}}
                    ]
                },
                {
                    "role": "user",
                    "parts": [
                        {"functionResponse": {"name": "read_file", "response": {"output": "ok"}}}
                    ]
                }
            ],
            "tools": [{
                "functionDeclarations": [{
                    "name": "read_file",
                    "description": "Read a file",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {"Path": {"type": "STRING"}},
                        "required": ["Path"]
                    }
                }]
            }],
            "generationConfig": {
                "maxOutputTokens": 4096,
                "thinkingConfig": {"thinkingLevel": "HIGH", "includeThoughts": true}
            }
        });
        let raw = serde_json::to_vec(&gemini_req).unwrap();
        let claude_up = Upstream::new("bedrock", "us.anthropic.claude-opus-5-5");

        // 1. Gemini -> Anthropic Messages
        let to_anth = request(
            &raw,
            Translation::new(Wire::GeminiGenerateContent, Wire::AnthropicMessages),
            &claude_up,
        )
        .expect("gemini -> anthropic");
        let anth_body: Value = serde_json::from_slice(&to_anth.body).unwrap();
        assert_eq!(anth_body["model"], json!("us.anthropic.claude-opus-5-5"));
        assert_eq!(anth_body["stream"], json!(true));
        assert_eq!(anth_body["thinking"]["type"], json!("adaptive"));
        assert_eq!(anth_body["output_config"]["effort"], json!("high"));
        assert_eq!(
            anth_body["tools"][0]["input_schema"]["type"],
            json!("object")
        );
        assert_eq!(
            anth_body["tools"][0]["input_schema"]["properties"]["Path"]["type"],
            json!("string")
        );
        let minted_id = anth_body["messages"][1]["content"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["type"] == "tool_use")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(!minted_id.is_empty());
        assert_eq!(
            anth_body["messages"][2]["content"][0]["tool_use_id"],
            json!(minted_id)
        );

        // Anthropic SSE -> Gemini SSE
        let mut enc_anth = Encoder::for_conversion(
            Translation::new(Wire::GeminiGenerateContent, Wire::AnthropicMessages),
            "bedrock/claude-opus-5-5",
            "1".into(),
            0,
            &to_anth.client_tools,
            &claude_up,
        )
        .expect("encoder gemini <- anthropic");
        let mut sse_out = Vec::new();
        for ev in [
            json!({"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":50,"cache_read_input_tokens":150,"cache_creation_input_tokens":20,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Checking..."}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"anth_sig_1"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"Path\":\"/b\"}"}}),
            json!({"type":"content_block_stop","index":1}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}),
            json!({"type":"message_stop"}),
        ] {
            sse_out.extend(enc_anth.push(&ev));
        }
        sse_out.extend(enc_anth.finish());
        let folded_anth = crate::fold::gemini_response(&sse_out).expect("folds gemini sse");
        assert_eq!(
            folded_anth["usageMetadata"]["promptTokenCount"],
            json!(220),
            "disjoint 50+150+20 becomes inclusive 220 for Antigravity"
        );
        assert_eq!(
            folded_anth["usageMetadata"]["cachedContentTokenCount"],
            json!(150)
        );
        assert_eq!(
            folded_anth["candidates"][0]["content"]["parts"][1]["functionCall"]["name"],
            json!("read_file")
        );

        // 2. Gemini -> OpenAI Responses & Responses SSE -> Gemini SSE
        let oai_up = Upstream::new("openai-platform", "gpt-6-sol");
        let to_resp = request(
            &raw,
            Translation::new(Wire::GeminiGenerateContent, Wire::OpenaiResponses),
            &oai_up,
        )
        .expect("gemini -> responses");
        let resp_body: Value = serde_json::from_slice(&to_resp.body).unwrap();
        assert_eq!(resp_body["reasoning"]["effort"], json!("high"));
        assert_eq!(resp_body["tools"][0]["parameters"]["type"], json!("object"));

        let mut enc_resp = Encoder::for_conversion(
            Translation::new(Wire::GeminiGenerateContent, Wire::OpenaiResponses),
            "openai-platform/gpt-6-sol",
            "2".into(),
            0,
            &to_resp.client_tools,
            &oai_up,
        )
        .expect("encoder gemini <- responses");
        let mut resp_sse = Vec::new();
        for ev in [
            json!({"type":"response.created","response":{"id":"resp_2","model":"gpt-6-sol"}}),
            json!({"type":"response.output_text.delta","delta":"Hello from GPT"}),
            json!({"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":300,"input_tokens_details":{"cached_tokens":200},"output_tokens":45,"output_tokens_details":{"reasoning_tokens":15}}}}),
        ] {
            resp_sse.extend(enc_resp.push(&ev));
        }
        resp_sse.extend(enc_resp.finish());
        let folded_resp = crate::fold::gemini_response(&resp_sse).expect("folds responses->gemini");
        assert_eq!(
            folded_resp["candidates"][0]["content"]["parts"][0]["text"],
            json!("Hello from GPT")
        );
        assert_eq!(folded_resp["usageMetadata"]["promptTokenCount"], json!(300));
        assert_eq!(
            folded_resp["usageMetadata"]["cachedContentTokenCount"],
            json!(200)
        );
        assert_eq!(
            folded_resp["usageMetadata"]["thoughtsTokenCount"],
            json!(15)
        );

        // 3. Gemini -> OpenAI Chat Completions & Chat SSE -> Gemini SSE
        let chat_up = Upstream::new("deepseek", "deepseek-flash");
        let to_chat = request(
            &raw,
            Translation::new(Wire::GeminiGenerateContent, Wire::OpenaiChatCompletions),
            &chat_up,
        )
        .expect("gemini -> chat");
        let chat_body: Value = serde_json::from_slice(&to_chat.body).unwrap();
        assert_eq!(chat_body["messages"][0]["role"], json!("system"));
        assert_eq!(
            chat_body["messages"][2]["reasoning_content"],
            json!("Reading file.")
        );
        assert_eq!(chat_body["reasoning_effort"], json!("high"));

        let mut enc_chat = Encoder::for_conversion(
            Translation::new(Wire::GeminiGenerateContent, Wire::OpenaiChatCompletions),
            "deepseek/deepseek-flash",
            "3".into(),
            0,
            &to_chat.client_tools,
            &chat_up,
        )
        .expect("encoder gemini <- chat");
        let mut chat_sse = Vec::new();
        for ev in [
            json!({"id":"chat_3","choices":[{"index":0,"delta":{"reasoning_content":"Thinking..."}}]}),
            json!({"id":"chat_3","choices":[{"index":0,"delta":{"content":"Done!"}}]}),
            json!({"id":"chat_3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":80,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":12},"total_tokens":100}}),
        ] {
            chat_sse.extend(enc_chat.push(&ev));
        }
        chat_sse.extend(enc_chat.finish());
        let folded_chat = crate::fold::gemini_response(&chat_sse).expect("folds chat->gemini");
        assert_eq!(
            folded_chat["candidates"][0]["content"]["parts"][0],
            json!({"thought": true, "text": "Thinking..."})
        );
        assert_eq!(
            folded_chat["candidates"][0]["content"]["parts"][1],
            json!({"text": "Done!"})
        );
    }
}

// ---------------------------------------------------------------------------
// The other direction: Anthropic Messages in, OpenAI Responses out.
// ---------------------------------------------------------------------------

/// The client's system prompt as the `developer` item that leads a Responses
/// `input`, or `None` when there is none.
///
/// Not `instructions`: from GPT-6.2 on, OpenAI places that after `input` and
/// bills it uncached on every request, which for a coding agent is its whole
/// prompt every turn. Codex sends its own prompt as `developer` items too, and
/// every Responses host measured follows and caches one as it does
/// `instructions` (2026-12-27).
pub(crate) fn system_item(text: &str) -> Option<Value> {
    (!text.is_empty())
        .then(|| json!({"role": "developer", "content": [{"type": "input_text", "text": text}]}))
}

/// Convert an Anthropic Messages request into a Responses one.
///
/// The mirror of `responses_to_anthropic`, and structurally its inverse:
/// Anthropic nests tool calls and results as *blocks inside* a message, while
/// the Responses shape lifts them out as top-level items. So this pass expands
/// where the other collapsed.
///
/// What does not survive:
///
/// * **Thinking blocks**, other than the ones [`AnthropicEncoder`] wrote to
///   carry this upstream's own reasoning, which go back as the items they
///   were. Anthropic's carry a signature only Anthropic verifies, and another
///   model's or provider's ciphertext is unreadable here. Dropped rather than
///   mangled.
/// * **The thinking budget.** `thinking.budget_tokens` is a token count;
///   `reasoning.effort` is a named level. Deriving one from the other would be a
///   guess, and the models this reaches reason by default anyway, so the request
///   is sent without it and the field is named in `dropped`.
pub fn anthropic_to_responses(
    body: &[u8],
    upstream: &Upstream,
) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let mut input: Vec<Value> = Vec::new();

    // Anthropic's system is a string or an array of text blocks: joined into
    // one item rather than lost.
    let system = match request.get("system") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    };
    input.extend(system_item(&system));

    // Claude Code's search is the Responses API's own client-executed
    // `tool_search`: declared as one, each call to it a `tool_search_call`,
    // and each answer a `tool_search_output` carrying the tools it loaded.
    let tools = request.get("tools");
    let search_tool =
        declared_tool(tools, CLAUDE_CODE_TOOL_SEARCH).map(|_| CLAUDE_CODE_TOOL_SEARCH);
    let mut searches: Vec<&str> = Vec::new();

    for message in request
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");
        let assistant = role == "assistant";

        // Content that stays in a message, versus items that must be lifted
        // out of it. Anthropic puts both in one array. Reasoning that came
        // before anything else in a turn leads it.
        let mut content: Vec<Value> = Vec::new();
        let mut lifted: Vec<Value> = Vec::new();
        let mut leading: Vec<Value> = Vec::new();

        match message.get("content") {
            Some(Value::String(text)) => content.push(json!({
                "type": if assistant { "output_text" } else { "input_text" },
                "text": text,
            })),
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => content.push(json!({
                            "type": if assistant { "output_text" } else { "input_text" },
                            "text": block.get("text").and_then(Value::as_str).unwrap_or(""),
                        })),
                        Some("image") => {
                            if let Some(image) = responses_image(block) {
                                content.push(image);
                            }
                        }
                        Some("document") => match responses_file(block) {
                            Some(file) => content.push(file),
                            None => note_once("document", &mut dropped),
                        },
                        Some("tool_use")
                            if search_tool.is_some()
                                && block.get("name").and_then(Value::as_str) == search_tool =>
                        {
                            let id = block.get("id").and_then(Value::as_str).unwrap_or("");
                            searches.push(id);
                            lifted.push(json!({
                                "type": "tool_search_call",
                                "call_id": id,
                                "execution": "client",
                                "status": "completed",
                                // An object here, unlike a function call's.
                                "arguments": block.get("input").cloned().unwrap_or_else(|| json!({})),
                            }));
                        }
                        Some("tool_use") => lifted.push(json!({
                            "type": "function_call",
                            "call_id": block.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": block.get("name").and_then(Value::as_str).unwrap_or(""),
                            // Responses carries arguments as a JSON *string*.
                            "arguments": block
                                .get("input")
                                .map(|v| v.to_string())
                                .unwrap_or_else(|| "{}".into()),
                        })),
                        Some("tool_result")
                            if block
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .is_some_and(|id| searches.contains(&id)) =>
                        {
                            lifted.push(json!({
                                "type": "tool_search_output",
                                "call_id": block.get("tool_use_id"),
                                "execution": "client",
                                "status": "completed",
                                "tools": loaded_tools(block.get("content"), tools, &mut dropped),
                            }))
                        }
                        Some("tool_result") => lifted.push(json!({
                            "type": "function_call_output",
                            "call_id": block
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .unwrap_or(""),
                            "output": responses_tool_output(block.get("content"), tools, &mut dropped),
                        })),
                        Some("thinking") if assistant => match carried_reasoning(block, upstream) {
                            Some(item) if content.is_empty() && lifted.is_empty() => {
                                leading.push(item)
                            }
                            Some(item) => lifted.push(item),
                            None => note_once("thinking_blocks", &mut dropped),
                        },
                        Some("thinking") | Some("redacted_thinking") => {
                            note_once("thinking_blocks", &mut dropped)
                        }
                        // A search a Responses upstream ran -- its id is that
                        // item's -- goes back as the item, ahead of the answer
                        // it informed. One Anthropic ran has nothing here to be.
                        Some("server_tool_use") if assistant && is_responses_search(block) => {
                            leading.push(json!({
                                "type": "web_search_call",
                                "id": block.get("id"),
                                "status": "completed",
                                "action": search_action(block.get("input")),
                            }))
                        }
                        Some("server_tool_use") => {
                            let name = block.get("name").and_then(Value::as_str);
                            if name == Some(WEB_SEARCH) {
                                note_once("web_search_history", &mut dropped)
                            } else {
                                note_once("server_tool_use", &mut dropped)
                            }
                        }
                        // What a search found is not resent on Responses: the
                        // upstream reads the call and the answer that cites it.
                        Some("web_search_tool_result") => {}
                        _ => {}
                    }
                }
            }
            _ => {}
        }

        // An assistant's text leads into its calls, and the calls stay together.
        // A user's results answer those calls, so they come before its text:
        // a message between parallel calls and their outputs is refused.
        let mut message = (!content.is_empty()).then(|| json!({"role": role, "content": content}));
        if assistant {
            // Text before a call is a preamble. Anthropic blocks cannot carry
            // the `phase` the upstream stamped on it, so it is restated from
            // the shape here; without it the text reads as a final answer, and
            // the model learns to end a turn on a preamble. An answer is left
            // unmarked, which is what an answer is.
            let calls = lifted.iter().any(|item| item["type"] == "function_call");
            if let (Some(message), true) = (message.as_mut(), calls) {
                message["phase"] = json!("commentary");
            }
            input.extend(leading);
            input.extend(message);
            input.extend(lifted);
        } else {
            input.extend(lifted);
            input.extend(message);
        }
    }

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream.model));
    out.insert("input".into(), Value::Array(input));

    let mut searches_web = false;
    if let Some(tools) = tools.and_then(Value::as_array) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|tool| {
                if crate::capability::is_hosted_search(tool) {
                    searches_web = true;
                    return Some(responses_web_search(tool, &mut dropped));
                }
                let (name, description, parameters) = function_parts(tool)?;
                if Some(name) == search_tool {
                    return Some(json!({
                        "type": "tool_search",
                        "execution": "client",
                        "description": description,
                        "parameters": parameters,
                    }));
                }
                Some(responses_function(tool, name, description, parameters))
            })
            .collect();
        if !converted.is_empty() {
            out.insert("tools".into(), Value::Array(converted));
        }
    }
    // A search lists what it found only when asked to, and that list is what
    // the client's `web_search_tool_result` is made of.
    if searches_web {
        out.insert("include".into(), json!(["web_search_call.action.sources"]));
    }

    if let Some(max) = request.get("max_tokens").and_then(Value::as_u64) {
        out.insert("max_output_tokens".into(), json!(max));
    }
    if let Some(temp) = request.get("temperature") {
        out.insert("temperature".into(), temp.clone());
    }

    // What the client asked for, which is not what the upstream is asked for:
    // only a stream is read back, and one the client did not want is folded
    // into a single body on the way out (`crate::fold`).
    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    out.insert("stream".into(), json!(true));
    // Nothing here should be persisted at the provider: the gateway is the only
    // thing that needs to see a conversation whole, and it already does.
    out.insert("store".into(), json!(false));

    if let Some(effort) = effort_from_anthropic(request) {
        out.insert("reasoning".into(), json!({"effort": effort.openai_label()}));
    }
    if let Some(format) = format_from_anthropic(request, &mut dropped) {
        out.insert("text".into(), json!({"format": format}));
    }

    if let Some(choice) = request.get("tool_choice") {
        // Claude Code forces its search by name. Responses has no function of
        // that name to force, and requires a call instead.
        let converted = if names_hosted_search(choice, tools) {
            Some(json!("required"))
        } else {
            tool_choice_to_openai(choice, false)
        };
        if let Some(converted) = converted {
            out.insert("tool_choice".into(), converted);
        }
        if choice
            .get("disable_parallel_tool_use")
            .and_then(Value::as_bool)
            == Some(true)
        {
            out.insert("parallel_tool_calls".into(), json!(false));
        }
    }

    for field in ["top_k", "metadata", "stop_sequences"] {
        if request.contains_key(field) {
            dropped.push(field.to_string());
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream,
        dropped,
        // Neither of these shapes has a freeform-tool concept, but a search
        // comes back as a call to the tool the client searches with.
        client_tools: ClientTools {
            search_tool: search_tool.map(str::to_string),
            ..ClientTools::default()
        },
    })
}

/// A search block's input as a Responses action: the action as the upstream
/// stated it, which [`AnthropicEncoder`] carries whole, or a search for the
/// query an Anthropic-shaped input names.
fn search_action(input: Option<&Value>) -> Value {
    let mut action = input
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    action
        .entry("type")
        .or_insert_with(|| Value::String("search".into()));
    if action["type"] == "search" && !action.contains_key("query") {
        action.insert("query".into(), Value::String(String::new()));
    }
    Value::Object(action)
}

/// A `server_tool_use` for a search a Responses upstream ran: the item's own
/// id, which the call kept on its way to the client.
fn is_responses_search(block: &Value) -> bool {
    block.get("name").and_then(Value::as_str) == Some(WEB_SEARCH)
        && block
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| id.starts_with("ws_"))
}

/// An Anthropic tool's name, description and parameter schema: what both
/// OpenAI shapes declare a function with.
fn function_parts(tool: &Value) -> Option<(&str, &str, Value)> {
    let name = tool.get("name").and_then(Value::as_str)?;
    let description = tool
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let parameters = tool
        .get("input_schema")
        .cloned()
        .map(portable_patterns)
        .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
    Some((name, description, parameters))
}

/// An Anthropic tool as a Responses function. A deferred tool stays deferred:
/// the Responses API has the same `defer_loading`, and loads the tool when a
/// `tool_search_output` names it.
fn responses_function(tool: &Value, name: &str, description: &str, parameters: Value) -> Value {
    let mut function = json!({
        "type": "function",
        "name": name,
        "description": description,
        "parameters": parameters,
    });
    if tool.get("defer_loading").and_then(Value::as_bool) == Some(true) {
        function["defer_loading"] = json!(true);
    }
    function
}

/// The tool a request declares under `name`.
fn declared_tool<'a>(tools: Option<&'a Value>, name: &str) -> Option<&'a Value> {
    tools
        .and_then(Value::as_array)?
        .iter()
        .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
}

/// The tools a search's `tool_reference` blocks name, as the request declares
/// them. A search that matched nothing says so in text, and loads nothing.
fn loaded_tools(
    content: Option<&Value>,
    tools: Option<&Value>,
    dropped: &mut Vec<String>,
) -> Value {
    let mut loaded = Vec::new();
    for reference in content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_reference"))
    {
        let name = reference
            .get("tool_name")
            .and_then(Value::as_str)
            .unwrap_or("");
        // A tool the request does not declare has no definition to load.
        match declared_tool(tools, name).and_then(|tool| Some((tool, function_parts(tool)?))) {
            Some((tool, (name, description, parameters))) => {
                loaded.push(responses_function(tool, name, description, parameters))
            }
            None => note_once("tool_reference", dropped),
        }
    }
    Value::Array(loaded)
}

/// The reasoning item a thinking block carries, when `upstream` issued it.
///
/// Anything else -- Anthropic's own thinking, another model's or provider's
/// item, a signature that does not parse -- is `None`, and left out.
fn carried_reasoning(block: &Value, upstream: &Upstream) -> Option<Value> {
    let carried = block
        .get("signature")?
        .as_str()?
        .strip_prefix(REASONING_SIGNATURE_PREFIX)?;
    let carried: Value = serde_json::from_str(carried).ok()?;
    if carried["provider"] != upstream.provider.as_str()
        || carried["model"] != upstream.model.as_str()
    {
        return None;
    }
    carried.get("item").cloned()
}

/// Convert an Anthropic Messages request into a chat-completions one.
///
/// The two shapes disagree about *where* things live rather than what they
/// mean. Anthropic puts every block in one content array; chat-completions
/// spreads them across message roles. A tool result is the clearest case: it
/// arrives inside a **user** message and has to leave as a `role: "tool"`
/// message of its own, positioned after the assistant turn that called it.
pub fn anthropic_to_chat_completions(
    body: &[u8],
    upstream_model: &str,
) -> Result<Translated, TranslateError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| TranslateError::NotAnObject)?;
    let Some(request) = value.as_object() else {
        return Err(TranslateError::NotAnObject);
    };

    let mut dropped = Vec::new();
    let note = |field: &str, dropped: &mut Vec<String>| {
        if !dropped.iter().any(|d| d == field) {
            dropped.push(field.to_string());
        }
    };

    let mut messages: Vec<Value> = Vec::new();

    // Anthropic's system is a string or an array of text blocks. Here it is an
    // ordinary message that happens to come first.
    let system = match request.get("system") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => {
            if blocks.iter().any(|b| b.get("cache_control").is_some()) {
                note("cache_control", &mut dropped);
            }
            blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n\n")
        }
        _ => String::new(),
    };
    if !system.is_empty() {
        messages.push(json!({"role": "system", "content": system}));
    }

    for message in request
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");

        let mut text_parts: Vec<String> = Vec::new();
        let mut reasoning: Vec<String> = Vec::new();
        let mut tool_calls: Vec<Value> = Vec::new();
        let mut tool_messages: Vec<Value> = Vec::new();
        // Images and files, which only a part list carries.
        let mut attachments: Vec<Value> = Vec::new();
        // A Gemini thought signature, carried in a thinking block, waiting for
        // the tool call it belongs on.
        let mut gemini_signature: Option<String> = None;

        match message.get("content") {
            Some(Value::String(text)) => text_parts.push(text.clone()),
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    if block.get("cache_control").is_some() {
                        note("cache_control", &mut dropped);
                    }
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => text_parts.push(
                            block
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                        ),
                        Some("image") => {
                            if let Some(part) = chat_image(block) {
                                attachments.push(part);
                            }
                        }
                        Some("document") => match chat_file(block) {
                            Some(part) => attachments.push(part),
                            None => note("document", &mut dropped),
                        },
                        // Carried, not dropped: a provider in thinking mode can
                        // refuse a turn whose history omits the reasoning it
                        // produced. See docs/internal/chat-completions-adapter.md.
                        Some("thinking") => {
                            if let Some(signature) = block
                                .get("signature")
                                .and_then(Value::as_str)
                                .and_then(|s| s.strip_prefix(GEMINI_SIGNATURE_PREFIX))
                            {
                                gemini_signature = Some(signature.to_string());
                            } else if let Some(text) = block.get("thinking").and_then(Value::as_str)
                            {
                                if !text.is_empty() {
                                    reasoning.push(text.to_string());
                                }
                            }
                        }
                        // Ciphertext issued by another provider, and meaningless
                        // to this one.
                        Some("redacted_thinking") => note("redacted_thinking", &mut dropped),
                        Some("tool_use") => {
                            let mut call = json!({
                                "id": block.get("id").and_then(Value::as_str).unwrap_or(""),
                                "type": "function",
                                "function": {
                                    "name": block.get("name").and_then(Value::as_str).unwrap_or(""),
                                    // A JSON *string*, not an object.
                                    "arguments": block
                                        .get("input")
                                        .map(|v| v.to_string())
                                        .unwrap_or_else(|| "{}".into()),
                                }
                            });
                            // Only to the model that issued it: history moved to
                            // another host leaves the signature behind.
                            if let Some(signature) = gemini_signature.take() {
                                if is_gemini(upstream_model) {
                                    call["extra_content"] =
                                        json!({"google": {"thought_signature": signature}});
                                }
                            }
                            tool_calls.push(call);
                        }
                        Some("tool_result") => {
                            let parts = tool_result_parts(
                                block.get("content"),
                                request.get("tools"),
                                &mut dropped,
                            );
                            tool_messages.push(json!({
                                "role": "tool",
                                "tool_call_id": block
                                    .get("tool_use_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or(""),
                                "content": tool_result_text(&parts),
                            }));
                            // `role: "tool"` content is text only, so an image
                            // or file inside a result would vanish. It rides
                            // along in the message this block came from instead.
                            for part in &parts {
                                let (converted, field) = match part {
                                    ResultPart::Text(_) => continue,
                                    ResultPart::Image(image) => {
                                        (chat_image(image), "tool_result.image")
                                    }
                                    ResultPart::Document(document) => {
                                        (chat_file(document), "tool_result.document")
                                    }
                                };
                                match converted {
                                    Some(attachment) => attachments.push(attachment),
                                    None => note(field, &mut dropped),
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }

        // Results answer the previous assistant turn, so they precede whatever
        // else this message carries.
        messages.extend(tool_messages);

        let has_text = !text_parts.is_empty();
        if has_text || !attachments.is_empty() || !tool_calls.is_empty() || !reasoning.is_empty() {
            let mut out = Map::new();
            out.insert("role".into(), json!(role));
            if attachments.is_empty() {
                // A plain string is what every OpenAI-compatible server takes;
                // the array form exists only to carry an image or a file.
                out.insert(
                    "content".into(),
                    // `""` rather than `null` when there is no text: the
                    // spec allows both, and Together's gpt-oss answers a
                    // `null` beside `tool_calls` with "prompt cannot be
                    // empty" -- every second turn of a tool call, refused.
                    if has_text {
                        json!(text_parts.join("\n"))
                    } else {
                        json!("")
                    },
                );
            } else {
                let mut parts: Vec<Value> = text_parts
                    .iter()
                    .map(|text| json!({"type": "text", "text": text}))
                    .collect();
                parts.extend(attachments);
                out.insert("content".into(), Value::Array(parts));
            }
            if !reasoning.is_empty() {
                out.insert("reasoning_content".into(), json!(reasoning.join("\n\n")));
            }
            if !tool_calls.is_empty() {
                out.insert("tool_calls".into(), Value::Array(tool_calls));
            }
            messages.push(Value::Object(out));
        }
    }

    if is_gemini(upstream_model) {
        sign_gemini_turn(&mut messages);
    }

    let mut out = Map::new();
    out.insert("model".into(), json!(upstream_model));
    out.insert("messages".into(), Value::Array(messages));

    if let Some(tools) = request.get("tools").and_then(Value::as_array) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|tool| {
                // Chat completions has no provider-run search to carry one as.
                if crate::capability::is_hosted_search(tool) {
                    note("tools.web_search", &mut dropped);
                    return None;
                }
                let (name, description, parameters) = function_parts(tool)?;
                Some(json!({
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": description,
                        "parameters": parameters,
                    }
                }))
            })
            .collect();
        if !converted.is_empty() {
            out.insert("tools".into(), Value::Array(converted));
        }
    }

    if let Some(max) = request.get("max_tokens").and_then(Value::as_u64) {
        out.insert("max_tokens".into(), json!(max));
    }
    for (from, to) in [("temperature", "temperature"), ("top_p", "top_p")] {
        if let Some(value) = request.get(from) {
            out.insert(to.into(), value.clone());
        }
    }
    if let Some(stop) = request.get("stop_sequences") {
        out.insert("stop".into(), stop.clone());
    }

    // What the client asked for, which is not what the upstream is asked for:
    // only a stream is read back, and one the client did not want is folded
    // into a single body on the way out (`crate::fold`).
    let stream = request
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    out.insert("stream".into(), json!(true));
    // Without this an OpenAI-compatible stream carries no usage at all, and
    // every turn on this path would price as `UsageAbsent`.
    out.insert("stream_options".into(), json!({"include_usage": true}));

    if let Some(effort) = effort_from_anthropic(request) {
        out.insert("reasoning_effort".into(), json!(effort.openai_label()));
    }
    if let Some(format) = format_from_anthropic(request, &mut dropped)
        .as_ref()
        .and_then(chat_response_format)
    {
        out.insert("response_format".into(), format);
    }

    if let Some(choice) = request.get("tool_choice") {
        match tool_choice_to_openai(choice, true)
            .filter(|_| !names_hosted_search(choice, request.get("tools")))
        {
            Some(converted) => {
                out.insert("tool_choice".into(), converted);
            }
            None => note("tool_choice", &mut dropped),
        }
        if choice
            .get("disable_parallel_tool_use")
            .and_then(Value::as_bool)
            == Some(true)
        {
            out.insert("parallel_tool_calls".into(), json!(false));
        }
    }

    for field in ["top_k", "metadata"] {
        if request.contains_key(field) {
            note(field, &mut dropped);
        }
    }

    Ok(Translated {
        body: serde_json::to_vec(&Value::Object(out)).unwrap_or_default(),
        stream,
        dropped,
        // Neither of these shapes has a freeform-tool concept.
        client_tools: ClientTools::default(),
    })
}

/// An image as chat-completions carries it: a data URL inside an `image_url`.
fn chat_image(block: &Value) -> Option<Value> {
    let source = block.get("source")?;
    let media = source.get("media_type").and_then(Value::as_str)?;
    let data = source.get("data").and_then(Value::as_str)?;
    Some(json!({
        "type": "image_url",
        "image_url": {"url": format!("data:{media};base64,{data}")},
    }))
}

/// An Anthropic image block as a Responses one. Both carry base64; only the
/// spelling differs.
fn responses_image(block: &Value) -> Option<Value> {
    let source = block.get("source")?;
    let media = source.get("media_type").and_then(Value::as_str)?;
    let data = source.get("data").and_then(Value::as_str)?;
    Some(json!({
        "type": "input_image",
        "image_url": format!("data:{media};base64,{data}"),
    }))
}

/// An Anthropic `document` as a Responses `input_file`: by its bytes, which a
/// Responses file must name, or by its URL. One in Anthropic's file store, or
/// written out as text, has nothing here to become.
fn responses_file(block: &Value) -> Option<Value> {
    let source = block.get("source")?;
    if source.get("type").and_then(Value::as_str) == Some("url") {
        let url = source.get("url").and_then(Value::as_str)?;
        return Some(json!({"type": "input_file", "file_url": url}));
    }
    Some(json!({
        "type": "input_file",
        "filename": document_name(block),
        "file_data": document_data_url(source)?,
    }))
}

/// An Anthropic `document` as a chat-completions `file` part, which carries a
/// file by its bytes only.
fn chat_file(block: &Value) -> Option<Value> {
    let data = document_data_url(block.get("source")?)?;
    Some(json!({"type": "file", "file": {"filename": document_name(block), "file_data": data}}))
}

/// A `base64` document source as a data URL, when it is a PDF: the one kind a
/// document carries as bytes, and the one kind a chat file part takes. A
/// `text` source has a media type and data too, but its data is the text
/// itself.
fn document_data_url(source: &Value) -> Option<String> {
    if source.get("type").and_then(Value::as_str) != Some("base64") {
        return None;
    }
    let media = source
        .get("media_type")
        .and_then(Value::as_str)
        .filter(|media| *media == PDF)?;
    let data = source.get("data").and_then(Value::as_str)?;
    Some(format!("data:{media};base64,{data}"))
}

fn document_name(block: &Value) -> &str {
    block
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or(UNNAMED_FILE)
}

/// A tool schema with every `\0` in its regexes spelled `\x00`.
///
/// JSON Schema patterns are ECMA-262, where `\0` is the NUL character. An
/// engine with no octal escapes reads a backslash-digit as a backreference
/// instead and refuses the pattern -- Rust's `regex` does, and Meta refuses the
/// whole request over Claude Code's Artifact tool, whose paths match
/// `^[^\0]*$`. `\x00` is the same character in every dialect, so this changes
/// no pattern's meaning, only its spelling.
pub(crate) fn portable_patterns(schema: Value) -> Value {
    match schema {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(key, value)| {
                    let value = match (key.as_str(), value) {
                        ("pattern", Value::String(regex)) => Value::String(nul_spelled_out(&regex)),
                        // Here the *keys* are the regexes.
                        ("patternProperties", Value::Object(properties)) => Value::Object(
                            properties
                                .into_iter()
                                .map(|(regex, schema)| {
                                    (nul_spelled_out(&regex), portable_patterns(schema))
                                })
                                .collect(),
                        ),
                        (_, value) => portable_patterns(value),
                    };
                    (key, value)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(portable_patterns).collect()),
        other => other,
    }
}

/// `regex` with each `\0` escape written `\x00`. Escapes are walked in pairs,
/// so `\\0` -- a backslash, then a 0 -- is left alone, and so is `\0` before
/// another digit, which is legacy octal rather than NUL.
fn nul_spelled_out(regex: &str) -> String {
    let mut out = String::with_capacity(regex.len());
    let mut chars = regex.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c != '\\' {
            continue;
        }
        match chars.next() {
            Some('0') if !chars.peek().is_some_and(char::is_ascii_digit) => out.push_str("x00"),
            Some(escaped) => out.push(escaped),
            None => {}
        }
    }
    out
}

/// One piece of a tool result's content: its text, or an Anthropic image or
/// document block.
enum ResultPart<'a> {
    Text(String),
    Image(&'a Value),
    Document(&'a Value),
}

/// A tool result's content, in order. Anthropic allows a string or blocks.
///
/// A search's `tool_reference` blocks become the text Claude Code's search
/// tool tells the model to expect: each named tool's definition on a
/// `<function>` line, in a `<functions>` block. Anthropic expands a reference
/// into the definition itself; a wire with no tool search of its own gets the
/// text, and the tool is callable because the request declares it.
///
/// A block that is none of these is named as `tool_result.<type>`.
fn tool_result_parts<'a>(
    content: Option<&'a Value>,
    tools: Option<&Value>,
    dropped: &mut Vec<String>,
) -> Vec<ResultPart<'a>> {
    let blocks = match content {
        Some(Value::String(text)) => return vec![ResultPart::Text(text.clone())],
        Some(Value::Array(blocks)) => blocks,
        Some(other) => return vec![ResultPart::Text(other.to_string())],
        None => return Vec::new(),
    };
    let mut parts = Vec::new();
    let mut references: Vec<String> = Vec::new();
    for block in blocks {
        if part_type(block) == "tool_reference" {
            references.push(referenced_function(block, tools));
            continue;
        }
        if !references.is_empty() {
            parts.push(ResultPart::Text(functions_block(&mut references)));
        }
        match (part_type(block), block.get("text").and_then(Value::as_str)) {
            ("image", _) => parts.push(ResultPart::Image(block)),
            ("document", _) => parts.push(ResultPart::Document(block)),
            (_, Some(text)) => parts.push(ResultPart::Text(text.to_string())),
            (other, None) => note_once(&format!("tool_result.{other}"), dropped),
        }
    }
    if !references.is_empty() {
        parts.push(ResultPart::Text(functions_block(&mut references)));
    }
    parts
}

/// A tool result's text, one part to a line; its images and documents are not
/// in it.
fn tool_result_text(parts: &[ResultPart]) -> String {
    parts
        .iter()
        .filter_map(|part| match part {
            ResultPart::Text(text) => Some(text.as_str()),
            ResultPart::Image(_) | ResultPart::Document(_) => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A tool result as a `function_call_output`'s `output`: its text, or, when it
/// carries an image or a file, its parts as `input_text`, `input_image` and
/// `input_file`.
fn responses_tool_output(
    content: Option<&Value>,
    tools: Option<&Value>,
    dropped: &mut Vec<String>,
) -> Value {
    let parts = tool_result_parts(content, tools, dropped);
    let mut output = Vec::new();
    let mut attached = false;
    for part in &parts {
        let (converted, field) = match part {
            ResultPart::Text(text) => {
                output.push(json!({"type": "input_text", "text": text}));
                continue;
            }
            ResultPart::Image(block) => (responses_image(block), "tool_result.image"),
            ResultPart::Document(block) => (responses_file(block), "tool_result.document"),
        };
        match converted {
            Some(attachment) => {
                output.push(attachment);
                attached = true;
            }
            None => note_once(field, dropped),
        }
    }
    if attached {
        Value::Array(output)
    } else {
        json!(tool_result_text(&parts))
    }
}

/// The definition a `tool_reference` names, as one `<function>` line.
fn referenced_function(reference: &Value, tools: Option<&Value>) -> String {
    let name = reference
        .get("tool_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let definition = match declared_tool(tools, name).and_then(function_parts) {
        Some((name, description, parameters)) => {
            json!({"description": description, "name": name, "parameters": parameters})
        }
        None => json!({"name": name}),
    };
    format!("<function>{definition}</function>")
}

fn functions_block(lines: &mut Vec<String>) -> String {
    format!(
        "<functions>\n{}\n</functions>",
        std::mem::take(lines).join("\n")
    )
}

/// The name a provider-run search goes by on both wires.
pub(crate) const WEB_SEARCH: &str = "web_search";

/// Anthropic's basic web search server tool: the version Claude Code sends,
/// and the one every Anthropic-format host that searches at all accepts.
const ANTHROPIC_WEB_SEARCH: &str = "web_search_20250305";

/// The domain lists both wires restrict a search with, one at a time.
const DOMAIN_LISTS: [&str; 2] = ["allowed_domains", "blocked_domains"];

/// Anthropic's web search server tool as Responses' own. The location is the
/// same object on both wires, and the domain lists are the same lists, under
/// `filters` there: dropped, a restricted search would come back unrestricted.
/// The per-request cap has no Responses equivalent, and is named as dropped.
fn responses_web_search(tool: &Value, dropped: &mut Vec<String>) -> Value {
    let mut search = json!({"type": WEB_SEARCH});
    if let Some(location) = tool.get("user_location") {
        search["user_location"] = location.clone();
    }
    for list in DOMAIN_LISTS {
        if let Some(domains) = tool.get(list) {
            search["filters"][list] = domains.clone();
        }
    }
    if tool.get("max_uses").is_some() {
        note_once("tools.web_search.max_uses", dropped);
    }
    search
}

/// Responses' hosted search as Anthropic's server tool.
///
/// Codex's cached search (`external_web_access: false`) reads OpenAI's index
/// rather than the live web, and Anthropic has nothing like it. Sending a live
/// search in its place would undo what the client chose, so it is named as
/// dropped instead.
fn anthropic_web_search(tool: &Value, dropped: &mut Vec<String>) -> Option<Value> {
    if tool.get("external_web_access").and_then(Value::as_bool) == Some(false) {
        note_once("tools.web_search.external_web_access", dropped);
        return None;
    }
    let mut search = json!({"type": ANTHROPIC_WEB_SEARCH, "name": WEB_SEARCH});
    if let Some(location) = tool.get("user_location") {
        search["user_location"] = location.clone();
    }
    for list in DOMAIN_LISTS {
        if let Some(domains) = tool.pointer(&format!("/filters/{list}")) {
            search[list] = domains.clone();
        }
    }
    for field in ["search_context_size", "search_content_types"] {
        if tool.get(field).is_some() {
            note_once(&format!("tools.web_search.{field}"), dropped);
        }
    }
    Some(search)
}

/// Whether `choice` forces, by name, a tool the request declares as a search
/// the provider runs. Such a tool is no function, so it cannot be forced as one.
fn names_hosted_search(choice: &Value, tools: Option<&Value>) -> bool {
    choice.get("type").and_then(Value::as_str) == Some("tool")
        && choice
            .get("name")
            .and_then(Value::as_str)
            .and_then(|name| declared_tool(tools, name))
            .is_some_and(crate::capability::is_hosted_search)
}

/// The marker on a thinking block that carries a Responses upstream's
/// reasoning item rather than reasoning. See [`AnthropicEncoder`] and
/// [`crate::peek::GATEWAY_SIGNATURE_PREFIX`], which it extends.
pub(crate) const REASONING_SIGNATURE_PREFIX: &str = "tuneloop:responses:";

/// A reasoning item's readable text: its summary parts, then any raw
/// reasoning text, a paragraph each. What the streamed deltas add up to.
fn readable_reasoning(item: &Value) -> String {
    ["summary", "content"]
        .iter()
        .filter_map(|key| item.get(key).and_then(Value::as_array))
        .flatten()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn is_item_done(event: &Value) -> bool {
    event.get("type").and_then(Value::as_str) == Some("response.output_item.done")
}

fn has_ciphertext(item: &Value) -> bool {
    item.get("encrypted_content")
        .and_then(Value::as_str)
        .is_some_and(|c| !c.is_empty())
}

/// Rebuilds an Anthropic event stream from a Responses one.
///
/// The mirror of [`ResponsesEncoder`]. **Reasoning is carried back.** A
/// Responses upstream's reasoning item is the model's own record of why it
/// made the call that follows. Dropped, every call starts without it: Muse
/// Wonder ran one grep 130 times in a row on 2026-10-13. So a finished item
/// becomes a thinking block whose signature holds the item as returned,
/// tagged with the provider and model that issued it. What the item holds
/// decides only what is shown: readable text -- Fireworks' summary, an
/// open-weight host's reasoning text -- is the block's text, streamed as it
/// arrives; ciphertext, which Meta and OpenAI return unasked under
/// `store: false`, shows nothing.
/// Claude Code keeps a signature and sends it back untouched, and
/// [`anthropic_to_responses`] restores the item for that same pair only. The
/// prefix keeps it from Anthropic, which verifies every signature it is sent.
///
/// **One block at a time.** Anthropic streams each content block whole
/// before the next starts. A Responses upstream may open an item before the
/// one ahead of it is done. Fireworks streams every item's content in turn
/// and sends all the `done` events at the end, and Meta opens parallel calls
/// together. So the first item streams live, an item that opens while it is
/// live is held, and held items follow in output order once it is done. The
/// item has to be done anyway before its reasoning can be carried, since the
/// signature holds the whole item. Overlapping items once shared one block
/// index, and Claude Code kept only the last, losing GLM 5.3's reasoning,
/// preambles and all but one of a set of parallel calls.
///
/// The same rule as [`ChatEncoder`] for how it ends: **only `response.completed`
/// or `response.incomplete` finishes a turn.** `response.failed`, an `error`
/// event, or a stream that stops before any terminal event is told to the
/// client as an Anthropic `error` event. Dropped reasoning makes this matter
/// more here, not less: a Qwen stream that failed after minutes of reasoning
/// used to reach the client as an empty `end_turn`, which an agent reads as
/// "the task is done". See [`StreamFailure`].
pub struct AnthropicEncoder {
    model: String,
    message_id: String,
    /// Who answered, which is who a reasoning item is carried back to.
    upstream: Upstream,
    /// Anthropic numbers content blocks; the Responses shape numbers output
    /// items, and skipped reasoning items would leave gaps in the sequence.
    index: u32,
    open: Option<AnthropicBlock>,
    /// The output item streaming to the client now, by `output_index`.
    live: Option<u64>,
    /// Events of items that opened while another was live, by `output_index`.
    held: std::collections::BTreeMap<u64, Vec<Value>>,
    usage: Usage,
    saw_tool_call: bool,
    started: bool,
    finished: bool,
    incomplete_reason: Option<String>,
    /// Whether the stream reached `response.completed` or
    /// `response.incomplete`. Without one, `finish` is a truncation.
    answered: bool,
    /// Set by `response.failed` or an `error` event, or — at `finish` — when
    /// the stream stopped before answering.
    failure: Option<StreamFailure>,
    /// The client's search tool, which a `tool_search_call` is a call to.
    search_tool: Option<String>,
}

enum AnthropicBlock {
    /// The answer so far, which a citation's span is read out of.
    Text {
        text: String,
    },
    Tool,
    /// A search the upstream ran, whole only at `done`: Anthropic reports it as
    /// a `server_tool_use` and the `web_search_tool_result` answering it.
    WebSearch,
    /// A client tool search, as a call to the client's search tool. Its
    /// arguments are an object, whole at `done`: Fireworks adds the item with
    /// them empty, and neither it nor Meta streams a delta.
    Search,
    /// A reasoning item. Its thinking block opens with the first readable
    /// text, or at `done` when there is only ciphertext to carry; `part` is
    /// the text part last shown, so the next one starts a paragraph.
    Reasoning {
        opened: bool,
        part: Option<String>,
    },
    /// Anything added to the shape later.
    Ignored,
}

/// One Anthropic SSE frame.
fn sse(kind: &str, body: Value) -> Vec<u8> {
    format!(
        "event: {kind}\ndata: {}\n\n",
        serde_json::to_string(&body).unwrap_or_else(|_| "{}".into())
    )
    .into_bytes()
}

impl Usage {
    /// The shape an Anthropic client reads counts from.
    fn anthropic(&self) -> Value {
        if !self.reported {
            return json!({"input_tokens": 0, "output_tokens": 0});
        }
        json!({
            "input_tokens": self.input,
            "cache_read_input_tokens": self.cache_read,
            "cache_creation_input_tokens": self.cache_write,
            "output_tokens": self.output,
        })
    }
}

/// The token counts an Anthropic client expects, made disjoint.
#[derive(Default, Clone, Copy)]
struct Usage {
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    reported: bool,
}

impl AnthropicEncoder {
    pub fn new(model: &str, message_id: String, upstream: Upstream) -> Self {
        Self {
            model: model.to_string(),
            message_id,
            upstream,
            index: 0,
            open: None,
            live: None,
            held: std::collections::BTreeMap::new(),
            usage: Usage::default(),
            saw_tool_call: false,
            started: false,
            finished: false,
            incomplete_reason: None,
            answered: false,
            failure: None,
            search_tool: None,
        }
    }

    /// Returns a client `tool_search_call` as a call to `name`, the client's
    /// own search tool. Without one, a search call is not something the
    /// client asked for, and it is skipped like any other unknown item.
    pub fn with_search_tool(mut self, name: Option<String>) -> Self {
        self.search_tool = name;
        self
    }

    fn frame(kind: &str, body: Value) -> Vec<u8> {
        sse(kind, body)
    }

    /// Why the stream failed, once it has; `None` for a stream that answered.
    pub fn failure(&self) -> Option<&StreamFailure> {
        self.failure.as_ref()
    }

    /// Feed one decoded Responses event; get the Anthropic frames it produces.
    pub fn push(&mut self, event: &Value) -> Vec<u8> {
        // The terminal frames have gone out — an answer's or an error's — and
        // nothing may follow them.
        if self.finished {
            return Vec::new();
        }
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "response.created" | "response.in_progress" => self.start(event),
            "response.output_item.added"
            | "response.output_text.delta"
            | "response.reasoning_summary_text.delta"
            | "response.reasoning_text.delta"
            | "response.function_call_arguments.delta"
            | "response.custom_tool_call_input.delta"
            | "response.output_text.annotation.added"
            | "response.output_item.done" => self.route(event),
            "response.completed" | "response.incomplete" => {
                if let Some(usage) = event.pointer("/response/usage") {
                    self.absorb_usage(usage);
                }
                self.incomplete_reason = event
                    .pointer("/response/incomplete_details/reason")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.answered = true;
                let mut out = self.drain();
                out.extend(self.finish());
                out
            }
            // The upstream's own word that the response failed, in
            // `response.error`. One without an error object is a failure too.
            "response.failed" => {
                let failure = event
                    .pointer("/response/error")
                    .filter(|e| !e.is_null())
                    .map(StreamFailure::from_error)
                    .unwrap_or_else(|| {
                        StreamFailure::unexplained(&self.model, "status \"failed\"")
                    });
                self.failure.get_or_insert(failure);
                self.finish()
            }
            // The Responses stream's own error event, its fields at the top level.
            "error" => {
                self.failure.get_or_insert(StreamFailure::from_error(event));
                self.finish()
            }
            _ => Vec::new(),
        }
    }

    fn start(&mut self, event: &Value) -> Vec<u8> {
        if self.started {
            return Vec::new();
        }
        self.started = true;
        if let Some(usage) = event.pointer("/response/usage") {
            self.absorb_usage(usage);
        }
        Self::frame(
            "message_start",
            json!({"type": "message_start", "message": {
                "id": self.message_id,
                "type": "message",
                "role": "assistant",
                "model": self.model,
                "content": [],
                "stop_reason": null,
                "stop_sequence": null,
                "usage": self.anthropic_usage(),
            }}),
        )
    }

    /// An item's event, streamed if its item is live and held if another is.
    /// An event that names no item belongs to the live one.
    fn route(&mut self, event: &Value) -> Vec<u8> {
        let item = event.get("output_index").and_then(Value::as_u64);
        if let (Some(item), Some(live)) = (item, self.live) {
            if item != live {
                self.held.entry(item).or_default().push(event.clone());
                return Vec::new();
            }
        }
        if item.is_some() {
            self.live = item;
        }
        let mut out = self.item_event(event);
        if is_item_done(event) {
            self.live = None;
            out.extend(self.release());
        }
        out
    }

    /// Held items in output order, until one is still streaming.
    fn release(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        while self.live.is_none() {
            let Some((item, events)) = self.held.pop_first() else {
                break;
            };
            self.live = Some(item);
            for event in events {
                out.extend(self.item_event(&event));
                if is_item_done(&event) {
                    self.live = None;
                }
            }
        }
        out
    }

    /// At the end of the response, every item still open or held, each block
    /// stopped whether or not its `done` came.
    fn drain(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            if self.open.is_some() {
                out.extend(self.close_block(&Value::Null));
            }
            self.live = None;
            if self.held.is_empty() {
                return out;
            }
            out.extend(self.release());
        }
    }

    fn item_event(&mut self, event: &Value) -> Vec<u8> {
        match event.get("type").and_then(Value::as_str).unwrap_or("") {
            "response.output_item.added" => self.open_block(event),
            "response.output_text.delta" => self.text_delta(event),
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                self.reasoning_delta(event)
            }
            "response.function_call_arguments.delta" | "response.custom_tool_call_input.delta" => {
                self.tool_delta(event)
            }
            "response.output_text.annotation.added" => self.citation(event),
            "response.output_item.done" => self.close_block(event),
            _ => Vec::new(),
        }
    }

    fn open_block(&mut self, event: &Value) -> Vec<u8> {
        let item = event.get("item").cloned().unwrap_or_default();
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                self.open = Some(AnthropicBlock::Text {
                    text: String::new(),
                });
                Self::frame(
                    "content_block_start",
                    json!({"type": "content_block_start", "index": self.index,
                           "content_block": {"type": "text", "text": ""}}),
                )
            }
            Some("function_call") | Some("custom_tool_call") => {
                self.open = Some(AnthropicBlock::Tool);
                self.saw_tool_call = true;
                Self::frame(
                    "content_block_start",
                    json!({"type": "content_block_start", "index": self.index,
                           "content_block": {
                               "type": "tool_use",
                               "id": item.get("call_id").and_then(Value::as_str).unwrap_or(""),
                               "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                               "input": {}}}),
                )
            }
            Some("tool_search_call") if self.search_tool.is_some() => {
                self.open = Some(AnthropicBlock::Search);
                self.saw_tool_call = true;
                Self::frame(
                    "content_block_start",
                    json!({"type": "content_block_start", "index": self.index,
                           "content_block": {
                               "type": "tool_use",
                               "id": item.get("call_id").and_then(Value::as_str).unwrap_or(""),
                               "name": self.search_tool,
                               "input": {}}}),
                )
            }
            Some("web_search_call") => {
                self.open = Some(AnthropicBlock::WebSearch);
                Vec::new()
            }
            // Nothing is opened until there is something to show or carry.
            Some("reasoning") => {
                self.open = Some(AnthropicBlock::Reasoning {
                    opened: false,
                    part: None,
                });
                Vec::new()
            }
            // Anything added to the shape later. Opening no block is what
            // keeps Anthropic's indices contiguous.
            _ => {
                self.open = Some(AnthropicBlock::Ignored);
                Vec::new()
            }
        }
    }

    fn text_delta(&mut self, event: &Value) -> Vec<u8> {
        let Some(AnthropicBlock::Text { text: answer }) = self.open.as_mut() else {
            return Vec::new();
        };
        let Some(text) = event.get("delta").and_then(Value::as_str) else {
            return Vec::new();
        };
        answer.push_str(text);
        Self::frame(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "text_delta", "text": text}}),
        )
    }

    /// Readable reasoning -- a summary, or the raw text an open-weight host
    /// sends -- shown as it arrives. A new part starts a new paragraph.
    fn reasoning_delta(&mut self, event: &Value) -> Vec<u8> {
        let Some(AnthropicBlock::Reasoning { opened, part }) = self.open.as_mut() else {
            return Vec::new();
        };
        let Some(text) = event
            .get("delta")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
        else {
            return Vec::new();
        };
        let this_part = format!(
            "{}:{}",
            event.get("type").and_then(Value::as_str).unwrap_or(""),
            event
                .get("summary_index")
                .or_else(|| event.get("content_index"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
        let mut out = Vec::new();
        let mut text = text.to_string();
        if !*opened {
            *opened = true;
            out.extend(Self::frame(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
            ));
        } else if part.as_deref() != Some(this_part.as_str()) {
            text.insert_str(0, "\n\n");
        }
        *part = Some(this_part);
        out.extend(Self::frame(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "thinking_delta", "thinking": text}}),
        ));
        out
    }

    fn tool_delta(&mut self, event: &Value) -> Vec<u8> {
        if !matches!(self.open, Some(AnthropicBlock::Tool)) {
            return Vec::new();
        }
        let Some(chunk) = event.get("delta").and_then(Value::as_str) else {
            return Vec::new();
        };
        Self::frame(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "input_json_delta", "partial_json": chunk}}),
        )
    }

    fn close_block(&mut self, event: &Value) -> Vec<u8> {
        match self.open.take() {
            Some(AnthropicBlock::Reasoning { opened, .. }) => {
                self.close_reasoning(event.get("item"), opened)
            }
            // A `done` with no `added` before it is read for what it is.
            None => self.close_reasoning(event.get("item"), false),
            Some(AnthropicBlock::Ignored) => Vec::new(),
            Some(AnthropicBlock::WebSearch) => self.close_web_search(event.get("item")),
            Some(AnthropicBlock::Search) => {
                let arguments = match event.pointer("/item/arguments") {
                    Some(Value::String(text)) => text.clone(),
                    Some(object @ Value::Object(_)) => object.to_string(),
                    _ => String::new(),
                };
                let mut out = Vec::new();
                if !arguments.is_empty() {
                    out.extend(Self::frame(
                        "content_block_delta",
                        json!({"type": "content_block_delta", "index": self.index,
                               "delta": {"type": "input_json_delta", "partial_json": arguments}}),
                    ));
                }
                out.extend(Self::frame(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": self.index}),
                ));
                self.index += 1;
                out
            }
            Some(_) => {
                let out = Self::frame(
                    "content_block_stop",
                    json!({"type": "content_block_stop", "index": self.index}),
                );
                self.index += 1;
                out
            }
        }
    }

    /// A finished search, as the two blocks an Anthropic search is: the
    /// server's call with its query, then the result listing what it found.
    ///
    /// The item keeps its own id, which is how the call is recognised when the
    /// client sends it back. A source carries only its URL unless the host
    /// says more, so the URL stands in for a title it does not give.
    fn close_web_search(&mut self, item: Option<&Value>) -> Vec<u8> {
        let item = item.cloned().unwrap_or_default();
        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
        let action = item.get("action").cloned().unwrap_or_default();
        // The action itself is the call's input, less what it found: a search
        // keeps its `query`, which is what Claude Code reads, and a page opened
        // or searched keeps its `url` and `pattern`, so the call goes back
        // upstream as the one it was.
        let mut input = action.as_object().cloned().unwrap_or_default();
        input.remove("sources");
        input
            .entry("type")
            .or_insert_with(|| Value::String("search".into()));
        let results: Vec<Value> = action
            .get("sources")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|source| {
                let url = source.get("url").and_then(Value::as_str)?;
                let title = source.get("title").and_then(Value::as_str).unwrap_or(url);
                Some(
                    json!({"type": "web_search_result", "url": url, "title": title,
                            "encrypted_content": "", "page_age": null}),
                )
            })
            .collect();
        let mut out = Self::frame(
            "content_block_start",
            json!({"type": "content_block_start", "index": self.index,
                   "content_block": {"type": "server_tool_use", "id": id, "name": WEB_SEARCH,
                                     "input": {}}}),
        );
        out.extend(Self::frame(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "input_json_delta",
                             "partial_json": Value::Object(input).to_string()}}),
        ));
        out.extend(Self::frame(
            "content_block_stop",
            json!({"type": "content_block_stop", "index": self.index}),
        ));
        self.index += 1;
        out.extend(Self::frame(
            "content_block_start",
            json!({"type": "content_block_start", "index": self.index,
                   "content_block": {"type": "web_search_tool_result", "tool_use_id": id,
                                     "content": results}}),
        ));
        out.extend(Self::frame(
            "content_block_stop",
            json!({"type": "content_block_stop", "index": self.index}),
        ));
        self.index += 1;
        out
    }

    /// A Responses `url_citation` as the citation Anthropic attaches to the
    /// text it backs. Anthropic's `cited_text` quotes the source; a Responses
    /// annotation names only the span of the answer it supports, so that span
    /// is what is quoted, within Anthropic's 150 characters.
    fn citation(&mut self, event: &Value) -> Vec<u8> {
        let Some(AnthropicBlock::Text { text }) = self.open.as_ref() else {
            return Vec::new();
        };
        let Some(annotation) = event
            .get("annotation")
            .filter(|a| a.get("type").and_then(Value::as_str) == Some("url_citation"))
        else {
            return Vec::new();
        };
        let at = |key: &str| annotation.get(key).and_then(Value::as_u64).unwrap_or(0) as usize;
        let cited: String = text
            .chars()
            .skip(at("start_index"))
            .take(at("end_index").saturating_sub(at("start_index")).min(150))
            .collect();
        Self::frame(
            "content_block_delta",
            json!({"type": "content_block_delta", "index": self.index,
                   "delta": {"type": "citations_delta", "citation": {
                       "type": "web_search_result_location",
                       "url": annotation.get("url"),
                       "title": annotation.get("title"),
                       "cited_text": cited,
                       "encrypted_index": ""}}}),
        )
    }

    /// A finished reasoning item: the thinking block that shows its text, if
    /// any, and carries the item back.
    ///
    /// Carried at `done`, where the item is whole, ciphertext included, and as
    /// returned whatever it holds: Meta and OpenAI send ciphertext, Fireworks
    /// readable summary text. Text is taken from the item when none streamed.
    /// An item with neither has nothing to show or carry and opens no block.
    fn close_reasoning(&mut self, item: Option<&Value>, opened: bool) -> Vec<u8> {
        let item =
            item.filter(|item| item.get("type").and_then(Value::as_str) == Some("reasoning"));
        let text = item.map(readable_reasoning).unwrap_or_default();
        let carried = item
            .filter(|item| !text.is_empty() || has_ciphertext(item))
            .map(|item| {
                json!({
                    "provider": self.upstream.provider,
                    "model": self.upstream.model,
                    "item": item,
                })
            });
        let mut out = Vec::new();
        if !opened {
            if carried.is_none() {
                return out;
            }
            out.extend(Self::frame(
                "content_block_start",
                json!({"type": "content_block_start", "index": self.index,
                       "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
            ));
            if !text.is_empty() {
                out.extend(Self::frame(
                    "content_block_delta",
                    json!({"type": "content_block_delta", "index": self.index,
                           "delta": {"type": "thinking_delta", "thinking": text}}),
                ));
            }
        }
        if let Some(carried) = carried {
            out.extend(Self::frame(
                "content_block_delta",
                json!({"type": "content_block_delta", "index": self.index,
                       "delta": {"type": "signature_delta",
                                 "signature": format!("{REASONING_SIGNATURE_PREFIX}{carried}")}}),
            ));
        }
        out.extend(Self::frame(
            "content_block_stop",
            json!({"type": "content_block_stop", "index": self.index}),
        ));
        self.index += 1;
        out
    }

    /// Emit the terminal events. Idempotent.
    pub fn finish(&mut self) -> Vec<u8> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;

        // No terminal event, or a failed one, means no answer. Anthropic ends
        // a failed stream with a bare `error` event — no block stops, no
        // `message_stop` — so this does too.
        if self.failure.is_some() || !self.answered {
            let failure = self
                .failure
                .get_or_insert_with(|| StreamFailure::truncated(&self.model, "terminal event"));
            return Self::frame(
                "error",
                json!({"type": "error",
                       "error": {"type": failure.kind, "message": failure.message}}),
            );
        }

        // Anthropic's stop reasons, from what the Responses stream reported.
        let stop_reason = match self.incomplete_reason.as_deref() {
            Some("max_output_tokens") => "max_tokens",
            Some(_) => "end_turn",
            None if self.saw_tool_call => "tool_use",
            None => "end_turn",
        };

        // The full counts ride on `message_delta`, not just `output_tokens` as
        // Anthropic sends. A Responses stream does not report usage until it
        // ends, so `message_start` went out with zeros; a client that merges
        // both events — which ours does, and Claude Code does — still totals
        // correctly, and one that reads only `message_start` would have shown
        // zero input either way.
        let mut out = Self::frame(
            "message_delta",
            json!({"type": "message_delta",
                   "delta": {"stop_reason": stop_reason, "stop_sequence": null},
                   "usage": self.anthropic_usage()}),
        );
        out.extend(Self::frame("message_stop", json!({"type": "message_stop"})));
        out
    }

    /// The Responses shape reports `input_tokens` inclusive of what was cached
    /// and written; Anthropic reports the three disjoint. Subtracting here is
    /// what makes a Claude Code client's own token display add up.
    fn absorb_usage(&mut self, usage: &Value) {
        let n = |path: &[&str]| -> u64 {
            let mut cursor = usage;
            for key in path {
                match cursor.get(key) {
                    Some(next) => cursor = next,
                    None => return 0,
                }
            }
            cursor.as_u64().unwrap_or(0)
        };
        let cached = n(&["input_tokens_details", "cached_tokens"]);
        let written = n(&["input_tokens_details", "cache_write_tokens"]);
        let total = n(&["input_tokens"]);
        if total > 0 || n(&["output_tokens"]) > 0 {
            self.usage = Usage {
                input: total.saturating_sub(cached).saturating_sub(written),
                cache_read: cached,
                cache_write: written,
                output: n(&["output_tokens"]),
                reported: true,
            };
        }
    }

    fn anthropic_usage(&self) -> Value {
        self.usage.anthropic()
    }
}
