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
//! - **The system prompt**, for the working directory: Claude Code's `Primary
//!   working directory:`, opencode's `Working directory:`, pi's `Current
//!   working directory:`.
//! - **Claude Code's git status block**, in its first user message, which
//!   every request re-sends: branch, main branch, dirty files, recent commits.
//! - **Shell commands and their output**: a commit made, a branch switched to,
//!   HEAD moved (pull, merge, rebase, reset, stash, cherry-pick, revert),
//!   HEAD read (`git log` of the current branch, `git rev-parse HEAD`), a
//!   remote shown or pushed to, files restored, a worktree added or removed.
//!   Where a command ran comes from a leading `cd <path> &&` or `git -C
//!   <path>`. Codex's commands arrive wrapped in its `exec` envelope and are
//!   not read: its header gives HEAD on every turn.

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
    let Some(metadata) = header(headers, "x-codex-turn-metadata")
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
    else {
        return Vec::new();
    };
    let Some(workspaces) = metadata.get("workspaces").and_then(Value::as_object) else {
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

/// The working directory a request's system prompt names: Messages' `system`,
/// Responses' `instructions`, or a system or developer message in its history.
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
    texts(body.get("system"), &mut prompt);
    texts(body.get("instructions"), &mut prompt);
    for list in ["messages", "input"] {
        for item in body
            .get(list)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if matches!(
                item.get("role").and_then(Value::as_str),
                Some("system" | "developer")
            ) {
                texts(item.get("content"), &mut prompt);
            }
        }
    }
    prompt.into_iter().find_map(working_directory)
}

/// Where the session started, from the evidence, best first: a client's own
/// declaration; Codex's header; Claude Code's git status block; HEAD read
/// before anything moved it; the session's first commit, whose parent the
/// start is; the working directory alone. `events` are in order.
pub fn start_of(
    events: &[GitEvent],
    block: Option<&GitStatusBlock>,
    cwd: Option<&str>,
) -> Option<GitStart> {
    // A remote names the repo whenever it was shown.
    let remote = events
        .iter()
        .find(|e| e.source == GitSource::GitRemote)
        .and_then(|e| e.remote.clone());
    let start = |source: GitSource, event: Option<&GitEvent>| GitStart {
        source,
        cwd: event
            .and_then(|e| e.path.clone())
            .or_else(|| cwd.map(str::to_string)),
        remote: event
            .and_then(|e| e.remote.clone())
            .or_else(|| remote.clone()),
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
    // The checkout it was started in, when the first header names several.
    let codex: Vec<&GitEvent> = events
        .iter()
        .filter(|e| e.source == GitSource::CodexHeader)
        .collect();
    if let Some(first) = codex.first() {
        let home = codex
            .iter()
            .take_while(|e| e.request_id == first.request_id)
            .find(|e| cwd.is_some() && e.path.as_deref() == cwd)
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
    for event in events {
        match event.source {
            GitSource::GitLog | GitSource::GitRevParse
                if event.path.is_none() || event.path.as_deref() == cwd =>
            {
                return Some(GitStart {
                    cwd: cwd.map(str::to_string),
                    ..start(event.source, Some(event))
                });
            }
            GitSource::GitCommit => {
                return Some(GitStart {
                    cwd: cwd.map(str::to_string),
                    ..start(GitSource::GitCommit, Some(event))
                })
            }
            // HEAD moved, to somewhere the evidence may not say: what is read
            // after it is not where the session began.
            GitSource::GitBranch | GitSource::GitMove | GitSource::GitWorktree => break,
            _ => {}
        }
    }
    cwd.map(|_| start(GitSource::WorkingDirectory, None))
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

/// What a shell command and its output say about the repo's state. The
/// caller fills in when and in which call.
pub fn command_events(command: &str, output: &str) -> Vec<GitEvent> {
    let mut events = Vec::new();
    // Where the commands after a `cd` run.
    let mut dir: Option<String> = None;
    for segment in segments(command) {
        let words = words(&segment);
        let Some(first) = words.first() else { continue };
        if first == "cd" {
            dir = words.get(1).cloned();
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
                    path = rest.get(1).cloned();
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
        let event = |source: GitSource| GitEvent {
            source,
            ts: None,
            request_id: None,
            tool_use_id: None,
            path: path.clone(),
            remote: None,
            branch: None,
            commit: None,
            dirty: None,
            command: None,
            paths: Vec::new(),
        };
        let segment = segment.trim().to_string();
        match sub.as_str() {
            "commit" => {
                if let Some(c) = made_commit(output) {
                    events.push(GitEvent {
                        branch: Some(c.0),
                        commit: Some(c.1),
                        ..event(GitSource::GitCommit)
                    });
                }
            }
            "checkout" | "switch" => {
                if let Some(branch) = switched_to(output) {
                    events.push(GitEvent {
                        branch: Some(branch),
                        ..event(GitSource::GitBranch)
                    });
                } else if let Some(commit) = head_is_now_at(output) {
                    events.push(GitEvent {
                        commit: Some(commit),
                        command: Some(segment),
                        ..event(GitSource::GitMove)
                    });
                } else if let Some(at) = args.iter().position(|a| a == "--") {
                    events.push(GitEvent {
                        command: Some(segment),
                        paths: args[at + 1..].to_vec(),
                        ..event(GitSource::GitRestore)
                    });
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
                        command: Some(segment),
                        paths,
                        ..event(GitSource::GitRestore)
                    });
                }
            }
            "branch" if args.first().map(String::as_str) == Some("--show-current") => {
                if let Some(branch) = first_line(output).filter(|b| !b.contains(' ')) {
                    events.push(GitEvent {
                        branch: Some(branch),
                        ..event(GitSource::GitBranch)
                    });
                }
            }
            "rev-parse" => match args {
                [head] if head == "HEAD" => {
                    if let Some(commit) = first_line(output).filter(|c| is_hash(c)) {
                        events.push(GitEvent {
                            commit: Some(commit),
                            ..event(GitSource::GitRevParse)
                        });
                    }
                }
                [flag, head] if flag == "--abbrev-ref" && head == "HEAD" => {
                    if let Some(branch) = first_line(output).filter(|b| b != "HEAD") {
                        events.push(GitEvent {
                            branch: Some(branch),
                            ..event(GitSource::GitBranch)
                        });
                    }
                }
                _ => {}
            },
            "log" => {
                if let Some(commit) = logged_head(args, output) {
                    events.push(GitEvent {
                        commit: Some(commit),
                        ..event(GitSource::GitLog)
                    });
                }
            }
            "pull" | "merge" | "rebase" | "reset" | "stash" | "cherry-pick" | "revert" | "am" => {
                if output.contains("Already up to date")
                    || (output.contains("Current branch") && output.contains("is up to date"))
                {
                    continue;
                }
                events.push(GitEvent {
                    commit: updated_to(output).or_else(|| head_is_now_at(output)),
                    command: Some(segment),
                    ..event(GitSource::GitMove)
                });
            }
            "remote" => {
                if let Some(remote) = listed_remote(output) {
                    events.push(GitEvent {
                        remote: Some(remote),
                        ..event(GitSource::GitRemote)
                    });
                }
            }
            "push" => {
                if let Some(remote) = pushed_to(output) {
                    events.push(GitEvent {
                        remote: Some(remote),
                        ..event(GitSource::GitRemote)
                    });
                }
            }
            "worktree" => {
                let Some((action, args)) = args.split_first() else {
                    continue;
                };
                if action != "add" && action != "remove" {
                    continue;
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
                            positional.push(a.to_string());
                            i += 1;
                        }
                    }
                }
                let Some(target) = positional.first().cloned() else {
                    continue;
                };
                events.push(GitEvent {
                    path: Some(target),
                    branch,
                    commit: (action == "add").then(|| head_is_now_at(output)).flatten(),
                    command: Some(segment),
                    ..event(GitSource::GitWorktree)
                });
            }
            _ => {}
        }
    }
    events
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

/// `origin\t<url> (fetch)` from `git remote -v`, or a bare URL from `get-url`.
fn listed_remote(output: &str) -> Option<String> {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let fetch = |name: &str| {
        lines.iter().find_map(|line| {
            let mut parts = line.split_whitespace();
            (parts.next() == Some(name))
                .then(|| parts.next().map(str::to_string))
                .flatten()
        })
    };
    fetch("origin")
        .or_else(|| {
            lines
                .first()
                .and_then(|l| l.split_whitespace().nth(1).map(str::to_string))
        })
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

fn first_line(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// HEAD, from a `git log` of the current branch: only one that lists from
/// HEAD down, whose top line names a commit. Another branch, a range, a path
/// or a filter lists something else first.
fn logged_head(args: &[String], output: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "--oneline" | "--decorate" | "--no-decorate" | "--abbrev-commit" | "--stat"
            | "--name-only" | "--name-status" | "-p" | "--patch" | "--graph" | "--no-color"
            | "--color" => i += 1,
            "-n" => i += 2,
            a if a.starts_with("--max-count=")
                || a.starts_with("--date=")
                || a.starts_with("--decorate=") =>
            {
                i += 1
            }
            a if a.len() > 1
                && a.starts_with('-')
                && a[1..].bytes().all(|b| b.is_ascii_digit()) =>
            {
                i += 1
            }
            a if a.starts_with("-n")
                && a[2..].bytes().all(|b| b.is_ascii_digit())
                && a.len() > 2 =>
            {
                i += 1
            }
            a if a.starts_with("--format=") || a.starts_with("--pretty=") => {
                // A format that leads with the hash, or a built-in that does.
                let value = a
                    .split_once('=')
                    .map_or("", |(_, v)| v)
                    .trim_matches(['\'', '"']);
                let value = value
                    .strip_prefix("format:")
                    .or_else(|| value.strip_prefix("tformat:"))
                    .unwrap_or(value);
                let leads = value.starts_with("%h")
                    || value.starts_with("%H")
                    || matches!(value, "oneline" | "short" | "medium" | "full" | "fuller");
                if !leads {
                    return None;
                }
                i += 1;
            }
            _ => return None,
        }
    }
    let line = first_line(output)?;
    let line = line.trim_start_matches(['*', '|', ' ']);
    let token = line
        .strip_prefix("commit ")
        .unwrap_or(line)
        .split_whitespace()
        .next()?;
    is_hash(token).then(|| token.to_string())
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
        for body in [messages, plain, in_history, responses] {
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

    #[test]
    fn without_a_header_or_block_head_is_what_was_read_before_anything_moved_it() {
        let log = at(GitSource::GitLog, Some("f1c79c6"));
        let commit = GitEvent {
            branch: s("main"),
            ..at(GitSource::GitCommit, Some("1a2b3c4"))
        };
        let moved = at(GitSource::GitMove, None);
        let remote = GitEvent {
            remote: s("git@github.com:tuneloop/router.git"),
            ..at(GitSource::GitRemote, None)
        };
        let start = |events: &[GitEvent]| start_of(events, None, Some("/Users/b/router"));

        let read = start(&[remote.clone(), log.clone(), commit.clone()]).unwrap();
        assert_eq!(
            (read.source, read.commit.as_deref()),
            (GitSource::GitLog, Some("f1c79c6"))
        );
        assert_eq!(
            read.remote.as_deref(),
            Some("git@github.com:tuneloop/router.git"),
            "the remote, wherever it was shown"
        );

        // A log read after the session's own commit shows that commit: the
        // commit, whose parent is the start, comes first.
        let first = start(&[commit.clone(), log.clone()]).unwrap();
        assert_eq!(
            (
                first.source,
                first.commit.as_deref(),
                first.branch.as_deref()
            ),
            (GitSource::GitCommit, Some("1a2b3c4"), Some("main"))
        );

        // Once HEAD moved somewhere unknown, nothing later says where it began.
        assert_eq!(
            start(&[moved.clone(), log.clone()]).unwrap().source,
            GitSource::WorkingDirectory
        );
        assert_eq!(start_of(&[], None, None), None);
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
        command_events(command, output)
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
        assert_eq!(
            seen("git branch --show-current", "main\n"),
            [(GitSource::GitBranch, s("main"), None, None, None)]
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
                "Saved working directory and index state WIP on main: f1c79c6 Second\n"
            )[0]
            .command
            .as_deref(),
            Some("git stash")
        );
    }

    #[test]
    fn head_is_read_only_from_a_log_of_the_current_branch() {
        assert_eq!(
            seen("git log --oneline -2", "f1c79c6 Second\n8db1616 First\n"),
            [(GitSource::GitLog, None, s("f1c79c6"), None, None)]
        );
        let full = "commit f1c79c6ee3be07b24e04cf4ecf698f28e179d187\nAuthor: t <t@t>\nDate:   Mon Sep 21 14:13:20 2026 +0000\n\n    Second\n";
        assert_eq!(
            seen("git log -1", full),
            [(
                GitSource::GitLog,
                None,
                s("f1c79c6ee3be07b24e04cf4ecf698f28e179d187"),
                None,
                None
            )]
        );
        // Another branch, a path, a range, a filter: its top line is not HEAD.
        for cmd in [
            "git log origin/main --oneline -3",
            "git log --oneline -- src/a.rs",
            "git log main..fix --oneline",
            "git log --author=t --oneline",
            "git log --all --oneline",
        ] {
            assert!(seen(cmd, "f1c79c6 Second\n").is_empty(), "{cmd}");
        }
        assert_eq!(
            seen(
                "git rev-parse HEAD",
                "f1c79c6ee3be07b24e04cf4ecf698f28e179d187\n"
            ),
            [(
                GitSource::GitRevParse,
                None,
                s("f1c79c6ee3be07b24e04cf4ecf698f28e179d187"),
                None,
                None
            )]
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
    }

    #[test]
    fn files_put_back_and_worktrees_made_are_events_too() {
        let restored = command_events("git restore src/a.rs src/b.rs", "");
        assert_eq!(restored[0].source, GitSource::GitRestore);
        assert_eq!(restored[0].paths, ["src/a.rs", "src/b.rs"]);
        assert_eq!(
            command_events("git checkout -- src/a.rs", "")[0].paths,
            ["src/a.rs"]
        );

        let made = command_events(
            "git worktree add ../repo-fix -b fix main",
            "Preparing worktree (new branch 'fix')\nHEAD is now at f1c79c6 Second\n",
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
        let got: Vec<GitSource> =
            command_events("git add -A && git commit -m 'Wrap up' && git push", out)
                .into_iter()
                .map(|e| e.source)
                .collect();
        assert_eq!(got, [GitSource::GitCommit, GitSource::GitRemote]);
        assert!(command_events("ls -la && cat README.md", "README.md\n").is_empty());
    }
}
