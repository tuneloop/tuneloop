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
//! | anything else | `session-id` | none — the main thread |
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
//! Codex's plain `session-id` header is a newer addition than the metadata: 42
//! of 141 captured Codex requests carry the metadata and no `session-id` header
//! at all, and every one of the 99 that carry both agree. Reading the header
//! alone leaves those 42 with a null session — a degenerate key on a wire where
//! PLAN.md records 29 of 32 requests as subagent traffic. The metadata is
//! strictly more available and costs nothing extra, because deriving the agent
//! has already parsed it.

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
            return Self {
                // The thread, unless it *is* the session — see the module doc.
                agent_id: match (&thread, &session) {
                    (Some(thread), Some(session)) if thread == session => None,
                    _ => thread,
                },
                session_id: session,
            };
        }

        Self {
            session_id: generic_session(&header),
            agent_id: None,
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

    /// Whether this is the developer's own thread rather than an agent's.
    pub fn is_main_thread(&self) -> bool {
        self.agent_id.is_none()
    }
}

/// The session header every harness but Claude Code sends, when it sends one.
fn generic_session<'a>(header: &impl Fn(&str) -> Option<&'a str>) -> Option<String> {
    header(GENERIC_SESSION)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

const CLAUDE_CODE_SESSION: &str = "x-claude-code-session-id";
const CLAUDE_CODE_AGENT: &str = "x-claude-code-agent-id";
const GENERIC_SESSION: &str = "session-id";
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
    /// name collapses them into one pin — and PLAN.md records a Codex session
    /// where 91% of spend was a subagent's.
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

    #[test]
    fn a_harness_that_states_nothing_but_a_session_is_one_main_thread() {
        let got = lineage(&[("session-id", "01a08239-be14")]);
        assert_eq!(got.session_id.as_deref(), Some("01a08239-be14"));
        assert_eq!(got.agent_id, None);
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

    /// 42 of 141 captured Codex requests carry the metadata and no `session-id`
    /// header. Reading the header alone leaves every one of them with a null
    /// session — on the wire where subagent traffic is the majority.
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
}
