//! What a model declines to serve, and what a request is asking for.
//!
//! Every upstream 400 the cluster returned in a 24-hour window — all 21 — was a
//! tier target refusing a feature the request carried, and every one of them was
//! on the cheapest tier. The tier list names models as interchangeable options
//! and nothing asked whether the chosen one could serve the body. This module is
//! that question, split in two halves: [`Capabilities`] is what a model config
//! declares it will not do, and [`Demands`] is what one request needs.
//!
//! ## Polarity, and there is one rule
//!
//! `None` means **nothing was declared**, which is permissive. Only an explicit
//! `Some(false)` ever removes a model from consideration. So a model entry with
//! no capability fields behaves exactly as it did before this module existed,
//! and the config annotates *restrictions* rather than models.
//!
//! The accepted cost is that this fails open: a newly added model with an
//! undeclared restriction gets a 400 until someone writes the flag down. That is
//! the right trade while one model is annotated. LiteLLM's answer once it is not
//! is a pattern→capability layer so a *family* is declared once; when a second
//! and third model need the same three lines, build that instead of copying rows.
//!
//! This is deliberately unlike LiteLLM, whose polarity is inconsistent enough to
//! be its own bug surface: `_supports_factory` fails closed, its
//! `_is_explicitly_disabled_factory` twin fails open, and one flag
//! (`supports_none_reasoning_effort`) is opt-out on OpenAI and opt-in on Azure.
//!
//! ## `output_config` is two slots, not one
//!
//! The field carries `effort` (reasoning) and `format` (structured output), and
//! on `claude-haiku-4-5` they behave *oppositely*: of the captured corpus, every
//! body carrying `effort` was refused and the one carrying `format` alone was
//! served. They are separate capabilities here for that reason, and a remedy
//! that removes one must leave the other in place — the `format` bodies are
//! Claude Code's conversation-title calls, which [`crate::turn`] already reads
//! and which the routing rules deliberately send to the cheapest tier.

use serde::Deserialize;
use serde_json::{json, Value};

use crate::config::Wire;
use crate::translate::Effort;

/// The beta that asks an Anthropic model for its 1M-token context window.
///
/// Claude Code attaches this to *every* request in a session started against a
/// `[1m]`-suffixed model id, whatever the conversation actually weighs — the
/// suffix is a client-side budgeting label, decided once when the session opens
/// and never revisited. A trivial first turn therefore carries it too, which is
/// why the header and the request's real size are unrelated facts and the
/// second cannot be used to infer the first.
pub const LONG_CONTEXT_BETA: &str = "context-1m-2025-08-07";

/// The window [`LONG_CONTEXT_BETA`] asks for.
const LONG_CONTEXT_WINDOW: u64 = 1_000_000;

/// What a model will not do, as its config declares it.
///
/// Field names are LiteLLM's. Not because their data is authoritative — their
/// entry for `claude-haiku-4-5` omits two of the three flags that actually
/// matter here — but because a gateway chained in front of or behind one should
/// not invent a second vocabulary for the same facts, which is the same reason
/// [`Effort::from_thinking_budget`] buckets on their thresholds.
///
/// `supports_effort` is the exception, and named for what it gates rather than
/// for where the wire puts it. It was `supports_output_config`, which read as
/// though it governed the whole container and so invited the reading that
/// declining it would take `format` down with `effort` — the one thing it
/// must not do. The rest of this file already says `effort`: [`Effort`],
/// [`Demands::effort`], [`Unmet::EffortUnsupported`].
///
/// Serialized with every absent field omitted, never written as `null`: the
/// provider-type compiler writes these into a snapshot, and there absence is
/// the permissive claim while an explicit value is a restriction.
#[derive(Debug, Clone, Default, Deserialize, serde::Serialize, PartialEq, Eq)]
pub struct Capabilities {
    /// `thinking: {"type": "adaptive"}`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_adaptive_thinking: Option<bool>,
    /// The `effort` slot of `output_config`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_effort: Option<bool>,
    /// The `format` slot of `output_config`. Orthogonal to the one above, and
    /// LiteLLM's map holds both counterexamples: their `claude-haiku-4-5` takes
    /// `format` and not `effort`, their `claude-sonnet-5` the reverse.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_native_structured_output: Option<bool>,
    /// A `role: "system"` message after the conversation has started.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_mid_conversation_system: Option<bool>,
    /// A search tool the provider runs itself: Responses' `type: web_search`,
    /// or Anthropic's server tool `type: web_search_<date>`. Codex declares
    /// the first on every request; Bedrock's GPT models refuse the request
    /// outright: "web search is not supported for this request". Claude Code
    /// sends the second for its WebSearch tool. Absent, a translated request
    /// carries the search across as the target wire's own -- so a host on the
    /// translated path that cannot search has to say so here, or the tool it
    /// is sent turns a quiet answer into a 400. Chat completions has no hosted
    /// search, and there the tool is dropped whatever this says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_hosted_search: Option<bool>,
    /// The `max_uses` cap on Anthropic's web search server tool.
    ///
    /// Meta's Messages endpoint runs the search and refuses the cap -- "web_search
    /// field `max_uses` is not supported" -- which Claude Code sets to 8 on every
    /// WebSearch call. Declined, the cap is taken off and the search kept: it
    /// bounds how many searches one request may run, and says nothing about what
    /// to search for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_web_search_max_uses: Option<bool>,
    /// An image among the conversation's content: a Messages `image` block, in
    /// a turn or inside a `tool_result`, or a Responses `input_image`.
    ///
    /// GLM 5.3 is text-only, and z.ai takes an image without an error and
    /// answers as though it saw one (2026-10-28): Responses dropped it and said
    /// there was no image, Messages called a solid red square green. Claude
    /// Code puts a screenshot in front of the model whenever its Read tool
    /// opens one, so a routed session that meets an image has to leave such a
    /// model, and there is nothing to send it instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_vision: Option<bool>,
    /// Which rungs the `effort` slot accepts, when it accepts any.
    ///
    /// A set rather than the five booleans LiteLLM spells this with, because
    /// they superseded those with a list of their own once it was clear the
    /// booleans could not say "medium but not max" without five more of them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort_levels: Option<Vec<Effort>>,
    /// How much conversation this model can hold, in tokens.
    ///
    /// The one field here that is a number rather than a boolean, and it asks
    /// the same question: what will this model decline to serve. Haiku 4.5 is
    /// 200K and has no 1M variant, so a session past that routed to t1 is a
    /// guaranteed upstream 400.
    ///
    /// **Absent is unbounded**, which is the module's one polarity rule applied
    /// to a number -- and context-windows.md §5 records it as a decision rather
    /// than a default, because it is precisely LiteLLM's fail-open
    /// (`router.py:11813`, an unmapped model treated as having no limit) that
    /// this file's doc criticises them for. It is taken knowingly: the config
    /// annotates restrictions, a wrong `Some` is unrecoverable in the direction
    /// §2 cares about, and today exactly one model in the ladder has a window
    /// smaller than the rest.
    ///
    /// The name is LiteLLM's, like the rest of these. Note that the comparison
    /// is not: [`Capabilities::unmet`] reserves the answer out of this number,
    /// because Anthropic's window covers input and output together.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    /// The decision API that answers for this model, when one does: a typed
    /// choice among supplied values rather than generated text. What a
    /// `kind: decision` classifier calls (see [`DecisionApi`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decisions: Option<DecisionApi>,
    /// Whether this model serves traffic at all. `false` is a decision-only
    /// model -- TypeSafe's Jev has no chat endpoint -- which can answer the
    /// classifier and nothing else: no tier, alias, `/v1/models` entry or
    /// named request reaches it. Absent is the ordinary model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serves_traffic: Option<bool>,
    /// Whether the host checks the signature on a `thinking` block it is sent.
    ///
    /// Anthropic verifies every one, so a conversation that passed through a
    /// non-Claude model carries blocks it would 400 on, and the gateway strips
    /// them before an Anthropic-format upstream sees them. `false` is a host
    /// measured not to verify -- OpenCode Go -- whose non-Claude models then
    /// get their own earlier reasoning back rather than losing it every turn.
    /// Absent strips, which is what every snapshot published before this field
    /// existed does, and is safe for a Claude model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verifies_thinking_signatures: Option<bool>,
}

/// Which decision API a model is reached through. Both take a context and a
/// set of named questions and answer each with a supplied value and its
/// probability; they differ in spelling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionApi {
    /// OpenAI's `POST /v1/decisions` (beta, 2026-10-06): `input` and a list of
    /// `predicate` / `choice` / `score` questions.
    Openai,
    /// TypeSafe's `POST /v1/systemone` (2026-09-15): `state` and a map of
    /// `noul` / `choice` / `score` questions.
    Typesafe,
}

impl Capabilities {
    /// These declarations, with every field `over` states replacing this one's.
    ///
    /// Field by field rather than wholesale: a provider type's catalog entry
    /// that restricts one thing about a model -- Bedrock declining native
    /// structured output -- must not erase what the shared declaration says
    /// about everything else, or the override would quietly lift a restriction
    /// it never mentioned.
    pub fn overlaid(&self, over: &Capabilities) -> Capabilities {
        Capabilities {
            supports_adaptive_thinking: over
                .supports_adaptive_thinking
                .or(self.supports_adaptive_thinking),
            supports_effort: over.supports_effort.or(self.supports_effort),
            supports_native_structured_output: over
                .supports_native_structured_output
                .or(self.supports_native_structured_output),
            supports_mid_conversation_system: over
                .supports_mid_conversation_system
                .or(self.supports_mid_conversation_system),
            supports_hosted_search: over.supports_hosted_search.or(self.supports_hosted_search),
            supports_web_search_max_uses: over
                .supports_web_search_max_uses
                .or(self.supports_web_search_max_uses),
            supports_vision: over.supports_vision.or(self.supports_vision),
            reasoning_effort_levels: over
                .reasoning_effort_levels
                .clone()
                .or_else(|| self.reasoning_effort_levels.clone()),
            max_input_tokens: over.max_input_tokens.or(self.max_input_tokens),
            decisions: over.decisions.or(self.decisions),
            serves_traffic: over.serves_traffic.or(self.serves_traffic),
            verifies_thinking_signatures: over
                .verifies_thinking_signatures
                .or(self.verifies_thinking_signatures),
        }
    }
}

/// What one request needs of whatever serves it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Demands {
    pub adaptive_thinking: bool,
    /// From `output_config.effort`. `None` covers both "absent" and a label we
    /// do not know, and the second is deliberate: an unrecognised rung is not
    /// evidence that the model refuses it.
    pub effort: Option<Effort>,
    /// `output_config.format` is present.
    pub structured_output: bool,
    /// A `system` message after the leading run.
    pub mid_conversation_system: bool,
    /// A provider-run search tool among `tools`, on either wire.
    pub hosted_search: bool,
    /// One of those carries a `max_uses` cap.
    pub web_search_max_uses: bool,
    /// An image among the conversation's content, on either wire.
    pub image_input: bool,
    /// One of those sits between an assistant `tool_use` and the `tool_result`
    /// answering it, where converting it to a user turn would separate the two.
    ///
    /// No captured body has this shape -- every mid-conversation `system` in the
    /// corpus is preceded by a `user` turn and followed by an `assistant` one --
    /// so rather than port LiteLLM's reordering for a case we have never seen,
    /// this refuses the remedy and lets the request escalate a tier. Handling
    /// the shape we have and declining the shape we have not is the honest
    /// trade; a silently mis-ordered body would be the other kind of bug.
    pub system_splits_a_tool_pair: bool,
    /// `max_tokens`, because a legacy thinking budget has to fit inside it —
    /// and because the answer it asks for has to fit in the window beside the
    /// conversation. See [`Demands::output_reserve`].
    pub max_tokens: Option<u64>,
    /// How large the conversation is, in tokens.
    ///
    /// Not read from the body, which is why it is not set by [`Demands::of`]:
    /// the authoritative number is the **previous turn's provider-reported
    /// usage**, carried on this lineage's pin, and the request body can only
    /// give a floor. The caller raises this with
    /// [`Demands::sized_at_least`] for each signal it has; zero is a request
    /// nothing has measured, which every window holds.
    ///
    /// context-windows.md §4 is why this is not an estimate. Both reference
    /// gateways re-derive size from the raw body on every call and never look
    /// at what the provider reported — LiteLLM counts Claude 3+ with an OpenAI
    /// BPE, and Weave runs two different divisors because each was tuned to fix
    /// an opposite production incident. The usage is exact and already in hand.
    pub context_tokens: u64,
}

/// One thing a model was asked for and does not do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unmet {
    AdaptiveThinking,
    /// The `effort` slot at all.
    EffortUnsupported,
    /// The slot, but not at this rung.
    EffortLevel(Effort),
    StructuredOutput,
    MidConversationSystem,
    HostedSearch,
    WebSearchMaxUses,
    ImageInput,
    /// The conversation does not fit, with the answer reserved for.
    ///
    /// Carries both numbers because this is the one gap whose severity is a
    /// matter of degree: "over by 4K" and "over by 800K" want different things
    /// from whoever reads the log line, and neither is recoverable from the
    /// variant alone.
    ContextWindow {
        needs: u64,
        window: u64,
    },
}

impl Demands {
    /// Read a request body.
    ///
    /// Takes the parsed `Value` rather than bytes because the only caller that
    /// needs this has already paid for the parse — `route_auto` states the
    /// accepted cost as one parse per routed request and reads it three times
    /// over; this is the fourth reader, not a fifth parse.
    pub fn of(body: &Value) -> Self {
        let output_config = body.get("output_config");
        let gen_config = body
            .get("generationConfig")
            .or_else(|| body.get("generation_config"));
        let gemini_structured = gen_config.is_some_and(|gc| {
            gc.get("responseSchema").is_some()
                || gc.get("response_schema").is_some()
                || gc.get("responseJsonSchema").is_some()
                || gc.get("response_json_schema").is_some()
                || gc
                    .get("responseMimeType")
                    .or_else(|| gc.get("response_mime_type"))
                    .and_then(Value::as_str)
                    == Some("application/json")
        });
        let gemini_effort = crate::gemini::effort_from_gemini(body);
        Demands {
            adaptive_thinking: body
                .get("thinking")
                .and_then(|thinking| thinking.get("type"))
                .and_then(Value::as_str)
                == Some("adaptive"),
            effort: output_config
                .and_then(|config| config.get("effort"))
                .and_then(Value::as_str)
                .and_then(Effort::from_label)
                .or(gemini_effort),
            structured_output: output_config
                .and_then(|config| config.get("format"))
                .is_some()
                || gemini_structured,
            mid_conversation_system: mid_conversation_system(body),
            hosted_search: body
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|t| is_hosted_search(t) || crate::gemini::tool_has_google_search(t))
                }),
            web_search_max_uses: body
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|tool| is_hosted_search(tool) && tool.get("max_uses").is_some())
                }),
            image_input: carries_an_image(body) || crate::gemini::contents_carry_image(body),
            system_splits_a_tool_pair: system_splits_a_tool_pair(body),
            max_tokens: body.get("max_tokens").and_then(Value::as_u64).or_else(|| {
                gen_config.and_then(|gc| {
                    gc.get("maxOutputTokens")
                        .or_else(|| gc.get("max_output_tokens"))
                        .and_then(Value::as_u64)
                })
            }),
            // Not in the body. See the field.
            context_tokens: 0,
        }
    }

    /// Record a measurement of how big this conversation is.
    ///
    /// **Raises, never lowers**, so the order the signals arrive in cannot
    /// change the answer and a caller cannot undo a larger measurement with a
    /// smaller one. §4's two signals are a provider-reported usage and a
    /// byte-count floor, and taking the max of whatever is in hand is the
    /// conservative direction: over-measuring costs a tier, under-measuring
    /// costs the upstream 400 this whole feature exists to avoid.
    pub fn sized_at_least(&mut self, tokens: u64) {
        self.context_tokens = self.context_tokens.max(tokens);
    }

    /// How much of the window has to be left for the answer.
    ///
    /// Weave's `max(8_000, requested max_tokens)`, and derived rather than
    /// stored so it cannot drift from the `max_tokens` sitting beside it.
    /// LiteLLM reserves nothing at all (`router.py:11947`), which is a genuine
    /// bug rather than a simplification: Claude Code sends large `max_tokens`,
    /// so a conversation 30K under a 200K window still does not fit.
    ///
    /// This reserve **is** the safety margin. There is no separate percentage
    /// buffer on top of it.
    pub fn output_reserve(&self) -> u64 {
        self.max_tokens.unwrap_or(0).max(DEFAULT_OUTPUT_RESERVE)
    }
}

/// What to leave for an answer when the request did not say.
///
/// Weave's number. A request naming no `max_tokens` still gets one from the
/// provider's own default, so reserving zero would put the boundary in a place
/// no real request sits at.
const DEFAULT_OUTPUT_RESERVE: u64 = 8_000;

/// A conversation's size in tokens, from the size of the body carrying it.
///
/// Weave's divisor (`features.go`), and carried here with its known
/// imprecision: it over-counts base64 thought-signatures and under-counts a
/// dense body — the two production incidents that left that file running ÷6 and
/// ÷4 in different places. It is a **floor**, used where nothing better exists:
/// the first turn of a lineage, or one whose pin holds no measurement yet.
/// Everywhere else §4's provider-reported usage is larger and wins.
pub fn tokens_from_bytes(len: usize) -> u64 {
    (len as u64) / 4
}

/// Whether a `system` entry sits between an assistant `tool_use` and the
/// `tool_result` that answers it.
fn system_splits_a_tool_pair(body: &Value) -> bool {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };
    let has_block = |message: &Value, kind: &str| {
        message
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks
                    .iter()
                    .any(|block| block.get("type").and_then(Value::as_str) == Some(kind))
            })
    };
    messages.windows(3).any(|window| {
        window[1].get("role").and_then(Value::as_str) == Some("system")
            && has_block(&window[0], "tool_use")
            && has_block(&window[2], "tool_result")
    })
}

/// Whether `"system"` appears anywhere as a JSON string *value*.
///
/// A `role: "system"` message cannot be written without it. The top-level
/// `system` key, which every Claude Code body has, is told apart by what follows
/// it: a key is followed by `:`. A `"system"` inside some other string is
/// escaped as `\"system\"`, so its closing quote is not adjacent and it does not
/// match. Any other `"system"` value -- a tool argument, say -- is a false hit,
/// which costs a parse and nothing else.
fn has_system_value(body: &[u8]) -> bool {
    const NEEDLE: &[u8] = b"\"system\"";
    memchr::memmem::find_iter(body, NEEDLE).any(|at| {
        body[at + NEEDLE.len()..]
            .iter()
            .find(|byte| !byte.is_ascii_whitespace())
            != Some(&b':')
    })
}

/// Whether an image is among the conversation's content, on either wire.
///
/// Messages puts one in a turn's content as an `image` block, or inside a
/// `tool_result`, which is where Claude Code's Read tool returns a screenshot.
/// Responses puts one in a message's content as `input_image`, or in a
/// `function_call_output`'s `output` list. Read at those places and nowhere
/// else: a tool call's arguments are the model's own JSON, and can say
/// `"type": "image"` about anything.
fn carries_an_image(body: &Value) -> bool {
    fn blocks(list: Option<&Value>) -> impl Iterator<Item = &Value> {
        list.and_then(Value::as_array).into_iter().flatten()
    }
    fn kind(block: &Value) -> Option<&str> {
        block.get("type").and_then(Value::as_str)
    }
    let is_image = |block: &Value| matches!(kind(block), Some("image" | "input_image"));
    ["messages", "input"]
        .into_iter()
        .flat_map(|key| blocks(body.get(key)))
        .flat_map(|entry| blocks(entry.get("content")).chain(blocks(entry.get("output"))))
        .any(|block| {
            is_image(block)
                || (kind(block) == Some("tool_result")
                    && blocks(block.get("content")).any(is_image))
        })
}

/// Whether a `system` message appears after the conversation has started.
///
/// The leading run is skipped, and the distinction is not pedantry: a *leading*
/// system entry is rejected by every model and has to be hoisted into the
/// top-level `system` field, which is a different problem with a different fix.
/// What is at issue here is one arriving mid-conversation, which some models
/// take in place and others refuse. Claude Code emits exactly that shape — its
/// bodies open with a `user` message and put the expansion after it.
fn mid_conversation_system(body: &Value) -> bool {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };
    messages
        .iter()
        .map(|message| message.get("role").and_then(Value::as_str))
        .skip_while(|role| *role == Some("system"))
        .any(|role| role == Some("system"))
}

impl Capabilities {
    /// Everything this request asks for that this model declines.
    ///
    /// Empty means it serves the body as sent. The list is not truncated at the
    /// first finding on purpose: the upstream reports whichever incompatibility
    /// it validated first, so a body that carries three of these comes back
    /// naming one, and fixing only what the error said earns a new error.
    pub fn unmet(&self, demands: &Demands) -> Vec<Unmet> {
        let declines = |flag: Option<bool>| flag == Some(false);
        let mut unmet = Vec::new();

        if demands.adaptive_thinking && declines(self.supports_adaptive_thinking) {
            unmet.push(Unmet::AdaptiveThinking);
        }

        if let Some(effort) = demands.effort {
            if declines(self.supports_effort) {
                unmet.push(Unmet::EffortUnsupported);
            } else if let Some(levels) = &self.reasoning_effort_levels {
                // An empty list is a declaration that no rung is accepted, not
                // an absent one -- `None` is how "not declared" is said here.
                if !levels.contains(&effort) {
                    unmet.push(Unmet::EffortLevel(effort));
                }
            }
        }

        if demands.structured_output && declines(self.supports_native_structured_output) {
            unmet.push(Unmet::StructuredOutput);
        }

        if demands.mid_conversation_system && declines(self.supports_mid_conversation_system) {
            unmet.push(Unmet::MidConversationSystem);
        }

        if demands.hosted_search && declines(self.supports_hosted_search) {
            unmet.push(Unmet::HostedSearch);
        } else if demands.web_search_max_uses && declines(self.supports_web_search_max_uses) {
            unmet.push(Unmet::WebSearchMaxUses);
        }

        if demands.image_input && declines(self.supports_vision) {
            unmet.push(Unmet::ImageInput);
        }

        // The window, with the answer reserved out of it. `max_input_tokens` is
        // LiteLLM's name for the number and deliberately not their comparison:
        // theirs is `input_tokens > max_input_tokens`, which lets a request
        // through that fits only if the model says nothing back.
        if let Some(window) = self.max_input_tokens {
            let needs = demands
                .context_tokens
                .saturating_add(demands.output_reserve());
            if needs > window {
                unmet.push(Unmet::ContextWindow { needs, window });
            }
        }

        unmet
    }

    /// Whether anything is declared here at all.
    ///
    /// A model that declares nothing cannot refuse anything, so a caller can
    /// skip building [`Demands`] for it entirely — which is what keeps the
    /// request path for every un-annotated model exactly as cheap as it was.
    pub fn declares_nothing(&self) -> bool {
        Capabilities {
            decisions: None,
            serves_traffic: None,
            verifies_thinking_signatures: None,
            ..self.clone()
        } == Capabilities::default()
    }

    /// Whether this is a decision-only model, which no traffic may reach.
    pub fn decision_only(&self) -> bool {
        self.serves_traffic == Some(false)
    }

    /// Whether a remedy might change `body` for this model, from a byte scan.
    ///
    /// The gate in front of the parse. Remedies run on every request now, named
    /// ones included, and named traffic is the verbatim relay: a parse there has
    /// to be bought by something the body actually asks for, not by the model
    /// merely having declared a restriction. So the scan looks for the words a
    /// remediable demand cannot be spelled without -- `"adaptive"`, an
    /// `"effort"` key, `"system"` as a value -- and only a hit pays for the
    /// parse.
    ///
    /// **It over-approximates and never misses.** A false hit costs one parse,
    /// after which [`Capabilities::plan`] finds nothing and the original bytes
    /// go upstream. A miss forwards a body the model is declared to refuse.
    /// Gaps with no remedy are not scanned for at all: their plan is `None`, and
    /// a `None` plan sends the client's bytes, so parsing for them buys nothing.
    pub fn may_need_remedy(&self, body: &[u8]) -> bool {
        let declines = |flag: Option<bool>| flag == Some(false);
        (declines(self.supports_adaptive_thinking)
            && memchr::memmem::find(body, b"\"adaptive\"").is_some())
            || ((declines(self.supports_effort) || self.reasoning_effort_levels.is_some())
                && (memchr::memmem::find(body, b"\"effort\"").is_some()
                    || memchr::memmem::find(body, b"thinkingLevel").is_some()
                    || memchr::memmem::find(body, b"thinking_level").is_some()))
            || (declines(self.supports_mid_conversation_system) && has_system_value(body))
            || (declines(self.supports_hosted_search)
                && (memchr::memmem::find(body, b"web_search").is_some()
                    || memchr::memmem::find(body, b"googleSearch").is_some()
                    || memchr::memmem::find(body, b"google_search").is_some()))
            || (declines(self.supports_web_search_max_uses)
                && memchr::memmem::find(body, b"\"max_uses\"").is_some())
    }

    /// Move an OpenAI-shaped effort to a rung this model declares, on a body
    /// in `wire`. Returns the remedy's record entry when it moved.
    ///
    /// The Anthropic remedies above read only Anthropic's vocabulary. So the
    /// ladder is applied here to a body on an OpenAI wire: Codex's own, relayed
    /// natively (z.ai's GLM 400s on its default `medium`), and one translated
    /// onto it, which states its effort only once translated (pi's thinking
    /// budget becomes `reasoning_effort: xhigh`, which Gemini refuses with
    /// "Valid values are: high, low, medium, minimal, none"). That list is the
    /// API's, not the model's: Flash takes no `minimal` and Pro no `none`,
    /// which is why each declares its own ladder. The rung is written as the
    /// list names it, `max` included, since that list is the host's vocabulary
    /// and not OpenAI's.
    pub fn clamp_openai_effort(&self, body: &mut Value, wire: Wire) -> Option<String> {
        let levels = self.reasoning_effort_levels.as_ref()?;
        let slot = match wire {
            Wire::OpenaiChatCompletions => body.get_mut("reasoning_effort")?,
            Wire::OpenaiResponses => body.get_mut("reasoning")?.get_mut("effort")?,
            Wire::AnthropicMessages | Wire::GeminiGenerateContent => return None,
        };
        let wanted = Effort::from_label(slot.as_str()?)?;
        if levels.contains(&wanted) {
            return None;
        }
        let label = self.rung_for(wanted)?.as_str();
        *slot = Value::String(label.to_string());
        Some(format!("clamp_effort:{label}"))
    }

    /// Move a Gemini `generationConfig.thinkingConfig.thinkingLevel` to a rung
    /// this model declares, and strip `googleSearch` if hosted search is
    /// declined.
    pub fn remedy_gemini(&self, body: &mut Value) -> Vec<String> {
        let mut applied = Vec::new();
        if self.supports_hosted_search == Some(false) {
            if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
                let before = tools.len();
                tools.retain(|tool| {
                    if let Some(obj) = tool.as_object() {
                        let only_search = crate::gemini::tool_has_google_search(tool)
                            && obj.get("functionDeclarations").is_none()
                            && obj.get("function_declarations").is_none();
                        !only_search
                    } else {
                        true
                    }
                });
                for tool in tools.iter_mut() {
                    if let Some(obj) = tool.as_object_mut() {
                        for key in [
                            "googleSearch",
                            "google_search",
                            "googleSearchRetrieval",
                            "google_search_retrieval",
                        ] {
                            if obj.remove(key).is_some()
                                && !applied.iter().any(|a| a == "drop_hosted_search")
                            {
                                applied.push("drop_hosted_search".to_string());
                            }
                        }
                    }
                }
                if tools.len() < before && !applied.iter().any(|a| a == "drop_hosted_search") {
                    applied.push("drop_hosted_search".to_string());
                }
            }
        }
        if let Some(levels) = &self.reasoning_effort_levels {
            let gc_key = if body.get("generationConfig").is_some() {
                "generationConfig"
            } else {
                "generation_config"
            };
            let tc = body.get_mut(gc_key).and_then(|gc| {
                let tc_key = if gc.get("thinkingConfig").is_some() {
                    "thinkingConfig"
                } else {
                    "thinking_config"
                };
                gc.get_mut(tc_key)
            });
            if let Some(tc) = tc {
                let key = if tc.get("thinkingLevel").is_some() {
                    Some("thinkingLevel")
                } else if tc.get("thinking_level").is_some() {
                    Some("thinking_level")
                } else {
                    None
                };
                if let Some(key) = key {
                    if let Some(wanted) = tc
                        .get(key)
                        .and_then(Value::as_str)
                        .and_then(crate::gemini::effort_from_thinking_level)
                    {
                        if !levels.contains(&wanted) {
                            if let Some(rung) = self.rung_for(wanted) {
                                tc[key] =
                                    Value::String(crate::gemini::thinking_level_for(rung).into());
                                applied.push(format!("clamp_effort:{}", rung.as_str()));
                            }
                        }
                    }
                }
            }
        }
        applied
    }

    /// Whether [`LONG_CONTEXT_BETA`] must come off before this model sees it.
    ///
    /// Derived from `max_input_tokens` rather than stored beside it, for the
    /// same reason [`Demands::output_reserve`] is: a second field saying "and
    /// also not 1M" is a field that can disagree with the window sitting next
    /// to it, and the disagreement would be invisible until an upstream 400.
    /// The window *is* the answer — a model that tops out below 1M cannot
    /// honour a beta that asks for 1M.
    ///
    /// Absent is unbounded, this file's one polarity rule, so an un-annotated
    /// model keeps the header and nothing changes for it. Today that is every
    /// model in the ladder except Haiku 4.5, which is also the only one that
    /// has ever been refused for it.
    ///
    /// Note the two halves compose and neither is redundant. A conversation
    /// that *fits* 200K is served on Haiku with the beta removed, which is what
    /// this predicate does. One that does not fit raises
    /// [`Unmet::ContextWindow`], which has no remedy and takes Haiku out of the
    /// running before this is ever reached — so there is no path that strips
    /// its way into an oversized prompt.
    pub fn declines_long_context(&self) -> bool {
        self.max_input_tokens
            .is_some_and(|window| window < LONG_CONTEXT_WINDOW)
    }

    /// Whether this model serves the request exactly as sent.
    pub fn serves(&self, demands: &Demands) -> bool {
        self.unmet(demands).is_empty()
    }

    /// What it would take for this model to serve the request.
    ///
    /// `Some(empty)` is "as sent". `Some(remedies)` is "after these". `None` is
    /// a gap with no remedy, which is what makes the model ineligible.
    ///
    /// **A remedy is a property of the gap, not of the model.** The config says
    /// only what a model will not do; what to do about each refusal is decided
    /// here, once, for every model that refuses the same thing.
    pub fn plan(&self, demands: &Demands) -> Option<Plan> {
        let unmet = self.unmet(demands);
        if unmet.is_empty() {
            return Some(Plan::default());
        }

        let mut remedies = Vec::new();
        // Both reasoning gaps end in the same rewrite, so they are collected and
        // emitted once: a body carrying adaptive thinking *and* an effort would
        // otherwise get two conflicting `thinking` blocks written over each
        // other, and which one survived would depend on iteration order.
        let mut restate_reasoning = false;

        for gap in unmet {
            match gap {
                Unmet::AdaptiveThinking | Unmet::EffortUnsupported => restate_reasoning = true,
                Unmet::EffortLevel(wanted) => {
                    // Move the rung rather than abandon the vocabulary. This
                    // keeps adaptive thinking *and* `output_config.format`,
                    // which the fold below gives up -- so it is tried first
                    // wherever the model takes the slot at all.
                    remedies.push(Remedy::ClampEffort(self.rung_for(wanted)?));
                }
                Unmet::MidConversationSystem => {
                    if demands.system_splits_a_tool_pair {
                        return None;
                    }
                    remedies.push(Remedy::SystemAsUserTurn);
                }
                // The provider runs the tool, so a host without one cannot be
                // handed it; the model answers without searching, as it does on
                // a chat-completions model, where the tool has no equivalent.
                Unmet::HostedSearch => remedies.push(Remedy::DropHostedSearch),
                Unmet::WebSearchMaxUses => remedies.push(Remedy::DropWebSearchMaxUses),
                // The image is the question. Sent anyway, the model answers one
                // it never saw, and there is no text to put in its place.
                Unmet::ImageInput => return None,
                // The schema is the request. There is no smaller version of it
                // to send, and inlining it into the prompt as LiteLLM does on
                // Bedrock Invoke is unenforced -- a caller that asked for a
                // guarantee would get prose back and no way to tell.
                Unmet::StructuredOutput => return None,
                // The only remedy is rewriting the conversation -- compaction,
                // summarisation, truncation -- which context-windows.md §8 puts
                // out of scope deliberately: it interacts with the prompt cache
                // on every turn, it is a much larger decision than routing, and
                // the client already does it. Routing to a model that fits is
                // the cheaper correct answer and forecloses none of that.
                Unmet::ContextWindow { .. } => return None,
            }
        }

        if restate_reasoning {
            remedies.push(self.restated_reasoning(demands)?);
        }
        Some(Plan { remedies })
    }

    /// The rung this model runs `wanted` at: the cheapest declared rung at or
    /// over it, or the dearest under it when none is over. `none` is never
    /// rounded, since it asks for no reasoning rather than less of it. See
    /// `an_undeclared_rung_rounds_up_to_the_cheapest_declared_one_over_it`.
    fn rung_for(&self, wanted: Effort) -> Option<Effort> {
        let levels = self.reasoning_effort_levels.as_ref()?;
        if wanted == Effort::None {
            return levels.contains(&wanted).then_some(wanted);
        }
        let rungs = || levels.iter().copied();
        rungs()
            .filter(|rung| *rung >= wanted)
            .min()
            .or_else(|| rungs().filter(|rung| *rung <= wanted).max())
    }

    /// The reasoning request restated in the vocabulary this model does speak.
    ///
    /// `output_config.effort` says how hard to think; legacy `thinking` says the
    /// same thing as a token budget, which is why this is a translation rather
    /// than a loss. An adaptive request that names no effort has no number to
    /// carry across, and takes the middle rung -- the same default LiteLLM uses
    /// when it downgrades an adaptive model.
    fn restated_reasoning(&self, demands: &Demands) -> Option<Remedy> {
        let effort = demands.effort.unwrap_or(Effort::Medium);
        let Some(wanted) = effort.to_thinking_budget() else {
            // `effort: none` means do not think, which legacy states as a type
            // rather than as a number.
            return Some(Remedy::DisableThinking);
        };
        // Anthropic's floor. A budget under it is refused outright, so a rung
        // that maps below it is raised rather than sent and rejected.
        const MIN_BUDGET: u64 = 1024;
        let budget = wanted.max(MIN_BUDGET);
        match demands.max_tokens {
            // The budget is part of `max_tokens`, not additional to it, so it
            // has to leave room for an answer. Nothing to shrink into here: a
            // ceiling this low cannot carry a thinking block at all, and
            // emitting an invalid pair would trade a 400 we predicted for one
            // we caused.
            Some(max) if max <= MIN_BUDGET => None,
            Some(max) => Some(Remedy::LegacyThinking(budget.min(max - 1))),
            None => Some(Remedy::LegacyThinking(budget)),
        }
    }
}

/// A change that makes a model able to serve a request it would otherwise
/// refuse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Remedy {
    /// Restate reasoning as legacy `thinking: {type: enabled, budget_tokens}`
    /// and take `effort` out of `output_config`.
    LegacyThinking(u64),
    /// The same move for `effort: none`, which legacy says as a type.
    DisableThinking,
    /// Move `output_config.effort` to a rung this model accepts, touching that
    /// one key.
    ClampEffort(Effort),
    /// Convert each mid-conversation `system` entry to a `user` turn, in place.
    SystemAsUserTurn,
    /// Take hosted search tools out of `tools`, and a `tool_choice` naming one.
    DropHostedSearch,
    /// Take `max_uses` off each hosted search tool, keeping the tool.
    DropWebSearchMaxUses,
}

/// The beta `thinking.block_binding` requires, on Anthropic's API and Bedrock.
///
/// The field is the client's to send -- one that rewrites its system prompt
/// between turns asks for a stale thinking block to be dropped rather than
/// refused -- and the gateway sends it on as written. What the gateway adds
/// is the beta it needs: a header where the client sent none, and on Bedrock,
/// where betas travel in the body, an allowlist entry.
pub const THINKING_BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";

/// The remedies one request needs before one model will serve it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    pub remedies: Vec<Remedy>,
}

impl Plan {
    /// Nothing to do: the body goes upstream as the client sent it.
    pub fn is_empty(&self) -> bool {
        self.remedies.is_empty()
    }

    /// Rewrite the body so the chosen model will serve it.
    ///
    /// Returns what was changed, for the record rather than for the client:
    /// each remedy's name, with the value it chose where it chose one
    /// (`legacy_thinking:4096`, `clamp_effort:high`). It lands in the
    /// `remedies_applied` column, so how often a body is reshaped, and into
    /// what, is a query -- the more so now that named traffic is reshaped too,
    /// where a wrong declaration rewrites a request the client chose a model for.
    ///
    /// Mutates in place, and the caller reserialises only if this returns a
    /// non-empty list: a request needing nothing goes upstream as the client's
    /// own bytes.
    pub fn apply(&self, body: &mut Value) -> Vec<String> {
        let mut applied = Vec::new();
        for remedy in &self.remedies {
            match remedy {
                Remedy::LegacyThinking(budget) => {
                    set(
                        body,
                        "thinking",
                        json!({"type": "enabled", "budget_tokens": budget}),
                    );
                    take_effort(body);
                    applied.push(format!("legacy_thinking:{budget}"));
                }
                Remedy::DisableThinking => {
                    set(body, "thinking", json!({"type": "disabled"}));
                    take_effort(body);
                    applied.push("disable_thinking".to_string());
                }
                Remedy::ClampEffort(rung) => {
                    if let Some(label) = rung.anthropic_label() {
                        if let Some(config) = body.get_mut("output_config") {
                            if let Some(effort) = config.get_mut("effort") {
                                *effort = Value::String(label.to_string());
                                applied.push(format!("clamp_effort:{label}"));
                            }
                        }
                    }
                }
                Remedy::SystemAsUserTurn => {
                    if convert_system_turns(body) {
                        applied.push("system_as_user_turn".to_string());
                    }
                }
                Remedy::DropHostedSearch => {
                    if drop_hosted_search(body) {
                        applied.push("drop_hosted_search".to_string());
                    }
                }
                Remedy::DropWebSearchMaxUses => {
                    if drop_web_search_max_uses(body) {
                        applied.push("drop_web_search_max_uses".to_string());
                    }
                }
            }
        }
        applied
    }
}

/// A provider-run search tool: Responses' `web_search` and its dated and
/// preview spellings, and Anthropic's `web_search_<date>` server tool. The
/// prefix covers both on purpose -- see `supports_hosted_search`.
pub(crate) fn is_hosted_search(tool: &Value) -> bool {
    tool.get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| kind.starts_with("web_search"))
}

/// Remove `max_uses` from every hosted search tool. True when any carried one.
fn drop_web_search_max_uses(body: &mut Value) -> bool {
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut removed = false;
    for tool in tools.iter_mut().filter(|tool| is_hosted_search(tool)) {
        if let Some(tool) = tool.as_object_mut() {
            removed |= tool.remove("max_uses").is_some();
        }
    }
    removed
}

/// Remove hosted search from `tools` (the key with it, when nothing is left)
/// and a `tool_choice` that names it. True when anything was removed.
fn drop_hosted_search(body: &mut Value) -> bool {
    let Some(object) = body.as_object_mut() else {
        return false;
    };
    let mut removed = false;
    if let Some(tools) = object.get_mut("tools").and_then(Value::as_array_mut) {
        let before = tools.len();
        tools.retain(|tool| !is_hosted_search(tool));
        removed = tools.len() != before;
        if tools.is_empty() {
            object.remove("tools");
        }
    }
    if object.get("tool_choice").is_some_and(is_hosted_search) {
        object.remove("tool_choice");
        removed = true;
    }
    removed
}

fn set(body: &mut Value, key: &str, value: Value) {
    if let Some(object) = body.as_object_mut() {
        object.insert(key.to_string(), value);
    }
}

/// Remove `output_config.effort` and **nothing else**.
///
/// `output_config` is a two-slot container: `effort` is the one being restated
/// above, and `format` is a JSON schema that has nothing to do with reasoning.
/// A model can refuse one and serve the other -- `claude-haiku-4-5` does exactly
/// that -- so taking the container would silently discard a structured-output
/// request that was going to work. The container goes only when removing
/// `effort` has emptied it.
///
/// This is the shape of LiteLLM's `Router._pop_effort_from_nested_carrier`, and
/// deliberately *not* the shape of its `AnthropicConfig.map_openai_params`,
/// which assigns `output_config = {"effort": ...}` wholesale and loses `format`.
fn take_effort(body: &mut Value) {
    let Some(config) = body.get_mut("output_config").and_then(Value::as_object_mut) else {
        return;
    };
    config.remove("effort");
    if config.is_empty() {
        if let Some(object) = body.as_object_mut() {
            object.remove("output_config");
        }
    }
}

/// Mark a converted turn's text as the harness's, not the developer's.
///
/// Claude Code's own shape for a reminder it places in a user turn, copied from
/// a captured request: the tags on lines of their own around each text block.
/// Its system prompt calls these blocks background context rather than user
/// instructions, so a converted turn reads as one more of what the harness
/// already sends -- where the note this replaced described our plumbing ("a
/// mid-conversation system-role reminder") to a model that never saw a system
/// role, and said so once per converted message.
fn as_system_reminder(text: &str) -> String {
    format!("<system-reminder>\n{text}\n</system-reminder>")
}

/// Convert each mid-conversation `system` entry to a `user` turn, in place.
///
/// **In place is the whole of it.** The other way to make these acceptable is to
/// hoist them into the top-level `system` block, which mutates the start of the
/// prompt and invalidates the entire cached prefix -- the prefix this gateway
/// derives a pin TTL from. Converting where it stands leaves every byte before
/// it untouched and is deterministic, so consecutive turns in one lineage
/// produce the same bytes and the cache stays warm.
///
/// The leading run is left alone: a `system` entry before the conversation has
/// started is a different problem with a different fix, and [`Demands`] does not
/// report it as mid-conversation in the first place.
fn convert_system_turns(body: &mut Value) -> bool {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut started = false;
    let mut converted = false;
    for message in messages.iter_mut() {
        let role = message.get("role").and_then(Value::as_str);
        if role != Some("system") {
            started = true;
            continue;
        }
        if !started {
            continue;
        }
        let Some(object) = message.as_object_mut() else {
            continue;
        };
        object.insert("role".to_string(), Value::String("user".to_string()));
        match object.get_mut("content") {
            Some(Value::String(text)) => *text = as_system_reminder(text),
            Some(Value::Array(blocks)) => {
                for block in blocks.iter_mut() {
                    if let Some(Value::String(text)) = block.get_mut("text") {
                        *text = as_system_reminder(text);
                    }
                }
            }
            _ => {}
        }
        converted = true;
    }
    converted
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// What the cluster declares for the tier-1 model, which is the only
    /// annotated model in the corpus below. Measured from captured 400s: see
    /// `docs/internal/tier-fallback.md`.
    fn haiku() -> Capabilities {
        Capabilities {
            supports_adaptive_thinking: Some(false),
            supports_effort: Some(false),
            supports_native_structured_output: Some(true),
            supports_mid_conversation_system: Some(false),
            reasoning_effort_levels: None,
            max_input_tokens: None,
            ..Capabilities::default()
        }
    }

    #[test]
    fn legacy_thinking_alone_demands_nothing() {
        // The shape 24 of 25 captured t1 successes carry. If this reads as an
        // unmet demand, every working request starts escalating a tier.
        let body = json!({"thinking": {"type": "enabled", "budget_tokens": 31999}});
        assert_eq!(Demands::of(&body), Demands::default());
        assert!(haiku().serves(&Demands::of(&body)));
        assert!(Capabilities::default().serves(&Demands::of(&body)));
    }

    #[test]
    fn the_two_output_config_slots_are_read_apart() {
        let both = json!({"output_config": {"effort": "high", "format": {"type": "json_schema"}}});
        let demands = Demands::of(&both);
        assert_eq!(demands.effort, Some(Effort::High));
        assert!(demands.structured_output);

        let format_only = json!({"output_config": {"format": {"type": "json_schema"}}});
        let demands = Demands::of(&format_only);
        assert_eq!(demands.effort, None);
        assert!(demands.structured_output);
        // The captured `OK-5cad9180` case: format alone is served by t1.
        assert!(haiku().serves(&demands));
    }

    #[test]
    fn an_unknown_effort_label_is_not_a_demand() {
        // Not evidence the model refuses it -- evidence we have not heard of it.
        let body = json!({"output_config": {"effort": "colossal"}});
        assert_eq!(Demands::of(&body).effort, None);
    }

    #[test]
    fn a_leading_system_run_is_not_mid_conversation() {
        let leading = json!({"messages": [
            {"role": "system"}, {"role": "system"}, {"role": "user"},
        ]});
        assert!(!Demands::of(&leading).mid_conversation_system);

        // Claude Code's shape: user first, expansion after.
        let after = json!({"messages": [{"role": "user"}, {"role": "system"}]});
        assert!(Demands::of(&after).mid_conversation_system);

        // A leading run does not excuse a later one.
        let both = json!({"messages": [
            {"role": "system"}, {"role": "user"}, {"role": "system"},
        ]});
        assert!(Demands::of(&both).mid_conversation_system);
    }

    #[test]
    fn nothing_declared_refuses_nothing() {
        // The permissive default, which is what keeps every un-annotated model
        // behaving exactly as it did before this module existed.
        let demanding = Demands {
            adaptive_thinking: true,
            effort: Some(Effort::Max),
            structured_output: true,
            mid_conversation_system: true,
            image_input: true,
            ..Demands::default()
        };
        assert!(Capabilities::default().serves(&demanding));
    }

    /// Where each wire puts an image, which is where Claude Code and Codex put
    /// a screenshot: in a turn, or in what a tool sent back.
    #[test]
    fn an_image_is_read_wherever_either_wire_puts_one() {
        let png = json!({"type": "base64", "media_type": "image/png", "data": "AA=="});
        let bodies = [
            json!({"messages": [{"role": "user", "content": [
                {"type": "image", "source": png},
                {"type": "text", "text": "What is this?"},
            ]}]}),
            json!({"messages": [{"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": [
                    {"type": "image", "source": png},
                ]},
            ]}]}),
            json!({"input": [{"role": "user", "content": [
                {"type": "input_image", "image_url": "data:image/png;base64,AA=="},
            ]}]}),
            json!({"input": [{"type": "function_call_output", "call_id": "c1", "output": [
                {"type": "input_image", "image_url": "data:image/png;base64,AA=="},
            ]}]}),
        ];
        for body in bodies {
            assert!(Demands::of(&body).image_input, "{body}");
        }
    }

    /// Read only where a wire puts content. A tool call's arguments are
    /// whatever JSON the model wrote, and text about an image is text.
    #[test]
    fn an_image_named_anywhere_else_is_not_one() {
        let bodies = [
            json!({"messages": [{"role": "assistant", "content": [
                {"type": "tool_use", "id": "t1", "name": "draw", "input": {"type": "image"}},
            ]}]}),
            json!({"messages": [{"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "a PNG, 8x8"},
            ]}]}),
            json!({"messages": [{"role": "user", "content": "type: image"}]}),
            json!({"input": "describe an image"}),
            json!({"input": [{"type": "function_call", "call_id": "c1", "name": "draw",
                "arguments": "{\"type\":\"image\"}"}]}),
        ];
        for body in bodies {
            assert!(!Demands::of(&body).image_input, "{body}");
        }
    }

    #[test]
    fn an_image_for_a_model_that_cannot_see_has_no_remedy() {
        let text_only = Capabilities {
            supports_vision: Some(false),
            ..Capabilities::default()
        };
        let image = Demands {
            image_input: true,
            ..Demands::default()
        };
        assert_eq!(text_only.unmet(&image), vec![Unmet::ImageInput]);
        assert!(text_only.plan(&image).is_none());
        assert!(text_only.serves(&Demands::default()));
    }

    #[test]
    fn every_unmet_is_reported_not_just_the_first() {
        // The upstream names whichever it validated first; we need all of them
        // or a remedy fixes one and the next 400 is the same request.
        let demands = Demands {
            adaptive_thinking: true,
            effort: Some(Effort::XHigh),
            structured_output: false,
            mid_conversation_system: true,
            ..Demands::default()
        };
        let unmet = haiku().unmet(&demands);
        assert_eq!(
            unmet,
            vec![
                Unmet::AdaptiveThinking,
                Unmet::EffortUnsupported,
                Unmet::MidConversationSystem
            ]
        );
    }

    #[test]
    fn a_declared_level_set_refuses_only_the_rungs_outside_it() {
        let capped = Capabilities {
            supports_effort: Some(true),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::Medium, Effort::High]),
            ..Capabilities::default()
        };
        let demands = |effort| Demands {
            effort: Some(effort),
            ..Demands::default()
        };
        assert!(capped.serves(&demands(Effort::High)));
        assert_eq!(
            capped.unmet(&demands(Effort::Max)),
            vec![Unmet::EffortLevel(Effort::Max)]
        );
    }

    /// An undeclared rung rounds **up**, to the cheapest declared rung over it,
    /// and down only when none is declared over it. It used to round down, so
    /// the applied effort never exceeded the ask, and a tier that wanted more
    /// was to get R12's effort floor. R12 was withdrawn (2026-10-19), and on
    /// z.ai, Moonshot and DeepSeek (low, high, max) rounding down put Codex's
    /// default `medium` on the lightest rung of every turn. A rung over the
    /// ask costs more, and the record shows it. A rung under it thinks less,
    /// and nothing does. The user chose up (2026-10-28).
    ///
    /// `none` is not rounded. It asks for no reasoning at all, which is a
    /// different request rather than less of the same, so a model that cannot
    /// stop thinking is ineligible and routing steps around it.
    #[test]
    fn an_undeclared_rung_rounds_up_to_the_cheapest_declared_one_over_it() {
        let qwen = Capabilities {
            supports_effort: Some(true),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::Medium, Effort::XHigh]),
            ..Capabilities::default()
        };
        let clamp = |effort| {
            qwen.plan(&Demands {
                effort: Some(effort),
                ..Demands::default()
            })
            .map(|plan| plan.remedies)
        };
        assert_eq!(
            clamp(Effort::High),
            Some(vec![Remedy::ClampEffort(Effort::XHigh)])
        );
        assert_eq!(
            clamp(Effort::Max),
            Some(vec![Remedy::ClampEffort(Effort::XHigh)]),
            "nothing over it, so down"
        );
        assert_eq!(clamp(Effort::Medium), Some(vec![]));
        assert_eq!(
            clamp(Effort::Minimal),
            Some(vec![Remedy::ClampEffort(Effort::Low)])
        );
        assert_eq!(clamp(Effort::None), None, "`none` is not rounded");
    }

    // --- context windows ---------------------------------------------------

    /// A 200K model, which is what the cluster declares for t1 -- Haiku 4.5
    /// is the one model in the ladder whose window is not 1M.
    fn small() -> Capabilities {
        Capabilities {
            max_input_tokens: Some(200_000),
            ..haiku()
        }
    }

    /// A conversation of `tokens`, asking for `max_tokens` back.
    fn sized(tokens: u64, max_tokens: Option<u64>) -> Demands {
        Demands {
            context_tokens: tokens,
            max_tokens,
            ..Demands::default()
        }
    }

    #[test]
    fn a_conversation_that_fits_asks_nothing_of_the_window() {
        assert!(small().serves(&sized(40_000, Some(32_000))));
    }

    #[test]
    fn a_conversation_larger_than_the_window_is_refused() {
        assert_eq!(
            small().unmet(&sized(400_000, None)),
            vec![Unmet::ContextWindow {
                needs: 408_000,
                window: 200_000
            }]
        );
    }

    #[test]
    fn the_answer_is_reserved_out_of_the_window() {
        // LiteLLM's omission is a genuine bug -- `input_tokens > max_input_tokens`
        // subtracts nothing -- and Claude Code sends large `max_tokens`, so this
        // is not a rounding detail. 190K fits; 190K plus the 32K it asked to be
        // written back does not.
        assert!(small().serves(&sized(190_000, Some(4_000))));
        assert!(!small().serves(&sized(190_000, Some(32_000))));
    }

    #[test]
    fn a_request_naming_no_max_tokens_still_reserves_the_default() {
        // Weave's `max(8_000, requested)`. Nothing asked for, so something has
        // to be assumed, and assuming zero puts the boundary in the wrong place.
        assert!(small().serves(&sized(191_000, None)));
        assert!(!small().serves(&sized(193_000, None)));
    }

    #[test]
    fn an_undeclared_window_is_unbounded() {
        // §5's polarity decision, asserted rather than assumed: this module has
        // one rule -- absent is permissive -- and a window is not an exception
        // to it. The cost is LiteLLM's fail-open, taken knowingly.
        assert!(Capabilities::default().serves(&sized(5_000_000, Some(64_000))));
    }

    #[test]
    fn an_overflow_has_no_remedy() {
        // Like `StructuredOutput`: the only remedy is rewriting the
        // conversation, which context-windows.md §8 puts out of scope. `None`
        // is what makes the model ineligible and sends the turn up a tier.
        assert!(small().plan(&sized(400_000, None)).is_none());
    }

    #[test]
    fn an_overflow_is_reported_beside_the_other_gaps_not_instead_of_them() {
        let demands = Demands {
            adaptive_thinking: true,
            ..sized(400_000, None)
        };
        assert_eq!(
            small().unmet(&demands),
            vec![
                Unmet::AdaptiveThinking,
                Unmet::ContextWindow {
                    needs: 408_000,
                    window: 200_000
                }
            ]
        );
    }

    #[test]
    fn a_size_only_ever_rises() {
        // The two signals are a floor and a measurement, and §4 takes the max
        // of whatever is in hand -- which is the conservative direction.
        let mut demands = sized(0, None);
        demands.sized_at_least(40_000);
        demands.sized_at_least(120_000);
        demands.sized_at_least(38_000);
        assert_eq!(demands.context_tokens, 120_000);
    }

    #[test]
    fn bytes_are_a_floor() {
        // Weave's divisor, chosen for the same reason and with the same known
        // imprecision. It is not a substitute for reported usage -- §4 -- and
        // the only thing available on a lineage's first turn.
        assert_eq!(tokens_from_bytes(400_000), 100_000);
    }

    // --- remedies ----------------------------------------------------------

    /// Apply whatever `haiku()` needs for this body and hand back the result.
    fn remedied(body: &Value) -> (Value, Vec<String>) {
        let demands = Demands::of(body);
        let plan = haiku().plan(&demands).expect("a plan");
        let mut out = body.clone();
        let applied = plan.apply(&mut out);
        (out, applied)
    }

    #[test]
    fn effort_is_taken_out_of_output_config_and_format_is_left_alone() {
        // THE regression this design was corrected for. `output_config` is a
        // two-slot container and haiku refuses one slot while serving the other,
        // so taking the container to be rid of `effort` would silently discard a
        // structured-output request that was going to work.
        let schema = json!({"type": "json_schema", "schema": {"type": "object"}});
        let body = json!({
            "max_tokens": 32000,
            "output_config": {"effort": "high", "format": schema},
            "messages": [{"role": "user", "content": []}],
        });
        let (out, applied) = remedied(&body);

        assert_eq!(out["output_config"], json!({"format": schema}));
        assert_eq!(
            out["thinking"],
            json!({"type": "enabled", "budget_tokens": 4096})
        );
        assert!(!applied.is_empty());
    }

    #[test]
    fn output_config_goes_only_when_removing_effort_empties_it() {
        let body = json!({
            "max_tokens": 32000,
            "output_config": {"effort": "high"},
            "messages": [{"role": "user", "content": []}],
        });
        let (out, _) = remedied(&body);
        assert!(out.get("output_config").is_none(), "{out}");
    }

    #[test]
    fn a_format_only_body_is_untouched() {
        // `OK-5cad9180` from the corpus: served as sent, so nothing may fire.
        let body = json!({
            "output_config": {"format": {"type": "json_schema"}},
            "messages": [{"role": "user", "content": []}],
        });
        let plan = haiku().plan(&Demands::of(&body)).expect("a plan");
        assert!(plan.is_empty());

        let (out, applied) = remedied(&body);
        assert!(applied.is_empty());
        assert_eq!(
            out, body,
            "a body that serves must go upstream byte for byte"
        );
    }

    #[test]
    fn adaptive_and_effort_produce_one_thinking_block_not_two() {
        // Both gaps end in the same rewrite. Emitted twice, whichever ran last
        // would decide the budget.
        let body = json!({
            "max_tokens": 32000,
            "thinking": {"type": "adaptive"},
            "output_config": {"effort": "xhigh"},
            "messages": [{"role": "user", "content": []}],
        });
        let plan = haiku().plan(&Demands::of(&body)).expect("a plan");
        assert_eq!(plan.remedies, vec![Remedy::LegacyThinking(8192)]);

        let (out, _) = remedied(&body);
        assert_eq!(
            out["thinking"],
            json!({"type": "enabled", "budget_tokens": 8192})
        );
        assert!(out.get("output_config").is_none());
    }

    #[test]
    fn an_adaptive_request_naming_no_effort_takes_the_middle_rung() {
        let body = json!({
            "max_tokens": 32000,
            "thinking": {"type": "adaptive"},
            "messages": [{"role": "user", "content": []}],
        });
        let (out, _) = remedied(&body);
        assert_eq!(
            out["thinking"],
            json!({"type": "enabled", "budget_tokens": 2048})
        );
    }

    #[test]
    fn a_budget_that_cannot_fit_max_tokens_refuses_rather_than_emitting_one() {
        // Trading a 400 we predicted for a 400 we caused would be the worse bug.
        let body = json!({
            "max_tokens": 900,
            "thinking": {"type": "adaptive"},
            "messages": [{"role": "user", "content": []}],
        });
        assert!(haiku().plan(&Demands::of(&body)).is_none());
    }

    #[test]
    fn a_thinking_budget_leaves_room_for_an_answer() {
        let body = json!({
            "max_tokens": 3000,
            "output_config": {"effort": "max"},
            "messages": [{"role": "user", "content": []}],
        });
        let (out, _) = remedied(&body);
        assert_eq!(out["thinking"]["budget_tokens"], json!(2999));
    }

    #[test]
    fn a_system_turn_is_converted_where_it_stands() {
        // The cache property, asserted rather than assumed: everything before
        // the rewritten entry is byte-identical, because hoisting it into the
        // top-level `system` block would invalidate the whole cached prefix.
        let body = json!({
            "system": [{"type": "text", "text": "the real system prompt"}],
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "ask"}]},
                {"role": "system", "content": [{"type": "text", "text": "reminder"}]},
                {"role": "assistant", "content": [{"type": "text", "text": "answer"}]},
            ],
        });
        let (out, applied) = remedied(&body);

        assert_eq!(
            out["system"], body["system"],
            "the top-level block is untouched"
        );
        assert_eq!(
            out["messages"][0], body["messages"][0],
            "bytes before it are identical"
        );
        assert_eq!(
            out["messages"][1]["role"], "user",
            "converted in place, same index"
        );
        assert_eq!(out["messages"][2], body["messages"][2]);
        assert_eq!(
            out["messages"][1]["content"],
            json!([{"type": "text", "text": "<system-reminder>\nreminder\n</system-reminder>"}])
        );
        assert_eq!(applied, ["system_as_user_turn"]);
    }

    /// Claude Code's own shape for a reminder it puts in a user turn, copied
    /// from a captured request (2026-10-09): each text block wrapped on its
    /// own, the tags on lines of their own. Its system prompt calls these
    /// blocks background context rather than user instructions, so a converted
    /// turn reads like one the harness wrote rather than a request.
    ///
    /// Wrapping touches only `text`, so a block's `cache_control` survives and
    /// the same input converts to the same bytes on every turn.
    #[test]
    fn a_converted_system_turn_reads_as_the_harness_s_own_reminder() {
        let body = json!({"messages": [
            {"role": "user", "content": "ask"},
            {"role": "system", "content": "The user opened PLAN.md."},
            {"role": "assistant", "content": "ok"},
            {"role": "system", "content": [
                {"type": "text", "text": "one"},
                {"type": "text", "text": "two", "cache_control": {"type": "ephemeral"}},
            ]},
        ]});
        let (out, _) = remedied(&body);
        assert_eq!(
            out["messages"][1],
            json!({"role": "user", "content": "<system-reminder>\nThe user opened PLAN.md.\n</system-reminder>"})
        );
        assert_eq!(
            out["messages"][3],
            json!({"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>\none\n</system-reminder>"},
                {"type": "text", "text": "<system-reminder>\ntwo\n</system-reminder>",
                 "cache_control": {"type": "ephemeral"}},
            ]})
        );
        assert_eq!(remedied(&body).0, out, "deterministic, so the cache holds");
    }

    /// What lands in `remedies_applied`: the remedy's own name, and the value
    /// it chose where it chose one -- "how often is a body reshaped, and into
    /// what" is the question the column exists for.
    #[test]
    fn each_remedy_records_its_name_and_what_it_chose() {
        let messages = json!([{"role": "user", "content": "ask"}]);
        let named = |capabilities: &Capabilities, body: Value| {
            let plan = capabilities.plan(&Demands::of(&body)).expect("a plan");
            plan.apply(&mut body.clone())
        };
        assert_eq!(
            named(
                &haiku(),
                json!({"max_tokens": 32000, "output_config": {"effort": "high"}, "messages": messages})
            ),
            ["legacy_thinking:4096"]
        );
        assert_eq!(
            named(
                &haiku(),
                json!({"output_config": {"effort": "none"}, "messages": messages})
            ),
            ["disable_thinking"]
        );
        let capped = Capabilities {
            supports_effort: Some(true),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::High]),
            ..Capabilities::default()
        };
        assert_eq!(
            named(
                &capped,
                json!({"output_config": {"effort": "max"}, "messages": messages})
            ),
            ["clamp_effort:high"]
        );
        assert_eq!(
            named(
                &haiku(),
                json!({"messages": [
                    {"role": "user", "content": "ask"},
                    {"role": "system", "content": "reminder"},
                ]})
            ),
            ["system_as_user_turn"]
        );
    }

    // --- the scan in front of the parse -----------------------------------

    /// The gate may over-approximate -- a false hit costs one parse and the
    /// original bytes still go -- but a miss forwards a body the model is
    /// declared to refuse, which is the failure this whole module exists to
    /// prevent. So: every corpus body a remedy would change must be a hit, in
    /// both the compact form clients send and a spaced one.
    #[test]
    fn the_scan_never_misses_a_body_a_remedy_would_change() {
        let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
        let mut changed = 0;
        for case in corpus["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().expect("name");
            let body = &case["body"];
            let needs = haiku()
                .plan(&Demands::of(body))
                .is_some_and(|plan| !plan.is_empty());
            if !needs {
                continue;
            }
            changed += 1;
            for bytes in [
                serde_json::to_vec(body).unwrap(),
                serde_json::to_vec_pretty(body).unwrap(),
            ] {
                assert!(haiku().may_need_remedy(&bytes), "{name}: missed");
            }
        }
        assert_eq!(changed, 21);
    }

    /// The other direction, which is what keeps the relay verbatim: a body that
    /// asks for none of what the model declines is not a hit, even though
    /// Claude Code's top-level `system` key carries the very word scanned for.
    #[test]
    fn the_scan_passes_a_body_that_asks_for_nothing_declined() {
        let qwen = Capabilities {
            supports_mid_conversation_system: Some(false),
            ..Capabilities::default()
        };
        let plain = json!({
            "system": [{"type": "text", "text": "You are a coding agent."}],
            "thinking": {"type": "adaptive"},
            "output_config": {"effort": "high"},
            "messages": [
                {"role": "user", "content": "ask"},
                {"role": "assistant", "content": "answer"},
            ],
        });
        for bytes in [
            serde_json::to_vec(&plain).unwrap(),
            serde_json::to_vec_pretty(&plain).unwrap(),
        ] {
            assert!(!qwen.may_need_remedy(&bytes), "qwen declines none of it");
            assert!(
                !Capabilities::default().may_need_remedy(&bytes),
                "declares nothing, so refuses nothing"
            );
            assert!(haiku().may_need_remedy(&bytes), "haiku declines adaptive");
        }

        let mid = json!({"messages": [
            {"role": "user", "content": "ask"},
            {"role": "system", "content": "reminder"},
        ]});
        assert!(qwen.may_need_remedy(&serde_json::to_vec(&mid).unwrap()));
    }

    /// Effort is a hit for a model with a ladder as well as for one that
    /// declines the slot: `ClampEffort` changes the body too.
    #[test]
    fn the_scan_hits_effort_on_a_model_with_a_ladder() {
        let capped = Capabilities {
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::High]),
            ..Capabilities::default()
        };
        let body = br#"{"output_config":{"effort":"max"},"messages":[]}"#;
        assert!(capped.may_need_remedy(body));
        assert!(!capped.may_need_remedy(br#"{"messages":[]}"#));
    }

    #[test]
    fn a_system_turn_splitting_a_tool_pair_is_refused_rather_than_reordered() {
        // The shape no captured body has. LiteLLM reorders around it; we decline
        // and let the request escalate, rather than port a fix for a case we
        // have never seen and cannot test against real traffic.
        let body = json!({"messages": [
            {"role": "user", "content": []},
            {"role": "assistant", "content": [{"type": "tool_use"}]},
            {"role": "system", "content": [{"type": "text", "text": "reminder"}]},
            {"role": "user", "content": [{"type": "tool_result"}]},
        ]});
        assert!(Demands::of(&body).system_splits_a_tool_pair);
        assert!(haiku().plan(&Demands::of(&body)).is_none());
    }

    #[test]
    fn a_refused_level_is_clamped_and_the_vocabulary_is_kept() {
        // Clamping beats folding wherever the model takes the slot at all: it
        // keeps adaptive thinking *and* `format`, which the fold gives up.
        let capped = Capabilities {
            supports_effort: Some(true),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::Medium, Effort::High]),
            ..Capabilities::default()
        };
        let body = json!({
            "thinking": {"type": "adaptive"},
            "output_config": {"effort": "max", "format": {"type": "json_schema"}},
            "messages": [{"role": "user", "content": []}],
        });
        let plan = capped.plan(&Demands::of(&body)).expect("a plan");
        assert_eq!(plan.remedies, vec![Remedy::ClampEffort(Effort::High)]);

        let mut out = body.clone();
        plan.apply(&mut out);
        assert_eq!(out["output_config"]["effort"], "high");
        assert_eq!(
            out["output_config"]["format"],
            body["output_config"]["format"]
        );
        assert_eq!(
            out["thinking"],
            json!({"type": "adaptive"}),
            "still adaptive"
        );
    }

    #[test]
    fn a_budget_is_left_alone_where_the_model_takes_one() {
        let body = json!({"thinking": {"type": "enabled", "budget_tokens": 4096}, "messages": []});
        assert!(Capabilities::default().serves(&Demands::of(&body)));
        assert!(haiku().serves(&Demands::of(&body)));
    }

    fn gemini_flash() -> Capabilities {
        Capabilities {
            reasoning_effort_levels: Some(vec![
                Effort::None,
                Effort::Low,
                Effort::Medium,
                Effort::High,
            ]),
            ..Capabilities::default()
        }
    }

    /// pi's default budget (8192) translated onto chat completions arrives at
    /// Gemini as `xhigh`, which it refuses: "Invalid reasoning_effort: xhigh.
    /// Valid values are: high, low, medium, minimal, none" -- the API's list;
    /// Flash's own ladder, below, has no `minimal`.
    #[test]
    fn a_translated_openai_effort_lowers_to_a_declared_rung() {
        let mut chat = json!({"reasoning_effort": "xhigh", "messages": []});
        assert_eq!(
            gemini_flash().clamp_openai_effort(&mut chat, Wire::OpenaiChatCompletions),
            Some("clamp_effort:high".to_string())
        );
        assert_eq!(chat["reasoning_effort"], "high");

        let mut responses = json!({"reasoning": {"effort": "max", "summary": "auto"}, "input": []});
        assert_eq!(
            gemini_flash().clamp_openai_effort(&mut responses, Wire::OpenaiResponses),
            Some("clamp_effort:high".to_string())
        );
        assert_eq!(
            responses["reasoning"],
            json!({"effort": "high", "summary": "auto"})
        );
    }

    #[test]
    fn a_declared_or_undeclared_openai_effort_is_left_alone() {
        let mut chat = json!({"reasoning_effort": "high", "messages": []});
        assert_eq!(
            gemini_flash().clamp_openai_effort(&mut chat, Wire::OpenaiChatCompletions),
            None
        );
        let mut chat = json!({"reasoning_effort": "xhigh", "messages": []});
        assert_eq!(
            Capabilities::default().clamp_openai_effort(&mut chat, Wire::OpenaiChatCompletions),
            None
        );
        assert_eq!(chat["reasoning_effort"], "xhigh");
    }

    fn no_hosted_search() -> Capabilities {
        Capabilities {
            supports_hosted_search: Some(false),
            ..Capabilities::default()
        }
    }

    /// Codex's tools as captured, toward Bedrock's GPT, which refuses the
    /// request: "web search is not supported for this request".
    #[test]
    fn hosted_search_is_taken_out_for_a_model_without_it() {
        let body = json!({
            "tools": [
                {"type": "function", "name": "exec_command", "parameters": {}},
                {"type": "web_search", "external_web_access": false, "search_content_types": ["text"]}
            ],
            "input": [],
        });
        assert!(no_hosted_search().may_need_remedy(&serde_json::to_vec(&body).unwrap()));
        let plan = no_hosted_search()
            .plan(&Demands::of(&body))
            .expect("a plan");
        assert_eq!(plan.remedies, vec![Remedy::DropHostedSearch]);
        let mut out = body.clone();
        assert_eq!(plan.apply(&mut out), vec!["drop_hosted_search"]);
        assert_eq!(
            out["tools"],
            json!([{"type": "function", "name": "exec_command", "parameters": {}}])
        );

        let alone = json!({"tools": [{"type": "web_search_preview"}], "tool_choice": {"type": "web_search_preview"}});
        let mut out = alone.clone();
        no_hosted_search()
            .plan(&Demands::of(&alone))
            .unwrap()
            .apply(&mut out);
        assert!(
            out.get("tools").is_none() && out.get("tool_choice").is_none(),
            "{out}"
        );
    }

    #[test]
    fn hosted_search_is_left_where_the_model_serves_it() {
        let body = json!({"tools": [{"type": "web_search"}], "input": []});
        assert!(Capabilities::default().serves(&Demands::of(&body)));
        assert!(!Capabilities::default().may_need_remedy(&serde_json::to_vec(&body).unwrap()));
        let plain = json!({"tools": [{"type": "function", "name": "f"}]});
        assert!(no_hosted_search().serves(&Demands::of(&plain)));
    }

    /// Claude Code's WebSearch request, as 2.1.303 sends it. Meta runs the
    /// search and 400s on the cap: "web_search field `max_uses` is not
    /// supported". The cap goes; the search, and everything else, stays.
    #[test]
    fn a_search_cap_is_taken_off_for_a_model_that_refuses_it() {
        let refuses = Capabilities {
            supports_web_search_max_uses: Some(false),
            ..Capabilities::default()
        };
        let body = json!({
            "tools": [{"type": "web_search_20250305", "name": "web_search", "max_uses": 8}],
            "messages": [{"role": "user", "content": "Perform a web search for the query: rust"}],
        });
        assert!(refuses.may_need_remedy(&serde_json::to_vec(&body).unwrap()));
        let plan = refuses.plan(&Demands::of(&body)).expect("a plan");
        assert_eq!(plan.remedies, vec![Remedy::DropWebSearchMaxUses]);
        let mut out = body.clone();
        assert_eq!(plan.apply(&mut out), vec!["drop_web_search_max_uses"]);
        assert_eq!(
            out["tools"],
            json!([{"type": "web_search_20250305", "name": "web_search"}])
        );
        assert_eq!(out["messages"], body["messages"]);

        // Absent is the cap honoured, as everywhere else.
        assert!(Capabilities::default().serves(&Demands::of(&body)));
        let uncapped = json!({"tools": [{"type": "web_search_20250305", "name": "web_search"}]});
        assert!(refuses.serves(&Demands::of(&uncapped)));
    }

    #[test]
    fn a_structured_output_refusal_has_no_remedy() {
        let refuses = Capabilities {
            supports_native_structured_output: Some(false),
            ..Capabilities::default()
        };
        let body = json!({"output_config": {"format": {"type": "json_schema"}}});
        assert!(refuses.plan(&Demands::of(&body)).is_none());
    }

    #[test]
    fn every_captured_refusal_is_remediable_and_none_stays_refused() {
        // The other half of the corpus assertion: after remedies, t1 serves
        // every request it previously rejected -- except any whose only gap has
        // no remedy, which there are none of in this corpus.
        let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
        let mut remedied_count = 0;
        for case in corpus["cases"].as_array().expect("cases") {
            let name = case["name"].as_str().expect("name");
            let mut body = case["body"].clone();
            let demands = Demands::of(&body);
            let plan = haiku()
                .plan(&demands)
                .unwrap_or_else(|| panic!("{name}: no plan"));
            if plan.is_empty() {
                continue;
            }
            plan.apply(&mut body);
            let after = Demands::of(&body);
            assert!(
                haiku().serves(&after),
                "{name}: still refused after remedies, unmet={:?}",
                haiku().unmet(&after)
            );
            remedied_count += 1;
        }
        assert_eq!(remedied_count, 21);
    }

    /// Captured traffic, reduced to what [`Demands`] reads. See the file's own
    /// `_comment` for what the reduction keeps and what it throws away.
    const CORPUS: &str = include_str!("../data/capability-corpus.json");

    #[test]
    fn the_captured_corpus_separates_exactly() {
        // This is the assertion the whole module exists to satisfy: every
        // request the cluster refused asks t1 for something it does not do, and
        // no request it served does. 21 and 25 when this was written.
        let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
        let cases = corpus["cases"].as_array().expect("cases");
        assert!(cases.len() >= 46, "corpus shrank: {}", cases.len());

        let (mut refused, mut served) = (0, 0);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let expected_to_serve = case["served_by_t1"].as_bool().expect("served_by_t1");
            let unmet = haiku().unmet(&Demands::of(&case["body"]));

            assert_eq!(
                unmet.is_empty(),
                expected_to_serve,
                "{name}: expected served={expected_to_serve}, unmet={unmet:?}"
            );
            if expected_to_serve {
                served += 1;
            } else {
                refused += 1;
            }
        }
        assert_eq!((refused, served), (21, 25));
    }

    /// Haiku 4.5 as the shipped config annotates it, window included.
    fn haiku_with_window() -> Capabilities {
        Capabilities {
            max_input_tokens: Some(200_000),
            ..haiku()
        }
    }

    #[test]
    fn a_window_under_1m_declines_the_long_context_beta() {
        assert!(haiku_with_window().declines_long_context());
    }

    /// The polarity rule. Sonnet, Opus and Fable declare no window, and must
    /// keep the beta -- stripping it there would quietly cap a 1M session at
    /// 200K, which is a worse bug than the 400 being fixed because nothing
    /// reports it.
    #[test]
    fn an_undeclared_window_keeps_the_beta() {
        assert!(!Capabilities::default().declines_long_context());
        assert!(!haiku().declines_long_context());
    }

    /// A model that genuinely has the window can honour the beta. The
    /// comparison is `<`, not `<=`.
    #[test]
    fn a_1m_window_keeps_the_beta() {
        let millionaire = Capabilities {
            max_input_tokens: Some(1_000_000),
            ..Capabilities::default()
        };
        assert!(!millionaire.declines_long_context());
    }

    /// The two halves compose, and this is the case that shows why stripping is
    /// safe. A conversation too large for the window is refused outright --
    /// `ContextWindow` has no remedy -- so routing drops the model before the
    /// header is ever touched. There is no path that strips the beta and then
    /// sends an oversized prompt to a 200K model.
    #[test]
    fn stripping_cannot_smuggle_an_oversized_prompt_into_a_small_window() {
        let oversized = Demands {
            context_tokens: 900_000,
            ..Demands::default()
        };
        let capabilities = haiku_with_window();

        // It would strip, if it were ever asked to.
        assert!(capabilities.declines_long_context());
        // But it is not eligible to be asked.
        assert!(matches!(
            capabilities.unmet(&oversized).as_slice(),
            [Unmet::ContextWindow { .. }]
        ));
        assert!(capabilities.plan(&oversized).is_none());
    }

    /// The other half of the same composition: a turn that *fits* is served on
    /// the small model, which is the case the strip exists for. The failing
    /// request that prompted this was a trivial first turn in a `[1m]` session.
    #[test]
    fn a_turn_that_fits_is_served_once_the_beta_is_gone() {
        let small = Demands {
            context_tokens: 12_000,
            ..Demands::default()
        };
        let capabilities = haiku_with_window();

        assert!(capabilities.serves(&small));
        assert!(capabilities.declines_long_context());
    }

    #[test]
    fn gemini_demands_and_remedies_cover_thinking_level_google_search_and_images() {
        let req = json!({
            "contents": [{
                "role": "user",
                "parts": [
                    {"text": "search and inspect"},
                    {"inlineData": {"mimeType": "image/jpeg", "data": "/9j/4AAQ"}}
                ]
            }],
            "tools": [
                {"functionDeclarations": [{"name": "read_file"}]},
                {"googleSearch": {}}
            ],
            "generationConfig": {
                "maxOutputTokens": 16000,
                "thinkingConfig": {"thinkingLevel": "XHIGH", "includeThoughts": true}
            }
        });
        let demands = Demands::of(&req);
        assert_eq!(demands.effort, Some(Effort::XHigh));
        assert!(demands.hosted_search);
        assert!(demands.image_input);
        assert_eq!(demands.max_tokens, Some(16000));

        let caps = Capabilities {
            supports_hosted_search: Some(false),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::Medium, Effort::High]),
            ..Capabilities::default()
        };
        assert!(caps.may_need_remedy(&serde_json::to_vec(&req).unwrap()));
        let mut reshaped = req.clone();
        let applied = caps.remedy_gemini(&mut reshaped);
        assert!(
            applied.contains(&"drop_hosted_search".to_string()),
            "{applied:?}"
        );
        assert!(
            applied.contains(&"clamp_effort:high".to_string()),
            "{applied:?}"
        );
        assert_eq!(
            reshaped["generationConfig"]["thinkingConfig"]["thinkingLevel"],
            json!("HIGH")
        );
        assert_eq!(reshaped["tools"].as_array().unwrap().len(), 1);
    }
}
