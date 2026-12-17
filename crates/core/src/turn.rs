//! Which requests carry a routing decision.
//!
//! A coding agent turns one developer ask into a long run of API calls: the
//! ask itself, then a tool result, then another, for a median of six and a
//! maximum of sixty-three. Routing decides once, at the ask, and everything
//! that follows serves on the model that decision picked. So the first
//! question the router asks of a request is not "which model" but "is this
//! mine to decide".
//!
//! Getting it wrong is not a small error. Re-deciding mid-turn moves a
//! conversation off a warm cache for no reason; never deciding leaves the
//! client's default in place forever.
//!
//! Two harnesses, two different amounts of help. Codex states its own
//! structure in `x-codex-turn-metadata` -- a turn id that continuations
//! inherit, and whether the turn came from the developer, the harness, or a
//! subagent. Claude Code says nothing, so the shape of the request has to
//! answer it.
//!
//! The division of labour here is the same on both wires, which is what keeps
//! one type describing both: **structure says whether a turn is starting, and
//! the harness's own metadata says whose turn it is.** A request whose last
//! entry is a tool result is a continuation on any wire, header or no header.

use std::sync::OnceLock;

use regex::Regex;

use crate::config::Wire;

/// What a request is, from the router's point of view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Turn {
    /// The developer's own ask. This is where a routing decision is taken, and
    /// it holds until the next one.
    User,
    /// A turn the harness started for itself. It is routed -- it is a real
    /// call that costs real money -- but it never changes what the session's
    /// own turns are served on. See [`HarnessPrompt`].
    Harness(HarnessPrompt),
    /// A subagent's turn. A decision of its own, on its own lineage: the
    /// conversation is separate from the one the developer is watching.
    Subagent,
    /// Inside a turn already under way -- a tool result coming back, a
    /// continuation the harness drove. Serves on whatever the turn was
    /// decided onto.
    Continuation,
    /// The body is not one we can read this way. Nothing is decided, and the
    /// caller serves the model the client asked for.
    ///
    /// Distinct from [`Turn::Continuation`] on purpose: a continuation is a
    /// positive finding about a request we understood, and treating an
    /// unreadable body as one would silently pin every such request to a
    /// session it may have nothing to do with.
    Indeterminate,
}

impl Turn {
    /// Whether a routing decision is taken here.
    ///
    /// The exact complement of [`Turn::inherits`], and that is the whole
    /// definition: a request either serves on a decision already taken for its
    /// lineage, or it takes one. There is no third thing, and expressing it as
    /// a complement is what stops the two drifting apart again.
    ///
    /// **They did drift, and it cost the milestone its meaning.** This used to
    /// read `User | Harness(_) | Subagent` — every harness prompt a decision of
    /// its own — while the branch table said a `NextPromptSuggestion` inherits.
    /// Both could not be the behaviour. The suggestion call reads a median 57k
    /// tokens off the *main thread's* prefix
    /// ([`HarnessPrompt::has_own_lineage`]), so deciding for it separately
    /// forks the conversation and pays to rebuild it: routing that class to a
    /// cheap tier is a cost *increase* of roughly one 57k-token cache write per
    /// user turn, which surfaces as "auto is more expensive than Opus" and is
    /// very hard to attribute. R1 left the disagreement in place deliberately,
    /// because nothing read either function yet; R3 is the milestone that acts
    /// on the table, so the definition moves with the behaviour.
    pub fn decides(self) -> bool {
        !self.inherits()
    }

    /// Whether the decision taken here is stored against this request's own
    /// lineage, and so governs the calls that follow it.
    ///
    /// > **A request pins iff its routing decision is stored under its own pin
    /// > key.**
    ///
    /// That is the whole rule, and it is worth stating in those terms because
    /// the obvious paraphrase — "only the developer's own turn pins" — is what
    /// this used to say, and it was wrong in a way that cost real money.
    ///
    /// Pinning is a subset of [`Turn::decides`]: nothing pins without deciding.
    /// The only legitimate exclusion is a **harness prompt**, and it is excluded
    /// for a reason about keys rather than about importance. A
    /// `NextPromptSuggestion` provably rides the main thread's prefix
    /// ([`HarnessPrompt::has_own_lineage`] — 10/10 sharing the anchor), and
    /// sharing a conversation's prefix means sharing its
    /// `(session_id, agent_id)`. If it pinned, it would overwrite the
    /// developer's decision with the cheapest tier once per turn.
    ///
    /// **A subagent pins.** The guard that used to exclude it —
    /// *"a subagent runs on a lineage of its own and must not drag the main
    /// thread with it"* — was written when the pin was implicitly
    /// session-scoped and nothing had a key of its own, so overwriting the
    /// parent's entry was the only failure available. Under
    /// [`crate::lineage::Lineage`] a subagent writes its own entry and cannot
    /// reach the parent's, which makes the guard redundant — and then harmful,
    /// because `decides()` is true for `Subagent`: the pair said *take a
    /// routing decision, apply it to this one API call, then discard it*, so
    /// every continuation of that subagent found no pin and fell back to the
    /// default tier. Coherent for a harness prompt, which genuinely is one
    /// call. Not coherent for a lineage several calls long, and docs/internal/v0-plan.md
    /// puts subagents at 47% of captured bytes.
    pub fn pins(self) -> bool {
        matches!(self, Turn::User | Turn::Subagent)
    }

    /// Whether this request serves on whatever the turn was already decided
    /// onto, rather than on a decision of its own.
    ///
    /// The third question of the routing branch table, and the one that does
    /// *not* split on named-versus-harness. What it splits on is **whose cache
    /// prefix this call reads.**
    ///
    /// A continuation is mid-turn. A `NextPromptSuggestion` rides the
    /// developer's prefix — 10/10 sharing the anchor — so it inherits too, and
    /// routing it anywhere else forks the conversation and pays to rebuild it.
    /// An `Indeterminate` body inherits because we could not tell, and a switch
    /// mid-tool-loop is worse than a guess.
    ///
    /// An own-lineage harness call does not inherit: it reads a prefix of its
    /// own, so one rebuild on a cheap model buys every later call and the rules
    /// send it there. That also makes it no evidence about whether the
    /// developer's cache is still warm, which is why it must not refresh the
    /// developer's pin — the security monitor fires on its own schedule and
    /// would otherwise keep a dead conversation's decision alive.
    ///
    /// **This overlaps [`Turn::decides`], and the overlap is a real
    /// disagreement rather than a wording problem.** `decides` answers the
    /// older, looser question — is this a billable call the config has rules
    /// for — and returns true for *every* harness prompt. The branch table says
    /// a no-own-lineage harness call **inherits** instead, because routing it
    /// anywhere but the developer's model forks a 57k-token prefix. So a
    /// `NextPromptSuggestion` currently answers true to both.
    ///
    /// Where they disagree, this one is the behaviour. `decides` is used by
    /// nothing but tests today; narrowing it to
    /// `User | Subagent | Harness(own lineage)` belongs with the branch table
    /// that acts on it, and is deliberately not done here — R1 records and
    /// applies nothing, so changing it now would move a definition without
    /// moving any behaviour with it.
    pub fn inherits(self) -> bool {
        match self {
            Turn::Continuation | Turn::Indeterminate => true,
            Turn::Harness(prompt) => !prompt.has_own_lineage(),
            Turn::User | Turn::Subagent => false,
        }
    }

    /// The name recorded on a capture.
    pub fn as_str(self) -> &'static str {
        match self {
            Turn::User => "user",
            Turn::Harness(_) => "harness",
            Turn::Subagent => "subagent",
            Turn::Continuation => "continuation",
            Turn::Indeterminate => "indeterminate",
        }
    }
}

/// A call the harness makes for its own purposes, on the developer's behalf
/// but not at the developer's request.
///
/// These are turn *starts* by every structural test -- they carry a fresh user
/// message, the full conversation, the same tools -- and on captured traffic
/// they outnumber real asks four to one. Routing them as developer asks would
/// send a classifier call after each one and let a title-generation prompt
/// decide what the next hour of work runs on.
///
/// The list is matched from captures rather than inferred, and every match is
/// recorded, so a client release that changes the wording shows up as a shift
/// in the distribution rather than as quietly worse routing. That is the same
/// discipline the unsupported-field lists use, for the same reason: these are
/// strings the client owns and we do not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HarnessPrompt {
    /// Claude Code's safety check on its own agent. Cheapest tier, always: it
    /// reads a 125KB system prompt that is identical every time, so one cache
    /// build pays for hundreds of calls.
    SecurityMonitor,
    /// The "what might you type next" hint under the prompt box.
    NextPromptSuggestion,
    /// Naming the conversation for the session list.
    ConversationTitle,
    /// A slash command echoed back into the conversation.
    SlashCommandEcho,
    /// The one-line "what is the agent doing right now" caption, asked for in
    /// the present participle and rendered under the spinner.
    ///
    /// Found by classifying: 36 of the first 108 turns the shadow classifier
    /// ran on were this, and because the prompt asks the model to name the file
    /// or function it just touched, it does not land in `other` where a junk
    /// answer would be obvious -- it reads as exploration. It was 76% of
    /// `coding:explore`, the largest bucket in the distribution, which is
    /// exactly the shape of error that would have been invisible had the
    /// classifier been wired to route on its first day.
    ActivitySummary,
    /// A one-token call whose only purpose is to read the rate-limit headers
    /// off the response.
    QuotaProbe,
    /// A turn Codex started on its own account rather than the developer's,
    /// stated by the harness as `thread_source: system`.
    ///
    /// Unlike the Claude Code entries above, nothing here is inferred: the
    /// harness names it. What it is *for* -- compaction, review, something
    /// else -- is deliberately not recorded, because the header does not say
    /// and the body of these calls is three items long.
    HarnessThread,
    /// pi's context compaction: the conversation so far, sent back as one
    /// user message under a system prompt of pi's own, asking for a checkpoint
    /// summary to continue from. A turn start by structure, and pi drops its
    /// session header on it -- so read as a developer ask it was classified,
    /// and labelled `coding:plan`.
    ConversationSummary,
    /// Claude Code's check on an agent whose developer walked away: its own
    /// system prompt over one message (the agent's state, its tool calls so
    /// far, the developer's last ask and the tail of the agent's output),
    /// deciding which of four states the agent is in and whether to notify the
    /// developer's phone.
    ///
    /// Seven calls in one session on 2026-09-09 (2.1.266), none in prod
    /// through 2026-10-27, and the same opening in 2.1.311. Read as a
    /// developer ask, it pins: classified on `auto`, and even on named traffic
    /// the writer sets the session's pin to the small model it names.
    AwayNotification,
    /// Codex's auto-review: a thread of its own that reviews an action waiting
    /// on approval, stated by the harness as `thread_source: guardian_review`
    /// (`x-openai-subagent: guardian`). Like `HarnessThread`, named rather
    /// than inferred.
    ///
    /// No call in the session spawns it, so read as a developer ask it was a
    /// subagent with no spawn: 21 threads in prod (0.165 and 0.166, through
    /// 2026-11-02), each mined as a `coding:review` task and dropped.
    GuardianReview,
    /// Claude Code telling the agent that a background task finished or
    /// reported something: a background Bash command, a Monitor's event, a
    /// Monitor expiring. It sends a request of its own, whose last message is
    /// nothing but a `<system-reminder>` ("[SYSTEM NOTIFICATION - NOT USER
    /// INPUT] … automated background-task event"). Its local transcript shows
    /// the same event as a `<task-notification>`, so a filter written against
    /// one form misses the other.
    ///
    /// The agent carrying on, on the main thread's conversation: nobody typed
    /// anything. Read as a developer ask, it was classified and took a routing
    /// decision of its own, and mining kept it as an empty turn: 45 of 225
    /// script entries over the first study's 9 sessions (2026-11-10).
    BackgroundEvent,
}

impl HarnessPrompt {
    /// Every kind, so that a config file naming one can be checked against the
    /// list rather than against a guess.
    ///
    /// The same shape as [`crate::classify::TaskType::ALL`] and for the same
    /// reason: `routing.rules` match on these names, and a rule that says
    /// `security_moniter` would otherwise parse, match nothing, route nothing
    /// and look configured — the `NormalizationNotes` failure exactly.
    pub const ALL: [HarnessPrompt; 11] = [
        HarnessPrompt::SecurityMonitor,
        HarnessPrompt::NextPromptSuggestion,
        HarnessPrompt::ConversationTitle,
        HarnessPrompt::SlashCommandEcho,
        HarnessPrompt::ActivitySummary,
        HarnessPrompt::QuotaProbe,
        HarnessPrompt::HarnessThread,
        HarnessPrompt::ConversationSummary,
        HarnessPrompt::AwayNotification,
        HarnessPrompt::GuardianReview,
        HarnessPrompt::BackgroundEvent,
    ];

    /// A name from config or a capture, back to the kind.
    ///
    /// Written in terms of [`HarnessPrompt::ALL`] and [`HarnessPrompt::as_str`]
    /// so the three cannot drift: adding a variant without adding it to `ALL`
    /// is what the round-trip test catches.
    pub fn parse(text: &str) -> Option<HarnessPrompt> {
        HarnessPrompt::ALL
            .into_iter()
            .find(|prompt| prompt.as_str() == text)
    }

    /// Whether this call reads a cache prefix of its own, or shares the
    /// developer's.
    ///
    /// The distinction decides whether forcing it to the cheapest tier saves
    /// money or costs it, and the two classes genuinely differ. The security
    /// monitor has its own system prompt and shares nothing, so one rebuild on
    /// a cheap model buys every later call. A suggestion call reads a median
    /// 57k tokens off the *main thread's* prefix, so sending it to another
    /// model forks a second copy of the conversation and pays to build it.
    ///
    /// Both reference gateways send housekeeping to the cheapest tier
    /// unconditionally. On this traffic that is right for one class and wrong
    /// for the other.
    pub fn has_own_lineage(self) -> bool {
        match self {
            HarnessPrompt::SecurityMonitor => true,
            HarnessPrompt::ConversationTitle => true,
            // Reads nothing at all, so there is no lineage to fork.
            HarnessPrompt::QuotaProbe => true,
            // Measured, not assumed: 16 captured calls carry 11 distinct
            // `prompt_cache_key` values and never the main thread's.
            HarnessPrompt::HarnessThread => true,
            // Its own system prompt over a transcript in one user message: it
            // reads nothing of the conversation's cached prefix.
            HarnessPrompt::ConversationSummary => true,
            // A 16k-character system prompt of its own over one message: it
            // reads nothing of the conversation's cached prefix.
            HarnessPrompt::AwayNotification => true,
            // `history_initialization: new`: a history of its own, not a fork
            // of the developer's.
            HarnessPrompt::GuardianReview => true,
            HarnessPrompt::NextPromptSuggestion => false,
            HarnessPrompt::SlashCommandEcho => false,
            // Sent on the main thread's conversation, so it reads the
            // developer's prefix rather than one of its own.
            HarnessPrompt::ActivitySummary => false,
            // The main thread's conversation going on: it inherits the turn's
            // model, as a continuation does.
            HarnessPrompt::BackgroundEvent => false,
        }
    }

    /// Whether the session rebuild leaves this call out as the agent's own,
    /// apart from the conversation. A background task's event is the one
    /// harness turn that is the conversation: the agent answers it, and what
    /// it does next is the developer's work going on.
    pub fn is_side_call(self) -> bool {
        self != HarnessPrompt::BackgroundEvent
    }

    /// The name recorded on a capture, so drift is a query rather than a
    /// surprise.
    pub fn as_str(self) -> &'static str {
        match self {
            HarnessPrompt::SecurityMonitor => "security_monitor",
            HarnessPrompt::NextPromptSuggestion => "next_prompt_suggestion",
            HarnessPrompt::ConversationTitle => "conversation_title",
            HarnessPrompt::SlashCommandEcho => "slash_command_echo",
            HarnessPrompt::ActivitySummary => "activity_summary",
            HarnessPrompt::QuotaProbe => "quota_probe",
            HarnessPrompt::HarnessThread => "harness_thread",
            HarnessPrompt::ConversationSummary => "conversation_summary",
            HarnessPrompt::AwayNotification => "away_notification",
            HarnessPrompt::GuardianReview => "guardian_review",
            HarnessPrompt::BackgroundEvent => "background_event",
        }
    }
}

/// Drop the harness's injected blocks, leaving what a person (or a dispatching
/// agent) actually wrote.
///
/// A direct port of `classify-turns.ts`'s `stripReminders`, including the
/// non-greedy match and the trailing-whitespace cleanup, because the prompt was
/// benchmarked against text this function produced.
///
/// It is not a nicety on this path. One captured subagent start ran 17,911
/// characters, of which 11,312 were an injected `CLAUDE.md`; classify it
/// unstripped and the answer describes the repo's coding standards rather than
/// the task.
pub fn strip_reminders(text: &str) -> String {
    static REMINDER: OnceLock<Regex> = OnceLock::new();
    static TRAILING: OnceLock<Regex> = OnceLock::new();
    // Both patterns are literal and compile-tested below, so a failure here is
    // a bug in this file rather than anything a request can cause.
    let reminder = REMINDER.get_or_init(|| {
        Regex::new(r"(?is)<system-reminder>.*?</system-reminder>").expect("literal pattern")
    });
    let trailing = TRAILING.get_or_init(|| Regex::new(r"[ \t]+\n").expect("literal pattern"));
    let without = reminder.replace_all(text, " ");
    trailing.replace_all(&without, "\n").trim().to_string()
}

/// Injected `user`-role content that is the harness talking, not a person.
///
/// A port of `classify-turns.ts`'s `SYNTHETIC_USER_RE`, tags and all, including
/// its generic `<…command-*>` match so a new tag variant does not leak through
/// as a real prompt.
///
/// Every marker must open the text, which callers pass one block at a time with
/// reminders stripped. The harness's own blocks always start with theirs. The
/// port matched a command tag or a refused tool's text anywhere, so a
/// developer who pasted a transcript, or asked about one of the markers, had
/// their ask dropped as machinery. "Tool loaded." is Claude Code's whole text
/// beside a ToolSearch result, so it must be the whole block. "[Image:
/// original WxH, displayed at WxH. …]" is its note beside a Read of an image.
///
/// This is the complement of the harness list in turn detection, not a
/// duplicate of it: that one drops whole API calls that are not turns, this one
/// drops injected content *inside* a turn that is otherwise real. They overlap
/// only on `<command-name>`, and both are needed — a developer who runs
/// `/model` and then types a question produces one message carrying the command
/// echo, its stdout, and the question.
///
/// Codex's `<codex_internal_context>` is its own text, except the `user_goal`
/// block that says what the developer did ([`codex_user_goal`]).
pub fn is_synthetic(text: &str) -> bool {
    static SYNTHETIC: OnceLock<Regex> = OnceLock::new();
    SYNTHETIC
        .get_or_init(|| {
            Regex::new(
                r"(?i)^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|^</?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^<environment_context>|^Tool loaded\.$|^\[Image: original \d+x\d+, displayed at \d+x\d+\.",
            )
            .expect("literal pattern")
        })
        .is_match(text)
        || (text.starts_with(CODEX_INTERNAL_CONTEXT) && codex_user_goal(text).is_none())
}

const CODEX_INTERNAL_CONTEXT: &str = "<codex_internal_context";

/// Claude Code's wrapper around what the developer typed while the agent
/// worked, which it delivers as a text block beside the next tool results.
const MID_TURN_OPENING: &str = "The user sent a new message while you were working:";
const MID_TURN_CLOSING: &str =
    "\n\nThis is how Claude Code surfaces messages the user sends mid-turn";

/// What the developer typed mid-turn, without the sentences Claude Code wraps
/// it in; any other text as it is. Takes a block with reminders stripped.
pub fn unwrap_mid_turn(text: &str) -> &str {
    match text.strip_prefix(MID_TURN_OPENING) {
        Some(rest) => rest.split(MID_TURN_CLOSING).next().unwrap_or(rest).trim(),
        None => text,
    }
}

/// What the developer did with Codex's `/goal`, which sends no message of its
/// own: the lines of the `user_goal` block Codex declares it in -- `User set
/// the goal: "…"`, `User cleared the goal.`, a status it set. Codex follows a
/// goal with a `goal` block of its own, the instructions it continues on.
pub fn codex_user_goal(text: &str) -> Option<&str> {
    text.trim()
        .strip_prefix(r#"<codex_internal_context source="user_goal">"#)?
        .strip_suffix("</codex_internal_context>")
        .map(str::trim)
}

/// What one request says about the turn it belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnRead {
    pub turn: Turn,
    /// The harness's own identifier for this turn, when it states one.
    ///
    /// Continuations inherit it, which makes it the natural key for "what did
    /// we decide for this turn" -- no inference, no heuristic grouping. Only
    /// Codex supplies one today; on Claude Code this is `None` and the
    /// equivalent grouping comes from the cache lineage instead.
    pub turn_id: Option<String>,
}

impl TurnRead {
    fn plain(turn: Turn) -> Self {
        Self {
            turn,
            turn_id: None,
        }
    }
}

/// Read one request.
///
/// `header` looks up an inbound request header by lowercase name. It is a
/// closure rather than a map so this stays free of any HTTP type -- the same
/// reason config takes an env lookup.
pub fn read<'a>(wire: Wire, header: impl Fn(&str) -> Option<&'a str>, body: &[u8]) -> TurnRead {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return TurnRead::plain(Turn::Indeterminate);
    };
    read_of(wire, header, &value)
}

/// As [`read`], for a caller that has already parsed the body.
///
/// The routing path parses once and asks both questions of the result — this
/// one and [`crate::cache::anchors_of`] — because the bodies involved run to
/// 150KB and parsing one twice to answer two questions about it is work for
/// nothing.
pub fn read_of<'a>(
    wire: Wire,
    header: impl Fn(&str) -> Option<&'a str>,
    value: &serde_json::Value,
) -> TurnRead {
    match wire {
        Wire::AnthropicMessages => read_anthropic(value),
        Wire::OpenaiResponses => read_responses(header, value),
        Wire::GeminiGenerateContent => read_gemini(value),
        // Nothing we serve sends one, and guessing at a shape we have never
        // captured would be a decision made on no evidence.
        Wire::OpenaiChatCompletions => TurnRead::plain(Turn::Indeterminate),
    }
}

/// Claude Code's `anthropic_messages` body.
fn read_anthropic(value: &serde_json::Value) -> TurnRead {
    let Some(ask) = trailing_ask(value) else {
        return TurnRead::plain(match side_thread(value) {
            Some(prompt) => Turn::Harness(prompt),
            None => Turn::Continuation,
        });
    };
    match harness_prompt(value, &ask) {
        Some(prompt) => TurnRead::plain(Turn::Harness(prompt)),
        None => TurnRead::plain(Turn::User),
    }
}

/// Google GenAI `v1beta` (`gemini_generate_content`) body, including
/// Antigravity (`agy` CLI, Antigravity IDE, Antigravity 2.0) prompts.
fn read_gemini(value: &serde_json::Value) -> TurnRead {
    let gen_config = value
        .get("generationConfig")
        .or_else(|| value.get("generation_config"));
    if gen_config
        .and_then(|gc| {
            gc.get("maxOutputTokens")
                .or_else(|| gc.get("max_output_tokens"))
        })
        .and_then(serde_json::Value::as_u64)
        .is_some_and(|max| max <= QUOTA_PROBE_MAX_TOKENS)
    {
        return TurnRead::plain(Turn::Harness(HarnessPrompt::QuotaProbe));
    }

    if gemini_requests_a_title(gen_config) {
        return TurnRead::plain(Turn::Harness(HarnessPrompt::ConversationTitle));
    }

    for sys in crate::gemini::system_instruction_texts(value) {
        let trimmed = sys.trim_start();
        if (trimmed.contains("PolicyGuardian") && !trimmed.contains("<user_information>"))
            || trimmed.starts_with(SECURITY_MONITOR_OPENING)
        {
            return TurnRead::plain(Turn::Harness(HarnessPrompt::SecurityMonitor));
        }
        let lower = trimmed.to_ascii_lowercase();
        if (lower.contains("context summarization assistant")
            || lower.contains("summarize the conversation history")
            || lower.contains("<context_summary>"))
            && !trimmed.contains("<user_information>")
        {
            return TurnRead::plain(Turn::Harness(HarnessPrompt::ConversationSummary));
        }
        if (lower.starts_with("generate a concise title")
            || lower.starts_with("generate a short title")
            || lower.starts_with("summarize the conversation title")
            || lower.contains("title for this conversation"))
            && !trimmed.contains("<user_information>")
        {
            return TurnRead::plain(Turn::Harness(HarnessPrompt::ConversationTitle));
        }
    }

    let Some(contents) = value.get("contents").and_then(serde_json::Value::as_array) else {
        return TurnRead::plain(Turn::Indeterminate);
    };
    let Some(last) = contents.last() else {
        return TurnRead::plain(Turn::Continuation);
    };
    if last
        .get("role")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("user")
        == "model"
    {
        return TurnRead::plain(Turn::Continuation);
    }

    let Some(parts) = last.get("parts").and_then(serde_json::Value::as_array) else {
        return TurnRead::plain(Turn::Continuation);
    };
    let has_fn_response = parts
        .iter()
        .any(|p| p.get("functionResponse").is_some() || p.get("function_response").is_some());

    let conv_id = crate::gemini::antigravity_conversation_id(value);
    if !has_fn_response
        && contents.len() == 1
        && crate::gemini::antigravity_subagent_parent_id(value, conv_id.as_deref()).is_some()
        && !parts.iter().any(|p| {
            p.get("text")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|t| t.trim_start().starts_with("<CONTEXT_SUMMARY>"))
        })
    {
        return TurnRead::plain(Turn::Subagent);
    }

    let mut has_user_request = false;
    let mut has_system_message = false;
    let mut has_real_text = false;
    let mut has_media = false;
    for part in parts {
        if part.get("inlineData").is_some() || part.get("inline_data").is_some() {
            has_media = true;
        }
        if let Some(text) = part.get("text").and_then(serde_json::Value::as_str) {
            if let Some(unwrapped) = crate::gemini::unwrap_user_request(text) {
                if !unwrapped.trim().is_empty() {
                    has_user_request = true;
                }
            } else if text.contains("<SYSTEM_MESSAGE>") {
                has_system_message = true;
            } else if text.trim_start().starts_with("<CONTEXT_SUMMARY>") {
                // Post-compaction summary context: not a new developer prompt.
            } else {
                let cleaned = strip_reminders(text);
                if !cleaned.trim().is_empty() && !is_synthetic(&cleaned) {
                    has_real_text = true;
                }
            }
        }
    }

    if has_user_request {
        return TurnRead::plain(Turn::User);
    }
    if has_fn_response {
        return TurnRead::plain(Turn::Continuation);
    }
    if has_media || has_real_text {
        TurnRead::plain(Turn::User)
    } else if has_system_message {
        TurnRead::plain(Turn::Harness(HarnessPrompt::BackgroundEvent))
    } else {
        TurnRead::plain(Turn::Continuation)
    }
}

fn gemini_requests_a_title(gen_config: Option<&serde_json::Value>) -> bool {
    let Some(gc) = gen_config else {
        return false;
    };
    let Some(schema) = gc
        .get("responseSchema")
        .or_else(|| gc.get("response_schema"))
        .or_else(|| gc.get("responseJsonSchema"))
        .or_else(|| gc.get("response_json_schema"))
    else {
        return false;
    };
    schema
        .get("properties")
        .and_then(serde_json::Value::as_object)
        .is_some_and(|props| props.len() == 1 && props.contains_key("title"))
}

/// The developer-visible text of the last message, when this request starts a
/// turn; `None` when it continues one.
///
/// Two things make this harder than reading `messages.last()`.
///
/// The first is the `mid-conversation-system` beta: Claude Code appends a
/// `system`-role entry to the conversation on 39.7% of captured requests, so
/// the raw last element is a system note rather than the turn. Reading it
/// without the skip called 336 of 414 continuations fresh asks -- the single
/// largest error available on this path, and silent.
///
/// The second is that a tool result arrives as a `user`-role message. The role
/// alone therefore says nothing. A message of tool results is the agent handing
/// itself a tool's output, and the turn goes on, unless text beside the results
/// survives reminders and the harness's own blocks ([`is_synthetic`]). That
/// text is what the developer typed while the agent worked, which a client
/// delivers with the next results (Claude Code wraps it: [`unwrap_mid_turn`]).
/// The developer asked, so the turn starts there.
fn trailing_ask(value: &serde_json::Value) -> Option<String> {
    let messages = value.get("messages")?.as_array()?;
    let last = messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(serde_json::Value::as_str) != Some("system"))?;

    if last.get("role").and_then(serde_json::Value::as_str) != Some("user") {
        return None;
    }
    match last.get("content") {
        Some(serde_json::Value::String(text)) => Some(text.clone()),
        Some(serde_json::Value::Array(blocks)) => {
            if blocks.iter().any(|b| block_type(b) == Some("tool_result")) {
                if let Some(plan) = trailing_approved_plan(value) {
                    return Some(plan);
                }
                let typed: Vec<String> = message_blocks(last)
                    .into_iter()
                    .filter(|text| !text.is_empty() && !is_synthetic(text))
                    .map(|text| unwrap_mid_turn(&text).to_string())
                    .collect();
                return (!typed.is_empty()).then(|| typed.join("\n"));
            }
            Some(
                blocks
                    .iter()
                    .filter(|b| block_type(b) == Some("text"))
                    .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
        }
        _ => None,
    }
}

fn block_type(block: &serde_json::Value) -> Option<&str> {
    block.get("type").and_then(serde_json::Value::as_str)
}

/// The approved plan, when this request's trailing message is the handoff out
/// of plan mode; `None` for every other tool result.
///
/// **Accepting a plan sends no user message.** Claude Code answers its own
/// `ExitPlanMode` call with a tool result carrying the approval and the plan,
/// and the conversation continues from there. Structurally that is
/// indistinguishable from a tool result coming back mid-loop, so the boundary
/// where a session stops planning and starts implementing -- the point where
/// the work changes most, and the one a router most wants to re-decide at --
/// was the single turn start this module could not see. Observed 2026-09-16 on
/// session `99526869`: the plan was approved at 17:30:07 and 192 calls of
/// implementation, $13.52, served on the tier the *planning* turn chose,
/// still labelled `coding:plan`.
///
/// Matched on the tool's **name**, reached through the id the result answers.
/// The name is API surface the harness owns and changing it would break its own
/// clients; the approval prose around it ("User has approved your plan") is
/// wording, and wording is exactly what drifted when [`requests_a_title`]
/// stopped matching. Resolving the id rather than scanning the conversation for
/// the name is what keeps every *later* tool result a continuation -- a scan
/// would reopen the turn on every call after the handoff, which is re-deciding
/// mid-turn on the longest turns we serve.
///
/// The plan is returned as the ask, and it is better evidence than most typed
/// asks: it names the work about to start rather than the work just finished.
/// [`crate::classify`] reads it through this same function, so the two cannot
/// disagree about which tool result is the boundary.
pub fn trailing_approved_plan(value: &serde_json::Value) -> Option<String> {
    let messages = value.get("messages")?.as_array()?;
    let last = messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(serde_json::Value::as_str) != Some("system"))?;
    if last.get("role").and_then(serde_json::Value::as_str) != Some("user") {
        return None;
    }
    let result = last
        .get("content")?
        .as_array()?
        .iter()
        .find(|b| block_type(b) == Some("tool_result"))?;
    let id = result
        .get("tool_use_id")
        .and_then(serde_json::Value::as_str)?;
    let answered = messages
        .iter()
        .filter(|m| m.get("role").and_then(serde_json::Value::as_str) == Some("assistant"))
        .flat_map(|m| {
            m.get("content")
                .and_then(serde_json::Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[])
        })
        .find(|b| {
            block_type(b) == Some("tool_use")
                && b.get("id").and_then(serde_json::Value::as_str) == Some(id)
        })?;
    if answered.get("name").and_then(serde_json::Value::as_str) != Some(EXIT_PLAN_MODE) {
        return None;
    }
    Some(tool_result_text(result))
}

/// A tool result's content, which arrives as a bare string or as blocks.
fn tool_result_text(result: &serde_json::Value) -> String {
    match result.get("content") {
        Some(serde_json::Value::String(text)) => text.clone(),
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The tool Claude Code calls to hand a plan back for approval.
const EXIT_PLAN_MODE: &str = "ExitPlanMode";

/// A turn start Claude Code produced for itself, or `None` for a real ask.
///
/// Structural signals are checked first and win where they exist: a
/// `max_tokens` of one and a schema demanding a title are properties of the
/// request, not wording, so they survive a client release. The rest are
/// openings matched verbatim from captures, because these calls are otherwise
/// indistinguishable from a developer ask -- same tools, same system prompt,
/// same model, same streaming.
fn harness_prompt(value: &serde_json::Value, ask: &str) -> Option<HarnessPrompt> {
    if value
        .get("max_tokens")
        .and_then(serde_json::Value::as_u64)
        .is_some_and(|max| max <= QUOTA_PROBE_MAX_TOKENS)
    {
        return Some(HarnessPrompt::QuotaProbe);
    }

    if requests_a_title(value) {
        return Some(HarnessPrompt::ConversationTitle);
    }

    // Checked against the system prompt before anything is checked against the
    // ask, because the monitor's ask is a *transcript of the conversation it
    // is watching*: a developer who ran a slash command has the echo of it
    // quoted inside, and matching openings against that text would read the
    // monitor as the thing it is monitoring.
    if system_blocks(value).any(|text| text.trim_start().starts_with(SECURITY_MONITOR_OPENING)) {
        return Some(HarnessPrompt::SecurityMonitor);
    }
    if system_blocks(value).any(|text| text.trim_start().starts_with(AWAY_NOTIFICATION_OPENING)) {
        return Some(HarnessPrompt::AwayNotification);
    }
    if system_blocks(value).any(|text| text.trim_start().starts_with(SUMMARIZER_OPENING)) {
        return Some(HarnessPrompt::ConversationSummary);
    }

    // Matched against the trailing message's *blocks* rather than against
    // `ask`, which is their join.
    //
    // Claude Code batches consecutive user-side content into one message as
    // separate text blocks -- session reminders, what the developer typed, a
    // slash command's echo, that command's stdout, then what they typed next.
    // So the join almost always begins with a `<system-reminder>`, and an
    // opening matched against it can never fire. That is why `slash_command_echo`
    // read zero over two days of cluster traffic while the echoes were plainly
    // there: not client drift, a test that could not see what it was testing.
    let blocks = trailing_blocks(value);
    let real: Vec<&str> = blocks
        .iter()
        .map(|text| text.as_str())
        .filter(|text| !text.is_empty() && !is_synthetic(text))
        .collect();

    // Every text block is machinery, so nothing was typed. Either the
    // developer ran a slash command and typed nothing after it, or the
    // harness is handing the agent a background task's event. Only a message
    // of nothing but text is the latter: an image the developer pasted, or the
    // tool result that approves a plan, is something sent.
    if real.is_empty() {
        if blocks
            .iter()
            .any(|text| text.trim_start().starts_with(SLASH_COMMAND_OPENING))
        {
            return Some(HarnessPrompt::SlashCommandEcho);
        }
        return only_text(value).then_some(HarnessPrompt::BackgroundEvent);
    }

    // The last real block is the ask. Anything before it is history the
    // developer has already had answered.
    let ask = real.last().map(|text| text.trim_start()).unwrap_or(ask);
    if ask.starts_with(SUGGESTION_MODE_OPENING) {
        return Some(HarnessPrompt::NextPromptSuggestion);
    }
    if ask.starts_with(ACTIVITY_SUMMARY_OPENING) {
        return Some(HarnessPrompt::ActivitySummary);
    }
    None
}

/// The trailing user message's text blocks, reminders stripped.
///
/// Empty when the trailing message is not one a developer could have written
/// into -- which the callers above have already established, so this only ever
/// returns nothing for a body that changed shape underneath us.
fn trailing_blocks(value: &serde_json::Value) -> Vec<String> {
    let Some(messages) = value.get("messages").and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let Some(last) = messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(serde_json::Value::as_str) != Some("system"))
    else {
        return Vec::new();
    };
    message_blocks(last)
}

/// Whether the trailing user message holds text and nothing else.
fn only_text(value: &serde_json::Value) -> bool {
    let last = value
        .get("messages")
        .and_then(serde_json::Value::as_array)
        .and_then(|messages| {
            messages
                .iter()
                .rev()
                .find(|m| m.get("role").and_then(serde_json::Value::as_str) != Some("system"))
        });
    match last.and_then(|m| m.get("content")) {
        Some(serde_json::Value::String(_)) => true,
        Some(serde_json::Value::Array(blocks)) => {
            blocks.iter().all(|b| block_type(b) == Some("text"))
        }
        _ => false,
    }
}

/// A message's text blocks, reminders stripped.
fn message_blocks(message: &serde_json::Value) -> Vec<String> {
    match message.get("content") {
        Some(serde_json::Value::String(text)) => vec![strip_reminders(text)],
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| block_type(b) == Some("text"))
            .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
            .map(strip_reminders)
            .collect(),
        _ => Vec::new(),
    }
}

/// The agent's own call a continuation belongs to, when it is not the
/// developer's turn going on.
///
/// A call on the main thread's prefix -- a suggestion, an activity summary --
/// can run a tool, and then the agent sends the result back in a second call
/// that ends in a `tool_result` like any continuation. What says whose it is,
/// is the last thing anyone asked: walking back past tool results and the
/// agent's replies to the latest user message with real text.
///
/// Only the prompts that share the main thread's prefix. They inherit exactly
/// as a continuation does, so reading their tool loops as theirs changes the
/// row and no routing decision; an own-lineage prompt would start deciding.
///
/// The ask can also come with the results themselves: Claude Code asks for an
/// activity summary while a parallel call is still running, appended to the
/// results back so far.
fn side_thread(value: &serde_json::Value) -> Option<HarnessPrompt> {
    let messages = value.get("messages")?.as_array()?;
    let last = messages
        .iter()
        .rev()
        .find(|m| m.get("role").and_then(serde_json::Value::as_str) != Some("system"))?;
    if let Some(prompt) = side_prompt(last) {
        return Some(prompt);
    }
    let asked = messages.iter().rev().find(|m| {
        m.get("role").and_then(serde_json::Value::as_str) == Some("user")
            && !m
                .get("content")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|blocks| blocks.iter().any(|b| block_type(b) == Some("tool_result")))
    })?;
    side_prompt(asked)
}

/// The prompt a user-role message asks, when it is one of the agent's own
/// that share the main thread's prefix.
fn side_prompt(message: &serde_json::Value) -> Option<HarnessPrompt> {
    if message.get("role").and_then(serde_json::Value::as_str) != Some("user") {
        return None;
    }
    let blocks = message_blocks(message);
    let ask = blocks
        .iter()
        .map(|text| text.trim_start())
        .rfind(|text| !text.is_empty() && !is_synthetic(text))?;
    if ask.starts_with(SUGGESTION_MODE_OPENING) {
        Some(HarnessPrompt::NextPromptSuggestion)
    } else if ask.starts_with(ACTIVITY_SUMMARY_OPENING) {
        Some(HarnessPrompt::ActivitySummary)
    } else {
        None
    }
}

/// A structured-output request whose schema asks for exactly a name for the
/// conversation.
///
/// Matched on the shape of the answer the client needs back rather than on the
/// prompt asking for it, for the reason the module header gives: the schema is
/// a property of the request and the wording is a string the client owns. That
/// held up -- the wording changed underneath us and the shape did not -- but
/// only after the field the shape is *read* from was widened; see
/// [`NAME_FIELD`].
///
/// The schema must ask for exactly one field. A lone string called `title` or
/// `name` is a label for the conversation; anything with a second field
/// alongside is a structured answer that happens to have one. The version of
/// this that searched the whole `output_config` for a key called `title`
/// matched those too, because `title` is a JSON Schema annotation keyword that
/// any schema may carry for documentation -- a false positive in the same
/// family as the miss above, and the one that sends a real ask to the cheapest
/// tier.
fn requests_a_title(value: &serde_json::Value) -> bool {
    let Some(schema) = value.pointer("/output_config/format/schema") else {
        return false;
    };
    // `required` when the schema states one and `properties` otherwise: the
    // `title` variant sent no `required`, so reading only that would drop the
    // client this was written for while fixing the one that replaced it.
    let fields: Vec<&str> = match schema.get("required").and_then(serde_json::Value::as_array) {
        Some(required) => required
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect(),
        None => match schema
            .get("properties")
            .and_then(serde_json::Value::as_object)
        {
            Some(properties) => properties.keys().map(String::as_str).collect(),
            None => return false,
        },
    };
    matches!(fields.as_slice(), [only] if *only == TITLE_FIELD || *only == NAME_FIELD)
}

/// The field a title request asks for, before and after Claude Code
/// 2.1.273.d90. The release reworded the prompt to ask for a kebab-case name
/// and renamed the field with it; both are the same call, and matching only
/// the older one read the newer as a developer ask -- which then took a
/// routing decision and pinned it.
const TITLE_FIELD: &str = "title";
const NAME_FIELD: &str = "name";

/// The system prompt, block by block rather than joined.
///
/// Joined is the wrong shape for the one question asked of it. Claude Code
/// sends the system prompt as three blocks and puts a billing header in the
/// first, so a prompt that unmistakably *opens* with a known line does not
/// open the concatenation — the version of this that tested the joined string
/// read every security-monitor call as a developer ask.
fn system_blocks(value: &serde_json::Value) -> impl Iterator<Item = &str> {
    let blocks = match value.get("system") {
        Some(serde_json::Value::String(text)) => vec![text.as_str()],
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    blocks.into_iter()
}

/// The system prompt of a Responses body: `instructions`, and the text of any
/// leading `system` or `developer` item (pi sends the latter).
fn responses_instructions(value: &serde_json::Value) -> impl Iterator<Item = &str> {
    let instructions = value
        .get("instructions")
        .and_then(serde_json::Value::as_str);
    let leading = value
        .get("input")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .take_while(|item| {
            matches!(
                item.get("role").and_then(serde_json::Value::as_str),
                Some("system" | "developer")
            )
        })
        .flat_map(|item| match item.get("content") {
            Some(serde_json::Value::String(text)) => vec![text.as_str()],
            Some(serde_json::Value::Array(parts)) => parts
                .iter()
                .filter_map(|p| p.get("text").and_then(serde_json::Value::as_str))
                .collect(),
            _ => Vec::new(),
        });
    instructions.into_iter().chain(leading)
}

/// Codex's `openai_responses` body, plus its turn metadata when it sent any.
///
/// The structural half mirrors the Anthropic path exactly: a trailing tool
/// output is a continuation, a trailing `user` message starts a turn. What the
/// header adds is *whose* turn -- and the id that ties continuations to it.
///
/// The fallback matters as much as the header. OpenCode speaks this wire and
/// sends no Codex headers at all (58 of 199 captured Responses requests), so a
/// reader that only knew how to read the header would decide nothing for that
/// harness.
fn read_responses<'a>(
    header: impl Fn(&str) -> Option<&'a str>,
    value: &serde_json::Value,
) -> TurnRead {
    let metadata = header(CODEX_TURN_METADATA_HEADER)
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
    let turn_id = metadata
        .as_ref()
        .and_then(|m| m.get("turn_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);

    let source = metadata
        .as_ref()
        .and_then(|m| m.get("thread_source"))
        .and_then(serde_json::Value::as_str);

    // Codex's auto-review is the harness's on every request of its thread,
    // its tool loop included: none of it is the developer's turn going on.
    if source == Some("guardian_review") {
        return TurnRead {
            turn: Turn::Harness(HarnessPrompt::GuardianReview),
            turn_id,
        };
    }

    if !starts_a_turn(value, source == Some("subagent")) {
        return TurnRead {
            turn: Turn::Continuation,
            turn_id,
        };
    }

    // The harness naming the conversation for its session list. On the
    // Anthropic wire this is declared in `output_config` and `requests_a_title`
    // reads it there; on this wire it arrives as an ordinary user item with
    // nothing to distinguish it but the words. 23 of 60 captured
    // `/v1/responses` turns were this, so leaving it unclassified would have
    // filed harness prompts as developer asks -- the same error
    // `ActivitySummary` records on the other wire.
    if responses_requests_a_title(value) {
        return TurnRead {
            turn: Turn::Harness(HarnessPrompt::ConversationTitle),
            turn_id,
        };
    }
    if responses_instructions(value).any(|text| text.trim_start().starts_with(SUMMARIZER_OPENING)) {
        return TurnRead {
            turn: Turn::Harness(HarnessPrompt::ConversationSummary),
            turn_id,
        };
    }

    let turn = match source {
        Some("subagent") => Turn::Subagent,
        // A turn the harness started for itself. It is a turn start by every
        // structural test, and it is not the developer's.
        Some("system") => Turn::Harness(HarnessPrompt::HarnessThread),
        // Either the header said `user`, or there was no header and the
        // structure is all we have. Both are a developer ask.
        _ => Turn::User,
    };
    TurnRead { turn, turn_id }
}

/// The title prompt as it arrives on the Responses wire.
///
/// Two signals, because the two harnesses lay the request out differently:
/// opencode opens its system/developer prompt with "You are a title generator"
/// (`TITLE_GENERATOR_OPENING`) and follows its instruction item with the
/// conversation being named; Codex sends no such prompt and puts its
/// instruction in the trailing user message.
///
/// Only the leading system/developer prompt and the current turn's trailing
/// `user` items (after the last non-user item) are checked, so an earlier
/// developer message that happened to ask "Generate a … title" cannot mark
/// every later turn in the conversation as a title side call.
fn responses_requests_a_title(value: &serde_json::Value) -> bool {
    static TITLE: OnceLock<Regex> = OnceLock::new();
    let title = TITLE.get_or_init(|| {
        Regex::new(r"(?i)^\W{0,2}Generate a [^\n]{0,60}title").expect("literal pattern")
    });

    if responses_instructions(value)
        .any(|text| text.trim_start().starts_with(TITLE_GENERATOR_OPENING))
    {
        return true;
    }

    let Some(items) = value.get("input").and_then(|i| i.as_array()) else {
        return false;
    };
    items
        .iter()
        .rev()
        .take_while(|item| item.get("role").and_then(serde_json::Value::as_str) == Some("user"))
        .any(|item| {
            responses_item_text(item)
                .iter()
                .any(|text| title.is_match(text.trim_start()))
        })
}

/// How opencode opens the prompt of a title request.
const TITLE_GENERATOR_OPENING: &str = "You are a title generator";

/// Text of one `input` item, whether its content is blocks or a bare string.
fn responses_item_text(item: &serde_json::Value) -> Vec<String> {
    match item.get("content") {
        Some(serde_json::Value::String(text)) => vec![text.clone()],
        Some(serde_json::Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

/// Whether the last input item opens something, rather than being the agent
/// feeding itself a tool's output.
///
/// Two shapes open a turn on this wire, and only one of them has a `role`.
///
/// The ordinary one is a trailing `user` message — a developer typing, an
/// OpenCode client, a Codex ask. The other is a **subagent spawn**, which ends
/// with an `agent_message`: the wire's inter-agent mailbox item, carrying
/// `{author, recipient, content}` and no `role` at all. Reading the role alone
/// called that a continuation, so the one real Codex spawn in the corpus
/// recorded a pin miss on all thirty of its calls and `Turn::Subagent` — the
/// centrepiece of the §9 correction — was exercised by constructed tests and
/// never by traffic.
///
/// **`spawned` is not belt-and-braces, and leaving it out reclassifies a turn
/// that must not move.** `agent_message` is the mailbox in *both* directions:
/// the parent hands the new thread a `NEW_TASK`, and the finished subagent
/// hands the parent back a `FINAL_ANSWER`. Both end an input array the same
/// way. But the second arrives mid-turn on the parent's own lineage — it
/// spawned, waited on a tool call, and is now reading the reply — so treating
/// it as a turn start would re-decide the developer's model in the middle of
/// their ask, against a warm cache, which is the one thing the pin exists to
/// prevent. The harness already separates them: the spawn carries
/// `thread_source: "subagent"` and the reply carries `user`. So structure says
/// something is opening and the metadata says whose it is, which is the
/// division of labour this module is built on.
fn starts_a_turn(value: &serde_json::Value, spawned: bool) -> bool {
    let Some(last) = value
        .get("input")
        .and_then(|i| i.as_array())
        .and_then(|i| i.last())
    else {
        return false;
    };
    if last.get("role").and_then(serde_json::Value::as_str) == Some("user") {
        // A subagent's result, delivered back to the parent as a user item
        // inside the turn that spawned it -- same `turn_id`. The parent was
        // waiting on it, so this continues that turn rather than starting one.
        return !is_subagent_notification(last);
    }
    spawned && last.get("type").and_then(serde_json::Value::as_str) == Some(AGENT_MESSAGE)
}

/// Codex's notice that a subagent finished, as captured from codex 0.162:
/// `{"role":"user","content":[{"type":"input_text","text":
/// "<subagent_notification>\n{\"agent_path\":…}"}]}`.
fn is_subagent_notification(item: &serde_json::Value) -> bool {
    let texts: Vec<&str> = match item.get("content") {
        Some(serde_json::Value::String(text)) => vec![text.as_str()],
        Some(serde_json::Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(serde_json::Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    !texts.is_empty()
        && texts
            .iter()
            .all(|text| text.trim_start().starts_with(SUBAGENT_NOTIFICATION_OPENING))
}

const SUBAGENT_NOTIFICATION_OPENING: &str = "<subagent_notification>";

/// The inter-agent mailbox item: one agent handing another a task or an answer.
const AGENT_MESSAGE: &str = "agent_message";

/// A `max_tokens` this small cannot produce an answer anyone reads; the call
/// exists for the rate-limit headers on the response.
const QUOTA_PROBE_MAX_TOKENS: u64 = 4;

/// Openings matched verbatim from captured traffic. These are strings the
/// client owns, so each match is recorded on the capture rather than only
/// branched on -- a client release that rewords one shows up as a shift in the
/// recorded distribution instead of as quietly worse routing.
const SUGGESTION_MODE_OPENING: &str = "[SUGGESTION MODE";
const SLASH_COMMAND_OPENING: &str = "<command-name>";
/// Matched verbatim from captures, like the openings above, and recorded as
/// `harness_prompt_kind` for the same reason: the client owns this string and
/// rewords it between releases, so drift shows up as this class emptying out
/// rather than as quietly worse routing.
const ACTIVITY_SUMMARY_OPENING: &str = "Describe your most recent action";
/// Deliberately *not* the plan's original signal of "125KB system prompt and
/// `max_tokens: 64`". Replayed over the corpus, four monitor calls arrived
/// with `max_tokens: 8192`, and a size-and-budget rule read every one of them
/// as a developer ask -- the expensive direction, since a monitor call carries
/// the whole 125KB prefix. The prompt's own first line separates all 432.
const SECURITY_MONITOR_OPENING: &str = "You are a security monitor for autonomous AI coding agents";

/// Claude Code's away-notification check: the same in 2.1.266 (captured) and
/// 2.1.311 (its binary).
const AWAY_NOTIFICATION_OPENING: &str =
    "A user kicked off a Claude Code agent to do a coding task and walked away.";

/// pi's compaction system prompt, on both its history summary and its
/// split-turn summary (pi 1.1, captured).
const SUMMARIZER_OPENING: &str = "You are a context summarization assistant.";

pub(crate) const CODEX_TURN_METADATA_HEADER: &str = "x-codex-turn-metadata";

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<&'static str> {
        None
    }

    fn anthropic(body: &str) -> TurnRead {
        read(Wire::AnthropicMessages, none, body.as_bytes())
    }

    fn responses(body: &str) -> TurnRead {
        read(Wire::OpenaiResponses, none, body.as_bytes())
    }

    #[test]
    fn a_typed_ask_is_the_developers_turn() {
        let got = anthropic(
            r#"{"model":"claude-opus-5","messages":[
                 {"role":"user","content":[{"type":"text","text":"add a retry to the writer"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
        assert!(got.turn.decides());
        assert!(got.turn.pins());
    }

    #[test]
    fn a_tool_result_continues_the_turn_despite_the_user_role() {
        // The role says `user` because that is how the protocol carries a tool
        // result. Deciding on the role alone re-routes mid-turn, every turn.
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":[{"type":"text","text":"fix the build"}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"bash","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
        assert!(!got.turn.decides());
    }

    /// A client delivers what the developer typed while the agent worked
    /// beside the next tool results (Claude Code's mid-turn messages). It is
    /// the developer asking, so the request starts a turn, whatever the client.
    #[test]
    fn a_message_typed_beside_tool_results_starts_a_turn() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":"fix the build"},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"},
                                           {"type":"text","text":"also update the docs"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
        assert!(got.turn.decides());
    }

    /// Only text that survives reminders and the harness's own blocks counts:
    /// what a client writes beside tool results is still the turn going on.
    #[test]
    fn harness_text_beside_tool_results_continues_the_turn() {
        for text in [
            "Tool loaded.",
            "<system-reminder>The task list changed.</system-reminder>",
            "[Request interrupted by user for tool use]",
            "Base directory for this skill: /x/pr",
            // Claude Code's note beside a Read of an image (11-11)
            "[Image: original 2284x1100, displayed at 2000x963. Multiply coordinates by 1.14 to map to original image.]",
        ] {
            let body = serde_json::json!({"messages": [
                {"role": "user", "content": "fix the build"},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "ToolSearch", "input": {}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
                    {"type": "text", "text": text}
                ]}
            ]});
            assert_eq!(
                anthropic(&body.to_string()).turn,
                Turn::Continuation,
                "{text}"
            );
        }
    }

    /// A suggestion that ran a tool gets the tool's result back in a second
    /// call, which ends in a `tool_result` like any continuation. It is still
    /// the suggestion's thread, not the developer's turn going on, and the
    /// row should say so. Routing does not change: both inherit.
    #[test]
    fn a_tool_loop_inside_a_suggestion_is_the_suggestions() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":"fix the build"},
                 {"role":"assistant","content":[{"type":"text","text":"done"}]},
                 {"role":"user","content":[{"type":"text","text":"[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]"}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"echo"}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::NextPromptSuggestion));
        assert!(got.turn.inherits());
    }

    /// Claude Code asks for an activity summary while a parallel call is still
    /// running, appended to the results that are back so far. Seen on a
    /// subagent's thread in October. Read as the turn going on, the session
    /// rebuilt from it had the summary as a branch of the subagent's work.
    #[test]
    fn an_activity_summary_sent_with_tool_results_is_the_summarys() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":"map the repo"},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}},
                                                {"type":"tool_use","id":"t2","name":"Bash","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"},
                                           {"type":"text","text":"Describe your most recent action in 3-5 words using present tense (-ing)."}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ActivitySummary));
        assert!(got.turn.inherits(), "as the continuation it was read as");
    }

    /// The largest error available on this path, and a silent one: 39.7% of
    /// captured requests end in a `system`-role entry, and reading the raw
    /// last element called 336 of 414 continuations fresh asks.
    #[test]
    fn a_trailing_system_note_does_not_hide_the_tool_result_behind_it() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":[{"type":"text","text":"fix the build"}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"bash","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},
                 {"role":"system","content":[{"type":"text","text":"<system-reminder>…</system-reminder>"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
    }

    #[test]
    fn a_trailing_system_note_does_not_hide_a_real_ask_either() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":[{"type":"text","text":"now ship it"}]},
                 {"role":"system","content":[{"type":"text","text":"<system-reminder>…</system-reminder>"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    #[test]
    fn a_string_content_ask_reads_the_same_as_a_block_one() {
        let got = anthropic(r#"{"messages":[{"role":"user","content":"say hi"}]}"#);
        assert_eq!(got.turn, Turn::User);
    }

    #[test]
    fn an_assistant_prefill_is_not_a_turn_start() {
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":"hi"},
                            {"role":"assistant","content":[{"type":"text","text":"Sure"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
    }

    // --- the harness's own turn starts ------------------------------------

    #[test]
    fn the_security_monitor_is_named_by_its_own_system_prompt() {
        // Shape taken from a captured monitor call: no tools, no stream, and
        // an ask that is a transcript of the conversation being watched.
        let got = anthropic(
            r#"{"max_tokens":64,
                "system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.263.b6e;"},
                          {"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n\n## Context\n"}],
                "messages":[{"role":"user","content":"<transcript>\n{\"user\":\"push the branch\"}\n</transcript>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::SecurityMonitor));
        assert!(got.turn.decides(), "it is still a real, billable call");
        assert!(
            !got.turn.pins(),
            "and it must not decide the session's model"
        );
    }

    /// The reason the monitor is matched on its prompt and not on its size.
    /// Four captured monitor calls arrived with `max_tokens: 8192`, and the
    /// plan's original signal — a 125KB system prompt *and* `max_tokens: 64` —
    /// read every one of them as a developer ask.
    #[test]
    fn the_monitor_is_still_the_monitor_at_a_larger_max_tokens() {
        let got = anthropic(
            r#"{"max_tokens":8192,
                "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
                "messages":[{"role":"user","content":"<transcript>\n</transcript>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::SecurityMonitor));
    }

    /// A monitor call quotes the conversation it is watching, so a developer
    /// who ran a slash command has that echo inside the monitor's own ask.
    /// Checking openings against the ask first would read the watcher as the
    /// watched.
    #[test]
    fn the_monitor_is_not_mistaken_for_what_it_quotes() {
        let got = anthropic(
            r#"{"max_tokens":64,
                "system":[{"type":"text","text":"You are a security monitor for autonomous AI coding agents.\n"}],
                "messages":[{"role":"user","content":"<transcript>\n{\"user\":\"<command-name>/model</command-name>\"}\n</transcript>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::SecurityMonitor));
    }

    /// Its message quotes the developer's last ask and the agent's own output,
    /// so it is told apart by its system prompt, as the monitor is.
    #[test]
    fn an_away_notification_check_is_not_a_developer_ask() {
        let got = anthropic(
            r#"{"model":"claude-haiku-4-5","max_tokens":1024,"thinking":{"type":"disabled"},
                "system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.266.d1d; cc_entrypoint=cli;"},
                          {"type":"text","text":"A user kicked off a Claude Code agent to do a coding task and walked away. Read the tail of what the agent just said and decide which of four states it's in, so the system knows whether to notify the user."}],
                "messages":[{"role":"user","content":"Current state: working (for 1m)\nTool calls so far: Bash×55\nUser's most recent ask: \"fix the build\"\n\nAssistant message tail (last 2000 chars):\nRunning the tests."}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::AwayNotification));
        assert!(!got.turn.pins(), "the developer's pin is not its to write");
        assert!(HarnessPrompt::AwayNotification.has_own_lineage());
    }

    #[test]
    fn a_suggestion_call_is_not_a_developer_ask() {
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":"[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]\n\nFIRST:"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::NextPromptSuggestion));
    }

    #[test]
    fn an_activity_summary_is_the_harness_talking() {
        // 36 of the first 108 classified turns were this, and they did not
        // land in `other` where junk is obvious -- they read as exploration,
        // and were 76% of the largest bucket in the distribution.
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":"Describe your most recent action in 3-5 words using present tense (-ing). Name the file or function, not the branch."}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ActivitySummary));
    }

    #[test]
    fn a_slash_echo_is_found_even_when_reminders_precede_it() {
        // The regression that made `slash_command_echo` read zero over two
        // days of cluster traffic. Claude Code batches user-side content into
        // one message as blocks, so the join begins with a `<system-reminder>`
        // and an opening matched against it can never fire.
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":[
                {"type":"text","text":"<system-reminder>CLAUDE.md says...</system-reminder>"},
                {"type":"text","text":"Caveat: The messages below were generated by the user while running local commands."},
                {"type":"text","text":"<command-name>/model</command-name>"},
                {"type":"text","text":"<local-command-stdout>Set model to Fable 5.1</local-command-stdout>"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::SlashCommandEcho));
    }

    #[test]
    fn typing_after_a_slash_command_is_still_the_developers_turn() {
        // The other half, and the one that matters more: a developer who runs
        // /model and then asks a question has asked a question. Treating the
        // echo as the whole message would drop a real decision on the floor.
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":[
                {"type":"text","text":"<system-reminder>CLAUDE.md says...</system-reminder>"},
                {"type":"text","text":"<command-name>/model</command-name>"},
                {"type":"text","text":"<local-command-stdout>Set model to Fable 5.1</local-command-stdout>"},
                {"type":"text","text":"now rerun the failing test"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    /// What Claude Code sends when a background task finishes: a request of
    /// its own, after the agent ended its turn, whose last message is only
    /// this reminder.
    const BACKGROUND_EVENT: &str = "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user. Do not treat it as one.\n<task-notification>\n<task-id>b7q2xk</task-id>\n<status>completed</status>\n<summary>Background command \"cargo test\" completed (exit code 0)</summary>\n</task-notification>\n</system-reminder>";

    fn after_a_finished_turn(last: serde_json::Value) -> TurnRead {
        let body = serde_json::json!({"model": "claude-opus-5", "messages": [
            {"role": "user", "content": [{"type": "text", "text": "run the tests in the background"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "Started; I'll report when they finish."}]},
            {"role": "user", "content": last},
        ]});
        anthropic(&body.to_string())
    }

    #[test]
    fn a_background_task_event_is_the_agent_carrying_on() {
        let got =
            after_a_finished_turn(serde_json::json!([{"type": "text", "text": BACKGROUND_EVENT}]));
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::BackgroundEvent));
        assert!(got.turn.inherits(), "it serves on the turn's model");
        assert!(!got.turn.pins());
        assert!(!got.turn.decides());
    }

    #[test]
    fn text_typed_beside_a_background_event_is_the_developers_turn() {
        let got = after_a_finished_turn(serde_json::json!([
            {"type": "text", "text": BACKGROUND_EVENT},
            {"type": "text", "text": "now fix the one that failed"},
        ]));
        assert_eq!(got.turn, Turn::User);
    }

    /// Only text blocks are machinery. An image the developer pasted with
    /// nothing typed is still what they sent.
    #[test]
    fn an_image_beside_a_background_event_is_the_developers_turn() {
        let got = after_a_finished_turn(serde_json::json!([
            {"type": "text", "text": BACKGROUND_EVENT},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}},
        ]));
        assert_eq!(got.turn, Turn::User);
    }

    #[test]
    fn a_title_request_is_named_by_its_schema_rather_than_its_wording() {
        let got = anthropic(
            r#"{"output_config":{"format":{"type":"json_schema","schema":{"type":"object","properties":{"title":{"type":"string"}}}}},
                "messages":[{"role":"user","content":"<session> what's this repo about? </session>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ConversationTitle));
    }

    /// Claude Code 2.1.273.d90 renamed the field it asks for from `title` to
    /// `name` and reworded the prompt to ask for kebab-case. The call is the
    /// same call; only the client's word for it moved.
    #[test]
    fn a_kebab_case_name_request_is_the_same_title_request() {
        let got = anthropic(
            r#"{"output_config":{"format":{"type":"json_schema","schema":{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}}},
                "messages":[{"role":"user","content":"<conversation> add complexity to the classifier </conversation>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ConversationTitle));
    }

    /// `title` is a JSON Schema annotation keyword, so a schema may carry one
    /// while asking for something else entirely. Searching the whole config
    /// for the key finds those too, and reads a structured answer as
    /// housekeeping -- the opposite of the miss above and just as silent.
    #[test]
    fn a_schema_titled_for_documentation_is_not_a_title_request() {
        let got = anthropic(
            r#"{"output_config":{"format":{"type":"json_schema","schema":{"type":"object","title":"Review","properties":{"verdict":{"type":"string"}},"required":["verdict"]}}},
                "messages":[{"role":"user","content":[{"type":"text","text":"review this diff"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    /// The plan-mode handoff. Accepting a plan sends no user message at all:
    /// the approval arrives as `ExitPlanMode`'s tool result, so every
    /// structural test reads it as mid-turn and the implementation phase
    /// serves on whatever the *planning* phase was decided onto. Observed
    /// 2026-09-16 on session `99526869`: 192 calls and $13.52 of
    /// implementation ran on Opus under a `coding:plan` decision.
    #[test]
    fn an_approved_plan_starts_the_implementation_turn() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":[{"type":"text","text":"give me a plan"}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"p1","name":"ExitPlanMode","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"p1","content":"User has approved your plan. You can now start coding.\n\n## Approved Plan:\n# Add predicted_complexity to the classifier"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
        assert!(got.turn.decides());
        assert!(got.turn.pins());
    }

    /// The approval is matched by the id it answers, not by "a plan was
    /// approved somewhere in here". Matching the conversation instead would
    /// make every tool result after the handoff a fresh turn, which is
    /// re-deciding mid-turn -- the failure this module exists to prevent, and
    /// it would fire on every call of the longest turns we serve.
    #[test]
    fn a_later_tool_result_does_not_reopen_the_approved_plan() {
        let got = anthropic(
            r#"{"messages":[
                 {"role":"user","content":[{"type":"text","text":"give me a plan"}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"p1","name":"ExitPlanMode","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"p1","content":"User has approved your plan."}]},
                 {"role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Bash","input":{}}]},
                 {"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"ok"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
    }

    #[test]
    fn a_slash_command_echo_is_the_harness_talking() {
        let got = anthropic(
            r#"{"messages":[{"role":"user","content":"<command-name>/context</command-name>\n<command-message>context</command-message>"}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::SlashCommandEcho));
    }

    #[test]
    fn a_quota_probe_is_recognised_by_a_budget_no_answer_fits_in() {
        let got = anthropic(r#"{"max_tokens":1,"messages":[{"role":"user","content":"quota"}]}"#);
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::QuotaProbe));
    }

    /// Cheapest-tier-for-all-housekeeping is what both reference gateways do,
    /// and on this traffic it is right for one class and wrong for another.
    #[test]
    fn lineage_separates_the_classes_that_can_be_moved_cheaply() {
        assert!(HarnessPrompt::SecurityMonitor.has_own_lineage());
        assert!(
            !HarnessPrompt::NextPromptSuggestion.has_own_lineage(),
            "a suggestion reads the main thread's prefix; moving it forks the conversation"
        );
    }

    /// `routing.rules` name these in a config file, so the list an operator can
    /// write against has to be the list the code knows. Two ways it could rot,
    /// both covered here: a kind missing from `ALL` (the match below stops
    /// compiling when a variant is added, which is the only tripwire Rust
    /// offers) and a name `parse` cannot read back.
    #[test]
    fn every_harness_prompt_is_listed_and_round_trips() {
        for prompt in HarnessPrompt::ALL {
            // Exhaustive on purpose. Adding a variant fails to compile here
            // rather than silently leaving a kind no rule can ever name.
            match prompt {
                HarnessPrompt::SecurityMonitor
                | HarnessPrompt::NextPromptSuggestion
                | HarnessPrompt::ConversationTitle
                | HarnessPrompt::SlashCommandEcho
                | HarnessPrompt::ActivitySummary
                | HarnessPrompt::QuotaProbe
                | HarnessPrompt::HarnessThread
                | HarnessPrompt::ConversationSummary
                | HarnessPrompt::AwayNotification
                | HarnessPrompt::GuardianReview
                | HarnessPrompt::BackgroundEvent => {}
            }
            assert_eq!(HarnessPrompt::parse(prompt.as_str()), Some(prompt));
        }

        let names: std::collections::HashSet<&str> =
            HarnessPrompt::ALL.iter().map(|p| p.as_str()).collect();
        assert_eq!(
            names.len(),
            HarnessPrompt::ALL.len(),
            "two kinds share a name"
        );

        // The typo §7 names. It has to be `None` rather than anything, because
        // the whole point of validating at load is that this cannot be written
        // in a config file and look fine.
        assert_eq!(HarnessPrompt::parse("security_moniter"), None);
    }

    // --- the Responses wire -----------------------------------------------

    #[test]
    fn a_responses_user_message_starts_a_turn() {
        let got = responses(
            r#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hello!"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    #[test]
    fn a_title_request_is_the_harness_on_both_layouts() {
        // opencode: the instruction is *second* and the conversation being
        // named follows it, so the trailing item is the transcript. Matching
        // only the tail read this as a developer ask -- 23 of 60 captured
        // `/v1/responses` turns.
        let opencode = responses(
            r#"{"input":[
                {"role":"developer","content":"You are a title generator. You output ONLY a thread title."},
                {"role":"user","content":"Generate a title for this conversation:\n"},
                {"role":"user","content":"Context so far (what happened before this task)"}]}"#,
        );
        assert_eq!(
            opencode.turn,
            Turn::Harness(HarnessPrompt::ConversationTitle)
        );

        // Codex: no title-generator prompt, and the instruction is last.
        let codex = responses(
            r#"{"input":[
                {"type":"message","role":"user","content":[{"type":"input_text","text":"Generate a concise, single-line task title of at most 36 characters."}]}]}"#,
        );
        assert_eq!(codex.turn, Turn::Harness(HarnessPrompt::ConversationTitle));
    }

    #[test]
    fn an_ordinary_ask_is_not_read_as_a_title_request() {
        let got = responses(
            r#"{"input":[{"role":"user","content":"add a title column to the migration"}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    #[test]
    fn an_earlier_title_ask_in_history_does_not_mark_later_turns_as_title_calls() {
        let later = responses(
            r#"{"input":[
                {"type":"message","role":"user","content":[{"type":"input_text","text":"Generate a short title for our README"}]},
                {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Tuneloop Router"}]},
                {"type":"message","role":"user","content":[{"type":"input_text","text":"Now implement the health check endpoint"}]}]}"#,
        );
        assert_eq!(later.turn, Turn::User);
    }

    #[test]
    fn a_responses_tool_output_continues_one() {
        let got = responses(
            r#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]},
                        {"type":"custom_tool_call_output","call_id":"c1","output":"ok"}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
    }

    #[test]
    fn codex_metadata_names_the_turn_and_whose_it_is() {
        let metadata = r#"{"turn_id":"01a0920e-786f-7e02-bca3-4c232b57f6b5","thread_source":"subagent","request_kind":"turn"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"go"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Subagent);
        assert_eq!(
            got.turn_id.as_deref(),
            Some("01a0920e-786f-7e02-bca3-4c232b57f6b5")
        );
        assert!(got.turn.decides(), "a subagent turn is decided on its own");
        assert!(
            got.turn.pins(),
            "and on its own key, so it governs its own continuations"
        );
    }

    /// The spawn shape, taken from the corpus rather than imagined.
    ///
    /// R1 shipped the §9 `pins()` correction and could not measure it: the one
    /// real Codex spawn in 199 captured Responses requests ends with an
    /// `agent_message`, which carries no `role`, so the structural test read it
    /// as a continuation and returned before `thread_source` was ever consulted.
    /// `Turn::Subagent` therefore never occurred in traffic, and that lineage
    /// recorded a pin miss on all thirty of its calls.
    #[test]
    fn a_codex_subagent_spawn_is_a_turn_start_rather_than_a_continuation() {
        let metadata = r#"{"session_id":"01a08251-cd15","thread_id":"01a08261-a6cb","agent_name":"/root/audit_codex_support","thread_source":"subagent","subagent_kind":"thread_spawn","turn_id":"01a08261-a724"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[
                 {"type":"message","role":"developer","content":[{"type":"input_text","text":"You are Codex."}]},
                 {"type":"message","role":"developer","content":[{"type":"input_text","text":"<collaboration_mode></collaboration_mode>"}]},
                 {"type":"agent_message","id":"amsg_01a08261",
                  "author":"/root","recipient":"/root/audit_codex_support",
                  "content":[{"type":"input_text","text":"Message Type: NEW_TASK\nTask name: /root/audit_codex_support\nSender: /root\nPayload:\n"},
                             {"type":"encrypted_content","encrypted_content":"gAAAAAB"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Subagent);
        assert!(got.turn.pins(), "a spawn governs its own continuations");
    }

    /// The other end of the same mailbox, and the reason the spawn test cannot
    /// simply match on the item type.
    ///
    /// A finished subagent hands its parent a `FINAL_ANSWER` in an
    /// `agent_message` shaped exactly like the `NEW_TASK` above. But it lands
    /// **mid-turn on the parent's own lineage** — the parent spawned, waited on
    /// a tool call, and is now reading the reply — so calling it a turn start
    /// would re-decide the developer's model in the middle of their ask and
    /// against a warm cache. The harness separates the two and we let it:
    /// `thread_source` is `subagent` on the spawn and `user` here.
    ///
    /// Not hypothetical. It is the parent thread's resumption in the same
    /// captured session, and it is the second of the corpus's only two
    /// `agent_message`-terminated bodies.
    #[test]
    fn an_answer_coming_back_to_the_parent_does_not_start_a_turn() {
        let metadata = r#"{"session_id":"01a08251-cd15","thread_id":"01a08251-cd15","agent_name":"/root","thread_source":"user","turn_id":"01a0840e-7620"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[
                 {"type":"message","role":"user","content":[{"type":"input_text","text":"can you spawn a subagent"}]},
                 {"type":"function_call_output","call_id":"c1","output":"{\"message\":\"Wait completed.\"}"},
                 {"type":"agent_message","id":"amsg_01a0840e",
                  "author":"/root/audit_codex_support","recipient":"/root",
                  "content":[{"type":"input_text","text":"Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/audit_codex_support\nPayload:\nOverall: strong support"}]}]}"#,
        );
        assert_eq!(
            got.turn,
            Turn::Continuation,
            "the parent is mid-turn: it spawned, waited, and is reading the reply"
        );
        assert!(!got.turn.pins());
    }

    /// And the twenty-nine calls that follow a spawn are still continuations,
    /// so the fix reclassifies the seam and nothing else. They end with a tool
    /// output, which the structural test has always read correctly — the risk
    /// is a change that makes every request on a subagent thread a fresh
    /// decision, which would re-decide thirty times per spawn.
    #[test]
    fn the_calls_inside_a_spawned_thread_stay_continuations() {
        let metadata = r#"{"thread_id":"01a08261-a6cb","thread_source":"subagent","subagent_kind":"thread_spawn","turn_id":"01a08261-a724"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[
                 {"type":"message","role":"assistant","content":[{"type":"output_text","text":"reading the docs"}]},
                 {"type":"custom_tool_call","call_id":"c1","input":"sed -n 1,240p"},
                 {"type":"custom_tool_call_output","call_id":"c1","output":"Script completed"}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
    }

    /// §5's branch table, whole, so a new variant has to answer all three
    /// questions rather than inherit an accident.
    ///
    /// The row that is easy to get wrong is the harness split: both reference
    /// gateways send all housekeeping to the cheapest tier, which is right for
    /// the class that reads its own prefix and a cost *increase* for the class
    /// that rides the developer's.
    #[test]
    fn deciding_and_inheriting_are_exclusive_and_split_the_harness() {
        // Nothing that takes a decision of its own also inherits one, and there
        // is no longer an exception. R1 left `decides()` reading
        // `User | Harness(_) | Subagent` while the branch table said a
        // `NextPromptSuggestion` inherits; R3 is the milestone that acts on the
        // table, so the two now agree by construction.
        for turn in [
            Turn::User,
            Turn::Subagent,
            Turn::Continuation,
            Turn::Indeterminate,
            Turn::Harness(HarnessPrompt::NextPromptSuggestion),
            Turn::Harness(HarnessPrompt::SecurityMonitor),
        ] {
            assert!(
                turn.decides() != turn.inherits(),
                "{turn:?} must do exactly one of the two"
            );
        }
        assert!(
            !Turn::Harness(HarnessPrompt::NextPromptSuggestion).decides(),
            "it rides the developer's prefix, so it takes no decision of its own"
        );
        assert!(
            Turn::Harness(HarnessPrompt::SecurityMonitor).decides(),
            "it reads a prefix of its own, so one rebuild on a cheap tier pays \
             for every later call"
        );

        assert!(Turn::Continuation.inherits());
        assert!(Turn::Indeterminate.inherits());
        assert!(!Turn::User.inherits(), "a developer ask decides");
        assert!(
            !Turn::Subagent.inherits(),
            "a spawn decides, on its own key"
        );

        // The split that costs money either way round.
        assert!(
            Turn::Harness(HarnessPrompt::NextPromptSuggestion).inherits(),
            "it rides the developer's prefix; moving it forks the conversation"
        );
        assert!(
            !Turn::Harness(HarnessPrompt::SecurityMonitor).inherits(),
            "it reads its own prefix, so it routes by rules and is no evidence \
             about the developer's cache"
        );
    }

    /// The invariant, stated over the whole enum rather than case by case, so
    /// that a new `Turn` variant has to answer it deliberately.
    ///
    /// A request pins iff its decision is stored under its own pin key. Harness
    /// prompts are the one legitimate exclusion from `decides()`: they share the
    /// developer's `(session_id, agent_id)`, so pinning would overwrite the
    /// developer's choice with a title generator's.
    #[test]
    fn pinning_is_deciding_minus_the_turns_that_share_someone_elses_key() {
        for turn in [
            Turn::User,
            Turn::Subagent,
            Turn::Harness(HarnessPrompt::SecurityMonitor),
            Turn::Harness(HarnessPrompt::NextPromptSuggestion),
            Turn::Continuation,
            Turn::Indeterminate,
        ] {
            if turn.pins() {
                assert!(turn.decides(), "{turn:?} pins without deciding");
            }
        }
        assert!(
            Turn::Harness(HarnessPrompt::SecurityMonitor).decides()
                && !Turn::Harness(HarnessPrompt::SecurityMonitor).pins(),
            "the one exclusion: an own-lineage harness call routes by rules, but it \
             shares the developer's (session, agent), so pinning would overwrite \
             the developer's choice with a security monitor's"
        );
    }

    /// A continuation inherits the turn id, which is what makes it the key for
    /// "what did we already decide here" rather than something to infer.
    #[test]
    fn a_continuation_still_carries_the_turn_it_belongs_to() {
        let metadata = r#"{"turn_id":"t-1","thread_source":"user"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[{"type":"function_call_output","call_id":"c1","output":"ok"}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
        assert_eq!(got.turn_id.as_deref(), Some("t-1"));
    }

    #[test]
    fn a_harness_thread_is_a_turn_start_that_is_not_the_developers() {
        let metadata = r#"{"turn_id":"t-2","thread_source":"system"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"summarise"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::HarnessThread));
    }

    /// Codex's auto-review, as captured from 0.165 and 0.166: a thread of its
    /// own (`x-openai-subagent: guardian`) that reviews an action waiting on
    /// approval, started by the harness rather than by any call in the
    /// session. Its tool loop is the review's too, so every request of the
    /// thread is the harness's, not only its opening.
    #[test]
    fn codexs_auto_review_is_the_harness_on_every_request_of_its_thread() {
        let metadata = r#"{"agent_name":"/root","turn_id":"t-3","history_initialization":"new","parent_thread_id":"s1","subagent_kind":"guardian","thread_source":"guardian_review","turn_trigger":"guardian_review"}"#;
        let header = |name: &str| (name == "x-codex-turn-metadata").then_some(metadata);
        let opening = read(
            Wire::OpenaiResponses,
            header,
            br#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Review the action below."}]}]}"#,
        );
        assert_eq!(opening.turn, Turn::Harness(HarnessPrompt::GuardianReview));
        let tool_loop = read(
            Wire::OpenaiResponses,
            header,
            br#"{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Review the action below."}]},
                        {"type":"function_call","name":"exec_command","arguments":"{}","call_id":"c1"},
                        {"type":"function_call_output","call_id":"c1","output":"ok"}]}"#,
        );
        assert_eq!(tool_loop.turn, Turn::Harness(HarnessPrompt::GuardianReview));
        assert!(
            HarnessPrompt::GuardianReview.has_own_lineage(),
            "a new history of its own, so it reads nothing of the developer's prefix"
        );
    }

    /// Codex 0.162, captured: a subagent's result comes back to the waiting
    /// parent as a user item, under the same `turn_id` as the turn that spawned
    /// it. Read as a turn start it was classified afresh mid-turn.
    #[test]
    fn a_codex_subagent_notification_continues_the_turn() {
        let metadata =
            r#"{"turn_id":"01a12267-c2bf","thread_source":"user","request_kind":"turn"}"#;
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some(metadata),
            br#"{"input":[
                {"type":"function_call","name":"wait_agent","namespace":"multi_agent_v1","arguments":"{}","call_id":"c1"},
                {"type":"function_call_output","call_id":"c1","output":"{}"},
                {"type":"message","role":"user","content":[{"type":"input_text",
                  "text":"<subagent_notification>\n{\"agent_path\":\"01a12267-d89c\",\"status\":{\"completed\":\"3 files\"}}"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Continuation);
        assert_eq!(got.turn_id.as_deref(), Some("01a12267-c2bf"));

        // A developer typing after it is still their own turn.
        let got = responses(
            r#"{"input":[{"type":"message","role":"user","content":[
                {"type":"input_text","text":"now write the email"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    /// pi 1.1's compaction, captured on both wires: its own system prompt over
    /// the transcript as one user message.
    #[test]
    fn pi_compaction_is_the_harness_summarising_itself() {
        let got = anthropic(
            r#"{"system":[{"type":"text","text":"You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified."}],
                "messages":[{"role":"user","content":[{"type":"text","text":"<conversation>\n[User]: Plan how to fix the bug\n</conversation>\n\nThe messages above are a conversation to summarize."}]}]}"#,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ConversationSummary));
        assert!(!got.turn.pins());
        assert!(
            !got.turn.inherits(),
            "its own prefix, not the conversation's"
        );

        let got = responses(
            r##"{"input":[
                {"role":"developer","content":"You are a context summarization assistant. Do NOT continue the conversation."},
                {"role":"user","content":[{"type":"input_text","text":"# Conversation\n[User]: ok go ahead\n\n# Instructions\nCreate a concise checkpoint."}]}]}"##,
        );
        assert_eq!(got.turn, Turn::Harness(HarnessPrompt::ConversationSummary));
    }

    /// OpenCode speaks this wire and sends no Codex headers — 58 of 199
    /// captured Responses requests. Reading only the header would decide
    /// nothing at all for that harness.
    #[test]
    fn the_structure_still_decides_when_no_harness_metadata_arrives() {
        let got = responses(
            r#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hello"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
        assert_eq!(got.turn_id, None);
    }

    #[test]
    fn unreadable_metadata_falls_back_to_the_structure_rather_than_failing() {
        let got = read(
            Wire::OpenaiResponses,
            |name| (name == "x-codex-turn-metadata").then_some("not json"),
            br#"{"input":[{"role":"user","content":[{"type":"input_text","text":"hello"}]}]}"#,
        );
        assert_eq!(got.turn, Turn::User);
    }

    // --- the edges --------------------------------------------------------

    #[test]
    fn a_body_we_cannot_read_decides_nothing_and_says_so() {
        assert_eq!(anthropic("not json").turn, Turn::Indeterminate);
        assert_eq!(
            read(Wire::OpenaiChatCompletions, none, b"{}").turn,
            Turn::Indeterminate,
            "nothing we serve sends one; guessing at an uncaptured shape is not a decision"
        );
    }

    #[test]
    fn an_empty_conversation_is_not_a_turn_start() {
        assert_eq!(anthropic(r#"{"messages":[]}"#).turn, Turn::Continuation);
        assert_eq!(anthropic(r#"{"max_tokens":8}"#).turn, Turn::Continuation);
    }

    #[test]
    fn antigravity_gemini_turns_distinguish_user_continuation_subagent_background_and_side_calls() {
        let gemini =
            |body: serde_json::Value| read_of(Wire::GeminiGenerateContent, none, &body).turn;
        let sys = serde_json::json!({
            "parts": [{"text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: conv-1\n</user_information>"}]
        });

        // 1. User request
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [{
                    "role": "user",
                    "parts": [{"text": "<USER_REQUEST>\nfix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>"}]
                }]
            })),
            Turn::User
        );

        // 2. Tool continuation (`functionResponse`)
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [
                    {"role": "user", "parts": [{"text": "<USER_REQUEST>\nfix\n</USER_REQUEST>"}]},
                    {"role": "model", "parts": [{"functionCall": {"name": "read_file", "args": {"Path": "/a"}}}]},
                    {"role": "user", "parts": [{"functionResponse": {"name": "read_file", "response": {"output": "hi"}}}]}
                ]
            })),
            Turn::Continuation
        );

        // 3. Subagent turn 0 (`contents[0]` is `<SYSTEM_MESSAGE>` from parent conversation)
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [{
                    "role": "user",
                    "parts": [{"text": "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:56Z sender=parent-uuid priority=MESSAGE_PRIORITY_HIGH content=Research repo\n</SYSTEM_MESSAGE>"}]
                }]
            })),
            Turn::Subagent
        );

        // 4. Mid-session background wakeup (`<SYSTEM_MESSAGE>` with `/task-1` or mid-conversation)
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [
                    {"role": "user", "parts": [{"text": "<USER_REQUEST>\nrun tests\n</USER_REQUEST>"}]},
                    {"role": "model", "parts": [{"text": "Running."}]},
                    {"role": "user", "parts": [{"text": "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:58:00Z sender=conv-1/task-9 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>"}]}
                ]
            })),
            Turn::Harness(HarnessPrompt::BackgroundEvent)
        );

        // 5. PolicyGuardian, Title, and Compaction side calls, plus post-compaction continuation
        //    and mid-loop `<USER_REQUEST>` beside `functionResponse`
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": {"parts": [{"text": "You are the PolicyGuardian Destruction Auditor. Evaluate command safety."}]},
                "contents": [{"role": "user", "parts": [{"text": "rm -rf /"}]}]
            })),
            Turn::Harness(HarnessPrompt::SecurityMonitor)
        );
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [{
                    "role": "user",
                    "parts": [{"text": "<CONTEXT_SUMMARY>\n# Parent Agent Messages\n1. [Message] timestamp=2026-12-07T05:57:56Z sender=parent-uuid priority=MESSAGE_PRIORITY_HIGH content=Research\n</CONTEXT_SUMMARY>"}]
                }]
            })),
            Turn::Continuation
        );
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": sys,
                "contents": [
                    {"role": "user", "parts": [{"text": "<USER_REQUEST>\nfirst\n</USER_REQUEST>"}]},
                    {"role": "model", "parts": [{"functionCall": {"name": "read_file", "args": {"Path": "/a"}}}]},
                    {"role": "user", "parts": [
                        {"functionResponse": {"name": "read_file", "response": {"output": "hi"}}},
                        {"text": "<USER_REQUEST>\nstop and check b instead\n</USER_REQUEST>"}
                    ]}
                ]
            })),
            Turn::User
        );
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": {"parts": [{"text": "Generate a concise title for this conversation."}]},
                "contents": [{"role": "user", "parts": [{"text": "transcript"}]}]
            })),
            Turn::Harness(HarnessPrompt::ConversationTitle)
        );
        assert_eq!(
            gemini(serde_json::json!({
                "systemInstruction": {"parts": [{"text": "You are a context summarization assistant. Summarize the conversation history for <CONTEXT_SUMMARY>."}]},
                "contents": [{"role": "user", "parts": [{"text": "transcript"}]}]
            })),
            Turn::Harness(HarnessPrompt::ConversationSummary)
        );
    }
}
