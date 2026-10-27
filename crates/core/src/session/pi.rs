//! pi's tool vocabulary: a port of enterprise's `adapters/pi/actions.ts`. pi
//! engages a skill by reading its instructions, so that read is the skill.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use super::claude_code::MappedAction;
use super::model::{CanonicalAction, Target};

pub fn map_action(name: &str, input: &Value) -> MappedAction {
    let string = |key: &str| input.get(key).and_then(Value::as_str).map(str::to_string);
    let mapped = |action, target| MappedAction {
        action,
        target,
        name: None,
    };
    let path = string("path").or_else(|| string("file_path"));
    let paths = || Target {
        paths: path.clone().map(|path| vec![path]),
        command: None,
    };
    if name.starts_with("mcp__") {
        return mapped(CanonicalAction::McpCall, Target::default());
    }
    match name {
        "write" | "edit" => mapped(CanonicalAction::FileWrite, paths()),
        "read" => match path.as_deref().and_then(skill_read) {
            Some(skill) => MappedAction {
                action: CanonicalAction::Skill,
                target: Target::default(),
                name: Some(skill),
            },
            None => mapped(CanonicalAction::FileRead, paths()),
        },
        "bash" => mapped(
            CanonicalAction::Shell,
            Target {
                paths: None,
                command: string("command"),
            },
        ),
        "grep" | "find" | "ls" => mapped(CanonicalAction::Search, Target::default()),
        _ => mapped(CanonicalAction::Other, Target::default()),
    }
}

/// The skill a read engages: `<...>/skills/<name>/SKILL.md`, or pi's
/// single-file `<...>/.pi/skills/<name>.md`. Only under a `skills/` segment,
/// so an ordinary read never matches.
fn skill_read(path: &str) -> Option<String> {
    static DIR: OnceLock<Regex> = OnceLock::new();
    static ROOT: OnceLock<Regex> = OnceLock::new();
    let path = path.replace('\\', "/");
    if !path.starts_with("skills/") && !path.contains("/skills/") {
        return None;
    }
    let dir = DIR.get_or_init(|| Regex::new(r"/([^/]+)/SKILL\.md$").expect("literal pattern"));
    let root =
        ROOT.get_or_init(|| Regex::new(r"/\.pi/skills/([^/]+)\.md$").expect("literal pattern"));
    dir.captures(&path)
        .or_else(|| root.captures(&path))
        .map(|c| c[1].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pis_vocabulary() {
        let edit = map_action("edit", &json!({"path": "src/a.rs"}));
        assert_eq!(edit.action, CanonicalAction::FileWrite);
        assert_eq!(edit.target.paths, Some(vec!["src/a.rs".to_string()]));
        let read = map_action("read", &json!({"path": "src/b.rs"}));
        assert_eq!(read.action, CanonicalAction::FileRead);
        let bash = map_action("bash", &json!({"command": "ls"}));
        assert_eq!(bash.target.command.as_deref(), Some("ls"));
        for name in ["grep", "find", "ls"] {
            assert_eq!(map_action(name, &json!({})).action, CanonicalAction::Search);
        }
        assert_eq!(
            map_action("mcp__x__y", &json!({})).action,
            CanonicalAction::McpCall
        );
    }

    #[test]
    fn reading_a_skills_instructions_is_the_skill() {
        let dir = map_action("read", &json!({"path": "/home/me/.pi/skills/tdd/SKILL.md"}));
        assert_eq!(dir.action, CanonicalAction::Skill);
        assert_eq!(dir.name.as_deref(), Some("tdd"));
        let root = map_action("read", &json!({"path": "/home/me/.pi/skills/review.md"}));
        assert_eq!(root.name.as_deref(), Some("review"));
        let plain = map_action("read", &json!({"path": "docs/SKILL.md"}));
        assert_eq!(
            plain.action,
            CanonicalAction::FileRead,
            "no skills/ segment"
        );
    }
}
