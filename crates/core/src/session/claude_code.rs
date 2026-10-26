//! Claude Code's tool vocabulary.
//!
//! A port of enterprise's `adapters/claude-code/actions.ts`, the one place that
//! knows Claude Code's tool names. A tool's name and input on the wire are what
//! the model emitted, which is what the transcript recorded too, so the rules
//! carry over unchanged.

use serde_json::Value;

use super::model::{CanonicalAction, Target};

pub struct MappedAction {
    pub action: CanonicalAction,
    pub target: Target,
    /// The specific skill for a `Skill` call, whose raw name is generic.
    pub name: Option<String>,
}

const FILE_WRITE: &[&str] = &["Write", "Edit", "MultiEdit", "NotebookEdit"];
const FILE_READ: &[&str] = &["Read", "NotebookRead"];
const SEARCH: &[&str] = &["Glob", "Grep"];
const WEB: &[&str] = &["WebFetch", "WebSearch"];
const SHELL: &[&str] = &["Bash", "BashOutput", "KillShell", "KillBash"];

pub fn map_action(name: &str, input: &Value) -> MappedAction {
    let string = |key: &str| input.get(key).and_then(Value::as_str).map(str::to_string);
    let mapped = |action, target| MappedAction {
        action,
        target,
        name: None,
    };
    let paths = || Target {
        paths: string("file_path")
            .or_else(|| string("notebook_path"))
            .or_else(|| string("path"))
            .map(|path| vec![path]),
        command: None,
    };

    if name.starts_with("mcp__") {
        mapped(CanonicalAction::McpCall, Target::default())
    } else if FILE_WRITE.contains(&name) {
        mapped(CanonicalAction::FileWrite, paths())
    } else if FILE_READ.contains(&name) {
        mapped(CanonicalAction::FileRead, paths())
    } else if SHELL.contains(&name) {
        let command = Target {
            paths: None,
            command: string("command"),
        };
        mapped(CanonicalAction::Shell, command)
    } else if SEARCH.contains(&name) {
        mapped(CanonicalAction::Search, Target::default())
    } else if name == "Task" || name == "Agent" {
        mapped(CanonicalAction::TaskSpawn, Target::default())
    } else if name == "TodoWrite" {
        mapped(CanonicalAction::Todo, Target::default())
    } else if name == "Skill" {
        MappedAction {
            action: CanonicalAction::Skill,
            target: Target::default(),
            name: string("skill"),
        }
    } else if WEB.contains(&name) {
        mapped(CanonicalAction::Web, Target::default())
    } else {
        mapped(CanonicalAction::Other, Target::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn action(name: &str, input: Value) -> MappedAction {
        map_action(name, &input)
    }

    #[test]
    fn file_tools_carry_their_path() {
        for name in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
            let mapped = action(name, json!({"file_path": "src/a.rs"}));
            assert_eq!(mapped.action, CanonicalAction::FileWrite, "{name}");
            assert_eq!(mapped.target.paths, Some(vec!["src/a.rs".to_string()]));
        }
        let read = action("Read", json!({"file_path": "src/b.rs"}));
        assert_eq!(read.action, CanonicalAction::FileRead);
        assert_eq!(read.target.paths, Some(vec!["src/b.rs".to_string()]));
        let notebook = action("NotebookEdit", json!({"notebook_path": "n.ipynb"}));
        assert_eq!(notebook.target.paths, Some(vec!["n.ipynb".to_string()]));
    }

    #[test]
    fn a_shell_call_carries_its_command() {
        let mapped = action("Bash", json!({"command": "cargo test"}));
        assert_eq!(mapped.action, CanonicalAction::Shell);
        assert_eq!(mapped.target.command.as_deref(), Some("cargo test"));
        for name in ["BashOutput", "KillShell", "KillBash"] {
            assert_eq!(action(name, json!({})).action, CanonicalAction::Shell);
        }
    }

    #[test]
    fn the_rest_of_the_vocabulary() {
        let cases = [
            ("mcp__github__create_pr", CanonicalAction::McpCall),
            ("Glob", CanonicalAction::Search),
            ("Grep", CanonicalAction::Search),
            ("Task", CanonicalAction::TaskSpawn),
            ("Agent", CanonicalAction::TaskSpawn),
            ("TodoWrite", CanonicalAction::Todo),
            ("WebFetch", CanonicalAction::Web),
            ("WebSearch", CanonicalAction::Web),
            ("SomethingNew", CanonicalAction::Other),
        ];
        for (name, expected) in cases {
            assert_eq!(action(name, json!({})).action, expected, "{name}");
        }
    }

    /// A `Skill` call is named for the skill it ran, so skills are groupable.
    #[test]
    fn a_skill_call_is_named_for_its_skill() {
        let mapped = action("Skill", json!({"skill": "frontend-design:frontend-design"}));
        assert_eq!(mapped.action, CanonicalAction::Skill);
        assert_eq!(
            mapped.name.as_deref(),
            Some("frontend-design:frontend-design")
        );
    }
}
