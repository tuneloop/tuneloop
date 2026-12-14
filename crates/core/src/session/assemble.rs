//! Layer 3: one session, assembled from read requests and decoded replies.
//!
//! Format-neutral: everything here works on [`Item`]s, whichever client sent
//! the requests and whichever provider answered them.
//!
//! Every request re-sends the conversation so far. Each lineage's history is a
//! log that is only appended to: what a request adds is what follows the last
//! message already placed, and then its reply.
//!
//! - **The replies are the ground truth for the assistant side.** A client
//!   re-sends its own copy of each reply, which can differ from what the model
//!   produced. The reply also carries what the copy cannot: the model that
//!   served it, its usage and its cost. So where a request carries its copy
//!   of a reply, the reply is kept.
//! - **Each message is taken from the first request that carried it.** A
//!   client may rewrite history it re-sends -- Claude Code clears old tool
//!   results to save context -- and the first copy is what the model actually
//!   read at the time.
//! - **A message is found by identity**: a tool call or result by its id,
//!   anything else by its text. Not by its bytes, since a copy carries cache
//!   markers the reply did not and Claude Code clears old results. Not by
//!   position, since Claude Code has inserted messages before earlier replies.
//! - **Nothing placed is taken out but a reply the client did not keep.** A
//!   rewind's abandoned branch, and what a compaction summarised, stay in the
//!   session behind a mark.
//!
//! The agent's own side calls are not the conversation, and each subagent is
//! a thread of its own.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::claude_code::{self, MappedAction};
use super::model::{
    AssistantMessage, CanonicalAction, ContentBlock, Event, GitEvent, GitSource, GitState, Project,
    Raw, Session, SubagentMeta, SystemEvent, TokenUsage, ToolCall, ToolResult, UserMessage,
};
use super::responses::Continues;
use super::{antigravity, codex, exec, git, opencode, pi};
use super::{decode, read, Item, RebuildError, Role, Turn, PARSE_VERSION};
use crate::store::{RebuiltSession, SessionOutcome};
use crate::time::iso8601_of;

/// An item in the assembled history, with when it happened and, for a reply,
/// what the gateway recorded about serving it.
struct Placed {
    item: Item,
    /// What a later copy of it is found by: its [`identity`], hashed.
    key: Option<u64>,
    at_ms: u64,
    /// The request it was placed from: the first to carry it, or the one it
    /// is the reply to.
    request_id: String,
    served: Option<Served>,
    /// A reply the client did not keep: it sent the same history again.
    dropped: bool,
    /// Where in the log the message it follows on its branch is: the one
    /// before it in the request that sent it, or what that request picked up
    /// from. `None` for the first message of a history.
    parent: Option<usize>,
}

/// What two copies of one message have in common, whatever else a client
/// changed: the ids of its tool calls or results, which survive Claude Code
/// clearing a result's content, or else its text.
#[derive(PartialEq, Hash)]
enum Identity<'a> {
    Calls(Vec<&'a str>),
    Results(Vec<&'a str>),
    Text(Vec<&'a str>),
}

fn identity(item: &Item) -> (Role, Identity<'_>) {
    let mut calls = Vec::new();
    let mut results = Vec::new();
    let mut text = Vec::new();
    for block in &item.blocks {
        match block {
            ContentBlock::ToolUse { id, .. } => calls.push(id.as_str()),
            ContentBlock::ToolResult { tool_use_id, .. } => results.push(tool_use_id.as_str()),
            ContentBlock::Text { text: t } => text.push(t.trim()),
            // Not what a message is found by: a client that stops re-sending
            // an old image would otherwise read as a rewind.
            ContentBlock::Thinking { .. }
            | ContentBlock::Image { .. }
            | ContentBlock::Document { .. } => {}
        }
    }
    let identity = if !calls.is_empty() {
        Identity::Calls(calls)
    } else if !results.is_empty() {
        Identity::Results(results)
    } else {
        Identity::Text(text)
    };
    (item.role, identity)
}

/// An item's identity as a key, or `None` for an item nothing should be found
/// by: a context note, which an agent repeats word for word, or a reply with
/// nothing in it but thinking.
fn key(item: &Item) -> Option<u64> {
    if item.role == Role::Context {
        return None;
    }
    let identity = identity(item);
    if let (_, Identity::Text(text)) = &identity {
        if text.iter().all(|t| t.is_empty()) {
            return None;
        }
    }
    let mut hasher = std::hash::DefaultHasher::new();
    identity.hash(&mut hasher);
    Some(hasher.finish())
}

struct Served {
    /// The provider's id for the reply, which a chained request names.
    id: Option<String>,
    model: Option<String>,
    usage: TokenUsage,
    cost_usd: Option<f64>,
}

enum Entry {
    Placed(Placed),
    /// Where a request's history stopped following the one before it:
    /// `history_branch` for a rewind, `compact_boundary` after the agent's
    /// summariser, `history_break` for a history that kept nothing, and
    /// `history_gap` where a request leaned on state the gateway never saw.
    Mark {
        subtype: &'static str,
        at_ms: u64,
        /// What a compaction kept, when it kept something: context goes on
        /// through it. `None` for a history started from nothing, and for a
        /// rewind's mark, whose branch names its own parent.
        parent: Option<usize>,
        /// For a mark that starts a history again, where the history before
        /// it left off: the conversation goes on through it, the context does
        /// not. `None` for a rewind's mark.
        logical_parent: Option<usize>,
    },
}

/// One lineage's history: the main thread's, or one subagent's.
#[derive(Default)]
struct Thread {
    /// Everything placed, in order. Only ever appended to: a rewind's
    /// abandoned branch and what a compaction summarised stay, behind a mark.
    log: Vec<Entry>,
    /// The agent summarised this thread's conversation, and the next history
    /// is expected to begin again from the summary.
    compacting: bool,
    /// The conversation the provider keeps that the last reply was in, when
    /// the request for it named one.
    conversation: Option<String>,
    /// The path Codex names a thread by (`agent_name`: `/root/<task name>`),
    /// from the first of its requests that states one.
    path: Option<String>,
}

impl Thread {
    fn events(self, agent: Option<&str>) -> Vec<Event> {
        // Unique across the session: the thread, and the place in its log.
        let id = |at: usize| format!("{}.{at}", agent.unwrap_or("main"));
        self.log
            .iter()
            .enumerate()
            .filter_map(|(at, entry)| match entry {
                Entry::Placed(placed) if placed.dropped => None,
                Entry::Placed(placed) => {
                    Some(event_of(placed, agent, Some(id(at)), placed.parent.map(id)))
                }
                Entry::Mark {
                    subtype,
                    at_ms,
                    parent,
                    logical_parent,
                } => Some(Event::System(SystemEvent {
                    uuid: Some(id(at)),
                    parent_uuid: parent.map(id),
                    logical_parent_uuid: logical_parent.map(id),
                    ts: Some(iso8601_of(*at_ms)),
                    is_sidechain: agent.is_some(),
                    agent_id: agent.map(str::to_string),
                    abandoned: false,
                    subtype: Some(subtype.to_string()),
                    text: None,
                })),
            })
            .collect()
    }

    /// What it was first asked: a subagent's task, as its spawner sent it.
    fn first_ask(&self) -> Option<String> {
        self.live()
            .map(|(_, placed)| placed)
            .find(|placed| placed.item.role == Role::User)
            .map(|placed| text_of(&placed.item.blocks))
    }

    /// Each placed item still in the history, by its place in the log.
    fn live(&self) -> impl DoubleEndedIterator<Item = (usize, &Placed)> {
        self.log
            .iter()
            .enumerate()
            .filter_map(|(at, entry)| match entry {
                Entry::Placed(placed) if !placed.dropped => Some((at, placed)),
                _ => None,
            })
    }

    fn placed(&mut self, at: usize) -> &mut Placed {
        match &mut self.log[at] {
            Entry::Placed(placed) => placed,
            Entry::Mark { .. } => unreachable!("only placed items are found"),
        }
    }

    /// Where a request's history picks up from what is placed, and from which
    /// of its items on it is new.
    ///
    /// The last item placed, found in it, is the usual answer: matching on
    /// that first is what keeps a message sent twice from reading as a
    /// return to the first. Failing that -- a retry, a rewind, a compaction
    /// -- the latest placed item it carries, searching back from its end.
    /// Either way what comes before is not placed again, so a message a
    /// client inserts into earlier history is not placed at all.
    fn anchor(&self, keys: &[Option<u64>]) -> (Option<usize>, usize) {
        let tip = self.live().next_back();
        if let Some((at, Placed { key: Some(tip), .. })) = tip {
            if let Some(from) = keys.iter().rposition(|key| key == &Some(*tip)) {
                return (Some(at), from + 1);
            }
        }
        for (from, key) in keys.iter().enumerate().rev() {
            let Some(key) = key else { continue };
            if let Some((at, _)) = self.live().rev().find(|(_, p)| p.key == Some(*key)) {
                return (Some(at), from + 1);
            }
        }
        (None, 0)
    }

    /// Mark where a history stopped following the one before, returning
    /// where the mark went.
    fn mark(
        &mut self,
        subtype: &'static str,
        at_ms: u64,
        parent: Option<usize>,
        logical_parent: Option<usize>,
    ) -> usize {
        self.log.push(Entry::Mark {
            subtype,
            at_ms,
            parent,
            logical_parent,
        });
        self.log.len() - 1
    }

    /// Place an item after `parent`, returning where it went.
    fn push(
        &mut self,
        item: Item,
        at_ms: u64,
        request_id: &str,
        served: Option<Served>,
        parent: Option<usize>,
    ) -> usize {
        self.log.push(Entry::Placed(Placed {
            key: key(&item),
            item,
            at_ms,
            request_id: request_id.to_string(),
            served,
            dropped: false,
            parent,
        }));
        self.log.len() - 1
    }

    /// Place what a request adds to the history, and the reply to it.
    fn place(&mut self, turn: &Turn, request: read::Request, reply: decode::Reply) {
        let at_ms = turn.received_at_ms;
        let sent = request.history;
        let keys: Vec<Option<u64>> = sent.iter().map(key).collect();
        let tip = self.live().next_back().map(|(at, _)| at);

        // A mark this request starts its history again under, if any.
        let mut restart: Option<usize> = None;
        // A request that leans on provider-held state sends only what is
        // new, after the reply it names.
        let (anchor, mut from) = match &request.continues {
            None => self.anchor(&keys),
            // Only a continuation of the same conversation. Another one -- or
            // one this thread was not in -- has history this did not see.
            Some(Continues::Conversation(id))
                if self.conversation.as_deref() == Some(id.as_str()) =>
            {
                (tip, 0)
            }
            Some(Continues::Conversation(_)) => {
                if tip.is_some() {
                    restart = Some(self.mark("history_gap", at_ms, None, tip));
                }
                (None, 0)
            }
            Some(Continues::Response(id)) => {
                let named = self
                    .live()
                    .rev()
                    .find(|(_, p)| p.served.as_ref().and_then(|s| s.id.as_deref()) == Some(id))
                    .map(|(at, _)| at);
                if named.is_none() {
                    restart = Some(self.mark("history_gap", at_ms, None, tip));
                }
                (named, 0)
            }
        };

        // What the first new item follows: where this request picked up.
        let mut parent = anchor;
        match anchor {
            Some(anchor) => {
                // What is placed after where this picks up, which the client
                // did not carry forward, and whether each is a reply.
                let mut left: Vec<(usize, bool)> = self
                    .live()
                    .filter(|(at, _)| *at > anchor)
                    .map(|(at, placed)| (at, placed.served.is_some()))
                    .collect();
                // A reply whose copy does not read the same -- an encoder
                // that named a call differently live -- is still the reply
                // at this point in the history.
                if let (Some(&(reply, true)), Some(copy)) = (left.first(), sent.get(from)) {
                    if copy.role == Role::Assistant {
                        from += 1;
                        left.remove(0);
                        parent = Some(reply);
                    }
                }
                match left[..] {
                    [] => {}
                    // The same history sent again: the client did not keep
                    // the reply -- a stream that broke, retried.
                    [(reply, true)] => self.placed(reply).dropped = true,
                    // A compaction that kept messages: what follows hangs under
                    // its mark, which follows what it kept and names where the
                    // conversation was, so the work it summarised stays on the
                    // conversation's path.
                    _ if self.compacting => {
                        restart = Some(self.mark("compact_boundary", at_ms, parent, tip));
                    }
                    // A rewind: the new branch follows where it went back to.
                    _ => {
                        self.mark("history_branch", at_ms, None, None);
                    }
                }
            }
            // Nothing carried over: a new history, not a changed one.
            None if tip.is_some() && request.continues.is_none() => {
                let carries_context_summary = sent.first().is_some_and(|first| {
                    first.role == Role::Context
                        && first.blocks.iter().any(|b| {
                            matches!(b, ContentBlock::Text { text } if text.starts_with("<CONTEXT_SUMMARY>"))
                        })
                });
                let subtype = if self.compacting || carries_context_summary {
                    "compact_boundary"
                } else {
                    "history_break"
                };
                restart = Some(self.mark(subtype, at_ms, None, tip));
            }
            None => {}
        }

        // A history started again follows its mark, as Claude Code's summary
        // follows its `compact_boundary`.
        if restart.is_some() {
            parent = restart;
        }
        // Each new item follows the one before it, and the reply the last.
        for item in sent.into_iter().skip(from) {
            parent = Some(self.push(item, at_ms, &turn.id, None, parent));
        }
        self.push(
            reply.item,
            turn.received_at_ms + turn.duration_ms,
            &turn.id,
            Some(Served {
                id: reply.id,
                model: reply.model,
                usage: turn.usage,
                cost_usd: turn.cost_usd,
            }),
            parent,
        );
        self.compacting = false;
        self.conversation = match request.continues {
            Some(Continues::Conversation(id)) => Some(id),
            _ => None,
        };
    }
}

/// Rebuild one session from its turns, in the order they were received.
pub fn rebuild(source: &str, session_id: &str, turns: &[Turn]) -> Result<Session, RebuildError> {
    let mut rebuilder = Rebuilder::new(source, session_id);
    for turn in turns {
        rebuilder.push(turn)?;
    }
    rebuilder.finish().map(|(session, _)| session)
}

/// The rebuild, one turn at a time.
///
/// Every request re-sends the conversation so far, so a session's bodies add
/// up to the square of its length. Fed one turn at a time, a rebuild holds the
/// history once plus the body in hand, whatever the session's length.
pub struct Rebuilder {
    source: String,
    session_id: String,
    main: Thread,
    /// Each subagent's own thread, by its id, in the order they first spoke.
    subagents: Vec<(String, Thread)>,
    hash: Sha256,
    /// The first request read and the last reply, across every thread.
    span: Option<(u64, u64)>,
    /// Every turn's, side calls and subagents included.
    cost_usd: Option<f64>,
    /// What the turns' opening requests' headers said about the repo's state,
    /// each at the request it came from.
    git_headers: Vec<(u64, GitEvent)>,
    /// The working directory the agent's system prompt names, from the first
    /// request that names one.
    cwd: Option<String>,
}

/// What a rebuild knows that the document does not carry.
pub struct Totals {
    pub started_ms: u64,
    pub ended_ms: u64,
    pub cost_usd: Option<f64>,
    pub first_prompt: Option<String>,
}

impl Rebuilder {
    pub fn new(source: &str, session_id: &str) -> Self {
        let mut hash = Sha256::new();
        hash.update(PARSE_VERSION.to_le_bytes());
        Self {
            source: source.to_string(),
            session_id: session_id.to_string(),
            main: Thread::default(),
            subagents: Vec::new(),
            hash,
            span: None,
            cost_usd: None,
            git_headers: Vec::new(),
            cwd: None,
        }
    }

    /// The next turn. A turn tagged as a side call is counted and not read,
    /// so its bodies may be left empty.
    pub fn push(&mut self, turn: &Turn) -> Result<(), RebuildError> {
        if let Some(cost) = turn.cost_usd {
            *self.cost_usd.get_or_insert(0.0) += cost;
        }
        if turn.harness_prompt_kind.as_deref() == Some("conversation_summary") {
            self.thread(&turn.agent_id).compacting = true;
        }
        if !turn.is_read() {
            return Ok(());
        }
        self.read_git(turn);

        let request = match read::request(turn) {
            Ok(request) => request,
            // A request the provider refused may have been refused for this
            // very body. It moved nothing forward, so it is skipped rather
            // than refusing the session around it.
            Err(_) if !(200..300).contains(&turn.status) => return Ok(()),
            Err(error) => return Err(error),
        };
        let end = turn.received_at_ms + turn.duration_ms;
        self.span = Some(match self.span {
            None => (turn.received_at_ms, end),
            Some((start, last)) => (start.min(turn.received_at_ms), last.max(end)),
        });
        for blob in [&turn.request_blob, &turn.response_blob] {
            self.hash.update(blob.as_deref().unwrap_or("").as_bytes());
            self.hash.update(b"\0");
        }
        if request.side_call {
            return Ok(());
        }
        // Nothing answered, nothing moved forward: whatever this sent, the
        // request that is answered sends again.
        let Some(reply) = decode::reply(turn)? else {
            return Ok(());
        };
        let thread = self.thread(&turn.agent_id);
        if thread.path.is_none() {
            thread.path = git::codex_metadata(&turn.request_headers, "agent_name")
                .and_then(|path| path.as_str().map(str::to_string));
        }
        thread.place(turn, request, reply);
        Ok(())
    }

    /// What a turn's opening request says about the repo: its headers, and the
    /// working directory in the agent's system prompt (which the document,
    /// holding messages only, does not keep).
    fn read_git(&mut self, turn: &Turn) {
        if !matches!(turn.turn_kind.as_deref(), Some("user" | "subagent")) {
            return;
        }
        let event = |source: GitSource, checkout: git::Checkout| GitEvent {
            source,
            ts: Some(iso8601_of(turn.received_at_ms)),
            request_id: Some(turn.id.clone()),
            agent_id: turn.agent_id.clone(),
            path: checkout.path,
            remote: checkout.remote,
            branch: checkout.branch,
            commit: checkout.commit,
            dirty: checkout.dirty,
        };
        let at = turn.received_at_ms;
        for checkout in git::codex_workspaces(&turn.request_headers) {
            self.git_headers
                .push((at, event(GitSource::CodexHeader, checkout)));
        }
        if let Some(checkout) = git::declared(&turn.request_headers) {
            self.git_headers
                .push((at, event(GitSource::TuneloopHeader, checkout)));
        }
        // The main thread's prompt names where the session runs. Read once:
        // a body is the whole history, and parsing it again costs.
        if self.cwd.is_none() && turn.agent_id.is_none() && !turn.request_body.is_empty() {
            if let Ok(body) = serde_json::from_slice::<Value>(&turn.request_body) {
                self.cwd = git::prompt_working_directory(&body);
            }
        }
    }

    /// The thread a lineage's turns go to: the main thread's, or a subagent's.
    fn thread(&mut self, agent: &Option<String>) -> &mut Thread {
        let Some(agent) = agent else {
            return &mut self.main;
        };
        let at = match self.subagents.iter().position(|(id, _)| id == agent) {
            Some(at) => at,
            None => {
                self.subagents.push((agent.clone(), Thread::default()));
                self.subagents.len() - 1
            }
        };
        &mut self.subagents[at].1
    }

    pub fn finish(self) -> Result<(Session, Totals), RebuildError> {
        let Some((started_ms, ended_ms)) = self.span else {
            return Err(RebuildError::Empty);
        };

        // The main thread, then each subagent's, as enterprise merges them.
        let firsts: Vec<Option<String>> = self
            .subagents
            .iter()
            .map(|(_, thread)| thread.first_ask())
            .collect();
        let paths: Vec<Option<String>> = self
            .subagents
            .iter()
            .map(|(_, thread)| thread.path.clone())
            .collect();
        let mut events = self.main.events(None);
        let ids: Vec<String> = self.subagents.iter().map(|(id, _)| id.clone()).collect();
        for (id, thread) in self.subagents {
            events.extend(thread.events(Some(&id)));
        }
        mark_abandoned(&mut events);
        if !events.iter().any(|e| matches!(e, Event::Assistant(_))) {
            return Err(RebuildError::NeverAnswered);
        }

        let mut models: Vec<String> = Vec::new();
        let mut tokens = TokenUsage::default();
        for event in &events {
            if let Event::Assistant(reply) = event {
                tokens.add(&reply.usage);
                if let Some(model) = &reply.model {
                    if !models.contains(model) {
                        models.push(model.clone());
                    }
                }
            }
        }

        let vocabulary = Vocabulary::of(&self.source);
        let tool_calls = tool_calls(vocabulary, &events);
        let subagents = linked(&ids, &firsts, &paths, &tool_calls);
        let git = git_state(&events, self.git_headers, self.cwd.as_deref());
        let project = git
            .as_ref()
            .and_then(|g| g.start.as_ref())
            .map(|start| Project {
                cwd: start.cwd.clone(),
                repo: start.remote.as_deref().map(|remote| {
                    crate::github::repo_of_remote(remote)
                        .map_or_else(|| remote.to_string(), |r| r.full_name)
                }),
                branch: start.branch.clone(),
            })
            .unwrap_or_default();
        let session = Session {
            id: format!("{}:{}", self.source, self.session_id),
            session_id: self.session_id.clone(),
            provider: provider_of(&self.source).to_string(),
            source: self.source,
            project,
            started_at: Some(iso8601_of(started_ms)),
            ended_at: Some(iso8601_of(ended_ms)),
            models,
            tokens,
            tool_calls,
            events,
            subagents: (!subagents.is_empty()).then_some(subagents),
            git,
            raw: Raw {
                path: "gateway".into(),
                content_hash: hex::encode(self.hash.finalize()),
            },
        };
        let totals = Totals {
            started_ms,
            ended_ms,
            cost_usd: self.cost_usd,
            first_prompt: first_prompt(&session.events),
        };
        Ok((session, totals))
    }

    /// The rebuild as it is stored: the summary the list reads, and the
    /// document gzipped. A rebuild that fails here would fail the same way
    /// every time, so it is a refusal rather than a failure to retry.
    pub fn outcome(self) -> SessionOutcome {
        let (session, totals) = match self.finish() {
            Ok(done) => done,
            Err(error) => return SessionOutcome::Refused(error.to_string()),
        };
        let at = |ms: u64| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);

        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        // Into memory: nothing to fail but allocation.
        serde_json::to_writer(&mut gz, &session).expect("a session serializes");
        let gz = gz.finish().expect("gzip into memory");

        SessionOutcome::Rebuilt(Box::new(RebuiltSession {
            provider: session.provider.clone(),
            started_at: Some(at(totals.started_ms)),
            ended_at: Some(at(totals.ended_ms)),
            n_tool_calls: session.tool_calls.len() as i32,
            models: session.models.clone(),
            tokens: session.tokens,
            cost_usd: totals.cost_usd,
            content_hash: session.raw.content_hash.clone(),
            first_prompt: totals.first_prompt,
            start: crate::store::SessionStart {
                cwd: session.project.cwd.clone(),
                repo: session.project.repo.clone(),
                branch: session.project.branch.clone(),
                commit: session
                    .git
                    .as_ref()
                    .and_then(|g| g.start.as_ref())
                    .and_then(|s| s.commit.clone()),
                source: session
                    .git
                    .as_ref()
                    .and_then(|g| g.start.as_ref())
                    .map(|s| {
                        serde_json::to_value(s.source)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap_or_default()
                    }),
            },
            gz,
        }))
    }
}

/// Mark each event of a branch a rewind left, which the conversation did not
/// go on with.
///
/// What the conversation as it ended went through -- each thread's latest
/// message's ancestry, crossing a compaction by its logical parent -- is never
/// left, so a branch the developer returned to (pi's `/tree`) is kept, and
/// what a compaction on that path summarised stays. Of the rest, what lies
/// between a rewind's fork and its mark was left: both halves of a branch
/// that had its own compaction.
///
/// Decided here, once, rather than by each reader, so that the viewer and task
/// mining agree on which turns the conversation went on with.
fn mark_abandoned(events: &mut [Event]) {
    for at in abandoned(events) {
        match &mut events[at] {
            Event::User(u) => u.abandoned = true,
            Event::Assistant(a) => a.abandoned = true,
            Event::System(s) => s.abandoned = true,
        }
    }
}

/// An event's id, the one it follows on its branch, and for a mark that starts
/// a history again, where the conversation was before it.
fn links(e: &Event) -> (Option<&str>, Option<&str>, Option<&str>) {
    match e {
        Event::User(u) => (u.uuid.as_deref(), u.parent_uuid.as_deref(), None),
        Event::Assistant(a) => (a.uuid.as_deref(), a.parent_uuid.as_deref(), None),
        Event::System(s) => (
            s.uuid.as_deref(),
            s.parent_uuid.as_deref(),
            s.logical_parent_uuid.as_deref(),
        ),
    }
}

fn subtype(e: &Event) -> Option<&str> {
    match e {
        Event::System(s) => s.subtype.as_deref(),
        _ => None,
    }
}

fn thread_of(e: &Event) -> Option<&str> {
    match e {
        Event::User(u) => u.agent_id.as_deref(),
        Event::Assistant(a) => a.agent_id.as_deref(),
        Event::System(s) => s.agent_id.as_deref(),
    }
}

/// [`mark_abandoned`]'s rule: the positions of the events it marks.
fn abandoned(events: &[Event]) -> Vec<usize> {
    let is_mark = |e: &Event| {
        matches!(
            subtype(e),
            Some("history_branch" | "compact_boundary" | "history_break" | "history_gap")
        )
    };

    let by_id: HashMap<&str, usize> = events
        .iter()
        .enumerate()
        .filter_map(|(at, e)| links(e).0.map(|id| (id, at)))
        .collect();
    let mut threads: Vec<(Option<&str>, Vec<usize>)> = Vec::new();
    for (at, e) in events.iter().enumerate() {
        match threads.iter_mut().find(|(agent, _)| *agent == thread_of(e)) {
            Some((_, thread)) => thread.push(at),
            None => threads.push((thread_of(e), vec![at])),
        }
    }

    let mut left = Vec::new();
    for (_, thread) in &threads {
        // Every link back, a compaction mark's to what it kept and to where
        // the conversation was alike.
        let mut path: std::collections::HashSet<&str> = Default::default();
        let latest = thread
            .iter()
            .rev()
            .find(|&&at| links(&events[at]).0.is_some() && !is_mark(&events[at]));
        let mut todo: Vec<&str> = latest
            .and_then(|&at| links(&events[at]).0)
            .into_iter()
            .collect();
        while let Some(id) = todo.pop() {
            if !path.insert(id) {
                continue;
            }
            if let Some(&at) = by_id.get(id) {
                let (_, parent, logical) = links(&events[at]);
                todo.extend(parent);
                todo.extend(logical);
            }
        }

        let index: HashMap<&str, usize> = thread
            .iter()
            .enumerate()
            .filter_map(|(j, &at)| links(&events[at]).0.map(|id| (id, j)))
            .collect();
        for (mark, &at) in thread.iter().enumerate() {
            if subtype(&events[at]) != Some("history_branch") {
                continue;
            }
            // The fork is the resumed message's nearest ancestor from before
            // the mark: its parent may be a context note the new branch
            // opened with.
            let resumed = thread[mark + 1..]
                .iter()
                .find(|&&at| !matches!(events[at], Event::System(_)));
            let mut fork = resumed.and_then(|&at| links(&events[at]).1);
            while let Some(id) = fork {
                match index.get(id) {
                    Some(&j) if j > mark => {
                        fork = by_id.get(id).and_then(|&at| links(&events[at]).1)
                    }
                    _ => break,
                }
            }
            let Some(&from) = fork.and_then(|id| index.get(id)) else {
                continue;
            };
            for &at in thread.get(from + 1..mark).unwrap_or_default() {
                if links(&events[at]).0.is_some_and(|id| !path.contains(id)) {
                    left.push(at);
                }
            }
        }
    }
    left
}

/// What the session declared about its git state: the headers' evidence on
/// each opening request, and where it started. What its commands did is in
/// the calls themselves, which task mining reads and checks against the repo
/// mirror (`mining/`).
fn git_state(
    events: &[Event],
    headers: Vec<(u64, GitEvent)>,
    cwd: Option<&str>,
) -> Option<GitState> {
    let found: Vec<GitEvent> = headers.into_iter().map(|(_, event)| event).collect();
    // Claude Code's block is in its first user message, which every request re-sends.
    let block = events.iter().find_map(|event| match event {
        Event::User(user) if !user.is_sidechain => {
            user.blocks.iter().find_map(|block| match block {
                ContentBlock::Text { text } => git::git_status_block(text),
                _ => None,
            })
        }
        _ => None,
    });
    let start = git::start_of(&found, block.as_ref(), cwd);
    (start.is_some() || !found.is_empty()).then_some(GitState {
        start,
        events: found,
    })
}

/// The developer's first real prompt on the main thread, on one line: by
/// enterprise's rule (`firstUserPrompt` in `core/turns.ts`), so the list reads
/// the same either side. A subagent's task is not the developer's.
///
/// Applied per text block. Claude Code sends a slash command's echo and the
/// ask typed after it as blocks of one message, where its transcript -- which
/// enterprise reads -- has them as separate entries; judged whole, the message
/// would be machinery and the ask in it lost.
fn first_prompt(events: &[Event]) -> Option<String> {
    events.iter().find_map(|event| match event {
        Event::User(user) if !user.is_sidechain => {
            user.blocks.iter().find_map(|block| match block {
                ContentBlock::Text { text } => {
                    let text = crate::turn::strip_reminders(text);
                    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    (!line.is_empty() && !is_machinery(&text)).then_some(line)
                }
                _ => None,
            })
        }
        _ => None,
    })
}

/// A user message Claude Code wrote rather than the developer: a slash
/// command's echo, arguments or output, the local-command caveat, a skill's
/// preamble, an interrupt, a refused tool. Enterprise's `SYNTHETIC_USER_RE`,
/// with every marker held to the block's start, as `turn::is_synthetic` does:
/// a prompt that quotes one is still the developer's. "Tool loaded." is Claude
/// Code's whole text beside a ToolSearch result.
fn is_machinery(text: &str) -> bool {
    static MACHINERY: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    MACHINERY
        .get_or_init(|| {
            regex::Regex::new(
                r"(?i)^Caveat: The messages below|^Base directory for this skill:|^\[Request interrupted|^</?(local-)?command-[a-z]+>|^The user doesn't want to proceed with this tool use|^Tool loaded\.$|^<SYSTEM_MESSAGE>|^The following is a <SYSTEM_MESSAGE>",
            )
            .expect("literal pattern")
        })
        .is_match(text)
}

/// The vendor family enterprise slices by.
fn provider_of(source: &str) -> &'static str {
    match source {
        "claude-code" => "anthropic",
        "codex" => "openai",
        "antigravity" => "google",
        _ => "unknown",
    }
}

fn text_of(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// An item as an event: a subagent's, `agent`, as a sidechain.
fn event_of(
    placed: &Placed,
    agent: Option<&str>,
    uuid: Option<String>,
    parent_uuid: Option<String>,
) -> Event {
    let ts = Some(iso8601_of(placed.at_ms));
    let blocks = placed.item.blocks.clone();
    let is_sidechain = agent.is_some();
    let agent_id = agent.map(str::to_string);
    match placed.item.role {
        Role::User => Event::User(UserMessage {
            uuid,
            parent_uuid,
            ts,
            is_sidechain,
            agent_id,
            abandoned: false,
            request_id: Some(placed.request_id.clone()),
            turn_kind: None,
            text: text_of(&blocks),
            blocks,
        }),
        Role::Context => Event::System(SystemEvent {
            uuid,
            parent_uuid,
            logical_parent_uuid: None,
            ts,
            is_sidechain,
            agent_id,
            abandoned: false,
            subtype: Some("context".into()),
            text: Some(text_of(&blocks)),
        }),
        Role::Assistant => {
            let served = placed.served.as_ref();
            Event::Assistant(AssistantMessage {
                uuid,
                parent_uuid,
                ts,
                is_sidechain,
                agent_id,
                abandoned: false,
                model: served.and_then(|s| s.model.clone()),
                request_id: served.map(|_| placed.request_id.clone()),
                blocks,
                usage: served.map(|s| s.usage).unwrap_or_default(),
                cost_usd: served.and_then(|s| s.cost_usd),
            })
        }
    }
}

/// Each subagent, linked to the call that spawned it.
///
/// By the spawn whose result names the subagent: Claude Code's `agentId: …`
/// and opencode's `sessionID` name its id. Codex names its path instead
/// (`{"task_name":"/root/<name>"}`, the `agent_name` the child states), or
/// answers `aborted`, and then the spawn's own `task_name` is the path's last
/// part. Otherwise by the spawn whose prompt is the subagent's first message,
/// which two spawns with one prompt can confuse; Codex's is encrypted. One
/// call spawns one subagent, from whichever thread made it: opencode's and
/// Codex's subagents spawn their own.
fn linked(
    ids: &[String],
    firsts: &[Option<String>],
    paths: &[Option<String>],
    calls: &[ToolCall],
) -> Vec<SubagentMeta> {
    let spawns: Vec<&ToolCall> = calls
        .iter()
        .filter(|call| call.action == CanonicalAction::TaskSpawn)
        .collect();
    let mut used: Vec<&str> = Vec::new();
    ids.iter()
        .zip(firsts)
        .zip(paths)
        .map(|((id, first), path)| {
            let unused = |call: &&&ToolCall| !used.contains(&call.id.as_str());
            let named = |call: &&&ToolCall| {
                call.result.raw.as_ref().is_some_and(|raw| match raw {
                    Value::String(text) => text.contains(id.as_str()),
                    other => other.to_string().contains(id.as_str()),
                })
            };
            let pathed = |call: &&&ToolCall| {
                let Some(path) = path else {
                    return false;
                };
                match spawned_path(call) {
                    Some(named) => named == *path,
                    None => call
                        .input
                        .get("task_name")
                        .and_then(Value::as_str)
                        .is_some_and(|name| path.rsplit('/').next() == Some(name)),
                }
            };
            let prompted = |call: &&&ToolCall| {
                let prompt = call
                    .input
                    .get("prompt")
                    .or_else(|| call.input.get("Prompt"))
                    .and_then(Value::as_str);
                matches!((prompt, first), (Some(p), Some(f)) if !p.trim().is_empty() && f.contains(p.trim()))
            };
            let spawn = spawns
                .iter()
                .filter(unused)
                .find(named)
                .or_else(|| spawns.iter().filter(unused).find(pathed))
                .or_else(|| spawns.iter().filter(unused).find(prompted));
            if let Some(spawn) = spawn {
                used.push(&spawn.id);
            }
            let string = |key: &str| {
                spawn
                    .and_then(|call| call.input.get(key))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            };
            SubagentMeta {
                agent_id: id.clone(),
                // Claude Code's `Agent` names the type `subagent_type`;
                // opencode's `subagent`, `agent`; Antigravity's `invoke_subagent`, `TypeName`.
                agent_type: string("subagent_type")
                    .or_else(|| string("agent"))
                    .or_else(|| string("TypeName")),
                description: string("description")
                    .or_else(|| string("Role"))
                    .or_else(|| string("Description"))
                    .or_else(|| string("task_name").map(|name| name.replace('_', " "))),
                tool_use_id: spawn.map(|call| call.id.clone()),
            }
        })
        .collect()
}

/// The path a Codex spawn's result names its child by, when it names one.
fn spawned_path(call: &ToolCall) -> Option<String> {
    let result = match call.result.raw.as_ref()? {
        Value::String(text) => serde_json::from_str::<Value>(text).ok()?,
        other => other.clone(),
    };
    result
        .get("task_name")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// How a harness names its tools and says one failed.
#[derive(Clone, Copy)]
enum Vocabulary {
    ClaudeCode,
    Codex,
    OpenCode,
    /// pi, which reaches the gateway through the Anthropic JS SDK and so is
    /// labelled `Anthropic`.
    Pi,
    Antigravity,
    /// A client with no vocabulary of its own: its tools are not classified,
    /// rather than read as some other harness's.
    Unknown,
}

impl Vocabulary {
    fn of(source: &str) -> Self {
        match source {
            "claude-code" => Vocabulary::ClaudeCode,
            "codex" => Vocabulary::Codex,
            "opencode" => Vocabulary::OpenCode,
            "pi" => Vocabulary::Pi,
            "antigravity" => Vocabulary::Antigravity,
            _ => Vocabulary::Unknown,
        }
    }

    fn map(self, name: &str, input: &Value) -> MappedAction {
        match self {
            Vocabulary::ClaudeCode => claude_code::map_action(name, input),
            Vocabulary::Codex => codex::map_action(name, input),
            Vocabulary::OpenCode => opencode::map_action(name, input),
            Vocabulary::Pi => pi::map_action(name, input),
            Vocabulary::Antigravity => antigravity::map_action(name, input),
            Vocabulary::Unknown => MappedAction {
                action: CanonicalAction::Other,
                target: Default::default(),
                name: None,
            },
        }
    }

    fn input(self, mapped: &MappedAction, input: &Value) -> Value {
        match self {
            Vocabulary::Codex => codex::input_of(mapped, input),
            _ => input.clone(),
        }
    }

    /// The others flag a failed result; Codex says so only in the output.
    fn failed(self, flagged: bool, output: &Value) -> bool {
        flagged
            || match self {
                Vocabulary::Codex => match output {
                    Value::String(text) => codex::failed(text),
                    other => codex::failed(&other.to_string()),
                },
                _ => false,
            }
    }
}

/// Every `tool_use`, once, joined to its `tool_result` and classified. A call
/// with no result reads as succeeded, as it does in enterprise's adapters.
fn tool_calls(vocabulary: Vocabulary, events: &[Event]) -> Vec<ToolCall> {
    let mut results: HashMap<&str, (bool, &Value)> = HashMap::new();
    for event in events {
        if let Event::User(message) = event {
            for block in &message.blocks {
                if let ContentBlock::ToolResult {
                    tool_use_id,
                    is_error,
                    content,
                } = block
                {
                    results.insert(tool_use_id, (*is_error, content));
                }
            }
        }
    }

    let mut unpacked = match vocabulary {
        Vocabulary::Codex => exec::unpack(events, &results),
        _ => Default::default(),
    };
    let mut calls = Vec::new();
    let mut made: HashSet<&str> = HashSet::new();
    for (e, event) in events.iter().enumerate() {
        let Event::Assistant(message) = event else {
            continue;
        };
        for (b, block) in message.blocks.iter().enumerate() {
            let ContentBlock::ToolUse { id, name, input } = block else {
                continue;
            };
            // A forked thread's history copies its parent's calls, which were
            // made once: where they were first, the parent's thread, since a
            // thread's events follow the one that forked it.
            if !made.insert(id) {
                continue;
            }
            // An `exec` call is the calls its program makes, and a `wait` on
            // it is the rest of its output.
            if unpacked.waits.contains(&(e, b)) {
                continue;
            }
            if let Some(made) = unpacked.calls.remove(&(e, b)) {
                calls.extend(made);
                continue;
            }
            let mapped = vocabulary.map(name, input);
            let result = results.get(id.as_str());
            let is_error =
                result.is_some_and(|(flagged, output)| vocabulary.failed(*flagged, output));
            calls.push(ToolCall {
                id: id.clone(),
                parent_id: None,
                input: vocabulary.input(&mapped, input),
                name: mapped.name.unwrap_or_else(|| name.clone()),
                action: mapped.action,
                target: mapped.target,
                result: ToolResult {
                    ok: !is_error,
                    is_error,
                    raw: result.map(|(_, content)| (*content).clone()),
                },
                is_sidechain: message.is_sidechain,
                ts: message.ts.clone(),
            });
        }
    }
    calls
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::model::{
        AssistantMessage, CanonicalAction, ContentBlock, Event, GitSource, GitStart, SystemEvent,
        UserMessage,
    };
    use crate::session::{RebuildError, Turn};
    use bytes::Bytes;
    use serde_json::{json, Value};

    const T0: u64 = 1_793_000_000_000;

    fn turn(at: u64, messages: Value, response: &str) -> Turn {
        Turn {
            id: format!("r{at}"),
            received_at_ms: T0 + at,
            duration_ms: 500,
            status: 200,
            inbound_protocol: "anthropic_messages".into(),
            wire: "anthropic_messages".into(),
            transport: "http".into(),
            turn_kind: Some("user".into()),
            model_upstream: "claude-opus-5".into(),
            usage: TokenUsage {
                input: 100,
                output: 20,
                cache_read: 1000,
                cache_create_5m: 0,
                cache_create_1h: 50,
            },
            cost_usd: Some(0.01),
            request_blob: Some(format!("req{at}")),
            response_blob: Some(format!("resp{at}")),
            request_body: Bytes::from(
                json!({"model": "claude-opus-5", "messages": messages}).to_string(),
            ),
            response_body: Bytes::from(response.to_string()),
            ..Default::default()
        }
    }

    /// A non-streamed reply: one Messages JSON body.
    fn reply(content: Value) -> String {
        json!({
            "id": "msg_1", "type": "message", "role": "assistant",
            "model": "claude-opus-5", "content": content,
            "stop_reason": "end_turn", "usage": {"input_tokens": 100, "output_tokens": 20}
        })
        .to_string()
    }

    /// A streamed reply carrying one text block.
    fn streamed(text: &str) -> String {
        let event = |name: &str, data: Value| format!("event: {name}\ndata: {data}\n\n");
        [
            event("message_start", json!({"type": "message_start", "message": {"id": "msg_2", "type": "message", "role": "assistant", "model": "claude-opus-5", "content": [], "usage": {"input_tokens": 1, "output_tokens": 1}}})),
            event("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
            event("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})),
            event("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
            event("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            event("message_stop", json!({"type": "message_stop"})),
        ]
        .concat()
    }

    fn ask() -> Value {
        json!({"role": "user", "content": "fix the bug"})
    }

    /// The first reply as the client re-sends it: its own copy, no thinking.
    fn reading_copy() -> Value {
        json!({"role": "assistant", "content": [
            {"type": "text", "text": "Reading."},
            {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "src/a.rs"}}
        ]})
    }

    fn tool_result() -> Value {
        json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu_1", "content": "fn a() {}"}
        ]})
    }

    /// Two requests: a question answered with a tool call, then the tool's
    /// result answered with a streamed reply.
    fn two_turns() -> Vec<Turn> {
        vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([
                    {"type": "thinking", "thinking": "look first", "signature": "sig"},
                    {"type": "text", "text": "Reading."},
                    {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "src/a.rs"}}
                ])),
            ),
            turn(
                2_000,
                json!([ask(), reading_copy(), tool_result()]),
                &streamed("Fixed."),
            ),
        ]
    }

    fn kinds(session: &Session) -> Vec<&'static str> {
        session
            .events
            .iter()
            .map(|e| match e {
                Event::User(_) => "user",
                Event::Assistant(_) => "assistant",
                Event::System(_) => "system",
            })
            .collect()
    }

    fn assistant(session: &Session, n: usize) -> &AssistantMessage {
        session
            .events
            .iter()
            .filter_map(|e| match e {
                Event::Assistant(a) => Some(a),
                _ => None,
            })
            .nth(n)
            .expect("an assistant message")
    }

    fn user(session: &Session, n: usize) -> &UserMessage {
        session
            .events
            .iter()
            .filter_map(|e| match e {
                Event::User(u) => Some(u),
                _ => None,
            })
            .nth(n)
            .expect("a user message")
    }

    #[test]
    fn a_reply_names_the_request_it_answers() {
        let asked = json!({"role": "user", "content": "fix the typo"});
        // A reply the client sends back as history that capture never saw served.
        let earlier =
            json!({"role": "assistant", "content": [{"type": "text", "text": "Earlier."}]});
        let answered =
            json!({"role": "assistant", "content": [{"type": "text", "text": "Looking."}]});
        let again = json!({"role": "user", "content": "and the other one"});
        let turns = vec![
            turn(
                0,
                json!([earlier, asked]),
                &reply(json!([{"type": "text", "text": "Looking."}])),
            ),
            turn(
                2_000,
                json!([earlier, asked, answered, again]),
                &streamed("Done."),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();

        let ids: Vec<_> = (0..3)
            .map(|n| assistant(&session, n).request_id.as_deref())
            .collect();
        assert_eq!(ids, [None, Some("r0"), Some("r2000")]);
    }

    #[test]
    fn an_image_the_developer_sent_stays_in_the_session_as_a_marker() {
        use base64::Engine;
        let png = b"\x89PNG\r\n\x1a\n a screenshot".as_slice();
        let jpeg = b"\xff\xd8\xff a photo".as_slice();
        let image = |media: &str, bytes: &[u8]| {
            let data = base64::engine::general_purpose::STANDARD.encode(bytes);
            json!({"type": "image", "source": {"type": "base64", "media_type": media, "data": data}})
        };
        let asked = json!({"role": "user", "content": [
            {"type": "text", "text": "what's this error?\n\n[Image #1]"}, image("image/png", png)
        ]});
        let answered =
            json!({"role": "assistant", "content": [{"type": "text", "text": "A typo."}]});
        // a message of nothing but an image
        let only = json!({"role": "user", "content": [image("image/jpeg", jpeg)]});
        let turns = vec![
            turn(
                0,
                json!([asked]),
                &reply(json!([{"type": "text", "text": "A typo."}])),
            ),
            turn(2_000, json!([asked, answered, only]), &streamed("Fixed.")),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();

        let marker = |media: &str, bytes: &[u8]| ContentBlock::Image {
            media_type: Some(media.into()),
            sha256: Some(crate::blob::digest_of(bytes).as_str().into()),
        };
        assert_eq!(user(&session, 0).blocks[1..], [marker("image/png", png)]);
        assert_eq!(user(&session, 1).blocks, [marker("image/jpeg", jpeg)]);
        assert_eq!(user(&session, 1).request_id.as_deref(), Some("r2000"));
        let stored = serde_json::to_string(&session).unwrap();
        assert!(
            !stored.contains("iVBOR") && !stored.contains("/9j/"),
            "{stored}"
        );
    }

    #[test]
    fn a_conversation_is_its_requests_plus_every_reply() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();

        assert_eq!(session.id, "claude-code:s1");
        assert_eq!(session.source, "claude-code");
        assert_eq!(session.provider, "anthropic");
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(user(&session, 0).text, "fix the bug");

        // The reply, not the client's copy of it: the thinking is there.
        let first = assistant(&session, 0);
        assert_eq!(
            first.blocks[0],
            ContentBlock::Thinking {
                text: "look first".into()
            }
        );
        assert_eq!(first.model.as_deref(), Some("claude-opus-5"));
        assert_eq!(first.usage.cache_create_1h, 50);
        assert_eq!(first.cost_usd, Some(0.01));
        // The reply's time is when it finished.
        assert_eq!(first.ts.as_deref(), Some("2026-10-26T07:33:20.500Z"));

        assert_eq!(
            user(&session, 1).blocks,
            [ContentBlock::ToolResult {
                tool_use_id: "tu_1".into(),
                is_error: false,
                content: json!("fn a() {}"),
            }]
        );
        assert_eq!(
            assistant(&session, 1).blocks,
            [ContentBlock::Text {
                text: "Fixed.".into()
            }]
        );

        assert_eq!(session.models, ["claude-opus-5"]);
        assert_eq!(session.tokens.input, 200);
        assert_eq!(session.tokens.cache_read, 2000);
        assert_eq!(
            session.started_at.as_deref(),
            Some("2026-10-26T07:33:20.000Z")
        );
        assert_eq!(
            session.ended_at.as_deref(),
            Some("2026-10-26T07:33:22.500Z")
        );
    }

    #[test]
    fn a_tool_call_is_joined_to_its_result_and_classified() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();
        assert_eq!(session.tool_calls.len(), 1);
        let call = &session.tool_calls[0];
        assert_eq!(call.id, "tu_1");
        assert_eq!(call.name, "Read");
        assert_eq!(call.action, CanonicalAction::FileRead);
        assert_eq!(call.target.paths, Some(vec!["src/a.rs".to_string()]));
        assert!(call.result.ok);
        assert_eq!(call.result.raw, Some(json!("fn a() {}")));
    }

    /// The first copy of a message is what the model read. Claude Code later
    /// clears old tool results in what it re-sends.
    #[test]
    fn a_message_is_taken_from_the_first_request_that_carried_it() {
        let mut turns = two_turns();
        let cleared = json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu_1", "content": "[Old tool result content cleared]"}
        ]});
        let reply_copy =
            json!({"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]});
        turns.push(turn(
            4_000,
            json!([ask(), reading_copy(), cleared, reply_copy, {"role": "user", "content": "thanks"}]),
            &reply(json!([{"type": "text", "text": "Welcome."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant"
            ]
        );
        let ContentBlock::ToolResult { content, .. } = &user(&session, 1).blocks[0] else {
            panic!("a tool result");
        };
        assert_eq!(content, &json!("fn a() {}"));
    }

    /// A turn's labels are on the request that opened it, and that is the
    /// request that placed its message. Every later request re-sends the
    /// message, and none of them is the turn's.
    #[test]
    fn a_user_message_names_the_request_that_first_carried_it() {
        let mut turns = two_turns();
        let reply_copy =
            json!({"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]});
        turns.push(turn(
            4_000,
            json!([ask(), reading_copy(), tool_result(), reply_copy, {"role": "user", "content": "thanks"}]),
            &reply(json!([{"type": "text", "text": "Welcome."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let named: Vec<Option<&str>> = (0..3)
            .map(|n| user(&session, n).request_id.as_deref())
            .collect();
        assert_eq!(named, [Some("r0"), Some("r2000"), Some("r4000")]);
    }

    #[test]
    fn side_calls_are_not_the_conversation() {
        let mut turns = two_turns();
        let mut title = turn(
            1_000,
            json!([{"role": "user", "content": "Generate a title"}]),
            &reply(json!([{"type": "text", "text": "Bug fix"}])),
        );
        title.turn_kind = Some("harness".into());
        turns.insert(1, title);

        assert!(!turns[1].is_read());
        // Nor is counting a request's tokens, which Claude Code does with the
        // session's id on it.
        let mut count = turns[0].clone();
        count.path = "/v1/messages/count_tokens".into();
        assert!(!count.is_read());
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(
            session.tokens.input, 200,
            "side calls are not the session's tokens"
        );
    }

    /// A background task's event is the harness's, and still the main
    /// thread's conversation: the agent answers it, and that reply is the
    /// request's own. Rows captured before the gateway read these as a
    /// developer's turn are tagged `user`; later ones `background_event`.
    #[test]
    fn a_background_task_event_is_the_conversation() {
        let event = "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n</system-reminder>";
        for tag in [None, Some("background_event")] {
            let mut turns = two_turns();
            let reply_copy =
                json!({"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]});
            let mut notified = turn(
                4_000,
                json!([ask(), reading_copy(), tool_result(), reply_copy,
                       {"role": "user", "content": [{"type": "text", "text": event}]}]),
                &reply(json!([{"type": "text", "text": "The tests passed."}])),
            );
            if let Some(kind) = tag {
                notified.turn_kind = Some("harness".into());
                notified.harness_prompt_kind = Some(kind.into());
            }
            assert!(notified.is_read(), "tagged {tag:?}");
            turns.push(notified);

            let session = rebuild("claude-code", "s1", &turns).unwrap();
            assert_eq!(
                kinds(&session),
                [
                    "user",
                    "assistant",
                    "user",
                    "assistant",
                    "user",
                    "assistant"
                ],
                "tagged {tag:?}"
            );
            assert_eq!(user(&session, 2).request_id.as_deref(), Some("r4000"));
            assert_eq!(session.tokens.input, 300, "tagged {tag:?}");
        }
    }

    /// A subagent is its own thread in the same session: placed apart from
    /// the main thread, marked as a sidechain, and linked to the `Agent` call
    /// that spawned it. Its result here does not name it, so the link is the
    /// fallback: the call whose prompt is the subagent's first message.
    #[test]
    fn a_subagent_is_a_sidechain_linked_to_the_call_that_spawned_it() {
        let spawn = json!({"type": "tool_use", "id": "tu_a", "name": "Agent", "input": {
            "description": "find the bug", "prompt": "Find where the writer drops records.", "subagent_type": "Explore"
        }});
        let sub = |at: u64, messages: Value, text: &str| {
            let mut t = turn(
                at,
                messages,
                &reply(json!([{"type": "text", "text": text}])),
            );
            t.agent_id = Some("ag_1".into());
            t.turn_kind = Some("subagent".into());
            t.usage.input = 7;
            t
        };
        let turns = vec![
            turn(0, json!([ask()]), &reply(json!([spawn]))),
            sub(
                500,
                json!([{"role": "user", "content": "Find where the writer drops records."}]),
                "In drain_once.",
            ),
            turn(
                2_000,
                json!([ask(), {"role": "assistant", "content": [spawn]},
                       {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_a", "content": "In drain_once."}]}]),
                &reply(json!([{"type": "text", "text": "Fixed."}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();

        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant"
            ]
        );
        let sidechain: Vec<(bool, Option<&str>)> = session.events[4..]
            .iter()
            .map(|e| match e {
                Event::User(u) => (u.is_sidechain, u.agent_id.as_deref()),
                Event::Assistant(a) => (a.is_sidechain, a.agent_id.as_deref()),
                Event::System(_) => panic!("no system event"),
            })
            .collect();
        assert_eq!(sidechain, [(true, Some("ag_1")), (true, Some("ag_1"))]);
        assert_eq!(
            user(&session, 2).request_id.as_deref(),
            Some("r500"),
            "a subagent's task names its first request, which its label is on"
        );
        assert_eq!(
            session.tokens.input, 207,
            "a subagent's tokens are the session's"
        );

        let subagents = session.subagents.as_ref().expect("one subagent");
        assert_eq!(subagents.len(), 1);
        assert_eq!(subagents[0].agent_id, "ag_1");
        assert_eq!(subagents[0].tool_use_id.as_deref(), Some("tu_a"));
        assert_eq!(subagents[0].description.as_deref(), Some("find the bug"));
        assert_eq!(subagents[0].agent_type.as_deref(), Some("Explore"));
    }

    /// Claude Code's `Agent` result names the subagent it ran (`agentId: …`,
    /// the id its requests carry), in every local capture of a spawn that ran
    /// (2.1.263 to 2.1.289). That is the link, not the prompt: two spawns
    /// with the same prompt, whose subagents first speak in the other order,
    /// are each linked to their own call.
    #[test]
    fn a_claude_code_subagent_is_linked_by_the_agent_id_its_result_names() {
        let spawn = |id: &str, description: &str| {
            json!({"type": "tool_use", "id": id, "name": "Agent", "input": {
                "description": description, "prompt": "Review the diff for races.", "subagent_type": "general-purpose"
            }})
        };
        let ran = |id: &str, agent: &str| {
            json!({"type": "tool_result", "tool_use_id": id, "content": [{"type": "text", "text": format!(
                "No races found.\nagentId: {agent} (use SendMessage with to: '{agent}', summary: '<5-10 word recap>' to continue this agent)\n<usage>subagent_tokens: 1200\ntool_uses: 3\nduration_ms: 9000</usage>"
            )}]})
        };
        let sub = |at: u64, agent: &str| {
            let mut t = turn(
                at,
                json!([{"role": "user", "content": "Review the diff for races."}]),
                &reply(json!([{"type": "text", "text": "No races found."}])),
            );
            t.agent_id = Some(agent.into());
            t.turn_kind = Some("subagent".into());
            t
        };
        let spawns = json!([
            spawn("tu_a", "review writer"),
            spawn("tu_b", "review spool")
        ]);
        let turns = vec![
            turn(0, json!([ask()]), &reply(spawns.clone())),
            // The second spawn's subagent speaks first.
            sub(500, "a2222222222222222"),
            sub(600, "a1111111111111111"),
            turn(
                2_000,
                json!([ask(), {"role": "assistant", "content": spawns},
                       {"role": "user", "content": [ran("tu_a", "a1111111111111111"), ran("tu_b", "a2222222222222222")]}]),
                &reply(json!([{"type": "text", "text": "Both clean."}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let linked: Vec<(&str, Option<&str>, Option<&str>)> = session
            .subagents
            .as_ref()
            .expect("two subagents")
            .iter()
            .map(|s| {
                (
                    s.agent_id.as_str(),
                    s.tool_use_id.as_deref(),
                    s.description.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            linked,
            [
                ("a2222222222222222", Some("tu_b"), Some("review spool")),
                ("a1111111111111111", Some("tu_a"), Some("review writer")),
            ]
        );
    }

    /// opencode's `subagent` tool (`task` before it was renamed) spawns a
    /// child that is a lineage of the parent's session, and names the child's
    /// session in its result. Its type is in `agent`.
    #[test]
    fn an_opencode_child_is_linked_to_the_subagent_call_that_spawned_it() {
        let spawn = json!({"type": "tool_use", "id": "tu_s", "name": "subagent", "input": {
            "agent": "explore", "description": "Map the inbox", "prompt": "List what the inbox module exports."
        }});
        let mut child = turn(
            500,
            json!([{"role": "user", "content": "List what the inbox module exports."}]),
            &reply(json!([{"type": "text", "text": "Three functions."}])),
        );
        child.agent_id = Some("ses_child".into());
        let turns = vec![
            turn(0, json!([ask()]), &reply(json!([spawn]))),
            child,
            turn(
                2_000,
                json!([ask(), {"role": "assistant", "content": [spawn]},
                       {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_s",
                        "content": "Three functions. (sessionID: ses_child)"}]}]),
                &reply(json!([{"type": "text", "text": "Done."}])),
            ),
        ];
        let session = rebuild("opencode", "ses_parent", &turns).unwrap();
        assert_eq!(session.tool_calls[0].action, CanonicalAction::TaskSpawn);
        let subagents = session.subagents.as_ref().expect("one subagent");
        assert_eq!(subagents[0].agent_id, "ses_child");
        assert_eq!(subagents[0].tool_use_id.as_deref(), Some("tu_s"));
        assert_eq!(subagents[0].agent_type.as_deref(), Some("explore"));
        assert_eq!(subagents[0].description.as_deref(), Some("Map the inbox"));
    }

    /// A subagent can spawn its own: opencode's children can call `subagent`,
    /// and Codex's threads `spawn_agent`. The spawn is then in the parent
    /// subagent's thread, and links the same way.
    #[test]
    fn a_subagent_spawned_by_a_subagent_is_linked_to_its_call() {
        let spawn = |id: &str, description: &str, prompt: &str| {
            json!({"type": "tool_use", "id": id, "name": "subagent", "input": {
                "agent": "explore", "description": description, "prompt": prompt
            }})
        };
        let result = |id: &str, text: &str| json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": id, "content": text}]});
        let on = |agent: &str, at: u64, messages: Value, content: Value| {
            let mut t = turn(at, messages, &reply(content));
            t.agent_id = Some(agent.into());
            t
        };
        let a_spawn = spawn("tu_a", "inbox", "Map the inbox.");
        let b_spawn = spawn("tu_b", "exports", "List the exports.");
        let turns = vec![
            turn(0, json!([ask()]), &reply(json!([a_spawn]))),
            on(
                "ses_a",
                500,
                json!([{"role": "user", "content": "Map the inbox."}]),
                json!([b_spawn]),
            ),
            on(
                "ses_b",
                700,
                json!([{"role": "user", "content": "List the exports."}]),
                json!([{"type": "text", "text": "Three."}]),
            ),
            on(
                "ses_a",
                900,
                json!([{"role": "user", "content": "Map the inbox."}, {"role": "assistant", "content": [b_spawn]},
                       result("tu_b", "Three. (sessionID: ses_b)")]),
                json!([{"type": "text", "text": "Mapped."}]),
            ),
            turn(
                2_000,
                json!([ask(), {"role": "assistant", "content": [a_spawn]}, result("tu_a", "Mapped. (sessionID: ses_a)")]),
                &reply(json!([{"type": "text", "text": "Done."}])),
            ),
        ];
        let session = rebuild("opencode", "ses_root", &turns).unwrap();
        let linked: Vec<(&str, Option<&str>, Option<&str>)> = session
            .subagents
            .as_ref()
            .expect("two subagents")
            .iter()
            .map(|s| {
                (
                    s.agent_id.as_str(),
                    s.tool_use_id.as_deref(),
                    s.description.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            linked,
            [
                ("ses_a", Some("tu_a"), Some("inbox")),
                ("ses_b", Some("tu_b"), Some("exports"))
            ]
        );
    }

    /// Codex (0.163 to 0.166, every spawn in prod through 2026-11-02) answers
    /// `spawn_agent` with the child's path, `{"task_name":"/root/<name>"}`, or
    /// with `aborted`, and never with its thread. The child states the same
    /// path as `agent_name` in its turn header, which capture once cut at 1024
    /// characters (52 of 57 children's first requests); the path comes before
    /// the cut. The spawn's message is encrypted, so no prompt matches either.
    #[test]
    fn a_codex_subagent_is_linked_by_the_path_its_spawn_named() {
        let spawn = |id: &str, name: &str| {
            json!({"type": "function_call", "call_id": id, "name": "spawn_agent",
            "arguments": json!({"message": "gAAAAABq47JzP_Un", "task_name": name}).to_string()})
        };
        let output = |id: &str, text: &str| json!({"type": "function_call_output", "call_id": id, "output": text});
        let child = |at: u64, thread: &str, path: &str| {
            let mut turn = codex(
                at,
                json!([{"type": "agent_message", "author": "/root", "recipient": path,
                        "content": [{"type": "input_text", "text": "Message Type: NEW_TASK\nPayload:\n"},
                                    {"type": "encrypted_content", "encrypted_content": "gAAAAAB"}]}]),
                &[done()],
                &format!("resp_{thread}"),
            );
            turn.agent_id = Some(thread.into());
            turn.request_headers = json!({"x-codex-turn-metadata": format!(
                "{{\"installation_id\":\"i\",\"session_id\":\"s1\",\"thread_id\":\"{thread}\",\"agent_name\":\"{path}\",\"turn_id\":\"t… [truncated, 1115 chars]"
            )});
            turn
        };
        let (standards, spec) = (spawn("c1", "standards_pass"), spawn("c2", "spec_pass"));
        let turns = vec![
            codex(
                0,
                json!([codex_ask()]),
                &[standards.clone(), spec.clone()],
                "resp_1",
            ),
            // The second spawn's child speaks first.
            child(400, "th_spec", "/root/spec_pass"),
            child(500, "th_standards", "/root/standards_pass"),
            codex(
                2_000,
                json!([
                    codex_ask(),
                    standards,
                    spec,
                    output("c1", "{\"task_name\":\"/root/standards_pass\"}"),
                    output("c2", "aborted")
                ]),
                &[done()],
                "resp_2",
            ),
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        let subagents = session.subagents.as_ref().expect("two subagents");
        let link: Vec<(&str, Option<&str>)> = subagents
            .iter()
            .map(|s| (s.agent_id.as_str(), s.tool_use_id.as_deref()))
            .collect();
        assert_eq!(
            link,
            [("th_spec", Some("c2")), ("th_standards", Some("c1"))],
            "named by the result where it names one, by the spawn's own task name where it was aborted"
        );
        assert_eq!(subagents[0].description.as_deref(), Some("spec pass"));
    }

    /// Codex's auto-review runs in a thread of its own that no call spawned.
    /// It is the harness's (`turn.rs`), so it is not one of the session's
    /// subagents, though prod rows stored before that tag it a developer ask.
    #[test]
    fn codexs_auto_review_is_not_a_subagent() {
        let mut review = codex(
            500,
            json!([{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Review the action below."}]}]),
            &[done()],
            "resp_g",
        );
        review.agent_id = Some("th_g".into());
        review.turn_kind = Some("user".into());
        review.request_headers = json!({"x-codex-turn-metadata":
            "{\"thread_id\":\"th_g\",\"agent_name\":\"/root\",\"subagent_kind\":\"guardian\",\"thread_source\":\"guardian_review\"}"});
        let turns = vec![codex(0, json!([codex_ask()]), &[done()], "resp_1"), review];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(session.subagents, None);
        assert_eq!(kinds(&session), ["user", "assistant"]);
    }

    /// A suggestion that runs a tool continues in a second call, and rows
    /// captured before the turn reader knew better tag that call as the main
    /// thread's continuation. Read from its body, it is the suggestion's.
    #[test]
    fn a_side_threads_tool_loop_is_not_the_main_thread() {
        let mut turns = two_turns();
        let history = json!([ask(), reading_copy(), tool_result(), {"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]}]);
        let suggest = json!({"role": "user", "content": [{"type": "text", "text": "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]"}]});
        let mut suggestion = turn(
            3_000,
            json!([history[0], history[1], history[2], history[3], suggest]),
            &reply(
                json!([{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]),
            ),
        );
        suggestion.turn_kind = Some("harness".into());
        let looped = turn(
            3_500,
            json!([history[0], history[1], history[2], history[3], suggest,
                   {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]},
                   {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_s", "content": "No tools needed"}]}]),
            &reply(json!([{"type": "text", "text": "run the tests"}])),
        );
        turns.push(suggestion);
        turns.push(looped);
        assert_eq!(
            turns[3].turn_kind.as_deref(),
            Some("user"),
            "tagged as the main thread"
        );

        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(session.tool_calls.len(), 1);
    }

    /// A request the model never answered moved nothing forward: whatever it
    /// sent, the request that is answered sends again. Claude Code's quota
    /// probe refused with a 429 is the case seen: untagged, and not the
    /// developer's first message.
    #[test]
    fn a_request_that_got_no_reply_places_nothing() {
        let mut probe = turn(
            0,
            json!([{"role": "user", "content": "quota"}]),
            r#"{"type":"error"}"#,
        );
        probe.status = 429;
        probe.turn_kind = None;
        let mut turns = two_turns();
        for turn in &mut turns {
            turn.received_at_ms += 10_000;
        }
        turns.insert(0, probe);
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(user(&session, 0).text, "fix the bug");
    }

    /// Claude Code has inserted messages into the history it re-sends -- a
    /// note naming the skills and the date, placed before the first reply --
    /// so a history is not only ever appended to. Seen on a September
    /// session, read as the history breaking and its first exchange twice.
    /// What a request adds is what follows the last message already placed,
    /// so a note inserted before it is not placed at all.
    #[test]
    fn a_message_the_client_inserts_into_its_history_does_not_break_it() {
        let mut turns = two_turns();
        let note = json!({"role": "user", "content": [{"type": "text", "text": "Skills available: tdd. Today's date is 2026-09-21."}]});
        turns[1].request_body = Bytes::from(
            json!({"model": "claude-opus-5", "messages": [ask(), note, reading_copy(), tool_result()]}).to_string(),
        );
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(
            assistant(&session, 0).model.as_deref(),
            Some("claude-opus-5"),
            "the reply, not the client's copy"
        );
    }

    /// Claude Code adds `system`-role notes to the conversation it sends, and
    /// a note in one request need not be in the next. A note is not a turn:
    /// counted as one, it shifts every position after it and reads as the
    /// history breaking.
    #[test]
    fn a_system_note_is_not_a_turn() {
        let mut turns = two_turns();
        turns[0].request_body = Bytes::from(
            json!({"model": "claude-opus-5", "messages": [ask(), {"role": "system", "content": "a note"}]})
                .to_string(),
        );
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    /// A side call is not the conversation, so a reply this build cannot
    /// decode yet on one is no reason to refuse the session.
    #[test]
    fn a_side_call_on_a_reply_not_yet_decoded_does_not_block_the_session() {
        let mut turns = two_turns();
        let suggest = json!({"role": "user", "content": [{"type": "text", "text": "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]"}]});
        let mut looped = turn(
            3_500,
            json!([ask(), reading_copy(), tool_result(),
                   {"role": "assistant", "content": [{"type": "text", "text": "Fixed."}]}, suggest,
                   {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_s", "name": "Bash", "input": {"command": "echo"}}]},
                   {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_s", "content": "ok"}]}]),
            "\u{0}\u{0}",
        );
        looped.transport = "bedrock".into();
        turns.push(looped);
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    /// A Codex turn: its `input` so far, and the reply's finished items.
    fn codex(at: u64, input: Value, output: &[Value], id: &str) -> Turn {
        let mut events = vec![json!({"type": "response.created", "response": {"id": id}})];
        for (n, item) in output.iter().enumerate() {
            events.push(
                json!({"type": "response.output_item.done", "output_index": n, "item": item}),
            );
        }
        events.push(json!({"type": "response.completed", "response": {"id": id, "status": "completed", "model": "gpt-6.1-sol", "output": []}}));
        Turn {
            received_at_ms: T0 + at,
            duration_ms: 500,
            status: 200,
            inbound_protocol: "openai_responses".into(),
            wire: "openai_responses".into(),
            transport: "http".into(),
            provider_id: "openai".into(),
            model_upstream: "gpt-6.1-sol".into(),
            request_blob: Some(format!("req{at}")),
            response_blob: Some(format!("resp{at}")),
            request_body: Bytes::from(
                json!({"model": "gpt-6.1-sol", "store": false, "input": input}).to_string(),
            ),
            response_body: Bytes::from(
                events
                    .iter()
                    .map(|e| format!("data: {e}\n\n"))
                    .collect::<String>(),
            ),
            ..Default::default()
        }
    }

    fn developer() -> Value {
        json!({"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "You are Codex."}]})
    }

    fn codex_ask() -> Value {
        json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "list the files"}]})
    }

    fn ls_call() -> Value {
        json!({"type": "function_call", "call_id": "c1", "name": "exec_command", "arguments": "{\"cmd\":\"ls\"}"})
    }

    fn ls_output() -> Value {
        json!({"type": "function_call_output", "call_id": "c1", "output": "a.rs"})
    }

    fn done() -> Value {
        json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "One file."}]})
    }

    #[test]
    fn a_codex_session_is_rebuilt_from_its_responses_requests() {
        let turns = vec![
            codex(0, json!([developer(), codex_ask()]), &[ls_call()], "resp_1"),
            codex(
                2_000,
                json!([developer(), codex_ask(), ls_call(), ls_output()]),
                &[done()],
                "resp_2",
            ),
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(session.provider, "openai");
        assert_eq!(
            kinds(&session),
            ["system", "user", "assistant", "user", "assistant"]
        );
        assert_eq!(assistant(&session, 0).model.as_deref(), Some("gpt-6.1-sol"));
        assert_eq!(session.tool_calls.len(), 1);
        assert_eq!(session.tool_calls[0].result.raw, Some(json!("a.rs")));
    }

    /// Each harness names its tools its own way, and Codex reports a failure
    /// only in the output.
    #[test]
    fn a_codex_sessions_tools_are_read_in_codexs_vocabulary() {
        let failed = json!({"type": "function_call_output", "call_id": "c1", "output": "Process exited with code 1\nls: no such file"});
        let turns = vec![
            codex(0, json!([codex_ask()]), &[ls_call()], "resp_1"),
            codex(
                2_000,
                json!([codex_ask(), ls_call(), failed]),
                &[done()],
                "resp_2",
            ),
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        let call = &session.tool_calls[0];
        assert_eq!(call.action, CanonicalAction::Shell);
        assert_eq!(call.target.command.as_deref(), Some("ls"));
        assert!(call.result.is_error);
    }

    /// A Codex `exec` call: a program for its code-mode runtime.
    fn exec(id: &str, program: &str) -> Value {
        json!({"type": "custom_tool_call", "call_id": id, "name": "exec", "input": program, "status": "completed"})
    }

    /// What the runtime answers a program with: a line saying how it ended,
    /// then a block for each `text()` it printed.
    fn printed(id: &str, how: &str, blocks: &[Value]) -> Value {
        json!({"type": "custom_tool_call_output", "call_id": id, "output": exec_blocks(how, blocks)})
    }

    fn exec_blocks(how: &str, blocks: &[Value]) -> Value {
        let mut out = vec![
            json!({"type": "input_text", "text": format!("{how}\nWall time 0.1 seconds\nOutput:\n")}),
        ];
        out.extend(blocks.iter().map(block));
        Value::Array(out)
    }

    /// One printed block: text as it is, anything else as JSON.
    fn block(printed: &Value) -> Value {
        let text = match printed {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        json!({"type": "input_text", "text": text})
    }

    /// A command's result as the runtime prints it.
    fn ran(exit_code: i64, output: &str) -> Value {
        json!({"chunk_id": "a1b2c3", "wall_time_seconds": 0.01, "exit_code": exit_code, "original_token_count": 3, "output": output})
    }

    /// A command still running when the call returned: its process's id, and
    /// no exit code.
    fn running(session_id: u64, output: &str) -> Value {
        json!({"chunk_id": "d4e5f6", "wall_time_seconds": 1.0, "session_id": session_id, "original_token_count": 3, "output": output})
    }

    /// One ask, and a turn for each call made for it, each answered.
    fn codex_calls(rounds: &[(Value, Value)]) -> Session {
        let mut input = vec![codex_ask()];
        let mut turns = Vec::new();
        for (n, (call, output)) in rounds.iter().enumerate() {
            let id = format!("resp_{n}");
            turns.push(codex(
                n as u64 * 1_000,
                json!(input),
                std::slice::from_ref(call),
                &id,
            ));
            input.push(call.clone());
            input.push(output.clone());
        }
        turns.push(codex(
            rounds.len() as u64 * 1_000,
            json!(input),
            &[done()],
            "resp_end",
        ));
        rebuild("codex", "s1", &turns).unwrap()
    }

    fn call_ids(session: &Session) -> Vec<&str> {
        session.tool_calls.iter().map(|c| c.id.as_str()).collect()
    }

    fn failures(session: &Session) -> Vec<bool> {
        session
            .tool_calls
            .iter()
            .map(|c| c.result.is_error)
            .collect()
    }

    /// Codex 0.163+ makes its calls in a program. Each `tools.*` call in it is
    /// a call of the session's, with the block it printed as its output; the
    /// envelope stays in the conversation, and is not a call of its own.
    #[test]
    fn a_codex_exec_call_is_the_calls_its_program_makes() {
        let program = "text(await tools.exec_command({cmd:\"git status --short\",workdir:\"/repo\",yield_time_ms:1000}));\ntext(await tools.exec_command({cmd:\"cargo test -q\",\"workdir\":\"/repo\"}));\n";
        let session = codex_calls(&[(
            exec("e1", program),
            printed(
                "e1",
                "Script completed",
                &[
                    ran(0, " M src/a.rs\n"),
                    ran(101, "error[E0425]: cannot find value `x`\n"),
                ],
            ),
        )]);
        assert_eq!(call_ids(&session), ["e1:0", "e1:1"]);
        let (status, test) = (&session.tool_calls[0], &session.tool_calls[1]);
        assert_eq!(status.parent_id.as_deref(), Some("e1"));
        assert_eq!(status.name, "exec_command");
        assert_eq!(status.action, CanonicalAction::Shell);
        assert_eq!(status.target.command.as_deref(), Some("git status --short"));
        assert_eq!(
            status.input,
            json!({"cmd": "git status --short", "workdir": "/repo", "yield_time_ms": 1000})
        );
        assert_eq!(
            status.result.raw,
            Some(json!([block(&ran(0, " M src/a.rs\n"))])),
            "its own block, without the runtime's preamble"
        );
        assert_eq!(test.target.command.as_deref(), Some("cargo test -q"));
        // The exit code is at the top of the result, where 0.163 puts it.
        assert_eq!(failures(&session), [false, true]);
        assert!(assistant(&session, 0).blocks.iter().any(
            |b| matches!(b, ContentBlock::ToolUse { id, name, .. } if id == "e1" && name == "exec")
        ));
    }

    /// Codex's parallel calls: a settled promise's result is under `value`,
    /// and a rejected one failed.
    #[test]
    fn parallel_calls_are_each_their_own_block_in_order() {
        let program = "const results = await Promise.allSettled([\n  tools.exec_command({cmd:\"cat README.md\",max_output_tokens:3000}),\n  tools.exec_command({cmd:\"grep -n todo src/a.rs\",workdir:\"/repo\"}),\n  tools.exec_command({cmd:\"git push\",workdir:\"/repo\"})\n]);results.forEach((r,i)=>text({i,...r}));\n";
        let session = codex_calls(&[(
            exec("e1", program),
            printed(
                "e1",
                "Script completed",
                &[
                    json!({"i": 0, "status": "fulfilled", "value": ran(0, "# repo\n")}),
                    json!({"i": 1, "status": "fulfilled", "value": ran(1, "")}),
                    json!({"i": 2, "status": "rejected", "reason": "exec_command failed: sandbox denied"}),
                ],
            ),
        )]);
        assert_eq!(call_ids(&session), ["e1:0", "e1:1", "e1:2"]);
        assert_eq!(failures(&session), [false, true, true]);
        assert!(session.tool_calls[0]
            .result
            .raw
            .as_ref()
            .unwrap()
            .to_string()
            .contains("# repo"));
    }

    /// A program still running when its call returns is finished by a `wait`
    /// on its cell: what the wait printed is the rest of the program's output,
    /// and the wait is not a call of its own.
    #[test]
    fn a_wait_finishes_the_program_it_waited_on() {
        let program = "text(await tools.exec_command({cmd:\"cargo build\",workdir:\"/repo\"}));\ntext(await tools.exec_command({cmd:\"cargo test\",workdir:\"/repo\"}));\n";
        let wait = json!({"type": "function_call", "call_id": "w1", "name": "wait", "arguments": "{\"cell_id\":\"g4:7\",\"yield_time_ms\":30000}"});
        let waited = json!({"type": "function_call_output", "call_id": "w1", "output": exec_blocks("Script completed", &[ran(0, "test result: ok\n")])});
        let session = codex_calls(&[
            (
                exec("e1", program),
                printed(
                    "e1",
                    "Script running with cell ID g4:7",
                    &[ran(0, "Finished\n")],
                ),
            ),
            (wait, waited),
        ]);
        assert_eq!(call_ids(&session), ["e1:0", "e1:1"]);
        assert_eq!(
            session.tool_calls[1].result.raw,
            Some(json!([block(&ran(0, "test result: ok\n"))]))
        );
        assert!(
            assistant(&session, 1)
                .blocks
                .iter()
                .any(|b| matches!(b, ContentBlock::ToolUse { id, .. } if id == "w1")),
            "the wait stays in the conversation"
        );

        // A program that printed nothing yet is answered with the line alone,
        // as text rather than blocks.
        let wait = json!({"type": "function_call", "call_id": "w2", "name": "wait", "arguments": "{\"cell_id\":\"12\"}"});
        let waited = json!({"type": "function_call_output", "call_id": "w2", "output": exec_blocks("Script completed", &[ran(0, "ok\n")])});
        let session = codex_calls(&[
            (
                exec(
                    "e2",
                    "text(await tools.exec_command({cmd:\"cargo test\"}));\n",
                ),
                json!({"type": "custom_tool_call_output", "call_id": "e2", "output": "Script running with cell ID 12\nWall time 31.0 seconds\nOutput:\n"}),
            ),
            (wait, waited),
        ]);
        assert_eq!(call_ids(&session), ["e2:0"]);
        assert_eq!(
            session.tool_calls[0].result.raw,
            Some(json!([block(&ran(0, "ok\n"))]))
        );
    }

    /// A command still running when its call returned says which process it
    /// left; a later `write_stdin` on that process polls it. Each keeps what
    /// it printed, when it printed it: what the command printed later, and its
    /// exit code, are the poll's.
    #[test]
    fn a_poll_keeps_what_it_printed_and_the_command_its_own() {
        let session = codex_calls(&[
            (
                exec("e1", "text(await tools.exec_command({cmd:\"npm test\",workdir:\"/repo\",yield_time_ms:1000}));\n"),
                printed("e1", "Script completed", &[running(4242, "> test\n")]),
            ),
            (
                exec("e3", "text(await tools.write_stdin({session_id:4242,chars:\"\",yield_time_ms:5000}));\n"),
                printed("e3", "Script completed", &[ran(1, "1 failing\n")]),
            ),
        ]);
        assert_eq!(call_ids(&session), ["e1:0", "e3:0"]);
        assert_eq!(
            session.tool_calls[0].result.raw,
            Some(json!([block(&running(4242, "> test\n"))]))
        );
        assert_eq!(
            session.tool_calls[1].result.raw,
            Some(json!([block(&ran(1, "1 failing\n"))]))
        );
        assert_eq!(session.tool_calls[1].name, "write_stdin");
        // Running, the command has no exit code yet: not read as failed.
        assert_eq!(failures(&session), [false, true]);
    }

    #[test]
    fn a_patch_in_an_envelope_is_a_write_to_the_files_it_names() {
        let program = "text(await tools.apply_patch(\"*** Begin Patch\\n*** Update File: src/a.rs\\n@@\\n-old\\n+new\\n*** End Patch\"));\n";
        let session = codex_calls(&[(
            exec("e1", program),
            printed("e1", "Script completed", &[json!({})]),
        )]);
        let patch = &session.tool_calls[0];
        assert_eq!(patch.action, CanonicalAction::FileWrite);
        assert_eq!(patch.target.paths, Some(vec!["src/a.rs".to_string()]));
        assert_eq!(
            patch.input,
            json!("*** Begin Patch\n*** Update File: src/a.rs\n@@\n-old\n+new\n*** End Patch")
        );
        assert!(!patch.result.is_error);
    }

    /// Output goes to a call only where the blocks say which is whose: one
    /// block each, or one call taking everything. A program whose output was
    /// cut into one block gives none of its calls any.
    #[test]
    fn output_that_does_not_split_one_block_per_call_is_given_to_no_call() {
        let two = "const results=await Promise.allSettled([tools.exec_command({cmd:\"cat a.md\"}),tools.exec_command({cmd:\"cat b.md\"})]);results.forEach((r,i)=>text({i,...r}));\n";
        let cut = "Warning: truncated output (original token count: 11476)\nTotal output lines: 2\n\n{\"i\":0,\"status\":\"fulfilled\",\"value\":{\"exit_code\":0,\"output\":\"# a\\n…";
        let one = "const r = await tools.exec_command({cmd:\"ls\"});\ntext(r.output);\ntext(String(r.exit_code));\n";
        let session = codex_calls(&[
            (
                exec("e1", two),
                printed("e1", "Script completed", &[json!(cut)]),
            ),
            (
                exec("e2", one),
                printed("e2", "Script completed", &[json!("a.rs\n"), json!("0")]),
            ),
        ]);
        assert_eq!(call_ids(&session), ["e1:0", "e1:1", "e2:0"]);
        assert_eq!(session.tool_calls[0].result.raw, None);
        assert_eq!(session.tool_calls[1].result.raw, None);
        assert_eq!(
            session.tool_calls[2].result.raw,
            Some(json!([block(&json!("a.rs\n")), block(&json!("0"))]))
        );
    }

    /// A program that failed says why in a `Script error:` block. With one
    /// call, that is the call's failure; with more, which of them ran is not
    /// said, so the envelope stays one call.
    #[test]
    fn a_failed_program_fails_its_one_call_or_stays_whole() {
        let rejected = "Script error:\nexec_command failed: CreateProcess { message: \"Rejected(\\\"Automatic approval review failed\\\")\" }";
        let session = codex_calls(&[
            (
                exec("e1", "text(await tools.exec_command({cmd:\"gh api user\"}));\n"),
                printed("e1", "Script failed", &[json!(rejected)]),
            ),
            (
                exec("e2", "text(await tools.exec_command({cmd:\"ls\"}));\ntext(await tools.exec_command({cmd:\"gh api user\"}));\n"),
                printed("e2", "Script failed", &[ran(0, "a.rs\n"), json!(rejected)]),
            ),
        ]);
        assert_eq!(call_ids(&session), ["e1:0", "e2"]);
        assert!(session.tool_calls[0].result.is_error);
        assert_eq!(session.tool_calls[1].name, "exec");
        assert_eq!(session.tool_calls[1].action, CanonicalAction::Other);
    }

    /// A forked thread's history copies its parent's, calls and all. A call
    /// is made once: it is the parent's, and the copy is what the fork read.
    #[test]
    fn a_call_a_forked_thread_copied_is_its_parents_once() {
        let envelope = exec("e1", "text(await tools.exec_command({cmd:\"ls\"}));\n");
        let output = printed("e1", "Script completed", &[ran(0, "a.rs\n")]);
        let history = [
            codex_ask(),
            envelope.clone(),
            output.clone(),
            ls_call(),
            ls_output(),
        ];
        let mut forked = history.to_vec();
        forked.push(json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Audit it."}]}));
        let mut child = codex(1_500, json!(forked), &[done()], "resp_c");
        child.agent_id = Some("th_2".into());
        let turns = vec![
            codex(
                0,
                json!([codex_ask()]),
                std::slice::from_ref(&envelope),
                "resp_1",
            ),
            codex(
                1_000,
                json!([codex_ask(), envelope, output]),
                &[ls_call()],
                "resp_2",
            ),
            child,
            codex(2_000, json!(history), &[done()], "resp_3"),
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(call_ids(&session), ["e1:0", "c1"]);
        assert!(session.tool_calls.iter().all(|c| !c.is_sidechain));
        let copied = session.events.iter().any(|e| {
            matches!(e, Event::Assistant(a) if a.agent_id.as_deref() == Some("th_2")
                && a.blocks.iter().any(|b| matches!(b, ContentBlock::ToolUse { id, .. } if id == "c1")))
        });
        assert!(copied, "the fork's history keeps the copy");
    }

    /// A call that may run any number of times is kept with its argument as
    /// written; a program the reader can't follow stays one call.
    #[test]
    fn a_call_in_a_loop_is_opaque_and_an_odd_program_stays_whole() {
        let looped = "for (const session_id of [6096,1934]) text(await tools.write_stdin({session_id,chars:\"\"}));\n";
        let odd = "const t = tools; text(await t.exec_command({cmd:\"ls\"}));\n";
        let session = codex_calls(&[
            (
                exec("e1", looped),
                printed("e1", "Script completed", &[ran(0, ""), ran(0, "")]),
            ),
            (
                exec("e2", odd),
                printed("e2", "Script completed", &[ran(0, "a.rs\n")]),
            ),
        ]);
        assert_eq!(call_ids(&session), ["e1:0", "e2"]);
        let polled = &session.tool_calls[0];
        assert_eq!(polled.name, "write_stdin");
        assert_eq!(polled.action, CanonicalAction::Other);
        assert_eq!(polled.input, json!({"_raw": "{session_id,chars:\"\"}"}));
    }

    /// opencode and pi name their tools in lower case, and any other client
    /// is read with no vocabulary at all rather than with someone else's.
    #[test]
    fn each_client_is_read_in_its_own_vocabulary() {
        let bash =
            json!({"type": "tool_use", "id": "tu_b", "name": "bash", "input": {"command": "ls"}});
        let turns = vec![turn(0, json!([ask()]), &reply(json!([bash])))];
        for (source, expected) in [
            ("opencode", CanonicalAction::Shell),
            ("pi", CanonicalAction::Shell),
            ("Anthropic", CanonicalAction::Other),
            ("curl", CanonicalAction::Other),
        ] {
            let session = rebuild(source, "s1", &turns).unwrap();
            assert_eq!(session.tool_calls[0].action, expected, "{source}");
        }
        let edit = json!({"type": "tool_use", "id": "tu_e", "name": "Edit", "input": {"file_path": "a.rs"}});
        let turns = vec![turn(0, json!([ask()]), &reply(json!([edit])))];
        let unknown = rebuild("curl", "s1", &turns).unwrap();
        assert_eq!(
            unknown.tool_calls[0].action,
            CanonicalAction::Other,
            "not Claude Code's"
        );
    }

    /// A request that leans on a reply the provider kept sends only what is
    /// new. The rest is the reply it names and everything before it.
    #[test]
    fn a_chained_turn_continues_the_reply_it_names() {
        let mut second = codex(2_000, json!([ls_output()]), &[done()], "resp_2");
        second.request_body = Bytes::from(
            json!({"model": "gpt-6.1-sol", "previous_response_id": "resp_1", "input": [ls_output()]})
                .to_string(),
        );
        let turns = vec![
            codex(0, json!([codex_ask()]), &[ls_call()], "resp_1"),
            second,
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    /// A request on a conversation the provider keeps sends only what is new
    /// to that conversation. It continues the thread only when the thread's
    /// last reply was in the same conversation; one naming another is not a
    /// continuation of it, and the session says the history in between is
    /// missing rather than joining two conversations into one.
    #[test]
    fn a_request_on_another_conversation_is_a_gap_not_a_continuation() {
        let on = |at: u64, conversation: &str, text: &str, id: &str| {
            let input = json!([{"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}]);
            let mut t = codex(at, input.clone(), &[done()], id);
            t.request_body = Bytes::from(
                json!({"model": "gpt-6.1-sol", "conversation": conversation, "input": input})
                    .to_string(),
            );
            t
        };
        let turns = vec![
            on(0, "conv_A", "list the files", "resp_1"),
            on(1_000, "conv_A", "and the tests?", "resp_2"),
            on(2_000, "conv_B", "something unrelated", "resp_3"),
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("history_gap"));
    }

    /// The reply named was never captured -- made somewhere other than the
    /// gateway. What came before it is not known, and the session says so
    /// rather than reading as complete.
    #[test]
    fn a_chained_turn_whose_reply_was_never_captured_is_a_gap() {
        let mut second = codex(2_000, json!([ls_output()]), &[done()], "resp_2");
        second.request_body = Bytes::from(
            json!({"model": "gpt-6.1-sol", "previous_response_id": "resp_elsewhere", "input": [codex_ask()]})
                .to_string(),
        );
        let turns = vec![
            codex(0, json!([codex_ask()]), &[ls_call()], "resp_1"),
            second,
        ];
        let session = rebuild("codex", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            ["user", "assistant", "system", "user", "assistant"]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[2] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("history_gap"));
    }

    /// A request sent again with the same history means the client did not
    /// keep the first reply -- a stream that broke, retried. The retry's reply
    /// is the one the conversation continued from.
    #[test]
    fn a_reply_the_client_discarded_is_replaced_by_the_retry() {
        let turns = vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "first try"}])),
            ),
            turn(
                1_000,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "second try"}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant"]);
        assert_eq!(
            assistant(&session, 0).blocks,
            [ContentBlock::Text {
                text: "second try".into()
            }]
        );
    }

    /// A request the provider refused may have been refused for its body --
    /// one this cannot read either. It moved nothing forward, so it is
    /// skipped; it does not refuse the session around it.
    #[test]
    fn a_refused_request_with_an_unreadable_body_does_not_refuse_the_session() {
        let mut turns = two_turns();
        let mut refused = turn(
            1_000,
            json!([]),
            r#"{"type":"error","error":{"type":"invalid_request_error"}}"#,
        );
        refused.status = 400;
        refused.request_body = Bytes::from_static(br#"{"model":"claude-opus-5","max_tokens":10}"#);
        turns.insert(1, refused);
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
    }

    #[test]
    fn a_failed_request_adds_no_reply() {
        let mut failed = turn(
            0,
            json!([ask()]),
            r#"{"type":"error","error":{"type":"overloaded_error"}}"#,
        );
        failed.status = 529;
        let retried = turn(
            1_000,
            json!([ask()]),
            &reply(json!([{"type": "text", "text": "ok"}])),
        );
        let session = rebuild("claude-code", "s1", &[failed, retried]).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant"]);
    }

    fn says(role: &str, text: &str) -> Value {
        json!({"role": role, "content": [{"type": "text", "text": text}]})
    }

    /// The developer typing the same thing twice is two messages, not the
    /// second one going back to the first.
    #[test]
    fn a_message_sent_twice_is_two_messages() {
        let turns = vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "a"}])),
            ),
            turn(
                1_000,
                json!([ask(), says("assistant", "a"), says("user", "continue")]),
                &reply(json!([{"type": "text", "text": "b"}])),
            ),
            turn(
                2_000,
                json!([
                    ask(),
                    says("assistant", "a"),
                    says("user", "continue"),
                    says("assistant", "b"),
                    says("user", "continue")
                ]),
                &reply(json!([{"type": "text", "text": "c"}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant"
            ]
        );
        assert_eq!(text_of(&assistant(&session, 1).blocks), "b");
    }

    /// The client's copy of a reply can read differently from the reply: an
    /// encoder that named a call differently live. It is still the reply at
    /// that point in the history, and nothing was rewound.
    #[test]
    fn a_reply_whose_copy_reads_differently_is_still_the_reply() {
        let mut turns = two_turns();
        let renamed = json!({"role": "assistant", "content": [
            {"type": "text", "text": "Reading."},
            {"type": "tool_use", "id": "tu_live", "name": "Read", "input": {"file_path": "src/a.rs"}}
        ]});
        let result = json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "tu_live", "content": "fn a() {}"}
        ]});
        turns[1].request_body = Bytes::from(
            json!({"model": "claude-opus-5", "messages": [ask(), renamed, result]}).to_string(),
        );
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(kinds(&session), ["user", "assistant", "user", "assistant"]);
        assert_eq!(
            assistant(&session, 0).model.as_deref(),
            Some("claude-opus-5"),
            "the reply, not the client's copy"
        );
    }

    /// A rewind goes back to an earlier message and carries on from there.
    /// What came after that message still happened -- its tools ran -- so it
    /// stays, and where the new branch begins is marked.
    #[test]
    fn a_rewind_keeps_the_branch_it_left() {
        let fixed = says("assistant", "Fixed.");
        let mut turns = two_turns();
        turns.push(turn(
            4_000,
            json!([
                ask(),
                reading_copy(),
                tool_result(),
                fixed,
                says("user", "now the tests")
            ]),
            &reply(json!([{"type": "text", "text": "Tests pass."}])),
        ));
        turns.push(turn(
            6_000,
            json!([
                ask(),
                reading_copy(),
                tool_result(),
                fixed,
                says("user", "now the docs")
            ]),
            &reply(json!([{"type": "text", "text": "Docs done."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        assert_eq!(user(&session, 2).text, "now the tests");
        let Event::System(SystemEvent { subtype, .. }) = &session.events[6] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("history_branch"));
        assert_eq!(user(&session, 3).text, "now the docs");

        // What the rewind left is the branch between where it went back to
        // and its mark; the mark and the new branch are the conversation.
        assert_eq!(left(&session.events), ["now the tests", "Tests pass."]);
        let doc = serde_json::to_value(&session).unwrap();
        assert_eq!(doc["events"][4]["abandoned"], true);
        assert!(
            doc["events"][7].get("abandoned").is_none(),
            "written only when true"
        );
    }

    /// An event with its links, for the rule that decides what a rewind left:
    /// a `user` or `assistant` message saying `text`, or a system event of
    /// that subtype.
    fn linked(kind: &str, uuid: &str, parent: Option<&str>, logical: Option<&str>) -> Event {
        let (uuid, parent_uuid) = (Some(uuid.to_string()), parent.map(str::to_string));
        match kind.split_once(':') {
            Some(("user", text)) => Event::User(UserMessage {
                uuid,
                parent_uuid,
                ts: None,
                is_sidechain: false,
                agent_id: None,
                abandoned: false,
                request_id: None,
                turn_kind: None,
                text: text.into(),
                blocks: vec![],
            }),
            Some(("assistant", text)) => Event::Assistant(AssistantMessage {
                uuid,
                parent_uuid,
                ts: None,
                is_sidechain: false,
                agent_id: None,
                abandoned: false,
                model: None,
                request_id: None,
                blocks: vec![ContentBlock::Text { text: text.into() }],
                usage: TokenUsage::default(),
                cost_usd: None,
            }),
            _ => Event::System(SystemEvent {
                logical_parent_uuid: logical.map(str::to_string),
                uuid,
                parent_uuid,
                ts: None,
                is_sidechain: false,
                agent_id: None,
                abandoned: false,
                subtype: Some(kind.into()),
                text: None,
            }),
        }
    }

    /// What a rewind left, in order: each message's text, each mark's subtype.
    fn left(events: &[Event]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                Event::User(u) if u.abandoned => Some(u.text.clone()),
                Event::Assistant(a) if a.abandoned => Some(text_of(&a.blocks)),
                Event::System(s) if s.abandoned => s.subtype.clone(),
                _ => None,
            })
            .collect()
    }

    fn abandoned_in(mut events: Vec<Event>) -> Vec<String> {
        mark_abandoned(&mut events);
        left(&events)
    }

    // What a branch left is what the conversation as it ended does not go
    // through: the latest message's ancestry, across compactions by their
    // logical parents, decides it -- not the order things were placed in.

    #[test]
    fn a_branch_the_developer_returns_to_is_kept_and_the_one_in_between_is_left() {
        // pi's /tree: rewind to P, work on B, then switch back to A and go on.
        let events = vec![
            linked("user:P", "main.0", None, None),
            linked("assistant:p", "main.1", Some("main.0"), None),
            linked("user:A", "main.2", Some("main.1"), None),
            linked("assistant:a", "main.3", Some("main.2"), None),
            linked("history_branch", "main.4", None, None),
            linked("user:B", "main.5", Some("main.1"), None),
            linked("assistant:b", "main.6", Some("main.5"), None),
            linked("history_branch", "main.7", None, None),
            linked("user:A again", "main.8", Some("main.3"), None),
            linked("assistant:a2", "main.9", Some("main.8"), None),
        ];
        assert_eq!(abandoned_in(events), ["history_branch", "B", "b"]);
    }

    #[test]
    fn a_rewind_across_a_compaction_leaves_both_halves_of_the_branch_it_left() {
        let events = vec![
            linked("user:P", "main.0", None, None),
            linked("assistant:p", "main.1", Some("main.0"), None),
            linked("user:A1", "main.2", Some("main.1"), None),
            linked("assistant:a1", "main.3", Some("main.2"), None),
            linked("compact_boundary", "main.4", None, Some("main.3")),
            linked("user:summary of A1", "main.5", Some("main.4"), None),
            linked("assistant:a2", "main.6", Some("main.5"), None),
            linked("history_branch", "main.7", None, None),
            linked("user:B", "main.8", Some("main.1"), None),
            linked("assistant:b", "main.9", Some("main.8"), None),
        ];
        assert_eq!(
            abandoned_in(events),
            ["A1", "a1", "compact_boundary", "summary of A1", "a2"]
        );
    }

    #[test]
    fn a_compaction_on_the_branch_the_conversation_ended_on_keeps_everything_before_it() {
        let events = vec![
            linked("user:P", "main.0", None, None),
            linked("assistant:p", "main.1", Some("main.0"), None),
            linked("user:A", "main.2", Some("main.1"), None),
            linked("assistant:a", "main.3", Some("main.2"), None),
            linked("history_branch", "main.4", None, None),
            linked("user:B", "main.5", Some("main.1"), None),
            linked("assistant:b", "main.6", Some("main.5"), None),
            linked("compact_boundary", "main.7", None, Some("main.6")),
            linked("user:summary of B", "main.8", Some("main.7"), None),
            linked("assistant:c", "main.9", Some("main.8"), None),
        ];
        assert_eq!(abandoned_in(events), ["A", "a"]);
    }

    #[test]
    fn a_new_branch_that_opens_with_a_context_note_still_leaves_the_branch_before_it() {
        let events = vec![
            linked("user:P", "main.0", None, None),
            linked("assistant:p", "main.1", Some("main.0"), None),
            linked("user:A", "main.2", Some("main.1"), None),
            linked("assistant:a", "main.3", Some("main.2"), None),
            linked("history_branch", "main.4", None, None),
            linked("context", "main.5", Some("main.1"), None),
            linked("user:B", "main.6", Some("main.5"), None),
        ];
        assert_eq!(abandoned_in(events), ["A", "a"]);
    }

    #[test]
    fn a_compaction_that_keeps_an_old_message_does_not_leave_the_branch_returned_to() {
        // Back to A after B, then a compaction that keeps P's message: it
        // hangs under what it kept, and names where the conversation was as
        // its logical parent.
        let events = vec![
            linked("user:P", "main.0", None, None),
            linked("assistant:p", "main.1", Some("main.0"), None),
            linked("user:A", "main.2", Some("main.1"), None),
            linked("assistant:a", "main.3", Some("main.2"), None),
            linked("history_branch", "main.4", None, None),
            linked("user:B", "main.5", Some("main.1"), None),
            linked("assistant:b", "main.6", Some("main.5"), None),
            linked("history_branch", "main.7", None, None),
            linked("user:A again", "main.8", Some("main.3"), None),
            linked("assistant:a2", "main.9", Some("main.8"), None),
            linked(
                "compact_boundary",
                "main.10",
                Some("main.0"),
                Some("main.9"),
            ),
            linked("user:summary", "main.11", Some("main.10"), None),
            linked("assistant:c", "main.12", Some("main.11"), None),
        ];
        assert_eq!(abandoned_in(events), ["history_branch", "B", "b"]);
    }

    /// A mark in a subagent's thread says whose thread it is, as its
    /// messages do: a reader grouping a session by thread would otherwise put
    /// it on the main thread.
    #[test]
    fn a_mark_in_a_subagents_thread_names_the_subagent() {
        let sub = |at: u64, ask: &str| {
            let mut t = turn(
                at,
                json!([{"role": "user", "content": ask}]),
                &reply(json!([{"type": "text", "text": "ok"}])),
            );
            t.agent_id = Some("ag_1".into());
            t
        };
        let turns = vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "ok"}])),
            ),
            sub(500, "map the inbox"),
            sub(900, "start over: map the outbox"),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let marks: Vec<(bool, Option<&str>, Option<&str>)> = session
            .events
            .iter()
            .filter_map(|e| match e {
                Event::System(s) => {
                    Some((s.is_sidechain, s.agent_id.as_deref(), s.subtype.as_deref()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(marks, [(true, Some("ag_1"), Some("history_break"))]);
    }

    fn ids(e: &Event) -> (Option<&str>, Option<&str>) {
        match e {
            Event::User(u) => (u.uuid.as_deref(), u.parent_uuid.as_deref()),
            Event::Assistant(a) => (a.uuid.as_deref(), a.parent_uuid.as_deref()),
            Event::System(s) => (s.uuid.as_deref(), s.parent_uuid.as_deref()),
        }
    }

    /// The event whose text (a message's, or its first block's) is `text`.
    fn find<'a>(session: &'a Session, text: &str) -> &'a Event {
        session
            .events
            .iter()
            .find(|e| match e {
                Event::User(u) => u.text == text,
                Event::Assistant(a) => matches!(a.blocks.iter().find(|b| matches!(b, ContentBlock::Text { .. })), Some(ContentBlock::Text { text: t }) if t == text),
                Event::System(_) => false,
            })
            .unwrap_or_else(|| panic!("no event reads {text:?}"))
    }

    /// Each message names the one it follows on its branch (enterprise's
    /// `uuid` / `parentUuid`), which is what a reader walks to get the
    /// conversation as it stood at any message: the request a client sends
    /// is that path, so the rebuild knows each parent as it places it.
    #[test]
    fn a_message_names_the_message_it_follows() {
        // A conversation: each message follows the one before it.
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();
        let chain: Vec<(Option<&str>, Option<&str>)> = session.events.iter().map(ids).collect();
        assert!(chain.iter().all(|(id, _)| id.is_some()), "{chain:?}");
        assert_eq!(chain[0].1, None);
        for pair in chain.windows(2) {
            assert_eq!(pair[1].1, pair[0].0, "{chain:?}");
        }

        // A rewind: both branches follow the message it went back to.
        let fixed = says("assistant", "Fixed.");
        let mut turns = two_turns();
        turns.push(turn(
            4_000,
            json!([
                ask(),
                reading_copy(),
                tool_result(),
                fixed,
                says("user", "now the tests")
            ]),
            &reply(json!([{"type": "text", "text": "Tests pass."}])),
        ));
        turns.push(turn(
            6_000,
            json!([
                ask(),
                reading_copy(),
                tool_result(),
                fixed,
                says("user", "now the docs")
            ]),
            &reply(json!([{"type": "text", "text": "Docs done."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let fork = ids(find(&session, "Fixed.")).0;
        assert_eq!(ids(find(&session, "now the tests")).1, fork);
        assert_eq!(ids(find(&session, "now the docs")).1, fork);
        assert_eq!(
            ids(find(&session, "Docs done.")).1,
            ids(find(&session, "now the docs")).0
        );

        // A retry: the reply the client kept follows the ask, as the dropped one did.
        let turns = vec![
            turn(
                0,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "first try"}])),
            ),
            turn(
                1_000,
                json!([ask()]),
                &reply(json!([{"type": "text", "text": "second try"}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            ids(find(&session, "second try")).1,
            ids(find(&session, "fix the bug")).0
        );

        // A history that kept nothing starts again under its mark, which follows
        // no message but names, as its logical parent, the last one before it
        // -- Claude Code's `compact_boundary` does the same -- so a reader can
        // follow a conversation across a compaction, and context stops at it.
        let mut turns = two_turns();
        turns.push(turn(
            4_000,
            json!([says("user", "Summary of the conversation so far")]),
            &reply(json!([{"type": "text", "text": "Continuing."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let mark = session
            .events
            .iter()
            .find_map(|e| match e {
                Event::System(s) if s.subtype.as_deref() == Some("history_break") => Some(s),
                _ => None,
            })
            .expect("a break");
        assert!(mark.uuid.is_some());
        assert_eq!(mark.parent_uuid, None);
        assert_eq!(
            mark.logical_parent_uuid.as_deref(),
            ids(find(&session, "Fixed.")).0
        );
        assert_eq!(
            ids(find(&session, "Summary of the conversation so far")).1,
            mark.uuid.as_deref()
        );

        // A reply whose copy reads differently is still what the next message follows.
        let mut turns = two_turns();
        turns[1].request_body = Bytes::from(
            json!({"model": "claude-opus-5", "messages": [ask(),
                {"role": "assistant", "content": [{"type": "text", "text": "Reading."},
                    {"type": "tool_use", "id": "tu_live", "name": "Read", "input": {"file_path": "src/a.rs"}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_live", "content": "fn a() {}"}]}]})
            .to_string(),
        );
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(ids(&session.events[2]).1, ids(&session.events[1]).0);
    }

    /// A compaction that keeps some of the conversation verbatim -- Codex
    /// keeps the developer's recent messages -- still replaced the rest with
    /// a summary. What it replaced happened, so it stays, before the boundary.
    #[test]
    fn a_compaction_that_keeps_messages_keeps_the_work_before_it() {
        let mut turns = two_turns();
        let mut summarise = turn(
            3_000,
            json!([{"role": "user", "content": "Summarise the conversation so far."}]),
            &reply(json!([{"type": "text", "text": "We fixed a bug."}])),
        );
        summarise.turn_kind = Some("harness".into());
        summarise.harness_prompt_kind = Some("conversation_summary".into());
        turns.push(summarise);
        turns.push(turn(
            4_000,
            json!([ask(), says("user", "We fixed a bug.")]),
            &reply(json!([{"type": "text", "text": "Continuing."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("compact_boundary"));
        assert_eq!(session.tool_calls.len(), 1, "the call it summarised");

        // What it kept is still context: the mark follows the kept message.
        // Where the conversation was is its logical parent, so the work the
        // compaction summarised is still on the conversation's path; and what
        // follows hangs under the mark.
        let Event::System(mark) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(
            mark.parent_uuid.as_deref(),
            ids(find(&session, "fix the bug")).0
        );
        assert_eq!(
            mark.logical_parent_uuid.as_deref(),
            ids(find(&session, "Fixed.")).0
        );
        assert_eq!(
            ids(find(&session, "We fixed a bug.")).1,
            mark.uuid.as_deref()
        );
    }

    /// A history that keeps none of what came before is a compaction or a
    /// `/clear`. Nothing reads two conversations as one: the break is marked.
    #[test]
    fn a_history_that_shrinks_is_marked_as_a_break() {
        let mut turns = two_turns();
        turns.push(turn(
            4_000,
            json!([{"role": "user", "content": "Summary of the conversation so far"}]),
            &reply(json!([{"type": "text", "text": "Continuing."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("history_break"));
    }

    /// A compaction is the agent summarising the conversation in a call of
    /// its own, then starting again from the summary. The break it leaves is
    /// named for it, as Claude Code's transcript names it.
    #[test]
    fn a_compaction_is_marked_as_one() {
        let mut turns = two_turns();
        let mut summarise = turn(
            3_000,
            json!([{"role": "user", "content": "Summarise the conversation so far."}]),
            &reply(json!([{"type": "text", "text": "We fixed a bug."}])),
        );
        summarise.turn_kind = Some("harness".into());
        summarise.harness_prompt_kind = Some("conversation_summary".into());
        turns.push(summarise);
        turns.push(turn(
            4_000,
            json!([{"role": "user", "content": "This session is being continued from a previous conversation. We fixed a bug."}]),
            &reply(json!([{"type": "text", "text": "Continuing."}])),
        ));
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        assert_eq!(
            kinds(&session),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "system",
                "user",
                "assistant"
            ]
        );
        let Event::System(SystemEvent { subtype, .. }) = &session.events[4] else {
            panic!("a system event");
        };
        assert_eq!(subtype.as_deref(), Some("compact_boundary"));
    }

    #[test]
    fn a_reply_with_no_decoder_is_refused() {
        // An envelope this build does not know.
        let mut enveloped = two_turns();
        enveloped[0].transport = "vertex".into();
        assert!(matches!(
            rebuild("claude-code", "s1", &enveloped),
            Err(RebuildError::UnsupportedReply { .. })
        ));
        // A format neither named nor recognisable from its bytes.
        let mut unnamed = two_turns();
        unnamed[1].wire = "opencode-go".into();
        unnamed[1].response_body = Bytes::from_static(b"not a reply");
        assert!(matches!(
            rebuild("claude-code", "s1", &unnamed),
            Err(RebuildError::UnsupportedReply { .. })
        ));
        // And a client format with no reader is refused before any reply is
        // looked at. The gateway takes no chat-completions requests, so rows
        // in it are curl's, from September.
        let mut chat = two_turns();
        chat[0].inbound_protocol = "openai_chat_completions".into();
        assert_eq!(
            rebuild("claude-code", "s1", &chat),
            Err(RebuildError::UnsupportedRequest {
                inbound: "openai_chat_completions".into()
            })
        );
    }

    /// Rows captured before September's rename spell the Messages wire
    /// `anthropic`.
    #[test]
    fn the_older_spelling_of_the_messages_wire_is_read() {
        let mut turns = two_turns();
        for turn in &mut turns {
            turn.wire = "anthropic".into();
        }
        assert!(rebuild("claude-code", "s1", &turns).is_ok());
    }

    /// Requests that never got an answer -- a key refused, a provider down --
    /// are no conversation. Enterprise drops such a session too.
    #[test]
    fn a_session_the_model_never_answered_is_not_rebuilt() {
        let mut refused = turn(0, json!([ask()]), r#"{"type":"error"}"#);
        refused.status = 401;
        assert_eq!(
            rebuild("claude-code", "s1", &[refused.clone(), refused]),
            Err(RebuildError::NeverAnswered)
        );
    }

    /// The hash is over what was read, so an unchanged session is recognised
    /// and a changed one is not.
    #[test]
    fn the_content_hash_follows_the_requests_read() {
        let a = rebuild("claude-code", "s1", &two_turns()).unwrap();
        let b = rebuild("claude-code", "s1", &two_turns()).unwrap();
        assert!(!a.raw.content_hash.is_empty());
        assert_eq!(a.raw.content_hash, b.raw.content_hash);
        let mut changed = two_turns();
        changed[1].response_blob = Some("other".into());
        let c = rebuild("claude-code", "s1", &changed).unwrap();
        assert_ne!(a.raw.content_hash, c.raw.content_hash);
    }

    fn rebuilt(outcome: crate::store::SessionOutcome) -> crate::store::RebuiltSession {
        match outcome {
            crate::store::SessionOutcome::Rebuilt(rebuilt) => *rebuilt,
            other => panic!("expected a rebuild, got {other:?}"),
        }
    }

    /// What the list shows a session by: the developer's first real prompt,
    /// by enterprise's rule (`firstUserPrompt`). Reminders stripped, Claude
    /// Code's own machinery skipped, whitespace collapsed, never a subagent's.
    #[test]
    fn a_sessions_first_prompt_is_the_first_thing_the_developer_asked() {
        let caveat = json!({"role": "user", "content": "Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages."});
        let echo = json!({"role": "user", "content": "<command-name>/model</command-name>\n<command-args>opus</command-args>"});
        let asked = json!({"role": "user", "content": [
            {"type": "text", "text": "<system-reminder>CLAUDE.md says to run the tests.</system-reminder>"},
            {"type": "text", "text": "  fix the\n   flaky   test  "}
        ]});
        let turns = vec![turn(
            0,
            json!([caveat, echo, asked]),
            &reply(json!([{"type": "text", "text": "On it."}])),
        )];
        let stored = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        assert_eq!(stored.first_prompt.as_deref(), Some("fix the flaky test"));

        // A subagent's task is not the developer's prompt.
        let mut sub = turn(
            500,
            json!([{"role": "user", "content": "Find the flaky test."}]),
            &reply(json!([{"type": "text", "text": "Found it."}])),
        );
        sub.agent_id = Some("ag_1".into());
        let turns = vec![
            turn(
                0,
                json!([caveat]),
                &reply(json!([{"type": "text", "text": "Ok."}])),
            ),
            sub,
        ];
        let stored = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        assert_eq!(stored.first_prompt, None);

        // Claude Code sends a slash command's echo and the ask typed after it
        // as blocks of one message, where its transcript has them as separate
        // entries; the ask is still the first prompt. Seen in September.
        let mixed = json!({"role": "user", "content": [
            {"type": "text", "text": "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>"},
            {"type": "text", "text": "<command-name>/model</command-name>"},
            {"type": "text", "text": "<local-command-stdout>Set model to Opus 5</local-command-stdout>"},
            {"type": "text", "text": "We have a few bug reports from the gateway."}
        ]});
        let turns = vec![turn(
            0,
            json!([mixed]),
            &reply(json!([{"type": "text", "text": "Looking."}])),
        )];
        let stored = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        assert_eq!(
            stored.first_prompt.as_deref(),
            Some("We have a few bug reports from the gateway.")
        );
    }

    /// Only a block that opens with Claude Code's machinery is its: a prompt
    /// that quotes a command tag or a refused tool is still the developer's.
    #[test]
    fn a_first_prompt_that_quotes_machinery_is_still_the_developers() {
        for asked in [
            "why does `<command-name>` hide my prompt?",
            "it said \"The user doesn't want to proceed with this tool use\" after I said yes",
        ] {
            let turns = vec![turn(
                0,
                json!([{"role": "user", "content": asked}]),
                &reply(json!([{"type": "text", "text": "Looking."}])),
            )];
            let stored = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
            assert_eq!(stored.first_prompt.as_deref(), Some(asked));
        }
    }

    /// A session opened with a skill's slash command has no typed prompt, and
    /// the "Tool loaded." Claude Code writes beside a ToolSearch result is not
    /// one either.
    #[test]
    fn a_tool_search_result_is_not_a_first_prompt() {
        let echo = json!({"role": "user", "content": "<command-message>pr is running…</command-message>\n<command-name>/pr</command-name>"});
        let search = json!({"role": "assistant", "content": [
            {"type": "tool_use", "id": "t1", "name": "ToolSearch", "input": {"query": "select:Monitor"}}
        ]});
        let loaded = json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "tool_reference", "tool_name": "Monitor"}]},
            {"type": "text", "text": "Tool loaded."}
        ]});
        let turns = vec![turn(
            0,
            json!([echo, search, loaded]),
            &reply(json!([{"type": "text", "text": "Done."}])),
        )];
        let stored = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        assert_eq!(stored.first_prompt, None);
    }

    /// Claude Code: where it started is its git status block, with the
    /// working directory from its system prompt; what it did after is read off
    /// its commands.
    #[test]
    fn a_claude_code_sessions_git_state_is_its_status_block_not_its_commands() {
        let status = "<system-reminder>\n# gitStatus\nCurrent branch: main\n\nMain branch (you will usually use this for PRs): main\n\nStatus:\nM src/a.rs\n\nRecent commits:\n6c66040 Merge pull request #77\n</system-reminder>";
        let ask = json!({"role": "user", "content": [{"type": "text", "text": status}, {"type": "text", "text": "fix the bug"}]});
        let commit = json!({"type": "tool_use", "id": "tu_c", "name": "Bash", "input": {"command": "git commit -am 'Fix it'"}});
        let mut first = turn(0, json!([ask.clone()]), &reply(json!([commit.clone()])));
        let body: Value = serde_json::from_slice(&first.request_body).unwrap();
        let mut body = body.as_object().unwrap().clone();
        body.insert(
            "system".into(),
            json!([{"type": "text", "text": " - Primary working directory: /Users/b/router\n"}]),
        );
        first.request_body = Bytes::from(Value::Object(body).to_string());
        let turns = vec![
            first,
            turn(
                2_000,
                json!([ask, {"role": "assistant", "content": [commit]},
                       {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_c", "content": "[main 1a2b3c4] Fix it\n 1 file changed"}]}]),
                &reply(json!([{"type": "text", "text": "Committed."}])),
            ),
        ];
        let session = rebuild("claude-code", "s1", &turns).unwrap();
        let git = session.git.as_ref().expect("a git section");
        assert_eq!(
            git.start,
            Some(GitStart {
                source: GitSource::ClaudeCodeGitStatus,
                cwd: Some("/Users/b/router".into()),
                remote: None,
                branch: Some("main".into()),
                commit: Some("6c66040".into()),
                dirty: Some(true),
                dirty_files: vec!["src/a.rs".into()],
            })
        );
        // The commit its Bash call made is in the call itself: task mining
        // reads the calls, and checks what they say against the mirror.
        assert!(git.events.is_empty(), "{:?}", git.events);
        assert_eq!(
            (
                session.project.cwd.as_deref(),
                session.project.branch.as_deref()
            ),
            (Some("/Users/b/router"), Some("main"))
        );
    }

    /// Codex in a worktree: its header lists the repo and the worktree, and
    /// its environment context says which one the session runs in.
    #[test]
    fn a_codex_session_starts_in_the_checkout_its_environment_names() {
        let workspace = |hash: &str| {
            json!({"associated_remote_urls": {"origin": "git@github.com:tuneloop/router.git"},
                   "latest_git_commit_hash": hash, "has_changes": false})
        };
        let environment = json!({"type": "message", "role": "user", "content": [{"type": "input_text",
            "text": "<environment_context>\n  <cwd>/Users/b/router/.claude/worktrees/fix</cwd>\n  <shell>zsh</shell>\n</environment_context>"}]});
        let mut first = codex(0, json!([environment, codex_ask()]), &[done()], "resp_1");
        first.turn_kind = Some("user".into());
        first.request_headers = json!({"x-codex-turn-metadata": json!({"workspaces": {
            "/Users/b/router": workspace("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0"),
            "/Users/b/router/.claude/worktrees/fix": workspace("f1c79c6ee3be07b24e04cf4ecf698f28e179d187"),
        }}).to_string()});
        let session = rebuild("codex", "s1", &[first]).unwrap();
        let start = session.git.as_ref().and_then(|g| g.start.as_ref()).unwrap();
        assert_eq!(
            (start.cwd.as_deref(), start.commit.as_deref()),
            (
                Some("/Users/b/router/.claude/worktrees/fix"),
                Some("f1c79c6ee3be07b24e04cf4ecf698f28e179d187")
            )
        );
    }

    /// Codex: its header on each user turn, which is where it started and,
    /// turn by turn, where each turn did.
    #[test]
    fn a_codex_sessions_git_state_is_its_header_on_each_turn() {
        let header = |hash: &str| {
            json!({"x-codex-turn-metadata": json!({"workspaces": {"/Users/b/router": {
                "associated_remote_urls": {"origin": "git@github.com:tuneloop/router.git"},
                "latest_git_commit_hash": hash, "has_changes": false}}}).to_string()})
        };
        let mut first = codex(0, json!([codex_ask()]), &[done()], "resp_1");
        first.id = "r0".into();
        first.turn_kind = Some("user".into());
        first.request_headers = header("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0");
        let mut second = codex(
            5_000,
            json!([codex_ask(), done(), {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "now the docs"}]}]),
            &[done()],
            "resp_2",
        );
        second.id = "r5000".into();
        second.turn_kind = Some("user".into());
        second.request_headers = header("f1c79c6ee3be07b24e04cf4ecf698f28e179d187");
        let session = rebuild("codex", "s1", &[first, second]).unwrap();
        let git = session.git.as_ref().expect("a git section");
        let start = git.start.as_ref().unwrap();
        assert_eq!(
            (
                start.source,
                start.cwd.as_deref(),
                start.commit.as_deref(),
                start.dirty
            ),
            (
                GitSource::CodexHeader,
                Some("/Users/b/router"),
                Some("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0"),
                Some(false)
            )
        );
        let per_turn: Vec<(Option<&str>, Option<&str>)> = git
            .events
            .iter()
            .map(|e| (e.request_id.as_deref(), e.commit.as_deref()))
            .collect();
        assert_eq!(
            per_turn,
            [
                (Some("r0"), Some("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0")),
                (
                    Some("r5000"),
                    Some("f1c79c6ee3be07b24e04cf4ecf698f28e179d187")
                ),
            ]
        );
        assert_eq!(session.project.repo.as_deref(), Some("tuneloop/router"));
    }

    /// What is stored: the summary the list reads, and the document gzipped.
    #[test]
    fn a_rebuild_is_stored_as_a_summary_and_a_document() {
        let outcome = rebuilt(crate::session::outcome_of(
            "claude-code",
            "s1",
            &two_turns(),
        ));
        assert_eq!(outcome.provider, "anthropic");
        assert_eq!(outcome.n_tool_calls, 1);
        assert_eq!(outcome.models, ["claude-opus-5"]);
        assert_eq!(outcome.tokens.input, 200);
        let at = |ms: u64| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);
        assert_eq!(outcome.started_at, Some(at(T0)));
        assert_eq!(outcome.ended_at, Some(at(T0 + 2_500)));

        let mut json = String::new();
        std::io::Read::read_to_string(
            &mut flate2::read::GzDecoder::new(&outcome.gz[..]),
            &mut json,
        )
        .expect("gzip");
        let doc: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(doc["id"], "claude-code:s1");
        assert_eq!(doc["raw"]["contentHash"], outcome.content_hash.as_str());
    }

    /// The session's cost is everything spent in it, side calls included --
    /// what the gateway recorded, not what the conversation alone would cost.
    #[test]
    fn a_sessions_cost_includes_its_side_calls() {
        let mut turns = two_turns();
        let mut title = turn(1_000, json!([{"role": "user", "content": "title"}]), "{}");
        title.turn_kind = Some("harness".into());
        title.cost_usd = Some(0.25);
        turns.push(title);
        let outcome = rebuilt(crate::session::outcome_of("claude-code", "s1", &turns));
        let cost = outcome.cost_usd.expect("costed");
        assert!((cost - 0.27).abs() < 1e-9, "{cost}");

        let mut uncosted = two_turns();
        for turn in &mut uncosted {
            turn.cost_usd = None;
        }
        let outcome = rebuilt(crate::session::outcome_of("claude-code", "s1", &uncosted));
        assert_eq!(outcome.cost_usd, None, "no cost is not a cost of zero");
    }

    #[test]
    fn a_rebuild_that_cannot_succeed_is_refused_with_its_reason() {
        let mut turns = two_turns();
        turns[0].transport = "vertex".into();
        match crate::session::outcome_of("claude-code", "s1", &turns) {
            crate::store::SessionOutcome::Refused(reason) => {
                assert!(reason.contains("vertex"), "{reason}")
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// The document is read by code written against `model.ts`. These are its
    /// spellings, and a serde attribute that drifted would break every reader
    /// without failing anything here.
    #[test]
    fn the_document_is_spelled_the_way_its_readers_expect() {
        let session = rebuild("claude-code", "s1", &two_turns()).unwrap();
        let doc = serde_json::to_value(&session).unwrap();
        assert_eq!(doc["sessionId"], "s1");
        assert_eq!(doc["events"][0]["kind"], "user");
        assert_eq!(doc["events"][0]["isSidechain"], false);
        assert_eq!(doc["events"][0]["requestId"], "r0");
        assert_eq!(doc["events"][1]["usage"]["cacheCreate1h"], 50);
        assert_eq!(doc["events"][1]["costUsd"], 0.01);
        assert_eq!(doc["events"][1]["blocks"][2]["type"], "tool_use");
        assert_eq!(doc["events"][2]["blocks"][0]["toolUseId"], "tu_1");
        assert_eq!(doc["toolCalls"][0]["action"], "file_read");
        assert_eq!(doc["toolCalls"][0]["result"]["isError"], false);
        assert_eq!(doc["raw"]["contentHash"], session.raw.content_hash.as_str());
    }

    #[test]
    fn an_antigravity_session_rebuilds_from_gemini_turns_unwraps_user_requests_maps_tools_and_links_subagents(
    ) {
        let sys_root = json!({
            "parts": [{
                "text": "<user_information>\nActive Workspaces:\n- /Users/b/router\nCommand Working Directory: /Users/b/router\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: root-conv\n</user_information>"
            }]
        });
        let user_0 = json!({
            "role": "user",
            "parts": [{
                "text": "<USER_REQUEST>\nRead the ops skill, update steps, edit src/lib.rs, and spawn a subagent.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-07T11:23:05+05:30.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel Selection changed.\n</USER_SETTINGS_CHANGE>"
            }]
        });
        let model_0_parts = json!([
            {"thought": true, "text": "Let me read the skill and edit the file."},
            {"functionCall": {"name": "read_file", "args": {"Path": "/Users/b/.gemini/config/skills/ops/SKILL.md"}}},
            {"functionCall": {"name": "update_steps", "args": {"steps": [{"title": "Edit lib.rs", "status": "in_progress"}]}}},
            {"functionCall": {"name": "edit_file", "args": {"Path": "/Users/b/router/src/lib.rs", "Target": "old()", "Replacement": "new()"}}},
            {"functionCall": {"name": "run_command", "args": {"CommandLine": "cargo test", "WaitMsBeforeAsync": 5000, "toolSummary": "Run tests"}}},
            {"functionCall": {"name": "invoke_subagent", "args": {"TypeName": "research", "Role": "Repo Auditor", "Prompt": "Audit crates/"}}}
        ]);

        let t0 = Turn {
            id: "req_0".into(),
            received_at_ms: T0,
            duration_ms: 500,
            status: 200,
            path: "/v1beta/models/gemini/gemini-4-carbon:streamGenerateContent".into(),
            inbound_protocol: "gemini_generate_content".into(),
            wire: "gemini_generate_content".into(),
            transport: "http".into(),
            provider_id: "gemini".into(),
            model_upstream: "gemini-4-carbon".into(),
            turn_kind: Some("user".into()),
            request_headers: json!({"x-tuneloop-repo": "tuneloop/router"}),
            request_body: Bytes::from(
                json!({"systemInstruction": sys_root, "contents": [user_0]}).to_string(),
            ),
            response_body: Bytes::from(format!(
                "data: {}\n\n",
                json!({
                    "candidates": [{"content": {"role": "model", "parts": model_0_parts}, "finishReason": "STOP"}],
                    "modelVersion": "gemini-4-carbon",
                    "usageMetadata": {"promptTokenCount": 500, "candidatesTokenCount": 80, "totalTokenCount": 580}
                })
            )),
            cost_usd: Some(0.02),
            ..Default::default()
        };

        // Subagent turn running on its own `agent_id`
        let sub_turn = Turn {
            id: "req_sub_0".into(),
            agent_id: Some("child-conv-1".into()),
            received_at_ms: T0 + 600,
            duration_ms: 300,
            status: 200,
            path: "/v1beta/models/gemini/gemini-4-flash:streamGenerateContent".into(),
            inbound_protocol: "gemini_generate_content".into(),
            wire: "gemini_generate_content".into(),
            transport: "http".into(),
            provider_id: "gemini".into(),
            model_upstream: "gemini-4-flash".into(),
            turn_kind: Some("subagent".into()),
            request_body: Bytes::from(
                json!({
                    "systemInstruction": {
                        "parts": [{"text": "<user_information>\nCommand Working Directory: /Users/b/router\nApp Data Directory: /Users/b/.gemini/antigravity-cli\nConversation ID: child-conv-1\n</user_information>"}]
                    },
                    "contents": [{
                        "role": "user",
                        "parts": [{"text": "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T05:57:56Z sender=root-conv priority=MESSAGE_PRIORITY_HIGH content=Audit crates/\n</SYSTEM_MESSAGE>"}]
                    }]
                })
                .to_string(),
            ),
            response_body: Bytes::from(format!(
                "data: {}\n\n",
                json!({
                    "candidates": [{"content": {"role": "model", "parts": [{"text": "All crates look clean."}]}, "finishReason": "STOP"}],
                    "modelVersion": "gemini-4-flash"
                })
            )),
            cost_usd: Some(0.005),
            ..Default::default()
        };

        // Continuation turn on root returning all 5 tool responses
        let user_1 = json!({
            "role": "user",
            "parts": [
                {"functionResponse": {"name": "read_file", "response": {"output": "# Ops Skill"}}},
                {"functionResponse": {"name": "update_steps", "response": {"output": "OK"}}},
                {"functionResponse": {"name": "edit_file", "response": {"output": "Edited 1 hunk"}}},
                {"functionResponse": {"name": "run_command", "response": {"output": "test result: ok"}}},
                {"functionResponse": {"name": "invoke_subagent", "response": {"conversationId": "child-conv-1", "status": "launched"}}}
            ]
        });
        let t1 = Turn {
            id: "req_1".into(),
            received_at_ms: T0 + 1_000,
            duration_ms: 400,
            status: 200,
            path: "/v1beta/models/gemini/gemini-4-carbon:streamGenerateContent".into(),
            inbound_protocol: "gemini_generate_content".into(),
            wire: "gemini_generate_content".into(),
            transport: "http".into(),
            provider_id: "gemini".into(),
            model_upstream: "gemini-4-carbon".into(),
            turn_kind: Some("continuation".into()),
            request_body: Bytes::from(
                json!({
                    "systemInstruction": sys_root,
                    "contents": [
                        user_0,
                        {"role": "model", "parts": model_0_parts},
                        user_1
                    ]
                })
                .to_string(),
            ),
            response_body: Bytes::from(format!(
                "data: {}\n\n",
                json!({
                    "candidates": [{"content": {"role": "model", "parts": [{"text": "Done!"}]}, "finishReason": "STOP"}],
                    "modelVersion": "gemini-4-carbon"
                })
            )),
            cost_usd: Some(0.01),
            ..Default::default()
        };

        let outcome = rebuilt(crate::session::outcome_of(
            "antigravity",
            "root-conv",
            &[t0, sub_turn, t1],
        ));
        assert_eq!(outcome.provider, "google");
        assert_eq!(
            outcome.first_prompt.as_deref(),
            Some("Read the ops skill, update steps, edit src/lib.rs, and spawn a subagent."),
            "ADDITIONAL_METADATA and USER_SETTINGS_CHANGE stripped from first_prompt"
        );
        assert_eq!(outcome.n_tool_calls, 5);

        let mut raw_json = String::new();
        std::io::Read::read_to_string(
            &mut flate2::read::GzDecoder::new(&outcome.gz[..]),
            &mut raw_json,
        )
        .unwrap();
        let session: Session = serde_json::from_str(&raw_json).unwrap();
        assert_eq!(session.project.repo.as_deref(), Some("tuneloop/router"));
        assert_eq!(
            session
                .git
                .as_ref()
                .and_then(|g| g.start.as_ref())
                .and_then(|s| s.cwd.as_deref()),
            Some("/Users/b/router")
        );

        let actions: Vec<CanonicalAction> = session.tool_calls.iter().map(|c| c.action).collect();
        assert_eq!(
            actions,
            vec![
                CanonicalAction::Skill,
                CanonicalAction::Todo,
                CanonicalAction::FileWrite,
                CanonicalAction::Shell,
                CanonicalAction::TaskSpawn,
            ]
        );
        assert_eq!(session.tool_calls[0].name, "ops");
        assert_eq!(
            session.tool_calls[2].target.paths.as_deref(),
            Some(&["/Users/b/router/src/lib.rs".to_string()][..])
        );
        assert_eq!(
            session.tool_calls[3].target.command.as_deref(),
            Some("cargo test")
        );

        let subagents = session.subagents.as_ref().expect("subagents");
        assert_eq!(subagents.len(), 1);
        assert_eq!(subagents[0].agent_id, "child-conv-1");
        assert_eq!(subagents[0].agent_type.as_deref(), Some("research"));
        assert_eq!(subagents[0].description.as_deref(), Some("Repo Auditor"));
        assert_eq!(
            subagents[0].tool_use_id.as_deref(),
            Some(session.tool_calls[4].id.as_str())
        );
    }
}
