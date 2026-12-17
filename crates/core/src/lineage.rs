//! Whose conversation is this, and which thread of it.
//!
//! The router's second question, after [`crate::turn`]'s "is this mine to
//! decide". A routing decision is stored against a *lineage* — the run of API
//! calls that share a cache prefix and a developer's attention — so the key has
//! to name one exactly: too coarse and two agents stomp each other's decisions,
//! too fine and every call re-decides.
//!
//! `(tenant, session_id, agent_id)`, and **both halves are derived rather than
//! copied from a header**. Each harness states its structure differently and
//! only one of them states it in a header we can take at face value.
//!
//! | harness | session | agent (the thread) |
//! |---|---|---|
//! | Claude Code | `x-claude-code-session-id` | `x-claude-code-agent-id` |
//! | Codex | `session_id` from `x-codex-turn-metadata` | `thread_id` from the same |
//! | anything else | the first of `x-session-id`, `x-session-affinity`, `session_id`, `session-id` | `x-opencode-session-id`, when it is not the session |
//!
//! The last row is one rule over four spellings of "this id is my session":
//! opencode sends `x-session-id` and `x-session-affinity`, pi sends
//! `x-session-affinity` on Anthropic's wire when `sendSessionAffinityHeaders`
//! is set and `session_id` on OpenAI's, and a Codex older than its metadata
//! header sends only `session-id`. Each id is stable across a resume.
//!
//! opencode's two headers carry its *affinity*, not the session's own id: a
//! child's parent, a fork's source, otherwise the session itself
//! (`packages/core/src/session/affinity.ts`). Its own id is in
//! `x-opencode-session-id`. So a child is its parent's session on a lineage of
//! its own, as a Claude Code subagent is, and its decision cannot overwrite the
//! parent's. `session-id` is read last because opencode used to send a coarser
//! one there -- a `task…` id over a parent and its children -- on 2026-09-24/25.
//!
//! **`agent_id` is null on the main thread, on every harness.** That is a
//! convention worth stating because it is load-bearing for queries: a lineage
//! with no agent *is* the developer's own thread, and the pin key it produces is
//! the one a `NextPromptSuggestion` shares (see [`crate::turn::Turn::pins`],
//! which is what keeps that call from overwriting the developer's decision).
//!
//! ## Why Codex's agent is `thread_id` and not `agent_name`
//!
//! The design document called for `agent_name` and flagged the risk: it reads
//! like a *type*. It is. Over the captured corpus every main thread sends
//! `agent_name: "/root"` and the one subagent sends
//! `agent_name: "/root/audit_codex_support"` — a path naming which subagent
//! *kind* was spawned, not which instance. Two concurrent subagents of one kind
//! would derive one `agent_id`, share a pin, and stomp each other; that is the
//! exact failure the key exists to prevent, and it is invisible in aggregate.
//!
//! `thread_id` in the same header is the instance, and the corpus shows it
//! directly:
//!
//! ```text
//! session_id                            thread_id                             agent_name                     source
//! 01a08251-cd15-7373-89ba-c0a50f002f6b  01a08251-cd15-7373-89ba-c0a50f002f6b  /root                          user
//! 01a08251-cd15-7373-89ba-c0a50f002f6b  01a08261-a6cb-75e1-b999-9e14a1986894  /root/audit_codex_support      subagent
//! ```
//!
//! `thread_id` equals the session on every one of the corpus's main threads and
//! differs on the subagent, which carries `parent_thread_id` pointing back at
//! the session. So the rule is: **the thread id, unless it is the session
//! itself** — which produces null for the main thread and keeps the convention
//! above true on both wires.
//!
//! ## Why the session is derived too
//!
//! Not availability. An earlier version of this comment claimed 42 of 141
//! captured Codex requests send the metadata and no `session-id` header; that
//! was wrong, and the way it was wrong is worth keeping. All 141 carry both,
//! and all 141 agree. The 42 were rows whose `session_id` *column* is null —
//! because the gateway of the day read only `x-claude-code-session-id`. That is
//! a fact about our own code, not about Codex, and reading it off a derived
//! column rather than off the captured headers is what made it look like one.
//!
//! The real reason is consistency: the agent half must come from the metadata,
//! and taking the session from the same statement keeps the two halves of one
//! key from disagreeing when the harness changes one of them. The blob is
//! already parsed for the thread, so it costs nothing. The header fallback
//! stays because it is free and because a future Codex that drops `session_id`
//! from the blob should degrade to it rather than to a null session.

/// Which conversation, and which thread of it.
///
/// Two `None`s is a real answer and not a failure: a client that states no
/// identity at all (curl, a smoke test) has one anonymous lineage per tenant,
/// which is the honest description of it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Lineage {
    pub session_id: Option<String>,
    /// The thread within the session, or `None` for the developer's own.
    pub agent_id: Option<String>,
}

impl Lineage {
    /// Read one request's lineage from its headers. No body, no parse of the
    /// conversation — this runs on every `tuneloop-auto` request before the
    /// decision to parse has even been taken.
    ///
    /// `header` looks up an inbound header by lowercase name, the same closure
    /// shape [`crate::turn::read`] takes and for the same reason: this stays
    /// free of any HTTP type.
    pub fn read<'a>(header: impl Fn(&str) -> Option<&'a str>) -> Self {
        // An empty header value is treated as an absent one, here and
        // everywhere below. Not pedantry: `Some("")` would key every client
        // that sends a blank session header into one shared lineage, which is
        // the same degenerate bucket a missing header produces and is worse for
        // being invisible — the key looks populated.
        let stated = |name: &str| header(name).filter(|value| !value.is_empty());

        // Claude Code first, and by its own names. It states both halves
        // plainly and is the only harness that needs no derivation at all.
        if let Some(session) = stated(CLAUDE_CODE_SESSION) {
            return Self {
                session_id: Some(session.to_string()),
                agent_id: stated(CLAUDE_CODE_AGENT).map(str::to_string),
            };
        }

        // Codex states its structure in one JSON header. Parsed here rather
        // than read as three headers because it is one header; `turn::read`
        // parses the same blob for `thread_source`, and both are cheap against
        // a value measured in hundreds of bytes.
        let metadata = stated(CODEX_TURN_METADATA)
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
        if let Some(metadata) = metadata.as_ref() {
            let field = |name: &str| {
                metadata
                    .get(name)
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            };
            // Falling back to the plain header keeps a future Codex that drops
            // `session_id` from the blob working, rather than silently
            // producing a null session.
            let session = field("session_id").or_else(|| generic_session(&header));
            let thread = field("thread_id");
            // The harness's own word for whose turn this is. Used only to
            // refuse the main-thread collapse below, never to grant it: a
            // subagent must not end up on the developer's key on the strength
            // of a `thread_id` that happens to equal the session.
            //
            // Not reachable on captured traffic — all 30 subagent rows have a
            // distinct `thread_id` — but the cost of the guard is one field
            // read of a blob already parsed, and the cost of being wrong is a
            // subagent overwriting the developer's decision, which is the exact
            // failure the key exists to prevent. Closed by construction rather
            // than by corpus observation.
            let spawned = field("thread_source").as_deref() == Some("subagent")
                || field("parent_thread_id").is_some();
            return Self {
                // The thread, unless it *is* the session — see the module doc.
                agent_id: match (&thread, &session) {
                    (Some(thread), Some(session)) if thread == session && !spawned => None,
                    _ => thread,
                },
                session_id: session,
            };
        }

        let session = generic_session(&header);
        Self {
            agent_id: stated(OPENCODE_SESSION)
                .filter(|own| session.as_deref() != Some(*own))
                .map(str::to_string),
            session_id: session,
        }
    }

    /// The pin key's lineage half, with a stable spelling for the absent case.
    ///
    /// A literal `-` rather than an empty string, so that a session with no
    /// agent cannot produce the same key as some future agent named by the
    /// empty string, and so a key is readable in `redis-cli` when something has
    /// gone wrong. Both halves are length-prefixed for the reason
    /// [`crate::cache::CacheScope`] gives: without it, session `a` + agent `bc`
    /// and session `ab` + agent `c` are one key.
    pub fn key_part(&self) -> String {
        fn part(value: Option<&String>) -> String {
            match value {
                Some(value) => format!("{}:{value}", value.len()),
                None => "1:-".to_string(),
            }
        }
        format!(
            "{}:{}",
            part(self.session_id.as_ref()),
            part(self.agent_id.as_ref())
        )
    }

    /// Whether the request stated no session at all.
    ///
    /// Such a lineage has no pin: the key it would produce is one slot per
    /// organization, shared by every client that names no session, and reading
    /// it would hand one conversation another's decision. So it holds nothing
    /// between calls, and every call but a harness's is routed by its header
    /// rules alone (`routing::Basis::Anonymous`).
    pub fn is_anonymous(&self) -> bool {
        self.session_id.is_none()
    }

    /// Whether this is the developer's own thread rather than an agent's.
    pub fn is_main_thread(&self) -> bool {
        self.agent_id.is_none()
    }

    /// Derive Antigravity lineage from a parsed Gemini `GenerateContentRequest`.
    pub fn from_gemini_body(body: &serde_json::Value) -> Option<Self> {
        let conv_id = crate::gemini::antigravity_conversation_id(body)?;
        if let Some(parent_id) =
            crate::gemini::antigravity_subagent_parent_id(body, Some(conv_id.as_str()))
        {
            Some(Self {
                session_id: Some(parent_id),
                agent_id: Some(conv_id),
            })
        } else {
            Some(Self {
                session_id: Some(conv_id),
                agent_id: None,
            })
        }
    }
}

const MAX_PARENT_ENTRIES: usize = 4096;

type ParentRing = (
    std::collections::HashMap<(String, String), String>,
    std::collections::VecDeque<(String, String)>,
);

/// Bounded map tracking `(org_id, agent_id) -> root_session_id` so nested
/// subagents (`root -> subagent_A -> subagent_B`) fold into `root`'s session.
pub struct SubagentParents {
    inner: std::sync::Mutex<ParentRing>,
}

impl Default for SubagentParents {
    fn default() -> Self {
        Self::new()
    }
}

impl SubagentParents {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new((
                std::collections::HashMap::new(),
                std::collections::VecDeque::new(),
            )),
        }
    }

    pub fn resolve(&self, org_id: &str, lineage: &mut Lineage) {
        let (Some(parent), Some(agent)) =
            (lineage.session_id.as_deref(), lineage.agent_id.as_deref())
        else {
            return;
        };
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (map, order) = &mut *guard;
        let root = map
            .get(&(org_id.to_string(), parent.to_string()))
            .cloned()
            .unwrap_or_else(|| parent.to_string());
        let key = (org_id.to_string(), agent.to_string());
        if !map.contains_key(&key) {
            if map.len() >= MAX_PARENT_ENTRIES {
                if let Some(oldest) = order.pop_front() {
                    map.remove(&oldest);
                }
            }
            order.push_back(key.clone());
        }
        map.insert(key, root.clone());
        lineage.session_id = Some(root);
    }
}

/// The session header every harness but Claude Code and Codex sends, when it
/// sends one: the first of [`GENERIC_SESSION`] that is stated.
fn generic_session<'a>(header: &impl Fn(&str) -> Option<&'a str>) -> Option<String> {
    GENERIC_SESSION
        .iter()
        .find_map(|name| header(name).filter(|value| !value.is_empty()))
        .map(str::to_string)
}

const CLAUDE_CODE_SESSION: &str = "x-claude-code-session-id";
const CLAUDE_CODE_AGENT: &str = "x-claude-code-agent-id";
const GENERIC_SESSION: [&str; 5] = [
    "x-aicode-trajectory-id",
    "x-session-id",
    "x-session-affinity",
    "session_id",
    "session-id",
];
const OPENCODE_SESSION: &str = "x-opencode-session-id";
const CODEX_TURN_METADATA: &str = "x-codex-turn-metadata";

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn lineage(pairs: &[(&str, &str)]) -> Lineage {
        let map: BTreeMap<&str, &str> = pairs.iter().copied().collect();
        Lineage::read(|name| map.get(name).copied())
    }

    // --- one test per harness, as the design asks -------------------------

    #[test]
    fn claude_code_states_both_halves_in_its_own_headers() {
        let main = lineage(&[("x-claude-code-session-id", "sess-abc")]);
        assert_eq!(main.session_id.as_deref(), Some("sess-abc"));
        assert_eq!(main.agent_id, None, "no agent header: the developer's own");
        assert!(main.is_main_thread());

        let subagent = lineage(&[
            ("x-claude-code-session-id", "sess-abc"),
            ("x-claude-code-agent-id", "a9d3eebc5c38dfd9f"),
        ]);
        assert_eq!(subagent.session_id.as_deref(), Some("sess-abc"));
        assert_eq!(subagent.agent_id.as_deref(), Some("a9d3eebc5c38dfd9f"));
        assert!(!subagent.is_main_thread());
    }

    /// Verbatim from the corpus, both rows, because this is the derivation the
    /// design document asked to have verified before the key depended on it.
    #[test]
    fn codex_names_its_thread_rather_than_its_agent_kind() {
        let parent = r#"{"session_id":"01a08251-cd15-7373-89ba-c0a50f002f6b",
            "thread_id":"01a08251-cd15-7373-89ba-c0a50f002f6b",
            "agent_name":"/root","thread_source":"user"}"#;
        let got = lineage(&[("x-codex-turn-metadata", parent)]);
        assert_eq!(
            got.session_id.as_deref(),
            Some("01a08251-cd15-7373-89ba-c0a50f002f6b")
        );
        assert_eq!(
            got.agent_id, None,
            "the thread is the session, so this is the main thread"
        );

        let subagent = r#"{"session_id":"01a08251-cd15-7373-89ba-c0a50f002f6b",
            "thread_id":"01a08261-a6cb-75e1-b999-9e14a1986894",
            "agent_name":"/root/audit_codex_support",
            "parent_thread_id":"01a08251-cd15-7373-89ba-c0a50f002f6b",
            "thread_source":"subagent"}"#;
        let got = lineage(&[("x-codex-turn-metadata", subagent)]);
        assert_eq!(
            got.session_id.as_deref(),
            Some("01a08251-cd15-7373-89ba-c0a50f002f6b"),
            "a subagent belongs to the session that spawned it"
        );
        assert_eq!(
            got.agent_id.as_deref(),
            Some("01a08261-a6cb-75e1-b999-9e14a1986894"),
            "the thread id, not the agent name"
        );
    }

    /// The failure `agent_name` would have caused, stated as a test so that
    /// anyone tempted to switch back to it has to delete this first.
    ///
    /// Two subagents of one *kind*, spawned concurrently. They share
    /// `agent_name` exactly and differ in `thread_id`, so a key built on the
    /// name collapses them into one pin — and docs/internal/v0-plan.md records a Codex
    /// session where 91% of spend was a subagent's.
    #[test]
    fn two_subagents_of_one_kind_are_two_lineages() {
        let spawn = |thread: &str| {
            let metadata = format!(
                r#"{{"session_id":"01a08251-cd15","thread_id":"{thread}",
                     "agent_name":"/root/audit_codex_support","thread_source":"subagent"}}"#
            );
            lineage(&[("x-codex-turn-metadata", &metadata)]).key_part()
        };
        assert_ne!(
            spawn("01a08261-a6cb"),
            spawn("01a08261-b7dd"),
            "same agent_name, different threads: these must not share a pin"
        );
    }

    /// A subagent must never land on the developer's key, even if its
    /// `thread_id` matches the session. Not seen in captures — the guard exists
    /// so that the case is closed by construction rather than by observation,
    /// because the failure is a spawn overwriting the developer's decision.
    #[test]
    fn a_spawn_never_collapses_onto_the_main_thread() {
        let got = lineage(&[(
            "x-codex-turn-metadata",
            r#"{"session_id":"s1","thread_id":"s1","thread_source":"subagent"}"#,
        )]);
        assert_eq!(got.session_id.as_deref(), Some("s1"));
        assert_eq!(
            got.agent_id.as_deref(),
            Some("s1"),
            "it says it is a spawn, so it gets a lineage of its own"
        );
        assert!(!got.is_main_thread());

        // A parent pointer says the same thing when `thread_source` does not.
        let got = lineage(&[(
            "x-codex-turn-metadata",
            r#"{"session_id":"s1","thread_id":"s1","parent_thread_id":"s0"}"#,
        )]);
        assert!(!got.is_main_thread());

        // And the ordinary main thread is still the main thread.
        let got = lineage(&[(
            "x-codex-turn-metadata",
            r#"{"session_id":"s1","thread_id":"s1","thread_source":"user"}"#,
        )]);
        assert!(got.is_main_thread());
    }

    #[test]
    fn a_harness_that_states_nothing_but_a_session_is_one_main_thread() {
        let got = lineage(&[("session-id", "01a08239-be14")]);
        assert_eq!(got.session_id.as_deref(), Some("01a08239-be14"));
        assert_eq!(got.agent_id, None);
    }

    /// opencode 1.17, captured: both headers carry its `ses_…` id, on every
    /// npm package, stable across `-s` resume.
    #[test]
    fn opencode_states_its_session_in_its_affinity_headers() {
        let got = lineage(&[
            (
                "user-agent",
                "opencode/1.17.15 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14",
            ),
            ("x-session-id", "ses_edd98fa32ffeAJqiu7nb7uvOoi"),
            ("x-session-affinity", "ses_edd98fa32ffeAJqiu7nb7uvOoi"),
        ]);
        assert_eq!(
            got.session_id.as_deref(),
            Some("ses_edd98fa32ffeAJqiu7nb7uvOoi")
        );
        assert!(got.is_main_thread());
        assert_eq!(
            lineage(&[("x-session-id", "ses_b")]).session_id.as_deref(),
            Some("ses_b")
        );
    }

    /// pi 1.1, captured: `x-session-affinity` on Anthropic's wire with
    /// `sendSessionAffinityHeaders`, `session_id` on OpenAI's -- the same
    /// UUIDv7, its session file's.
    #[test]
    fn pi_states_its_session_on_either_wire() {
        let id = "01a1226e-8acf-734f-89bd-b20ce7259a72";
        let messages = lineage(&[
            ("user-agent", "pi (darwin 24.6.0; arm64)"),
            ("x-session-affinity", id),
        ]);
        let responses = lineage(&[("session_id", id), ("x-client-request-id", id)]);
        assert_eq!(messages.session_id.as_deref(), Some(id));
        assert_eq!(responses, messages);
    }

    /// `x-session-id` first. opencode used to send a coarser `session-id` (a
    /// `task…` id covering a parent and its children, 2026-09-24/25), and the
    /// session is the id it names its parent by. `session-id` stays last: a
    /// Codex older than its metadata header sends nothing else.
    #[test]
    fn the_affinity_headers_win_over_the_plain_session_header() {
        assert_eq!(
            lineage(&[("session-id", "task_1"), ("x-session-id", "ses_1")])
                .session_id
                .as_deref(),
            Some("ses_1")
        );
        assert_eq!(
            lineage(&[("session-id", "task_1"), ("x-session-affinity", "ses_1")])
                .session_id
                .as_deref(),
            Some("ses_1")
        );
        assert_eq!(
            lineage(&[("session-id", "a"), ("x-session-affinity", "")])
                .session_id
                .as_deref(),
            Some("a"),
            "a blank header falls through"
        );
        assert_eq!(lineage(&[("x-session-affinity", "")]), Lineage::default());
    }

    /// opencode at `8eb272c` (2026-10-26): `x-session-id` and
    /// `x-session-affinity` carry its affinity -- a child's parent, a fork's
    /// source, otherwise the session itself -- and `x-opencode-session-id` the
    /// session's own id. A child is its parent's session on a lineage of its
    /// own, as a Claude Code subagent is: its decision must not overwrite the
    /// parent's.
    #[test]
    fn an_opencode_child_is_its_parents_session_on_a_lineage_of_its_own() {
        let child = lineage(&[
            ("x-session-id", "ses_parent"),
            ("x-session-affinity", "ses_parent"),
            ("x-opencode-session-id", "ses_child"),
            ("x-parent-session-id", "ses_parent"),
        ]);
        assert_eq!(child.session_id.as_deref(), Some("ses_parent"));
        assert_eq!(child.agent_id.as_deref(), Some("ses_child"));

        let parent = lineage(&[
            ("x-session-id", "ses_parent"),
            ("x-session-affinity", "ses_parent"),
            ("x-opencode-session-id", "ses_parent"),
        ]);
        assert_eq!(parent.session_id.as_deref(), Some("ses_parent"));
        assert!(parent.is_main_thread());
    }

    #[test]
    fn a_client_that_states_no_identity_says_so_rather_than_guessing() {
        assert_eq!(lineage(&[]), Lineage::default());
    }

    /// A blank header is an absent one. Otherwise every client that sends one
    /// keys into a single shared lineage — the same degenerate bucket a missing
    /// header produces, and worse for looking populated.
    #[test]
    fn a_blank_header_is_not_an_identity() {
        assert_eq!(
            lineage(&[
                ("x-claude-code-session-id", ""),
                ("x-claude-code-agent-id", ""),
            ]),
            Lineage::default()
        );
        assert_eq!(lineage(&[("session-id", "")]), Lineage::default());
        assert_eq!(
            lineage(&[("x-codex-turn-metadata", "")]),
            Lineage::default()
        );

        // And the half-stated case: a real session, a blank agent.
        let got = lineage(&[
            ("x-claude-code-session-id", "sess-a"),
            ("x-claude-code-agent-id", ""),
        ]);
        assert_eq!(got.session_id.as_deref(), Some("sess-a"));
        assert_eq!(got.agent_id, None, "blank is the main thread, not an agent");
    }

    // --- the edges --------------------------------------------------------

    /// Not a case seen in the corpus — all 141 captured Codex requests carry
    /// both — but the metadata is the half that must be read for the thread, so
    /// the session is taken from it too rather than from a header that could
    /// drift away from it.
    #[test]
    fn codex_without_the_session_header_still_has_a_session() {
        let got = lineage(&[(
            "x-codex-turn-metadata",
            r#"{"session_id":"01a08239-be14","thread_id":"01a08239-be14","thread_source":"user"}"#,
        )]);
        assert_eq!(got.session_id.as_deref(), Some("01a08239-be14"));
    }

    /// And the reverse, so that a Codex release which drops `session_id` from
    /// the blob degrades to the header rather than to nothing.
    #[test]
    fn the_plain_header_backs_up_a_metadata_that_omits_the_session() {
        let got = lineage(&[
            ("session-id", "01a08239-be14"),
            (
                "x-codex-turn-metadata",
                r#"{"thread_id":"01a08261-a6cb","thread_source":"subagent"}"#,
            ),
        ]);
        assert_eq!(got.session_id.as_deref(), Some("01a08239-be14"));
        assert_eq!(got.agent_id.as_deref(), Some("01a08261-a6cb"));
    }

    #[test]
    fn unreadable_metadata_falls_back_to_the_plain_header() {
        let got = lineage(&[
            ("session-id", "01a08239-be14"),
            ("x-codex-turn-metadata", "{"),
        ]);
        assert_eq!(got.session_id.as_deref(), Some("01a08239-be14"));
        assert_eq!(got.agent_id, None);
    }

    /// Claude Code wins where both appear, matching the precedent
    /// `InFlight::begin` already set for the session header.
    #[test]
    fn claude_codes_headers_win_over_a_generic_session() {
        let got = lineage(&[
            ("x-claude-code-session-id", "sess-claude"),
            ("session-id", "sess-generic"),
        ]);
        assert_eq!(got.session_id.as_deref(), Some("sess-claude"));
    }

    /// The reason both halves are length-prefixed. Without it these two are
    /// one key, and they are two different agents in two different sessions.
    #[test]
    fn a_key_cannot_be_forged_by_moving_the_boundary() {
        let left = Lineage {
            session_id: Some("a".to_string()),
            agent_id: Some("bc".to_string()),
        };
        let right = Lineage {
            session_id: Some("ab".to_string()),
            agent_id: Some("c".to_string()),
        };
        assert_ne!(left.key_part(), right.key_part());
    }

    /// An absent agent has one spelling, so the main thread has one key.
    #[test]
    fn the_main_thread_keys_the_same_way_every_time() {
        let a = lineage(&[("x-claude-code-session-id", "s")]);
        let b = lineage(&[(
            "x-codex-turn-metadata",
            r#"{"session_id":"s","thread_id":"s"}"#,
        )]);
        assert_eq!(a.key_part(), b.key_part());
    }

    #[test]
    fn antigravity_extracts_root_and_subagent_lineage_and_resolves_nested_parents() {
        let got_hdr = lineage(&[("x-aicode-trajectory-id", "traj-123")]);
        assert_eq!(got_hdr.session_id.as_deref(), Some("traj-123"));

        let root_body = serde_json::json!({
            "systemInstruction": {
                "parts": [{
                    "text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: root-uuid\n</user_information>"
                }]
            },
            "contents": [{
                "role": "user",
                "parts": [{"text": "<USER_REQUEST>\nhello\n</USER_REQUEST>"}]
            }]
        });
        let root_lin = Lineage::from_gemini_body(&root_body).expect("root lineage");
        assert_eq!(root_lin.session_id.as_deref(), Some("root-uuid"));
        assert_eq!(root_lin.agent_id, None);

        let sub_a_body = serde_json::json!({
            "systemInstruction": {
                "parts": [{
                    "text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: sub-a-uuid\n</user_information>"
                }]
            },
            "contents": [{
                "role": "user",
                "parts": [{"text": "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:56Z sender=root-uuid priority=MESSAGE_PRIORITY_HIGH content=Audit repo\n</SYSTEM_MESSAGE>"}]
            }]
        });
        let mut sub_a = Lineage::from_gemini_body(&sub_a_body).expect("subagent A lineage");
        assert_eq!(sub_a.session_id.as_deref(), Some("root-uuid"));
        assert_eq!(sub_a.agent_id.as_deref(), Some("sub-a-uuid"));

        let parents = SubagentParents::new();
        parents.resolve("org_1", &mut sub_a);
        assert_eq!(sub_a.session_id.as_deref(), Some("root-uuid"));

        let sub_b_body = serde_json::json!({
            "systemInstruction": {
                "parts": [{
                    "text": "<user_information>\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: sub-b-uuid\n</user_information>"
                }]
            },
            "contents": [{
                "role": "user",
                "parts": [{"text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:58:10Z sender=sub-a-uuid priority=MESSAGE_PRIORITY_HIGH content=Sub-task\n</SYSTEM_MESSAGE>"}]
            }]
        });
        let mut sub_b = Lineage::from_gemini_body(&sub_b_body).expect("subagent B lineage");
        parents.resolve("org_1", &mut sub_b);
        assert_eq!(
            sub_b.session_id.as_deref(),
            Some("root-uuid"),
            "nested subagent resolves transitively to root session"
        );
        assert_eq!(sub_b.agent_id.as_deref(), Some("sub-b-uuid"));
    }
}
