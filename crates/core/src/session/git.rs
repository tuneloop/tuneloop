//! What a session says about its git state, read off the wire: the checkout
//! it started in, and each point along the way that fixed or moved one
//! (docs/session-analytics.md, E7).
//!
//! The rebuild records it in the document's `git` section (`GitState`). It is
//! evidence, not resolution: a short hash stays short and a remote stays a
//! URL, because resolving them needs the organization's repo mirror, which
//! only task mining has.
//!
//! - **Headers**, on a turn's opening request: Codex's
//!   `x-codex-turn-metadata.workspaces` (each checkout's path, remote, full
//!   HEAD and whether it has changes) and the documented `x-tuneloop-repo`,
//!   `x-tuneloop-commit` and `x-tuneloop-branch` any client may send.
//! - **The prompt**, for the working directory: Claude Code's `Primary
//!   working directory:`, opencode's `Working directory:`, pi's `Current
//!   working directory:`, Codex's `<environment_context>`.
//! - **Claude Code's git status block**, in its first user message, which
//!   every request re-sends: branch, main branch, dirty files, recent commits.
//! - **Shell commands and their output**, as events only, never the start: a
//!   commit made, a branch switched to, HEAD moved (pull, merge, rebase,
//!   reset, stash, cherry-pick, revert), HEAD read (`git rev-parse HEAD`
//!   alone), a remote shown or pushed to, files restored, a worktree added or
//!   removed. Where a command ran comes from a leading `cd <path> &&`, `git -C
//!   <path>` or the agent's `workdir`. Codex's commands arrive wrapped in its
//!   `exec` envelope and are not read: its header gives HEAD on every turn.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use super::model::{GitEvent, GitSource, GitStart};

/// A pattern compiled once.
fn pattern(cell: &'static OnceLock<Regex>, source: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(source).expect("a literal pattern"))
}

/// A commit hash: full, or short as git abbreviates it.
fn is_hash(text: &str) -> bool {
    (7..=40).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A header's value, whatever the case its name was captured in.
fn header<'a>(headers: &'a Value, name: &str) -> Option<&'a str> {
    let map = headers.as_object()?;
    map.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .and_then(|(_, value)| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// A checkout as a header describes it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Checkout {
    pub path: Option<String>,
    pub remote: Option<String>,
    pub commit: Option<String>,
    pub branch: Option<String>,
    pub dirty: Option<bool>,
}

/// Each checkout in Codex's turn header.
pub fn codex_workspaces(headers: &Value) -> Vec<Checkout> {
    let Some(raw) = header(headers, "x-codex-turn-metadata") else {
        return Vec::new();
    };
    // Capture once cut header values at 1024 characters, and Codex's runs
    // longer: such a header does not parse, but the workspaces object comes
    // early and is often whole before the cut.
    let workspaces = match serde_json::from_str::<Value>(raw) {
        Ok(metadata) => metadata.get("workspaces").cloned(),
        Err(_) => raw.find("\"workspaces\":").and_then(|at| {
            let rest = &raw[at + "\"workspaces\":".len()..];
            serde_json::Deserializer::from_str(rest)
                .into_iter::<Value>()
                .next()
                .and_then(Result::ok)
        }),
    };
    let Some(workspaces) = workspaces.as_ref().and_then(Value::as_object) else {
        return Vec::new();
    };
    workspaces
        .iter()
        .map(|(path, workspace)| {
            let remotes = workspace
                .get("associated_remote_urls")
                .and_then(Value::as_object);
            let remote = remotes.and_then(|r| {
                r.get("origin")
                    .or_else(|| r.values().next())
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
            Checkout {
                path: Some(path.clone()),
                remote,
                commit: workspace
                    .get("latest_git_commit_hash")
                    .and_then(Value::as_str)
                    .filter(|c| is_hash(c))
                    .map(str::to_string),
                branch: None,
                dirty: workspace.get("has_changes").and_then(Value::as_bool),
            }
        })
        .collect()
}

/// What a client declared with the documented headers, if it sent any.
pub fn declared(headers: &Value) -> Option<Checkout> {
    let checkout = Checkout {
        path: None,
        remote: header(headers, "x-tuneloop-repo").map(str::to_string),
        commit: header(headers, "x-tuneloop-commit")
            .filter(|c| is_hash(c))
            .map(str::to_string),
        branch: header(headers, "x-tuneloop-branch")
            .filter(|b| !b.contains(char::is_whitespace))
            .map(str::to_string),
        dirty: None,
    };
    (checkout != Checkout::default()).then_some(checkout)
}

/// The working directory an agent's system prompt names.
pub fn working_directory(text: &str) -> Option<String> {
    static LINE: OnceLock<Regex> = OnceLock::new();
    // At the start of a line, as each agent lays out its environment: a
    // sentence mentioning "the current working directory" is not one.
    pattern(
        &LINE,
        r"(?m)^[ \t]*(?:-[ \t]*)?(?:Primary working directory|Working directory|Current working directory):[ \t]*(\S[^\n]*?)[ \t]*$",
    )
    .captures(text)
    .map(|c| c[1].to_string())
}

/// The working directory a request's prompt names: Messages' `system`,
/// Responses' `instructions`, a system or developer message in its history,
/// or Codex's `<environment_context>`, which comes as a user-role message.
pub fn prompt_working_directory(body: &Value) -> Option<String> {
    fn texts<'a>(value: Option<&'a Value>, out: &mut Vec<&'a str>) {
        match value {
            Some(Value::String(text)) => out.push(text),
            Some(Value::Array(parts)) => {
                for part in parts {
                    match part {
                        Value::String(text) => out.push(text),
                        other => out.extend(other.get("text").and_then(Value::as_str)),
                    }
                }
            }
            _ => {}
        }
    }
    let mut prompt = Vec::new();
    let mut asked = Vec::new();
    texts(body.get("system"), &mut prompt);
    texts(body.get("instructions"), &mut prompt);
    for list in ["messages", "input"] {
        for item in body
            .get(list)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            match item.get("role").and_then(Value::as_str) {
                Some("system" | "developer") => texts(item.get("content"), &mut prompt),
                Some("user") => texts(item.get("content"), &mut asked),
                _ => {}
            }
        }
    }
    prompt
        .into_iter()
        .find_map(working_directory)
        .or_else(|| asked.into_iter().find_map(codex_environment_cwd))
}

/// The `<cwd>` in Codex's `<environment_context>`: a user-role message of its
/// own, which a person's text is not.
fn codex_environment_cwd(text: &str) -> Option<String> {
    static CWD: OnceLock<Regex> = OnceLock::new();
    if !text.trim_start().starts_with("<environment_context>") {
        return None;
    }
    pattern(&CWD, r"<cwd>([^<\n]+)</cwd>")
        .captures(text)
        .map(|c| c[1].trim().to_string())
}

/// Where the session started, from what the agent declared, best first: a
/// client's own headers; Codex's header, at the checkout the session runs
/// in; Claude Code's git status block; the working directory alone. What its
/// commands showed is not used: it may be another checkout's or another
/// thread's, and mining resolves it against the repo mirror, where it can be
/// checked.
pub fn start_of(
    events: &[GitEvent],
    block: Option<&GitStatusBlock>,
    cwd: Option<&str>,
) -> Option<GitStart> {
    let start = |source: GitSource, event: Option<&GitEvent>| GitStart {
        source,
        cwd: event
            .and_then(|e| e.path.clone())
            .or_else(|| cwd.map(str::to_string)),
        remote: event.and_then(|e| e.remote.clone()),
        branch: event.and_then(|e| e.branch.clone()),
        commit: event.and_then(|e| e.commit.clone()),
        dirty: event.and_then(|e| e.dirty),
        dirty_files: Vec::new(),
    };

    if let Some(declared) = events
        .iter()
        .find(|e| e.source == GitSource::TuneloopHeader)
    {
        return Some(start(GitSource::TuneloopHeader, Some(declared)));
    }
    // Of the first header's checkouts, the one the working directory is in:
    // the deepest, when one holds another (a worktree inside its repo).
    let codex: Vec<&GitEvent> = events
        .iter()
        .filter(|e| e.source == GitSource::CodexHeader)
        .collect();
    if let Some(first) = codex.first() {
        let home = codex
            .iter()
            .take_while(|e| e.request_id == first.request_id)
            .filter(|e| match (cwd, e.path.as_deref()) {
                (Some(cwd), Some(path)) => inside(cwd, path),
                _ => false,
            })
            .max_by_key(|e| e.path.as_ref().map_or(0, String::len))
            .unwrap_or(first);
        return Some(start(GitSource::CodexHeader, Some(home)));
    }
    if let Some(block) = block {
        return Some(GitStart {
            branch: block.branch.clone(),
            commit: block.commit.clone(),
            dirty: Some(!block.dirty_files.is_empty()),
            dirty_files: block.dirty_files.clone(),
            ..start(GitSource::ClaudeCodeGitStatus, None)
        });
    }
    cwd.map(|_| start(GitSource::WorkingDirectory, None))
}

/// Whether `path` is `dir` or inside it.
fn inside(path: &str, dir: &str) -> bool {
    let dir = dir.trim_end_matches('/');
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Claude Code's git status block, as it shows it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GitStatusBlock {
    pub branch: Option<String>,
    pub main_branch: Option<String>,
    /// The newest of its recent commits: HEAD, short.
    pub commit: Option<String>,
    /// The paths its status lists: uncommitted work.
    pub dirty_files: Vec<String>,
}

/// The git status block in a user message, if it has one.
pub fn git_status_block(text: &str) -> Option<GitStatusBlock> {
    static BRANCH: OnceLock<Regex> = OnceLock::new();
    static MAIN: OnceLock<Regex> = OnceLock::new();
    static STATUS: OnceLock<Regex> = OnceLock::new();
    static RECENT: OnceLock<Regex> = OnceLock::new();
    let branch = pattern(&BRANCH, r"(?m)^Current branch:[ \t]*(\S+)")
        .captures(text)
        .map(|c| c[1].to_string());
    let commit = pattern(&RECENT, r"(?m)^Recent commits:\n([0-9a-f]{7,40})\b")
        .captures(text)
        .map(|c| c[1].to_string());
    if branch.is_none() && commit.is_none() {
        return None;
    }
    let main_branch = pattern(&MAIN, r"(?m)^Main branch[^:\n]*:[ \t]*(\S+)")
        .captures(text)
        .map(|c| c[1].to_string());
    // `git status --short`: a status code, then the path; a rename's new name
    // after its arrow.
    let dirty_files = pattern(&STATUS, r"(?m)^Status:\n((?:[^\n]+\n?)*)")
        .captures(text)
        .map(|c| {
            c[1].lines()
                .filter_map(|line| {
                    let (code, path) = line.trim().split_once(' ')?;
                    let code_ok = (1..=2).contains(&code.len())
                        && code.chars().all(|ch| "MADRCU?!T".contains(ch));
                    code_ok.then(|| {
                        let path = path.trim();
                        path.rsplit_once(" -> ")
                            .map_or(path, |(_, new)| new)
                            .to_string()
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(GitStatusBlock {
        branch,
        main_branch,
        commit,
        dirty_files,
    })
}

/// What a shell command and its output say about the repo's state: what
/// changed it (a commit, a switch, a move, files restored, a worktree), and
/// the remote. `workdir` is where the agent says the command runs, when it
/// says (opencode's and Codex's `workdir`); a `cd` or `git -C` in the command
/// moves it, and a relative path is resolved against it. The caller fills in
/// when and in which call.
///
/// A line of output is read for a command only when no other command in the
/// line may have printed one like it: the output is one text, and which
/// command printed what is not known. A commit or move whose line can't be
/// placed is still a move, to a commit not known.
pub fn command_events(command: &str, output: &str, workdir: Option<&str>) -> Vec<GitEvent> {
    let calls = git_calls(command, workdir);
    let mut events = Vec::new();
    for (i, call) in calls.iter().enumerate() {
        // `add … || add …` of one worktree makes it once: one printer.
        let target = |c: &GitCall| c.worktree().map(|w| w.target);
        let alone = |line: Line| {
            !calls.iter().enumerate().any(|(j, other)| {
                j != i
                    && !(target(call).is_some() && target(call) == target(other))
                    && other.prints().contains(&line)
            })
        };
        let read = |line: Line| alone(line).then_some(output);
        let event = |source: GitSource| GitEvent {
            source,
            ts: None,
            request_id: None,
            tool_use_id: None,
            agent_id: None,
            path: call.path.clone(),
            remote: None,
            branch: None,
            commit: None,
            dirty: None,
            command: None,
            paths: Vec::new(),
        };
        // HEAD moved, to where `commit` says when it can.
        let moved = |commit: Option<String>| GitEvent {
            commit,
            command: Some(call.text.clone()),
            ..event(GitSource::GitMove)
        };
        let args = &call.args;
        match call.sub.as_str() {
            "commit" => match read(Line::Commit) {
                Some(output) => {
                    if let Some((branch, commit)) = made_commit(output) {
                        events.push(GitEvent {
                            branch: Some(branch),
                            commit: Some(commit),
                            ..event(GitSource::GitCommit)
                        });
                    }
                }
                None if made_commit(output).is_some() => events.push(moved(None)),
                None => {}
            },
            "checkout" | "switch" => {
                if let Some(at) = args.iter().position(|a| a == "--") {
                    events.push(GitEvent {
                        command: Some(call.text.clone()),
                        paths: args[at + 1..].to_vec(),
                        ..event(GitSource::GitRestore)
                    });
                } else if let Some(branch) = read(Line::Switched).and_then(switched_to) {
                    events.push(GitEvent {
                        branch: Some(branch),
                        ..event(GitSource::GitBranch)
                    });
                } else if let Some(commit) = read(Line::HeadAt).and_then(head_is_now_at) {
                    events.push(moved(Some(commit)));
                } else if switched_to(output).is_some() || head_is_now_at(output).is_some() {
                    events.push(moved(None));
                }
            }
            "restore" => {
                // Only unstaging leaves the files as they were.
                let staged_only = args.iter().any(|a| a == "--staged" || a == "-S")
                    && !args.iter().any(|a| a == "--worktree" || a == "-W");
                let paths: Vec<String> = args
                    .iter()
                    .filter(|a| !a.starts_with('-'))
                    .cloned()
                    .collect();
                if !staged_only && !paths.is_empty() {
                    events.push(GitEvent {
                        command: Some(call.text.clone()),
                        paths,
                        ..event(GitSource::GitRestore)
                    });
                }
            }
            // HEAD read: only as the whole output, a full hash and nothing
            // else, which no other command printed.
            "rev-parse" if matches!(&args[..], [head] if head == "HEAD") => {
                let hash = output.trim();
                if hash.len() == 40 && is_hash(hash) {
                    events.push(GitEvent {
                        commit: Some(hash.to_string()),
                        ..event(GitSource::GitRevParse)
                    });
                }
            }
            "pull" | "merge" | "rebase" | "reset" | "stash" | "cherry-pick" | "revert" | "am" => {
                if read(Line::UpToDate).is_some_and(up_to_date) {
                    continue;
                }
                let commit = read(Line::Updating)
                    .and_then(updated_to)
                    .or_else(|| read(Line::HeadAt).and_then(head_is_now_at));
                events.push(moved(commit));
            }
            "remote" => {
                if let Some(remote) = read(Line::Remote).and_then(listed_remote) {
                    events.push(GitEvent {
                        remote: Some(remote),
                        ..event(GitSource::GitRemote)
                    });
                }
            }
            "push" => {
                if let Some(remote) = read(Line::Pushed).and_then(pushed_to) {
                    events.push(GitEvent {
                        remote: Some(remote),
                        ..event(GitSource::GitRemote)
                    });
                }
            }
            "worktree" => {
                let Some(worktree) = call.worktree() else {
                    continue;
                };
                let mut branch = worktree.branch;
                let mut commit = None;
                if worktree.add {
                    // Made only once git checked it out: it prints that it is
                    // preparing one before it looks at the destination.
                    let Some(at) = read(Line::HeadAt).and_then(head_is_now_at) else {
                        continue;
                    };
                    let again = events.iter().any(|e| {
                        e.source == GitSource::GitWorktree
                            && e.path.as_deref() == Some(worktree.target.as_str())
                    });
                    if again {
                        continue;
                    }
                    branch = read(Line::Prepared).and_then(prepared_branch).or(branch);
                    commit = Some(at);
                }
                events.push(GitEvent {
                    path: Some(worktree.target),
                    branch,
                    commit,
                    command: Some(call.text.clone()),
                    ..event(GitSource::GitWorktree)
                });
            }
            _ => {}
        }
    }
    events
}

/// A git command in a command line, and where it ran.
struct GitCall {
    path: Option<String>,
    sub: String,
    args: Vec<String>,
    /// The command as written.
    text: String,
}

/// `git worktree add` or `remove`: its path, resolved, and a new branch's name.
struct WorktreeArgs {
    add: bool,
    target: String,
    branch: Option<String>,
}

impl GitCall {
    fn worktree(&self) -> Option<WorktreeArgs> {
        if self.sub != "worktree" {
            return None;
        }
        let (action, args) = self.args.split_first()?;
        if action != "add" && action != "remove" {
            return None;
        }
        let mut branch = None;
        let mut positional = Vec::new();
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "-b" | "-B" => {
                    branch = args.get(i + 1).cloned();
                    i += 2;
                }
                a if a.starts_with('-') => i += 1,
                a => {
                    positional.push(a);
                    i += 1;
                }
            }
        }
        let target = positional.first()?;
        // Relative to where the command ran, when that is known.
        Some(WorktreeArgs {
            add: action == "add",
            target: resolve(self.path.as_deref(), target).unwrap_or_else(|| target.to_string()),
            branch,
        })
    }

    /// The lines read for evidence that this command may print. Generous:
    /// counting one it never prints loses another command's evidence, and
    /// missing one misplaces it.
    fn prints(&self) -> &'static [Line] {
        use Line::*;
        match self.sub.as_str() {
            "commit" => &[Commit],
            "checkout" | "switch" if !self.args.iter().any(|a| a == "--") => &[Switched, HeadAt],
            "worktree" if self.args.first().map(String::as_str) == Some("add") => {
                &[Prepared, HeadAt]
            }
            "pull" | "merge" | "rebase" => &[Commit, Switched, HeadAt, Updating, UpToDate],
            "reset" | "stash" | "cherry-pick" | "revert" | "am" => &[Commit, HeadAt],
            "remote" => &[Remote],
            "push" => &[Pushed],
            _ => &[],
        }
    }
}

/// The kinds of line read from git's output.
#[derive(Clone, Copy, PartialEq)]
enum Line {
    /// `[branch abc1234] message`: a commit made.
    Commit,
    /// `Switched to branch 'x'`.
    Switched,
    /// `HEAD is now at abc1234 …`.
    HeadAt,
    /// A fast-forward's `Updating abc1234..def5678`.
    Updating,
    /// `Already up to date`.
    UpToDate,
    /// `Preparing worktree (new branch 'x')`.
    Prepared,
    /// A remote's listing or URL.
    Remote,
    /// A push's `To <url>`.
    Pushed,
}

/// Each git command a command line runs, and where: the agent's workdir,
/// moved by a `cd` before it or its own `-C`.
fn git_calls(command: &str, workdir: Option<&str>) -> Vec<GitCall> {
    let mut calls = Vec::new();
    let mut dir: Option<String> = workdir.map(str::to_string);
    for segment in segments(command) {
        let words = words(&segment);
        let Some(first) = words.first() else { continue };
        if first == "cd" {
            dir = words.get(1).and_then(|to| resolve(dir.as_deref(), to));
            continue;
        }
        // `VAR=value git …`
        let start = words
            .iter()
            .position(|w| !w.contains('=') || w.starts_with('-'));
        let Some(start) = start.filter(|&i| words[i] == "git") else {
            continue;
        };
        let mut rest = &words[start + 1..];
        let mut path = dir.clone();
        // Options before the subcommand: `-C <path>`, `-c <k=v>`, `--no-pager`.
        while let Some(option) = rest.first() {
            match option.as_str() {
                "-C" => {
                    path = rest.get(1).and_then(|to| resolve(path.as_deref(), to));
                    rest = rest.get(2..).unwrap_or_default();
                }
                "-c" => rest = rest.get(2..).unwrap_or_default(),
                o if o.starts_with('-') => rest = &rest[1..],
                _ => break,
            }
        }
        let Some((sub, args)) = rest.split_first() else {
            continue;
        };
        calls.push(GitCall {
            path,
            sub: sub.clone(),
            args: args.to_vec(),
            text: segment.trim().to_string(),
        });
    }
    calls
}

/// A Claude Code worktree tool's result: `EnterWorktree` creating one, or
/// `ExitWorktree` leaving one.
pub fn claude_code_worktree(tool: &str, output: &str) -> Option<GitEvent> {
    static CREATED: OnceLock<Regex> = OnceLock::new();
    static EXITED: OnceLock<Regex> = OnceLock::new();
    let (path, branch, command) = match tool {
        "EnterWorktree" => {
            let found = pattern(
                &CREATED,
                r"Created worktree at (\S+?) on branch (\S+?)\.(?:\s|$)",
            )
            .captures(output)?;
            (
                found[1].to_string(),
                Some(found[2].to_string()),
                "EnterWorktree",
            )
        }
        "ExitWorktree" => {
            let found = pattern(
                &EXITED,
                r"Exited (and removed )?worktree at (\S+?)\.(?:\s|$)",
            )
            .captures(output)?;
            let command = if found.get(1).is_some() {
                "ExitWorktree remove"
            } else {
                "ExitWorktree"
            };
            (found[2].to_string(), None, command)
        }
        _ => return None,
    };
    Some(GitEvent {
        source: GitSource::GitWorktree,
        ts: None,
        request_id: None,
        tool_use_id: None,
        agent_id: None,
        path: Some(path),
        remote: None,
        branch,
        commit: None,
        dirty: None,
        command: Some(command.to_string()),
        paths: Vec::new(),
    })
}

/// Each working directory Claude Code announces in a text: its `#
/// Environment update` after a worktree was entered or left, or after `cd`.
pub fn working_directory_updates(text: &str) -> Vec<String> {
    static UPDATE: OnceLock<Regex> = OnceLock::new();
    if !text.contains("# Environment update") {
        return Vec::new();
    }
    pattern(
        &UPDATE,
        r"(?m)^[ \t]*-[ \t]*Primary working directory:[ \t]*(\S+)",
    )
    .captures_iter(text)
    .map(|c| c[1].to_string())
    .collect()
}

/// The branch `git worktree add` says it checked out: `Preparing worktree (new
/// branch 'x')` or `(checking out 'x')`.
fn prepared_branch(output: &str) -> Option<String> {
    static PREPARED: OnceLock<Regex> = OnceLock::new();
    pattern(
        &PREPARED,
        r"Preparing worktree \((?:new branch|checking out) '([^']+)'\)",
    )
    .captures(output)
    .map(|c| c[1].to_string())
}

/// `to` from `from`: as it is when absolute, joined and tidied when relative
/// to a directory that is known, and unknown otherwise (`cd -`, `cd ~`, a
/// relative path with nothing to resolve it against).
fn resolve(from: Option<&str>, to: &str) -> Option<String> {
    let joined = if to.starts_with('/') {
        to.to_string()
    } else if to == "-" || to.starts_with('~') || to.starts_with('$') {
        return None;
    } else {
        format!("{}/{to}", from?)
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    Some(format!("/{}", parts.join("/")))
}

/// `[branch abc1234] message`, or `[branch (root-commit) abc1234]`.
fn made_commit(output: &str) -> Option<(String, String)> {
    static MADE: OnceLock<Regex> = OnceLock::new();
    pattern(
        &MADE,
        r"(?m)^\[([^\]\s]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]",
    )
    .captures(output)
    .map(|c| (c[1].to_string(), c[2].to_string()))
}

fn switched_to(output: &str) -> Option<String> {
    static SWITCHED: OnceLock<Regex> = OnceLock::new();
    pattern(&SWITCHED, r"Switched to (?:a new )?branch '([^']+)'")
        .captures(output)
        .map(|c| c[1].to_string())
}

/// A pull or merge that changed nothing.
fn up_to_date(output: &str) -> bool {
    output.contains("Already up to date")
        || (output.contains("Current branch") && output.contains("is up to date"))
}

fn head_is_now_at(output: &str) -> Option<String> {
    static AT: OnceLock<Regex> = OnceLock::new();
    pattern(&AT, r"HEAD is now at ([0-9a-f]{7,40})\b")
        .captures(output)
        .map(|c| c[1].to_string())
}

/// A fast-forward's `Updating abc1234..def5678`: where it went.
fn updated_to(output: &str) -> Option<String> {
    static UPDATING: OnceLock<Regex> = OnceLock::new();
    pattern(
        &UPDATING,
        r"(?m)^Updating [0-9a-f]{7,40}\.\.([0-9a-f]{7,40})\b",
    )
    .captures(output)
    .map(|c| c[1].to_string())
}

/// `<name>\t<url> (fetch)` from `git remote -v`, origin's first, or the URL
/// alone that `git remote get-url` prints.
fn listed_remote(output: &str) -> Option<String> {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let fetch = |name: Option<&str>| {
        lines.iter().find_map(|line| {
            let mut parts = line.split_whitespace();
            let (remote, url, kind) = (parts.next()?, parts.next()?, parts.next()?);
            (kind == "(fetch)" && name.is_none_or(|n| n == remote)).then(|| url.to_string())
        })
    };
    fetch(Some("origin"))
        .or_else(|| fetch(None))
        .or_else(|| match lines[..] {
            [only] if !only.contains(char::is_whitespace) => Some(only.to_string()),
            _ => None,
        })
}

/// A push's `To <url>`.
fn pushed_to(output: &str) -> Option<String> {
    static TO: OnceLock<Regex> = OnceLock::new();
    pattern(&TO, r"(?m)^To (\S+)")
        .captures(output)
        .map(|c| c[1].to_string())
}

/// A command line split into the commands it runs: at `&&`, `||`, `;`, `|`
/// and newlines outside quotes.
fn segments(command: &str) -> Vec<String> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some(q) => {
                current.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    current.push(c);
                }
                ';' | '\n' => out.push(std::mem::take(&mut current)),
                '&' | '|' if chars.get(i + 1) == Some(&c) => {
                    out.push(std::mem::take(&mut current));
                    i += 1;
                }
                '|' => out.push(std::mem::take(&mut current)),
                _ => current.push(c),
            },
        }
        i += 1;
    }
    out.push(current);
    out.into_iter().filter(|s| !s.trim().is_empty()).collect()
}

/// A command's words, its quotes removed.
fn words(segment: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in segment.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => current.push(c),
            None if c == '\'' || c == '"' => {
                quote = Some(c);
                started = true;
            }
            None if c.is_whitespace() => {
                if started || !current.is_empty() {
                    out.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            None => current.push(c),
        }
    }
    if started || !current.is_empty() {
        out.push(current);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Codex 0.163's turn header, as captured (trimmed to what is read), with
    /// a worktree beside the main checkout.
    fn codex_headers() -> Value {
        let metadata = json!({
            "session_id": "01a165aa-e567-7773-a811-96b17ce6c000",
            "request_kind": "turn",
            "workspaces": {
                "/Users/bharathbhat/projects/tuneloop-router": {
                    "associated_remote_urls": {"origin": "git@github.com:tuneloop/tuneloop-router.git"},
                    "latest_git_commit_hash": "6c660405a4abadca6c6f4a9f5a77c6bad620b8e0",
                    "has_changes": true
                },
                "/Users/bharathbhat/projects/tuneloop-router/.codex/worktrees/fix": {
                    "associated_remote_urls": {"origin": "git@github.com:tuneloop/tuneloop-router.git"},
                    "latest_git_commit_hash": "f1c79c6ee3be07b24e04cf4ecf698f28e179d187",
                    "has_changes": false
                }
            }
        });
        json!({ "x-codex-turn-metadata": metadata.to_string(), "user-agent": "codex_cli_rs/0.163.0" })
    }

    #[test]
    fn codexs_header_names_each_checkout_with_its_remote_head_and_changes() {
        let mut got = codex_workspaces(&codex_headers());
        got.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(
            got,
            [
                Checkout {
                    path: Some("/Users/bharathbhat/projects/tuneloop-router".into()),
                    remote: Some("git@github.com:tuneloop/tuneloop-router.git".into()),
                    commit: Some("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0".into()),
                    branch: None,
                    dirty: Some(true),
                },
                Checkout {
                    path: Some(
                        "/Users/bharathbhat/projects/tuneloop-router/.codex/worktrees/fix".into()
                    ),
                    remote: Some("git@github.com:tuneloop/tuneloop-router.git".into()),
                    commit: Some("f1c79c6ee3be07b24e04cf4ecf698f28e179d187".into()),
                    branch: None,
                    dirty: Some(false),
                },
            ]
        );
        // A title call names no workspaces; a header that is not JSON says nothing.
        let none = json!({"x-codex-turn-metadata": json!({"workspaces": null}).to_string()});
        assert!(codex_workspaces(&none).is_empty());
        assert!(codex_workspaces(&json!({"x-codex-turn-metadata": "{not json"})).is_empty());
        assert!(codex_workspaces(&json!({})).is_empty());
    }

    #[test]
    fn a_client_may_declare_its_repo_commit_and_branch() {
        let headers = json!({
            "x-tuneloop-repo": "tuneloop/tuneloop-router",
            "x-tuneloop-commit": "6c660405a4abadca6c6f4a9f5a77c6bad620b8e0",
            "x-tuneloop-branch": "main",
        });
        assert_eq!(
            declared(&headers),
            Some(Checkout {
                path: None,
                remote: Some("tuneloop/tuneloop-router".into()),
                commit: Some("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0".into()),
                branch: Some("main".into()),
                dirty: None,
            })
        );
        assert_eq!(
            declared(&json!({"x-tuneloop-branch": "main"})).and_then(|c| c.branch),
            Some("main".into())
        );
        assert_eq!(declared(&json!({"x-tuneloop-commit": "not a hash"})), None);
        assert_eq!(declared(&json!({"user-agent": "x"})), None);
    }

    #[test]
    fn each_agents_system_prompt_names_its_working_directory() {
        let dir = Some("/Users/bharathbhat/projects/tuneloop-router".to_string());
        // Claude Code 2.1.311, opencode 1.18 and pi, as captured.
        let claude_code = " - Primary working directory: /Users/bharathbhat/projects/tuneloop-router\n - Is a git repository: true\n";
        let opencode = "<env>\n  Working directory: /Users/bharathbhat/projects/tuneloop-router\n  Workspace root folder: /Users/bharathbhat/projects/tuneloop-router\n  Is directory a git repo: yes\n</env>";
        let pi = "- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory\nCurrent working directory: /Users/bharathbhat/projects/tuneloop-router";
        for text in [claude_code, opencode, pi] {
            assert_eq!(working_directory(text), dir, "{text}");
        }
        assert_eq!(
            working_directory("resolve paths against the current working directory"),
            None
        );
    }

    /// Claude Code's block, as captured from a session through the gateway.
    const GIT_STATUS: &str = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# gitStatus\nThis is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.\n\nCurrent branch: main\n\nMain branch (you will usually use this for PRs): main\n\nGit user: Bharath Bhat\n\nStatus:\nM .claude.env.local\n?? docs/notes.md\n\nRecent commits:\n6c66040 Merge pull request #77 from tuneloop/overage-not-preferred\n3daf2d9 Merge pull request #76 from tuneloop/reset-times\n\nClaude Code attached this context automatically; it isn't part of the user's message.\n</system-reminder>";

    #[test]
    fn claude_codes_git_status_block_gives_its_branch_head_and_dirty_files() {
        assert_eq!(
            git_status_block(GIT_STATUS),
            Some(GitStatusBlock {
                branch: Some("main".into()),
                main_branch: Some("main".into()),
                commit: Some("6c66040".into()),
                dirty_files: vec![".claude.env.local".into(), "docs/notes.md".into()],
            })
        );
        let clean = GIT_STATUS.replace(
            "Status:\nM .claude.env.local\n?? docs/notes.md\n",
            "Status:\n(clean)\n",
        );
        assert_eq!(
            git_status_block(&clean).unwrap().dirty_files,
            Vec::<String>::new()
        );
        assert_eq!(git_status_block("fix the flaky test"), None);
    }

    #[test]
    fn a_requests_system_prompt_is_read_wherever_its_wire_puts_it() {
        let dir = Some("/Users/b/router".to_string());
        let messages = json!({"system": [{"type": "text", "text": "You are Claude Code."},
                                         {"type": "text", "text": " - Primary working directory: /Users/b/router\n"}],
                              "messages": []});
        let plain = json!({"system": "Current working directory: /Users/b/router", "messages": []});
        let in_history = json!({"messages": [{"role": "system", "content": "  Working directory: /Users/b/router"}]});
        let responses = json!({"instructions": "x", "input": [{"role": "developer",
                               "content": [{"type": "input_text", "text": "Current working directory: /Users/b/router"}]}]});
        // Codex 0.163: a user-role item of its own, as captured.
        let codex = json!({"instructions": "You are Codex.", "input": [{"type": "message", "role": "user",
                           "content": [{"type": "input_text", "text": "<environment_context>\n  <cwd>/Users/b/router</cwd>\n  <shell>zsh</shell>\n</environment_context>"}]}]});
        for body in [messages, plain, in_history, responses, codex] {
            assert_eq!(prompt_working_directory(&body), dir, "{body}");
        }
        let asked =
            json!({"messages": [{"role": "user", "content": "Current working directory: /tmp/x"}]});
        assert_eq!(
            prompt_working_directory(&asked),
            None,
            "a user's own text is not the prompt"
        );
    }

    fn at(source: GitSource, commit: Option<&str>) -> GitEvent {
        GitEvent {
            source,
            ts: None,
            request_id: None,
            tool_use_id: None,
            agent_id: None,
            path: None,
            remote: None,
            branch: None,
            commit: commit.map(str::to_string),
            dirty: None,
            command: None,
            paths: vec![],
        }
    }

    #[test]
    fn the_start_is_the_best_evidence_there_is() {
        let block = GitStatusBlock {
            branch: s("main"),
            main_branch: s("main"),
            commit: s("6c66040"),
            dirty_files: vec![".env.local".into()],
        };
        let codex = GitEvent {
            path: s("/Users/b/router"),
            remote: s("git@github.com:tuneloop/router.git"),
            dirty: Some(false),
            ..at(
                GitSource::CodexHeader,
                Some("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0"),
            )
        };
        let declared = GitEvent {
            remote: s("tuneloop/router"),
            branch: s("fix"),
            ..at(GitSource::TuneloopHeader, Some("f1c79c6"))
        };
        let source = |start: Option<GitStart>| start.map(|s| s.source);

        // A client's own word beats everything; Codex's header beats the block.
        assert_eq!(
            source(start_of(
                &[codex.clone(), declared.clone()],
                Some(&block),
                None
            )),
            Some(GitSource::TuneloopHeader)
        );
        let from_codex = start_of(std::slice::from_ref(&codex), Some(&block), None).unwrap();
        assert_eq!(
            (
                from_codex.source,
                from_codex.cwd.as_deref(),
                from_codex.dirty
            ),
            (GitSource::CodexHeader, Some("/Users/b/router"), Some(false))
        );

        // Claude Code: its block, with the prompt's working directory.
        let from_block = start_of(&[], Some(&block), Some("/Users/b/router")).unwrap();
        assert_eq!(
            from_block,
            GitStart {
                source: GitSource::ClaudeCodeGitStatus,
                cwd: s("/Users/b/router"),
                remote: None,
                branch: s("main"),
                commit: s("6c66040"),
                dirty: Some(true),
                dirty_files: vec![".env.local".into()],
            }
        );
    }

    /// Codex lists every checkout it knows: the session's is the one its
    /// working directory is in.
    #[test]
    fn codexs_header_starts_the_session_in_the_checkout_it_runs_in() {
        let checkout = |path: &str, hash: &str| GitEvent {
            path: s(path),
            request_id: s("r0"),
            ..at(GitSource::CodexHeader, Some(hash))
        };
        let events = [
            checkout(
                "/Users/b/router",
                "6c660405a4abadca6c6f4a9f5a77c6bad620b8e0",
            ),
            checkout(
                "/Users/b/router/.claude/worktrees/fix",
                "f1c79c6ee3be07b24e04cf4ecf698f28e179d187",
            ),
        ];
        let commit = |cwd: &str| start_of(&events, None, Some(cwd)).and_then(|s| s.commit);
        assert_eq!(
            commit("/Users/b/router/.claude/worktrees/fix/crates"),
            s("f1c79c6ee3be07b24e04cf4ecf698f28e179d187")
        );
        assert_eq!(
            commit("/Users/b/router/crates"),
            s("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0")
        );
        assert_eq!(
            commit("/Users/b/router/.claude/worktrees/fix-2"),
            s("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0"),
            "a sibling whose name starts the same is not inside it"
        );
    }

    /// The start is what an agent declares. What its commands showed may be
    /// another checkout's or another thread's, so resolving it is mining's,
    /// against the mirror.
    #[test]
    fn only_what_an_agent_declares_starts_a_session() {
        let elsewhere = GitEvent {
            path: s("/Users/b/other"),
            branch: s("fix"),
            ..at(GitSource::GitCommit, Some("1a2b3c4"))
        };
        let read = at(
            GitSource::GitRevParse,
            Some("f1c79c6ee3be07b24e04cf4ecf698f28e179d187"),
        );
        let remote = GitEvent {
            path: s("/Users/b/other"),
            remote: s("git@github.com:tuneloop/other.git"),
            ..at(GitSource::GitRemote, None)
        };
        let events = [remote, elsewhere, read];
        let start = start_of(&events, None, Some("/Users/b/router")).unwrap();
        assert_eq!(
            start,
            GitStart {
                source: GitSource::WorkingDirectory,
                cwd: s("/Users/b/router"),
                remote: None,
                branch: None,
                commit: None,
                dirty: None,
                dirty_files: Vec::new(),
            }
        );
        let block = GitStatusBlock {
            branch: s("main"),
            main_branch: s("main"),
            commit: s("6c66040"),
            dirty_files: Vec::new(),
        };
        assert_eq!(
            start_of(&events, Some(&block), Some("/Users/b/router"))
                .unwrap()
                .remote,
            None,
            "a remote a command showed is not the block's"
        );
        assert_eq!(start_of(&[], None, None), None);
    }

    // Worktrees, as prod sessions made them (2026-10-28).

    /// opencode's bash takes a `workdir`, and its worktree path was relative
    /// to it.
    #[test]
    fn a_relative_worktree_resolves_against_the_commands_workdir() {
        let out = "Preparing worktree (new branch 'opencode-test-worktree')\nHEAD is now at 0d90536 Merge pull request #87 from tuneloop/github-app\n/Users/b/router  e530e54 [mining-start-state]\n";
        let made = command_events(
            "git worktree add -b opencode-test-worktree .claude/worktrees/opencode-test-worktree main && git worktree list",
            out,
            Some("/Users/b/router"),
        );
        assert_eq!(made.len(), 1, "{made:?}");
        assert_eq!(
            (
                made[0].source,
                made[0].path.as_deref(),
                made[0].branch.as_deref(),
                made[0].commit.as_deref()
            ),
            (
                GitSource::GitWorktree,
                Some("/Users/b/router/.claude/worktrees/opencode-test-worktree"),
                Some("opencode-test-worktree"),
                Some("0d90536")
            )
        );
        // A command the workdir names, with nothing of its own.
        let made = command_events(
            "git checkout -b fix",
            "Switched to a new branch 'fix'\n",
            Some("/Users/b/router"),
        );
        assert_eq!(made[0].path.as_deref(), Some("/Users/b/router"));
    }

    /// pi `cd`s into place on every call, and fell back to a second add: only
    /// one worktree was made, on the branch its output names.
    #[test]
    fn a_worktree_is_made_once_and_only_when_its_output_says_so() {
        let cmd = "cd /Users/b/router && git rev-parse --verify main && git worktree list && git worktree add -b test-pi-worktree ../test-pi-worktree main 2>&1 || git worktree add ../test-pi-worktree main 2>&1";
        let out = "0d905360aa54847411ac9af6bad37622c3916611\n/Users/b/router  e530e54 [mining-start-state]\nPreparing worktree (new branch 'test-pi-worktree')\nHEAD is now at 0d90536 Merge pull request #87\n";
        let made = command_events(cmd, out, None);
        assert_eq!(made.len(), 1, "{made:?}");
        assert_eq!(
            (made[0].path.as_deref(), made[0].branch.as_deref()),
            (Some("/Users/b/test-pi-worktree"), Some("test-pi-worktree"))
        );
        // Refused: nothing made, though git says it was preparing one first.
        assert!(command_events(
            "git worktree add ../x main",
            "fatal: '../x' already exists\n",
            Some("/Users/b/router")
        )
        .is_empty());
        assert!(command_events(
            "git worktree add -b review /existing",
            "Preparing worktree (new branch 'review')\nfatal: '/existing' already exists\n",
            None
        )
        .is_empty());
        // Then working in it.
        let there = command_events(
            "cd /Users/b/test-pi-worktree && git checkout -b test-pi-worktree && git branch --show-current",
            "Switched to a new branch 'test-pi-worktree'\ntest-pi-worktree\n",
            None,
        );
        assert!(
            there
                .iter()
                .all(|e| e.path.as_deref() == Some("/Users/b/test-pi-worktree")),
            "{there:?}"
        );
    }

    /// Claude Code's own worktree tools, as prod sessions saw them answer.
    #[test]
    fn claude_codes_worktree_tools_say_where_they_went() {
        let entered = claude_code_worktree(
            "EnterWorktree",
            "Created worktree at /Users/b/aivue/.claude/worktrees/pr-69-review on branch worktree-pr-69-review. The session is now working in the worktree. Use ExitWorktree to leave mid-session, or exit the session to be prompted.",
        )
        .expect("entered");
        assert_eq!(
            (
                entered.source,
                entered.path.as_deref(),
                entered.branch.as_deref(),
                entered.command.as_deref()
            ),
            (
                GitSource::GitWorktree,
                Some("/Users/b/aivue/.claude/worktrees/pr-69-review"),
                Some("worktree-pr-69-review"),
                Some("EnterWorktree")
            )
        );
        let left = claude_code_worktree(
            "ExitWorktree",
            "Exited and removed worktree at /Users/b/aivue/.claude/worktrees/pr-69-review. Session is now back in /Users/b/aivue.",
        )
        .expect("left");
        assert_eq!(
            (left.path.as_deref(), left.command.as_deref()),
            (
                Some("/Users/b/aivue/.claude/worktrees/pr-69-review"),
                Some("ExitWorktree remove")
            )
        );
        assert_eq!(
            claude_code_worktree("ExitWorktree", "<tool_use_error>No-op: there is no active EnterWorktree session to exit.</tool_use_error>"),
            None
        );
        assert_eq!(
            claude_code_worktree("Read", "Created worktree at /x on branch y."),
            None
        );
    }

    /// Claude Code says where it is now whenever that changes: after a
    /// worktree tool, and after a `cd` in Bash.
    #[test]
    fn claude_code_announces_each_new_working_directory() {
        let after_enter = "Created worktree at /Users/b/aivue/.claude/worktrees/pr-69-review on branch worktree-pr-69-review.\n\n<system-reminder>\n# Environment update\n - Primary working directory: /Users/b/aivue/.claude/worktrees/pr-69-review (was /Users/b/aivue)\n - This is a git worktree \u{2014} an isolated copy of the repository.\n</system-reminder>";
        assert_eq!(
            working_directory_updates(after_enter),
            ["/Users/b/aivue/.claude/worktrees/pr-69-review"]
        );
        let after_cd = "<system-reminder>\n# Environment update\n - Primary working directory: /Users/b/router/control-plane (was /Users/b/router)\n</system-reminder>";
        assert_eq!(
            working_directory_updates(after_cd),
            ["/Users/b/router/control-plane"]
        );
        assert!(working_directory_updates("Read the file at /Users/b/router/README.md").is_empty());
    }

    /// Capture cut Codex's header at 1024 characters: its JSON does not
    /// parse, but the workspaces it names come before the cut.
    #[test]
    fn a_codex_header_cut_short_still_names_its_workspaces() {
        let cut = r#"{"session_id":"s","request_kind":"turn","workspaces":{"/Users/b/router":{"associated_remote_urls":{"origin":"git@github.com:tuneloop/router.git"},"latest_git_commit_hash":"926701f464689e54b79900bfa8db8951769fbc30","has_changes":false}},"turn_started_at_unix_ms… [truncated, 1115 chars]"#;
        let got = codex_workspaces(&json!({ "x-codex-turn-metadata": cut }));
        assert_eq!(got.len(), 1);
        assert_eq!(
            got[0].commit.as_deref(),
            Some("926701f464689e54b79900bfa8db8951769fbc30")
        );
        // Cut inside the workspaces themselves: nothing to trust.
        let inside = r#"{"workspaces":{"/Users/b/router":{"latest_git_commit_hash":"9267… [truncated, 4000 chars]"#;
        assert!(codex_workspaces(&json!({ "x-codex-turn-metadata": inside })).is_empty());
    }

    /// An event as `(source, branch, commit, remote, path)`.
    type Seen = (
        GitSource,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );

    /// The events a command gives.
    fn seen(command: &str, output: &str) -> Vec<Seen> {
        command_events(command, output, None)
            .into_iter()
            .map(|e| (e.source, e.branch, e.commit, e.remote, e.path))
            .collect()
    }

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    // Outputs below are git 2.39's, as it printed them.

    #[test]
    fn a_commit_says_which_branch_and_commit_it_made() {
        let out = "[main f1c79c6] Second\n 1 file changed, 1 insertion(+)\n";
        assert_eq!(
            seen("git commit -am \"Second\"", out),
            [(GitSource::GitCommit, s("main"), s("f1c79c6"), None, None)]
        );
        let root = "[main (root-commit) 8db1616] First\n 1 file changed, 1 insertion(+)\n create mode 100644 a.rs\n";
        assert_eq!(
            seen("git commit -m First", root),
            [(GitSource::GitCommit, s("main"), s("8db1616"), None, None)]
        );
        // A commit that failed made nothing.
        assert!(seen("git commit -m x", "nothing to commit, working tree clean\n").is_empty());
    }

    #[test]
    fn where_a_command_ran_is_its_leading_cd_or_git_dash_c() {
        let out = "[fix 1a2b3c4] Fix it\n 1 file changed\n";
        let at = |cmd: &str| seen(cmd, out).first().and_then(|e| e.4.clone());
        assert_eq!(
            at("cd /Users/b/router-fix && git commit -m 'Fix it'"),
            s("/Users/b/router-fix")
        );
        assert_eq!(
            at("git -C /Users/b/router-fix commit -m 'Fix it'"),
            s("/Users/b/router-fix")
        );
        assert_eq!(at("git commit -m 'Fix it'"), None);
    }

    #[test]
    fn a_switch_names_its_branch_and_a_detached_checkout_its_commit() {
        assert_eq!(
            seen(
                "git checkout -b feature",
                "Switched to a new branch 'feature'\n"
            ),
            [(GitSource::GitBranch, s("feature"), None, None, None)]
        );
        assert_eq!(
            seen(
                "git switch main",
                "Switched to branch 'main'\nYour branch is up to date with 'origin/main'.\n"
            ),
            [(GitSource::GitBranch, s("main"), None, None, None)]
        );
        let detached = "Note: switching to 'HEAD~1'.\n\nYou are in 'detached HEAD' state.\n\nHEAD is now at 8db1616 First\n";
        assert_eq!(
            seen("git checkout HEAD~1", detached),
            [(GitSource::GitMove, None, s("8db1616"), None, None)]
        );
    }

    #[test]
    fn a_command_that_moves_head_says_so_and_where_to_when_it_tells() {
        assert_eq!(
            seen("git reset --hard HEAD~1", "HEAD is now at 8db1616 First\n"),
            [(GitSource::GitMove, None, s("8db1616"), None, None)]
        );
        let pulled = "Updating 8db1616..f1c79c6\nFast-forward\n a.rs | 1 +\n 1 file changed, 1 insertion(+)\n";
        assert_eq!(
            seen("git pull", pulled),
            [(GitSource::GitMove, None, s("f1c79c6"), None, None)]
        );
        // Moved, to somewhere it did not say.
        assert_eq!(
            seen(
                "git rebase origin/main",
                "Successfully rebased and updated refs/heads/fix.\n"
            ),
            [(GitSource::GitMove, None, None, None, None)]
        );
        assert_eq!(
            command_events(
                "git stash",
                "Saved working directory and index state WIP on main: f1c79c6 Second\n",
                None
            )[0]
            .command
            .as_deref(),
            Some("git stash")
        );
    }

    /// A command that only reads the state is evidence only where its output
    /// can be nothing else: `git rev-parse HEAD` printing that hash alone.
    #[test]
    fn head_is_read_only_from_rev_parse_alone() {
        let full = "f1c79c6ee3be07b24e04cf4ecf698f28e179d187";
        assert_eq!(
            seen("git rev-parse HEAD", &format!("{full}\n")),
            [(GitSource::GitRevParse, None, s(full), None, None)]
        );
        // A log's first line, a branch's name: not read. A pipe after a log
        // can reorder or cut what it lists.
        for (cmd, out) in [
            ("git log --oneline -2", "f1c79c6 Second\n8db1616 First\n"),
            ("git log --oneline | tail -1", "8db1616 First\n"),
            ("git branch --show-current", "main\n"),
            ("git rev-parse --abbrev-ref HEAD", "main\n"),
        ] {
            assert!(seen(cmd, out).is_empty(), "{cmd}");
        }
        // Several commands printed it: whose line is whose is not known.
        assert!(seen(
            "git -C /repo rev-parse HEAD && git -C /other rev-parse HEAD",
            "1111111111111111111111111111111111111111\n2222222222222222222222222222222222222222\n"
        )
        .is_empty());
        assert!(seen("git rev-parse HEAD && echo ok", &format!("{full}\nok\n")).is_empty());
    }

    /// Two commands that print the same kind of line: neither line is
    /// attributed. A commit or move among them still says HEAD moved.
    #[test]
    fn output_two_commands_could_have_printed_is_not_read_as_either() {
        let out = "[main 1a2b3c4] One\n 1 file changed\n[main 5d6e7f8] Two\n 1 file changed\n";
        assert_eq!(
            seen("git commit -m One a.rs && git commit -m Two b.rs", out),
            [
                (GitSource::GitMove, None, None, None, None),
                (GitSource::GitMove, None, None, None, None)
            ]
        );
        let out = "Saved working directory and index state WIP on main: f1c79c6 Second\nHEAD is now at 8db1616 First\n";
        assert_eq!(
            seen("git stash && git reset --hard HEAD~1", out),
            [
                (GitSource::GitMove, None, None, None, None),
                (GitSource::GitMove, None, None, None, None)
            ]
        );
    }

    #[test]
    fn a_remote_is_read_from_its_listing_or_a_push() {
        let listing = "origin\tgit@github.com:tuneloop/tuneloop-router.git (fetch)\norigin\tgit@github.com:tuneloop/tuneloop-router.git (push)\n";
        assert_eq!(
            seen("git remote -v", listing),
            [(
                GitSource::GitRemote,
                None,
                None,
                s("git@github.com:tuneloop/tuneloop-router.git"),
                None
            )]
        );
        let pushed =
            "To github.com:tuneloop/tuneloop-router.git\n   8db1616..f1c79c6  main -> main\n";
        assert_eq!(
            seen("git push origin main", pushed),
            [(
                GitSource::GitRemote,
                None,
                None,
                s("github.com:tuneloop/tuneloop-router.git"),
                None
            )]
        );
        // No remotes listed: what another command printed is not one.
        assert!(seen(
            "git remote -v && git status",
            "On branch main\nnothing to commit\n"
        )
        .is_empty());
    }

    #[test]
    fn files_put_back_and_worktrees_made_are_events_too() {
        let restored = command_events("git restore src/a.rs src/b.rs", "", None);
        assert_eq!(restored[0].source, GitSource::GitRestore);
        assert_eq!(restored[0].paths, ["src/a.rs", "src/b.rs"]);
        assert_eq!(
            command_events("git checkout -- src/a.rs", "", None)[0].paths,
            ["src/a.rs"]
        );

        let made = command_events(
            "git worktree add ../repo-fix -b fix main",
            "Preparing worktree (new branch 'fix')\nHEAD is now at f1c79c6 Second\n",
            None,
        );
        assert_eq!(made.len(), 1);
        assert_eq!(made[0].source, GitSource::GitWorktree);
        assert_eq!(made[0].path.as_deref(), Some("../repo-fix"));
        assert_eq!(made[0].branch.as_deref(), Some("fix"));
        assert_eq!(made[0].commit.as_deref(), Some("f1c79c6"));
    }

    #[test]
    fn several_git_commands_in_one_line_are_each_read() {
        let out = "[main 1a2b3c4] Wrap up\n 2 files changed\nTo github.com:tuneloop/tuneloop-router.git\n   f1c79c6..1a2b3c4  main -> main\n";
        let got: Vec<GitSource> = command_events(
            "git add -A && git commit -m 'Wrap up' && git push",
            out,
            None,
        )
        .into_iter()
        .map(|e| e.source)
        .collect();
        assert_eq!(got, [GitSource::GitCommit, GitSource::GitRemote]);
        assert!(command_events("ls -la && cat README.md", "README.md\n", None).is_empty());
    }
}
