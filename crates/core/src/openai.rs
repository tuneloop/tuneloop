//! Reading the OpenAI wire shapes: the Responses API that Codex speaks, and
//! chat completions.
//!
//! Nothing here runs on the request path. Both upstreams relay bytes verbatim,
//! so this module exists only to read a finished exchange back for capture —
//! the same job `summarize_anthropic_sse` does, against a different vocabulary.
//!
//! Two differences from the Anthropic shape are load-bearing:
//!
//! * **Token counts overlap.** OpenAI reports `input_tokens` *inclusive* of the
//!   cached prefix and names the cached subset separately; Anthropic reports the
//!   two disjoint. Every count here is made disjoint on the way in, because our
//!   price table charges input, cache-read and cache-write as separate line
//!   items, and leaving them overlapping bills the same token twice.
//! * **Cache writes exist, but carry no TTL.** OpenAI's current flagship models
//!   price a cache write at 1.25x input; older ones publish no write price at
//!   all, so a write there costs the ordinary input rate. Either way there is
//!   one rate and nothing to split it by — the 5m/1h split is Anthropic's, and
//!   the whole count sits in the 5m bucket here.

use serde_json::Value;

use crate::record::{trim_ascii_bytes, Shape, StreamSummary, Usage, UsageSource};

/// Where a Responses request keeps its conversation.
///
/// This is the field group that decides whether the gateway can see a
/// conversation at all. With `previous_response_id` set and `store` true, the
/// history lives at the provider and the request body holds only the newest
/// turn — so a classifier reading "the user message plus N previous ones" has
/// nothing to read, and reconstruction has to come from our own capture.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConversationState {
    pub previous_response_id: Option<String>,
    pub store: Option<bool>,
    pub reasoning_effort: Option<String>,
}

/// Read the conversation-state fields out of a Responses request body.
pub fn conversation_state(body: &[u8]) -> ConversationState {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return ConversationState::default();
    };
    ConversationState {
        previous_response_id: string_at(&value, "previous_response_id"),
        store: value.get("store").and_then(Value::as_bool),
        reasoning_effort: value
            .get("reasoning")
            .and_then(|r| r.get("effort"))
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

/// Structural counts for a Responses request.
pub fn shape_from_responses(body: &[u8]) -> Shape {
    shape_of(body, true)
}

/// Structural counts for a chat-completions request.
pub fn shape_from_chat(body: &[u8]) -> Shape {
    shape_of(body, false)
}

fn shape_of(body: &[u8], responses: bool) -> Shape {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Shape::default();
    };

    let (items, system_bytes) = if responses {
        {
            // `instructions` is this shape's dedicated system field, but it is
            // not the only place a system prompt lands: Codex sends none at all
            // and puts everything in `developer`-role input items instead.
            // Counting only `instructions` reported zero system bytes for every
            // Codex turn, on requests whose prompt runs to tens of kilobytes.
            let items = value.get("input");
            let system = value
                .get("instructions")
                .and_then(Value::as_str)
                .map(|s| s.len() as u64)
                .unwrap_or(0)
                + role_bytes(items);
            (items, system)
        }
    } else {
        // Chat has no dedicated system field at all: it is a message with a
        // role, so it counts from inside the array.
        let items = value.get("messages");
        (items, role_bytes(items))
    };

    let message_count = match items {
        // A bare string is one turn, not zero.
        Some(Value::String(_)) => 1,
        Some(Value::Array(list)) => list
            .iter()
            .filter(|item| {
                !NON_TURN_ITEMS.contains(&item.get("type").and_then(Value::as_str).unwrap_or(""))
            })
            .count() as u32,
        _ => 0,
    };

    Shape {
        message_count,
        tool_count: value
            .get("tools")
            .and_then(Value::as_array)
            .map(|t| t.len() as u32)
            .unwrap_or(0),
        system_bytes,
        has_images: items.is_some_and(contains_image),
        // `reasoning.effort` on Responses, `reasoning_effort` on chat. Absent
        // means the model's own default, which is not the same as disabled.
        thinking_enabled: value.get("reasoning").is_some()
            || value.get("reasoning_effort").is_some(),
        reasoning_effort: value
            .get("reasoning")
            .and_then(|r| r.get("effort"))
            .and_then(Value::as_str)
            .or_else(|| value.get("reasoning_effort").and_then(Value::as_str))
            .map(str::to_string),
    }
}

/// Input items that are not conversation turns.
///
/// `reasoning` is model state being replayed, and `additional_tools` is a tool
/// declaration block. Counting them would make a Codex turn look several
/// messages longer than the equivalent Anthropic one, and the whole point of
/// the field is to compare across harnesses.
///
/// Note that `tool_count` therefore reads zero for every Codex turn: Codex
/// declares its tools inside that `additional_tools` item rather than in the
/// top-level `tools` array, and digging them out is deliberately not done. The
/// count is tools *offered*, which is a client fingerprint rather than anything
/// the router acts on, and is not worth a second parse of a shape we would
/// otherwise never read.
const NON_TURN_ITEMS: &[&str] = &["reasoning", "additional_tools"];

/// Bytes carried by `system`- and `developer`-role items in an input array.
///
/// Both shapes put a system prompt here; only the Responses shape *also* has a
/// dedicated field for it.
fn role_bytes(items: Option<&Value>) -> u64 {
    items
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter(|item| {
                    matches!(
                        item.get("role").and_then(Value::as_str),
                        Some("system") | Some("developer")
                    )
                })
                .map(|item| content_bytes(item.get("content")))
                .sum()
        })
        .unwrap_or(0)
}

/// Total bytes of a message `content`, which is a string or a block array.
fn content_bytes(content: Option<&Value>) -> u64 {
    match content {
        Some(Value::String(text)) => text.len() as u64,
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(|t| t.len() as u64)
            .sum(),
        _ => 0,
    }
}

/// Whether any input item carries an image, in either vocabulary.
fn contains_image(items: &Value) -> bool {
    let Some(list) = items.as_array() else {
        return false;
    };
    list.iter().any(|item| {
        let blocks = item
            .get("content")
            .and_then(Value::as_array)
            .map(|b| b.as_slice())
            .unwrap_or(&[]);
        blocks.iter().any(|block| {
            matches!(
                block.get("type").and_then(Value::as_str),
                Some("input_image") | Some("image_url") | Some("image")
            )
        })
    })
}

/// Read a streamed Responses exchange back from its raw SSE.
///
/// The terminal event carries the whole usage object, so unlike Anthropic there
/// is nothing to merge across events — but which terminal event arrives is
/// itself the outcome, so all three are handled.
pub fn summarize_responses_sse(raw: &[u8]) -> StreamSummary {
    let mut summary = StreamSummary::default();

    for payload in sse_payloads(raw) {
        let Ok(value) = serde_json::from_slice::<Value>(payload) else {
            continue;
        };
        summary.event_count += 1;

        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        let terminal = matches!(
            kind,
            "response.completed" | "response.failed" | "response.incomplete"
        );
        // `response.created` names the id and model early, which is what makes
        // an aborted stream still identifiable.
        if !terminal && kind != "response.created" && kind != "response.in_progress" {
            continue;
        }

        let Some(response) = value.get("response") else {
            continue;
        };
        if summary.message_id.is_none() {
            summary.message_id = string_at(response, "id");
        }
        if summary.model.is_none() {
            summary.model = string_at(response, "model");
        }
        if let Some(usage) = response.get("usage").and_then(usage_from_responses_object) {
            summary.usage.absorb(&usage);
        }
        if terminal {
            // `status` is the Responses spelling of a stop reason:
            // completed / failed / incomplete.
            summary.stop_reason = string_at(response, "status")
                .or_else(|| Some(kind.trim_start_matches("response.").to_string()));
            if let Some(reason) = response
                .get("incomplete_details")
                .and_then(|d| d.get("reason"))
                .and_then(Value::as_str)
            {
                summary.stop_reason = Some(reason.to_string());
            }
        }
    }

    summary
}

/// Read a streamed chat-completions exchange back from its raw SSE.
///
/// Usage arrives only when the client asked for it with
/// `stream_options.include_usage`. When it does not, the summary reports usage
/// absent rather than zero — a silent zero would price the turn as free.
pub fn summarize_chat_sse(raw: &[u8]) -> StreamSummary {
    let mut summary = StreamSummary::default();

    for payload in sse_payloads(raw) {
        let Ok(value) = serde_json::from_slice::<Value>(payload) else {
            continue;
        };
        summary.event_count += 1;

        if summary.message_id.is_none() {
            summary.message_id = string_at(&value, "id");
        }
        if summary.model.is_none() {
            summary.model = string_at(&value, "model");
        }
        if let Some(usage) = value.get("usage").and_then(usage_from_chat_object) {
            summary.usage.absorb(&usage);
        }
        if let Some(reason) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
            .and_then(|c| c.get("finish_reason"))
            .and_then(Value::as_str)
        {
            summary.stop_reason = Some(reason.to_string());
        }
    }

    summary
}

/// Read a non-streamed Responses body back.
///
/// Same fields as the streamed terminal event, because it *is* that event's
/// payload -- the `response` object, unwrapped.
pub fn summarize_responses_json(body: &[u8]) -> StreamSummary {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return StreamSummary::default();
    };
    StreamSummary {
        usage: value
            .get("usage")
            .and_then(usage_from_responses_object)
            .unwrap_or_default(),
        stop_reason: value
            .get("incomplete_details")
            .and_then(|d| d.get("reason"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| string_at(&value, "status")),
        event_count: 0,
        message_id: string_at(&value, "id"),
        model: string_at(&value, "model"),
    }
}

/// Read a non-streamed chat-completions body back.
pub fn summarize_chat_json(body: &[u8]) -> StreamSummary {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return StreamSummary::default();
    };
    StreamSummary {
        usage: value
            .get("usage")
            .and_then(usage_from_chat_object)
            .unwrap_or_default(),
        stop_reason: value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
            .and_then(|c| c.get("finish_reason"))
            .and_then(Value::as_str)
            .map(str::to_string),
        event_count: 0,
        message_id: string_at(&value, "id"),
        model: string_at(&value, "model"),
    }
}

/// Usage from a non-streamed Responses body.
pub fn usage_from_responses_json(body: &[u8]) -> Usage {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| usage_from_responses_object(value.get("usage")?))
        .unwrap_or_default()
}

/// Usage from a non-streamed chat-completions body.
pub fn usage_from_chat_json(body: &[u8]) -> Usage {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| usage_from_chat_object(value.get("usage")?))
        .unwrap_or_default()
}

/// Cache-write tokens from a `*_tokens_details` object.
///
/// `cache_write_tokens`, confirmed against a real turn: 23,231 cached + 16,271
/// written + 3 new summed exactly to the reported 39,505 `input_tokens`, which
/// is also what settled that both counts are subsets rather than additions.
fn cache_write_from(usage: &Value, details: &str) -> u64 {
    counter(usage, &[details, "cache_write_tokens"])
}

/// Whether the upstream reported a cache-write figure at all.
///
/// Distinct from that figure being zero, and the distinction is the whole
/// point: an upstream that accounts for its writes has told us everything it
/// holds, and one that does not has told us only what it hit. See
/// [`crate::cache::live_tokens`].
fn reports_cache_writes(usage: &Value, details: &str) -> bool {
    usage
        .get(details)
        .and_then(|d| d.get("cache_write_tokens"))
        .is_some()
}

/// `{input_tokens, output_tokens, input_tokens_details{cached_tokens},
/// output_tokens_details{reasoning_tokens}}` -> our disjoint `Usage`.
///
/// `input_tokens` is the total: `cached_tokens` is documented as a subset of
/// it, so both it and any cache-write count are subtracted to leave the
/// genuinely-new tokens. Our price table charges the three as separate line
/// items, so leaving them overlapping would bill the same token twice.
///
/// That a cache write is likewise a subset is an inference from the documented
/// treatment of `cached_tokens`, not something observed. See CACHE_WRITE_KEYS.
fn usage_from_responses_object(usage: &Value) -> Option<Usage> {
    let cached = counter(usage, &["input_tokens_details", "cached_tokens"]);
    let written = cache_write_from(usage, "input_tokens_details");
    Some(Usage {
        source: UsageSource::Reported,
        input_tokens: number(usage, "input_tokens")
            .saturating_sub(cached)
            .saturating_sub(written),
        output_tokens: number(usage, "output_tokens"),
        cache_read_tokens: cached,
        // One published cache-write rate and no TTL to split it by, so the
        // whole count sits in the total and the 5m bucket the price table reads
        // for an unattributed remainder. The 5m/1h split is Anthropic's.
        cache_creation_tokens: written,
        cache_creation_5m: written,
        cache_creation_1h: 0,
        thinking_tokens: counter(usage, &["output_tokens_details", "reasoning_tokens"]),
        reports_cache_writes: reports_cache_writes(usage, "input_tokens_details"),
    })
}

/// The chat-completions spelling of the same thing.
fn usage_from_chat_object(usage: &Value) -> Option<Usage> {
    let cached = counter(usage, &["prompt_tokens_details", "cached_tokens"]);
    let written = cache_write_from(usage, "prompt_tokens_details");
    Some(Usage {
        source: UsageSource::Reported,
        input_tokens: number(usage, "prompt_tokens")
            .saturating_sub(cached)
            .saturating_sub(written),
        output_tokens: chat_output_tokens(usage),
        cache_read_tokens: cached,
        cache_creation_tokens: written,
        cache_creation_5m: written,
        cache_creation_1h: 0,
        thinking_tokens: counter(usage, &["completion_tokens_details", "reasoning_tokens"]),
        reports_cache_writes: reports_cache_writes(usage, "prompt_tokens_details"),
    })
}

/// What a chat-completions turn produced, thinking included.
///
/// `completion_tokens` is that number on every host but one: Gemini's
/// OpenAI-compatible endpoint leaves its thought tokens out of it and reports no
/// `reasoning_tokens` either, so they show only as `total_tokens` minus
/// `prompt_tokens` -- a turn reporting 2 completion tokens had generated 69.
/// They are billed as output, so the larger of the two readings is the one that
/// prices the turn. Equal everywhere else.
pub fn chat_output_tokens(usage: &Value) -> u64 {
    let completion = number(usage, "completion_tokens");
    let total = number(usage, "total_tokens");
    completion.max(total.saturating_sub(number(usage, "prompt_tokens")))
}

fn number(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn counter(value: &Value, path: &[&str]) -> u64 {
    let mut cursor = value;
    for key in path {
        match cursor.get(key) {
            Some(next) => cursor = next,
            None => return 0,
        }
    }
    cursor.as_u64().unwrap_or(0)
}

fn string_at(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Every `data:` payload in a raw SSE body, skipping blanks and `[DONE]`.
fn sse_payloads(raw: &[u8]) -> impl Iterator<Item = &[u8]> {
    raw.split(|b| *b == b'\n').filter_map(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let payload = trim_ascii_bytes(line.strip_prefix(b"data:")?);
        (!payload.is_empty() && payload != b"[DONE]").then_some(payload)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responses_usage_is_made_disjoint_before_it_is_priced() {
        // OpenAI counts the cached prefix inside input_tokens. Storing it as
        // sent would bill those 900 tokens twice: once at the input rate and
        // again at the cache-read rate.
        let usage = usage_from_responses_json(
            br#"{"usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":900},
                 "output_tokens":50,"output_tokens_details":{"reasoning_tokens":30}}}"#,
        );
        assert_eq!(usage.input_tokens, 100, "1000 reported minus 900 cached");
        assert_eq!(usage.cache_read_tokens, 900);
        assert_eq!(usage.output_tokens, 50);
        assert_eq!(usage.thinking_tokens, 30);
        assert_eq!(
            usage.cache_creation_tokens, 0,
            "this response reported no cache write"
        );
        assert!(
            !usage.reports_cache_writes,
            "and the zero above means 'not told', not 'nothing written' -- \
             which is the difference between recording 900 tokens for this \
             prefix and recording the 1000 the upstream is really holding"
        );
        assert_eq!(usage.source, UsageSource::Reported);
    }

    /// The zero that means "nothing was written" and the zero that means "we
    /// were not told" are the same number in `cache_creation_tokens`, and
    /// [`crate::cache::live_tokens`] has to tell them apart. Only the key's
    /// presence separates them, so it is parsed rather than inferred.
    #[test]
    fn an_absent_cache_write_key_is_not_a_zero_one() {
        let told = usage_from_responses_json(
            br#"{"usage":{"input_tokens":1000,
                 "input_tokens_details":{"cached_tokens":900,"cache_write_tokens":0}}}"#,
        );
        let not_told = usage_from_responses_json(
            br#"{"usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":900}}}"#,
        );
        assert_eq!(told.cache_creation_tokens, not_told.cache_creation_tokens);
        assert!(told.reports_cache_writes);
        assert!(!not_told.reports_cache_writes);

        // The same split on the chat-completions spelling. `glm-5.3` and
        // `kimi-k2.7-code` reach us through it and report no write figure.
        let chat = usage_from_chat_json(
            br#"{"usage":{"prompt_tokens":27079,"prompt_tokens_details":{"cached_tokens":50}}}"#,
        );
        assert!(!chat.reports_cache_writes);
        assert_eq!(
            crate::cache::live_tokens(&chat),
            27_079,
            "50 read + 27,029 held silently"
        );
    }

    #[test]
    fn chat_usage_is_made_disjoint_the_same_way() {
        let usage = usage_from_chat_json(
            br#"{"usage":{"prompt_tokens":500,"prompt_tokens_details":{"cached_tokens":384},
                 "completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":12}}}"#,
        );
        assert_eq!(usage.input_tokens, 116);
        assert_eq!(usage.cache_read_tokens, 384);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.thinking_tokens, 12);
    }

    #[test]
    fn a_reported_cache_write_is_carved_out_of_input() {
        // The flagship models price a write at 1.25x input, so it cannot be
        // left folded into `input_tokens`: 2000 total, 1200 read from cache,
        // 300 written, leaves 500 genuinely-new tokens.
        let usage = usage_from_responses_json(
            br#"{"usage":{"input_tokens":2000,
                 "input_tokens_details":{"cached_tokens":1200,"cache_write_tokens":300},
                 "output_tokens":10}}"#,
        );
        assert_eq!(usage.input_tokens, 500);
        assert_eq!(usage.cache_read_tokens, 1200);
        assert_eq!(usage.cache_creation_tokens, 300);
        assert!(usage.reports_cache_writes);
        assert_eq!(
            usage.cache_creation_5m, 300,
            "one rate, no TTL: the whole count sits in the bucket the price \
             table reads"
        );
        assert_eq!(usage.cache_creation_1h, 0, "the 1h bucket is Anthropic's");
    }

    #[test]
    fn a_real_turns_counts_reconcile_exactly() {
        // Captured from a live Codex turn. The three parts summing to the
        // reported total is what proves cached and written are subsets of
        // `input_tokens` rather than additions to it.
        let usage = usage_from_responses_json(
            br#"{"usage":{"input_tokens":39505,
                 "input_tokens_details":{"cache_write_tokens":16271,"cached_tokens":23231},
                 "output_tokens":164,"output_tokens_details":{"reasoning_tokens":53},
                 "total_tokens":39669}}"#,
        );
        assert_eq!(usage.cache_read_tokens, 23231);
        assert_eq!(usage.cache_creation_tokens, 16271);
        assert_eq!(usage.input_tokens, 3, "39505 - 23231 - 16271");
        assert_eq!(usage.thinking_tokens, 53);
    }

    #[test]
    fn a_response_with_no_cache_prices_its_whole_input() {
        let usage =
            usage_from_responses_json(br#"{"usage":{"input_tokens":42,"output_tokens":7}}"#);
        assert_eq!(usage.input_tokens, 42);
        assert_eq!(usage.cache_read_tokens, 0);
    }

    #[test]
    fn a_streamed_response_is_read_from_its_terminal_event() {
        let sse = b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.3-codex\",\"status\":\"in_progress\"}}\n\n\
event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n\
event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"model\":\"gpt-5.3-codex\",\"status\":\"completed\",\"usage\":{\"input_tokens\":120,\"input_tokens_details\":{\"cached_tokens\":100},\"output_tokens\":9}}}\n\n\
data: [DONE]\n\n";
        let summary = summarize_responses_sse(sse);

        assert_eq!(summary.message_id.as_deref(), Some("resp_1"));
        assert_eq!(summary.model.as_deref(), Some("gpt-5.3-codex"));
        assert_eq!(summary.stop_reason.as_deref(), Some("completed"));
        assert_eq!(summary.usage.input_tokens, 20);
        assert_eq!(summary.usage.cache_read_tokens, 100);
        assert_eq!(summary.usage.output_tokens, 9);
        assert_eq!(summary.event_count, 3, "[DONE] is not an event");
    }

    #[test]
    fn an_aborted_response_stream_still_names_itself() {
        // Only `response.created` arrived. The id must survive, because that is
        // what links this turn to the next one's previous_response_id.
        let sse = b"data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_9\",\"model\":\"gpt-5.3-codex\"}}\n\n";
        let summary = summarize_responses_sse(sse);
        assert_eq!(summary.message_id.as_deref(), Some("resp_9"));
        assert_eq!(summary.stop_reason, None, "it never finished");
        assert_eq!(summary.usage.source, UsageSource::Absent);
    }

    #[test]
    fn an_incomplete_response_reports_why() {
        let sse = b"data: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"r\",\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n";
        let summary = summarize_responses_sse(sse);
        assert_eq!(summary.stop_reason.as_deref(), Some("max_output_tokens"));
    }

    #[test]
    fn a_chat_stream_without_include_usage_reports_absent_not_zero() {
        // The common Codex case if it does not opt in. A zero here would price
        // the turn as free, which is the exact failure the price table warns
        // about.
        let sse = b"data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-5.4\",\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        let summary = summarize_chat_sse(sse);
        assert_eq!(summary.usage.source, UsageSource::Absent);
        assert_eq!(summary.stop_reason.as_deref(), Some("stop"));
        assert_eq!(summary.message_id.as_deref(), Some("chatcmpl-1"));
    }

    #[test]
    fn a_chat_stream_with_include_usage_reports_it() {
        let sse = b"data: {\"id\":\"chatcmpl-2\",\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: {\"id\":\"chatcmpl-2\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n";
        let summary = summarize_chat_sse(sse);
        assert_eq!(summary.usage.source, UsageSource::Reported);
        assert_eq!(summary.usage.input_tokens, 10);
        assert_eq!(summary.usage.output_tokens, 3);
    }

    #[test]
    fn reads_where_a_responses_conversation_lives() {
        let state = conversation_state(
            br#"{"model":"gpt-5.3-codex","previous_response_id":"resp_prev","store":false,
                 "reasoning":{"effort":"medium"}}"#,
        );
        assert_eq!(state.previous_response_id.as_deref(), Some("resp_prev"));
        assert_eq!(state.store, Some(false));
        assert_eq!(state.reasoning_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn a_first_turn_has_no_previous_response() {
        let state = conversation_state(br#"{"model":"gpt-5.3-codex","input":"hi"}"#);
        assert_eq!(state.previous_response_id, None);
        assert_eq!(state.store, None, "absent is not false");
    }

    #[test]
    fn shapes_a_responses_request() {
        let body = br#"{"model":"gpt-5.3-codex","instructions":"you are helpful",
            "input":[{"role":"user","content":[{"type":"input_text","text":"hi"},
                                               {"type":"input_image","image_url":"data:..."}]}],
            "tools":[{"type":"function"},{"type":"function"}],
            "reasoning":{"effort":"high"}}"#;
        let shape = shape_from_responses(body);
        assert_eq!(shape.message_count, 1);
        assert_eq!(shape.tool_count, 2);
        assert_eq!(shape.system_bytes, 15, "the instructions field");
        assert!(shape.has_images);
        assert!(shape.thinking_enabled);
        assert_eq!(shape.reasoning_effort.as_deref(), Some("high"));
    }

    #[test]
    fn replayed_reasoning_is_not_counted_as_a_turn() {
        // Codex replays encrypted reasoning items alongside the conversation.
        // Counting them makes its turns look longer than equivalent Anthropic
        // ones, which is the comparison the field exists for.
        let body = br#"{"input":[
            {"role":"user","content":[{"type":"input_text","text":"hi"}]},
            {"type":"reasoning","encrypted_content":"...","summary":[]},
            {"type":"custom_tool_call","call_id":"c1","input":"..."},
            {"type":"custom_tool_call_output","call_id":"c1","output":"..."},
            {"type":"message","role":"assistant","content":[]}]}"#;
        assert_eq!(shape_from_responses(body).message_count, 4);
    }

    #[test]
    fn a_bare_string_input_is_one_message() {
        let shape = shape_from_responses(br#"{"input":"just a string"}"#);
        assert_eq!(shape.message_count, 1);
    }

    #[test]
    fn a_developer_role_item_counts_as_system_on_the_responses_shape() {
        // Codex sends no `instructions` at all and puts its whole prompt in
        // developer-role input items. Counting only `instructions` reported
        // zero system bytes for every real Codex turn.
        let body = br#"{"model":"gpt-5.6-sol","input":[
            {"role":"developer","content":[{"type":"input_text","text":"be a coding agent"}]},
            {"role":"user","content":[{"type":"input_text","text":"hi"}]}]}"#;
        let shape = shape_from_responses(body);
        assert_eq!(shape.system_bytes, 17, "`be a coding agent`");
        assert_eq!(shape.message_count, 2);
    }

    #[test]
    fn instructions_and_developer_items_are_added_not_chosen_between() {
        let body = br#"{"instructions":"abc","input":[
            {"role":"developer","content":[{"type":"input_text","text":"de"}]}]}"#;
        assert_eq!(shape_from_responses(body).system_bytes, 5);
    }

    #[test]
    fn shapes_a_chat_request_counting_system_from_inside_the_array() {
        let body = br#"{"model":"gpt-5.4","messages":[
            {"role":"system","content":"be terse"},
            {"role":"user","content":"hi"}],"reasoning_effort":"low"}"#;
        let shape = shape_from_chat(body);
        assert_eq!(shape.message_count, 2);
        assert_eq!(shape.system_bytes, 8, "`be terse`, from the system message");
        assert_eq!(shape.reasoning_effort.as_deref(), Some("low"));
    }

    #[test]
    fn reads_a_non_streamed_response() {
        let body = br#"{"id":"resp_5","model":"gpt-5.3-codex","status":"completed",
            "usage":{"input_tokens":80,"input_tokens_details":{"cached_tokens":64},"output_tokens":4}}"#;
        let summary = summarize_responses_json(body);
        assert_eq!(summary.message_id.as_deref(), Some("resp_5"));
        assert_eq!(summary.stop_reason.as_deref(), Some("completed"));
        assert_eq!(summary.usage.input_tokens, 16);
        assert_eq!(summary.usage.cache_read_tokens, 64);
    }

    #[test]
    fn reads_a_non_streamed_chat_completion() {
        let body = br#"{"id":"chatcmpl-7","model":"gpt-5.4",
            "choices":[{"finish_reason":"tool_calls"}],
            "usage":{"prompt_tokens":30,"completion_tokens":6}}"#;
        let summary = summarize_chat_json(body);
        assert_eq!(summary.message_id.as_deref(), Some("chatcmpl-7"));
        assert_eq!(summary.stop_reason.as_deref(), Some("tool_calls"));
        assert_eq!(summary.usage.input_tokens, 30);
    }

    #[test]
    fn junk_shapes_to_defaults_rather_than_panicking() {
        assert_eq!(shape_from_responses(b"not json"), Shape::default());
        assert_eq!(conversation_state(b""), ConversationState::default());
        assert_eq!(
            summarize_responses_sse(b"garbage"),
            StreamSummary::default()
        );
    }
}
