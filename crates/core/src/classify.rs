//! What kind of work a turn is asking for.
//!
//! Two fields, `task_type` and `predicted_complexity`, from one call —
//! docs/internal/v0-plan.md §4's "classify all three fields, route on one", one field
//! short. `steering` is still not taken: unlike complexity it would reach
//! *into* §3's algorithm rather than widening the config, because a turn that
//! corrects the agent is an escalation signal and escalation is `arbitrate`'s
//! business, not a rule's.
//!
//! Complexity widens what [`crate::routing::Match`] can express and changes
//! nothing about how a tier is chosen once a rule has named one. §3's algorithm
//! is still defined on `task_type` alone.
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
//! body we are already holding, which is also why this prompt carries no
//! equivalent of that processor's causality rule: both the inline path and the
//! offline worker classify from a single request body, and a request body
//! cannot contain a turn that has not happened. The constraint is structural
//! rather than something the prompt has to ask for.

use serde_json::{json, Value};

use crate::config::{Credential, Transport, Wire};
use crate::registry::Resolved;
use crate::signal::{Labels, Signal, Signals};
use crate::turn::{codex_user_goal, is_synthetic, strip_reminders, unwrap_mid_turn};

/// One turn: what was asked, and what the agent did about it.
///
/// `classify-turns.ts` carries all three fields. The first port carried only
/// the first, which left the classifier reading a column of the developer's own
/// messages with no idea what happened between them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Turn {
    /// The ask, already stripped of reminders and harness machinery.
    pub user_text: String,
    /// The text of the *last* assistant message in this turn. `extractTurns`
    /// assigns rather than appends, so a turn that ends in a tool call
    /// contributes no assistant text at all; that is reproduced here.
    pub assistant_text: String,
    /// Tools used during this turn, deduplicated, first use first.
    pub tool_names: Vec<String>,
    /// A file this turn's ask named with `@`, expanded inline by the harness.
    ///
    /// Not in `classify-turns.ts`, which reads a session store where the
    /// expansion never happened. Here the ask arrives with the file already
    /// pasted into the body, in a place the extractor was throwing away — see
    /// [`Reference`].
    pub reference: Option<Reference>,
    /// What the agent has done in this turn so far, in order -- kept for the
    /// **open** turn only, and empty on every turn before it.
    ///
    /// Not in `classify-turns.ts`, which labels a turn once from its ask. A
    /// re-run on a continuation (docs/internal/classifier-not-enough-data.md) exists
    /// because the ask was a pointer -- "review PR 85" -- and what decides the
    /// labels is the thing the agent went and fetched. Without the results the
    /// re-run would see `gh pr diff 85` and never the diff.
    ///
    /// Read only by [`extract_so_far`], for a re-run. [`extract`], which every
    /// deciding turn is read with, leaves it empty, so an opener's prompt is
    /// what it always was even when tool output follows its last ask. An
    /// earlier turn keeps only [`Turn::tool_names`] and
    /// [`Turn::assistant_text`], as before: its chunk has to be the same bytes
    /// however many turns follow it.
    pub steps: Vec<Step>,
}

/// One thing the agent did inside the open turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// An assistant message's text, bounded by [`MAX_ASSISTANT_TEXT`].
    Said(String),
    /// A tool call: its name, and its input as the wire spelled it, bounded by
    /// [`MAX_CALL_INPUT`]. The input is what says *which* PR was fetched.
    Called { name: String, input: String },
    /// What a tool answered, reminders stripped, cut to its start and end
    /// inside the turn's [`MAX_TOOL_OUTPUT`].
    Result(String),
}

impl Turn {
    /// How many times the harness has answered the agent's tool calls in this
    /// turn: the continuation a request is, counted from the body.
    ///
    /// A run of results is one round however many calls it answers -- Claude
    /// Code returns parallel calls in one message, the Responses wire as
    /// consecutive items -- because it is one request. The opening request is
    /// round 0. Counted from the conversation rather than kept in a counter,
    /// so the gateway and `router labels` number a turn's continuations
    /// alike, and a retried request is the round it was the first time.
    pub fn rounds(&self) -> u32 {
        let mut rounds = 0;
        let mut in_results = false;
        for step in &self.steps {
            let result = matches!(step, Step::Result(_));
            if result && !in_results {
                rounds += 1;
            }
            in_results = result;
        }
        rounds
    }
}

/// How much of the open turn's tool output survives, in characters: about
/// 12k tokens at four characters a token, the middle of the 8-16k range the
/// design gives (docs/internal/classifier-not-enough-data.md §2).
///
/// A starting point to measure against the classifier's latency on re-runs,
/// which are off the request path: a re-run waits on nobody, but a slower one
/// lands on a later continuation. Shared fairly: a result shorter than its
/// share keeps all of it, and the rest is split among the long ones.
pub const MAX_TOOL_OUTPUT: usize = 48_000;

/// How much of one tool call's input survives. Enough for a command line or a
/// path, which is what says what was fetched; a file the agent wrote is not.
const MAX_CALL_INPUT: usize = 500;

/// A file an ask named with `@`, and the harness expanded inline.
///
/// Claude Code puts the expansion in a `role: "system"` message, which
/// [`pieces_anthropic`] skips for good reason, so an ask like
/// `implement @docs/statusline.md` reached the classifier as nothing but a
/// filename. Captured 2026-09-15: that exact ask, 29 characters after reminders
/// were stripped, was labelled `writing:doc` — against a 40,874-character spec
/// for a bash script — and pinned an implementation session to the cheapest
/// tier for ~70 continuations.
///
/// The name is the only thing left to classify on, and for an `@docs/*.md` ask
/// every content-bearing token in it names a document. This carries the thing
/// named alongside the name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    /// The path as the ask wrote it, not the absolute path it expanded to: it
    /// is what the developer typed, it is the same on every machine, and it
    /// keeps a home directory out of a prompt that gets stored.
    pub path: String,
    /// The file's text, bounded by [`MAX_REFERENCE`].
    pub excerpt: String,
}

/// The turn to classify, with every turn that precedes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnContext {
    /// Declared by the client in a header. `classify-turns.ts` reads it off the
    /// session store and falls back to `unknown`; the fallback is the same
    /// here, because no harness we serve puts it in the body reliably.
    pub repo: Option<String>,
    /// Every turn in the conversation, oldest first. The last is the one being
    /// classified.
    pub turns: Vec<Turn>,
}

/// How much of the ask *being classified* survives.
///
/// `classify-turns.ts` uses 1,500 for every turn, which is right for what it
/// reads: messages a human typed into a session store. It is wrong for the turn
/// under examination here. A subagent start is a machine-written brief — one
/// captured off the cluster ran 17,911 characters raw and 6,599 after reminders
/// are stripped, with the actual task stated several paragraphs in — so 1,500
/// would cut it off before it says what the work is, and every subagent would
/// classify on its preamble. Subagents share this prompt shape rather than
/// having their own, so the case is live rather than hypothetical.
const MAX_ASK: usize = 8_000;

/// `MAX_USER_TEXT` in `classify-turns.ts`: turns that are context rather than
/// the subject.
const MAX_USER_TEXT: usize = 1_500;

/// `MAX_ASSISTANT_TEXT` in `classify-turns.ts`.
const MAX_ASSISTANT_TEXT: usize = 800;

/// How much of an `@`-mentioned file survives.
///
/// The same budget as a context turn's user text, and for the same reason: a
/// reference is context, not the ask. It only has to settle *what kind of thing
/// this is* — a title and an opening paragraph do that — and the expansions are
/// large enough that a generous bound would crowd out the conversation the
/// reference exists to explain. The captured case ran 40,874 characters.
const MAX_REFERENCE: usize = 1_500;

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
        // Any block carrying text: Anthropic's `text`, and the Responses API's
        // `input_text`. Selecting on the block's *type* rather than on whether
        // it has text would have skipped every Responses ask.
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };

    blocks
        .into_iter()
        .map(|text| strip_reminders(&text))
        .filter(|text| !text.is_empty() && !is_synthetic(text))
        // A Codex `/goal`, as the rebuilt session has it.
        .map(|text| codex_user_goal(&text).map_or(text.clone(), str::to_string))
        // What was typed mid-turn, without Claude Code's sentences around it.
        .map(|text| unwrap_mid_turn(&text).to_string())
        .collect()
}

/// The `@`-mentioned paths in one ask, in the order written.
///
/// Split on whitespace rather than matched with a pattern over path characters:
/// a mention is a token someone typed, so the token boundary is the real one,
/// and trailing prose punctuation comes off the end rather than into the path.
/// An email address is not a mention because its token does not *start* with
/// `@` — `alice@example.com` is one token, and `strip_prefix` declines it.
fn mentions_in(ask: &str) -> Vec<&str> {
    ask.split_whitespace()
        .filter_map(|token| token.strip_prefix('@'))
        .map(|path| path.trim_end_matches([',', ';', ':', '!', '?', ')', ']', '}', '"', '\'']))
        .filter(|path| !path.is_empty())
        .collect()
}

/// Whether `candidate` names the file `mention` refers to.
///
/// The harness expands `@docs/statusline.md` to an absolute path, so this is a
/// suffix test — but a suffix test alone would let `@ne.md` name
/// `.../statusline.md`, so the match has to land on a path boundary.
fn names_same_file(candidate: &str, mention: &str) -> bool {
    match candidate.strip_suffix(mention) {
        Some(head) => head.is_empty() || head.ends_with('/'),
        None => false,
    }
}

/// The `@`-mention expansion in a `role: "system"` message, if it holds one.
///
/// **Detection never reads the harness's wording.** The message qualifies
/// because it contains a path *the ask already named*, which is what keeps this
/// from being another [`repo_of`]-style dependency on a Claude Code prose string
/// that can change in any release. It is also what keeps the tool listing out:
/// nothing references it, so nothing pulls it in.
///
/// Only the cosmetic trim below looks at wording, and it falls back to keeping
/// the text whole — so a reworded harness costs a few characters of prompt
/// rather than the reference itself.
fn reference_in(message: &Value, mentioned: &[String]) -> Option<Reference> {
    let text = text_of(message);
    if text.is_empty() {
        return None;
    }

    // Path characters, so `{"file_path":"/repo/docs/spec.md"}` yields the path
    // as one token whatever quoting or punctuation surrounds it.
    let mention = mentioned.iter().find(|mention| {
        text.split(|c: char| !(c.is_alphanumeric() || "._/-~".contains(c)))
            .any(|token| names_same_file(token, mention))
    })?;

    const RESULT_MARKER: &str = "Result of calling the";
    let excerpt = match text
        .find(RESULT_MARKER)
        .and_then(|start| text[start..].find('\n').map(|end| start + end + 1))
    {
        Some(after) => &text[after..],
        None => text.as_str(),
    };

    Some(Reference {
        path: mention.clone(),
        excerpt: excerpt.trim().to_string(),
    })
}

/// One piece of a conversation, in the order it happened, with the wire's
/// spelling already gone.
///
/// The wires disagree about almost everything — Anthropic nests tool calls in
/// an assistant message, the Responses API lifts them out as sibling items,
/// opencode omits `type` altogether — but they agree on this much. Folding each
/// wire down to a `Piece` stream keeps `extractTurns`'s semantics in one place
/// and leaves each wire reader thin enough to check against a captured body.
enum Piece {
    /// A real ask, already stripped of reminders and machinery.
    Ask(String),
    /// One assistant message's text. Emitted even when empty, because
    /// `extractTurns` assigns rather than appends and an assistant message that
    /// is only a tool call therefore clears the turn's text.
    Assistant(String),
    /// One tool call: its name, and its input as the wire spelled it.
    Tool { name: String, input: String },
    /// What one tool call answered.
    Result(String),
    /// An `@`-mentioned file, expanded by the harness. Belongs to the turn
    /// whose ask named it, which is the turn open when it arrives.
    Reference(Reference),
}

/// Pull the turn and its context out of a captured request body.
///
/// Takes the wire and a header lookup for the same reason [`crate::turn::read`]
/// does, and deliberately with the same shape: the first port took a bare
/// `&Value`, assumed `messages`, and so returned `None` for every request on
/// the OpenAI wire. Turn detection meanwhile read both wires correctly and
/// enqueued those turns, so 148 of them — every `/v1/responses` turn the
/// cluster served — recorded `not_extractable`, a status that reads like a
/// turn with no content rather than a format we had never taught it.
///
/// Returns `None` when there is genuinely nothing to read: no conversation, or
/// a last user message that is entirely reminders and harness machinery. The
/// second case is not hypothetical — a captured turn filtered to nothing and
/// was still handed a confident `coding:plan`, because there was no way for the
/// classifier to say "there was no question here".
pub fn extract<'a>(
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    body: &Value,
) -> Option<TurnContext> {
    extract_with(wire, header, body, false)
}

/// The turn so far: [`extract`], with what the agent has done since the last
/// ask ([`Turn::steps`]). For a re-run on a continuation, and for counting
/// where in its turn a continuation is ([`Turn::rounds`]).
///
/// Never for a deciding turn. Its last ask is usually the request's last
/// message, with nothing after it, but not always: when the newest user
/// message is harness machinery the extractor finds no ask in, the open turn
/// is an earlier ask with its whole tool loop after it. Read so far, that loop
/// would sit in front of a developer's first token, up to the whole output
/// budget.
pub fn extract_so_far<'a>(
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    body: &Value,
) -> Option<TurnContext> {
    extract_with(wire, header, body, true)
}

fn extract_with<'a>(
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    body: &Value,
    so_far: bool,
) -> Option<TurnContext> {
    let pieces = match wire {
        Wire::AnthropicMessages => pieces_anthropic(body),
        Wire::OpenaiResponses => pieces_responses(body),
        Wire::OpenaiChatCompletions => pieces_chat(body),
        Wire::GeminiGenerateContent => pieces_gemini(body),
    };

    let mut turns = fold(pieces);

    // No ask anywhere means no turn to classify, whatever else the body held.
    let last = turns.len().checked_sub(1)?;
    for (index, turn) in turns.iter_mut().enumerate() {
        let max = if index == last {
            MAX_ASK
        } else {
            MAX_USER_TEXT
        };
        turn.user_text = truncate(&turn.user_text, max);
        turn.assistant_text = truncate(&turn.assistant_text, MAX_ASSISTANT_TEXT);
        // Bounded on every turn, not only the classified one: a reference on an
        // earlier turn is rendered into that turn's chunk and has to be the
        // same bytes however many turns follow it.
        if let Some(reference) = turn.reference.as_mut() {
            reference.excerpt = truncate(&reference.excerpt, MAX_REFERENCE);
        }
        // The open turn's alone, and only read so far; see `Turn::steps`.
        if so_far && index == last {
            bound_steps(&mut turn.steps);
        } else {
            turn.steps = Vec::new();
        }
    }

    Some(TurnContext {
        repo: repo_of(&header),
        turns,
    })
}

/// Gather pieces into turns, following `extractTurns`.
///
/// An ask opens a turn; assistant text and tool calls attach to whichever turn
/// is open. Anything before the first ask is dropped, which is what makes the
/// harness's opening banter — and a greeting answered before the developer had
/// typed anything — stay out of the prompt.
fn fold(pieces: Vec<Piece>) -> Vec<Turn> {
    let mut turns: Vec<Turn> = Vec::new();
    for piece in pieces {
        match piece {
            Piece::Ask(text) => turns.push(Turn {
                user_text: text,
                ..Turn::default()
            }),
            Piece::Assistant(text) => {
                if let Some(turn) = turns.last_mut() {
                    if !text.is_empty() {
                        turn.steps.push(Step::Said(text.clone()));
                    }
                    turn.assistant_text = text;
                }
            }
            Piece::Tool { name, input } => {
                if let Some(turn) = turns.last_mut() {
                    if !turn.tool_names.contains(&name) {
                        turn.tool_names.push(name.clone());
                    }
                    turn.steps.push(Step::Called { name, input });
                }
            }
            Piece::Result(text) => {
                if let Some(turn) = turns.last_mut() {
                    turn.steps.push(Step::Result(text));
                }
            }
            Piece::Reference(reference) => {
                if let Some(turn) = turns.last_mut() {
                    // First wins. An ask naming several files would otherwise
                    // grow the prompt without bound, and the one it led with is
                    // the one it is most likely about.
                    turn.reference.get_or_insert(reference);
                }
            }
        }
    }
    turns
}

/// The repo, as the client declared it.
///
/// Two sources, both headers and neither parsed out of a body. Codex states it
/// outright; anything else can be told to send `x-tuneloop-repo`, which Claude
/// Code can do today through `ANTHROPIC_CUSTOM_HEADERS` — it already sets that
/// for the gateway key.
///
/// Claude Code's own environment block is deliberately *not* read. It carries
/// the working directory, but it is a harness string rather than a field: it
/// appears in only 59 of 250 captured bodies, in three different places (the
/// system prompt, a mid-conversation system message, and occasionally a user
/// message), and its wording can change in any release without warning.
fn repo_of<'a>(header: &impl Fn(&str) -> Option<&'a str>) -> Option<String> {
    if let Some(declared) = header(REPO_HEADER).map(str::trim).filter(|s| !s.is_empty()) {
        return Some(declared.to_string());
    }
    // Codex's `workspaces` is keyed by absolute path, with the git commit and
    // dirty flag alongside. One entry in every captured turn; if a future one
    // carries several, the first is as good a choice as any and better than
    // none.
    let metadata = header(crate::turn::CODEX_TURN_METADATA_HEADER)?;
    let parsed: Value = serde_json::from_str(metadata).ok()?;
    let path = parsed.get("workspaces")?.as_object()?.keys().next()?;
    Some(path.rsplit('/').next().unwrap_or(path).to_string())
}

/// What a client sends to name its repo when the harness has no field for it.
const REPO_HEADER: &str = "x-tuneloop-repo";

/// Claude Code's `anthropic_messages` body.
fn pieces_anthropic(body: &Value) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return pieces;
    };
    // Paths the open turn's ask named with `@`, so the expansion that follows
    // can be recognised as that ask's own context. Cleared when the assistant
    // replies: an expansion after that belongs to a later turn.
    let mut mentioned: Vec<String> = Vec::new();
    for message in messages {
        match message.get("role").and_then(Value::as_str) {
            Some("user") => {
                // A tool result is the harness answering the model, not a
                // person asking for something. What it answered is the open
                // turn's, for a re-run to read. Text beside the results that
                // `asks_in` keeps is what the developer typed while the agent
                // worked, and opens a turn as `turn::trailing_ask` reads it.
                if has_tool_result(message) {
                    pieces.extend(
                        blocks_of(message)
                            .filter(|b| {
                                b.get("type").and_then(Value::as_str) == Some("tool_result")
                            })
                            .map(|b| Piece::Result(result_text(b.get("content")))),
                    );
                }
                for ask in asks_in(message) {
                    mentioned.extend(mentions_in(&ask).into_iter().map(str::to_string));
                    pieces.push(Piece::Ask(ask));
                }
            }
            Some("assistant") => {
                mentioned.clear();
                pieces.push(Piece::Assistant(text_of(message)));
                pieces.extend(
                    blocks_of(message)
                        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
                        .filter_map(|b| {
                            Some(Piece::Tool {
                                name: b.get("name")?.as_str()?.to_string(),
                                input: input_text(b.get("input")),
                            })
                        })
                        .collect::<Vec<_>>(),
                );
            }
            // `system`, and anything new. The mid-conversation-system beta puts
            // one at the tail of 39.7% of captured requests, and reading it as
            // the ask classifies the harness's tool listing — so this is still
            // never an ask. It becomes *context* only when the open ask named a
            // file in it, which is the one case where it is not the harness
            // talking to itself. See [`reference_in`].
            _ => {
                if let Some(reference) = reference_in(message, &mentioned) {
                    pieces.push(Piece::Reference(reference));
                }
            }
        }
    }
    // Plan mode's handoff, which the `user` arm above has just read as a tool
    // result -- correctly, since that is what it is on the wire, and the plan
    // is in the result rather than in a text block. It is
    // appended rather than matched in the loop because only the *trailing*
    // approval is an ask: every turn after the handoff still carries this
    // message in its history, and reading it wherever it appears would
    // classify the rest of the session on the plan instead of on what was
    // typed. [`crate::turn::trailing_approved_plan`] answers that same
    // question for routing, so the boundary cannot be one thing here and
    // another there.
    if let Some(plan) = crate::turn::trailing_approved_plan(body) {
        pieces.push(Piece::Ask(strip_reminders(&plan)));
    }
    pieces
}

/// The `openai_responses` body: a flat `input` array rather than nested
/// messages.
///
/// Shapes confirmed against 258 captured bodies across Codex and opencode:
/// opencode omits `type` entirely and sends bare `{role, content}` items whose
/// content may be a plain string, while Codex types everything and puts its
/// prompt in `developer` items. Both spellings of "this is the prompt, not a
/// turn" — `system` and `developer` — have to be skipped, and only opencode
/// sends the first.
fn pieces_responses(body: &Value) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let Some(items) = body.get("input").and_then(Value::as_array) else {
        return pieces;
    };
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            // An item with no `type` is a bare message; opencode sends nothing
            // else.
            None | Some("message") => match item.get("role").and_then(Value::as_str) {
                Some("user") => pieces.extend(asks_in(item).into_iter().map(Piece::Ask)),
                Some("assistant") => pieces.push(Piece::Assistant(text_of(item))),
                // `system` and `developer` are both the prompt.
                _ => {}
            },
            // A teammate or subagent brief, addressed to this agent. It is the
            // task it was given, which rule 3 asks the model to classify on.
            Some("agent_message") => {
                pieces.extend(asks_in(item).into_iter().map(Piece::Ask));
            }
            // `custom_tool_call` is Codex's grammar-constrained `exec`;
            // `function_call` is an ordinary one, its input a JSON string.
            Some(kind @ ("function_call" | "custom_tool_call")) => {
                if let Some(name) = item.get("name").and_then(Value::as_str) {
                    let input = if kind == "function_call" {
                        item.get("arguments")
                    } else {
                        item.get("input")
                    };
                    pieces.push(Piece::Tool {
                        name: name.to_string(),
                        input: input_text(input),
                    });
                }
            }
            // The `*_output` twins carry no name and are the harness
            // answering, so they are not turns -- but what they answered is
            // the open turn's.
            Some("function_call_output" | "custom_tool_call_output") => {
                pieces.push(Piece::Result(result_text(item.get("output"))));
            }
            // `reasoning` is ciphertext, `additional_tools` is a menu, and
            // neither is a turn.
            _ => {}
        }
    }
    pieces
}

/// The `openai_chat_completions` body.
///
/// No client we serve sends one today — Codex dropped the shape in v0.153.4 —
/// so this is untested against real traffic and deliberately minimal. It exists
/// because the alternative is a third wire that silently returns `None`, which
/// is the bug this whole function was rewritten to remove.
fn pieces_chat(body: &Value) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return pieces;
    };
    for message in messages {
        match message.get("role").and_then(Value::as_str) {
            Some("user") => pieces.extend(asks_in(message).into_iter().map(Piece::Ask)),
            Some("assistant") => {
                pieces.push(Piece::Assistant(text_of(message)));
                pieces.extend(
                    message
                        .get("tool_calls")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|call| {
                            let function = call.get("function")?;
                            Some(Piece::Tool {
                                name: function.get("name")?.as_str()?.to_string(),
                                input: input_text(function.get("arguments")),
                            })
                        })
                        .collect::<Vec<_>>(),
                );
            }
            Some("tool") => pieces.push(Piece::Result(result_text(message.get("content")))),
            _ => {}
        }
    }
    pieces
}

/// The `gemini_generate_content` body (`contents` with `user` and `model` roles).
fn pieces_gemini(body: &Value) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let Some(contents) = body.get("contents").and_then(Value::as_array) else {
        return pieces;
    };
    let conv_id = crate::gemini::antigravity_conversation_id(body);
    let is_subagent =
        crate::gemini::antigravity_subagent_parent_id(body, conv_id.as_deref()).is_some();
    for (turn_idx, turn) in contents.iter().enumerate() {
        let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
        let Some(parts) = turn.get("parts").and_then(Value::as_array) else {
            continue;
        };
        if role == "model" {
            let mut said = String::new();
            for part in parts {
                if part.get("thought").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    if !said.is_empty() && !text.is_empty() {
                        said.push('\n');
                    }
                    said.push_str(text);
                }
                if let Some(call) = part
                    .get("functionCall")
                    .or_else(|| part.get("function_call"))
                {
                    if let Some(name) = call.get("name").and_then(Value::as_str) {
                        pieces.push(Piece::Tool {
                            name: name.to_string(),
                            input: input_text(call.get("args")),
                        });
                    }
                }
            }
            if !said.is_empty() {
                pieces.push(Piece::Assistant(said));
            }
        } else {
            let mut ask_texts = Vec::new();
            for part in parts {
                if let Some(resp) = part
                    .get("functionResponse")
                    .or_else(|| part.get("function_response"))
                {
                    pieces.push(Piece::Result(result_text(resp.get("response"))));
                } else if let Some(text) = part.get("text").and_then(Value::as_str) {
                    if let Some(unwrapped) = crate::gemini::unwrap_user_request(text) {
                        if !unwrapped.trim().is_empty() {
                            ask_texts.push(unwrapped);
                        }
                    } else if turn_idx == 0 && is_subagent {
                        if let Some(briefing) = crate::gemini::unwrap_subagent_briefing(text) {
                            if !briefing.trim().is_empty() {
                                ask_texts.push(briefing);
                            }
                        }
                    } else if !text.contains("<SYSTEM_MESSAGE>")
                        && !text.trim_start().starts_with("<CONTEXT_SUMMARY>")
                    {
                        let cleaned = strip_reminders(text);
                        if !cleaned.trim().is_empty() {
                            ask_texts.push(cleaned);
                        }
                    }
                }
            }
            if !ask_texts.is_empty() {
                pieces.push(Piece::Ask(ask_texts.join("\n")));
            }
        }
    }
    pieces
}

/// Every content block of a message, whatever the wire calls them.
fn blocks_of(message: &Value) -> impl Iterator<Item = &Value> {
    message
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

/// A message's text, joined as `textOf` joins it.
///
/// Reads any block carrying a `text` string, which covers Anthropic's `text`,
/// the Responses API's `input_text` and `output_text`, and a bare string
/// `content`. Blocks with no text — `thinking`, `tool_use`, `reasoning`,
/// `encrypted_content` — contribute nothing, which is what keeps a thinking
/// block out of the prompt.
fn text_of(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(_)) => blocks_of(message)
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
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

/// A tool call's input as one line of text: a string as it is (a Responses
/// call's JSON `arguments`, a custom tool's raw input), anything else as
/// compact JSON (an Anthropic `tool_use`'s object).
fn input_text(input: Option<&Value>) -> String {
    match input {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// What a tool answered: a bare string, or the text of each block of a list
/// (Anthropic's `text`, the Responses wire's `input_text` / `output_text`).
/// An image contributes nothing. Reminders are stripped, as from an ask.
fn result_text(content: Option<&Value>) -> String {
    let text = match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    strip_reminders(&text)
}

/// Bound the open turn's steps: text and inputs each to their own limit, and
/// the results together to [`MAX_TOOL_OUTPUT`], each cut to its ends.
fn bound_steps(steps: &mut [Step]) {
    for step in steps.iter_mut() {
        match step {
            Step::Said(text) => *text = truncate(text, MAX_ASSISTANT_TEXT),
            Step::Called { input, .. } => *input = truncate(input, MAX_CALL_INPUT),
            Step::Result(_) => {}
        }
    }
    let lengths: Vec<usize> = steps
        .iter()
        .filter_map(|step| match step {
            Step::Result(text) => Some(text.chars().count()),
            _ => None,
        })
        .collect();
    let Some(cap) = fair_share(&lengths, MAX_TOOL_OUTPUT) else {
        return;
    };
    for step in steps.iter_mut() {
        if let Step::Result(text) = step {
            if text.chars().count() > cap {
                *text = ends(text, cap);
            }
        }
    }
}

/// The most any one of `lengths` may keep so that together they fit `budget`,
/// or `None` when they already do. Water-filling: whatever a short one does
/// not use is shared among the longer ones.
fn fair_share(lengths: &[usize], budget: usize) -> Option<usize> {
    if lengths.iter().sum::<usize>() <= budget {
        return None;
    }
    let mut sorted = lengths.to_vec();
    sorted.sort_unstable();
    let mut remaining = budget;
    for (index, length) in sorted.iter().enumerate() {
        let share = remaining / (sorted.len() - index);
        if *length > share {
            return Some(share);
        }
        remaining -= length;
    }
    None
}

/// `text`'s first and last characters, `keep` of them in all, with what was
/// cut between them said in place. The start of a diff names its files and
/// the end of a test run says how it went; the middle is where size goes.
fn ends(text: &str, keep: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let head = keep / 2;
    let tail = keep - head;
    format!(
        "{}\n[... {} characters cut ...]\n{}",
        chars[..head].iter().collect::<String>(),
        chars.len() - keep,
        chars[chars.len() - tail..].iter().collect::<String>(),
    )
}

/// Cut on a character boundary, never mid-`char`.
fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// The system prompt's default: what holds for **any** signal. Each signal's
/// own instructions -- what its values mean, its phases, its tie-breaks -- are
/// on the signal and its values, and `{{signals}}` renders them in.
///
/// It descends from `classify-turns.ts::buildSystem` at processor version 11,
/// which made the prompt a policy -- a core rule, an ordered decision
/// procedure, task boundaries -- aimed at the two errors the shadow corpus
/// shows: `coding:explore` absorbing anything interrogative (our largest coding
/// bucket, 76% of it the harness's own activity caption, docs/internal/v0-plan.md §1a),
/// and agent-to-agent reports and continuation summaries read as work. Both
/// fixes survive, split by whom they are about. "A question asked inside a task
/// belongs to that task" and "machinery while a task is in flight belongs to
/// that task" are here; `task_type`'s deliverables, its phases (explore now
/// among them), its satellites and its definition of `other` are on `task_type`
/// in [`crate::signal::Signals::seed`], and complexity's "pick the LOWER one"
/// is on `complexity`. Before the split, step 2 defined every `task_type` value
/// here while the seed's values had empty descriptions, so a decision model's
/// `choices` carried bare names and an organization that renamed a value still
/// got a prompt about `coding:explore`.
///
/// One rendering for an LLM, the whole prompt as its system message; another
/// for a decision model, which has no system slot: each question's
/// `instructions` is this preamble with only that signal's block (see
/// [`Question::decision_instructions`]).
pub const DEFAULT_SYSTEM_TEMPLATE: &str = r#"You classify user turns in coding agent sessions.

THE CORE RULE — classify the TASK, not the message. A task is one thing the
user is trying to get done, often spanning many turns. Classify each turn by
the task it advances.

DECISION PROCEDURE — apply to every turn, in order:
1. Is a task already in flight? A task is in flight when earlier turns asked
   for something (a change, a decision, an answer, a fix) and the user has
   not moved on to a different goal since. If this turn continues that work
   — follow-up questions ("wdym?", "didn't understand, explain"),
   refinements ("also handle the empty case"), corrections ("no — use the
   other field"), pasted terminal/tool output, progress steps ("now do step
   3") — it keeps every label of the in-flight task. Decide this BEFORE
   reading the turn's surface form: a question asked inside a task belongs
   to that task.
2. Only when the turn starts something new, classify it by what the user
   wants from it, as each signal below defines.

Task boundaries: a new task starts when the user's goal changes — a new
topic, feature, or ticket ("now, unrelated —", "next let's…") — or when the
work moves to a different phase on the same subject, as a signal below
defines its phases.

Reading the transcript:
- A skill/slash-command invocation (/…) is a real request — classify by what
  the expanded skill asks for.
- Harness machinery while a task is in flight belongs to that task (step 1).

{{signals}}

Rules:
1. "yes", "ok", "continue", "looks good" are continuations, not new work: classify them as the work they continue.
2. For a subagent entry, classify based on the task it was given."#;

/// The user message's default: the conversation, then the instruction.
///
/// The instruction sits after the conversation so nothing is ever appended
/// after the chunks — `buildTurnChunks`'s contract, and the reason the chunks
/// stay a valid cache prefix.
pub const DEFAULT_USER_TEMPLATE: &str = "{{conversation}}\n\nClassify the LAST turn only.";

/// What [`crate::signal::NOT_ENOUGH_DATA`] means, as the classifier is told it:
/// a decision model's choice description, and the tail of
/// [`NOT_ENOUGH_DATA_LINE`].
///
/// The last sentence is the half that matters. Without it the value is an easy
/// way out of anything merely ambiguous, and an ambiguous ask has to be
/// labelled from its words as it always was: only a pointer whose contents
/// decide the answer is short of data.
pub const NOT_ENOUGH_DATA_MEANING: &str = "the ask points at something (a PR, a ticket, an \
     issue, a file) whose contents decide this, and they aren't in the conversation yet. Don't \
     use it when the words are enough.";

/// The one line `{{signals}}` ends with, after every signal's own block.
///
/// Rendered inside `{{signals}}` rather than written into the default template,
/// so an organization with a prompt of its own is told about it too: the schema
/// offers the value on every `llm` signal whatever the template says.
pub const NOT_ENOUGH_DATA_LINE: &str = "- not-enough-data (any signal above): the ask points at \
     something (a PR, a ticket, an issue, a file) whose contents decide this, and they aren't in \
     the conversation yet. Don't use it when the words are enough.";

const SIGNALS: &str = "{{signals}}";
const CONVERSATION: &str = "{{conversation}}";

/// A classifier prompt template that would produce a call that is not the one
/// meant. Every one is refused at load rather than accepted and ignored.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TemplateError {
    #[error(
        "classifier.user_template has {0} `{{{{conversation}}}}` placeholders; it needs exactly \
         one. Zero is a classifier that sees no conversation; two sends it twice and gives the \
         cache breakpoint two candidates"
    )]
    Conversation(usize),
    #[error(
        "classifier.system_prompt has no `{{{{signals}}}}` placeholder, so the classifier would \
         be asked for {0} without being told what they mean"
    )]
    NoSignals(String),
    #[error(
        "classifier.{template} contains `{placeholder}`, which is not a placeholder there. It \
         would reach the model as written -- known: {known}"
    )]
    UnknownPlaceholder {
        template: &'static str,
        placeholder: String,
        known: &'static str,
    },
}

impl TemplateError {
    /// The config field the error is about.
    pub fn field(&self) -> &'static str {
        match self {
            TemplateError::Conversation(_) => "classifier.user_template",
            TemplateError::NoSignals(_) => "classifier.system_prompt",
            TemplateError::UnknownPlaceholder { template, .. } => match *template {
                "user_template" => "classifier.user_template",
                _ => "classifier.system_prompt",
            },
        }
    }
}

/// Every `{{...}}` in `text`, as written.
fn placeholders(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start..].find("}}") else {
            break;
        };
        found.push(&rest[start..start + len + 2]);
        rest = &rest[start + len + 2..];
    }
    found
}

/// What the classifier is asked, for one organization: its `llm` signals and
/// its two prompt templates, checked and rendered once.
///
/// **The tool schema is generated, the prompt is authored** (signals.md §3).
/// The schema comes from the signal rows -- one property per signal, its
/// values as the `enum` -- because a value list written in prose beside a
/// schema built from definitions drifts, silently. The prompt is prose, so it
/// is a template, and `{{signals}}` renders each signal's own description and
/// values into it, so adding a signal tells the model about it as an
/// invariant rather than as something the operator remembered to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Question {
    signals: Vec<Signal>,
    /// The system template as written, kept so each decision question can be
    /// rendered with its own signal alone.
    template: String,
    system: String,
    /// The user template either side of `{{conversation}}`.
    before: String,
    after: String,
    fingerprint: String,
}

impl Question {
    /// Check the templates against the signals and render the system prompt.
    ///
    /// `None` for either template is the default. Only `llm` signals are read;
    /// a header signal never reaches the prompt (signals.md §5).
    pub fn new(
        signals: &Signals,
        system_template: Option<&str>,
        user_template: Option<&str>,
    ) -> Result<Self, TemplateError> {
        let system_template = system_template.unwrap_or(DEFAULT_SYSTEM_TEMPLATE);
        let user_template = user_template.unwrap_or(DEFAULT_USER_TEMPLATE);
        let llm: Vec<Signal> = signals.llm().cloned().collect();

        for placeholder in placeholders(system_template) {
            if placeholder != SIGNALS {
                return Err(TemplateError::UnknownPlaceholder {
                    template: "system_prompt",
                    placeholder: placeholder.to_string(),
                    known: SIGNALS,
                });
            }
        }
        for placeholder in placeholders(user_template) {
            if placeholder != CONVERSATION {
                return Err(TemplateError::UnknownPlaceholder {
                    template: "user_template",
                    placeholder: placeholder.to_string(),
                    known: CONVERSATION,
                });
            }
        }
        if !llm.is_empty() && !system_template.contains(SIGNALS) {
            return Err(TemplateError::NoSignals(
                llm.iter()
                    .map(|s| s.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", "),
            ));
        }
        let (before, after) = match user_template.matches(CONVERSATION).count() {
            1 => user_template.split_once(CONVERSATION).expect("counted one"),
            n => return Err(TemplateError::Conversation(n)),
        };

        let system = system_template.replace(SIGNALS, &render_signals(&llm));
        let mut question = Question {
            signals: llm,
            template: system_template.to_string(),
            system,
            before: before.to_string(),
            after: after.to_string(),
            fingerprint: String::new(),
        };
        question.fingerprint = question.fingerprint_of(user_template);
        Ok(question)
    }

    /// The seed signals and the default templates: what a gateway with a
    /// `classifier:` and nothing else asks.
    pub fn seed() -> Self {
        Question::new(&Signals::seed(), None, None).expect("the defaults check out")
    }

    /// Which question a label answers: the rendered system prompt, the user
    /// template and the generated schema, hashed.
    ///
    /// Written on every row that carries a label (signals.md §4). The worker
    /// never revisits a labelled row, so labels produced by different
    /// questions sit in one column forever, and a `group by task_type` across
    /// an edited prompt silently mixes them. This is what tells them apart.
    fn fingerprint_of(&self, user_template: &str) -> String {
        use sha2::{Digest, Sha256};
        let canonical = json!({
            "system": self.system,
            "user": user_template,
            "schema": self.input_schema(),
        });
        let digest = Sha256::digest(canonical.to_string().as_bytes());
        hex::encode(&digest[..8])
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn system_prompt(&self) -> &str {
        &self.system
    }

    /// The names of the signals this question asks for, in order.
    pub fn signal_names(&self) -> impl Iterator<Item = &str> {
        self.signals.iter().map(|s| s.name.as_str())
    }

    /// Whether there is anything to ask at all. An organization whose signals
    /// are all headers has nothing for a classifier to answer.
    pub fn asks_anything(&self) -> bool {
        !self.signals.is_empty()
    }

    /// The user message, following `buildTurnPrompt`'s layout exactly.
    ///
    /// Each turn contributes what the developer asked; each turn *after the
    /// first* is preceded by what the agent did about the previous one — the
    /// tools it reached for and what it said back — and carries a running count
    /// of tools used so far. That trailing context is what makes rule 2 work at
    /// all: "yes, do that" is unclassifiable on its own, and the thing it
    /// continues is the assistant's proposal, not the developer's previous
    /// sentence.
    ///
    /// The last turn's own assistant text is never emitted as context, because
    /// it belongs to the answer being classified. On the request that opens a
    /// turn there is none to emit, so the causal rule is structural rather
    /// than something the model is trusted to honour. On a continuation the
    /// open turn renders what the agent has done so far ([`Turn::steps`]):
    /// that is what a re-run is for, and it is still nothing that happened
    /// after the request being classified.
    pub fn user_prompt(&self, context: &TurnContext) -> String {
        format!(
            "{}{}{}",
            self.before,
            turn_chunks(context).concat(),
            self.after
        )
    }

    /// Enough for one forced tool call and nothing else, derived from the
    /// schema rather than fixed.
    ///
    /// It was a constant 128, which two fields fit in and eight do not — and
    /// the symptom of not fitting is a truncated tool call, which arrives as a
    /// `parse` failure and falls through to the incumbent, silently and only
    /// under load. So: a fixed allowance for the call's framing, plus per
    /// field room for its name and its longest value at a generous two
    /// characters a token. Never below the 128 it replaces.
    pub fn max_tokens(&self) -> u64 {
        let fields: u64 = self
            .signals
            .iter()
            .map(|s| {
                let longest = s.answers().map(str::len).max().unwrap_or(0);
                16 + (s.name.len() + longest).div_ceil(2) as u64
            })
            .sum();
        (64 + fields).max(128)
    }

    fn input_schema(&self) -> Value {
        let properties: serde_json::Map<String, Value> = self
            .signals
            .iter()
            .map(|s| {
                (
                    s.name.clone(),
                    json!({ "type": "string", "enum": s.answers().collect::<Vec<_>>() }),
                )
            })
            .collect();
        json!({
            "type": "object",
            "properties": properties,
            // Every field required. An optional one would make "the model
            // declined to say" and "we forgot to ask" the same state, and the
            // whole reason this is read as one set of labels is that a
            // half-answered call is not a thing the row should be able to
            // represent.
            "required": self.signal_names().collect::<Vec<_>>(),
            // Without this the enum above is advice. The processor added it
            // after seeing models return `writing:review` and `coding:edit` in
            // production. We refuse an off-enum label rather than coercing it
            // (see `ClassifyError::OffEnum`), so this turns a recorded failure
            // into one that never happens.
            "additionalProperties": false,
        })
    }

    /// The body for a Bedrock `InvokeModel` call.
    ///
    /// `model` and `stream` are absent because Bedrock takes both from the URL,
    /// and `anthropic_version` is required — the same three rules the request
    /// path's transform follows.
    ///
    /// `tool_choice` forces the tool, which is what makes the answer
    /// structured: the enum is enforced by the provider rather than validated
    /// afterwards, so an off-enum label is not a state this has to represent.
    pub fn invoke_body(&self, context: &TurnContext) -> Value {
        let mut content: Vec<Value> = Vec::new();
        // Before the conversation, so it is part of every call's prefix.
        if !self.before.is_empty() {
            content.push(json!({ "type": "text", "text": self.before }));
        }
        // One block per turn, so a cached prefix always ends on a block
        // boundary. Sent as one block instead, the previous call's breakpoint
        // would fall in the middle of this call's first block and there would
        // be nothing to match against.
        content.extend(
            turn_chunks(context)
                .into_iter()
                .map(|chunk| json!({ "type": "text", "text": chunk })),
        );
        // The breakpoint goes on the last *turn* chunk rather than on the
        // instruction after it: the instruction is constant, and a prefix
        // ending after it would include this turn's own ask, which the next
        // call does not repeat in that position. **Not the template's to
        // move**: text before `{{conversation}}` is cached as a consequence and
        // text after it is not, so a hand-written template cannot destroy the
        // prefix reuse that makes a per-turn classification cheap.
        if let Some(last) = content.last_mut() {
            last["cache_control"] = json!({ "type": "ephemeral" });
        }
        if !self.after.is_empty() {
            content.push(json!({ "type": "text", "text": self.after }));
        }

        json!({
            "anthropic_version": crate::bedrock::ANTHROPIC_VERSION,
            "max_tokens": self.max_tokens(),
            "system": self.system,
            "messages": [{ "role": "user", "content": content }],
            "tools": [{
                "name": TOOL_NAME,
                "description": "Record the classification of the last turn.",
                "input_schema": self.input_schema(),
            }],
            "tool_choice": { "type": "tool", "name": TOOL_NAME },
        })
    }

    /// Read every label out of an Anthropic Messages response.
    ///
    /// All or nothing, deliberately. A response missing any field is
    /// [`ClassifyError::NoToolCall`] rather than a partial answer, which is the
    /// same treatment a response missing the whole block gets — in both cases
    /// the forced tool call did not produce what it was forced to produce. A
    /// turn labelled on half the answer would route on a combination the model
    /// never gave.
    pub fn labels_of(&self, response: &Value) -> Result<Labels, ClassifyError> {
        let input = response
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|b| {
                b.get("type").and_then(Value::as_str) == Some("tool_use")
                    && b.get("name").and_then(Value::as_str) == Some(TOOL_NAME)
            })
            .and_then(|block| block.get("input"))
            .ok_or(ClassifyError::NoToolCall)?;
        self.read_object(input)
    }

    /// Every label out of the object an LLM returned -- a tool call's input,
    /// or a `json_schema` answer's text. All or nothing, as above.
    pub(crate) fn read_object(&self, input: &Value) -> Result<Labels, ClassifyError> {
        self.read_decisions(|name| input.get(name).and_then(Value::as_str))
    }

    /// Every label from a lookup by signal name, refusing an off-enum value.
    pub(crate) fn read_decisions<'v>(
        &self,
        value_of: impl Fn(&str) -> Option<&'v str>,
    ) -> Result<Labels, ClassifyError> {
        let mut labels = Labels::new();
        for signal in &self.signals {
            let value = value_of(&signal.name).ok_or(ClassifyError::NoToolCall)?;
            if !signal.answers().any(|v| v == value) {
                return Err(ClassifyError::OffEnum {
                    signal: signal.name.clone(),
                    value: value.to_string(),
                });
            }
            labels.insert(signal.name.clone(), value.to_string());
        }
        Ok(labels)
    }

    /// The request body for `endpoint`'s protocol.
    pub(crate) fn body_for(&self, endpoint: &Endpoint, context: &TurnContext) -> Value {
        let model = endpoint.upstream_model.as_str();
        let effort = endpoint.lowest_effort.map(|e| e.openai_label());
        match endpoint.protocol {
            Protocol::BedrockInvoke => self.invoke_body(context),
            Protocol::Messages => {
                let mut body = self.invoke_body(context);
                if let Some(object) = body.as_object_mut() {
                    object.remove("anthropic_version");
                    object.insert("model".into(), json!(model));
                }
                body
            }
            // A reasoning model's thinking is counted in the output budget, so
            // the budget is far above what the answer needs: running out is a
            // truncated answer and a `parse` failure, and an unused ceiling
            // costs nothing.
            Protocol::Responses => json!({
                "model": model,
                "instructions": self.system,
                "input": [{"role": "user", "content": [
                    {"type": "input_text", "text": self.user_prompt(context)}
                ]}],
                "text": {"format": {
                    "type": "json_schema", "name": TOOL_NAME,
                    "schema": self.input_schema(), "strict": true
                }},
                "reasoning": {"effort": effort.unwrap_or("low")},
                "max_output_tokens": 4096,
                "store": false,
            }),
            Protocol::Chat => {
                let mut body = json!({
                    "model": model,
                    "messages": [
                        {"role": "system", "content": self.system},
                        {"role": "user", "content": self.user_prompt(context)},
                    ],
                    "response_format": {"type": "json_schema", "json_schema": {
                        "name": TOOL_NAME, "schema": self.input_schema(), "strict": true
                    }},
                    "max_tokens": 4096,
                    "stream": false,
                });
                if let Some(effort) = effort {
                    body["reasoning_effort"] = json!(effort);
                }
                body
            }
            Protocol::OpenaiDecisions => {
                let questions: Vec<Value> = self
                    .signals
                    .iter()
                    .map(|signal| {
                        json!({
                            "type": "choice",
                            "name": signal.name,
                            "instructions": self.decision_instructions(signal),
                            "choices": signal.values.iter().map(|v| json!({
                                "value": v.name,
                                "description": if v.description.is_empty() { v.name.as_str() } else { v.description.as_str() },
                            })).chain([json!({
                                "value": crate::signal::NOT_ENOUGH_DATA,
                                "description": NOT_ENOUGH_DATA_MEANING,
                            })]).collect::<Vec<_>>(),
                        })
                    })
                    .collect();
                json!({
                    "model": model,
                    "input": self.user_prompt(context),
                    "questions": questions,
                })
            }
            Protocol::TypesafeDecisions => {
                let mut questions = serde_json::Map::new();
                for signal in &self.signals {
                    let criteria: serde_json::Map<String, Value> = signal
                        .values
                        .iter()
                        .map(|v| {
                            let description = if v.description.is_empty() {
                                v.name.clone()
                            } else {
                                v.description.clone()
                            };
                            (v.name.clone(), json!(description))
                        })
                        .chain([(
                            crate::signal::NOT_ENOUGH_DATA.to_string(),
                            json!(NOT_ENOUGH_DATA_MEANING),
                        )])
                        .collect();
                    questions.insert(
                        signal.name.clone(),
                        json!({
                            "type": "choice",
                            "instructions": self.decision_instructions(signal),
                            "criteria": criteria,
                        }),
                    );
                }
                json!({
                    "model": model,
                    "state": self.user_prompt(context),
                    "questions": questions,
                })
            }
        }
    }

    /// One signal's question to a decision model: the system template with
    /// that signal's block alone, then what to answer.
    ///
    /// A question's `instructions` is the only directive slot either decision
    /// API has; `input` / `state` is the material judged, so it carries the
    /// conversation and nothing else. The block leaves out the value lines,
    /// which the question's `choices` carry instead.
    pub fn decision_instructions(&self, signal: &Signal) -> String {
        let block = render_block(signal, false);
        format!(
            "{}\n\nAnswer for the LAST turn of the conversation: the {} of the task it advances.",
            self.template.replace(SIGNALS, &block),
            signal.name
        )
    }
}

/// `{{signals}}`: one block per `llm` signal, from its own description and its
/// values' descriptions.
///
/// ```text
/// - <name>: <description, continuation lines indented two>
///   Values: <v1>, <v2>, ...
///   - <value>: <value description>      (for each value that has one)
/// ```
///
/// Blocks are separated by a blank line, and the last is
/// [`NOT_ENOUGH_DATA_LINE`]: the answer every block's signal also takes. The
/// shape is the one the prompt had before it was a template.
fn render_signals(signals: &[Signal]) -> String {
    if signals.is_empty() {
        return String::new();
    }
    signals
        .iter()
        .map(|signal| render_block(signal, true))
        .chain([NOT_ENOUGH_DATA_LINE.to_string()])
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// One signal's block. Without its value lines for a decision model, whose
/// `choices` carry each value's definition.
fn render_block(signal: &Signal, with_values: bool) -> String {
    let mut block = format!(
        "- {}: {}",
        signal.name,
        signal.description.replace('\n', "\n  ")
    );
    if with_values {
        block.push_str(&format!(
            "\n  Values: {}",
            signal.value_names().collect::<Vec<_>>().join(", ")
        ));
        for value in signal.values.iter().filter(|v| !v.description.is_empty()) {
            block.push_str(&format!("\n  - {}: {}", value.name, value.description));
        }
    }
    block
}

/// One chunk per turn, following `buildTurnChunks`.
///
/// Chunk *k* depends only on the repo and turns `0..=k`, never on how many
/// turns follow — so the chunks for the first *n* turns are always a strict
/// prefix of the chunks for *n+1*. That append-only property is the whole
/// point: consecutive classifications within one session differ only by a
/// suffix, so everything before it can be read from cache instead of re-sent.
///
/// Chunk 0 opens with the header; every later chunk opens with an empty line so
/// that concatenating them reproduces exactly the string a single
/// `buildTurnPrompt` call used to return. That equality is asserted by
/// [`tests::chunks_concatenate_to_the_prompt`] rather than left as a comment,
/// because the rendered prompt is what the evidence table stores and what any
/// comparison against the offline processor is made against.
pub fn turn_chunks(context: &TurnContext) -> Vec<String> {
    let mut chunks = Vec::with_capacity(context.turns.len());

    // Insertion-ordered, so ties in the sort below break the way
    // `Object.entries` leaves them. Carried across chunks, not rebuilt per
    // chunk, which is what keeps each one a function of the turns before it.
    let mut cumulative: Vec<(&str, usize)> = Vec::new();

    for (index, turn) in context.turns.iter().enumerate() {
        let mut lines = if index == 0 {
            vec![format!(
                "Session repo: {}",
                context.repo.as_deref().unwrap_or("unknown")
            )]
        } else {
            vec![String::new()]
        };

        if index > 0 {
            let previous = &context.turns[index - 1];
            if !previous.tool_names.is_empty() {
                lines.push(format!("[Tools used]: {}", previous.tool_names.join(", ")));
            }
            if !previous.assistant_text.is_empty() {
                lines.push(format!("[Assistant]: {}", previous.assistant_text));
            }
            for name in &previous.tool_names {
                match cumulative.iter_mut().find(|(seen, _)| *seen == name) {
                    Some((_, count)) => *count += 1,
                    None => cumulative.push((name, 1)),
                }
            }
        }

        lines.push(String::new());
        lines.push(format!("=== Turn {index} ==="));

        if !cumulative.is_empty() {
            let mut ranked = cumulative.clone();
            // Stable, so equal counts keep first-use order.
            ranked.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
            let summary = ranked
                .iter()
                .map(|(name, count)| format!("{name}: {count}"))
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("[Cumulative tools: {summary}]"));
        }

        lines.push(format!("[User]: {}", turn.user_text));
        // On the turn that named the file, never only on the last turn: chunk k
        // has to stay a function of turns `0..=k` or every cached prefix misses.
        if let Some(reference) = &turn.reference {
            lines.push(format!(
                "[Referenced file] {}: {}",
                reference.path, reference.excerpt
            ));
        }
        // Only the open turn has steps (`extract` clears the rest), so this
        // is still a function of turns `0..=k`.
        if !turn.steps.is_empty() {
            lines.push("[This turn so far]".to_string());
            for step in &turn.steps {
                lines.push(match step {
                    Step::Said(text) => format!("[Assistant]: {text}"),
                    Step::Called { name, input } => format!("[Called {name}]: {input}"),
                    Step::Result(text) => format!("[Result]: {text}"),
                });
            }
        }
        chunks.push(lines.join("\n"));
    }

    chunks
}

const TOOL_NAME: &str = "classify_turn";

/// `classifier.kind`: whether the classifier is a generative model asked for a
/// structured answer, or a decision model asked typed questions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ClassifierKind {
    /// Any model a provider serves traffic with, asked for one JSON object
    /// over whichever wire it speaks: a forced tool call on Anthropic's, a
    /// strict `json_schema` on OpenAI's two.
    #[default]
    Llm,
    /// A model with a decision API ([`DecisionApi`]): OpenAI's
    /// `/v1/decisions`, TypeSafe's `/v1/systemone`. One `choice` question per
    /// signal, answered with a probability, at a fraction of the price and
    /// latency of an LLM.
    Decision,
}

impl ClassifierKind {
    pub const ALL: [ClassifierKind; 2] = [ClassifierKind::Llm, ClassifierKind::Decision];

    pub fn as_str(self) -> &'static str {
        match self {
            ClassifierKind::Llm => "llm",
            ClassifierKind::Decision => "decision",
        }
    }
}

/// How one classification call is spelled on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    /// Bedrock `InvokeModel`, Anthropic Messages body.
    BedrockInvoke,
    /// `POST /v1/messages` on an Anthropic-speaking host.
    Messages,
    /// `POST /v1/responses`.
    Responses,
    /// `POST /v1/chat/completions`.
    Chat,
    /// OpenAI's `POST /v1/decisions`.
    OpenaiDecisions,
    /// TypeSafe's `POST /v1/systemone`.
    TypesafeDecisions,
}

/// What authenticates the call.
#[derive(Clone)]
enum Auth {
    Bearer(String),
    /// Anthropic's own header.
    XApiKey(String),
    /// A custom provider's key, in the header its author named.
    Header {
        name: String,
        key: String,
    },
    /// A custom provider written with no key: a gateway that takes none.
    None,
    /// SigV4, for Bedrock.
    Aws {
        access_key: String,
        secret_key: String,
        session_token: Option<String>,
        region: String,
    },
}

impl std::fmt::Debug for Auth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Auth::Bearer(_) => "Bearer([REDACTED])",
            Auth::XApiKey(_) => "XApiKey([REDACTED])",
            Auth::Aws { .. } => "Aws([REDACTED])",
            Auth::Header { .. } => "Header([REDACTED])",
            Auth::None => "None",
        })
    }
}

/// Where a classification call goes, how it is spelled, and what
/// authenticates it -- for any model a provider serves, and any decision model.
///
/// One place for both callers, the queue worker in `cli/classify.rs` and the
/// request path, so neither can support a provider the other does not. Each
/// builds the request with [`Endpoint::call`] and reads the answer with
/// [`Endpoint::answer`]; neither knows which protocol it is speaking.
///
/// Resolved once, at startup: a classifier that cannot be reached is a refusal
/// at publish rather than a developer's first turn timing out.
#[derive(Debug, Clone)]
pub struct Endpoint {
    pub protocol: Protocol,
    /// The full URL.
    pub url: String,
    auth: Auth,
    upstream_model: String,
    /// The cheapest reasoning rung the model declares, sent where the wire has
    /// a slot for one: a classification is a lookup, not a problem to think
    /// about, and every rung above the floor is latency on a developer's turn.
    lowest_effort: Option<crate::translate::Effort>,
    /// A custom provider's fixed headers, sent as its requests send them.
    fixed_headers: std::collections::BTreeMap<String, String>,
    /// A custom model's fixed body fields -- how a pin is written -- set on
    /// the call as on its requests.
    body_fields: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum EndpointError {
    #[error(
        "the classifier model `{model}` has no decision API; a `kind: decision` classifier \
         needs one (OpenAI's gpt-6-luna, or TypeSafe's Jev)"
    )]
    NotADecisionModel { model: String },
    #[error("the classifier model `{model}` is a decision model; set `kind: decision` to use it")]
    DecisionOnly { model: String },
    #[error(
        "provider `{provider}` serves the classifier model `{model}` with no credential of its \
         own -- it forwards each caller's -- and the classifier has no caller to borrow one from"
    )]
    NoCredential { provider: String, model: String },
    #[error("the classifier model `{model}` cannot be called: {reason}")]
    Unsupported { model: String, reason: String },
}

impl Endpoint {
    /// Resolve a classifier call against the provider the registry picked.
    ///
    /// Deliberately **not** this gateway's own inbound route, which would be
    /// the tempting shortcut since the credentials are already configured. A
    /// classification arriving as a captured request satisfies the offline
    /// queue's own predicate and schedules another; on the request path it
    /// would be worse still, a live relay calling itself. Both callers reach
    /// the provider directly, which is what makes the recursion unavailable
    /// rather than merely avoided.
    pub fn resolve(
        kind: ClassifierKind,
        model_id: &str,
        resolved: &Resolved,
    ) -> Result<Self, EndpointError> {
        let base = resolved.base_url.trim_end_matches('/');
        let unsupported = |reason: &str| EndpointError::Unsupported {
            model: model_id.to_string(),
            reason: reason.to_string(),
        };
        let lowest_effort = resolved
            .capabilities
            .reasoning_effort_levels
            .as_ref()
            .and_then(|levels| levels.iter().copied().min());

        let (protocol, url) = match kind {
            ClassifierKind::Decision => match resolved.capabilities.decisions {
                Some(crate::capability::DecisionApi::Openai) => {
                    (Protocol::OpenaiDecisions, format!("{base}/v1/decisions"))
                }
                Some(crate::capability::DecisionApi::Typesafe) => {
                    (Protocol::TypesafeDecisions, format!("{base}/v1/systemone"))
                }
                None => {
                    return Err(EndpointError::NotADecisionModel {
                        model: model_id.to_string(),
                    })
                }
            },
            ClassifierKind::Llm if resolved.capabilities.decision_only() => {
                return Err(EndpointError::DecisionOnly {
                    model: model_id.to_string(),
                })
            }
            ClassifierKind::Llm => match (resolved.transport, resolved.wire) {
                (Transport::Bedrock, Wire::AnthropicMessages) => (
                    Protocol::BedrockInvoke,
                    format!(
                        "{base}{}",
                        crate::bedrock::upstream_path(&resolved.upstream_model, false)
                    ),
                ),
                (_, Wire::AnthropicMessages) => (
                    Protocol::Messages,
                    format!("{base}{}", strip_prefix(resolved, "/v1/messages")),
                ),
                (_, Wire::OpenaiResponses) => (
                    Protocol::Responses,
                    format!("{base}{}", strip_prefix(resolved, "/v1/responses")),
                ),
                (_, Wire::OpenaiChatCompletions) => (
                    Protocol::Chat,
                    format!("{base}{}", strip_prefix(resolved, "/v1/chat/completions")),
                ),
                (_, Wire::GeminiGenerateContent) => {
                    return Err(unsupported(
                        "classifier calls do not run over gemini_generate_content; use a model \
                         served over anthropic_messages, openai_responses, or openai_chat_completions",
                    ))
                }
            },
        };

        // Responses and chat completions are asked for a strict `json_schema`;
        // a model that declares no native structured output would fail every
        // call. Anthropic's wire asks with a forced tool call instead.
        if matches!(protocol, Protocol::Responses | Protocol::Chat)
            && resolved.capabilities.supports_native_structured_output == Some(false)
        {
            return Err(unsupported(
                "it declares no native structured output, which the classifier asks for on this \
                 wire; pick another model",
            ));
        }

        let auth = match (&resolved.credential, resolved.transport) {
            // A custom provider's key goes where its author said, and a custom
            // provider with none is a gateway that takes none -- as its
            // requests go (docs/internal/custom-providers.md).
            (Credential::ApiKey(key), _) if resolved.custom.auth_header.is_some() => Auth::Header {
                name: resolved.custom.auth_header.clone().unwrap_or_default(),
                key: key.clone(),
            },
            (Credential::None, _) if resolved.is_custom() => Auth::None,
            (Credential::BedrockBearer(token), _) => Auth::Bearer(token.clone()),
            (
                Credential::Aws {
                    access_key,
                    secret_key,
                    session_token,
                    region,
                },
                Transport::Bedrock,
            ) => Auth::Aws {
                access_key: access_key.clone(),
                secret_key: secret_key.clone(),
                session_token: session_token.clone(),
                region: region.clone(),
            },
            (Credential::ApiKey(key), _)
                if protocol == Protocol::Messages && !resolved.bearer_auth =>
            {
                Auth::XApiKey(key.clone())
            }
            (Credential::ApiKey(key), _) => Auth::Bearer(key.clone()),
            (Credential::None, _) => {
                return Err(EndpointError::NoCredential {
                    provider: resolved.provider_id.clone(),
                    model: model_id.to_string(),
                })
            }
            (Credential::Aws { .. }, _) => {
                return Err(unsupported(
                    "AWS credentials on a provider that is not Bedrock",
                ))
            }
        };

        Ok(Endpoint {
            protocol,
            url,
            auth,
            upstream_model: resolved.upstream_model.clone(),
            lowest_effort,
            fixed_headers: resolved.custom.headers.clone(),
            body_fields: resolved.custom.body.clone(),
        })
    }

    /// The price list and key a call is charged under: the model's own, or for
    /// a decision call the `decisions` list -- OpenAI bills `/v1/decisions` at
    /// its own rate, not gpt-6-luna's Responses one.
    pub fn price_key(&self, resolved: &Resolved) -> (String, String) {
        let (list, key) = resolved.price_key();
        match self.protocol {
            Protocol::OpenaiDecisions | Protocol::TypesafeDecisions => {
                ("decisions".to_string(), key.to_string())
            }
            _ => (list.to_string(), key.to_string()),
        }
    }

    /// Snapshot rates written directly on the model, when this is an LLM
    /// classification call (decision calls have their own rates in `decisions`).
    pub fn rates(&self, resolved: &Resolved) -> Option<crate::pricing::ModelPrice> {
        match self.protocol {
            Protocol::OpenaiDecisions | Protocol::TypesafeDecisions => None,
            _ => resolved.custom.rates,
        }
    }

    /// The request for one classification, signed where the provider signs.
    pub fn call(&self, question: &Question, context: &TurnContext, now_secs: u64) -> Call {
        let mut body = question.body_for(self, context);
        if let (Some(fields), Value::Object(object)) = (&self.body_fields, &mut body) {
            for (name, value) in fields {
                object.insert(name.clone(), value.clone());
            }
        }
        let body = serde_json::to_vec(&body).expect("a JSON value serializes");
        let mut headers: Vec<(String, String)> =
            vec![("content-type".into(), "application/json".to_string())];
        match &self.auth {
            Auth::Bearer(token) => {
                headers.push(("authorization".into(), format!("Bearer {token}")))
            }
            Auth::XApiKey(key) => headers.push(("x-api-key".into(), key.clone())),
            Auth::Header { name, key } => headers.push((name.clone(), key.clone())),
            Auth::None => {}
            Auth::Aws {
                access_key,
                secret_key,
                session_token,
                region,
            } => {
                let after_scheme = self.url.split("://").nth(1).unwrap_or("");
                let (host, path) = after_scheme
                    .find('/')
                    .map_or((after_scheme, "/"), |at| after_scheme.split_at(at));
                let signed = crate::sigv4::sign_post(
                    &crate::sigv4::AwsCredentials {
                        access_key,
                        secret_key,
                        session_token: session_token.as_deref(),
                        region,
                    },
                    crate::bedrock::SERVICE,
                    host,
                    path,
                    "",
                    "application/json",
                    &body,
                    now_secs,
                );
                headers.push(("x-amz-date".into(), signed.amz_date));
                headers.push(("x-amz-content-sha256".into(), signed.content_sha256));
                if let Some(token) = signed.session_token {
                    headers.push(("x-amz-security-token".into(), token));
                }
                headers.push(("authorization".into(), signed.authorization));
            }
        }
        // A property of the call, not of the key: a bearer host's Messages
        // endpoint is still Anthropic's API.
        if self.protocol == Protocol::Messages {
            headers.push(("anthropic-version".into(), "2023-06-01".to_string()));
        }
        // A custom provider's own, over any of the same name, as on its
        // requests. The compiler has refused one carrying a credential.
        for (name, value) in &self.fixed_headers {
            headers.retain(|(present, _)| !present.eq_ignore_ascii_case(name));
            headers.push((name.clone(), value.clone()));
        }
        Call {
            url: self.url.clone(),
            headers,
            secret_header: match &self.auth {
                Auth::Header { name, .. } => Some(name.clone()),
                _ => None,
            },
            body,
        }
    }

    /// Every label out of a response.
    pub fn answer(&self, question: &Question, response: &Value) -> Result<Answer, ClassifyError> {
        let labels = match self.protocol {
            Protocol::BedrockInvoke | Protocol::Messages => {
                let input = response
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .find(|b| {
                        b.get("type").and_then(Value::as_str) == Some("tool_use")
                            && b.get("name").and_then(Value::as_str) == Some(TOOL_NAME)
                    })
                    .and_then(|block| block.get("input"))
                    .ok_or(ClassifyError::NoToolCall)?;
                question.read_object(input)?
            }
            Protocol::Responses => {
                let text = response
                    .get("output")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|item| item.get("content").and_then(Value::as_array))
                    .flatten()
                    .find(|part| part.get("type").and_then(Value::as_str) == Some("output_text"))
                    .and_then(|part| part.get("text").and_then(Value::as_str))
                    .ok_or(ClassifyError::NoToolCall)?;
                question.read_object(&json_in(text)?)?
            }
            Protocol::Chat => {
                let text = response
                    .pointer("/choices/0/message/content")
                    .and_then(Value::as_str)
                    .ok_or(ClassifyError::NoToolCall)?;
                question.read_object(&json_in(text)?)?
            }
            Protocol::OpenaiDecisions => {
                let answers = response
                    .get("answers")
                    .and_then(Value::as_array)
                    .ok_or(ClassifyError::NoToolCall)?;
                let named = |name: &str| {
                    answers
                        .iter()
                        .find(|a| a.get("name").and_then(Value::as_str) == Some(name))
                };
                question.read_decisions(|name| {
                    named(name)
                        .and_then(|a| a.get("choice"))
                        .and_then(Value::as_str)
                })?
            }
            Protocol::TypesafeDecisions => {
                let answers = response.get("answers").ok_or(ClassifyError::NoToolCall)?;
                question.read_decisions(|name| {
                    answers
                        .pointer(&format!("/{name}/choice"))
                        .and_then(Value::as_str)
                })?
            }
        };
        Ok(Answer {
            labels,
            usage: usage_of(response),
        })
    }
}

/// The path the provider takes for `path`, with its configured prefix off.
/// Gemini's OpenAI endpoint has no `/v1`; the same rule the relay applies.
fn strip_prefix(resolved: &Resolved, path: &'static str) -> &'static str {
    match &resolved.strip_path_prefix {
        Some(prefix) if path.starts_with(prefix.as_str()) => &path[prefix.len()..],
        _ => path,
    }
}

/// The JSON object in a model's text answer. Strict `json_schema` makes it the
/// whole text; a host that honours the schema loosely may still fence it.
fn json_in(text: &str) -> Result<Value, ClassifyError> {
    let trimmed = text.trim();
    let unfenced = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|rest| rest.strip_suffix("```"))
        .unwrap_or(trimmed);
    serde_json::from_str(unfenced.trim()).map_err(|_| ClassifyError::NoToolCall)
}

/// A request ready to send: both callers POST it as is.
#[derive(Debug, Clone)]
pub struct Call {
    pub url: String,
    /// Includes the credential; mark `authorization`, `x-api-key` and
    /// `secret_header` sensitive.
    pub headers: Vec<(String, String)>,
    /// A custom provider's own key header, when its key is in one.
    pub secret_header: Option<String>,
    pub body: Vec<u8>,
}

/// What one classification answered.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub labels: Labels,
    pub usage: ClassifierUsage,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClassifyError {
    /// The response carried no `tool_use` block for our tool, or the block
    /// was missing a field the schema requires.
    NoToolCall,
    /// The tool call carried a value outside a signal's enum. Structured
    /// output should make this unreachable; it is an error rather than a
    /// coercion to `other` so that if it ever happens it is visible instead of
    /// blended into a legitimate answer. Names the signal, because "which
    /// field" is the first thing to know.
    OffEnum { signal: String, value: String },
}

impl std::fmt::Display for ClassifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClassifyError::NoToolCall => f.write_str("no tool_use block in the response"),
            ClassifyError::OffEnum { signal, value } => {
                write!(f, "{signal} `{value}` is not in the enum")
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

pub fn usage_of(response: &Value) -> ClassifierUsage {
    let usage = response.get("usage");
    let read = |name: &str| {
        usage
            .and_then(|u| u.get(name))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    // Anthropic, Responses and both decision APIs say `input_tokens`;
    // chat-completions says `prompt_tokens`, and counts thinking only in
    // its total (`openai::chat_output_tokens`).
    if usage.is_some_and(|u| u.get("prompt_tokens").is_some()) {
        return ClassifierUsage {
            input_tokens: read("prompt_tokens"),
            output_tokens: usage.map_or(0, crate::openai::chat_output_tokens),
        };
    }
    ClassifierUsage {
        input_tokens: read("input_tokens"),
        output_tokens: read("output_tokens"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The seed question's halves, under the names the tests used before the
    // prompt was data.
    fn user_prompt(context: &TurnContext) -> String {
        Question::seed().user_prompt(context)
    }

    fn invoke_body(context: &TurnContext) -> Value {
        Question::seed().invoke_body(context)
    }

    fn system_prompt() -> String {
        Question::seed().system_prompt().to_string()
    }

    fn labels_of(response: &Value) -> Result<Labels, ClassifyError> {
        Question::seed().labels_of(response)
    }

    const CLASSIFY_SUFFIX: &str = "\n\nClassify the LAST turn only.";

    fn user(text: &str) -> Value {
        json!({ "role": "user", "content": [{ "type": "text", "text": text }] })
    }

    /// A client that declares nothing.
    fn bare(_: &str) -> Option<&'static str> {
        None
    }

    /// Extract from an `anthropic_messages` body with no headers.
    fn anthropic_of(body: &Value) -> Option<TurnContext> {
        extract(Wire::AnthropicMessages, bare, body)
    }

    /// Extract from an `openai_responses` body with no headers.
    fn responses_of(body: &Value) -> Option<TurnContext> {
        extract(Wire::OpenaiResponses, bare, body)
    }

    /// The ask being classified.
    fn ask(context: &TurnContext) -> &str {
        &context.turns.last().expect("a turn").user_text
    }

    #[test]
    fn the_last_user_message_is_the_ask() {
        let body = json!({ "messages": [user("first"), user("second")] });
        let context = anthropic_of(&body).unwrap();
        assert_eq!(ask(&context), "second");
        assert_eq!(context.turns[0].user_text, "first");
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
        assert_eq!(ask(&anthropic_of(&body).unwrap()), "fix the flaky test");
    }

    /// Plan mode's handoff, shaped as Claude Code writes it: the harness
    /// answering its own `ExitPlanMode` call, with no user message anywhere.
    fn plan_approval(id: &str, plan: &str) -> Vec<Value> {
        vec![
            json!({ "role": "assistant", "content": [
                { "type": "tool_use", "id": id, "name": "ExitPlanMode", "input": {} }] }),
            json!({ "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": id, "content": format!(
                    "User has approved your plan. You can now start coding.\n\n## Approved Plan:\n{plan}"
                ) }] }),
        ]
    }

    #[test]
    fn an_approved_plan_is_the_ask_it_starts() {
        // The turn where a session stops planning and starts implementing.
        // `has_tool_result` skipped it -- correctly for every other tool
        // result -- so even once `turn.rs` called this a turn start the
        // classifier was handed an empty ask and the approved plan, sitting
        // right there, never reached it.
        let mut messages = vec![user("give me a plan")];
        messages.extend(plan_approval(
            "p1",
            "# Add predicted_complexity\n\nPort the enum.",
        ));
        let body = json!({ "messages": messages });
        let context = anthropic_of(&body).unwrap();
        let got = ask(&context);
        assert!(got.contains("Add predicted_complexity"), "got: {got}");
        assert!(got.contains("Port the enum"), "got: {got}");
    }

    #[test]
    fn an_approved_plan_further_back_is_not_the_ask() {
        // Every later turn of the session still carries the approval in its
        // history. Reading it as an ask wherever it appears would classify the
        // rest of the session on the plan rather than on what was just typed.
        let mut messages = vec![user("give me a plan")];
        messages.extend(plan_approval("p1", "# Add predicted_complexity"));
        messages.push(json!({ "role": "assistant", "content": [
            { "type": "text", "text": "Done." }] }));
        messages.push(user("now revert it"));
        let body = json!({ "messages": messages });
        assert_eq!(ask(&anthropic_of(&body).unwrap()), "now revert it");
    }

    #[test]
    fn an_ordinary_tool_result_is_still_not_an_ask() {
        let body = json!({ "messages": [
            user("fix the build"),
            { "role": "assistant", "content": [
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": {} }] },
            { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": "error[E0425]" }] },
        ]});
        assert_eq!(ask(&anthropic_of(&body).unwrap()), "fix the build");
    }

    /// Claude Code's wrapper around what the developer typed while the agent
    /// worked, as captured in October.
    const MID_TURN: &str = "The user sent a new message while you were working:\nbranch off from main please\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";

    #[test]
    fn a_message_typed_mid_turn_is_an_ask_in_the_developers_words() {
        // Delivered beside the next tool results, by any client. Claude Code's
        // sentences around it are not the developer's.
        for (typed, asked) in [
            (MID_TURN, "branch off from main please"),
            ("also update the docs", "also update the docs"),
        ] {
            let body = json!({ "messages": [
                user("fix the build"),
                { "role": "assistant", "content": [
                    { "type": "tool_use", "id": "t1", "name": "Bash", "input": {} }] },
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "t1", "content": "ok" },
                    { "type": "text", "text": typed }] },
            ]});
            let context = anthropic_of(&body).unwrap();
            assert_eq!(ask(&context), asked);
            assert_eq!(context.turns.len(), 2);
        }
    }

    #[test]
    fn harness_text_beside_tool_results_is_not_an_ask() {
        let body = json!({ "messages": [
            user("fix the build"),
            { "role": "assistant", "content": [
                { "type": "tool_use", "id": "t1", "name": "ToolSearch", "input": {} }] },
            { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": [
                    { "type": "tool_reference", "tool_name": "Monitor" }] },
                { "type": "text", "text": "Tool loaded." }] },
        ]});
        let context = anthropic_of(&body).unwrap();
        assert_eq!(ask(&context), "fix the build");
        assert_eq!(context.turns.len(), 1);
    }

    /// A `role: "system"` message carrying an `@`-mention expansion, shaped as
    /// Claude Code writes one.
    fn read_result(path: &str, contents: &str) -> Value {
        json!({ "role": "system", "content": [{ "type": "text", "text": format!(
            "Called the Read tool with the following input: {{\"file_path\":\"{path}\"}}\n\
             Result of calling the Read tool:\n{contents}"
        ) }] })
    }

    #[test]
    fn an_at_mentioned_file_becomes_context_for_the_ask_that_named_it() {
        // Captured 2026-09-15: `implement @docs/statusline.md` reached the
        // classifier as those 29 characters and nothing else, because the
        // 40,874-character spec it names sat in a role=system message. It came
        // back `writing:doc` -- a fair answer to the question it was asked --
        // and pinned an implementation session to the cheapest tier.
        let body = json!({
            "messages": [
                user("implement @docs/statusline.md"),
                read_result(
                    "/Users/dev/tuneloop-router/docs/statusline.md",
                    "# Statusline\n\nA bash script that reads the gateway's pin.",
                ),
            ]
        });
        let context = anthropic_of(&body).unwrap();

        assert_eq!(ask(&context), "implement @docs/statusline.md");
        let reference = context.turns[0]
            .reference
            .as_ref()
            .expect("the expansion is context for the ask that named it");
        assert_eq!(reference.path, "docs/statusline.md");
        assert!(reference.excerpt.contains("A bash script"));
        // The harness's own framing is not the file.
        assert!(!reference.excerpt.contains("Called the Read tool"));
        assert!(user_prompt(&context).contains("A bash script"));
    }

    #[test]
    fn a_system_message_the_ask_did_not_name_is_still_not_context() {
        // The gate is that the ask named the path. Without it the harness's
        // tool listing -- on 39.7% of captured requests -- would be pulled in
        // as though the developer had asked about it.
        let body = json!({
            "messages": [
                user("fix the flaky test"),
                { "role": "system", "content": [{ "type": "text", "text": "Available tools: Read, Bash" }] },
            ]
        });
        let context = anthropic_of(&body).unwrap();

        assert!(context.turns[0].reference.is_none());
        assert!(!user_prompt(&context).contains("Available tools"));
    }

    #[test]
    fn a_near_miss_path_is_not_a_match() {
        // Suffix alone would make `@ne.md` name `statusline.md`.
        let body = json!({
            "messages": [
                user("implement @ne.md"),
                read_result("/Users/dev/repo/docs/statusline.md", "# Statusline"),
            ]
        });
        assert!(anthropic_of(&body).unwrap().turns[0].reference.is_none());
    }

    #[test]
    fn a_reference_excerpt_is_bounded() {
        // A 40KB expansion is ordinary, and it is context rather than the ask.
        let body = json!({
            "messages": [
                user("implement @docs/big.md"),
                read_result("/repo/docs/big.md", &"x".repeat(MAX_REFERENCE * 2)),
            ]
        });
        let context = anthropic_of(&body).unwrap();
        let reference = context.turns[0].reference.as_ref().expect("a reference");
        assert_eq!(reference.excerpt.chars().count(), MAX_REFERENCE);
    }

    #[test]
    fn a_reference_on_an_earlier_turn_keeps_the_chunks_a_prefix() {
        // The reference belongs to the turn whose ask named it, never to
        // whichever turn happens to be last -- otherwise chunk k would change
        // as turns are appended and every cached prefix would miss.
        let mut context = asked(Some("r"), &["a", "b", "c"]);
        context.turns[0].reference = Some(Reference {
            path: "docs/spec.md".into(),
            excerpt: "# Spec".into(),
        });

        let all = turn_chunks(&context);
        for n in 1..=context.turns.len() {
            let mut shorter = context.clone();
            shorter.turns.truncate(n);
            assert_eq!(
                turn_chunks(&shorter),
                all[..n],
                "chunks for {n} turns diverge once a reference is attached"
            );
        }
    }

    #[test]
    fn a_tool_result_is_not_an_ask() {
        let body = json!({
            "messages": [
                user("run the tests"),
                { "role": "user", "content": [{ "type": "tool_result", "content": "ok" }] },
            ]
        });
        let context = anthropic_of(&body).unwrap();
        assert_eq!(ask(&context), "run the tests");
        assert_eq!(context.turns.len(), 1);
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
        assert_eq!(ask(&anthropic_of(&body).unwrap()), "refactor the parser");
    }

    #[test]
    fn a_body_whose_only_text_is_a_reminder_is_not_classifiable() {
        let body = json!({
            "messages": [user("<system-reminder>nothing but this</system-reminder>")]
        });
        assert_eq!(anthropic_of(&body), None);
    }

    fn called(id: &str, name: &str, input: Value) -> Value {
        json!({ "role": "assistant", "content": [
            { "type": "tool_use", "id": id, "name": name, "input": input },
        ]})
    }

    fn answered(id: &str, text: &str) -> Value {
        json!({ "role": "user", "content": [
            { "type": "tool_result", "tool_use_id": id, "content": text },
        ]})
    }

    /// A re-run on a continuation is the point of reading the open turn: the
    /// ask said "review PR 85", and what decides the labels is what the agent
    /// fetched. Its calls and their results are rendered under the ask.
    #[test]
    fn the_open_turn_is_rendered_with_its_tool_results() {
        let body = json!({ "messages": [
            user("review PR 85"),
            { "role": "assistant", "content": [
                { "type": "text", "text": "Fetching the PR." },
                { "type": "tool_use", "id": "t1", "name": "Bash",
                  "input": { "command": "gh pr diff 85" } },
            ]},
            { "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": [
                    { "type": "text", "text": "diff --git a/crates/core/src/pin.rs b/crates/core/src/pin.rs\n<system-reminder>noise</system-reminder>" },
                ]},
            ]},
        ]});
        let context = extract_so_far(Wire::AnthropicMessages, bare, &body).unwrap();
        assert_eq!(context.turns.len(), 1, "a tool result is still not an ask");
        assert_eq!(context.turns[0].rounds(), 1);
        let prompt = user_prompt(&context);
        let expected = "[User]: review PR 85\n\
             [This turn so far]\n\
             [Assistant]: Fetching the PR.\n\
             [Called Bash]: {\"command\":\"gh pr diff 85\"}\n\
             [Result]: diff --git a/crates/core/src/pin.rs b/crates/core/src/pin.rs\n\
             \n\
             Classify the LAST turn only.";
        assert!(prompt.ends_with(expected), "{prompt}");

        // The opening request has nothing of the kind, so it is unchanged.
        let opening = anthropic_of(&json!({ "messages": [user("review PR 85")] })).unwrap();
        assert_eq!(opening.turns[0].rounds(), 0);
        assert!(!user_prompt(&opening).contains("[This turn so far]"));
    }

    /// A deciding turn is read as asked, even when tool output follows the
    /// last ask the extractor found. That happens when the newest user message
    /// is harness machinery, so the open turn is an earlier ask with its whole
    /// tool loop after it. The re-run's rendering is for re-runs: on the
    /// request path it would add up to the whole output budget in front of a
    /// developer's first token, and change what an opener has always been
    /// asked (docs/internal/classifier-not-enough-data.md §2).
    #[test]
    fn a_deciding_turn_is_read_as_asked() {
        let body = json!({ "messages": [
            user("review PR 85"),
            called("t1", "Bash", json!({ "command": "gh pr diff 85" })),
            answered("t1", "SECRET-TOOL-OUTPUT"),
            { "role": "assistant", "content": [{ "type": "text", "text": "Reviewed." }] },
            { "role": "user", "content": [
                { "type": "text", "text": "<command-name>/clear</command-name>" },
            ]},
        ]});

        let asked = anthropic_of(&body).unwrap();
        assert!(asked.turns[0].steps.is_empty());
        let prompt = user_prompt(&asked);
        assert!(!prompt.contains("[This turn so far]"), "{prompt}");
        assert!(!prompt.contains("SECRET-TOOL-OUTPUT"), "{prompt}");

        let so_far = extract_so_far(Wire::AnthropicMessages, bare, &body).unwrap();
        assert_eq!(so_far.turns[0].rounds(), 1);
        assert!(user_prompt(&so_far).contains("[Result]: SECRET-TOOL-OUTPUT"));
    }

    /// Only the open turn: an earlier turn is context, rendered as it always
    /// was, so its chunk is the same bytes however many turns follow.
    #[test]
    fn an_earlier_turns_results_stay_out_of_the_prompt() {
        let body = json!({ "messages": [
            user("what's in the spool?"),
            called("t1", "Bash", json!({ "command": "ls spool" })),
            answered("t1", "SECRET-EARLIER-OUTPUT"),
            { "role": "assistant", "content": [{ "type": "text", "text": "Two files." }] },
            user("now review PR 85"),
            called("t2", "Bash", json!({ "command": "gh pr diff 85" })),
            answered("t2", "diff --git"),
        ]});
        let context = extract_so_far(Wire::AnthropicMessages, bare, &body).unwrap();
        let prompt = user_prompt(&context);
        assert!(!prompt.contains("SECRET-EARLIER-OUTPUT"), "{prompt}");
        assert!(!prompt.contains("ls spool"), "{prompt}");
        assert!(prompt.contains("[Tools used]: Bash\n[Assistant]: Two files."));
        assert!(prompt.contains("[Result]: diff --git"), "{prompt}");
        assert!(context.turns[0].steps.is_empty());
    }

    /// Each result keeps its start and its end, and together they fit the
    /// open turn's budget. A short result is not cut to pay for a long one.
    #[test]
    fn the_open_turns_results_are_cut_to_their_ends_inside_a_budget() {
        let long = format!("HEAD{}TAIL", "x".repeat(MAX_TOOL_OUTPUT * 3));
        let body = json!({ "messages": [
            user("review PR 85"),
            called("t1", "Bash", json!({ "command": "gh pr view 85" })),
            answered("t1", "title: Pins carry a recheck"),
            called("t2", "Bash", json!({ "command": "gh pr diff 85" })),
            answered("t2", &long),
        ]});
        let context = extract_so_far(Wire::AnthropicMessages, bare, &body).unwrap();
        let turn = &context.turns[0];
        assert_eq!(turn.rounds(), 2);
        let results: Vec<&str> = turn
            .steps
            .iter()
            .filter_map(|step| match step {
                Step::Result(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(results[0], "title: Pins carry a recheck");
        assert!(results[1].starts_with("HEAD"), "{}", &results[1][..40]);
        assert!(results[1].ends_with("TAIL"));
        assert!(results[1].contains(" characters cut ...]"));
        let kept: usize = results.iter().map(|r| r.chars().count()).sum();
        assert!(kept <= MAX_TOOL_OUTPUT + 64, "{kept}");
        assert!(
            kept >= MAX_TOOL_OUTPUT - 64,
            "the budget is spent, not wasted: {kept}"
        );
    }

    /// The same reading on the Responses wire: function calls and their
    /// outputs are lifted out as sibling items, and parallel calls answered
    /// together are one round.
    #[test]
    fn a_responses_open_turn_is_rendered_with_its_outputs() {
        let body = json!({ "input": [
            { "type": "message", "role": "user",
              "content": [{ "type": "input_text", "text": "fix TICKET-12" }] },
            { "type": "function_call", "call_id": "c1", "name": "shell",
              "arguments": "{\"cmd\":\"gh issue view 12\"}" },
            { "type": "function_call", "call_id": "c2", "name": "shell",
              "arguments": "{\"cmd\":\"git log -1\"}" },
            { "type": "function_call_output", "call_id": "c1", "output": "TICKET-12: pins race" },
            { "type": "function_call_output", "call_id": "c2", "output": "commit abc" },
            { "type": "custom_tool_call", "call_id": "c3", "name": "exec", "input": "cat pin.rs" },
            { "type": "custom_tool_call_output", "call_id": "c3",
              "output": [{ "type": "input_text", "text": "pub struct Pin" }] },
        ]});
        let context = extract_so_far(Wire::OpenaiResponses, bare, &body).unwrap();
        let turn = &context.turns[0];
        assert_eq!(turn.rounds(), 2);
        let prompt = user_prompt(&context);
        assert!(
            prompt.contains("[Called shell]: {\"cmd\":\"gh issue view 12\"}"),
            "{prompt}"
        );
        assert!(
            prompt.contains("[Result]: TICKET-12: pins race"),
            "{prompt}"
        );
        assert!(prompt.contains("[Called exec]: cat pin.rs"), "{prompt}");
        assert!(prompt.contains("[Result]: pub struct Pin"), "{prompt}");
    }

    #[test]
    fn what_the_agent_did_between_two_asks_is_carried() {
        // The whole point of the port. Without the assistant text and the tool
        // names, rule 2 has nothing to read a continuation against.
        let body = json!({
            "messages": [
                user("what's this repo about?"),
                { "role": "assistant", "content": [
                    { "type": "thinking", "thinking": "hidden" },
                    { "type": "tool_use", "id": "t1", "name": "Bash", "input": {} },
                ]},
                { "role": "user", "content": [{ "type": "tool_result", "content": "..." }] },
                { "role": "assistant", "content": [{ "type": "text", "text": "A Rust gateway." }] },
                user("ok, keep going"),
            ]
        });
        let context = anthropic_of(&body).unwrap();
        assert_eq!(context.turns.len(), 2);
        assert_eq!(context.turns[0].tool_names, vec!["Bash".to_string()]);
        // The *last* assistant message's text, and no thinking anywhere.
        assert_eq!(context.turns[0].assistant_text, "A Rust gateway.");
        assert!(!user_prompt(&context).contains("hidden"));
    }

    #[test]
    fn a_turn_ending_in_a_tool_call_contributes_no_assistant_text() {
        // `extractTurns` assigns rather than appends, so the last assistant
        // message wins even when it is only a tool call. Appending instead
        // would put stale text under the wrong turn.
        let body = json!({
            "messages": [
                user("go"),
                { "role": "assistant", "content": [{ "type": "text", "text": "on it" }] },
                { "role": "assistant", "content": [
                    { "type": "tool_use", "id": "t1", "name": "Edit", "input": {} }
                ]},
                user("and now?"),
            ]
        });
        let context = anthropic_of(&body).unwrap();
        assert_eq!(context.turns[0].assistant_text, "");
        assert_eq!(context.turns[0].tool_names, vec!["Edit".to_string()]);
    }

    #[test]
    fn every_turn_is_replayed_not_the_last_few() {
        // `classify-turns.ts` replays from turn 0. The first port capped this
        // at six, which made the prompt a different question from the one the
        // offline processor asks -- and agreement with it is the only external
        // check `task_type` has.
        let messages: Vec<Value> = (0..20).map(|i| user(&format!("ask {i}"))).collect();
        let context = anthropic_of(&json!({ "messages": messages })).unwrap();
        assert_eq!(context.turns.len(), 20);
        assert_eq!(context.turns[0].user_text, "ask 0");
        assert_eq!(ask(&context), "ask 19");
    }

    #[test]
    fn a_responses_body_is_readable_at_all() {
        // 148 captured turns -- every one the cluster served on this wire --
        // recorded `not_extractable` because `extract` reached for `messages`.
        let body = json!({
            "input": [
                { "type": "message", "role": "developer",
                  "content": [{ "type": "input_text", "text": "You are Codex..." }] },
                { "type": "message", "role": "user",
                  "content": [{ "type": "input_text", "text": "tell me about this repo" }] },
                { "type": "reasoning", "summary": [] },
                { "type": "custom_tool_call", "name": "exec", "input": "ls" },
                { "type": "custom_tool_call_output", "output": "..." },
                { "type": "message", "role": "assistant",
                  "content": [{ "type": "output_text", "text": "It is a gateway." }] },
                { "type": "message", "role": "user",
                  "content": [{ "type": "input_text", "text": "what about the writer?" }] },
            ]
        });
        let context = responses_of(&body).unwrap();
        assert_eq!(context.turns.len(), 2);
        assert_eq!(ask(&context), "what about the writer?");
        assert_eq!(context.turns[0].tool_names, vec!["exec".to_string()]);
        assert_eq!(context.turns[0].assistant_text, "It is a gateway.");
    }

    #[test]
    fn opencodes_untyped_items_and_bare_strings_are_read() {
        // opencode sends no `type` at all and a plain string for content: 133
        // of 133 items across 55 captured bodies. It also spells the prompt
        // `system` where Codex spells it `developer`, and only one of those was
        // ever skipped.
        let body = json!({
            "input": [
                { "role": "system", "content": "You are a coding agent." },
                { "role": "user", "content": "fix these issues please" },
            ]
        });
        let context = responses_of(&body).unwrap();
        assert_eq!(context.turns.len(), 1);
        assert_eq!(ask(&context), "fix these issues please");
    }

    #[test]
    fn a_codex_environment_block_is_not_an_ask() {
        // Codex opens every session with a user-role item that is pure
        // machinery. Unfiltered it becomes turn 0 of every Codex conversation.
        let body = json!({
            "input": [
                { "type": "message", "role": "user", "content": [{ "type": "input_text",
                  "text": "<environment_context>\n  <cwd>/x/y</cwd>\n</environment_context>" }] },
                { "type": "message", "role": "user",
                  "content": [{ "type": "input_text", "text": "spawn a subagent" }] },
            ]
        });
        let context = responses_of(&body).unwrap();
        assert_eq!(context.turns.len(), 1);
        assert_eq!(ask(&context), "spawn a subagent");
    }

    #[test]
    fn a_codex_goal_is_the_ask_and_its_continuation_prompt_is_not() {
        // `/goal` sends no message of its own: Codex declares the goal in a
        // `user_goal` block at the head of the input, then follows it with
        // some 6,000 characters of continuation instructions. Read as an ask,
        // those instructions are what every goal turn was classified on.
        let message = |text: &str| {
            json!({ "type": "message", "role": "user",
            "content": [{ "type": "input_text", "text": text }] })
        };
        let body = json!({
            "input": [
                message("<codex_internal_context source=\"user_goal\">\nUser set the goal: \"fix the flaky writer test\"\nUser set goal status: \"active\".\n</codex_internal_context>"),
                { "type": "message", "role": "developer",
                  "content": [{ "type": "input_text", "text": "You are Codex..." }] },
                message("<environment_context>\n  <cwd>/x/y</cwd>\n</environment_context>"),
                message("<codex_internal_context source=\"goal\">\nContinue working toward the active thread goal.\n\n<objective>\nfix the flaky writer test\n</objective>\n\nCompletion audit:\n- Derive concrete requirements from the objective.\n</codex_internal_context>"),
            ]
        });
        let context = responses_of(&body).unwrap();
        assert_eq!(context.turns.len(), 1);
        assert_eq!(
            ask(&context),
            "User set the goal: \"fix the flaky writer test\"\nUser set goal status: \"active\"."
        );
    }

    #[test]
    fn a_chat_completions_body_is_readable() {
        // No client we serve sends one, which is exactly why it is tested: the
        // failure mode being fixed is a wire that silently returns `None`.
        let body = json!({
            "messages": [
                { "role": "system", "content": "be helpful" },
                { "role": "user", "content": "add a test" },
                { "role": "assistant", "content": "done", "tool_calls": [
                    { "type": "function", "function": { "name": "write_file" } }
                ]},
                { "role": "user", "content": "now run it" },
            ]
        });
        let context = extract(Wire::OpenaiChatCompletions, bare, &body).unwrap();
        assert_eq!(context.turns.len(), 2);
        assert_eq!(context.turns[0].tool_names, vec!["write_file".to_string()]);
        assert_eq!(ask(&context), "now run it");
    }

    #[test]
    fn the_repo_comes_from_a_header_and_never_from_the_body() {
        let body = json!({ "messages": [user("x")] });

        // What a harness with no field of its own is asked to send.
        let declared = extract(
            Wire::AnthropicMessages,
            |name| (name == "x-tuneloop-repo").then_some("tuneloop-router"),
            &body,
        )
        .unwrap();
        assert_eq!(declared.repo.as_deref(), Some("tuneloop-router"));

        // What Codex states outright, keyed by absolute path.
        let codex = extract(
            Wire::OpenaiResponses,
            |name| {
                (name == "x-codex-turn-metadata")
                    .then_some(r#"{"workspaces":{"/Users/x/projects/arvo":{"has_changes":false}}}"#)
            },
            &json!({ "input": [{ "role": "user", "content": "hi" }] }),
        )
        .unwrap();
        assert_eq!(codex.repo.as_deref(), Some("arvo"));

        // And a body that mentions a working directory still says nothing.
        let from_body = anthropic_of(&json!({
            "messages": [
                { "role": "system", "content": "Primary working directory: /Users/x/projects/nope" },
                user("x"),
            ]
        }))
        .unwrap();
        assert_eq!(from_body.repo, None);
    }

    #[test]
    fn a_long_subagent_brief_survives_far_past_the_enterprise_limit() {
        // The captured brief that motivated MAX_ASK: 6,599 characters after
        // stripping, with the task stated well past 1,500.
        let brief = format!("{}\nNOW DO THE THING", "context. ".repeat(700));
        assert!(brief.len() > 6_000);
        let body = json!({ "messages": [user(&brief)] });
        let context = anthropic_of(&body).unwrap();
        assert!(
            ask(&context).contains("NOW DO THE THING"),
            "the task must survive truncation, or every subagent classifies on its preamble"
        );
    }

    #[test]
    fn a_prior_turn_is_cut_harder_than_the_ask() {
        // `MAX_USER_TEXT` for context, `MAX_ASK` for the subject. The TS uses
        // 1,500 for both; the ask keeps the larger limit because subagent
        // briefs come through this same shape.
        let long = "x".repeat(9_000);
        let body = json!({ "messages": [user(&long), user(&long)] });
        let context = anthropic_of(&body).unwrap();
        assert_eq!(context.turns[0].user_text.chars().count(), MAX_USER_TEXT);
        assert_eq!(context.turns[1].user_text.chars().count(), MAX_ASK);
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
        let context = anthropic_of(&body).unwrap();
        assert_eq!(ask(&context), "what changed in the writer?");
        assert_eq!(context.turns[0].user_text, "hi");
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
        assert_eq!(anthropic_of(&body), None);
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
    fn an_ask_that_quotes_harness_text_is_still_the_developers() {
        // Only a block that opens with the harness's text is the harness's: a
        // developer who pastes a transcript or asks about a marker still asked.
        for asked in [
            "why does `<command-name>` in my message hide it?",
            "it said \"The user doesn't want to proceed with this tool use\" after I said yes",
        ] {
            let body = json!({ "messages": [user(asked)] });
            let got = anthropic_of(&body).map(|context| ask(&context).to_string());
            assert_eq!(got.as_deref(), Some(asked));
        }
    }

    #[test]
    fn a_tool_search_results_tool_loaded_is_the_harness_only_as_the_whole_block() {
        // Claude Code's text block beside a ToolSearch result.
        assert!(is_synthetic("Tool loaded."));
        assert!(!is_synthetic("Tool loaded. Now wire it into the router"));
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
        assert_eq!(ask(&anthropic_of(&body).unwrap()), "plain");
    }

    #[test]
    fn the_prompt_is_laid_out_exactly_as_build_turn_prompt() {
        // The layout `classify-turns.ts::buildTurnPrompt` produces, byte for
        // byte. The previous port dropped `[Tools used]`, `[Assistant]` and
        // `[Cumulative tools]` entirely, which is most of the context the
        // prompt exists to carry -- the classifier was reading a column of the
        // developer's own messages with no idea what the agent did between
        // them.
        let context = TurnContext {
            repo: Some("tuneloop-router".into()),
            turns: vec![
                Turn {
                    user_text: "what's this repo about?".into(),
                    assistant_text: "A Rust gateway.".into(),
                    tool_names: vec!["Bash".into()],
                    reference: None,
                    steps: Vec::new(),
                },
                Turn {
                    user_text: "what have I committed today?".into(),
                    assistant_text: String::new(),
                    tool_names: vec![],
                    reference: None,
                    steps: Vec::new(),
                },
            ],
        };
        assert_eq!(
            user_prompt(&context),
            "Session repo: tuneloop-router\n\
             \n\
             === Turn 0 ===\n\
             [User]: what's this repo about?\n\
             [Tools used]: Bash\n\
             [Assistant]: A Rust gateway.\n\
             \n\
             === Turn 1 ===\n\
             [Cumulative tools: Bash: 1]\n\
             [User]: what have I committed today?\n\
             \n\
             Classify the LAST turn only."
        );
    }

    #[test]
    fn the_prompt_names_every_enum_value() {
        let system = system_prompt();
        for (task, _) in crate::signal::SEED_TASK_TYPES {
            assert!(system.contains(task), "missing {task}");
        }
    }

    /// A context of plain asks and nothing else.
    fn endpoint(protocol: Protocol) -> Endpoint {
        Endpoint {
            protocol,
            url: "https://upstream.test".to_string(),
            auth: Auth::Bearer("k".to_string()),
            upstream_model: "m".to_string(),
            lowest_effort: None,
            fixed_headers: Default::default(),
            body_fields: None,
        }
    }

    /// OpenAI's Decisions API: one `choice` per signal with its values, and
    /// nothing else, read back by name.
    #[test]
    fn an_openai_decision_asks_a_choice_per_signal_and_reads_the_answers_back() {
        let question = Question::seed();
        let endpoint = endpoint(Protocol::OpenaiDecisions);
        let body = question.body_for(&endpoint, &asked(None, &["plan the cache"]));
        let questions = body["questions"].as_array().unwrap();
        let names: Vec<&str> = questions
            .iter()
            .map(|q| q["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["task_type", "complexity"], "{body}");
        assert!(questions.iter().all(|q| q["type"] == "choice"), "{body}");
        assert!(questions[0]["choices"].as_array().unwrap().len() >= 10);
        assert!(body["input"].as_str().unwrap().contains("plan the cache"));

        let response = json!({"answers": [
            {"type": "choice", "name": "task_type", "choice": "coding:plan", "confidence": 1.0},
            {"type": "choice", "name": "complexity", "choice": "routine"},
        ], "usage": {"input_tokens": 176, "output_tokens": 0}});
        let answer = endpoint.answer(&question, &response).unwrap();
        assert_eq!(answer.labels["task_type"], "coding:plan");
        assert_eq!(answer.usage.input_tokens, 176);
    }

    /// TypeSafe's spelling of the same: a map of questions, and `criteria`
    /// for the values.
    #[test]
    fn a_typesafe_decision_is_the_same_questions_spelled_its_way() {
        let question = Question::seed();
        let endpoint = endpoint(Protocol::TypesafeDecisions);
        let body = question.body_for(&endpoint, &asked(None, &["write an email"]));
        let names: Vec<&String> = body["questions"].as_object().unwrap().keys().collect();
        assert_eq!(names, ["complexity", "task_type"], "{body}");
        assert_eq!(body["questions"]["task_type"]["type"], "choice");
        assert!(body["questions"]["task_type"]["criteria"]["writing:email"].is_string());
        assert!(body["state"].as_str().unwrap().contains("write an email"));

        let response = json!({"answers": {
            "task_type": {"type": "choice", "choice": "writing:email"},
            "complexity": {"type": "choice", "choice": "trivial"},
        }, "usage": {"input_tokens": 411, "output_tokens": 83}});
        let answer = endpoint.answer(&question, &response).unwrap();
        assert_eq!(answer.labels["task_type"], "writing:email");

        let off = json!({"answers": {
            "task_type": {"choice": "knitting"}, "complexity": {"choice": "trivial"}
        }});
        assert!(matches!(
            endpoint.answer(&question, &off),
            Err(ClassifyError::OffEnum { .. })
        ));
    }

    /// A seed with one more signal after `complexity`, so a test can tell
    /// which signal's block a line landed in.
    fn with_domain() -> Signals {
        let mut signals = Signals::seed();
        signals.0.push(Signal {
            name: "domain".into(),
            method: crate::signal::Method::Llm,
            description: "which product area".into(),
            values: ["billing", "search"]
                .map(|v| crate::signal::SignalValue {
                    name: v.into(),
                    description: String::new(),
                })
                .to_vec(),
        });
        signals
    }

    /// Neither decision API has a system-prompt slot: a question's
    /// `instructions` is the only directive one, and `input` / `state` is the
    /// material judged. So each question carries the shared procedure and its
    /// own signal's block, and nothing of the other signals, and the material
    /// is the conversation alone. With the procedure in the material instead,
    /// a decision model labelled each message by its own ask.
    #[test]
    fn a_decision_question_carries_the_procedure_and_only_its_own_signal() {
        let question = Question::new(&with_domain(), None, None).unwrap();
        let context = asked(None, &["how does the cache work?", "ok, go on"]);
        let core_rule = "classify the TASK, not the message";
        let described = |name: &str| {
            with_domain()
                .get(name)
                .unwrap()
                .description
                .lines()
                .next()
                .unwrap()
                .to_string()
        };

        let openai = question.body_for(&endpoint(Protocol::OpenaiDecisions), &context);
        assert_eq!(openai["input"], question.user_prompt(&context));
        let typesafe = question.body_for(&endpoint(Protocol::TypesafeDecisions), &context);
        assert_eq!(typesafe["state"], question.user_prompt(&context));

        for (index, name) in ["task_type", "complexity", "domain"].iter().enumerate() {
            let asked = openai["questions"][index]["instructions"].as_str().unwrap();
            assert_eq!(
                typesafe["questions"][*name]["instructions"]
                    .as_str()
                    .unwrap(),
                asked,
                "{name}: one rendering for both APIs"
            );
            assert!(asked.contains(core_rule), "{name}: {asked}");
            assert!(asked.contains(&described(name)), "{name}: {asked}");
            for other in ["task_type", "complexity", "domain"]
                .iter()
                .filter(|o| *o != name)
            {
                assert!(
                    !asked.contains(&described(other)),
                    "{name} carries {other}'s block: {asked}"
                );
            }
            assert!(
                asked.ends_with(&format!("{name} of the task it advances.")),
                "{name}: {asked}"
            );
        }
    }

    /// The deliverable each `task_type` value names lives on the value, so a
    /// decision model's `choices` carry it and an LLM's block lists it.
    #[test]
    fn every_task_type_value_is_defined() {
        let seed = Signals::seed();
        let task_type = seed.get("task_type").unwrap();
        for value in &task_type.values {
            assert!(!value.description.is_empty(), "{} is undefined", value.name);
        }
        let body =
            Question::seed().body_for(&endpoint(Protocol::OpenaiDecisions), &asked(None, &["x"]));
        for choice in body["questions"][0]["choices"].as_array().unwrap() {
            assert_ne!(choice["description"], choice["value"], "{choice}");
        }
    }

    /// Understanding how something works and deciding how to change it are
    /// different tasks, so "how should we restructure this?" after "how does
    /// this work?" is a new plan task rather than a continuation of explore.
    #[test]
    fn explore_is_a_phase_of_its_own() {
        let task_type = Signals::seed()
            .get("task_type")
            .unwrap()
            .description
            .clone();
        let task_type = task_type.split_whitespace().collect::<Vec<_>>().join(" ");
        let phases = [
            "understanding how something works (explore)",
            "deciding how to change it (plan)",
            "building it (implement)",
            "testing it as an ask of its own (testing)",
        ];
        for phase in phases {
            assert!(task_type.contains(phase), "{phase}: {task_type}");
        }
    }

    /// The shared preamble is about any signal: it names none of the seed's
    /// values, so an organization that renames them inherits no stale text.
    #[test]
    fn the_shared_preamble_names_no_signal_value() {
        let words: std::collections::HashSet<&str> = DEFAULT_SYSTEM_TEMPLATE
            .split(|c: char| !(c.is_alphanumeric() || c == ':' || c == '-'))
            .collect();
        for signal in Signals::seed().iter() {
            for value in signal.value_names() {
                // An English word too ("use the other field"); as a label the
                // prompt would quote it.
                let named = if value == "other" {
                    DEFAULT_SYSTEM_TEMPLATE.contains("'other'")
                } else {
                    words.contains(value)
                };
                assert!(!named, "the preamble names {}'s `{value}`", signal.name);
            }
        }
    }

    /// A tie-break belongs to the signal it breaks ties for, and renders inside
    /// that signal's block whatever follows it.
    #[test]
    fn a_tie_break_stays_with_its_signal() {
        let system = Question::new(&with_domain(), None, None)
            .unwrap()
            .system_prompt()
            .to_string();
        let complexity = system.find("- complexity:").unwrap();
        let domain = system.find("- domain:").unwrap();
        let tie_break = system.find("Pick the LOWER one").unwrap();
        assert!(complexity < tie_break && tie_break < domain, "{system}");
    }

    /// The two OpenAI wires answer in text, under a strict schema; a fenced
    /// answer from a host that honours it loosely still reads.
    #[test]
    fn a_json_schema_answer_reads_from_either_openai_wire() {
        let question = Question::seed();
        let object = r#"{"task_type":"coding:explore","complexity":"routine"}"#;

        let chat = endpoint(Protocol::Chat);
        let body = question.body_for(&chat, &asked(None, &["how does X work"]));
        assert_eq!(body["response_format"]["json_schema"]["strict"], true);
        let schema = &body["response_format"]["json_schema"]["schema"];
        let properties: Vec<&String> = schema["properties"].as_object().unwrap().keys().collect();
        assert_eq!(
            properties,
            ["complexity", "task_type"],
            "the signals, and nothing else"
        );
        assert_eq!(schema["required"], json!(["task_type", "complexity"]));
        let response = json!({
            "choices": [{"message": {"content": format!("```json\n{object}\n```")}}],
            "usage": {"prompt_tokens": 900, "completion_tokens": 12, "total_tokens": 950},
        });
        let answer = chat.answer(&question, &response).unwrap();
        assert_eq!(answer.labels["task_type"], "coding:explore");
        assert_eq!(
            answer.usage.output_tokens, 50,
            "thinking counted from the total"
        );

        let responses = endpoint(Protocol::Responses);
        let body = question.body_for(&responses, &asked(None, &["how does X work"]));
        assert_eq!(body["text"]["format"]["type"], "json_schema");
        let response = json!({
            "output": [{"type": "reasoning"}, {"type": "message", "content": [
                {"type": "output_text", "text": object}
            ]}],
            "usage": {"input_tokens": 900, "output_tokens": 40},
        });
        assert_eq!(
            responses.answer(&question, &response).unwrap().labels["task_type"],
            "coding:explore"
        );
    }

    /// Anthropic's own API takes the model in the body and no
    /// `anthropic_version`; Bedrock the reverse.
    #[test]
    fn a_messages_body_names_its_model_where_bedrock_names_a_version() {
        let question = Question::seed();
        let context = asked(None, &["x"]);
        let messages = question.body_for(&endpoint(Protocol::Messages), &context);
        assert_eq!(messages["model"], "m");
        assert!(messages.get("anthropic_version").is_none());
        let invoke = question.body_for(&endpoint(Protocol::BedrockInvoke), &context);
        assert!(invoke.get("model").is_none());
        assert!(invoke.get("anthropic_version").is_some());
    }

    fn asked(repo: Option<&str>, texts: &[&str]) -> TurnContext {
        TurnContext {
            repo: repo.map(str::to_string),
            turns: texts
                .iter()
                .map(|text| Turn {
                    user_text: (*text).to_string(),
                    ..Turn::default()
                })
                .collect(),
        }
    }

    #[test]
    fn an_unknown_repo_keeps_the_prompt_shape() {
        assert!(user_prompt(&asked(None, &["x"])).starts_with("Session repo: unknown"));
    }

    #[test]
    fn the_prompt_asks_for_the_last_turn_only() {
        let prompt = user_prompt(&asked(Some("tuneloop-router"), &["earlier", "later"]));
        assert!(prompt.contains("Session repo: tuneloop-router"));
        assert!(prompt.contains("=== Turn 0 ===\n[User]: earlier"));
        assert!(prompt.contains("=== Turn 1 ===\n[User]: later"));
        assert!(prompt.ends_with("Classify the LAST turn only."));
    }

    #[test]
    fn a_tool_used_across_several_turns_is_counted_once_per_turn() {
        // `extractTurns` dedupes within a turn before counting, so the
        // cumulative line reads "turns in which this tool was used" rather than
        // total calls. Ranked by count, ties in first-use order.
        let mut context = asked(None, &["a", "b", "c"]);
        context.turns[0].tool_names = vec!["Read".into(), "Bash".into()];
        context.turns[1].tool_names = vec!["Read".into()];
        let prompt = user_prompt(&context);
        assert!(prompt.contains("[Cumulative tools: Read: 1, Bash: 1]"));
        assert!(prompt.contains("[Cumulative tools: Read: 2, Bash: 1]"));
    }

    #[test]
    fn chunks_concatenate_to_the_prompt() {
        // The chunking exists for caching and must not change a byte of what
        // the model reads -- the rendered prompt is what the evidence table
        // stores and what any comparison with the offline processor is made
        // against.
        let mut context = asked(Some("r"), &["a", "b", "c"]);
        context.turns[0].tool_names = vec!["Read".into()];
        context.turns[0].assistant_text = "looked".into();
        let joined = format!("{}{}", turn_chunks(&context).concat(), CLASSIFY_SUFFIX);
        assert_eq!(joined, user_prompt(&context));
    }

    #[test]
    fn chunks_for_n_turns_are_a_prefix_of_the_chunks_for_n_plus_one() {
        // The property the cache depends on: a later turn appends and never
        // rewrites, so everything before it can be read rather than re-sent.
        let mut context = asked(Some("r"), &["a", "b", "c", "d"]);
        context.turns[1].tool_names = vec!["Bash".into()];
        context.turns[2].assistant_text = "said".into();

        let all = turn_chunks(&context);
        for n in 1..=context.turns.len() {
            let mut shorter = context.clone();
            shorter.turns.truncate(n);
            assert_eq!(
                turn_chunks(&shorter),
                all[..n],
                "chunks for {n} turns diverge from the first {n} of the full set"
            );
        }
    }

    #[test]
    fn the_cache_breakpoint_sits_on_the_last_turn_not_the_instruction() {
        let body = invoke_body(&asked(None, &["a", "b"]));
        let content = body["messages"][0]["content"].as_array().unwrap();
        // Two turns plus the instruction.
        assert_eq!(content.len(), 3);
        assert!(content[0].get("cache_control").is_none());
        assert_eq!(content[1]["cache_control"]["type"], "ephemeral");
        assert_eq!(content[2]["text"], CLASSIFY_SUFFIX);
        assert!(content[2].get("cache_control").is_none());
    }

    #[test]
    fn the_schema_refuses_anything_outside_the_enum() {
        let body = invoke_body(&asked(None, &["x"]));
        assert_eq!(
            body["tools"][0]["input_schema"]["additionalProperties"],
            json!(false)
        );
    }

    #[test]
    fn the_prompt_states_the_two_rules_the_corpus_needed() {
        // Version 11's additions, both aimed at errors the shadow corpus
        // showed: `coding:explore` absorbing anything interrogative, and
        // harness machinery reading as real work.
        //
        // Phrases short enough to survive a rewrap, which is what asking for a
        // second field did to the paragraph this used to quote a full line of.
        //
        // The first is shared; the other two are `task_type`'s, so they live on
        // it and on its `other` value, and render in its block.
        let system = system_prompt();
        assert!(system.contains("classify the TASK, not the message"));
        assert!(system.contains("implementation is coding:implement"));
        assert!(system.contains("machinery with NO work in flight"));
        // Still not asked for, and so still not described: `steering` reaches
        // into the escalate-or-hold arithmetic rather than widening the config,
        // and `confidence` has no consumer. See the module doc.
        assert!(!system.contains("steering"));
        assert!(!system.contains("confidence"));
    }

    /// The second field, ported rather than written: `task_type` has no ground
    /// truth, so agreement with the offline processor is the only external
    /// check either label has, and a prompt that has drifted from
    /// `classify-turns.ts` quietly gives that up.
    #[test]
    fn the_prompt_asks_for_complexity_in_the_processors_own_terms() {
        let system = system_prompt();
        assert!(system.contains("- complexity:"));
        for (complexity, description) in crate::signal::SEED_COMPLEXITIES {
            assert!(
                system.contains(&format!("  - {complexity}: {description}")),
                "{complexity} is offered by the schema and undescribed in the prompt"
            );
        }
        // The tiebreak. Without it the middle two absorb the ends, and a
        // distribution with no `trivial` in it is a column nothing can be
        // routed on.
        assert!(system.contains("Pick the LOWER one"));
        // Carried forward with the type, not re-judged per turn: a follow-up
        // inside an open-ended task is not suddenly trivial because it is
        // short. This is the clause that keeps the two fields consistent
        // across a lineage, which is what a pin then holds -- stated once for
        // every signal now, rather than for the two the prompt used to name.
        assert!(system.contains("keeps every label of the in-flight task"));
    }

    #[test]
    fn the_invoke_body_follows_bedrocks_three_rules() {
        let body = invoke_body(&asked(None, &["x"]));
        assert_eq!(body["anthropic_version"], crate::bedrock::ANTHROPIC_VERSION);
        assert!(body.get("model").is_none(), "model moves into the URL");
        assert!(body.get("stream").is_none(), "stream moves into the URL");
    }

    #[test]
    fn the_tool_is_forced_so_the_answer_is_structured() {
        let body = invoke_body(&asked(None, &["x"]));
        assert_eq!(body["tool_choice"]["type"], "tool");
        assert_eq!(body["tool_choice"]["name"], TOOL_NAME);
        let properties = &body["tools"][0]["input_schema"]["properties"];
        let then_short = |values: Vec<&str>| {
            json!(values
                .into_iter()
                .chain([crate::signal::NOT_ENOUGH_DATA])
                .collect::<Vec<_>>())
        };
        assert_eq!(
            properties["task_type"]["enum"],
            then_short(crate::signal::SEED_TASK_TYPES.map(|(t, _)| t).to_vec())
        );
        assert_eq!(
            properties["complexity"]["enum"],
            then_short(crate::signal::SEED_COMPLEXITIES.map(|(c, _)| c).to_vec())
        );
        // Every field required, so a half-answer is a parse failure rather
        // than a label routed on a combination the model never gave.
        assert_eq!(
            body["tools"][0]["input_schema"]["required"],
            json!(["task_type", "complexity"])
        );
    }

    fn tool_response(task_type: &str) -> Value {
        labelled(task_type, "routine")
    }

    fn labelled(task_type: &str, complexity: &str) -> Value {
        json!({
            "content": [
                { "type": "text", "text": "" },
                {
                    "type": "tool_use",
                    "name": TOOL_NAME,
                    "input": { "task_type": task_type, "complexity": complexity },
                },
            ],
            "usage": { "input_tokens": 1200, "output_tokens": 9 },
        })
    }

    #[test]
    fn both_labels_are_read_out_of_the_tool_call() {
        assert_eq!(
            labels_of(&labelled("coding:debug", "substantial")),
            Ok(Labels::from([
                ("task_type".to_string(), "coding:debug".to_string()),
                ("complexity".to_string(), "substantial".to_string()),
            ]))
        );
    }

    #[test]
    fn an_off_enum_label_is_an_error_rather_than_other() {
        // Coercing to `other` would make a schema violation indistinguishable
        // from a legitimate `other`, which is the one thing that would make
        // this column untrustworthy without looking broken. The same reasoning
        // covers complexity, where the nearest legitimate value would be the
        // one a rule is most likely to read.
        assert_eq!(
            labels_of(&labelled("coding:refactor", "routine")),
            Err(ClassifyError::OffEnum {
                signal: "task_type".into(),
                value: "coding:refactor".into()
            })
        );
        assert_eq!(
            labels_of(&labelled("coding:debug", "moderate")),
            Err(ClassifyError::OffEnum {
                signal: "complexity".into(),
                value: "moderate".into()
            })
        );
    }

    /// One field is not half an answer. A turn labelled on `task_type` alone
    /// would route on a pair the model never gave, so it takes the same
    /// hold-the-lineage path an unreadable response takes.
    #[test]
    fn a_missing_field_is_an_error_rather_than_half_a_label() {
        let response = json!({
            "content": [
                { "type": "tool_use", "name": TOOL_NAME, "input": { "task_type": "coding:debug" } },
            ],
        });
        assert_eq!(labels_of(&response), Err(ClassifyError::NoToolCall));
    }

    #[test]
    fn a_response_with_no_tool_call_is_an_error() {
        let response = json!({ "content": [{ "type": "text", "text": "coding:plan" }] });
        assert_eq!(labels_of(&response), Err(ClassifyError::NoToolCall));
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

    // --- the prompt as data (signals.md §3, §4) ----------------------------

    /// §4's first safeguard, as an assertion rather than an intention: the
    /// shipped default renders exactly `data/classifier-system-prompt.txt`.
    ///
    /// A change to it is a change to every label from then on -- the
    /// fingerprint moves, and nothing in this suite says whether the labels
    /// moved with it. So it is made by editing the frozen copy on purpose,
    /// never as a side effect of tidying a sentence.
    #[test]
    fn the_default_prompt_is_the_frozen_one() {
        assert_eq!(
            system_prompt(),
            include_str!("../data/classifier-system-prompt.txt")
        );
    }

    #[test]
    #[ignore = "writes the frozen prompt; run by hand"]
    fn write_the_frozen_prompt() {
        std::fs::write(
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/data/classifier-system-prompt.txt"
            ),
            system_prompt(),
        )
        .unwrap();
    }

    /// The user half keeps its layout too, including where the instruction
    /// sits relative to the cache breakpoint.
    #[test]
    fn the_default_user_template_is_the_layout_it_replaced() {
        let context = asked(Some("acme/api"), &["plan it", "now implement"]);
        assert_eq!(
            user_prompt(&context),
            format!("{}{CLASSIFY_SUFFIX}", turn_chunks(&context).concat())
        );
    }

    /// A signal an organization adds reaches the model in both halves: the
    /// schema's enum, and the prompt's description of it. Adding one in the UI
    /// cannot leave the prompt stale.
    #[test]
    fn an_added_signal_is_in_the_schema_and_the_prompt() {
        let mut signals = Signals::seed();
        signals.0.push(Signal {
            name: "domain".into(),
            method: crate::signal::Method::Llm,
            description: "which product area".into(),
            values: ["billing", "search"]
                .map(|v| crate::signal::SignalValue {
                    name: v.into(),
                    description: String::new(),
                })
                .to_vec(),
        });
        signals.0.push(Signal {
            name: "repo".into(),
            method: crate::signal::Method::Header,
            description: "never in the prompt".into(),
            values: Vec::new(),
        });
        let question = Question::new(&signals, None, None).unwrap();
        let body = question.invoke_body(&asked(None, &["x"]));
        let schema = &body["tools"][0]["input_schema"];
        assert_eq!(
            schema["properties"]["domain"]["enum"],
            json!(["billing", "search", "not-enough-data"])
        );
        assert_eq!(
            schema["required"],
            json!(["task_type", "complexity", "domain"])
        );
        assert!(
            schema["properties"].get("repo").is_none(),
            "a header signal is read, never asked"
        );
        assert!(question
            .system_prompt()
            .contains("- domain: which product area\n  Values: billing, search"));
        assert!(!question.system_prompt().contains("never in the prompt"));
    }

    /// The reserved answer reaches the model on every path an `llm` signal
    /// does: the schema's enum, the prompt, a decision model's choices -- and
    /// it reads back as a label rather than an off-enum refusal.
    #[test]
    fn not_enough_data_is_asked_on_every_llm_signal() {
        use crate::signal::NOT_ENOUGH_DATA;
        let question = Question::seed();
        let body = question.invoke_body(&asked(None, &["review PR 85"]));
        let schema = &body["tools"][0]["input_schema"];
        for signal in ["task_type", "complexity"] {
            let values = schema["properties"][signal]["enum"].as_array().unwrap();
            assert_eq!(values.last(), Some(&json!(NOT_ENOUGH_DATA)), "{signal}");
        }

        // Described once, after every signal's own block, and with the
        // sentence that keeps it from absorbing whatever is merely ambiguous.
        let system = question.system_prompt();
        assert_eq!(system.matches(NOT_ENOUGH_DATA).count(), 1, "{system}");
        assert!(system.contains(NOT_ENOUGH_DATA_LINE), "{system}");
        assert!(NOT_ENOUGH_DATA_LINE.ends_with(NOT_ENOUGH_DATA_MEANING));
        assert!(NOT_ENOUGH_DATA_MEANING.ends_with("Don't use it when the words are enough."));

        assert_eq!(
            question.labels_of(&labelled("coding:review", NOT_ENOUGH_DATA)),
            Ok(Labels::from([
                ("task_type".to_string(), "coding:review".to_string()),
                ("complexity".to_string(), NOT_ENOUGH_DATA.to_string()),
            ]))
        );

        // A decision model has no system prompt: the choice carries the line.
        let decisions = question.body_for(
            &endpoint(Protocol::OpenaiDecisions),
            &asked(None, &["review PR 85"]),
        );
        for q in decisions["questions"].as_array().unwrap() {
            let last = q["choices"].as_array().unwrap().last().unwrap();
            assert_eq!(last["value"], json!(NOT_ENOUGH_DATA), "{q}");
            assert_eq!(last["description"], json!(NOT_ENOUGH_DATA_MEANING), "{q}");
        }
        let typesafe = question.body_for(
            &endpoint(Protocol::TypesafeDecisions),
            &asked(None, &["review PR 85"]),
        );
        assert_eq!(
            typesafe["questions"]["complexity"]["criteria"][NOT_ENOUGH_DATA],
            json!(NOT_ENOUGH_DATA_MEANING)
        );
    }

    /// The check that the enums are really gone rather than merely unused: an
    /// organization that deletes a seed value is asked, and read back, on the
    /// remainder -- and a value it defined is not an off-enum `parse` failure.
    #[test]
    fn an_edited_value_set_is_the_whole_authority() {
        let mut signals = Signals::seed();
        let task_type = &mut signals.0[0];
        task_type.values.retain(|v| v.name != "other");
        task_type.values.push(crate::signal::SignalValue {
            name: "coding:migration".into(),
            description: String::new(),
        });
        let question = Question::new(&signals, None, None).unwrap();
        assert_eq!(
            question.labels_of(&labelled("coding:migration", "routine")),
            Ok(Labels::from([
                ("task_type".to_string(), "coding:migration".to_string()),
                ("complexity".to_string(), "routine".to_string()),
            ]))
        );
        assert!(matches!(
            question.labels_of(&labelled("other", "routine")),
            Err(ClassifyError::OffEnum { .. })
        ));
        assert_ne!(
            question.fingerprint(),
            Question::seed().fingerprint(),
            "a different question must be told apart on the row"
        );
    }

    #[test]
    fn a_template_the_gateway_would_misuse_is_refused() {
        let seed = Signals::seed();
        let refuse = |system: Option<&str>, user: Option<&str>| {
            Question::new(&seed, system, user).expect_err("refused")
        };
        assert_eq!(
            refuse(None, Some("Classify it.")),
            TemplateError::Conversation(0)
        );
        assert_eq!(
            refuse(None, Some("{{conversation}} {{conversation}}")),
            TemplateError::Conversation(2)
        );
        assert!(matches!(
            refuse(Some("You classify turns."), None),
            TemplateError::NoSignals(ref names) if names == "task_type, complexity"
        ));
        assert!(matches!(
            refuse(Some("{{signals}} {{signal}}"), None),
            TemplateError::UnknownPlaceholder { ref placeholder, .. } if placeholder == "{{signal}}"
        ));
        assert!(matches!(
            refuse(None, Some("{{conversation}} for {{repo}}")),
            TemplateError::UnknownPlaceholder {
                template: "user_template",
                ..
            }
        ));
        // A placeholder in the wrong template is unknown there.
        assert!(matches!(
            refuse(Some("{{signals}} {{conversation}}"), None),
            TemplateError::UnknownPlaceholder {
                template: "system_prompt",
                ..
            }
        ));
        // With no llm signal there is nothing for `{{signals}}` to say.
        Question::new(&Signals(Vec::new()), Some("Say nothing."), None).expect("allowed");
    }

    /// Text around `{{conversation}}` lands either side of the turn chunks, and
    /// the cache breakpoint stays on the last turn -- the template cannot move
    /// it.
    #[test]
    fn a_hand_written_template_cannot_move_the_cache_breakpoint() {
        let question = Question::new(
            &Signals::seed(),
            None,
            Some("Conversation follows.\n{{conversation}}\nAnswer for the last one."),
        )
        .unwrap();
        let body = question.invoke_body(&asked(None, &["a", "b"]));
        let content = body["messages"][0]["content"].as_array().unwrap();
        assert_eq!(content.len(), 4);
        assert_eq!(content[0]["text"], "Conversation follows.\n");
        assert!(content[0].get("cache_control").is_none());
        assert_eq!(content[2]["cache_control"], json!({ "type": "ephemeral" }));
        assert_eq!(content[3]["text"], "\nAnswer for the last one.");
    }

    /// Two fields fit in 128 and eight do not; the budget grows with the
    /// schema and never drops below what two fields always had.
    #[test]
    fn max_tokens_is_derived_from_the_schema() {
        assert_eq!(Question::seed().max_tokens(), 128);
        let eight = Signals(
            (0..8)
                .map(|i| Signal {
                    name: format!("signal_number_{i}"),
                    method: crate::signal::Method::Llm,
                    description: String::new(),
                    values: vec![crate::signal::SignalValue {
                        name: "a-fairly-long-value-name-for-a-signal".into(),
                        description: String::new(),
                    }],
                })
                .collect(),
        );
        let question = Question::new(&eight, None, None).unwrap();
        assert!(question.max_tokens() > 300, "{}", question.max_tokens());
    }

    /// A provider as the classifier reaches it, compiled from `provider`
    /// through the real compiler: what a published snapshot would hold.
    fn compiled_classifier(provider: Value, model: &str) -> Resolved {
        let compiled = crate::compile::compile(serde_json::json!({ "providers": [provider] }))
            .expect("compiles")
            .document;
        let config = crate::config::Config::from_json(compiled).unwrap();
        let providers = config
            .clone()
            .resolve(&|_| Ok("sk-held".to_string()))
            .unwrap();
        config
            .registry(providers)
            .unwrap()
            .resolve_for_classifier(model)
            .unwrap()
    }

    const SEALED: &str = r#"{"kind": "api_key", "key": {"nonce": "00", "ciphertext": "00"}}"#;

    fn header<'a>(call: &'a Call, name: &str) -> Option<&'a str> {
        call.headers
            .iter()
            .find(|(present, _)| present.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// A custom provider's classifier call is sent as its requests are: the
    /// key in the header its author named, its fixed headers, and its model's
    /// body fields (review on PR #238).
    #[test]
    fn a_custom_classifier_is_called_with_its_providers_own_key_header_headers_and_body() {
        let resolved = compiled_classifier(
            serde_json::json!({
                "id": "gw",
                "type": "custom",
                "base_url": "https://gateway.example",
                "credential": serde_json::from_str::<Value>(SEALED).unwrap(),
                "auth_header": "x-company-key",
                "headers": {"x-team": "routing"},
                "wires": ["openai_responses"],
                "models": [{
                    "id": "luna",
                    "upstream_id": "gpt-6-luna",
                    "body": {"provider": {"order": ["openai"], "allow_fallbacks": false}},
                }],
            }),
            "gw/luna",
        );
        let endpoint = Endpoint::resolve(ClassifierKind::Llm, "gw/luna", &resolved).unwrap();
        let call = endpoint.call(&Question::seed(), &asked(None, &["plan the cache"]), 0);

        assert_eq!(header(&call, "x-company-key"), Some("sk-held"));
        assert_eq!(
            header(&call, "authorization"),
            None,
            "the key goes where its author said"
        );
        assert_eq!(call.secret_header.as_deref(), Some("x-company-key"));
        assert_eq!(header(&call, "x-team"), Some("routing"));
        let body: Value = serde_json::from_slice(&call.body).unwrap();
        assert_eq!(
            body["provider"],
            serde_json::json!({"order": ["openai"], "allow_fallbacks": false})
        );
        assert_eq!(
            body["model"], "gpt-6-luna",
            "the gateway's own fields are kept"
        );
    }

    /// A custom gateway that takes no key (a local LiteLLM with no master key)
    /// can classify, unauthenticated, as its requests are sent.
    #[test]
    fn a_custom_classifier_with_no_key_is_called_without_one() {
        let resolved = compiled_classifier(
            serde_json::json!({
                "id": "gw",
                "type": "custom",
                "base_url": "http://localhost:4000",
                "wires": ["openai_responses"],
                "models": ["gpt-6-luna"],
            }),
            "gw/gpt-6-luna",
        );
        let endpoint = Endpoint::resolve(ClassifierKind::Llm, "gw/gpt-6-luna", &resolved).unwrap();
        let call = endpoint.call(&Question::seed(), &asked(None, &["plan the cache"]), 0);
        assert_eq!(header(&call, "authorization"), None);
        assert_eq!(header(&call, "x-api-key"), None);
    }

    /// A catalog provider's call is what it was: exactly these headers, and
    /// none named secret.
    #[test]
    fn a_catalog_classifiers_call_carries_the_headers_it_always_did() {
        let resolved = compiled_classifier(
            serde_json::json!({
                "type": "anthropic-platform",
                "credential": serde_json::from_str::<Value>(SEALED).unwrap(),
                "models": ["claude-haiku-4-5"],
            }),
            "anthropic-platform/claude-haiku-4-5",
        );
        let endpoint = Endpoint::resolve(
            ClassifierKind::Llm,
            "anthropic-platform/claude-haiku-4-5",
            &resolved,
        )
        .unwrap();
        let call = endpoint.call(&Question::seed(), &asked(None, &["plan the cache"]), 0);
        let names: Vec<&str> = call.headers.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, ["content-type", "x-api-key", "anthropic-version"]);
        assert_eq!(call.secret_header, None);
    }

    #[test]
    fn antigravity_subagent_opening_briefing_is_extracted_as_an_ask() {
        let body = serde_json::json!({
            "systemInstruction": {
                "parts": [{"text": "<user_information>\nConversation ID: sub-1\n</user_information>"}]
            },
            "contents": [{
                "role": "user",
                "parts": [{
                    "text": "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:56Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Audit the payment migrations\n</SYSTEM_MESSAGE>"
                }]
            }]
        });
        let extracted = extract_so_far(Wire::GeminiGenerateContent, |_| None, &body)
            .expect("subagent opening briefing extracts as an ask");
        assert_eq!(extracted.turns.len(), 1);
        assert_eq!(extracted.turns[0].user_text, "Audit the payment migrations");
    }
}
