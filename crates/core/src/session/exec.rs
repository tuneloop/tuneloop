//! Codex's `exec` envelope.
//!
//! From 0.163 Codex makes every tool call through one: the model writes a
//! JavaScript program, and each `tools.<name>(arg)` in it is a call. Read in
//! enterprise's terms (`adapters/codex/exec-envelope.ts`), with a reader of
//! its own instead of acorn: the program is only read, never run.
//!
//! The reader is a tokenizer and a bracket stack, not a parser. What it needs
//! to know of a call is whether it runs once, and that is decided by what
//! surrounds it: a call in straight-line code, or in an argument or array
//! there (`Promise.allSettled([...])`), runs once. One in a loop, a function,
//! a branch or a short circuit may run any number of times, and is kept, with
//! its argument as written, without a value. An argument's value is read only
//! when it is JSON written out: literals, arrays, objects, a spread, and names
//! bound by a top-level `const` to one of those, where nothing else in the
//! program can change or hide them.
//!
//! What the calls returned is in what the program printed: the runtime's line
//! saying how it ended (`Script completed`, `Script running with cell ID N`,
//! `Script failed`), then a block for each `text()`. A program still running
//! is finished by a `wait` on its cell, which prints the rest. The blocks are
//! the calls' only when they say whose is whose: one call takes them all, or
//! there is one block for each call, in order. A command left running says
//! which process it left, and a later `write_stdin` on that process polls the
//! rest of the command's output.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Number, Value};

use super::claude_code::MappedAction;
use super::codex;
use super::model::{CanonicalAction, ContentBlock, Event, ToolCall, ToolResult};

/// Where a `tool_use` is: its event's index, and its block's. A forked
/// thread's history copies its parent's, so one id can be in several places.
pub type At = (usize, usize);

/// A session's `exec` calls, each as the calls in its program.
#[derive(Default)]
pub struct Unpacked {
    /// An envelope, by where it is: its calls, in the order its program makes
    /// them.
    pub calls: HashMap<At, Vec<ToolCall>>,
    /// The `wait` calls whose output was an envelope's.
    pub waits: HashSet<At>,
}

/// How a program ended, by the line the runtime printed first.
#[derive(Debug, Clone, PartialEq)]
enum Ended {
    Completed,
    Running(String),
    Failed,
    /// No such line: `aborted by user after …`, or no output at all.
    Unframed,
}

struct Envelope<'e> {
    at: At,
    id: &'e str,
    thread: Option<&'e str>,
    is_sidechain: bool,
    ts: Option<&'e str>,
    sites: Vec<Site>,
    ended: Ended,
    blocks: Vec<Value>,
    waits: Vec<At>,
}

/// Every `exec` call in `events` whose program reads, unpacked. `results`
/// holds each call's output by its id.
pub fn unpack(events: &[Event], results: &HashMap<&str, (bool, &Value)>) -> Unpacked {
    let output = |id: &str| results.get(id).map(|(_, output)| *output);
    let mut envelopes: Vec<Envelope> = Vec::new();
    for (e, event) in events.iter().enumerate() {
        let Event::Assistant(message) = event else {
            continue;
        };
        for (b, block) in message.blocks.iter().enumerate() {
            let ContentBlock::ToolUse { id, name, input } = block else {
                continue;
            };
            let thread = message.agent_id.as_deref();
            match (name.as_str(), input) {
                ("exec", Value::String(program)) => {
                    let Some(sites) = sites(program).filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    let (ended, blocks) = printed(output(id));
                    envelopes.push(Envelope {
                        at: (e, b),
                        id,
                        thread,
                        is_sidechain: message.is_sidechain,
                        ts: message.ts.as_deref(),
                        sites,
                        ended,
                        blocks,
                        waits: Vec::new(),
                    });
                }
                ("wait", input) => {
                    let cell = match input.get("cell_id") {
                        Some(Value::String(cell)) => cell.clone(),
                        Some(Value::Number(cell)) => cell.to_string(),
                        _ => continue,
                    };
                    let Some(waited) = output(id) else {
                        continue;
                    };
                    let running = Ended::Running(cell);
                    if let Some(envelope) = envelopes
                        .iter_mut()
                        .rev()
                        .find(|e| e.thread == thread && e.ended == running)
                    {
                        let (ended, blocks) = printed(Some(waited));
                        envelope.ended = ended;
                        envelope.blocks.extend(blocks);
                        envelope.waits.push((e, b));
                    }
                }
                _ => {}
            }
        }
    }

    // Each call with the blocks that are its own, where they are known.
    let mut unpacked: Vec<(&Envelope, Vec<Option<Vec<Value>>>)> = Vec::new();
    for envelope in &envelopes {
        let n = envelope.sites.len();
        let own = if n == 1 {
            vec![(!envelope.blocks.is_empty()).then(|| envelope.blocks.clone())]
        } else if matches!(envelope.ended, Ended::Failed | Ended::Unframed) {
            // A program that stopped part way does not say which calls ran.
            continue;
        } else if envelope.blocks.len() == n {
            envelope
                .blocks
                .iter()
                .map(|b| Some(vec![b.clone()]))
                .collect()
        } else {
            vec![None; n]
        };
        unpacked.push((envelope, own));
    }
    poll(&mut unpacked);

    let mut out = Unpacked::default();
    for (envelope, own) in unpacked {
        out.waits.extend(&envelope.waits);
        let calls = envelope
            .sites
            .iter()
            .zip(own)
            .enumerate()
            .map(|(n, (site, blocks))| call(envelope, n, site, blocks))
            .collect();
        out.calls.insert(envelope.at, calls);
    }
    out
}

/// What a program printed: how it ended, and its blocks after that line. A
/// program that printed nothing yet is answered with the line alone, as text.
fn printed(output: Option<&Value>) -> (Ended, Vec<Value>) {
    match output {
        Some(Value::Array(blocks)) => {
            let first = blocks
                .first()
                .and_then(|b| b.get("text"))
                .and_then(Value::as_str);
            match first.and_then(|text| text.lines().next()).and_then(ended) {
                Some(ended) => (ended, blocks[1..].to_vec()),
                None => (Ended::Unframed, blocks.clone()),
            }
        }
        Some(Value::String(text)) => match text.lines().next().and_then(ended) {
            Some(ended) => {
                let rest = text.split_once("Output:\n").map_or("", |(_, rest)| rest);
                let blocks = (!rest.is_empty()).then(|| Value::String(rest.to_string()));
                (ended, blocks.into_iter().collect())
            }
            None => (Ended::Unframed, vec![Value::String(text.clone())]),
        },
        Some(other) => (Ended::Unframed, vec![other.clone()]),
        None => (Ended::Unframed, Vec::new()),
    }
}

fn ended(line: &str) -> Option<Ended> {
    match line {
        "Script completed" => Some(Ended::Completed),
        "Script failed" => Some(Ended::Failed),
        _ => line
            .strip_prefix("Script running with cell ID ")
            .map(|cell| Ended::Running(cell.trim().to_string())),
    }
}

/// Appends each `write_stdin` poll's blocks to the `exec_command` whose
/// result named the process it polls, in the same thread.
fn poll(unpacked: &mut [(&Envelope, Vec<Option<Vec<Value>>>)]) {
    let mut left: HashMap<(Option<&str>, String), (usize, usize)> = HashMap::new();
    for e in 0..unpacked.len() {
        let envelope = unpacked[e].0;
        for (n, site) in envelope.sites.iter().enumerate() {
            let Some(blocks) = unpacked[e].1[n].clone() else {
                continue;
            };
            match site.name.as_str() {
                "exec_command" => {
                    for id in processes(&blocks) {
                        left.insert((envelope.thread, id), (e, n));
                    }
                }
                "write_stdin" => {
                    let polled = site.input.as_ref().and_then(|i| i.get("session_id"));
                    let Some(polled) =
                        polled.map(|id| id.to_string().trim_matches('"').to_string())
                    else {
                        continue;
                    };
                    if let Some(&(pe, pn)) = left.get(&(envelope.thread, polled)) {
                        if let Some(command) = unpacked[pe].1[pn].as_mut() {
                            command.extend(blocks);
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// The processes a command's result says it left running.
fn processes(blocks: &[Value]) -> Vec<String> {
    blocks
        .iter()
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter_map(|text| serde_json::from_str::<Value>(text).ok())
        .filter_map(|result| {
            let found = result
                .get("session_id")
                .or_else(|| result.pointer("/value/session_id"))?;
            Some(found.to_string().trim_matches('"').to_string())
        })
        .collect()
}

fn call(envelope: &Envelope, n: usize, site: &Site, blocks: Option<Vec<Value>>) -> ToolCall {
    let (mapped, input) = match &site.input {
        Some(value) => {
            let mapped = codex::map_action(&site.name, value);
            let input = codex::input_of(&mapped, value);
            (mapped, input)
        }
        None => (
            MappedAction {
                action: CanonicalAction::Other,
                target: Default::default(),
                name: None,
            },
            json!({ "_raw": site.source }),
        ),
    };
    let is_error = blocks.as_deref().is_some_and(codex::call_failed);
    ToolCall {
        id: format!("{}:{n}", envelope.id),
        parent_id: Some(envelope.id.to_string()),
        name: mapped.name.unwrap_or_else(|| site.name.clone()),
        action: mapped.action,
        input,
        target: mapped.target,
        result: ToolResult {
            ok: !is_error,
            is_error,
            raw: blocks.map(Value::Array),
        },
        is_sidechain: envelope.is_sidechain,
        ts: envelope.ts.map(str::to_string),
    }
}

/// One `tools.<name>(arg)` in a program.
#[derive(Debug, Clone, PartialEq)]
pub struct Site {
    pub name: String,
    /// The argument's value, when the program writes it out and the call runs
    /// once. `None` for an argument the program computes, or a call it may
    /// make any number of times.
    pub input: Option<Value>,
    /// The argument as written.
    pub source: String,
}

/// The calls a program makes, in the order it writes them. `None` for a
/// program this does not read with confidence, which then stays one call.
pub fn sites(program: &str) -> Option<Vec<Site>> {
    let tokens = Lexer::new(program).tokens(false)?;
    let mut reader = Reader {
        tokens: &tokens,
        stack: Vec::new(),
        flagged: false,
        header: None,
        names: names(&tokens),
        bound: HashMap::new(),
    };
    let mut found = Vec::new();
    for at in 0..tokens.len() {
        if let Some(site) = reader.step(at, program)? {
            found.push(site);
        }
    }
    reader.stack.is_empty().then_some(found)
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Ident(String),
    Str(String),
    /// A template literal's text, when it has no substitutions.
    Template(Option<String>),
    Num(String),
    Regex,
    Punct(&'static str),
}

#[derive(Debug)]
struct Token {
    tok: Tok,
    start: usize,
    end: usize,
    /// A line break before it: where a statement may end without a `;`.
    newline_before: bool,
}

/// Longest first, so each is matched whole.
const PUNCTUATORS: &[&str] = &[
    ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=",
    "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
    "**", "<<", ">>", "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%",
    "&", "|", "^", "!", "~", "?", ":", "=", ".",
];

/// Words after which a `/` opens a pattern rather than divides.
const BEFORE_EXPRESSION: &[&str] = &[
    "return",
    "typeof",
    "instanceof",
    "in",
    "of",
    "new",
    "delete",
    "void",
    "throw",
    "case",
    "do",
    "else",
    "yield",
    "await",
];

struct Lexer<'a> {
    src: &'a str,
    at: usize,
}

impl<'a> Lexer<'a> {
    fn new(src: &'a str) -> Self {
        Lexer { src, at: 0 }
    }

    fn peek(&self) -> Option<char> {
        self.src[self.at..].chars().next()
    }

    fn peek_at(&self, n: usize) -> Option<char> {
        self.src[self.at..].chars().nth(n)
    }

    fn bump(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += c.len_utf8();
        Some(c)
    }

    /// Every token to the end, or with `in_substitution` to the `}` closing a
    /// template's `${`. `None` on anything this does not read.
    fn tokens(&mut self, in_substitution: bool) -> Option<Vec<Token>> {
        let mut out: Vec<Token> = Vec::new();
        let mut depth = 0usize;
        let mut newline = false;
        loop {
            let Some(c) = self.peek() else {
                return (!in_substitution).then_some(out);
            };
            if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                newline = true;
                self.bump();
                continue;
            }
            if c.is_whitespace() || c == '\u{feff}' {
                self.bump();
                continue;
            }
            if c == '/' && self.peek_at(1) == Some('/') {
                while self.peek().is_some_and(|c| c != '\n') {
                    self.bump();
                }
                continue;
            }
            if c == '/' && self.peek_at(1) == Some('*') {
                let end = self.src[self.at + 2..].find("*/")?;
                newline |= self.src[self.at..self.at + 2 + end].contains('\n');
                self.at += 2 + end + 2;
                continue;
            }
            let start = self.at;
            let tok = if c.is_ascii_alphabetic() || c == '_' || c == '$' {
                while self
                    .peek()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
                {
                    self.bump();
                }
                Tok::Ident(self.src[start..self.at].to_string())
            } else if c.is_ascii_digit()
                || (c == '.' && self.peek_at(1).is_some_and(|c| c.is_ascii_digit()))
            {
                self.number()
            } else if c == '"' || c == '\'' {
                self.bump();
                Tok::Str(self.string(c)?)
            } else if c == '`' {
                self.bump();
                Tok::Template(self.template()?)
            } else if c == '/' && pattern_may_follow(out.last().map(|t| &t.tok)) {
                self.pattern()?;
                Tok::Regex
            } else if !c.is_ascii() {
                return None;
            } else {
                let rest = &self.src[self.at..];
                let mut p = *PUNCTUATORS.iter().find(|p| rest.starts_with(**p))?;
                // `a?.5:1` is a conditional, not optional chaining.
                if p == "?." && self.peek_at(2).is_some_and(|c| c.is_ascii_digit()) {
                    p = "?";
                }
                self.at += p.len();
                if in_substitution {
                    match p {
                        "{" => depth += 1,
                        "}" if depth == 0 => return Some(out),
                        "}" => depth -= 1,
                        _ => {}
                    }
                }
                Tok::Punct(p)
            };
            out.push(Token {
                tok,
                start,
                end: self.at,
                newline_before: std::mem::take(&mut newline),
            });
        }
    }

    fn number(&mut self) -> Tok {
        let start = self.at;
        let hex = self.src[self.at..].starts_with("0x") || self.src[self.at..].starts_with("0X");
        while let Some(c) = self.peek() {
            let exponent_sign = !hex
                && (c == '+' || c == '-')
                && matches!(self.src[start..self.at].chars().last(), Some('e' | 'E'));
            if c.is_ascii_alphanumeric() || c == '_' || c == '.' || exponent_sign {
                self.bump();
            } else {
                break;
            }
        }
        Tok::Num(self.src[start..self.at].to_string())
    }

    /// A quoted string's text, its opening quote taken.
    fn string(&mut self, quote: char) -> Option<String> {
        let mut out = String::new();
        loop {
            match self.bump()? {
                c if c == quote => return Some(out),
                '\n' | '\r' => return None,
                '\\' => self.escape(&mut out)?,
                c => out.push(c),
            }
        }
    }

    /// A template's text, its backtick taken; `None` inside when it has
    /// substitutions. A call in a substitution is not read.
    fn template(&mut self) -> Option<Option<String>> {
        let mut out = String::new();
        let mut computed = false;
        loop {
            match self.bump()? {
                '`' => return Some((!computed).then_some(out)),
                '\\' => self.escape(&mut out)?,
                '$' if self.peek() == Some('{') => {
                    self.bump();
                    let inner = self.tokens(true)?;
                    if inner.iter().any(|t| t.tok == Tok::Ident("tools".into())) {
                        return None;
                    }
                    computed = true;
                }
                '\r' => {
                    if self.peek() == Some('\n') {
                        self.bump();
                    }
                    out.push('\n');
                }
                c => out.push(c),
            }
        }
    }

    /// One escape, its backslash taken, as JavaScript cooks it.
    fn escape(&mut self, out: &mut String) -> Option<()> {
        let c = self.bump()?;
        match c {
            'n' => out.push('\n'),
            't' => out.push('\t'),
            'r' => out.push('\r'),
            'b' => out.push('\u{8}'),
            'f' => out.push('\u{c}'),
            'v' => out.push('\u{b}'),
            '0' if !self.peek().is_some_and(|c| c.is_ascii_digit()) => out.push('\0'),
            '1'..='9' | '0' => return None,
            'x' => {
                let hex: String = (0..2).filter_map(|_| self.bump()).collect();
                out.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?)?);
            }
            'u' => {
                let unit = self.code_unit()?;
                let c = if (0xD800..0xDC00).contains(&unit) {
                    if !self.src[self.at..].starts_with("\\u") {
                        return None;
                    }
                    self.at += 2;
                    let low = self.code_unit()?;
                    if !(0xDC00..0xE000).contains(&low) {
                        return None;
                    }
                    char::from_u32(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00))?
                } else {
                    char::from_u32(unit)?
                };
                out.push(c);
            }
            // A line continuation.
            '\n' | '\u{2028}' | '\u{2029}' => {}
            '\r' => {
                if self.peek() == Some('\n') {
                    self.bump();
                }
            }
            c => out.push(c),
        }
        Some(())
    }

    /// `HHHH` or `{H…}` after `\u`.
    fn code_unit(&mut self) -> Option<u32> {
        let hex: String = if self.peek() == Some('{') {
            self.bump();
            let end = self.src[self.at..].find('}')?;
            let hex = self.src[self.at..self.at + end].to_string();
            self.at += end + 1;
            hex
        } else {
            (0..4).filter_map(|_| self.bump()).collect()
        };
        u32::from_str_radix(&hex, 16).ok()
    }

    /// A regular expression literal, skipped.
    fn pattern(&mut self) -> Option<()> {
        self.bump();
        let mut class = false;
        loop {
            match self.bump()? {
                '\n' | '\r' => return None,
                '\\' => {
                    self.bump()?;
                }
                '[' => class = true,
                ']' => class = false,
                '/' if !class => break,
                _ => {}
            }
        }
        while self.peek().is_some_and(|c| c.is_ascii_alphabetic()) {
            self.bump();
        }
        Some(())
    }
}

fn pattern_may_follow(prev: Option<&Tok>) -> bool {
    match prev {
        None => true,
        Some(Tok::Punct(p)) => !matches!(*p, ")" | "]" | "}"),
        Some(Tok::Ident(word)) => BEFORE_EXPRESSION.contains(&word.as_str()),
        Some(_) => false,
    }
}

/// What a token may make conditional: the rest of its statement, after it,
/// may run any number of times, or not at all.
fn is_condition(tok: &Tok) -> bool {
    match tok {
        Tok::Punct(p) => matches!(
            *p,
            "?" | "?." | "&&" | "||" | "??" | "&&=" | "||=" | "??=" | "=>"
        ),
        Tok::Ident(word) => matches!(
            word.as_str(),
            "function"
                | "class"
                | "for"
                | "while"
                | "do"
                | "if"
                | "else"
                | "switch"
                | "with"
                | "catch"
                | "case"
                | "yield"
        ),
        _ => false,
    }
}

/// What can end a statement, so that a line break after it may.
fn may_end(tok: &Tok) -> bool {
    match tok {
        Tok::Punct(p) => matches!(*p, ")" | "]" | "}" | "++" | "--"),
        Tok::Ident(word) => !BEFORE_EXPRESSION.contains(&word.as_str()) && !is_condition(tok),
        _ => true,
    }
}

/// What carries a statement on from the line before: an operator, an
/// argument list, a member, a tagged template.
fn continues(tok: &Tok) -> bool {
    match tok {
        Tok::Punct(p) => !matches!(*p, "{" | "!" | "~" | "++" | "--"),
        Tok::Template(_) => true,
        _ => false,
    }
}

/// What could give a name another value than the one a top-level `const`
/// binds: another declaration of it, which hides it where it is in force;
/// and, for an object, any use but in a call's argument or a spread, through
/// which the object can be changed or another name made for it.
struct Names {
    redeclared: HashSet<String>,
    used: HashSet<String>,
}

fn names(tokens: &[Token]) -> Names {
    let mut declared: HashMap<&str, usize> = HashMap::new();
    let mut declaring: HashSet<usize> = HashSet::new();
    for (at, token) in tokens.iter().enumerate() {
        if !matches!(&token.tok, Tok::Ident(w) if matches!(w.as_str(), "const" | "let" | "var")) {
            continue;
        }
        // The name, or each name in a destructuring pattern.
        let mut depth = 0usize;
        for (i, t) in tokens.iter().enumerate().skip(at + 1) {
            match &t.tok {
                Tok::Ident(name) => {
                    *declared.entry(name).or_default() += 1;
                    declaring.insert(i);
                }
                Tok::Punct("{" | "[") => depth += 1,
                Tok::Punct("}" | "]") if depth > 0 => depth -= 1,
                _ => {}
            }
            if depth == 0 {
                break;
            }
        }
    }
    let arguments: Vec<std::ops::Range<usize>> = (0..tokens.len())
        .filter(|&at| tokens[at].tok == Tok::Ident("tools".into()))
        .filter_map(|at| call_at(tokens, at))
        .filter_map(|(_, open)| Some(open + 1..first_argument_end(tokens, open)?))
        .collect();
    let mut used = HashSet::new();
    for (at, token) in tokens.iter().enumerate() {
        let Tok::Ident(name) = &token.tok else {
            continue;
        };
        let prev = at.checked_sub(1).map(|p| &tokens[p].tok);
        let next = tokens.get(at + 1).map(|t| &t.tok);
        let member = matches!(prev, Some(Tok::Punct("." | "?.")));
        let key = matches!(prev, Some(Tok::Punct("{" | ","))) && next == Some(&Tok::Punct(":"));
        let spread = prev == Some(&Tok::Punct("..."));
        let argument = arguments.iter().any(|range| range.contains(&at));
        if !(declaring.contains(&at) || member || key || spread || argument) {
            used.insert(name.clone());
        }
    }
    Names {
        redeclared: declared
            .into_iter()
            .filter(|(_, n)| *n > 1)
            .map(|(name, _)| name.to_string())
            .collect(),
        used,
    }
}

/// `tools.<name>(` or `tools["<name>"](` at `at`: the name, and where its
/// `(` is.
fn call_at(tokens: &[Token], at: usize) -> Option<(String, usize)> {
    let tok = |i: usize| tokens.get(i).map(|t| &t.tok);
    let open = |i: usize, p: &'static str| tok(i) == Some(&Tok::Punct(p));
    match (tok(at + 1), tok(at + 2)) {
        (Some(Tok::Punct(".")), Some(Tok::Ident(name))) if open(at + 3, "(") => {
            Some((name.clone(), at + 3))
        }
        (Some(Tok::Punct("[")), Some(Tok::Str(name))) if open(at + 3, "]") && open(at + 4, "(") => {
            Some((name.clone(), at + 4))
        }
        _ => None,
    }
}

/// Where a call's first argument ends: the `,` or `)` after it, at its own
/// depth.
fn first_argument_end(tokens: &[Token], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut end = open + 1;
    loop {
        match &tokens.get(end)?.tok {
            Tok::Punct("(" | "[" | "{") => depth += 1,
            Tok::Punct(")" | ",") if depth == 0 => return Some(end),
            Tok::Punct(")" | "]" | "}") => depth -= 1,
            _ => {}
        }
        end += 1;
    }
}

/// An open bracket.
#[derive(Debug)]
enum Open {
    /// `header`: an `if`, `for`, `while` or `with`'s, which a body follows.
    Paren {
        header: bool,
    },
    Square,
    Object,
    /// A block of statements: `opaque` when what is in it may run any number
    /// of times (a loop's, a function's, a branch's); `flagged` when its
    /// current statement has met a condition.
    Block {
        opaque: bool,
        flagged: bool,
    },
}

struct Reader<'t> {
    tokens: &'t [Token],
    stack: Vec<Open>,
    /// The top level's `flagged`.
    flagged: bool,
    /// Where the last header's `)` is: its body may start on the next line.
    header: Option<usize>,
    names: Names,
    /// Names a top-level `const` binds to a value.
    bound: HashMap<String, Value>,
}

impl Reader<'_> {
    fn tok(&self, at: usize) -> Option<&Tok> {
        self.tokens.get(at).map(|t| &t.tok)
    }

    /// Whether statements are what comes next: not inside an expression's
    /// brackets.
    fn at_statement(&self) -> bool {
        matches!(self.stack.last(), None | Some(Open::Block { .. }))
    }

    fn statement_flag(&mut self) -> &mut bool {
        for open in self.stack.iter_mut().rev() {
            if let Open::Block { flagged, .. } = open {
                return flagged;
            }
        }
        &mut self.flagged
    }

    /// Whether a call here runs once: in no opaque block, and after no
    /// condition in its statement or any statement around it.
    fn runs_once(&self) -> bool {
        !self.flagged
            && self.stack.iter().all(|open| match open {
                Open::Block { opaque, flagged } => !opaque && !flagged,
                _ => true,
            })
    }

    /// Reads token `at`: a call when it opens one, and `None` for what this
    /// does not read.
    fn step(&mut self, at: usize, program: &str) -> Option<Option<Site>> {
        let tokens = self.tokens;
        let token = &tokens[at];
        let prev = at.checked_sub(1).map(|p| &tokens[p].tok);
        // A statement that ends at a line break, without a `;`; not between
        // an `if (…)` and its body.
        if token.newline_before
            && self.at_statement()
            && prev.is_some_and(may_end)
            && !continues(&token.tok)
            && self.header.is_none_or(|h| h + 1 != at)
        {
            *self.statement_flag() = false;
        }
        if is_condition(&token.tok) {
            *self.statement_flag() = true;
        }
        match &token.tok {
            Tok::Punct(";") if self.at_statement() => *self.statement_flag() = false,
            Tok::Punct("(") => self.stack.push(Open::Paren {
                header: matches!(prev, Some(Tok::Ident(w)) if matches!(w.as_str(), "if" | "for" | "while" | "with")),
            }),
            Tok::Punct("[") => self.stack.push(Open::Square),
            Tok::Punct("{") => {
                let open = self.brace(prev);
                self.stack.push(open);
            }
            Tok::Punct(")") => match self.stack.pop()? {
                Open::Paren { header: true } => self.header = Some(at),
                Open::Paren { header: false } => {}
                _ => return None,
            },
            Tok::Punct("]") => {
                if !matches!(self.stack.pop()?, Open::Square) {
                    return None;
                }
            }
            Tok::Punct("}") => match self.stack.pop()? {
                Open::Object => {}
                // A block's end ends the statement it is the body of.
                Open::Block { .. } if self.at_statement() => *self.statement_flag() = false,
                Open::Block { .. } => {}
                _ => return None,
            },
            Tok::Ident(word) if word == "const" && self.stack.is_empty() && !self.flagged => {
                self.bind(at + 1);
            }
            Tok::Ident(word) if word == "tools" => return self.site(at, program),
            _ => {}
        }
        Some(None)
    }

    /// A `{`: a block or an object, by what comes before it.
    fn brace(&self, prev: Option<&Tok>) -> Open {
        match prev {
            None => Open::Block {
                opaque: false,
                flagged: false,
            },
            Some(Tok::Punct(")" | "=>")) => Open::Block {
                opaque: true,
                flagged: false,
            },
            Some(Tok::Ident(word)) if word == "try" || word == "finally" => Open::Block {
                opaque: false,
                flagged: false,
            },
            Some(Tok::Ident(word)) if BEFORE_EXPRESSION.contains(&word.as_str()) => Open::Object,
            // `else`, `do`, `catch`, a class's body.
            Some(Tok::Ident(_)) => Open::Block {
                opaque: true,
                flagged: false,
            },
            Some(Tok::Punct(";" | "}" | "{")) if self.at_statement() => Open::Block {
                opaque: false,
                flagged: false,
            },
            _ => Open::Object,
        }
    }

    /// `const NAME = value[, NAME = value]`, bound where each value is JSON
    /// that nothing else in the program can change ([`Names`]).
    fn bind(&mut self, mut at: usize) {
        loop {
            let (Some(Tok::Ident(name)), Some(Tok::Punct("="))) = (self.tok(at), self.tok(at + 1))
            else {
                return;
            };
            let Some((value, next)) = value(self.tokens, at + 2, &self.bound) else {
                return;
            };
            let ends = match self.tokens.get(next) {
                None => true,
                Some(t) => {
                    matches!(t.tok, Tok::Punct(";" | ","))
                        || (t.newline_before && !continues(&t.tok))
                }
            };
            if !ends {
                return;
            }
            let changeable = matches!(value, Value::Object(_) | Value::Array(_))
                && self.names.used.contains(name);
            if !changeable && !self.names.redeclared.contains(name) {
                self.bound.insert(name.clone(), value);
            }
            if self.tok(next) != Some(&Tok::Punct(",")) {
                return;
            }
            at = next + 1;
        }
    }

    /// `tools.<name>(arg)` or `tools["<name>"](arg)` at `at`. `None` for
    /// `tools` used any other way, through which a call could go unseen.
    fn site(&self, at: usize, program: &str) -> Option<Option<Site>> {
        let prev = at.checked_sub(1).and_then(|p| self.tok(p));
        if matches!(prev, Some(Tok::Punct("." | "?."))) {
            // Some other object's `tools`: read, and not called.
            return match self.tok(at + 1) {
                Some(Tok::Punct("." | "[" | "(" | "?.")) => None,
                _ => Some(None),
            };
        }
        let (name, open) = call_at(self.tokens, at)?;
        let end = first_argument_end(self.tokens, open)?;
        let first = open + 1;
        let source = if end > first {
            program[self.tokens[first].start..self.tokens[end - 1].end].to_string()
        } else {
            String::new()
        };
        let written = if end == first {
            Some(Value::Object(Map::new()))
        } else {
            value(self.tokens, first, &self.bound)
                .and_then(|(value, next)| (next == end).then_some(value))
        };
        Some(Some(Site {
            name,
            input: written.filter(|_| self.runs_once()),
            source,
        }))
    }
}

/// The JSON value written at `at`, and the token after it. `None` for
/// anything computed.
fn value(tokens: &[Token], at: usize, bound: &HashMap<String, Value>) -> Option<(Value, usize)> {
    let tok = &tokens.get(at)?.tok;
    Some(match tok {
        Tok::Str(text) => (Value::String(text.clone()), at + 1),
        Tok::Template(Some(text)) => (Value::String(text.clone()), at + 1),
        Tok::Num(text) => (number(text)?, at + 1),
        Tok::Punct(sign @ ("-" | "+")) => {
            let Tok::Num(text) = &tokens.get(at + 1)?.tok else {
                return None;
            };
            let n = number(text)?.as_f64()?;
            (json_number(if *sign == "-" { -n } else { n })?, at + 2)
        }
        Tok::Ident(word) => match word.as_str() {
            "true" => (Value::Bool(true), at + 1),
            "false" => (Value::Bool(false), at + 1),
            "null" => (Value::Null, at + 1),
            name => (bound.get(name)?.clone(), at + 1),
        },
        Tok::Punct("[") => {
            let mut items = Vec::new();
            let mut at = at + 1;
            loop {
                match &tokens.get(at)?.tok {
                    Tok::Punct("]") => break,
                    // A hole.
                    Tok::Punct(",") => {
                        items.push(Value::Null);
                        at += 1;
                        continue;
                    }
                    _ => {}
                }
                let (item, next) = value(tokens, at, bound)?;
                items.push(item);
                at = next;
                match &tokens.get(at)?.tok {
                    Tok::Punct(",") => at += 1,
                    Tok::Punct("]") => break,
                    _ => return None,
                }
            }
            (Value::Array(items), at + 1)
        }
        Tok::Punct("{") => {
            let mut fields = Map::new();
            let mut at = at + 1;
            loop {
                let key = match &tokens.get(at)?.tok {
                    Tok::Punct("}") => break,
                    Tok::Punct("...") => {
                        let (Value::Object(spread), next) = value(tokens, at + 1, bound)? else {
                            return None;
                        };
                        fields.extend(spread);
                        at = next;
                        None
                    }
                    Tok::Ident(name) | Tok::Str(name) => Some(name.clone()),
                    Tok::Num(text) => Some(text.clone()),
                    _ => return None,
                };
                if let Some(key) = key {
                    match &tokens.get(at + 1)?.tok {
                        Tok::Punct(":") => {
                            let (field, next) = value(tokens, at + 2, bound)?;
                            fields.insert(key, field);
                            at = next;
                        }
                        // `{session_id}`: a name's own value.
                        Tok::Punct("," | "}") if matches!(tokens[at].tok, Tok::Ident(_)) => {
                            fields.insert(key.clone(), bound.get(&key)?.clone());
                            at += 1;
                        }
                        _ => return None,
                    }
                }
                match &tokens.get(at)?.tok {
                    Tok::Punct(",") => at += 1,
                    Tok::Punct("}") => break,
                    _ => return None,
                }
            }
            (Value::Object(fields), at + 1)
        }
        _ => return None,
    })
}

/// A number literal's value, as JavaScript reads it and JSON writes it: a
/// whole number without a fraction.
fn number(text: &str) -> Option<Value> {
    let text = text.replace('_', "");
    let radix = match text.get(..2) {
        Some("0x" | "0X") => 16,
        Some("0o" | "0O") => 8,
        Some("0b" | "0B") => 2,
        _ => 10,
    };
    if radix != 10 {
        return Some(Value::from(u64::from_str_radix(&text[2..], radix).ok()?));
    }
    if text.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = text.parse::<u64>() {
            return Some(Value::from(n));
        }
    }
    json_number(text.parse::<f64>().ok()?)
}

fn json_number(n: f64) -> Option<Value> {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        return Some(Value::from(n as i64));
    }
    Number::from_f64(n).map(Value::Number)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn inputs(program: &str) -> Vec<(String, Option<Value>)> {
        sites(program)
            .unwrap_or_else(|| panic!("not read: {program}"))
            .into_iter()
            .map(|site| (site.name, site.input))
            .collect()
    }

    /// Enterprise's case: values bound to a `const`, a spread, a computed
    /// name, and a JavaScript string's escapes.
    #[test]
    fn a_programs_calls_are_read_in_order_with_their_arguments() {
        let program = r#"const base = {workdir: "/repo", yield_time_ms: 10000};
const patch = "*** Begin Patch\n*** Update File: /repo/a.ts\n*** End Patch";
text(await tools["exec_command"]({...base, cmd: 'git status', "max_output_tokens": 3e3}));
text(await tools.apply_patch(patch));
"#;
        assert_eq!(
            inputs(program),
            [
                (
                    "exec_command".to_string(),
                    Some(
                        json!({"workdir": "/repo", "yield_time_ms": 10000, "cmd": "git status", "max_output_tokens": 3000})
                    )
                ),
                (
                    "apply_patch".to_string(),
                    Some(json!(
                        "*** Begin Patch\n*** Update File: /repo/a.ts\n*** End Patch"
                    ))
                ),
            ]
        );
    }

    /// Codex's own shape for parallel calls: every call in the array starts
    /// once, and the loop after it only prints.
    #[test]
    fn every_call_in_a_promise_array_runs_once() {
        let program = "const results=await Promise.allSettled([tools.exec_command({cmd:\"cat a.md\",\"max_output_tokens\":6500}),tools.exec_command({cmd:'ls',max_output_tokens:4000})]);for(let i=0;i<results.length;i++) text({i,...results[i]});\n";
        assert_eq!(
            inputs(program),
            [
                (
                    "exec_command".to_string(),
                    Some(json!({"cmd": "cat a.md", "max_output_tokens": 6500}))
                ),
                (
                    "exec_command".to_string(),
                    Some(json!({"cmd": "ls", "max_output_tokens": 4000}))
                ),
            ]
        );
    }

    #[test]
    fn a_call_that_may_run_other_than_once_is_opaque() {
        for program in [
            "for (const session_id of [60960,1934]) text(await tools.write_stdin({session_id,chars:\"\"}));",
            "const r = ok ? await tools.exec_command({cmd:\"a\"}) : null;",
            "ok && await tools.exec_command({cmd:\"a\"});",
            "const r = done ?? await tools.exec_command({cmd:\"a\"});",
            "await Promise.all([\"a\",\"b\"].map((cmd) => tools.exec_command({cmd:\"a\"})));",
            "if (ok) { await tools.exec_command({cmd:\"a\"}); }",
            "async function run() { return tools.exec_command({cmd:\"a\"}); }\nawait run();",
            "while (true) { await tools.write_stdin({session_id: 1, chars: \"\"}); }",
            "r?.push(await tools.exec_command({cmd:\"a\"}));",
            "if (ok) try { await tools.exec_command({cmd:\"a\"}); } finally {}",
            // A body without braces, on the line after its condition.
            "if (false)\n  await tools.exec_command({cmd:'touch ghost'});",
            "for (const s of xs)\n  text(await tools.write_stdin({session_id: 1, chars: \"\"}));",
            "while (busy)\n  await tools.write_stdin({session_id: 1, chars: \"\"});",
        ] {
            let found = inputs(program);
            assert_eq!(found.len(), 1, "{program}");
            assert_eq!(found[0].1, None, "{program}");
        }
        // A `try` block runs once; its `catch` only when something threw.
        let found = inputs("try { await tools.exec_command({cmd:\"a\"}); } catch (e) { await tools.exec_command({cmd:\"b\"}); }");
        assert!(found[0].1.is_some());
        assert!(found[1].1.is_none());
        // A statement's condition ends with it, at a `;` or at a line break.
        for program in [
            "if (ok) text(\"x\");\nconst r = await tools.exec_command({cmd:\"a\"});",
            "const a = await tools.exec_command({cmd:\"a\"})\ntext(a.output ?? \"\")\nconst b = await tools.exec_command({cmd:\"b\"})",
            "results.forEach((r) => { text(r) });\nawait tools.exec_command({cmd:\"a\"});",
        ] {
            assert!(inputs(program).iter().all(|(_, input)| input.is_some()), "{program}");
        }
    }

    #[test]
    fn an_argument_the_program_computes_is_kept_as_written() {
        let found =
            sites("const cmd = pick(); await tools.exec_command({cmd, workdir: \"/repo\"});")
                .unwrap();
        assert_eq!(found[0].input, None);
        assert_eq!(found[0].source, "{cmd, workdir: \"/repo\"}");
        // A template with a substitution is computed; one without is text.
        let found = inputs("await tools.exec_command({cmd: `ls ${dir}`}); await tools.exec_command({cmd: `ls\n-la`});");
        assert_eq!(found[0].1, None);
        assert_eq!(found[1].1, Some(json!({"cmd": "ls\n-la"})));
        // A `let` may change before the call.
        assert_eq!(
            inputs("let cmd = \"ls\"; cmd = \"rm -rf x\"; await tools.exec_command({cmd});")[0].1,
            None
        );
    }

    /// A name's value is read only where nothing can make it another: not
    /// continued on the next line, not an object changed after it was bound,
    /// not hidden by a declaration of the same name.
    #[test]
    fn a_value_the_program_may_change_or_hide_is_not_read() {
        for program in [
            "const cmd = 'touch safe'\n  + ' dangerous';\ntext(await tools.exec_command({cmd}));",
            "const args = {cmd:'touch old'}; args.cmd = 'touch new'; text(await tools.exec_command(args));",
            "const args = {cmd:'touch old'}; const b = args; b.cmd = 'touch new'; text(await tools.exec_command(args));",
            "const cmd = 'touch old'; { const cmd = 'touch new'; text(await tools.exec_command({cmd})); }",
            "const cmd = 'touch old'; try { const {cmd} = pick(); text(await tools.exec_command({cmd})); } finally {}",
        ] {
            assert_eq!(inputs(program)[0].1, None, "{program}");
        }
        // An object used only in calls' arguments, and text used anywhere,
        // can't change.
        let found = inputs("const base = {workdir: \"/repo\"};\nconst cmd = \"ls\";\ntext(cmd);\nawait tools.exec_command({...base, cmd});\nawait tools.exec_command({...base, cmd: \"pwd\"});");
        assert_eq!(found[0].1, Some(json!({"workdir": "/repo", "cmd": "ls"})));
        assert_eq!(found[1].1, Some(json!({"workdir": "/repo", "cmd": "pwd"})));
    }

    #[test]
    fn a_call_written_in_a_string_a_comment_or_a_pattern_is_not_one() {
        let program = "// tools.apply_patch(old)\n/* tools.write_stdin({}) */\nconst r = await tools.exec_command({cmd:\"printf 'tools.apply_patch(fake)'\"});\ntext(r.output.split(/tools\\.x\\(/).length / 2);";
        assert_eq!(
            inputs(program),
            [(
                "exec_command".to_string(),
                Some(json!({"cmd": "printf 'tools.apply_patch(fake)'"}))
            )]
        );
    }

    /// Anything the reader can't follow leaves the envelope whole, rather than
    /// unpacking calls it may have miscounted.
    #[test]
    fn a_program_that_reads_oddly_is_not_unpacked() {
        for program in [
            "await tools.exec_command({cmd:\"unterminated);",
            "const t = tools; await t.exec_command({cmd:\"ls\"});",
            "await tools[name]({cmd:\"ls\"});",
            "await tools.exec_command({cmd:\"ls\"}));",
            "text(`${await tools.exec_command({cmd:\"ls\"})}`);",
            "class A { #x = 1 }",
        ] {
            assert_eq!(sites(program), None, "{program}");
        }
    }
}
