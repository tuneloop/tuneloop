//! The dimensions a routing rule can match on, as data.
//!
//! `docs/internal/signals.md` is the design. Before it, every dimension was a Rust enum
//! and each new one cost an enum, a `Vocabulary` field, a `RoutingError`
//! variant, a migration and a picker. A signal is instead a row: a name, a
//! method that says where a value comes from, and — for `llm` signals — the
//! closed set of values the classifier may answer with.
//!
//! `harness_prompt` is deliberately **not** a signal (§2). It is derived by the
//! gateway from the request's own shape, its value set is the platform's, and
//! it stays its own field on [`crate::routing::Match`].

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Where a signal's value comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    /// One field of the single classifier tool call. The declared value set
    /// *is* the schema's `enum`.
    Llm,
    /// Read from `x-tuneloop-<name>` on the request. No declared value set: the
    /// motivating case is `repo`, whose values are whatever repositories the
    /// organization has.
    Header,
}

impl Method {
    pub const ALL: [Method; 2] = [Method::Llm, Method::Header];

    pub fn as_str(self) -> &'static str {
        match self {
            Method::Llm => "llm",
            Method::Header => "header",
        }
    }
}

/// One value an `llm` signal may take.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SignalValue {
    pub name: String,
    /// Rendered under the signal in the classifier prompt when non-empty.
    #[serde(default)]
    pub description: String,
}

/// A named classification of a turn.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Signal {
    /// The key in `match:`, in the row's `signals` object and in a group-by.
    pub name: String,
    pub method: Method,
    /// What this signal means, handed to the classifier.
    #[serde(default)]
    pub description: String,
    /// The closed set a value comes from, in order. Required for `llm`,
    /// absent for `header`.
    #[serde(default)]
    pub values: Vec<SignalValue>,
}

impl Signal {
    /// Whether this signal's values can be enumerated, so a rule's coverage
    /// on it is a finite set rather than a list of patterns.
    pub fn is_declared(&self) -> bool {
        self.method == Method::Llm
    }

    pub fn value_names(&self) -> impl Iterator<Item = &str> {
        self.values.iter().map(|v| v.name.as_str())
    }

    /// Every label the classifier may give this signal: the organization's
    /// values in order, then [`NOT_ENOUGH_DATA`]. Nothing for a `header`
    /// signal, which is read rather than answered.
    ///
    /// This, not [`Signal::value_names`], is the schema's `enum`, what a
    /// response is checked against, and what a rule's pattern may cover. The
    /// declared values are the organization's to edit; the reserved one is the
    /// platform's, so it is appended here rather than stored with them.
    pub fn answers(&self) -> impl Iterator<Item = &str> {
        // A header signal has no values: `Signals::check` refuses one with any.
        self.value_names()
            .chain(self.is_declared().then_some(NOT_ENOUGH_DATA))
    }
}

/// The answer every `llm` signal has besides its own values: the contents
/// that decide it aren't in the conversation yet.
///
/// For a pointer ask -- "review PR 85", "fix TICKET-12" -- the words say little
/// about the work, and what decides `task_type` and `complexity` is the thing
/// pointed at. Asked to choose anyway, the classifier picks from the words and
/// a 2,400-line review was labelled `routine`. With this it can say it was not
/// told, a rule may route that, and a re-run once the agent has read the
/// thing can answer (docs/internal/classifier-not-enough-data.md).
///
/// Named for its purpose rather than `unknown`, because the classifier model
/// reads the name too. Reserved: no organization's value may take it, and it is
/// never one of an organization's stored values, so it cannot be deleted.
pub const NOT_ENOUGH_DATA: &str = "not-enough-data";

/// An organization's signals, in order.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Signals(pub Vec<Signal>);

impl Default for Signals {
    /// The seed: what a document with no `signals:` block means, and exactly
    /// the two dimensions this gateway had before signals existed.
    fn default() -> Self {
        Signals::seed()
    }
}

impl Signals {
    /// `task_type` and `complexity`: their values, and everything the
    /// classifier is told about each.
    ///
    /// **Each signal carries its own instructions.** What a `task_type` value
    /// means, where one task ends and the next begins, and `complexity`'s
    /// tie-break all live here, on the signal and its values, rather than in
    /// the shared prompt -- which says only what holds for any signal (see
    /// [`crate::classify::DEFAULT_SYSTEM_TEMPLATE`]). So an organization that
    /// renames a value or adds a signal gets a prompt about its own signals,
    /// and a decision model's `choices` carry each value's definition.
    ///
    /// **This is data, not a type.** Before signals.md these were the enums
    /// `TaskType` and `Complexity`, ported exactly from `classify-turns.ts`;
    /// they are now the list a migration copies into an organization once,
    /// and after that the organization's own rows are the authority. An
    /// organization may delete `other` or add `coding:migration`, and nothing
    /// in this binary has an opinion about it.
    pub fn seed() -> Self {
        let values = |values: &[(&str, &str)]| {
            values
                .iter()
                .map(|(name, description)| SignalValue {
                    name: name.to_string(),
                    description: description.to_string(),
                })
                .collect()
        };
        Signals(vec![
            Signal {
                name: "task_type".into(),
                method: Method::Llm,
                description: SEED_TASK_TYPE_DESCRIPTION.into(),
                values: values(&SEED_TASK_TYPES),
            },
            Signal {
                name: "complexity".into(),
                method: Method::Llm,
                description: "how big the TASK this turn advances looked WHEN IT\n\
                              WAS ASKED \u{2014} no hindsight. Complexity belongs to the task, so every turn\n\
                              inside it inherits it: \"do phase 5 now\" inside a multi-phase build is\n\
                              substantial, because the task is the build, not the phase.\n\
                              Unsure between two levels? Pick the LOWER one."
                    .into(),
                values: values(&SEED_COMPLEXITIES),
            },
        ])
    }

    pub fn get(&self, name: &str) -> Option<&Signal> {
        self.0.iter().find(|s| s.name == name)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Signal> {
        self.0.iter()
    }

    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|s| s.name.as_str())
    }
}

/// What `task_type` is, and where one task ends and the next begins.
///
/// The phases are `task_type`'s vocabulary, so they are here rather than in
/// the shared prompt, which says only that a change of phase starts a new
/// task. Explore is a phase: "how should we restructure this?" after "how does
/// this work?" moves from explore to plan.
const SEED_TASK_TYPE_DESCRIPTION: &str =
    "the USER'S GOAL, not the agent's activity (an implement task
where the agent reads code all turn is still coding:implement). A question
inside an implementation is coding:implement, not coding:explore. For a turn
that starts a new task, the DELIVERABLE the user wants.
Its phases are DIFFERENT tasks even on the same subject: understanding how
something works (explore), deciding how to change it (plan), building it
(implement), and testing it as an ask of its own (testing). \"How does this
work?\" \u{2192} explore; \"how should we structure this?\" \u{2192} plan; \"ok, implement it\"
\u{2192} a new implement task starts there.
But execution keeps its satellites: while building, fixing what was just built
(its test fails, review findings on its fresh code), clarifying the plan being
executed, and tests that ride along with the build (\"implement X with tests\")
all stay coding:implement.
Watching a feature's output to understand its behaviour is coding:explore, not
testing or debug.";

/// `task_type`'s seed values, in `classify-turns.ts`'s order, each with the
/// deliverable it names.
pub const SEED_TASK_TYPES: [(&str, &str); 10] = [
    (
        "coding:plan",
        "a decision about how to build something (\"how should we\u{2026}\", weighing \
         options or trade-offs). A decision is a deliverable: plan applies even though no \
         change is requested yet. Judgment on an approach not yet built is plan.",
    ),
    ("coding:implement", "new code or changed behavior"),
    (
        "coding:debug",
        "something broken BEFORE this task started, made to work again. Diagnosing a \
         reported problem is debug even while every turn is a question \u{2014} the \
         deliverable is the thing working again. Analyzing data from production or \
         elsewhere is typically debug.",
    ),
    ("coding:review", "judgment on written code or a diff"),
    (
        "coding:explore",
        "an answer about how things currently work: the code, the repository, what has \
         changed in it",
    ),
    (
        "coding:testing",
        "tests or a verification pass as the ask in itself",
    ),
    ("writing:doc", "a document"),
    ("writing:email", "a message to humans"),
    ("writing:summary", "a summary"),
    (
        "other",
        "harness machinery with NO work in flight. The same content while a task is in \
         flight belongs to that task.",
    ),
];

/// `complexity`'s seed values, in `classify-turns.ts`'s order, with the
/// descriptions the prompt has always carried under them.
pub const SEED_COMPLEXITIES: [(&str, &str); 4] = [
    (
        "trivial",
        "one-liner; no thought required (typo, rename, bump a constant)",
    ),
    ("routine", "clear scope, known shape, one or two files"),
    (
        "substantial",
        "multi-file, design decisions needed, but bounded",
    ),
    ("open-ended", "ambiguous scope, exploratory, will iterate"),
];

/// What one turn carries: a value per signal it has, keyed by signal name.
pub type Labels = BTreeMap<String, String>;

/// The longest header value a `header` signal will carry.
///
/// **The cap is the whole defence** (signals.md §7), and it is enough because a
/// header value never reaches the classifier prompt (§5): the value lands on a
/// row, in a pin and in a string comparison, and nowhere a model reads it.
pub const MAX_HEADER_VALUE_LEN: usize = 200;

/// The request header a `header` signal reads: `x-tuneloop-<name>`, with `_`
/// spelled `-`.
///
/// Not cosmetic. nginx drops header names containing underscores by default
/// (`underscores_in_headers off`), and a self-hosted gateway behind one would
/// see the signal as silently absent.
pub fn header_name(signal: &str) -> String {
    format!("x-tuneloop-{}", signal.replace('_', "-"))
}

/// Every `header` signal this request carries, read and cleaned.
///
/// A value is trimmed, and dropped rather than repaired if it is empty, longer
/// than [`MAX_HEADER_VALUE_LEN`], or anything but printable ASCII. Dropped
/// rather than truncated: a truncated value is a *different* value, and a rule
/// that matched it would be routing on something the client never sent.
///
/// **Not a security boundary.** Any client can claim any value, and a rule on
/// one routes whoever says so (§7) -- which is accepted, because a client that
/// wants a model can already name it, and this value is recorded on the row
/// where naming a model is not.
pub fn read_headers<'a>(signals: &Signals, header: impl Fn(&str) -> Option<&'a str>) -> Labels {
    signals
        .header()
        .filter_map(|signal| {
            let value = header(&header_name(&signal.name))?.trim();
            let usable = !value.is_empty()
                && value.len() <= MAX_HEADER_VALUE_LEN
                && value.bytes().all(|b| b.is_ascii_graphic() || b == b' ');
            usable.then(|| (signal.name.clone(), value.to_string()))
        })
        .collect()
}

/// At most this many `llm` signals. The one bound with teeth: the tool
/// schema's output tokens scale with it, and so does the wait in front of a
/// developer's first token (signals.md §10).
pub const MAX_LLM_SIGNALS: usize = 8;
pub const MAX_VALUES: usize = 32;
pub const MAX_VALUE_LEN: usize = 64;

/// Names a signal may not take, because `x-tuneloop-<name>` already means
/// something or because the name is already a key in `match:`.
///
/// Checked on the name rather than at request time: a signal that cannot be
/// read is a configuration error, not a runtime miss (§7).
pub const RESERVED: [&str; 3] = [
    // `x-tuneloop-key` is the gateway credential. A signal reading it would
    // put a secret on the row and into a routing rule.
    "key",
    // `x-tuneloop-route-model` is a response header: what served the request.
    "route_model",
    // Already a key in `match:`, derived by the gateway rather than defined.
    "harness_prompt",
];

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SignalError {
    #[error(
        "signal `{0}`: names are [a-z][a-z0-9_]* -- a signal name is a key in `match:`, a key \
         on the row, and (with `_` as `-`) a header name"
    )]
    BadName(String),
    #[error("signal `{0}` is defined twice")]
    Duplicate(String),
    #[error(
        "signal `{0}` is reserved: the name already means something else to the gateway -- \
         `x-tuneloop-{header}`, a `match:` key, or a field of the classifier's answer",
        header = .0.replace('_', "-")
    )]
    Reserved(String),
    #[error(
        "signal `{0}` is an llm signal with no values. The value set is the classifier schema's \
         enum; a classifier that may answer anything answers nothing a rule can be written \
         against"
    )]
    NoValues(String),
    #[error(
        "signal `{0}` is a header signal with values. A header's values are whatever the client \
         sends, so a declared list would be a second list nothing checks against reality"
    )]
    HeaderValues(String),
    #[error("signal `{signal}` has {count} values; at most {MAX_VALUES}")]
    TooManyValues { signal: String, count: usize },
    #[error(
        "signal `{signal}` value `{value}` is not usable: values are 1-{MAX_VALUE_LEN} printable \
         characters with no `*`, which is the glob character in `match:`"
    )]
    BadValue { signal: String, value: String },
    #[error(
        "signal `{signal}` value `{value}` is reserved: every llm signal already answers it, \
         when the contents that decide the answer aren't in the conversation yet"
    )]
    ReservedValue { signal: String, value: String },
    #[error("signal `{signal}` lists value `{value}` twice")]
    DuplicateValue { signal: String, value: String },
    #[error(
        "{count} llm signals; at most {MAX_LLM_SIGNALS}. Every one is a field of the classifier's \
         tool call, in front of a developer's first token"
    )]
    TooManyLlmSignals { count: usize },
    #[error(
        "signal `{0}` is an llm signal and there is no `classifier:`. A blank classifier means \
         \"leave turns unlabelled\", and must not also mean \"and silently ignore the signals \
         you defined\""
    )]
    NoClassifier(String),
}

impl SignalError {
    /// The signal the error is about, for attaching it to a field. `None` for
    /// the one error about the set as a whole.
    pub fn signal(&self) -> Option<&str> {
        match self {
            SignalError::BadName(s)
            | SignalError::Duplicate(s)
            | SignalError::Reserved(s)
            | SignalError::NoValues(s)
            | SignalError::HeaderValues(s)
            | SignalError::NoClassifier(s) => Some(s),
            SignalError::TooManyValues { signal, .. }
            | SignalError::BadValue { signal, .. }
            | SignalError::ReservedValue { signal, .. }
            | SignalError::DuplicateValue { signal, .. } => Some(signal),
            SignalError::TooManyLlmSignals { .. } => None,
        }
    }
}

fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn is_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_VALUE_LEN
        && !value.contains('*')
        && value.chars().all(|c| c.is_ascii_graphic() || c == ' ')
        && value.trim() == value
}

impl Signals {
    /// Everything checkable about the list on its own.
    pub fn check(&self) -> Result<(), SignalError> {
        let mut seen = std::collections::HashSet::new();
        for signal in &self.0 {
            if !is_name(&signal.name) {
                return Err(SignalError::BadName(signal.name.clone()));
            }
            if RESERVED.contains(&signal.name.as_str()) {
                return Err(SignalError::Reserved(signal.name.clone()));
            }
            if !seen.insert(signal.name.as_str()) {
                return Err(SignalError::Duplicate(signal.name.clone()));
            }
            match signal.method {
                Method::Header if !signal.values.is_empty() => {
                    return Err(SignalError::HeaderValues(signal.name.clone()));
                }
                Method::Header => {}
                Method::Llm => {
                    if signal.values.is_empty() {
                        return Err(SignalError::NoValues(signal.name.clone()));
                    }
                    if signal.values.len() > MAX_VALUES {
                        return Err(SignalError::TooManyValues {
                            signal: signal.name.clone(),
                            count: signal.values.len(),
                        });
                    }
                    let mut values = std::collections::HashSet::new();
                    for value in &signal.values {
                        if !is_value(&value.name) {
                            return Err(SignalError::BadValue {
                                signal: signal.name.clone(),
                                value: value.name.clone(),
                            });
                        }
                        if value.name == NOT_ENOUGH_DATA {
                            return Err(SignalError::ReservedValue {
                                signal: signal.name.clone(),
                                value: value.name.clone(),
                            });
                        }
                        if !values.insert(value.name.as_str()) {
                            return Err(SignalError::DuplicateValue {
                                signal: signal.name.clone(),
                                value: value.name.clone(),
                            });
                        }
                    }
                }
            }
        }
        let llm = self.llm().count();
        if llm > MAX_LLM_SIGNALS {
            return Err(SignalError::TooManyLlmSignals { count: llm });
        }
        Ok(())
    }

    /// The signals the classifier answers, in order.
    pub fn llm(&self) -> impl Iterator<Item = &Signal> {
        self.0.iter().filter(|s| s.method == Method::Llm)
    }

    /// The signals read from request headers, in order.
    pub fn header(&self) -> impl Iterator<Item = &Signal> {
        self.0.iter().filter(|s| s.method == Method::Header)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signals(yaml: &str) -> Signals {
        serde_yaml::from_str(yaml).expect("parses")
    }

    #[test]
    fn a_header_signal_reads_its_own_header_and_nothing_else() {
        let signals = signals(
            "- {name: repo, method: header}\n\
             - {name: deploy_target, method: header}\n\
             - {name: task_type, method: llm, values: [{name: a}]}",
        );
        assert_eq!(header_name("deploy_target"), "x-tuneloop-deploy-target");
        let sent = |name: &str| match name {
            "x-tuneloop-repo" => Some("  acme/api \t"),
            "x-tuneloop-deploy-target" => Some("prod"),
            // An llm signal is asked, never read -- a client cannot claim one.
            "x-tuneloop-task-type" => Some("coding:plan"),
            _ => None,
        };
        assert_eq!(
            read_headers(&signals, sent),
            Labels::from([
                ("repo".to_string(), "acme/api".to_string()),
                ("deploy_target".to_string(), "prod".to_string()),
            ])
        );
    }

    #[test]
    fn a_header_value_that_is_not_usable_is_absent_rather_than_repaired() {
        let signals = signals("- {name: repo, method: header}");
        let long = "a".repeat(MAX_HEADER_VALUE_LEN + 1);
        let exact = "a".repeat(MAX_HEADER_VALUE_LEN);
        for (value, kept) in [
            ("   ", false),
            (long.as_str(), false),
            (exact.as_str(), true),
            ("acme/\u{e9}", false),
            ("acme\u{7}api", false),
            ("acme api", true),
        ] {
            let read = read_headers(&signals, |_| Some(value));
            assert_eq!(read.contains_key("repo"), kept, "{value:?}");
        }
    }

    /// The control plane seeds every organization from a JSON copy of this
    /// list in its migration. A byte of difference would put a `signals:`
    /// block into every organization's next snapshot -- `compile` drops only a
    /// block equal to the seed -- so the copy is held to the original here.
    #[test]
    fn the_control_plane_seeds_what_the_gateway_calls_the_seed() {
        // The latest migration to write the seed; 008 wrote the first.
        let sql = include_str!(
            "../../../control-plane/packages/store/migrations/011_signal_definitions.sql"
        );
        let (_, rest) = sql.split_once("$seed$").expect("an opening marker");
        let (json, _) = rest.split_once("$seed$").expect("a closing marker");
        let copied: Signals = serde_json::from_str(json).expect("the seed block parses");
        assert_eq!(copied, Signals::seed());
    }

    /// `not-enough-data` is the platform's, on every `llm` signal: the
    /// classifier may always answer it, and an organization can neither
    /// delete it nor define it again.
    #[test]
    fn not_enough_data_is_an_answer_every_llm_signal_has_and_none_defines() {
        for signal in Signals::seed().llm() {
            let answers: Vec<&str> = signal.answers().collect();
            let mut expected: Vec<&str> = signal.value_names().collect();
            expected.push(NOT_ENOUGH_DATA);
            assert_eq!(answers, expected, "{}", signal.name);
        }
        let header = signals("- {name: repo, method: header}");
        assert_eq!(
            header.0[0].answers().count(),
            0,
            "a header is read, never answered"
        );

        assert_eq!(
            signals("- {name: d, method: llm, values: [{name: a}, {name: not-enough-data}]}")
                .check(),
            Err(SignalError::ReservedValue {
                signal: "d".into(),
                value: NOT_ENOUGH_DATA.into(),
            })
        );
    }

    #[test]
    fn the_seed_checks_out() {
        Signals::seed()
            .check()
            .expect("the seed is a valid signal list");
    }

    #[test]
    fn a_signal_list_parses_in_the_documented_shape() {
        let parsed = signals(
            r#"
- name: complexity
  method: llm
  description: how big
  values:
    - {name: trivial, description: "one-liner"}
    - {name: open-ended}
- name: repo
  method: header
"#,
        );
        parsed.check().expect("valid");
        assert_eq!(parsed.0[0].values[0].description, "one-liner");
        assert_eq!(
            parsed.header().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["repo"]
        );
    }

    #[test]
    fn each_refusal_fires() {
        type Expect = fn(&SignalError) -> bool;
        let cases: [(&str, Expect); 8] = [
            ("- {name: Repo, method: header}", |e| {
                matches!(e, SignalError::BadName(_))
            }),
            ("- {name: key, method: header}", |e| {
                matches!(e, SignalError::Reserved(_))
            }),
            ("- {name: harness_prompt, method: header}", |e| {
                matches!(e, SignalError::Reserved(_))
            }),
            (
                "- {name: repo, method: header}\n- {name: repo, method: header}",
                |e| matches!(e, SignalError::Duplicate(_)),
            ),
            ("- {name: domain, method: llm}", |e| {
                matches!(e, SignalError::NoValues(_))
            }),
            ("- {name: repo, method: header, values: [{name: a}]}", |e| {
                matches!(e, SignalError::HeaderValues(_))
            }),
            ("- {name: d, method: llm, values: [{name: \"a*\"}]}", |e| {
                matches!(e, SignalError::BadValue { .. })
            }),
            (
                "- {name: d, method: llm, values: [{name: a}, {name: a}]}",
                |e| matches!(e, SignalError::DuplicateValue { .. }),
            ),
        ];
        for (yaml, expected) in cases {
            let error = signals(yaml).check().expect_err(yaml);
            assert!(expected(&error), "{yaml}: {error:?}");
        }

        let nine: String = (0..9)
            .map(|i| format!("- {{name: s{i}, method: llm, values: [{{name: a}}]}}\n"))
            .collect();
        assert_eq!(
            signals(&nine).check(),
            Err(SignalError::TooManyLlmSignals { count: 9 })
        );
        let many: String = (0..33).map(|i| format!("{{name: v{i}}},")).collect();
        assert!(matches!(
            signals(&format!("- {{name: d, method: llm, values: [{many}]}}")).check(),
            Err(SignalError::TooManyValues { count: 33, .. })
        ));
    }
}
