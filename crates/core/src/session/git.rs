//! What a session declares about its git state, read off the wire: the
//! checkout it started in (docs/session-analytics.md, E7).
//!
//! The rebuild records it in the document's `git` section (`GitState`). It is
//! evidence, not resolution: a short hash stays short and a remote stays a
//! URL, because resolving them needs the organization's repo mirror, which
//! only task mining has. What the session's commands did is not read here:
//! the calls are in the document, and mining reads them itself.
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

/// One field of Codex's turn header.
///
/// Capture once cut header values at 1024 characters, and Codex's runs
/// longer: such a header does not parse, but the fields that come early (the
/// workspaces, the agent's path) are often whole before the cut. One cut
/// inside the field reads as nothing.
pub(super) fn codex_metadata(headers: &Value, key: &str) -> Option<Value> {
    let raw = header(headers, "x-codex-turn-metadata")?;
    match serde_json::from_str::<Value>(raw) {
        Ok(metadata) => metadata.get(key).cloned(),
        Err(_) => {
            let label = format!("\"{key}\":");
            raw.find(&label).and_then(|at| {
                serde_json::Deserializer::from_str(&raw[at + label.len()..])
                    .into_iter::<Value>()
                    .next()
                    .and_then(Result::ok)
            })
        }
    }
}

/// Each checkout in Codex's turn header.
pub fn codex_workspaces(headers: &Value) -> Vec<Checkout> {
    let workspaces = codex_metadata(headers, "workspaces");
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
        r"(?m)^[ \t]*(?:-[ \t]*)?(?:Primary working directory|Working directory|Current working directory|Command Working Directory):[ \t]*(\S[^\n]*?)[ \t]*$",
    )
    .captures(text)
    .map(|c| c[1].to_string())
}

fn active_workspace_directory(text: &str) -> Option<String> {
    static WORKSPACE: OnceLock<Regex> = OnceLock::new();
    pattern(
        &WORKSPACE,
        r"(?m)^[ \t]*Active Workspaces:\r?\n[ \t]*-[ \t]*(\S[^\r\n]*?)[ \t]*$",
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
    for sys_key in ["systemInstruction", "system_instruction"] {
        if let Some(sys) = body.get(sys_key) {
            texts(Some(sys), &mut prompt);
            texts(sys.get("parts"), &mut prompt);
        }
    }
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
        .iter()
        .copied()
        .find_map(working_directory)
        .or_else(|| prompt.iter().copied().find_map(active_workspace_directory))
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

    // Compute the richest harness evidence first so a partial `x-tuneloop-*`
    // declaration (such as `x-tuneloop-repo` alone) overlays it rather than
    // dropping Claude Code's branch/commit/dirty files or Codex's workspace.
    let codex: Vec<&GitEvent> = events
        .iter()
        .filter(|e| e.source == GitSource::CodexHeader)
        .collect();
    let fallback = if let Some(first) = codex.first() {
        let home = codex
            .iter()
            .take_while(|e| e.request_id == first.request_id)
            .filter(|e| match (cwd, e.path.as_deref()) {
                (Some(cwd), Some(path)) => inside(cwd, path),
                _ => false,
            })
            .max_by_key(|e| e.path.as_ref().map_or(0, String::len))
            .unwrap_or(first);
        Some(start(GitSource::CodexHeader, Some(home)))
    } else if let Some(block) = block {
        Some(GitStart {
            branch: block.branch.clone(),
            commit: block.commit.clone(),
            dirty: Some(!block.dirty_files.is_empty()),
            dirty_files: block.dirty_files.clone(),
            ..start(GitSource::ClaudeCodeGitStatus, None)
        })
    } else {
        cwd.map(|_| start(GitSource::WorkingDirectory, None))
    };

    if let Some(declared) = events
        .iter()
        .find(|e| e.source == GitSource::TuneloopHeader)
    {
        let mut merged = start(GitSource::TuneloopHeader, Some(declared));
        if let Some(base) = fallback {
            if declared.path.is_none() && base.cwd.is_some() {
                merged.cwd = base.cwd;
            }
            if merged.remote.is_none() {
                merged.remote = base.remote;
            }
            if merged.branch.is_none() {
                merged.branch = base.branch;
            }
            if merged.commit.is_none() {
                merged.commit = base.commit;
            }
            if merged.dirty.is_none() {
                merged.dirty = base.dirty;
                merged.dirty_files = base.dirty_files;
            }
        }
        return Some(merged);
    }
    fallback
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
            agent_id: None,
            path: None,
            remote: None,
            branch: None,
            commit: commit.map(str::to_string),
            dirty: None,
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

        // Declaring only `x-tuneloop-repo` adds the remote without dropping
        // Claude Code's branch/commit/dirty files or Codex's workspace header.
        let repo_only = GitEvent {
            remote: s("tuneloop/router"),
            ..at(GitSource::TuneloopHeader, None)
        };
        let merged_block = start_of(
            std::slice::from_ref(&repo_only),
            Some(&block),
            Some("/Users/b/router"),
        )
        .unwrap();
        assert_eq!(
            merged_block,
            GitStart {
                source: GitSource::TuneloopHeader,
                cwd: s("/Users/b/router"),
                remote: s("tuneloop/router"),
                branch: s("main"),
                commit: s("6c66040"),
                dirty: Some(true),
                dirty_files: vec![".env.local".into()],
            }
        );
        let merged_codex = start_of(&[codex.clone(), repo_only], Some(&block), None).unwrap();
        assert_eq!(
            merged_codex,
            GitStart {
                source: GitSource::TuneloopHeader,
                cwd: s("/Users/b/router"),
                remote: s("tuneloop/router"),
                branch: None,
                commit: s("6c660405a4abadca6c6f4a9f5a77c6bad620b8e0"),
                dirty: Some(false),
                dirty_files: Vec::new(),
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

    /// With no header and no status block, the start is the working
    /// directory alone; resolving it against the repo mirror is mining's.
    #[test]
    fn without_a_declaration_the_start_is_the_working_directory() {
        assert_eq!(
            start_of(&[], None, Some("/Users/b/router")),
            Some(GitStart {
                source: GitSource::WorkingDirectory,
                cwd: s("/Users/b/router"),
                remote: None,
                branch: None,
                commit: None,
                dirty: None,
                dirty_files: Vec::new(),
            })
        );
        assert_eq!(start_of(&[], None, None), None);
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

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }
}
