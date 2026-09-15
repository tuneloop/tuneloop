//! What a model declines to serve, and what a request is asking for.
//!
//! Every upstream 400 the cluster returned in a 24-hour window — all 21 — was a
//! tier target refusing a feature the request carried, and every one of them was
//! on the cheapest tier. The tier list names models as interchangeable options
//! and nothing asked whether the chosen one could serve the body. This module is
//! that question, split in two halves: [`Capabilities`] is what a model config
//! declares it will not do, and [`Demands`] is what one request needs.
//!
//! ## Polarity, and there is one rule
//!
//! `None` means **nothing was declared**, which is permissive. Only an explicit
//! `Some(false)` ever removes a model from consideration. So a model entry with
//! no capability fields behaves exactly as it did before this module existed,
//! and the config annotates *restrictions* rather than models.
//!
//! The accepted cost is that this fails open: a newly added model with an
//! undeclared restriction gets a 400 until someone writes the flag down. That is
//! the right trade while one model is annotated. LiteLLM's answer once it is not
//! is a pattern→capability layer so a *family* is declared once; when a second
//! and third model need the same three lines, build that instead of copying rows.
//!
//! This is deliberately unlike LiteLLM, whose polarity is inconsistent enough to
//! be its own bug surface: `_supports_factory` fails closed, its
//! `_is_explicitly_disabled_factory` twin fails open, and one flag
//! (`supports_none_reasoning_effort`) is opt-out on OpenAI and opt-in on Azure.
//!
//! ## `output_config` is two slots, not one
//!
//! The field carries `effort` (reasoning) and `format` (structured output), and
//! on `claude-haiku-4-5` they behave *oppositely*: of the captured corpus, every
//! body carrying `effort` was refused and the one carrying `format` alone was
//! served. They are separate capabilities here for that reason, and a remedy
//! that removes one must leave the other in place — the `format` bodies are
//! Claude Code's conversation-title calls, which [`crate::turn`] already reads
//! and which the routing rules deliberately send to the cheapest tier.

use serde::Deserialize;
use serde_json::Value;

use crate::translate::Effort;

/// What a model will not do, as its config declares it.
///
/// Field names are LiteLLM's. Not because their data is authoritative — their
/// entry for `claude-haiku-4-5` omits two of the three flags that actually
/// matter here — but because a gateway chained in front of or behind one should
/// not invent a second vocabulary for the same facts, which is the same reason
/// [`Effort::from_thinking_budget`] buckets on their thresholds.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    /// `thinking: {"type": "adaptive"}`.
    pub supports_adaptive_thinking: Option<bool>,
    /// The `effort` slot of `output_config`.
    pub supports_output_config: Option<bool>,
    /// The `format` slot of `output_config`. Orthogonal to the one above, and
    /// LiteLLM's map holds both counterexamples: their `claude-haiku-4-5` takes
    /// `format` and not `effort`, their `claude-sonnet-5` the reverse.
    pub supports_native_structured_output: Option<bool>,
    /// A `role: "system"` message after the conversation has started.
    pub supports_mid_conversation_system: Option<bool>,
    /// Which rungs the `effort` slot accepts, when it accepts any.
    ///
    /// A set rather than the five booleans LiteLLM spells this with, because
    /// they superseded those with a list of their own once it was clear the
    /// booleans could not say "medium but not max" without five more of them.
    pub reasoning_effort_levels: Option<Vec<Effort>>,
}

/// What one request needs of whatever serves it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Demands {
    pub adaptive_thinking: bool,
    /// From `output_config.effort`. `None` covers both "absent" and a label we
    /// do not know, and the second is deliberate: an unrecognised rung is not
    /// evidence that the model refuses it.
    pub effort: Option<Effort>,
    /// `output_config.format` is present.
    pub structured_output: bool,
    /// A `system` message after the leading run.
    pub mid_conversation_system: bool,
}

/// One thing a model was asked for and does not do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unmet {
    AdaptiveThinking,
    /// The `effort` slot at all.
    EffortUnsupported,
    /// The slot, but not at this rung.
    EffortLevel(Effort),
    StructuredOutput,
    MidConversationSystem,
}

impl Demands {
    /// Read a request body.
    ///
    /// Takes the parsed `Value` rather than bytes because the only caller that
    /// needs this has already paid for the parse — `route_auto` states the
    /// accepted cost as one parse per routed request and reads it three times
    /// over; this is the fourth reader, not a fifth parse.
    pub fn of(body: &Value) -> Self {
        let output_config = body.get("output_config");
        Demands {
            adaptive_thinking: body
                .get("thinking")
                .and_then(|thinking| thinking.get("type"))
                .and_then(Value::as_str)
                == Some("adaptive"),
            effort: output_config
                .and_then(|config| config.get("effort"))
                .and_then(Value::as_str)
                .and_then(Effort::from_label),
            structured_output: output_config
                .and_then(|config| config.get("format"))
                .is_some(),
            mid_conversation_system: mid_conversation_system(body),
        }
    }
}

/// Whether a `system` message appears after the conversation has started.
///
/// The leading run is skipped, and the distinction is not pedantry: a *leading*
/// system entry is rejected by every model and has to be hoisted into the
/// top-level `system` field, which is a different problem with a different fix.
/// What is at issue here is one arriving mid-conversation, which some models
/// take in place and others refuse. Claude Code emits exactly that shape — its
/// bodies open with a `user` message and put the expansion after it.
fn mid_conversation_system(body: &Value) -> bool {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };
    messages
        .iter()
        .map(|message| message.get("role").and_then(Value::as_str))
        .skip_while(|role| *role == Some("system"))
        .any(|role| role == Some("system"))
}

impl Capabilities {
    /// Everything this request asks for that this model declines.
    ///
    /// Empty means it serves the body as sent. The list is not truncated at the
    /// first finding on purpose: the upstream reports whichever incompatibility
    /// it validated first, so a body that carries three of these comes back
    /// naming one, and fixing only what the error said earns a new error.
    pub fn unmet(&self, demands: &Demands) -> Vec<Unmet> {
        let declines = |flag: Option<bool>| flag == Some(false);
        let mut unmet = Vec::new();

        if demands.adaptive_thinking && declines(self.supports_adaptive_thinking) {
            unmet.push(Unmet::AdaptiveThinking);
        }

        if let Some(effort) = demands.effort {
            if declines(self.supports_output_config) {
                unmet.push(Unmet::EffortUnsupported);
            } else if let Some(levels) = &self.reasoning_effort_levels {
                // An empty list is a declaration that no rung is accepted, not
                // an absent one -- `None` is how "not declared" is said here.
                if !levels.contains(&effort) {
                    unmet.push(Unmet::EffortLevel(effort));
                }
            }
        }

        if demands.structured_output && declines(self.supports_native_structured_output) {
            unmet.push(Unmet::StructuredOutput);
        }

        if demands.mid_conversation_system && declines(self.supports_mid_conversation_system) {
            unmet.push(Unmet::MidConversationSystem);
        }

        unmet
    }

    /// Whether this model serves the request exactly as sent.
    pub fn serves(&self, demands: &Demands) -> bool {
        self.unmet(demands).is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// What `router.config.yaml` declares for the tier-1 model, which is the
    /// only annotated model in the corpus below.
    fn haiku() -> Capabilities {
        Capabilities {
            supports_adaptive_thinking: Some(false),
            supports_output_config: Some(false),
            supports_native_structured_output: Some(true),
            supports_mid_conversation_system: Some(false),
            reasoning_effort_levels: None,
        }
    }

    #[test]
    fn legacy_thinking_alone_demands_nothing() {
        // The shape 24 of 25 captured t1 successes carry. If this reads as a
        // demand, every working request starts escalating a tier.
        let body = json!({"thinking": {"type": "enabled", "budget_tokens": 31999}});
        assert_eq!(Demands::of(&body), Demands::default());
        assert!(haiku().serves(&Demands::of(&body)));
    }

    #[test]
    fn the_two_output_config_slots_are_read_apart() {
        let both = json!({"output_config": {"effort": "high", "format": {"type": "json_schema"}}});
        let demands = Demands::of(&both);
        assert_eq!(demands.effort, Some(Effort::High));
        assert!(demands.structured_output);

        let format_only = json!({"output_config": {"format": {"type": "json_schema"}}});
        let demands = Demands::of(&format_only);
        assert_eq!(demands.effort, None);
        assert!(demands.structured_output);
        // The captured `OK-5cad9180` case: format alone is served by t1.
        assert!(haiku().serves(&demands));
    }

    #[test]
    fn an_unknown_effort_label_is_not_a_demand() {
        // Not evidence the model refuses it -- evidence we have not heard of it.
        let body = json!({"output_config": {"effort": "colossal"}});
        assert_eq!(Demands::of(&body).effort, None);
    }

    #[test]
    fn a_leading_system_run_is_not_mid_conversation() {
        let leading = json!({"messages": [
            {"role": "system"}, {"role": "system"}, {"role": "user"},
        ]});
        assert!(!Demands::of(&leading).mid_conversation_system);

        // Claude Code's shape: user first, expansion after.
        let after = json!({"messages": [{"role": "user"}, {"role": "system"}]});
        assert!(Demands::of(&after).mid_conversation_system);

        // A leading run does not excuse a later one.
        let both = json!({"messages": [
            {"role": "system"}, {"role": "user"}, {"role": "system"},
        ]});
        assert!(Demands::of(&both).mid_conversation_system);
    }

    #[test]
    fn nothing_declared_refuses_nothing() {
        // The permissive default, which is what keeps every un-annotated model
        // behaving exactly as it did before this module existed.
        let demanding = Demands {
            adaptive_thinking: true,
            effort: Some(Effort::Max),
            structured_output: true,
            mid_conversation_system: true,
        };
        assert!(Capabilities::default().serves(&demanding));
    }

    #[test]
    fn every_unmet_is_reported_not_just_the_first() {
        // The upstream names whichever it validated first; we need all of them
        // or a remedy fixes one and the next 400 is the same request.
        let demands = Demands {
            adaptive_thinking: true,
            effort: Some(Effort::XHigh),
            structured_output: false,
            mid_conversation_system: true,
        };
        let unmet = haiku().unmet(&demands);
        assert_eq!(
            unmet,
            vec![
                Unmet::AdaptiveThinking,
                Unmet::EffortUnsupported,
                Unmet::MidConversationSystem
            ]
        );
    }

    #[test]
    fn a_declared_level_set_refuses_only_the_rungs_outside_it() {
        let capped = Capabilities {
            supports_output_config: Some(true),
            reasoning_effort_levels: Some(vec![Effort::Low, Effort::Medium, Effort::High]),
            ..Capabilities::default()
        };
        let demands = |effort| Demands {
            effort: Some(effort),
            ..Demands::default()
        };
        assert!(capped.serves(&demands(Effort::High)));
        assert_eq!(
            capped.unmet(&demands(Effort::Max)),
            vec![Unmet::EffortLevel(Effort::Max)]
        );
    }

    /// Captured traffic, reduced to what [`Demands`] reads. See the file's own
    /// `_comment` for what the reduction keeps and what it throws away.
    const CORPUS: &str = include_str!("../data/capability-corpus.json");

    #[test]
    fn the_captured_corpus_separates_exactly() {
        // This is the assertion the whole module exists to satisfy: every
        // request the cluster refused asks t1 for something it does not do, and
        // no request it served does. 21 and 25 when this was written.
        let corpus: Value = serde_json::from_str(CORPUS).expect("corpus parses");
        let cases = corpus["cases"].as_array().expect("cases");
        assert!(cases.len() >= 46, "corpus shrank: {}", cases.len());

        let (mut refused, mut served) = (0, 0);
        for case in cases {
            let name = case["name"].as_str().expect("name");
            let expected_to_serve = case["served_by_t1"].as_bool().expect("served_by_t1");
            let unmet = haiku().unmet(&Demands::of(&case["body"]));

            assert_eq!(
                unmet.is_empty(),
                expected_to_serve,
                "{name}: expected served={expected_to_serve}, unmet={unmet:?}"
            );
            if expected_to_serve {
                served += 1;
            } else {
                refused += 1;
            }
        }
        assert_eq!((refused, served), (21, 25));
    }
}
