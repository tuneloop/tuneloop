//! Codex's tool vocabulary.
//!
//! A port of enterprise's `adapters/codex/actions.ts` and the output reading
//! beside it in `parse.ts`. Codex reads files through the shell, edits them
//! with `apply_patch` -- as a tool, or as a heredoc to the shell when the model
//! has no such tool -- and reports a tool's failure only in its output.
//!
//! The unified `exec` envelope, a program whose `tools.*` calls are the
//! calls, is unpacked in [`super::exec`].

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use super::claude_code::MappedAction;
use super::model::{CanonicalAction, Target};

fn pattern(cell: &'static OnceLock<Regex>, source: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(source).expect("literal pattern"))
}

/// A skill's instructions under an agent home: `.codex`, `.agents`, or any
/// relocated dot-home. A project's own `skills/` directory is not one.
fn skill_md() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(
        &CELL,
        r"/\.[\w-]+/skills/(?:\.system/)?([\w-]+)/SKILL\.md\b",
    )
}

/// `apply_patch` at a command boundary, opening a heredoc, a redirect or a
/// quoted argument: the shell form of the patch tool, and not the phrase
/// inside an `echo`.
fn shell_apply_patch() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(
        &CELL,
        r#"(?:^|[\n;&|(])\s*apply_patch\s*(?:<<-?\s*['"]?[A-Za-z_]|<|["'])"#,
    )
}

fn patch_file() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(
        &CELL,
        r"(?m)^(\*\*\* (?:(?:Add|Update|Delete) File|Move to): )(.+)$",
    )
}

fn exit_line() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(
        &CELL,
        r"(?m)^(?:Process exited with code|Exit code:)\s*(\d+)",
    )
}

/// A command that could not start, as Codex frames it: `for <cmd>:` from the
/// tool, `:` from the `exec` runtime.
fn exec_failed_line() -> &'static Regex {
    static CELL: OnceLock<Regex> = OnceLock::new();
    pattern(&CELL, r"(?m)^exec_command failed(?: for |: )")
}

pub fn map_action(name: &str, input: &Value) -> MappedAction {
    let mapped = |action, target| MappedAction {
        action,
        target,
        name: None,
    };
    if name.starts_with("mcp__") {
        return mapped(CanonicalAction::McpCall, Target::default());
    }
    match name {
        "exec_command" | "shell_command" => {
            let command = input
                .get("cmd")
                .or_else(|| input.get("command"))
                .and_then(Value::as_str);
            let workdir = input.get("workdir").and_then(Value::as_str);
            // A model with no `apply_patch` tool runs it through the shell.
            if let Some(paths) = command.and_then(|c| shell_patch_paths(&rooted(c, workdir))) {
                return mapped(
                    CanonicalAction::FileWrite,
                    Target {
                        paths: Some(paths),
                        command: None,
                    },
                );
            }
            let target = Target {
                paths: None,
                command: command.map(str::to_string),
            };
            match command.and_then(|c| skill_md().captures(c)) {
                Some(skill) => MappedAction {
                    action: CanonicalAction::Skill,
                    target,
                    name: Some(skill[1].to_string()),
                },
                None => mapped(CanonicalAction::Shell, target),
            }
        }
        "apply_patch" => mapped(
            CanonicalAction::FileWrite,
            Target {
                paths: patch_paths(input.as_str().unwrap_or("")),
                command: None,
            },
        ),
        "spawn_agent" => mapped(CanonicalAction::TaskSpawn, Target::default()),
        "update_plan" => mapped(CanonicalAction::Todo, Target::default()),
        "view_image" => mapped(CanonicalAction::FileRead, Target::default()),
        "web__run" => mapped(CanonicalAction::Web, Target::default()),
        _ => mapped(CanonicalAction::Other, Target::default()),
    }
}

/// What the call's input reads as for analysis: for an `apply_patch` sent
/// through the shell, the patch itself, as the native tool would carry it.
pub fn input_of(mapped: &MappedAction, input: &Value) -> Value {
    let patch = (mapped.action == CanonicalAction::FileWrite)
        .then(|| input.get("cmd").and_then(Value::as_str))
        .flatten()
        .and_then(shell_patch_body);
    let workdir = input.get("workdir").and_then(Value::as_str);
    match patch {
        Some(patch) => Value::String(rooted(patch, workdir).into_owned()),
        None => input.clone(),
    }
}

/// A shell patch with its relative paths resolved against `workdir`, the
/// folder its command ran in, which the patch alone doesn't carry.
fn rooted<'p>(patch: &'p str, workdir: Option<&str>) -> std::borrow::Cow<'p, str> {
    let Some(dir) = workdir.filter(|d| d.starts_with('/')) else {
        return patch.into();
    };
    patch_file().replace_all(patch, |c: &regex::Captures| {
        let path = c[2].trim();
        if path.starts_with('/') {
            c[0].to_string()
        } else {
            format!("{}{}/{path}", &c[1], dir.trim_end_matches('/'))
        }
    })
}

/// Whether a tool's output says it failed: a non-zero exit code, or one of
/// Codex's framings of a call that never ran -- a transport error, a command
/// that could not start, or an approval the developer refused.
pub fn failed(output: &str) -> bool {
    match exit_code(output) {
        Some(code) => code != 0,
        None => {
            output.contains("tool call error:")
                || exec_failed_line().is_match(output)
                || output.contains("rejected by user")
        }
    }
}

/// Whether a call in an `exec` program failed, by the blocks it printed. Its
/// result is JSON with the exit code at the top (`value.exit_code` in a
/// settled promise): the one exit code the blocks hold decides. Otherwise a
/// promise the program saw rejected failed, and then [`failed`]'s markers.
pub fn call_failed(blocks: &[Value]) -> bool {
    let texts: Vec<&str> = blocks
        .iter()
        .filter_map(|block| block.get("text").and_then(Value::as_str).or(block.as_str()))
        .collect();
    let mut codes = Vec::new();
    let mut rejected = false;
    for value in texts
        .iter()
        .filter_map(|text| serde_json::from_str::<Value>(text).ok())
    {
        each_object(&value, &mut |object| {
            codes.extend(object.get("exit_code").and_then(Value::as_i64));
            rejected |= object.get("status").and_then(Value::as_str) == Some("rejected");
        });
    }
    codes.sort_unstable();
    codes.dedup();
    if let [code] = codes[..] {
        return code != 0;
    }
    rejected || texts.iter().any(|text| failed(text))
}

fn each_object(value: &Value, visit: &mut impl FnMut(&serde_json::Map<String, Value>)) {
    match value {
        Value::Object(object) => {
            visit(object);
            object.values().for_each(|v| each_object(v, visit));
        }
        Value::Array(items) => items.iter().for_each(|v| each_object(v, visit)),
        _ => {}
    }
}

fn exit_code(output: &str) -> Option<i64> {
    if let Ok(value) = serde_json::from_str::<Value>(output) {
        if let Some(code) = value.pointer("/metadata/exit_code").and_then(Value::as_i64) {
            return Some(code);
        }
    }
    exit_line().captures(output)?[1].parse().ok()
}

fn patch_paths(patch: &str) -> Option<Vec<String>> {
    let paths: Vec<String> = patch_file()
        .captures_iter(patch)
        .map(|c| c[2].trim().to_string())
        .collect();
    (!paths.is_empty()).then_some(paths)
}

fn shell_patch_paths(command: &str) -> Option<Vec<String>> {
    if !shell_apply_patch().is_match(command) || !command.contains("*** Begin Patch") {
        return None;
    }
    patch_paths(command)
}

/// The `*** Begin Patch ... *** End Patch` body of a shell `apply_patch`, to
/// the end of the string when a truncated capture lost the close.
fn shell_patch_body(command: &str) -> Option<&str> {
    let start = command.find("*** Begin Patch")?;
    if !shell_apply_patch().is_match(command) {
        return None;
    }
    const END: &str = "*** End Patch";
    Some(match command[start..].find(END) {
        Some(end) => &command[start..start + end + END.len()],
        None => &command[start..],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn action(name: &str, input: Value) -> MappedAction {
        map_action(name, &input)
    }

    #[test]
    fn a_shell_call_carries_its_command() {
        let exec = action("exec_command", json!({"cmd": "cargo test"}));
        assert_eq!(exec.action, CanonicalAction::Shell);
        assert_eq!(exec.target.command.as_deref(), Some("cargo test"));
        let shell = action("shell_command", json!({"command": "ls"}));
        assert_eq!(shell.action, CanonicalAction::Shell);
        assert_eq!(shell.target.command.as_deref(), Some("ls"));
    }

    const PATCH: &str = "*** Begin Patch\n*** Update File: src/a.rs\n@@\n-old\n+new\n*** Add File: src/b.rs\n+b\n*** End Patch";

    #[test]
    fn a_patch_is_a_write_to_the_files_it_names() {
        let native = action("apply_patch", json!(PATCH));
        assert_eq!(native.action, CanonicalAction::FileWrite);
        assert_eq!(
            native.target.paths,
            Some(vec!["src/a.rs".to_string(), "src/b.rs".to_string()])
        );
    }

    /// A model with no `apply_patch` tool runs it as a heredoc. That is a file
    /// write, and its input is the patch, as the native tool's is.
    #[test]
    fn a_patch_through_the_shell_is_a_write_too() {
        let command = format!("apply_patch <<'PATCH'\n{PATCH}\nPATCH");
        let input = json!({"cmd": command});
        let mapped = action("exec_command", input.clone());
        assert_eq!(mapped.action, CanonicalAction::FileWrite);
        assert_eq!(mapped.target.paths.as_ref().map(Vec::len), Some(2));
        assert_eq!(input_of(&mapped, &input), json!(PATCH));
        // The phrase inside an echo is not a patch.
        let echoed = action(
            "exec_command",
            json!({"cmd": "echo 'run apply_patch later'"}),
        );
        assert_eq!(echoed.action, CanonicalAction::Shell);
    }

    /// The patch alone doesn't say where its command ran: relative paths are
    /// resolved against the command's `workdir`.
    #[test]
    fn a_patch_through_the_shell_is_where_its_command_ran() {
        let command = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.py\n@@\n-x\n+y\n*** Add File: /abs/b.py\n+b\n*** Update File: c.py\n*** Move to: d.py\n*** End Patch\nPATCH";
        let input = json!({"cmd": command, "workdir": "/repo/sub"});
        let mapped = action("exec_command", input.clone());
        assert_eq!(
            mapped.target.paths,
            Some(vec![
                "/repo/sub/a.py".to_string(),
                "/abs/b.py".to_string(),
                "/repo/sub/c.py".to_string(),
                "/repo/sub/d.py".to_string(),
            ])
        );
        assert_eq!(
            input_of(&mapped, &input),
            json!("*** Begin Patch\n*** Update File: /repo/sub/a.py\n@@\n-x\n+y\n*** Add File: /abs/b.py\n+b\n*** Update File: /repo/sub/c.py\n*** Move to: /repo/sub/d.py\n*** End Patch")
        );
    }

    /// A skill is engaged by reading its `SKILL.md` under an agent home.
    #[test]
    fn reading_a_skills_instructions_is_the_skill() {
        let mapped = action(
            "exec_command",
            json!({"cmd": "cat /Users/me/.codex/skills/tdd/SKILL.md"}),
        );
        assert_eq!(mapped.action, CanonicalAction::Skill);
        assert_eq!(mapped.name.as_deref(), Some("tdd"));
        let project = action("exec_command", json!({"cmd": "cat skills/tdd/SKILL.md"}));
        assert_eq!(
            project.action,
            CanonicalAction::Shell,
            "a project's own skills dir"
        );
    }

    #[test]
    fn the_rest_of_the_vocabulary() {
        let cases = [
            ("spawn_agent", CanonicalAction::TaskSpawn),
            ("update_plan", CanonicalAction::Todo),
            ("view_image", CanonicalAction::FileRead),
            ("web__run", CanonicalAction::Web),
            ("mcp__github__create_pr", CanonicalAction::McpCall),
            ("exec", CanonicalAction::Other),
        ];
        for (name, expected) in cases {
            assert_eq!(action(name, json!({})).action, expected, "{name}");
        }
    }

    #[test]
    fn failure_is_read_from_the_output() {
        assert!(failed(r#"{"output":"x","metadata":{"exit_code":1}}"#));
        assert!(!failed(r#"{"output":"x","metadata":{"exit_code":0}}"#));
        assert!(failed("Process exited with code 2\nboom"));
        assert!(!failed("Exit code: 0\nok"));
        assert!(failed("tool call error: server unavailable"));
        assert!(failed("exec_command failed for `ls`: CreateProcess"));
        // The same, as the `exec` runtime words it.
        assert!(failed(
            "Script error:\nexec_command failed: CreateProcess { message: \"Rejected(\\\"Automatic approval review failed\\\")\" }"
        ));
        assert!(failed("Rejected(\"rejected by user\")"));
        assert!(!failed("all good"));
    }
}
