//! Turning a configuration file into a publishable snapshot.
//!
//! The control plane compiles a snapshot from normalized rows it owns. This
//! compiles one from a YAML file, for the two cases that have no control plane
//! in front of them: an operator standing a deployment up before one exists, and
//! `scripts/*-check.py`, which is the whole of this repository's end-to-end
//! coverage and has to be able to put a gateway in front of a mock upstream.
//!
//! **Sealing lives here rather than in those scripts.** The Node↔Rust tag
//! placement is called out in `docs/control-plane.md` as the highest-risk detail
//! in the project — a mismatch is a silent, total failure to decrypt every
//! credential in every organization. A third implementation, in Python, would be
//! a third chance to get it wrong and a third thing to keep in step. The scripts
//! shell out to this instead.
//!
//! **The five `*_env` fields belong to this compiler's input, not to
//! `Provider`.** R5 deleted them from the gateway's document type, and nothing
//! about that reached here: the fields are read and removed from the untyped
//! YAML before anything parses it into a `Provider`, so what this compiles is a
//! *source* format and what it emits is the published one. The distinction is
//! the point rather than an accident of implementation — a published
//! configuration is written by whoever can publish, which under the control
//! plane is any tenant, and a field that resolved against the process
//! environment would hand them whatever this pod holds. A source document is
//! written by an operator who already has the environment in their hands.
//!
//! `Provider` now denies unknown fields, so a variable name that survived this
//! compiler is refused by the parse rather than dropped in silence — which is
//! how `validate` below catches a stripping bug here instead of the gateway
//! discovering it as an unauthenticated upstream call.

use anyhow::{bail, Context, Result};
use serde_json::{json, Map, Value};
use tuneloop_core::catalog::ProviderType;
use tuneloop_core::config;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::Config;

/// Every `*_env` field, and what each one becomes once sealed.
const BEARER: &str = "api_key_env";
const BEDROCK_BEARER: &str = "bearer_token_env";
const ACCESS_KEY: &str = "access_key_env";
const SECRET_KEY: &str = "secret_key_env";
const SESSION_TOKEN: &str = "session_token_env";

/// Read a configuration file and produce the JSON a gateway can serve.
///
/// Validated before it is returned, with the same functions the gateway runs:
/// a snapshot that would put an organization in `Broken` is refused here, where
/// the person who wrote it is still watching, rather than thirty seconds later
/// in a log nobody is reading.
pub fn compile(yaml: &str, org_id: &str, key: &ConfigKey) -> Result<Value> {
    let mut document: Value =
        serde_yaml::from_str(yaml).context("reading the configuration as YAML")?;

    let providers = document
        .get_mut("providers")
        .and_then(Value::as_array_mut)
        .context("the configuration needs a `providers:` list")?;

    for provider in providers.iter_mut() {
        let object = provider
            .as_object_mut()
            .context("every entry under `providers:` must be a mapping")?;
        seal_provider(object, org_id, key)?;
    }

    // Typed providers are expanded after sealing, so the compiler sees the
    // `credential:` it keeps and never an environment variable name. A
    // document with none passes through as it was.
    let compiled = tuneloop_core::compile::compile(document)
        .map_err(|e| anyhow::anyhow!("compiling the configuration: {e}"))?;
    for alias in &compiled.aliases {
        eprintln!("  alias    {alias}");
    }
    for warning in &compiled.warnings {
        eprintln!("  warning  {warning}");
    }

    validate(compiled.document.clone(), org_id, key)?;
    Ok(compiled.document)
}

/// Replace one provider's `*_env` fields with sealed material.
///
/// A provider that already carries a `credential` is left alone: it was
/// compiled by something else, and re-sealing material we cannot read would be
/// destroying it.
fn seal_provider(provider: &mut Map<String, Value>, org_id: &str, key: &ConfigKey) -> Result<()> {
    let id = provider
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("<unnamed>")
        .to_string();
    // A typed provider's `optional` is its type's, and naming it is refused
    // by the compiler -- so it is read from the catalog here.
    let optional = provider
        .get("optional")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || provider
            .get("type")
            .and_then(Value::as_str)
            .and_then(ProviderType::parse)
            .is_some_and(|t| t.spec().optional);

    let named: Vec<&str> = [
        BEARER,
        BEDROCK_BEARER,
        ACCESS_KEY,
        SECRET_KEY,
        SESSION_TOKEN,
    ]
    .into_iter()
    .filter(|field| provider.contains_key(*field))
    .collect();

    if provider.contains_key("credential") {
        if !named.is_empty() {
            bail!(
                "provider `{id}` carries both a sealed `credential` and {named:?}. \
                 One of them is stale, and guessing which would publish the wrong one"
            );
        }
        return Ok(());
    }
    if named.is_empty() {
        // Nothing named. A local model server needing no authentication, and it
        // must keep working -- see `Provider::wants_credential`.
        return Ok(());
    }

    // Read every variable before sealing any, so a half-set AWS triple is
    // refused as a whole rather than sealed into a credential that signs
    // without a secret key.
    let read = |field: &str| -> Option<String> {
        provider
            .get(field)
            .and_then(Value::as_str)
            .and_then(|var| std::env::var(var).ok())
            .filter(|value| !value.trim().is_empty())
    };
    let missing = |field: &str| -> String {
        provider
            .get(field)
            .and_then(Value::as_str)
            .unwrap_or(field)
            .to_string()
    };

    let seal = |plaintext: &str| -> Result<Value> {
        let sealed = key
            .seal(plaintext, org_id)
            .map_err(|e| anyhow::anyhow!("sealing a credential for `{id}`: {e}"))?;
        Ok(serde_json::to_value(sealed).expect("a sealed blob is three strings"))
    };

    let credential = if provider.contains_key(ACCESS_KEY) || provider.contains_key(SECRET_KEY) {
        match (read(ACCESS_KEY), read(SECRET_KEY)) {
            (Some(access), Some(secret)) => {
                let mut aws = json!({
                    "kind": "aws",
                    "access_key": seal(&access)?,
                    "secret_key": seal(&secret)?,
                });
                if let Some(token) = read(SESSION_TOKEN) {
                    aws["session_token"] = seal(&token)?;
                }
                Some(aws)
            }
            (None, None) => None,
            // Half of a triple is not a credential, and sealing it would produce
            // one that signs wrongly rather than one that fails to open.
            (access, _) => bail!(
                "provider `{id}` has {} set and {} unset. An AWS credential is both or neither",
                if access.is_some() {
                    missing(ACCESS_KEY)
                } else {
                    missing(SECRET_KEY)
                },
                if access.is_some() {
                    missing(SECRET_KEY)
                } else {
                    missing(ACCESS_KEY)
                },
            ),
        }
    } else if provider.contains_key(BEDROCK_BEARER) {
        read(BEDROCK_BEARER)
            .map(|token| -> Result<Value> {
                Ok(json!({ "kind": "bedrock_bearer", "token": seal(&token)? }))
            })
            .transpose()?
    } else {
        read(BEARER)
            .map(|api_key| -> Result<Value> {
                Ok(json!({ "kind": "api_key", "key": seal(&api_key)? }))
            })
            .transpose()?
    };

    for field in named {
        provider.remove(field);
    }

    match credential {
        Some(credential) => {
            provider.insert("credential".to_string(), credential);
        }
        None if optional => {
            // Publishing without it is the point of `optional`: the provider
            // stays in the registry so a request for its models cannot fall
            // through to the wire's default and reach an account nobody meant
            // to bill, and the gateway answers 403 naming this version.
            eprintln!("  warning  provider `{id}` is optional and its credential is unset");
        }
        None => bail!(
            "provider `{id}` names a credential and the environment does not supply it. \
             Set it, or mark the provider `optional:` to publish without it"
        ),
    }
    Ok(())
}

/// The same checks the gateway runs when it loads a snapshot.
///
/// Reusing them is the point: a publish that passes here and then fails there
/// would mean two definitions of valid, which is the drift the whole snapshot
/// design exists to make structurally impossible.
fn validate(document: Value, org_id: &str, key: &ConfigKey) -> Result<()> {
    let config = Config::from_json(document).context("the compiled snapshot does not parse")?;

    // The same opener the gateway reads a snapshot with, so a variable name
    // that survived compilation is refused here rather than thirty seconds
    // later -- and refused by the same function, so the two cannot disagree
    // about what a published credential may be.
    let open: config::Opener<'_> = &config::snapshot_opener(key, org_id);
    let providers = config
        .clone()
        .resolve(open)
        .context("resolving the sealed credentials this snapshot carries")?;

    let registry = config
        .registry(providers)
        .context("building the model registry")?;
    config
        .check_models(&registry)
        .context("checking the model ids this configuration names")?;
    config
        .check_prices(&registry)
        .context("checking every model this configuration serves has a price")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORG: &str = "org_alpha";

    fn key() -> ConfigKey {
        ConfigKey::from_hex(
            "0000000000000000000000000000000000000000000000000000000000000001",
            1,
        )
        .unwrap()
    }

    const ONE_PROVIDER: &str = r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: TEST_PUBLISH_KEY
    models: [claude-opus-5]
"#;

    /// `std::env::set_var` is process-global and these tests share a process,
    /// so each one uses a variable nobody else names.
    fn with_var<T>(name: &str, value: &str, body: impl FnOnce() -> T) -> T {
        unsafe { std::env::set_var(name, value) };
        let out = body();
        unsafe { std::env::remove_var(name) };
        out
    }

    #[test]
    fn a_named_variable_becomes_sealed_material() {
        let yaml = ONE_PROVIDER.replace("TEST_PUBLISH_KEY", "TEST_PUBLISH_ONE");
        let compiled = with_var("TEST_PUBLISH_ONE", "sk-secret", || {
            compile(&yaml, ORG, &key()).expect("compiles")
        });

        let provider = &compiled["providers"][0];
        assert!(
            provider.get("api_key_env").is_none(),
            "the variable name must not survive into the snapshot: {provider}"
        );
        assert_eq!(provider["credential"]["kind"], "api_key");

        // And what landed is the material, openable only under this
        // organization's id.
        let sealed: tuneloop_core::sealed::Sealed =
            serde_json::from_value(provider["credential"]["key"].clone()).expect("a sealed blob");
        assert_eq!(key().open(&sealed, ORG).unwrap(), "sk-secret");
        assert!(key().open(&sealed, "org_beta").is_err());
    }

    #[test]
    fn the_plaintext_never_appears_in_what_is_published() {
        let yaml = ONE_PROVIDER.replace("TEST_PUBLISH_KEY", "TEST_PUBLISH_TWO");
        let compiled = with_var("TEST_PUBLISH_TWO", "sk-do-not-publish-me", || {
            compile(&yaml, ORG, &key()).expect("compiles")
        });
        let rendered = compiled.to_string();
        assert!(!rendered.contains("sk-do-not-publish-me"), "{rendered}");
        assert!(!rendered.contains("TEST_PUBLISH_TWO"), "{rendered}");
    }

    #[test]
    fn an_unset_credential_stops_the_publish() {
        let yaml = ONE_PROVIDER.replace("TEST_PUBLISH_KEY", "TEST_PUBLISH_UNSET");
        let error = compile(&yaml, ORG, &key()).expect_err("nothing to seal");
        assert!(
            format!("{error}").contains("optional"),
            "the message has to say what to do about it: {error}"
        );
    }

    #[test]
    fn an_optional_provider_publishes_without_one() {
        let yaml = ONE_PROVIDER
            .replace("TEST_PUBLISH_KEY", "TEST_PUBLISH_ABSENT")
            .replace("    models:", "    optional: true\n    models:");
        let compiled = compile(&yaml, ORG, &key()).expect("compiles");
        assert!(compiled["providers"][0].get("credential").is_none());
    }

    /// A typed source: the credential is still named by variable, and the
    /// output is the expanded snapshot with its alias table.
    #[test]
    fn a_typed_provider_is_sealed_then_expanded() {
        let yaml = r#"
providers:
  - id: anthropic
    type: anthropic-platform
    api_key_env: TEST_PUBLISH_TYPED
    models: [claude-opus-5]
"#;
        let compiled = with_var("TEST_PUBLISH_TYPED", "sk-typed", || {
            compile(yaml, ORG, &key()).expect("compiles")
        });
        let provider = &compiled["providers"][0];
        assert_eq!(provider["base_url"], "https://api.anthropic.com");
        assert_eq!(provider["credential"]["kind"], "api_key");
        assert!(provider.get("type").is_none(), "the snapshot is expanded");
        assert_eq!(
            compiled["aliases"][0]["options"][0]["model"],
            "anthropic/claude-opus-5"
        );
    }

    /// `optional` belongs to the type on a typed provider, so a type that is
    /// optional publishes without its credential the way a marked provider
    /// always has.
    #[test]
    fn a_typed_provider_whose_type_is_optional_publishes_without_one() {
        let yaml = r#"
providers:
  - type: opencode-go
    api_key_env: TEST_PUBLISH_TYPED_ABSENT
    models: [glm-5.3]
"#;
        let compiled = compile(yaml, ORG, &key()).expect("compiles");
        assert!(compiled["providers"][0].get("credential").is_none());
        assert_eq!(compiled["providers"][0]["optional"], true);
    }

    #[test]
    fn half_an_aws_triple_is_refused_rather_than_sealed() {
        let yaml = r#"
providers:
  - id: bedrock
    wire: anthropic_messages
    transport: bedrock
    region: us-west-2
    access_key_env: TEST_PUBLISH_AWS_ACCESS
    secret_key_env: TEST_PUBLISH_AWS_SECRET
    models: [claude-opus-5]
"#;
        let error = with_var("TEST_PUBLISH_AWS_ACCESS", "AKIDEXAMPLE", || {
            compile(yaml, ORG, &key()).expect_err("half a credential is not a credential")
        });
        assert!(
            format!("{error}").contains("both or neither"),
            "a credential that signs without its secret key is worse than one that \
             refuses to publish: {error}"
        );
    }

    #[test]
    fn a_configuration_naming_a_model_nobody_serves_is_refused_at_publish() {
        let yaml = format!(
            "{ONE_PROVIDER}
routing:
  model_id: tuneloop-auto
  default_tier: t3
  tiers:
    - id: t3
      options:
        - model: nobody-serves-this
"
        )
        .replace("TEST_PUBLISH_KEY", "TEST_PUBLISH_LADDER");

        let error = with_var("TEST_PUBLISH_LADDER", "sk-secret", || {
            compile(&yaml, ORG, &key()).expect_err("the ladder names a model the registry has not")
        });
        // Caught here rather than thirty seconds later in the gateway's log,
        // because it is the same check run in both places.
        assert!(
            format!("{error:#}").contains("nobody-serves-this"),
            "{error:#}"
        );
    }

    #[test]
    fn a_snapshot_that_already_carries_sealed_material_is_left_alone() {
        let sealed = key().seal("sk-already", ORG).unwrap();
        let yaml = format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    credential:
      kind: api_key
      key:
        nonce: "{}"
        ciphertext: "{}"
        key_version: {}
    models: [claude-opus-5]
"#,
            sealed.nonce, sealed.ciphertext, sealed.key_version
        );
        let compiled = compile(&yaml, ORG, &key()).expect("compiles");
        assert_eq!(compiled["providers"][0]["credential"]["kind"], "api_key");
    }

    #[test]
    fn naming_a_variable_and_carrying_material_is_refused_rather_than_resolved() {
        let sealed = key().seal("sk-already", ORG).unwrap();
        let yaml = format!(
            r#"
providers:
  - id: anthropic
    wire: anthropic_messages
    base_url: https://api.anthropic.com
    api_key_env: TEST_PUBLISH_BOTH
    credential:
      kind: api_key
      key:
        nonce: "{}"
        ciphertext: "{}"
        key_version: {}
    models: [claude-opus-5]
"#,
            sealed.nonce, sealed.ciphertext, sealed.key_version
        );
        let error = compile(&yaml, ORG, &key()).expect_err("two credentials, one provider");
        assert!(format!("{error}").contains("stale"), "{error}");
    }
}
