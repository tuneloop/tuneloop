//! The dimensions a routing rule can match on, as data.
//!
//! `docs/signals.md` is the design. Before it, every dimension was a Rust enum
//! and each new one cost an enum, a `Vocabulary` field, a `RoutingError`
//! variant, a migration and a picker. A signal is instead a row: a name, a
//! method that says where a value comes from, and — for `llm` signals — the
//! closed set of values the classifier may answer with.
//!
//! `harness_prompt` is deliberately **not** a signal (§2). It is derived by the
//! gateway from the request's own shape, its value set is the platform's, and
//! it stays its own field on [`crate::routing::Match`].

use std::collections::BTreeMap;

use serde::Deserialize;

/// Where a signal's value comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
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
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignalValue {
    pub name: String,
    /// Rendered under the signal in the classifier prompt when non-empty.
    #[serde(default)]
    pub description: String,
}

/// A named classification of a turn.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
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
}

/// An organization's signals, in order.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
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
    /// `task_type` and `complexity`, with today's values in today's order.
    pub fn seed() -> Self {
        use crate::classify::{Complexity, TaskType};
        Signals(vec![
            Signal {
                name: "task_type".into(),
                method: Method::Llm,
                description: String::new(),
                values: TaskType::ALL
                    .iter()
                    .map(|t| SignalValue {
                        name: t.as_str().into(),
                        description: String::new(),
                    })
                    .collect(),
            },
            Signal {
                name: "complexity".into(),
                method: Method::Llm,
                description: String::new(),
                values: Complexity::ALL
                    .iter()
                    .map(|c| SignalValue {
                        name: c.as_str().into(),
                        description: String::new(),
                    })
                    .collect(),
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

/// What one turn carries: a value per signal it has, keyed by signal name.
pub type Labels = BTreeMap<String, String>;
