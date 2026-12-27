//! Untyped providers -> typed ones, for the import tool.
//!
//! `docs/internal/provider-types-and-catalog.md`, "Pasted YAML Without Types". A
//! configuration written before types existed spells every provider out by
//! hand. This recognises which [`ProviderType`] each one is, keeps only what a
//! typed provider is authored with, maps its model ids onto catalog ids, and
//! renames what the routing section names to match.
//!
//! **It is the catalog's job, so it is here rather than in the control plane.**
//! Recognising a type means comparing a provider against what each type fixes,
//! and mapping `bedrock-claude-opus-5` onto `claude-opus-5` means reading the
//! catalog's upstream ids. Both are facts `providers.json` holds and nothing
//! else does.
//!
//! What it does not do is judge the result. The converted document goes through
//! [`crate::compile`] and [`crate::validate`] like any other, so a routing
//! section naming something no provider serves is refused there, in the same
//! words as for a document written typed.

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

use crate::catalog::ProviderType;
use crate::config::{Billing, Transport};

/// The fields a pre-R5 file named a credential with. Carried across onto the
/// typed provider, because `router publish` seals them and the control plane
/// strips and reports them; neither is this module's decision.
const CREDENTIAL_ENV_FIELDS: [&str; 5] = [
    "api_key_env",
    "access_key_env",
    "secret_key_env",
    "session_token_env",
    "bearer_token_env",
];

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum ConvertError {
    #[error("the configuration is not a mapping with a `providers:` list")]
    NotAConfiguration,
    #[error("providers[{index}] is not a mapping")]
    NotAProvider { index: usize },
    #[error("provider `{provider}` matches no provider type. {candidates}")]
    NoMatchingType {
        provider: String,
        index: usize,
        candidates: String,
    },
}

impl ConvertError {
    /// Where in the document the refusal is about, for a paste box.
    pub fn path(&self) -> String {
        match self {
            ConvertError::NotAConfiguration => String::new(),
            ConvertError::NotAProvider { index } | ConvertError::NoMatchingType { index, .. } => {
                format!("providers.{index}")
            }
        }
    }
}

/// A converted document and what converting it did that a person should know.
#[derive(Debug, Clone, PartialEq)]
pub struct Converted {
    pub document: Value,
    pub notes: Vec<String>,
}

/// One untyped provider, recognised.
struct Recognised {
    id: String,
    provider_type: ProviderType,
    /// The typed provider being built: authored fields only.
    out: Map<String, Value>,
    /// Catalog ids, in the order enabled.
    models: Vec<String>,
    /// The credential pointers it named, which is what decides a merge.
    env: BTreeMap<&'static str, Value>,
}

pub fn convert(document: Value) -> Result<Converted, ConvertError> {
    let Value::Object(mut root) = document else {
        return Err(ConvertError::NotAConfiguration);
    };
    let Some(Value::Array(providers)) = root.get("providers") else {
        return Err(ConvertError::NotAConfiguration);
    };
    if providers.iter().all(|p| p.get("type").is_some()) {
        return Ok(Converted {
            document: Value::Object(root),
            notes: Vec::new(),
        });
    }

    let mut notes = Vec::new();
    // Legacy model id -> the namespaced id it reaches now. Exact names first
    // across every provider, then what globs covered, so an exact entry on a
    // later provider still beats an earlier provider's glob -- the order the
    // untyped registry ranked them in.
    let mut exact: BTreeMap<String, String> = BTreeMap::new();
    let mut globbed: BTreeMap<String, String> = BTreeMap::new();
    let mut converted: Vec<Value> = Vec::new();
    let mut recognised: Vec<Recognised> = Vec::new();
    // Where each recognised provider sits in `converted`, so a merge can find
    // its target and the output keeps the document's order.
    let mut slots: Vec<usize> = Vec::new();
    let mut summary: Vec<String> = Vec::new();
    let mut merges: Vec<String> = Vec::new();

    for (index, raw) in providers.iter().enumerate() {
        let Value::Object(provider) = raw else {
            return Err(ConvertError::NotAProvider { index });
        };
        if provider.contains_key("type") {
            converted.push(raw.clone());
            continue;
        }
        let mut this = recognise(index, provider)?;
        let spec = this.provider_type.spec();

        let mut exact_here = Vec::new();
        let mut globs_here = Vec::new();
        for entry in provider
            .get("models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let (name, upstream) = match entry {
                Value::String(name) => (name.clone(), name.clone()),
                Value::Object(mapped) => {
                    let name = mapped
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let upstream = mapped
                        .get("upstream_id")
                        .and_then(Value::as_str)
                        .map_or_else(|| name.clone(), str::to_string);
                    (name, upstream)
                }
                _ => continue,
            };
            if let Some(prefix) = name.strip_suffix('*') {
                let matched: Vec<String> = spec
                    .model_ids()
                    .filter(|id| id.starts_with(prefix))
                    .map(str::to_string)
                    .collect();
                if matched.is_empty() {
                    notes.push(format!(
                        "provider `{}`: `{name}` matches nothing in the `{}` catalog and was dropped",
                        this.id, this.provider_type
                    ));
                }
                globs_here.extend(matched);
                continue;
            }
            let found = spec
                .model_by_upstream(&upstream)
                .or_else(|| spec.model(&name).is_some().then_some(name.as_str()))
                .map(str::to_string);
            match found {
                Some(id) => exact_here.push((name, id)),
                None => notes.push(format!(
                    "provider `{}`: `{name}` is not in the `{}` catalog and was dropped",
                    this.id, this.provider_type
                )),
            }
        }

        // A provider of the same type naming the same credential is the same
        // account split by wire -- OpenCode Go's three providers. Wire is the
        // model's now, so they are one.
        let target = recognised.iter().position(|r| {
            r.provider_type == this.provider_type && !this.env.is_empty() && r.env == this.env
        });
        let owner_id = match target {
            Some(t) => {
                merges.push(format!("`{}` into `{}`", this.id, recognised[t].id));
                recognised[t].id.clone()
            }
            None => this.id.clone(),
        };
        let into = match target {
            Some(t) => &mut recognised[t].models,
            None => &mut this.models,
        };
        for (name, id) in &exact_here {
            exact
                .entry(name.clone())
                .or_insert_with(|| format!("{owner_id}/{id}"));
            if !into.contains(id) {
                into.push(id.clone());
            }
        }
        for id in globs_here {
            globbed
                .entry(id.clone())
                .or_insert_with(|| format!("{owner_id}/{id}"));
            if !into.contains(&id) {
                into.push(id);
            }
        }
        if target.is_none() {
            summary.push(format!("`{}` is `{}`", this.id, this.provider_type));
            slots.push(converted.len());
            converted.push(Value::Null);
            recognised.push(this);
        }
    }

    for (slot, mut this) in slots.into_iter().zip(recognised) {
        this.out.insert("models".into(), json!(this.models));
        converted[slot] = Value::Object(this.out);
    }
    root.insert("providers".into(), Value::Array(converted));

    let mut names = globbed;
    names.extend(exact);
    let renamed = rename_routing(&mut root, &names);

    let mut said = vec![format!(
        "Converted to provider types: {}. Wire, base URL, billing, prices and every model's \
         capabilities now come from the catalog; what the document declared for them was not kept.",
        summary.join(", ")
    )];
    if !merges.is_empty() {
        said.push(format!(
            "Merged {}: they named the same credential, and wire is a property of the model now.",
            merges.join(", ")
        ));
    }
    if !renamed.is_empty() {
        said.push(format!(
            "Renamed to namespaced ids: {}.",
            renamed
                .iter()
                .map(|(from, to)| format!("`{from}` → `{to}`"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    said.extend(notes);
    Ok(Converted {
        document: Value::Object(root),
        notes: said,
    })
}

/// Which type an untyped provider is: the one whose fixed fields it states.
fn recognise(index: usize, provider: &Map<String, Value>) -> Result<Recognised, ConvertError> {
    let id = provider
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("<unnamed>")
        .to_string();
    let transport = match provider.get("transport").and_then(Value::as_str) {
        Some("bedrock") => Transport::Bedrock,
        _ => Transport::Http,
    };
    // Only when written. Files that predate `billing:` left it at the metered
    // default even for a forwarded subscription, so an absent one says nothing.
    let billing = match provider.get("billing").and_then(Value::as_str) {
        Some("subscription") => Some(Billing::Subscription),
        Some(_) => Some(Billing::Metered),
        None => None,
    };
    let forwards = provider
        .get("allow_client_credential")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let base_url = provider
        .get("base_url")
        .and_then(Value::as_str)
        .map(|u| u.trim_end_matches('/').to_string());

    // Same host first: that is what a provider *is*. Billing and whether the
    // caller's own credential is forwarded then tell two types on one host
    // apart -- a subscription and a platform account both live at
    // api.anthropic.com.
    let same_host: Vec<ProviderType> = ProviderType::ALL
        .into_iter()
        .filter(|ty| {
            let spec = ty.spec();
            spec.transport == transport
                && (transport == Transport::Bedrock
                    || spec.base_url.as_deref().map(|u| u.trim_end_matches('/'))
                        == base_url.as_deref())
        })
        .collect();
    let differences = |ty: ProviderType| {
        let spec = ty.spec();
        let mut differs = Vec::new();
        if billing.is_some_and(|b| b != spec.billing) {
            differs.push(format!("billing: {}", spec.billing.as_str()));
        }
        if spec.allow_client_credential != forwards {
            differs.push(format!(
                "allow_client_credential: {}",
                spec.allow_client_credential
            ));
        }
        differs
    };
    let Some(provider_type) = same_host
        .iter()
        .copied()
        .find(|ty| differences(*ty).is_empty())
    else {
        let candidates = if same_host.is_empty() {
            format!(
                "no type is served from `{}`; the types are: {}",
                base_url.as_deref().unwrap_or("(no base_url)"),
                ProviderType::ALL
                    .iter()
                    .map(|t| t.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        } else {
            format!(
                "Closest: {}",
                same_host
                    .iter()
                    .map(|ty| format!("`{ty}` (which fixes {})", differences(*ty).join(", ")))
                    .collect::<Vec<_>>()
                    .join("; ")
            )
        };
        return Err(ConvertError::NoMatchingType {
            provider: id,
            index,
            candidates,
        });
    };

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("type".into(), json!(provider_type.as_str()));
    if transport == Transport::Bedrock {
        if let Some(region) = provider.get("region") {
            out.insert("region".into(), region.clone());
        }
    }
    if let Some(credential) = provider.get("credential") {
        out.insert("credential".into(), credential.clone());
    }
    let mut env = BTreeMap::new();
    for field in CREDENTIAL_ENV_FIELDS {
        if let Some(value) = provider.get(field) {
            out.insert(field.into(), value.clone());
            env.insert(field, value.clone());
        }
    }
    Ok(Recognised {
        id,
        provider_type,
        out,
        models: Vec::new(),
        env,
    })
}

/// The listed models -- `default` and every rule's `models` -- and the
/// classifier model, renamed to what each legacy id now reaches. A name with no
/// mapping is left for the validator to refuse.
fn rename_routing(
    root: &mut Map<String, Value>,
    names: &BTreeMap<String, String>,
) -> Vec<(String, String)> {
    let mut renamed = Vec::new();
    let mut rename = |slot: &mut Value| {
        let Some(name) = slot.as_str() else { return };
        if let Some(to) = names.get(name) {
            if !renamed.iter().any(|(from, _)| from == name) {
                renamed.push((name.to_string(), to.clone()));
            }
            *slot = json!(to);
        }
    };
    if let Some(routing) = root.get_mut("routing").and_then(Value::as_object_mut) {
        for (key, list) in routing.iter_mut() {
            let lists: Vec<&mut Value> = match key.as_str() {
                "default" => vec![list],
                "rules" => list
                    .as_array_mut()
                    .into_iter()
                    .flatten()
                    .filter_map(|rule| rule.get_mut("models"))
                    .collect(),
                _ => continue,
            };
            for model in lists.into_iter().filter_map(Value::as_array_mut).flatten() {
                rename(model);
            }
        }
    }
    if let Some(model) = root.get_mut("classifier").and_then(|c| c.get_mut("model")) {
        rename(model);
    }
    renamed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn converted(yaml: &str) -> Converted {
        let document: Value = serde_yaml::from_str(yaml).expect("yaml");
        convert(document).expect("converts")
    }

    fn legacy() -> Converted {
        converted(include_str!("../data/legacy-config.yaml"))
    }

    fn provider<'a>(converted: &'a Converted, id: &str) -> &'a Value {
        converted.document["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap_or_else(|| panic!("no provider `{id}`"))
    }

    /// The fixture this module exists for: the configuration the repository
    /// shipped until R5, converted, compiles and validates.
    #[test]
    fn the_legacy_configuration_converts_to_one_that_validates() {
        let mut converted = legacy();
        // `router publish` seals these and the control plane strips them; the
        // validator sees neither.
        for p in converted.document["providers"].as_array_mut().unwrap() {
            for field in CREDENTIAL_ENV_FIELDS {
                p.as_object_mut().unwrap().remove(field);
            }
        }
        let report = crate::validate::validate(converted.document.clone());
        assert!(report.ok, "{:?}\n{:#}", report.errors, converted.document);
    }

    #[test]
    fn each_provider_is_recognised_as_its_type() {
        let converted = legacy();
        for (id, ty) in [
            ("anthropic", "anthropic-subscription"),
            ("bedrock", "bedrock"),
            ("openai-platform", "openai-platform"),
            ("openai", "openai-subscription"),
            ("opencode-go", "opencode-go"),
        ] {
            assert_eq!(provider(&converted, id)["type"], ty, "{id}");
        }
        assert_eq!(provider(&converted, "bedrock")["region"], "us-east-1");
        // Only authored fields survive, plus the credential pointer.
        let anthropic = provider(&converted, "anthropic").as_object().unwrap();
        let mut keys: Vec<&str> = anthropic.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["api_key_env", "id", "models", "type"]);
    }

    /// OpenCode Go was three providers, one per wire, all on one key. Wire is a
    /// property of the model now, so they are one provider.
    #[test]
    fn the_opencode_wire_splits_collapse_into_one_provider() {
        let converted = legacy();
        let ids: Vec<&str> = converted.document["providers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            [
                "anthropic",
                "bedrock",
                "openai-platform",
                "openai",
                "opencode-go"
            ]
        );
        let models = provider(&converted, "opencode-go")["models"]
            .as_array()
            .unwrap();
        assert_eq!(models.len(), 28);
        assert!(models.contains(&json!("glm-5.3")));
        assert!(models.contains(&json!("gpt-5.6-luna")));
        assert_eq!(
            provider(&converted, "opencode-go")["api_key_env"],
            "OPENCODE_GO_API_KEY"
        );
    }

    #[test]
    fn hand_renamed_models_map_onto_catalog_ids_and_globs_expand() {
        let converted = legacy();
        let bedrock = &provider(&converted, "bedrock")["models"];
        assert_eq!(
            bedrock,
            &json!([
                "claude-haiku-4-5",
                "claude-sonnet-5",
                "claude-opus-5",
                "claude-opus-4-8",
                "claude-fable-5-1"
            ])
        );
        // `claude-*` enabled the rest of the Anthropic catalog, after the
        // entries named outright.
        let anthropic = provider(&converted, "anthropic")["models"]
            .as_array()
            .unwrap();
        assert_eq!(anthropic[0], "claude-opus-5");
        let catalog = ProviderType::AnthropicPlatform.spec().model_ids().count();
        assert_eq!(anthropic.len(), catalog);
    }

    /// A list naming `bedrock-claude-opus-5` would name nothing once the
    /// provider is typed. It names what that id used to reach.
    #[test]
    fn routing_names_are_rewritten_to_what_they_reached() {
        let converted = legacy();
        let routing = &converted.document["routing"];
        assert_eq!(
            routing["rules"][0]["models"],
            json!(["anthropic/claude-haiku-4-5", "bedrock/claude-haiku-4-5"])
        );
        assert_eq!(
            routing["default"],
            json!(["anthropic/claude-opus-5", "bedrock/claude-opus-5"])
        );
        assert_eq!(
            converted.document["classifier"]["model"],
            "bedrock/claude-haiku-4-5"
        );
    }

    #[test]
    fn a_provider_no_type_matches_is_refused_naming_the_nearest() {
        let document: Value = serde_yaml::from_str(
            "providers:\n  - id: mine\n    wire: anthropic_messages\n    base_url: https://api.anthropic.com\n    billing: subscription\n",
        )
        .unwrap();
        let error = convert(document).expect_err("refused");
        let message = error.to_string();
        assert!(matches!(error, ConvertError::NoMatchingType { .. }));
        assert!(message.contains("anthropic-subscription"), "{message}");
        assert!(message.contains("allow_client_credential"), "{message}");
        assert_eq!(error.path(), "providers.0");

        let document: Value = serde_yaml::from_str(
            "providers:\n  - id: local\n    wire: openai_chat_completions\n    base_url: http://127.0.0.1:8000\n",
        )
        .unwrap();
        let message = convert(document).expect_err("refused").to_string();
        assert!(message.contains("no type is served from"), "{message}");
    }

    #[test]
    fn a_model_the_catalog_does_not_list_is_dropped_and_said() {
        let converted = converted(
            "providers:\n  - id: anthropic\n    wire: anthropic_messages\n    base_url: https://api.anthropic.com\n    models: [claude-opus-5, claude-2]\n",
        );
        assert_eq!(
            provider(&converted, "anthropic")["type"],
            "anthropic-platform"
        );
        assert_eq!(
            provider(&converted, "anthropic")["models"],
            json!(["claude-opus-5"])
        );
        assert!(
            converted.notes.iter().any(|n| n.contains("claude-2")),
            "{:?}",
            converted.notes
        );
    }

    #[test]
    fn a_typed_document_passes_through_unchanged() {
        let document = json!({
            "providers": [{"type": "anthropic-platform", "models": ["claude-opus-5"]}],
            "routing": {"default": ["claude-opus-5"]}
        });
        let converted = convert(document.clone()).expect("converts");
        assert_eq!(converted.document, document);
        assert!(converted.notes.is_empty());
    }
}
