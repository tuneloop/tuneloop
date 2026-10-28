//! Task mining's segmenter: one rebuilt session into the candidate tasks a
//! dataset is mined from (docs/session-analytics.md, E7).
//!
//! A task is a maximal run of a thread's turns with the same `task_type`, as
//! the router's own classifier labelled them under the organization's
//! published question (`Store::turn_labels`). Nothing else breaks a run.
//! Enterprise's flags and drop rules (an approval start, a context load, a
//! single turn) were tuned to one team's sessions and are not carried over;
//! whether a task is worth replaying is the verifier's call, on what drafting
//! builds.
//!
//! - **A turn opens at a developer's message**: a user message whose
//!   `requestId` is a request the router read as a turn of its own (`turn_kind`
//!   user, or subagent for a subagent's brief), the router's definition just
//!   as the labels are its. A message of tool results is not one.
//! - **What a rewind left is not segmented** (`abandoned` on the document).
//! - **A turn with no label continues the task it falls in**, as routing holds
//!   its model on an unlabelled turn. Turns before the first labelled one open
//!   the first task.
//! - **Each thread is segmented on its own**, so a subagent's run is a task of
//!   its own, labelled on its brief.
//! - **A task's other signals are the majority of its turns'.** A tie goes to
//!   the value the organization declared first: for the seed's complexity, the
//!   lower one, as its "pick the LOWER one" asks.

use std::collections::BTreeMap;

use crate::session::model::{ContentBlock, Event, Session, UserMessage};
use crate::signal::{Labels, Signals};

/// Bumped whenever the same session and labels would segment differently.
/// Candidates record it, so a dataset reads only those this version cut.
pub const SEGMENTER_VERSION: i32 = 1;

/// The signal tasks are split on.
pub const TASK_TYPE: &str = "task_type";

/// The main thread's name where a candidate names its thread.
pub const MAIN: &str = "main";

/// A task's first message is kept to this many characters: enough to
/// recognise it in a list.
const PROMPT_CHARS: usize = 500;

/// One candidate task.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    /// [`MAIN`], or the subagent whose run it is.
    pub agent_id: String,
    /// The requests that opened its first and its last turn.
    pub first_request_id: String,
    pub last_request_id: String,
    pub turns: usize,
    pub task_type: String,
    /// Every signal's value for the task, `task_type` included.
    pub labels: Labels,
    /// What the developer asked at its start, on one line.
    pub first_prompt: Option<String>,
}

/// The session's candidate tasks, thread by thread: the main thread's, then
/// each subagent's in the order it first spoke.
///
/// `openings` is every request in the session that opened a turn, with the
/// labels the question gave it, if any.
pub fn segment(
    session: &Session,
    openings: &BTreeMap<String, Option<Labels>>,
    signals: &Signals,
) -> Vec<Candidate> {
    // Each thread's turns, in order.
    let mut threads: Vec<(&str, Vec<Turn<'_>>)> = Vec::new();
    let mut opened: std::collections::HashSet<&str> = Default::default();
    for event in &session.events {
        let Event::User(message) = event else {
            continue;
        };
        let Some(request) = message.request_id.as_deref() else {
            continue;
        };
        let Some(labels) = openings.get(request) else {
            continue;
        };
        // A request that placed two messages opened one turn, at the first.
        if message.abandoned || !opened.insert(request) {
            continue;
        }
        let agent = message.agent_id.as_deref().unwrap_or(MAIN);
        let turn = Turn {
            request,
            labels: labels.as_ref(),
            message,
        };
        match threads.iter_mut().find(|(a, _)| *a == agent) {
            Some((_, turns)) => turns.push(turn),
            None => threads.push((agent, vec![turn])),
        }
    }
    threads
        .iter()
        .flat_map(|(agent, turns)| {
            runs(turns)
                .into_iter()
                .map(|task| candidate(agent, &task, signals))
        })
        .collect()
}

struct Turn<'a> {
    request: &'a str,
    labels: Option<&'a Labels>,
    message: &'a UserMessage,
}

/// A thread's turns as tasks: a new one wherever `task_type` changes.
fn runs<'t, 'a>(turns: &'t [Turn<'a>]) -> Vec<Vec<&'t Turn<'a>>> {
    let mut tasks: Vec<Vec<&Turn>> = Vec::new();
    let mut current: Option<&str> = None;
    let mut before_any: Vec<&Turn> = Vec::new();
    for turn in turns {
        match turn
            .labels
            .and_then(|l| l.get(TASK_TYPE))
            .map(String::as_str)
        {
            Some(task_type) if current == Some(task_type) => {
                tasks.last_mut().expect("a current task").push(turn)
            }
            Some(task_type) => {
                let mut task = std::mem::take(&mut before_any);
                task.push(turn);
                tasks.push(task);
                current = Some(task_type);
            }
            None => match tasks.last_mut() {
                Some(task) => task.push(turn),
                None => before_any.push(turn),
            },
        }
    }
    tasks
}

fn candidate(agent: &str, task: &[&Turn<'_>], signals: &Signals) -> Candidate {
    let (first, last) = (task[0], task[task.len() - 1]);
    let names: std::collections::BTreeSet<&str> = task
        .iter()
        .filter_map(|turn| turn.labels)
        .flat_map(|labels| labels.keys().map(String::as_str))
        .collect();
    let labels: Labels = names
        .into_iter()
        .map(|name| {
            let values: Vec<&str> = task
                .iter()
                .filter_map(|turn| turn.labels?.get(name))
                .map(String::as_str)
                .collect();
            (name.to_string(), majority(&values, name, signals))
        })
        .collect();
    Candidate {
        agent_id: agent.to_string(),
        first_request_id: first.request.to_string(),
        last_request_id: last.request.to_string(),
        turns: task.len(),
        task_type: labels.get(TASK_TYPE).cloned().unwrap_or_default(),
        labels,
        first_prompt: prompt_of(first.message),
    }
}

/// The value most of a task's turns were given. A tie goes to the value the
/// signal declares first, and among values it does not declare (a header's)
/// to the one seen first.
fn majority(values: &[&str], name: &str, signals: &Signals) -> String {
    let declared = |value: &str| {
        signals
            .get(name)
            .and_then(|signal| signal.value_names().position(|v| v == value))
            .unwrap_or(usize::MAX)
    };
    let seen = |value: &str| {
        values
            .iter()
            .position(|v| *v == value)
            .unwrap_or(usize::MAX)
    };
    let count = |value: &str| values.iter().filter(|v| **v == value).count();
    values
        .iter()
        .copied()
        .min_by_key(|v| (std::cmp::Reverse(count(v)), declared(v), seen(v)))
        .unwrap_or_default()
        .to_string()
}

/// What the developer asked in a message, on one line: its first text block
/// that is not a reminder or the agent's own machinery.
fn prompt_of(message: &UserMessage) -> Option<String> {
    message.blocks.iter().find_map(|block| {
        let ContentBlock::Text { text } = block else {
            return None;
        };
        let text = crate::turn::strip_reminders(text);
        if text.is_empty() || crate::turn::is_synthetic(&text) {
            return None;
        }
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        Some(line.chars().take(PROMPT_CHARS).collect())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::model::{Project, Raw, TokenUsage};

    /// A user message on `agent`'s thread, placed from `request`.
    fn says(text: &str, request: &str, agent: Option<&str>) -> Event {
        Event::User(UserMessage {
            uuid: None,
            parent_uuid: None,
            ts: None,
            is_sidechain: agent.is_some(),
            agent_id: agent.map(str::to_string),
            abandoned: false,
            request_id: Some(request.to_string()),
            text: text.to_string(),
            blocks: vec![ContentBlock::Text {
                text: text.to_string(),
            }],
        })
    }

    fn session(events: Vec<Event>) -> Session {
        Session {
            id: "claude-code:s1".into(),
            session_id: "s1".into(),
            source: "claude-code".into(),
            provider: "anthropic".into(),
            project: Project::default(),
            started_at: None,
            ended_at: None,
            models: vec![],
            tokens: TokenUsage::default(),
            events,
            tool_calls: vec![],
            subagents: None,
            git: None,
            raw: Raw {
                path: "gateway".into(),
                content_hash: "h".into(),
            },
        }
    }

    /// The labels of an opening request: a task type, and a complexity
    /// unless it is empty.
    fn labelled(task_type: &str, complexity: &str) -> Option<Labels> {
        let mut labels = Labels::from([(TASK_TYPE.to_string(), task_type.to_string())]);
        if !complexity.is_empty() {
            labels.insert("complexity".into(), complexity.into());
        }
        Some(labels)
    }

    fn openings(rows: &[(&str, Option<Labels>)]) -> BTreeMap<String, Option<Labels>> {
        rows.iter()
            .map(|(id, labels)| (id.to_string(), labels.clone()))
            .collect()
    }

    /// Each candidate as its thread, span, turn count and type.
    fn spans(candidates: &[Candidate]) -> Vec<(&str, &str, &str, usize, &str)> {
        candidates
            .iter()
            .map(|c| {
                (
                    c.agent_id.as_str(),
                    c.first_request_id.as_str(),
                    c.last_request_id.as_str(),
                    c.turns,
                    c.task_type.as_str(),
                )
            })
            .collect()
    }

    #[test]
    fn a_task_is_a_run_of_turns_of_one_type() {
        let s = session(vec![
            says("add the endpoint", "r1", None),
            says("and its test", "r2", None),
            says("how does auth work here?", "r3", None),
            says("now the client", "r4", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r1", labelled("coding:implement", "")),
                ("r2", labelled("coding:implement", "")),
                ("r3", labelled("coding:explore", "")),
                ("r4", labelled("coding:implement", "")),
            ]),
            &Signals::seed(),
        );
        assert_eq!(
            spans(&got),
            [
                ("main", "r1", "r2", 2, "coding:implement"),
                ("main", "r3", "r3", 1, "coding:explore"),
                ("main", "r4", "r4", 1, "coding:implement"),
            ]
        );
        assert_eq!(got[0].first_prompt.as_deref(), Some("add the endpoint"));
    }

    /// A message of tool results was placed from a continuation, which opens
    /// no turn: it is part of the task it falls in, not a turn of it.
    #[test]
    fn a_message_of_tool_results_is_not_a_turn() {
        let s = session(vec![
            says("add the endpoint", "r1", None),
            Event::User(UserMessage {
                text: String::new(),
                blocks: vec![ContentBlock::ToolResult {
                    tool_use_id: "tu_1".into(),
                    is_error: false,
                    content: serde_json::json!("ok"),
                }],
                ..match says("", "c1", None) {
                    Event::User(u) => u,
                    _ => unreachable!(),
                }
            }),
            says("now its test", "r2", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r1", labelled("coding:implement", "")),
                ("r2", labelled("coding:implement", "")),
            ]),
            &Signals::seed(),
        );
        assert_eq!(spans(&got), [("main", "r1", "r2", 2, "coding:implement")]);
    }

    #[test]
    fn an_unlabelled_turn_continues_its_task_and_those_before_any_label_open_the_first() {
        let s = session(vec![
            says("hello", "r0", None),
            says("plan the migration", "r1", None),
            says("ok", "r2", None),
            says("it fails on 024", "r3", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r0", None),
                ("r1", labelled("coding:plan", "")),
                ("r2", None),
                ("r3", labelled("coding:debug", "")),
            ]),
            &Signals::seed(),
        );
        assert_eq!(
            spans(&got),
            [
                ("main", "r0", "r2", 3, "coding:plan"),
                ("main", "r3", "r3", 1, "coding:debug"),
            ]
        );
    }

    #[test]
    fn what_a_rewind_left_is_not_segmented() {
        let mut left = says("explain the cache instead", "r2", None);
        if let Event::User(u) = &mut left {
            u.abandoned = true;
        }
        let s = session(vec![
            says("add the endpoint", "r1", None),
            left,
            says("and its test", "r3", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r1", labelled("coding:implement", "")),
                ("r2", labelled("coding:explore", "")),
                ("r3", labelled("coding:implement", "")),
            ]),
            &Signals::seed(),
        );
        assert_eq!(spans(&got), [("main", "r1", "r3", 2, "coding:implement")]);
    }

    #[test]
    fn a_subagents_run_is_a_task_of_its_own() {
        let s = session(vec![
            says("fix the writer", "r1", None),
            says("Find where the writer drops records.", "a1", Some("ag_1")),
            says("now the docs", "r2", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r1", labelled("coding:debug", "")),
                ("a1", labelled("coding:explore", "")),
                ("r2", labelled("coding:debug", "")),
            ]),
            &Signals::seed(),
        );
        assert_eq!(
            spans(&got),
            [
                ("main", "r1", "r2", 2, "coding:debug"),
                ("ag_1", "a1", "a1", 1, "coding:explore"),
            ]
        );
    }

    #[test]
    fn a_tasks_other_signals_are_its_turns_majority_and_a_tie_takes_the_first_declared() {
        let s = session(vec![
            says("a", "r1", None),
            says("b", "r2", None),
            says("c", "r3", None),
            says("d", "r4", None),
            says("e", "r5", None),
        ]);
        let got = segment(
            &s,
            &openings(&[
                ("r1", labelled("coding:implement", "substantial")),
                ("r2", labelled("coding:implement", "routine")),
                ("r3", labelled("coding:implement", "substantial")),
                // A tie: the seed declares routine before substantial.
                ("r4", labelled("coding:plan", "substantial")),
                ("r5", labelled("coding:plan", "routine")),
            ]),
            &Signals::seed(),
        );
        let complexity: Vec<&str> = got
            .iter()
            .map(|c| c.labels["complexity"].as_str())
            .collect();
        assert_eq!(complexity, ["substantial", "routine"]);
        assert_eq!(got[0].labels[TASK_TYPE], "coding:implement");
    }

    /// What the developer asked, without what the agent wrapped it in.
    #[test]
    fn a_tasks_first_prompt_leaves_out_reminders_and_machinery() {
        let s = session(vec![Event::User(UserMessage {
            blocks: vec![
                ContentBlock::Text {
                    text: "<system-reminder>CLAUDE.md says…</system-reminder>".into(),
                },
                ContentBlock::Text {
                    text: "[Request interrupted by user]".into(),
                },
                ContentBlock::Text {
                    text: "fix   the\nflaky test".into(),
                },
            ],
            ..match says("", "r1", None) {
                Event::User(u) => u,
                _ => unreachable!(),
            }
        })]);
        let got = segment(
            &s,
            &openings(&[("r1", labelled("coding:debug", ""))]),
            &Signals::seed(),
        );
        assert_eq!(got[0].first_prompt.as_deref(), Some("fix the flaky test"));
    }
}
