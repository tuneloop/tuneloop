//! Depth-aware extraction of the two top-level fields routing needs.
//!
//! Routing needs `model` and `stream` — roughly fifty bytes out of a body that
//! is routinely megabytes. Parsing the whole thing to read them would cost tens
//! of milliseconds of CPU, and that cost lands on every other in-flight stream
//! sharing the runtime, not just this request.
//!
//! So this walks the byte slice, tracks nesting, and reads keys only at depth 1.
//! A `"model"` appearing inside a message's content is at depth 3 or deeper and
//! is correctly ignored — which is the thing a regex over the same bytes gets
//! wrong.
//!
//! Anything this scanner is not certain about — a truncated prefix, an escaped
//! key, a body that is not a JSON object — comes back as [`Peek::incomplete`],
//! and the caller falls back to a real parse. Being unsure is cheap; being
//! confidently wrong routes a request to the wrong provider.

/// What the scanner could determine from the prefix it was given.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Peek {
    pub model: Option<String>,
    /// Byte range of the model's JSON string token, quotes included, so the
    /// value can be replaced without reserialising the body around it.
    pub model_span: Option<(usize, usize)>,
    pub stream: Option<bool>,
    /// True when the scanner reached the end of the top-level object, so the
    /// absence of a field is a fact rather than an artifact of truncation.
    pub complete: bool,
}

impl Peek {
    fn incomplete(
        model: Option<String>,
        stream: Option<bool>,
        model_span: Option<(usize, usize)>,
    ) -> Self {
        Self {
            model,
            model_span,
            stream,
            complete: false,
        }
    }

    /// Whether the caller can act on this without a full parse: we either found
    /// a model, or we saw the whole object and can say for certain there isn't one.
    pub fn is_conclusive(&self) -> bool {
        self.model.is_some() || self.complete
    }
}

/// Scan up to `limit` bytes of `body` for the top-level `model` and `stream`.
pub fn peek(body: &[u8], limit: usize) -> Peek {
    let end = limit.min(body.len());
    let mut s = Scanner { b: body, i: 0, end };

    s.skip_ws();
    if s.take(b'{').is_none() {
        return Peek::incomplete(None, None, None);
    }

    let mut model = None;
    let mut model_span = None;
    let mut stream = None;

    loop {
        s.skip_ws();

        match s.peek_byte() {
            // End of the top-level object: whatever we have is the whole truth.
            Some(b'}') => {
                return Peek {
                    model,
                    model_span,
                    stream,
                    complete: true,
                }
            }
            Some(b',') => {
                s.i += 1;
                continue;
            }
            Some(b'"') => {}
            // Truncated, or not an object we understand.
            _ => return Peek::incomplete(model, stream, model_span),
        }

        let Some(key) = s.read_key() else {
            return Peek::incomplete(model, stream, model_span);
        };

        s.skip_ws();
        if s.take(b':').is_none() {
            return Peek::incomplete(model, stream, model_span);
        }
        s.skip_ws();

        match key.as_ref() {
            "model" => {
                let start = s.i;
                match s.read_simple_string() {
                    Some(value) => {
                        model = Some(value);
                        model_span = Some((start, s.i));
                    }
                    None => return Peek::incomplete(model, stream, model_span),
                }
            }
            "stream" => match s.read_bool() {
                Some(value) => stream = Some(value),
                None => return Peek::incomplete(model, stream, model_span),
            },
            _ => {
                if !s.skip_value() {
                    return Peek::incomplete(model, stream, model_span);
                }
            }
        }

        // Both in hand: stop early rather than walking a multi-megabyte body.
        if model.is_some() && stream.is_some() {
            return Peek::incomplete(model, stream, model_span);
        }
    }
}

/// What [`rewrite_model`] did, stated rather than inferred from an `Option`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rewrite {
    /// The body already names this model, carries no model at all, or is not
    /// JSON we can act on. The caller relays the original bytes untouched,
    /// which is the hot path and must stay a byte relay.
    Unchanged,
    /// The body named a different model. These are the bytes to send.
    Rewritten(Vec<u8>),
}

/// Point a request body at the upstream's own name for the model.
///
/// A provider that renames a model -- `upstream_id` in the config -- resolves
/// the new name, but on a same-wire HTTP relay the body is forwarded verbatim,
/// so without this the upstream is asked for the *gateway's* id and rejects it.
/// Bedrock never needed it (the model rides in the URL) and a translated
/// request never needed it (the body is rebuilt), which is why it went unseen.
///
/// The fast path reuses the scanner's depth awareness and splices the value in
/// place, so a multi-megabyte body costs one copy rather than a parse and a
/// reserialise. A body the scanner cannot finish falls back to a real parse;
/// one that is not a JSON object at all is left alone, because the catch-all
/// route relays plenty of bodies that have no model in them.
pub fn rewrite_model(body: &[u8], upstream_model: &str, limit: usize) -> Rewrite {
    let scanned = peek(body, limit);

    if let (Some(current), Some((start, end))) = (scanned.model.as_deref(), scanned.model_span) {
        if current == upstream_model {
            return Rewrite::Unchanged;
        }
        let Ok(replacement) = serde_json::to_string(upstream_model) else {
            return Rewrite::Unchanged;
        };
        let mut out = Vec::with_capacity(body.len() - (end - start) + replacement.len());
        out.extend_from_slice(&body[..start]);
        out.extend_from_slice(replacement.as_bytes());
        out.extend_from_slice(&body[end..]);
        return Rewrite::Rewritten(out);
    }

    // The scanner saw the whole object and there was no model in it.
    if scanned.complete {
        return Rewrite::Unchanged;
    }

    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return Rewrite::Unchanged;
    };
    let Some(object) = value.as_object_mut() else {
        return Rewrite::Unchanged;
    };
    match object.get("model").and_then(|m| m.as_str()) {
        Some(current) if current == upstream_model => Rewrite::Unchanged,
        Some(_) => {
            object.insert(
                "model".to_string(),
                serde_json::Value::String(upstream_model.to_string()),
            );
            serde_json::to_vec(&value).map_or(Rewrite::Unchanged, Rewrite::Rewritten)
        }
        None => Rewrite::Unchanged,
    }
}

/// The prefix on a `thinking` block's `signature` that this gateway wrote
/// rather than Anthropic: a non-Anthropic model's reasoning carried through an
/// Anthropic-shaped conversation so it can be handed back to that model.
pub const GATEWAY_SIGNATURE_PREFIX: &str = "tuneloop:";

/// Remove the `thinking` blocks an Anthropic upstream would refuse to verify.
///
/// A turn served by a non-Anthropic model reaches an Anthropic client as
/// thinking blocks whose signature is empty, or carries
/// [`GATEWAY_SIGNATURE_PREFIX`]: Anthropic never issued it. That is harmless
/// while the conversation stays on that model, and a 400 the moment routing,
/// a fallback or the person moves it to Claude, because Anthropic verifies
/// every signature it is sent. Dropping them loses only reasoning Claude could
/// never have read.
///
/// The hot path stays a byte relay: the body is parsed only when a scan finds a
/// `"signature"` whose value is empty or ours, which an ordinary Claude
/// conversation never contains. `None` means send the original bytes.
pub fn strip_unverifiable_thinking(body: &[u8]) -> Option<Vec<u8>> {
    if !has_unverifiable_signature(body) {
        return None;
    }
    let mut value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let messages = value.get_mut("messages")?.as_array_mut()?;
    let mut removed = false;
    for message in messages.iter_mut() {
        let Some(blocks) = message.get_mut("content").and_then(|c| c.as_array_mut()) else {
            continue;
        };
        let before = blocks.len();
        blocks.retain(|block| !is_unverifiable_thinking(block));
        removed |= blocks.len() != before;
        // An assistant turn that was nothing but reasoning would otherwise be
        // an empty content array, which Anthropic refuses as well.
        if blocks.is_empty() && before > 0 {
            blocks.push(serde_json::json!({"type": "text", "text": "(no content)"}));
        }
    }
    if !removed {
        return None;
    }
    serde_json::to_vec(&value).ok()
}

/// Remove the search blocks this gateway wrote from a Responses upstream's
/// search, before a Messages host sees them.
///
/// `AnthropicEncoder` reports a Responses `web_search_call` as a
/// `server_tool_use` under the item's own `ws_` id and a result carrying no
/// ciphertext. That is the right shape for the client and for the upstream it
/// goes back to, and no use to any other host. One that runs its own search
/// reads the ciphertext: "If `encrypted_content` is missing or modified, the
/// request fails with a 400." The answer's citations of that search go too:
/// the gateway wrote them with an empty `encrypted_index`, the reference such
/// a host reads back on later turns. The answer's text stays, and so do the
/// host's own blocks and citations.
///
/// Parsed only when a scan finds `"ws_`, which no Anthropic-issued id begins
/// with, or an empty `encrypted_index`, which no Anthropic citation has.
/// `None` means send the original bytes.
pub fn strip_gateway_search(body: &[u8]) -> Option<Vec<u8>> {
    if find(body, b"\"ws_").is_none() && !has_empty_value(body, b"\"encrypted_index\"") {
        return None;
    }
    let mut value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let messages = value.get_mut("messages")?.as_array_mut()?;
    let mut removed = false;
    for message in messages.iter_mut() {
        let Some(blocks) = message.get_mut("content").and_then(|c| c.as_array_mut()) else {
            continue;
        };
        let before = blocks.len();
        blocks.retain(|block| !is_gateway_search(block));
        removed |= blocks.len() != before;
        for block in blocks.iter_mut() {
            removed |= drop_gateway_citations(block);
        }
        if blocks.is_empty() && before > 0 {
            blocks.push(serde_json::json!({"type": "text", "text": "(no content)"}));
        }
    }
    if !removed {
        return None;
    }
    serde_json::to_vec(&value).ok()
}

/// Take the citations the gateway wrote off a text block, and the `citations`
/// key with them when none of the host's are left. True when any went.
fn drop_gateway_citations(block: &mut serde_json::Value) -> bool {
    let Some(object) = block.as_object_mut() else {
        return false;
    };
    let Some(citations) = object.get_mut("citations").and_then(|c| c.as_array_mut()) else {
        return false;
    };
    let before = citations.len();
    citations
        .retain(|citation| citation.get("encrypted_index").and_then(|i| i.as_str()) != Some(""));
    let removed = citations.len() != before;
    if removed && citations.is_empty() {
        object.remove("citations");
    }
    removed
}

fn is_gateway_search(block: &serde_json::Value) -> bool {
    let gateway_id = |key: &str| {
        block
            .get(key)
            .and_then(|id| id.as_str())
            .is_some_and(|id| id.starts_with("ws_"))
    };
    match block.get("type").and_then(|t| t.as_str()) {
        Some("server_tool_use") => gateway_id("id"),
        Some("web_search_tool_result") => gateway_id("tool_use_id"),
        _ => false,
    }
}

fn is_unverifiable_thinking(block: &serde_json::Value) -> bool {
    block.get("type").and_then(|t| t.as_str()) == Some("thinking")
        && block
            .get("signature")
            .and_then(|s| s.as_str())
            .is_none_or(|s| s.is_empty() || s.starts_with(GATEWAY_SIGNATURE_PREFIX))
}

/// Whether any `"signature"` key holds `""` or a gateway-written value. Only
/// the bytes after each key are examined, so this is a scan, not a parse.
fn has_unverifiable_signature(body: &[u8]) -> bool {
    const KEY: &[u8] = b"\"signature\"";
    let mut from = 0;
    while let Some(at) = find(&body[from..], KEY) {
        let mut i = from + at + KEY.len();
        while body.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        if body.get(i) == Some(&b':') {
            i += 1;
            while body.get(i).is_some_and(u8::is_ascii_whitespace) {
                i += 1;
            }
            let rest = &body[i.min(body.len())..];
            if rest.starts_with(b"\"\"")
                || rest[1.min(rest.len())..].starts_with(GATEWAY_SIGNATURE_PREFIX.as_bytes())
            {
                return true;
            }
        }
        from = i.min(body.len());
    }
    false
}

/// Whether any `key` in `body` holds the empty string. A scan, not a parse.
fn has_empty_value(body: &[u8], key: &[u8]) -> bool {
    let mut from = 0;
    while let Some(at) = find(&body[from..], key) {
        let mut i = from + at + key.len();
        while body.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        if body.get(i) == Some(&b':') {
            i += 1;
            while body.get(i).is_some_and(u8::is_ascii_whitespace) {
                i += 1;
            }
            if body[i.min(body.len())..].starts_with(b"\"\"") {
                return true;
            }
        }
        from = i.min(body.len());
    }
    false
}

/// Vectorised, because every native relay pays for these scans on the whole
/// body: a window-by-window compare of a 143KB request held the verbatim relay
/// at the 1ms line routing-check draws, and each scan added on top crossed it.
fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    memchr::memmem::find(haystack, needle)
}

struct Scanner<'a> {
    b: &'a [u8],
    i: usize,
    end: usize,
}

impl<'a> Scanner<'a> {
    fn peek_byte(&self) -> Option<u8> {
        (self.i < self.end).then(|| self.b[self.i])
    }

    fn take(&mut self, want: u8) -> Option<()> {
        if self.peek_byte()? == want {
            self.i += 1;
            Some(())
        } else {
            None
        }
    }

    fn skip_ws(&mut self) {
        while let Some(c) = self.peek_byte() {
            if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' {
                self.i += 1;
            } else {
                break;
            }
        }
    }

    /// Read a key. Keys with escapes are treated as unrecognized rather than
    /// decoded: `model` and `stream` never need escaping, so an escaped key is
    /// by definition not one we route on.
    fn read_key(&mut self) -> Option<std::borrow::Cow<'a, str>> {
        let start = self.i + 1;
        let (end, escaped) = self.scan_string_span()?;
        if escaped {
            return Some(std::borrow::Cow::Owned(String::new()));
        }
        std::str::from_utf8(&self.b[start..end])
            .ok()
            .map(std::borrow::Cow::Borrowed)
    }

    /// Read a string value, refusing any that contains an escape sequence.
    /// A model name with a backslash in it is pathological; falling back to a
    /// real parse is the right answer and costs nothing in practice.
    fn read_simple_string(&mut self) -> Option<String> {
        if self.peek_byte()? != b'"' {
            return None;
        }
        let start = self.i + 1;
        let (end, escaped) = self.scan_string_span()?;
        if escaped {
            return None;
        }
        std::str::from_utf8(&self.b[start..end])
            .ok()
            .map(str::to_string)
    }

    fn read_bool(&mut self) -> Option<bool> {
        if self.b[self.i..self.end].starts_with(b"true") {
            self.i += 4;
            Some(true)
        } else if self.b[self.i..self.end].starts_with(b"false") {
            self.i += 5;
            Some(false)
        } else {
            None
        }
    }

    /// Walk a string starting at the opening quote. Returns the index of the
    /// closing quote and whether the contents contained any escape. Leaves the
    /// cursor just past the closing quote.
    fn scan_string_span(&mut self) -> Option<(usize, bool)> {
        if self.peek_byte()? != b'"' {
            return None;
        }
        self.i += 1;
        let mut escaped = false;
        while let Some(c) = self.peek_byte() {
            match c {
                b'\\' => {
                    escaped = true;
                    // Skip the escape and whatever it escapes, so a `\"` does
                    // not read as the end of the string.
                    self.i += 2;
                }
                b'"' => {
                    let close = self.i;
                    self.i += 1;
                    return Some((close, escaped));
                }
                _ => self.i += 1,
            }
        }
        None
    }

    /// Skip one JSON value of any shape. Returns false if the value runs past
    /// the scanned window.
    fn skip_value(&mut self) -> bool {
        let mut depth = 0usize;
        loop {
            self.skip_ws();
            let Some(c) = self.peek_byte() else {
                return false;
            };
            match c {
                b'"' => {
                    if self.scan_string_span().is_none() {
                        return false;
                    }
                }
                b'{' | b'[' => {
                    depth += 1;
                    self.i += 1;
                }
                b'}' | b']' => {
                    // A closer at depth 0 belongs to the enclosing object; the
                    // value we were skipping ended before it.
                    if depth == 0 {
                        return true;
                    }
                    depth -= 1;
                    self.i += 1;
                }
                b',' if depth == 0 => return true,
                _ => self.i += 1,
            }
            if depth == 0 {
                // A scalar or a balanced container: done.
                match c {
                    b'"' | b'}' | b']' => return true,
                    b'{' | b'[' => {}
                    _ => {
                        // Scalar run: consume until a delimiter.
                        while let Some(n) = self.peek_byte() {
                            if n == b',' || n == b'}' || n == b']' {
                                return true;
                            }
                            self.i += 1;
                        }
                        return false;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// A search the gateway reported from a Responses upstream is meaningful
    /// only to that upstream. An Anthropic-format host that runs its own reads
    /// the result's ciphertext, and the gateway wrote none: "If
    /// `encrypted_content` is missing or modified, the request fails with a 400."
    /// So both blocks go before a Messages relay; the host's own stay.
    #[test]
    fn a_search_the_gateway_reported_is_stripped_before_a_messages_relay() {
        let body = br#"{"messages":[
            {"role":"user","content":"latest rust?"},
            {"role":"assistant","content":[
                {"type":"server_tool_use","id":"ws_1","name":"web_search","input":{"query":"q"}},
                {"type":"web_search_tool_result","tool_use_id":"ws_1","content":[]},
                {"type":"text","text":"Rust 1.99."}]},
            {"role":"assistant","content":[
                {"type":"server_tool_use","id":"srvtoolu_2","name":"web_search","input":{"query":"q"}},
                {"type":"web_search_tool_result","tool_use_id":"srvtoolu_2","content":[]},
                {"type":"text","text":"From Claude."}]}]}"#;
        let out: serde_json::Value =
            serde_json::from_slice(&strip_gateway_search(body).expect("rewritten")).unwrap();
        let kinds = |i: usize| -> Vec<String> {
            out["messages"][i]["content"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| b["type"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(kinds(1), ["text"]);
        assert_eq!(
            kinds(2),
            ["server_tool_use", "web_search_tool_result", "text"]
        );
        assert_eq!(
            strip_gateway_search(br#"{"messages":[]}"#),
            None,
            "no ws_ id, no parse"
        );
    }

    /// The answer to a search the gateway reported cites it with citations the
    /// gateway wrote, which have no `encrypted_index`: the reference Anthropic
    /// reads back on every later turn. They go with the search. The answer's
    /// text stays, and so does any citation a host issued.
    #[test]
    fn a_citation_the_gateway_wrote_goes_with_its_search() {
        use serde_json::json;
        let body = br#"{"messages":[
            {"role":"user","content":"latest rust?"},
            {"role":"assistant","content":[
                {"type":"server_tool_use","id":"ws_1","name":"web_search","input":{"query":"q"}},
                {"type":"web_search_tool_result","tool_use_id":"ws_1","content":[]},
                {"type":"text","text":"Rust 1.99 is out.","citations":[
                    {"type":"web_search_result_location","url":"https://blog.rust-lang.org/",
                     "title":"Rust Blog","cited_text":"Rust 1.99 is out.","encrypted_index":""}]}]},
            {"role":"assistant","content":[
                {"type":"text","text":"Both.","citations":[
                    {"type":"web_search_result_location","url":"https://a.test/","title":"A",
                     "cited_text":"x","encrypted_index":""},
                    {"type":"web_search_result_location","url":"https://b.test/","title":"B",
                     "cited_text":"y","encrypted_index":"Eo8BCioIAhgB"}]}]}]}"#;
        let out: serde_json::Value =
            serde_json::from_slice(&strip_gateway_search(body).expect("rewritten")).unwrap();
        assert_eq!(
            out["messages"][1]["content"],
            json!([{"type": "text", "text": "Rust 1.99 is out."}])
        );
        assert_eq!(out["messages"][2]["content"][0]["text"], "Both.");
        assert_eq!(
            out["messages"][2]["content"][0]["citations"],
            json!([{"type": "web_search_result_location", "url": "https://b.test/", "title": "B",
                    "cited_text": "y", "encrypted_index": "Eo8BCioIAhgB"}])
        );

        let genuine = br#"{"messages":[{"role":"assistant","content":[{"type":"text","text":"t",
            "citations":[{"type":"web_search_result_location","encrypted_index":"Eo8B"}]}]}]}"#;
        assert_eq!(
            strip_gateway_search(genuine),
            None,
            "a host's citations are its own"
        );
    }

    use super::*;

    const BIG: usize = 1 << 20;

    #[test]
    fn reads_model_and_stream_when_they_lead() {
        let got = peek(br#"{"model":"claude-opus-5","stream":true}"#, BIG);
        assert_eq!(got.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(got.stream, Some(true));
    }

    #[test]
    fn finds_model_after_a_large_messages_array() {
        let body = format!(
            r#"{{"messages":[{{"role":"user","content":"{}"}}],"max_tokens":16000,"model":"claude-sonnet-5","stream":false}}"#,
            "x".repeat(20_000)
        );
        let got = peek(body.as_bytes(), BIG);
        assert_eq!(got.model.as_deref(), Some("claude-sonnet-5"));
        assert_eq!(got.stream, Some(false));
    }

    #[test]
    fn ignores_a_nested_model_key() {
        // The decoy sits inside message content; the real one is top level.
        let body = br#"{"messages":[{"role":"user","content":[{"type":"text","text":"x","model":"DECOY"}]}],"model":"claude-opus-5"}"#;
        let got = peek(body, BIG);
        assert_eq!(got.model.as_deref(), Some("claude-opus-5"));
    }

    #[test]
    fn is_not_fooled_by_a_brace_or_quote_inside_a_string() {
        let body = br#"{"system":"a } and a \" and a {","model":"claude-haiku-4-5"}"#;
        let got = peek(body, BIG);
        assert_eq!(got.model.as_deref(), Some("claude-haiku-4-5"));
    }

    #[test]
    fn a_truncated_prefix_is_inconclusive_rather_than_wrong() {
        let body = br#"{"messages":[{"role":"user","content":"aaaaaaaaaaaaaaaa"#;
        let got = peek(body, BIG);
        assert_eq!(got.model, None);
        assert!(!got.complete);
        assert!(
            !got.is_conclusive(),
            "caller must fall back to a full parse"
        );
    }

    #[test]
    fn hitting_the_scan_limit_is_inconclusive() {
        let body = format!(
            r#"{{"system":"{}","model":"claude-opus-5"}}"#,
            "y".repeat(5_000)
        );
        let got = peek(body.as_bytes(), 512);
        assert_eq!(got.model, None);
        assert!(!got.is_conclusive());
    }

    #[test]
    fn a_complete_object_with_no_model_is_conclusive() {
        let got = peek(br#"{"max_tokens":100,"stream":true}"#, BIG);
        assert_eq!(got.model, None);
        assert!(got.complete);
        assert!(
            got.is_conclusive(),
            "we saw the whole object; there is no model"
        );
    }

    #[test]
    fn an_escaped_model_value_falls_back_rather_than_guessing() {
        let got = peek(br#"{"model":"weird\\name"}"#, BIG);
        assert_eq!(got.model, None);
        assert!(!got.is_conclusive());
    }

    #[test]
    fn handles_whitespace_and_key_order() {
        let body = b"{\n  \"stream\" : true ,\n  \"model\" : \"glm-5.2\"\n}";
        let got = peek(body, BIG);
        assert_eq!(got.model.as_deref(), Some("glm-5.2"));
        assert_eq!(got.stream, Some(true));
    }

    #[test]
    fn skips_nested_containers_numbers_and_nulls() {
        let body = br#"{"a":[1,2,{"b":[3]}],"c":null,"d":-1.5e3,"e":{"f":{}},"model":"m"}"#;
        let got = peek(body, BIG);
        assert_eq!(got.model.as_deref(), Some("m"));
    }

    #[test]
    fn a_non_object_body_is_inconclusive() {
        assert!(!peek(b"[1,2,3]", BIG).is_conclusive());
        assert!(!peek(b"not json at all", BIG).is_conclusive());
        assert!(!peek(b"", BIG).is_conclusive());
    }

    #[test]
    fn tolerates_tools_and_thinking_shaped_bodies() {
        let body = br#"{"model":"claude-opus-5","thinking":{"type":"adaptive"},"tools":[{"name":"bash","input_schema":{"type":"object","properties":{"command":{"type":"string"}}}}],"stream":true}"#;
        let got = peek(body, BIG);
        assert_eq!(got.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(got.stream, Some(true));
    }
}

#[cfg(test)]
mod rename_tests {
    use super::*;

    const LIMIT: usize = 64 * 1024;

    /// The bug this exists for: a provider that renames a model resolved the
    /// new name and recorded it, but relayed the client's bytes untouched, so
    /// the upstream saw the gateway's id and rejected it.
    #[test]
    fn renames_the_top_level_model() {
        let body = br#"{"model":"opencode-go-deepseek-v4-flash","max_tokens":8}"#;
        let Rewrite::Rewritten(out) = rewrite_model(body, "deepseek-v4-flash", LIMIT) else {
            panic!("a differing model must be rewritten");
        };
        let parsed: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["model"], "deepseek-v4-flash");
        assert_eq!(parsed["max_tokens"], 8, "everything else survives");
    }

    /// The common case, and the one that must stay a verbatim byte relay.
    #[test]
    fn leaves_an_unrenamed_body_alone() {
        let body = br#"{"model":"claude-opus-5","max_tokens":8}"#;
        assert!(matches!(
            rewrite_model(body, "claude-opus-5", LIMIT),
            Rewrite::Unchanged
        ));
    }

    /// A `model` inside message content is at depth 3. Rewriting it would
    /// corrupt the conversation, which is the thing a regex gets wrong.
    #[test]
    fn ignores_a_nested_model_key() {
        let body = br#"{"messages":[{"role":"user","content":"{\"model\":\"x\"}"}],"model":"a"}"#;
        let Rewrite::Rewritten(out) = rewrite_model(body, "b", LIMIT) else {
            panic!("the top-level model must still be found after a nested one");
        };
        let parsed: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["model"], "b");
        assert!(
            String::from_utf8_lossy(&out).contains(r#"\"model\":\"x\""#),
            "the nested occurrence must be untouched"
        );
    }

    /// Bodies with no model at all -- a `/v1/models` GET, a catch-all route --
    /// must pass through rather than being refused.
    #[test]
    fn a_body_with_no_model_is_unchanged() {
        assert!(matches!(
            rewrite_model(b"{}", "x", LIMIT),
            Rewrite::Unchanged
        ));
        assert!(matches!(rewrite_model(b"", "x", LIMIT), Rewrite::Unchanged));
        assert!(matches!(
            rewrite_model(b"not json at all", "x", LIMIT),
            Rewrite::Unchanged
        ));
    }

    /// Past the scan limit the scanner gives up; a real parse must still find it
    /// rather than the rename silently not happening.
    #[test]
    fn falls_back_to_a_parse_when_the_model_is_past_the_scan_limit() {
        let filler = "x".repeat(500);
        let body = format!(r#"{{"system":"{filler}","model":"old"}}"#);
        let Rewrite::Rewritten(out) = rewrite_model(body.as_bytes(), "new", 64) else {
            panic!("a model beyond the peek limit must still be renamed");
        };
        let parsed: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["model"], "new");
    }
}

#[cfg(test)]
mod thinking_tests {
    use super::*;

    /// What Claude Code sends back after a GLM turn: the chat-completions
    /// adapter emitted reasoning as a thinking block with no signature.
    #[test]
    fn an_unsigned_thinking_block_is_removed_and_the_rest_kept() {
        let body = br#"{"model":"claude-opus-5","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"thinking","thinking":"from glm","signature":""},{"type":"tool_use","id":"t1","name":"ls","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#;
        let out = strip_unverifiable_thinking(body).expect("rewritten");
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        let blocks = value["messages"][1]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0]["type"], "tool_use");
        assert_eq!(value["messages"][2]["content"][0]["tool_use_id"], "t1");
    }

    #[test]
    fn a_gateway_signature_is_removed_and_an_anthropic_one_kept() {
        let body = br#"{"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"a","signature": "tuneloop:gemini:abc"},{"type":"thinking","thinking":"b","signature":"EqQBCgIYAhIM"},{"type":"text","text":"done"}]}]}"#;
        let out = strip_unverifiable_thinking(body).expect("rewritten");
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        let blocks = value["messages"][0]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["signature"], "EqQBCgIYAhIM");
    }

    /// The hot path: a conversation Claude produced is never parsed.
    #[test]
    fn a_body_with_only_anthropic_signatures_is_left_as_bytes() {
        let body = br#"{"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"a","signature":"EqQBCgIYAhIM"}]}],"system":"say \"signature\": things"}"#;
        assert!(!has_unverifiable_signature(body));
        assert_eq!(strip_unverifiable_thinking(body), None);
        assert_eq!(strip_unverifiable_thinking(br#"{"model":"m"}"#), None);
    }

    #[test]
    fn a_turn_that_was_only_reasoning_keeps_a_placeholder() {
        let body = br#"{"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"a","signature":""}]}]}"#;
        let out = strip_unverifiable_thinking(body).expect("rewritten");
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(value["messages"][0]["content"][0]["type"], "text");
    }
}
