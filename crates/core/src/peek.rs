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
    pub stream: Option<bool>,
    /// True when the scanner reached the end of the top-level object, so the
    /// absence of a field is a fact rather than an artifact of truncation.
    pub complete: bool,
}

impl Peek {
    fn incomplete(model: Option<String>, stream: Option<bool>) -> Self {
        Self {
            model,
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
        return Peek::incomplete(None, None);
    }

    let mut model = None;
    let mut stream = None;

    loop {
        s.skip_ws();

        match s.peek_byte() {
            // End of the top-level object: whatever we have is the whole truth.
            Some(b'}') => {
                return Peek {
                    model,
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
            _ => return Peek::incomplete(model, stream),
        }

        let Some(key) = s.read_key() else {
            return Peek::incomplete(model, stream);
        };

        s.skip_ws();
        if s.take(b':').is_none() {
            return Peek::incomplete(model, stream);
        }
        s.skip_ws();

        match key.as_ref() {
            "model" => match s.read_simple_string() {
                Some(value) => model = Some(value),
                None => return Peek::incomplete(model, stream),
            },
            "stream" => match s.read_bool() {
                Some(value) => stream = Some(value),
                None => return Peek::incomplete(model, stream),
            },
            _ => {
                if !s.skip_value() {
                    return Peek::incomplete(model, stream);
                }
            }
        }

        // Both in hand: stop early rather than walking a multi-megabyte body.
        if model.is_some() && stream.is_some() {
            return Peek::incomplete(model, stream);
        }
    }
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
