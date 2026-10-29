//! What stored session documents say about their git state, read again with
//! this build's rules: how many sessions, events by source, and whether each
//! edit into a worktree is where the session started or an earlier event put
//! it.
//!
//! Reads `session_id<TAB>base64(gzipped document)` lines on stdin and prints
//! counts only. Documents stay in memory.
//!
//! ```text
//! psql … -At -F $'\t' -c "select session_id, translate(encode(gz,'base64'), E'\n', '')
//!   from session_blobs" | cargo run -p tuneloop-core --example session-git
//! ```

use std::collections::BTreeMap;
use std::io::{BufRead, Read};

use base64::Engine;
use tuneloop_core::session::document_git_state;
use tuneloop_core::session::model::{CanonicalAction, ContentBlock, Event, GitSource, Session};

fn main() {
    let mut sessions = 0;
    let mut unread = 0;
    let mut by_source: BTreeMap<String, usize> = BTreeMap::new();
    // Edits into a worktree: whether an earlier event said the session was
    // there, and if not, why not (by thread).
    let (mut worktree_edits, mut placed) = (0, 0);
    let mut unplaced: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("a line");
        let Some((_id, b64)) = line.split_once('\t') else {
            continue;
        };
        let Some(session) = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .ok()
            .and_then(|gz| {
                let mut json = String::new();
                flate2::read::GzDecoder::new(gz.as_slice())
                    .read_to_string(&mut json)
                    .ok()?;
                serde_json::from_str::<Session>(&json).ok()
            })
        else {
            unread += 1;
            continue;
        };
        sessions += 1;
        let git = document_git_state(&session).unwrap_or_default();
        for event in &git.events {
            let name = serde_json::to_value(event.source)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string();
            let detail = match (event.source, event.command.as_deref()) {
                (GitSource::GitWorktree, Some(c))
                    if c.starts_with("EnterWorktree") || c.starts_with("ExitWorktree") =>
                {
                    format!(
                        "{name} ({})",
                        c.split_whitespace().take(2).collect::<Vec<_>>().join(" ")
                    )
                }
                (GitSource::GitWorktree, _) => format!("{name} (git worktree)"),
                _ => name,
            };
            *by_source.entry(detail).or_default() += 1;
        }
        // Where each worktree is: where the session started (a document
        // rebuilt at version 4 or later says), and the events that created,
        // entered or moved into one.
        let started = session.project.cwd.clone().map(|cwd| ("", cwd));
        let known: Vec<(&str, String)> = started
            .into_iter()
            .chain(
                git.events
                    .iter()
                    .filter(|e| {
                        matches!(
                            e.source,
                            GitSource::GitWorktree | GitSource::WorkingDirectory
                        )
                    })
                    .filter_map(|e| Some((e.ts.as_deref().unwrap_or(""), e.path.clone()?))),
            )
            .collect();
        let subagent_calls: Vec<&str> = session
            .events
            .iter()
            .filter_map(|event| match event {
                Event::Assistant(reply) if reply.agent_id.is_some() => Some(reply),
                _ => None,
            })
            .flat_map(|reply| reply.blocks.iter())
            .filter_map(|block| match block {
                ContentBlock::ToolUse { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        // Each thread's first path, from any call: where it was working before it moved.
        let thread_of = |id: &str| {
            if subagent_calls.contains(&id) {
                "subagent"
            } else {
                "main"
            }
        };
        let agents: std::collections::HashMap<&str, Option<String>> = session
            .events
            .iter()
            .filter_map(|event| match event {
                Event::Assistant(reply) => Some(reply),
                _ => None,
            })
            .flat_map(|reply| {
                reply.blocks.iter().filter_map(move |block| match block {
                    ContentBlock::ToolUse { id, .. } => Some((id.as_str(), reply.agent_id.clone())),
                    _ => None,
                })
            })
            .collect();
        let agent_of_call = |id: &str| agents.get(id).cloned();
        let mut first_path: BTreeMap<Option<String>, String> = BTreeMap::new();
        for call in &session.tool_calls {
            if let Some(path) = call
                .target
                .paths
                .iter()
                .flatten()
                .find(|p| p.starts_with('/'))
            {
                first_path
                    .entry(agent_of_call(&call.id).flatten())
                    .or_insert_with(|| path.clone());
            }
        }
        let mut seen: std::collections::HashSet<String> = Default::default();
        for call in session
            .tool_calls
            .iter()
            .filter(|c| c.action == CanonicalAction::FileWrite && c.result.ok)
        {
            for path in call.target.paths.iter().flatten() {
                let Some(root) = worktree_root(path) else {
                    continue;
                };
                worktree_edits += 1;
                let at = call.ts.as_deref().unwrap_or("");
                let here = |p: &str| root.starts_with(p) || p.starts_with(&root);
                if known.iter().any(|(ts, p)| *ts <= at && here(p)) {
                    placed += 1;
                    continue;
                }
                let thread = thread_of(call.id.as_str());
                let why = if known.iter().any(|(_, p)| here(p)) {
                    "an event for its worktree only later"
                } else {
                    "no event for its worktree"
                };
                let began_there = first_path
                    .get(&agent_of_call(&call.id).flatten())
                    .is_some_and(|p| p.starts_with(&root));
                let began = if began_there {
                    "thread's first path already there"
                } else {
                    "thread began elsewhere"
                };
                let key = format!("{thread}, {why}, {began}");
                let entry = unplaced.entry(key.clone()).or_default();
                entry.0 += 1;
                if seen.insert(key) {
                    entry.1 += 1;
                }
            }
        }
    }
    println!("sessions read: {sessions} (unreadable: {unread})");
    for (source, n) in &by_source {
        println!("  {source}: {n}");
    }
    println!("edits inside a worktree: {worktree_edits}; placed by an earlier event: {placed}");
    for (why, (edits, sessions)) in &unplaced {
        println!("  not placed: {why}: {edits} edits in {sessions} sessions");
    }
}

/// The worktree a path is in, by Claude Code's layout
/// (`<repo>/.claude/worktrees/<name>`), when it is one.
fn worktree_root(path: &str) -> Option<String> {
    if let Some(at) = path.find("/.claude/worktrees/") {
        let rest = &path[at + "/.claude/worktrees/".len()..];
        let name = rest.split('/').next()?;
        return Some(format!("{}/.claude/worktrees/{name}", &path[..at]));
    }
    None
}
