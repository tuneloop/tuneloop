//! Google Antigravity (`agy` CLI, Antigravity IDE, Antigravity 2.0) tool
//! vocabulary for session assembly.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

use super::claude_code::MappedAction;
use super::model::{CanonicalAction, Target};

pub fn map_action(name: &str, input: &Value) -> MappedAction {
    let string = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let mapped = |action, target| MappedAction {
        action,
        target,
        name: None,
    };

    let file_path = string("Path")
        .or_else(|| string("TargetFile"))
        .or_else(|| string("AbsolutePath"))
        .or_else(|| string("path"))
        .or_else(|| string("file_path"));
    let paths_target = || Target {
        paths: file_path.clone().map(|p| vec![p]),
        command: None,
    };

    if name.starts_with("mcp__") || name.starts_with("mcp_") {
        return mapped(CanonicalAction::McpCall, Target::default());
    }

    match name {
        "write_file"
        | "write_to_file"
        | "edit_file"
        | "sed_file"
        | "replace_file_content"
        | "multi_replace_file_content" => mapped(CanonicalAction::FileWrite, paths_target()),
        "read_file" | "view_file" => match file_path.as_deref().and_then(skill_read) {
            Some(skill) => MappedAction {
                action: CanonicalAction::Skill,
                target: Target::default(),
                name: Some(skill),
            },
            None => mapped(CanonicalAction::FileRead, paths_target()),
        },
        "run_command" => mapped(
            CanonicalAction::Shell,
            Target {
                paths: None,
                command: string("CommandLine").or_else(|| string("command")),
            },
        ),
        "manage_task" => {
            let cmd = match (string("Action"), string("TaskId")) {
                (Some(action), Some(task_id)) => Some(format!("manage_task {action} {task_id}")),
                (Some(action), None) => Some(format!("manage_task {action}")),
                _ => None,
            };
            mapped(
                CanonicalAction::Shell,
                Target {
                    paths: None,
                    command: cmd,
                },
            )
        }
        "grep_search" | "find_by_name" | "list_dir" | "code_search" | "view_file_outline"
        | "view_code_item" => {
            let search_path = string("SearchPath")
                .or_else(|| string("SearchDirectory"))
                .or_else(|| string("DirectoryPath"))
                .or_else(|| string("File"))
                .or(file_path);
            mapped(
                CanonicalAction::Search,
                Target {
                    paths: search_path.map(|p| vec![p]),
                    command: None,
                },
            )
        }
        "invoke_subagent" | "run_workflow" | "swarm" => {
            mapped(CanonicalAction::TaskSpawn, Target::default())
        }
        "update_steps" => mapped(CanonicalAction::Todo, Target::default()),
        "search_web" | "read_url_content" => mapped(CanonicalAction::Web, Target::default()),
        "call_mcp_tool" | "list_resources" | "read_resource" => {
            mapped(CanonicalAction::McpCall, Target::default())
        }
        _ => mapped(CanonicalAction::Other, Target::default()),
    }
}

/// Detect Antigravity skill activation via `read_file` on `<...>/skills/<name>/SKILL.md`.
fn skill_read(path: &str) -> Option<String> {
    static SKILL_DIR: OnceLock<Regex> = OnceLock::new();
    let normalized = path.replace('\\', "/");
    if !normalized.starts_with("skills/") && !normalized.contains("/skills/") {
        return None;
    }
    let re = SKILL_DIR
        .get_or_init(|| Regex::new(r"(?:^|/)skills/([^/]+)/SKILL\.md$").expect("literal pattern"));
    re.captures(&normalized).map(|c| c[1].to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn maps_antigravity_tools_to_canonical_actions() {
        let edit = map_action("edit_file", &json!({"Path": "/repo/src/a.rs"}));
        assert_eq!(edit.action, CanonicalAction::FileWrite);
        assert_eq!(
            edit.target.paths.as_deref(),
            Some(&["/repo/src/a.rs".to_string()][..])
        );

        let skill = map_action(
            "read_file",
            &json!({"Path": "/Users/me/.gemini/config/skills/tuneloop-router-ops/SKILL.md"}),
        );
        assert_eq!(skill.action, CanonicalAction::Skill);
        assert_eq!(skill.name.as_deref(), Some("tuneloop-router-ops"));

        let read = map_action("read_file", &json!({"Path": "/repo/SKILL.md"}));
        assert_eq!(read.action, CanonicalAction::FileRead);

        let cmd = map_action("run_command", &json!({"CommandLine": "cargo test"}));
        assert_eq!(cmd.action, CanonicalAction::Shell);
        assert_eq!(cmd.target.command.as_deref(), Some("cargo test"));

        assert_eq!(
            map_action("invoke_subagent", &json!({"TypeName": "research"})).action,
            CanonicalAction::TaskSpawn
        );
        assert_eq!(
            map_action("update_steps", &json!({"steps": []})).action,
            CanonicalAction::Todo
        );
        assert_eq!(
            map_action("search_web", &json!({"query": "rust"})).action,
            CanonicalAction::Web
        );
        assert_eq!(
            map_action("call_mcp_tool", &json!({"ServerName": "atlassian"})).action,
            CanonicalAction::McpCall
        );
    }
}
