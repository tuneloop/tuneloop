//! opencode's tool vocabulary: a port of enterprise's
//! `adapters/opencode/actions.ts`. opencode names its tools in lower case, and
//! its file tools take `filePath`. Its `task` tool has since been renamed
//! `subagent` (`packages/core/src/tool/plugin/subagent.ts`); both spawn.

use serde_json::Value;

use super::claude_code::MappedAction;
use super::model::{CanonicalAction, Target};

const FILE_WRITE: &[&str] = &["write", "edit", "apply_patch"];
const FILE_READ: &[&str] = &["read"];
const SEARCH: &[&str] = &["grep", "glob", "list"];
const WEB: &[&str] = &["webfetch", "websearch"];
const TODO: &[&str] = &["todowrite", "todoread"];

pub fn map_action(name: &str, input: &Value) -> MappedAction {
    let string = |key: &str| input.get(key).and_then(Value::as_str).map(str::to_string);
    let mapped = |action, target| MappedAction {
        action,
        target,
        name: None,
    };
    let paths = || Target {
        paths: string("filePath")
            .or_else(|| string("file_path"))
            .or_else(|| string("path"))
            .map(|path| vec![path]),
        command: None,
    };
    let tool = name.to_lowercase();
    let tool = tool.as_str();
    if FILE_WRITE.contains(&tool) {
        mapped(CanonicalAction::FileWrite, paths())
    } else if FILE_READ.contains(&tool) {
        mapped(CanonicalAction::FileRead, paths())
    } else if tool == "bash" {
        let command = Target {
            paths: None,
            command: string("command"),
        };
        mapped(CanonicalAction::Shell, command)
    } else if SEARCH.contains(&tool) {
        mapped(CanonicalAction::Search, Target::default())
    } else if tool == "task" || tool == "subagent" {
        mapped(CanonicalAction::TaskSpawn, Target::default())
    } else if TODO.contains(&tool) {
        mapped(CanonicalAction::Todo, Target::default())
    } else if tool == "skill" {
        MappedAction {
            action: CanonicalAction::Skill,
            target: Target::default(),
            name: string("name").or_else(|| string("skill")),
        }
    } else if WEB.contains(&tool) {
        mapped(CanonicalAction::Web, Target::default())
    } else {
        mapped(CanonicalAction::Other, Target::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn opencodes_vocabulary() {
        let write = map_action("edit", &json!({"filePath": "src/a.ts"}));
        assert_eq!(write.action, CanonicalAction::FileWrite);
        assert_eq!(write.target.paths, Some(vec!["src/a.ts".to_string()]));
        let read = map_action("Read", &json!({"filePath": "src/b.ts"}));
        assert_eq!(
            read.action,
            CanonicalAction::FileRead,
            "matched in any case"
        );
        let bash = map_action("bash", &json!({"command": "npm test"}));
        assert_eq!(bash.action, CanonicalAction::Shell);
        assert_eq!(bash.target.command.as_deref(), Some("npm test"));
        let skill = map_action("skill", &json!({"name": "tdd"}));
        assert_eq!(skill.action, CanonicalAction::Skill);
        assert_eq!(skill.name.as_deref(), Some("tdd"));
        let cases = [
            ("apply_patch", CanonicalAction::FileWrite),
            ("glob", CanonicalAction::Search),
            ("list", CanonicalAction::Search),
            ("task", CanonicalAction::TaskSpawn),
            ("subagent", CanonicalAction::TaskSpawn),
            ("todowrite", CanonicalAction::Todo),
            ("webfetch", CanonicalAction::Web),
            ("lsp", CanonicalAction::Other),
        ];
        for (name, expected) in cases {
            assert_eq!(map_action(name, &json!({})).action, expected, "{name}");
        }
    }
}
