//! Which models are believed unable to serve right now, and until when.
//!
//! §3.2 is the reason this exists rather than the retry alone. A fallback
//! changes [`crate::cache::CacheScope`], so the prompt-cache prefix is rebuilt
//! from scratch — measured at 39,233 tokens written against a warm 38.8k read.
//! The retry pays that rebuild *and* a wasted round trip; the memo pays only the
//! rebuild, and only until the cooldown lapses. So the first request to hit a
//! rate-limited option pays for the discovery and every request after it avoids
//! the option at decision time, for free.
//!
//! ## What an entry is about
//!
//! Not a model — a *credential* against a model. See [`CredentialScope`]: this
//! gateway forwards the caller's own `Authorization` for
//! `allow_client_credential` providers, so a 429 there is one developer's
//! subscription window and nobody else's. "Every request after it" above means
//! every request that would be served by the same credential, which is all of
//! them when the gateway's own key is what pays and exactly one caller's when it
//! is not.
//!
//! ## Why this is not a table
//!
//! A pin is per-lineage and must be shared across pods, hence Redis. Health is a
//! handful of model ids and a timestamp each, and every pod would converge on
//! the same answer within one request anyway. So it is an in-process snapshot,
//! which keeps the inheriting path free of a new round trip — the thing
//! auto-routing.md §4 guards most jealously.
//!
//! The shape is `auth.rs`'s `KeySet`: an `Arc<RwLock<..>>` read on every request
//! and written rarely. The trait is here for the same reason [`crate::pin::PinTable`]
//! has one — so the replay harness and the tests can run in memory — but note
//! what a Redis implementation would look like, because it is *not* the pin's
//! shape: these methods are **synchronous**, deliberately, and a shared
//! implementation would be a background task refreshing this snapshot rather
//! than an `await` in front of a developer's first token.

use crate::constants::MAX_HEALTH_COOLDOWN_MS;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

/// Whose credential a health observation belongs to.
///
/// A 429 is a fact about *a credential* against a model, never about the model
/// alone, and this gateway serves both shapes at once. `allow_client_credential`
/// providers forward the caller's own `Authorization` upstream, so two
/// developers on one gateway bill two different Anthropic subscriptions — and
/// measurement against 4,742 captured rows carrying Anthropic's own limit
/// headers records that a subscription's 5-hour and 7-day windows are one pool
/// *per account*. One developer exhausting their window says
/// nothing whatsoever about another's.
///
/// Keying the memo on the model alone therefore made one caller's quota
/// exhaustion move everybody's traffic, at the price [`crate::cache::CacheScope`]
/// exists to avoid — a full prefix rebuild, 39,233 tokens, paid by developers
/// who had not touched the limit. [`crate::record::AnthropicLimits::recovers_at_ms`]
/// sharpened it: the cooldown is read off the refusing caller's *own*
/// subscription headers, so a personal five-hour window could park a model for
/// every caller for as long as [`MAX_HEALTH_COOLDOWN_MS`].
///
/// This is the same argument `CacheScope` makes for the tenant — *without it one
/// tenant's routing decision is a function of another tenant's traffic* — and it
/// resolves the same way: a real identity where the credential is the caller's,
/// one shared constant where it is the gateway's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialScope<'a> {
    /// The gateway's own credential served, so every caller shares the answer.
    ///
    /// This is the case [`crate::health`]'s cheapness argument is about and it
    /// must stay shared: one request discovers the refusal and every request
    /// after it routes around the model for free. Partitioning here would make
    /// each caller rediscover the same 429 and pay the same rebuild.
    ///
    /// What makes that sound is that there is exactly **one** such credential
    /// per provider, deployment-wide: `credential_plan` hands back
    /// `CredentialPlan::Provider(&resolved.credential)`, resolved from provider
    /// config and the environment with no caller and no tenant in the
    /// derivation. Note what this variant is asserting — not *nobody's account
    /// is involved*, but *the one account involved is the same for every
    /// caller*.
    ///
    /// So *shared* is shared *within a tenant*, which is why the tenant is a
    /// separate part of [`HealthKey`] rather than folded in here. The two are
    /// orthogonal: the tenant says whose deployment the traffic belongs to, and
    /// this says whose account a refusal was about inside it. The day provider
    /// credentials become per-tenant — a tenant supplying their own key in
    /// config rather than per-request — this variant stops meaning
    /// *deployment-wide*, and the key already holds the part that keeps those
    /// tenants apart.
    Shared,
    /// The caller forwarded their own credential, so the refusal is about their
    /// account and must not move anyone else's traffic.
    ///
    /// Carries the gateway key prefix — already what identifies a caller in the
    /// logs and on every captured row, so this introduces no new identity and
    /// no new secret.
    Caller(&'a str),
}

/// Where one belief about one model is stored: `(tenant, credential, model)`.
///
/// A named type rather than three parameters on every method, for the reason
/// [`crate::pin::PinKey`] is one: two of the three parts are bare strings, and
/// only the type stops a caller passing a tenant where a model id belongs.
///
/// Separate owned fields rather than one concatenated string, because a caller
/// named `a` against model `bc` must not collide with `ab` against `c`. The pin
/// and the cache scope buy that with length prefixes since their keys have to
/// reach Redis as strings; this table is in-process, so it can have the
/// collision be unrepresentable instead. A shared implementation later — see
/// the module doc for why it would be a refreshed snapshot rather than an
/// `await` — is where the length-prefixed encoding would have to appear, and
/// [`crate::pin::PinKey::new`] is the discipline to copy when it does.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HealthKey {
    tenant: String,
    /// `None` is [`CredentialScope::Shared`].
    caller: Option<String>,
    model: String,
}

impl HealthKey {
    /// `tenant` is the organization the request was authenticated as, exactly
    /// as it is for [`crate::pin::PinKey`] and every `CacheScope`. It carries
    /// the whole weight of what [`CredentialScope::Shared`] *claims* — that the
    /// one account behind a shared entry is the same for every caller. Shared
    /// is shared **within a tenant**: two organizations each configuring their
    /// own Anthropic key both produce `Shared` entries, and without the tenant
    /// here one org's rate limit would park the model for the other.
    ///
    /// `gateway_model` is the **gateway** id, not the upstream one: two tiers
    /// may reach the same upstream model through different providers, and it is
    /// the option the router chose between that is being avoided.
    pub fn new(tenant: &str, credential: CredentialScope<'_>, gateway_model: &str) -> Self {
        Self {
            tenant: tenant.to_string(),
            caller: credential.caller().map(str::to_string),
            model: gateway_model.to_string(),
        }
    }
}

impl CredentialScope<'_> {
    fn caller(&self) -> Option<&str> {
        match self {
            Self::Shared => None,
            Self::Caller(prefix) => Some(prefix),
        }
    }
}

/// What the gateway currently believes about a model's ability to serve.
///
/// Transient, and that is what separates it from [`crate::routing::ModelFacts::unavailable`]:
/// that one is *the provider resolves and is missing the credential it asked
/// for*, a permanent config fact with a different right answer. Telling the two
/// apart is exactly what the new [`crate::routing::RouteReason`] has to report,
/// so they are never folded into one field.
pub trait Health: Send + Sync {
    /// Whether `key` is in cooldown as of `now_ms`.
    ///
    /// Read on the decision path, so it must not block. See the module doc.
    ///
    /// The key has to be built the same way here as at the mark, or an
    /// observation lands in a partition nobody consults. The tenant is one
    /// constant today; the credential is the part with two answers, and both
    /// sides derive it from whether the request forwards the caller's
    /// credential *for this model* — see [`CredentialScope`] and the gateway's
    /// `health_scope`.
    fn is_down(&self, key: &HealthKey, now_ms: u64) -> bool;

    /// Mark `key` unable to serve for `cooldown_ms` from `now_ms`.
    ///
    /// Called from the capture side of the failure arms, from the same
    /// predicate that decides whether to retry — so that "what we retried on"
    /// and "what we avoid next time" can never drift apart.
    fn mark_down(&self, key: &HealthKey, now_ms: u64, cooldown_ms: u64);

    /// Whether `key`'s subscription is past its plan's own allowance as of
    /// `now_ms`: still serving, on paid usage. Not a reason to avoid the model,
    /// only a reason not to prefer it as a subscription.
    fn past_plan(&self, _key: &HealthKey, _now_ms: u64) -> bool {
        false
    }

    /// Record that `key`'s plan allowance is spent until `until_ms`.
    fn mark_past_plan(&self, _key: &HealthKey, _until_ms: u64) {}

    /// Record that `key` was served within its plan again.
    fn clear_past_plan(&self, _key: &HealthKey) {}
}

/// Whether an outcome says the **model** cannot serve right now, rather than
/// saying something about the request.
///
/// §3.6, in one named predicate so that it can be tested and pointed at — and,
/// more importantly, so that "what we retry onto a sibling" and "what we avoid
/// next time" can never drift apart. Both halves of this feature call this.
///
/// What is deliberately absent is the whole 4xx family below 429. A 400 fails
/// identically on the sibling, having paid a prompt-cache rebuild first. A 401
/// or 403 is a misconfiguration, and routing silently around it is precisely
/// what auto-routing.md §8 forbids: the operator would see a working gateway
/// and a mysterious bill, with nothing in the data to say why.
///
/// 5xx is likewise not blanket. A 500 is the upstream failing at this request,
/// and there is no evidence a sibling would do better; 502 is in because it is
/// the status this gateway itself returns when it could not reach the upstream
/// at all (`error::upstream_unreachable`), which is the §13 shape.
pub fn worth_avoiding(status: u16) -> bool {
    matches!(
        status,
        // Rate limited, and Anthropic's own "overloaded, try again".
        429 | 529
        // Temporarily unavailable. auto-routing.md §13 is fourteen of these,
        // from Bedrock, inside one 33-minute window.
        | 503
        // We never reached an upstream. Not the model's fault in any strict
        // sense, but a sibling on another provider is exactly the thing that
        // would have answered.
        | 502
    )
}

/// How long to avoid a model, given whatever its refusal said about recovery.
///
/// `recovers_at_ms` is [`crate::record::AnthropicLimits::recovers_at_ms`] —
/// present only when the upstream named a window and an epoch we understood.
///
/// The configured value becomes a **floor rather than an answer**, which is the
/// whole change. It stays exactly right for the failure this feature was built
/// for — auto-routing.md §13's Bedrock 503s carry no such header, so they land
/// on `None` and behave as they always have — and stops being a guess for the
/// one case that can state its own recovery time.
///
/// Both bounds are one-sided on purpose. A stated reset may only ever *lengthen*
/// the cooldown: a header claiming recovery in ten seconds would otherwise
/// shorten an operator's deliberate number on the say-so of the party that just
/// refused us. And it may lengthen it only as far as [`MAX_HEALTH_COOLDOWN_MS`].
///
/// The `max` is applied last so that a configured cooldown above the cap is
/// honoured. Writing this as a single `clamp` would panic in that case, which
/// is what `a_configured_cooldown_above_the_cap_is_still_honoured` holds still.
pub fn cooldown_ms(recovers_at_ms: Option<u64>, now_ms: u64, configured_ms: u64) -> u64 {
    // Saturating, because a reset in the past — clock skew, or a header read
    // later than it was written — must read as "states nothing", never wrap
    // into a cooldown of forever.
    let stated = recovers_at_ms.map_or(0, |at| at.saturating_sub(now_ms));
    configured_ms.max(stated.min(MAX_HEALTH_COOLDOWN_MS))
}

/// A [`Health`] that answers "everything is fine".
///
/// For the callers that ask *where* a turn lands rather than what is up: the
/// shipped-config tests, the replay harness, and every branch-table test that
/// predates the memo. Also what a gateway with no capture has, since nothing
/// would ever write to it.
pub struct AlwaysUp;

impl Health for AlwaysUp {
    fn is_down(&self, _key: &HealthKey, _now_ms: u64) -> bool {
        false
    }

    fn mark_down(&self, _key: &HealthKey, _now_ms: u64, _cooldown_ms: u64) {}
}

/// One model being routed around.
///
/// No longer what `/healthz` reports. That endpoint is unauthenticated and the
/// memo now holds every organization's rows, so enumerating it there would hand
/// whoever can reach the port a list of which orgs are in trouble and on which
/// models. `/healthz` counts these; only a caller who has authenticated as the
/// tenant may ever be told which.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownModel {
    /// The organization whose cooldown this is. Two orgs hitting the same
    /// model's rate limit leave two rows here, not one.
    pub tenant: String,
    pub model: String,
    pub until_ms: u64,
    /// Whether this cooldown is on the gateway's own credential, and so applies
    /// to every caller. `false` is one caller's own subscription, which moves
    /// nobody else's traffic — see [`CredentialScope`].
    pub shared: bool,
}

/// The in-process memo: (credential, model) → the instant it may be tried again.
#[derive(Clone, Default)]
pub struct LocalHealth {
    down_until_ms: Arc<RwLock<HashMap<HealthKey, u64>>>,
    /// Subscriptions serving past their plan, until the plan's own reset. A
    /// map of its own because it is a different fact: these still serve.
    past_plan_until_ms: Arc<RwLock<HashMap<HealthKey, u64>>>,
}

impl LocalHealth {
    pub fn new() -> Self {
        Self::default()
    }

    /// What is currently in cooldown, newest expiry first — for the `/healthz`
    /// counts and for a test that wants to assert on the memo rather than
    /// through it.
    ///
    /// Returns **every** tenant's rows, which is why `/healthz` may only count
    /// them. A caller-facing view has to filter on the tenant the caller
    /// authenticated as; there is no such view today.
    ///
    /// Deliberately carries `shared` rather than the caller prefix itself.
    /// "key prefix `tl_sk_abcd` is out of quota" is not a fact worth putting in
    /// a struct that an unauthenticated handler reads. `shared` is the part an
    /// operator debugging moved traffic actually needs: whether the cooldown is
    /// on the org's own credential and therefore applies to all of its callers.
    pub fn down(&self, now_ms: u64) -> Vec<DownModel> {
        let mut out: Vec<_> = self
            .read()
            .iter()
            .filter(|(_, &until)| until > now_ms)
            .map(|(key, &until)| DownModel {
                tenant: key.tenant.clone(),
                model: key.model.clone(),
                until_ms: until,
                shared: key.caller.is_none(),
            })
            .collect();
        out.sort_by(|a, b| {
            b.until_ms
                .cmp(&a.until_ms)
                .then_with(|| a.tenant.cmp(&b.tenant))
                .then_with(|| a.model.cmp(&b.model))
                .then_with(|| b.shared.cmp(&a.shared))
        });
        out
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, HashMap<HealthKey, u64>> {
        // A poisoned lock here means a panic while holding it, which for a
        // `HashMap<String, u64>` cannot leave a value half-written. Recovering
        // beats propagating a panic into the request path over a memo whose
        // worst wrong answer is one avoidable round trip.
        self.down_until_ms
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Health for LocalHealth {
    fn is_down(&self, key: &HealthKey, now_ms: u64) -> bool {
        // Expiry is read rather than swept. A lapsed entry is the same answer as
        // an absent one, and sweeping would need a writer on the read path --
        // which is the one path this type exists to keep cheap.
        //
        // The map is now bounded by (configured tier options x callers holding
        // their own credential) rather than by tier options alone. Still small
        // for the deployment this serves, and still bounded by configuration
        // rather than by traffic, because a caller has to hold a gateway key to
        // appear here at all.
        self.read().get(key).is_some_and(|&until| until > now_ms)
    }

    fn mark_down(&self, key: &HealthKey, now_ms: u64, cooldown_ms: u64) {
        let until = now_ms.saturating_add(cooldown_ms);
        let mut map = self
            .down_until_ms
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // The later expiry wins, so a second failure during a cooldown extends
        // it rather than shortening it. Taking the newest write instead would
        // let a stale-but-later-arriving mark cut a live cooldown short.
        let entry = map.entry(key.clone()).or_insert(until);
        *entry = (*entry).max(until);
    }

    fn past_plan(&self, key: &HealthKey, now_ms: u64) -> bool {
        self.past_plan_until_ms
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(key)
            .is_some_and(|&until| until > now_ms)
    }

    fn mark_past_plan(&self, key: &HealthKey, until_ms: u64) {
        let mut map = self
            .past_plan_until_ms
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // The later expiry wins, as in `mark_down`: a paid response that
        // states no reset gets a short fallback, and must not cut short a
        // reset another one stated. Only a within-plan response clears.
        let entry = map.entry(key.clone()).or_insert(until_ms);
        *entry = (*entry).max(until_ms);
    }

    fn clear_past_plan(&self, key: &HealthKey) {
        self.past_plan_until_ms
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60_000;
    const HOUR: u64 = 60 * MINUTE;

    /// A separate fact from `down`: the model still serves, so it is never
    /// in cooldown for it, and the mark lapses at the plan's reset or when a
    /// response says the plan is serving again.
    #[test]
    fn past_the_plan_is_its_own_fact_and_lapses_or_clears() {
        let health = LocalHealth::new();
        let key = HealthKey::new("org_a", CredentialScope::Caller("tl_sk_alpha"), "m");
        let other = HealthKey::new("org_a", CredentialScope::Caller("tl_sk_beta"), "m");

        health.mark_past_plan(&key, 5 * HOUR);
        assert!(health.past_plan(&key, HOUR));
        assert!(!health.is_down(&key, HOUR), "it still serves");
        assert!(!health.past_plan(&other, HOUR), "another caller's plan");
        assert!(!health.past_plan(&key, 5 * HOUR), "lapses at the reset");

        health.mark_past_plan(&key, 5 * HOUR);
        health.clear_past_plan(&key);
        assert!(
            !health.past_plan(&key, HOUR),
            "a within-plan response clears it"
        );
    }

    /// A second paid response that states no reset gets the configured
    /// fallback, a minute, and must not cut short the hour the first one
    /// stated: neither said the plan was serving again.
    #[test]
    fn a_later_mark_without_a_reset_keeps_the_known_one() {
        let health = LocalHealth::new();
        let key = HealthKey::new("org_a", CredentialScope::Caller("tl_sk_alpha"), "m");
        health.mark_past_plan(&key, HOUR);
        health.mark_past_plan(&key, MINUTE);
        assert!(health.past_plan(&key, 30 * MINUTE));
    }

    /// The gateway's own credential, which is what most of these are about.
    const SHARED: CredentialScope<'static> = CredentialScope::Shared;

    /// The organization most of these tests are about. Spelled out rather than
    /// imported so a test that wants two of them can just pass another string.
    const TENANT: &str = "org_test";

    /// Most tests here vary the credential, not the tenant.
    fn key(credential: CredentialScope<'_>, model: &str) -> HealthKey {
        HealthKey::new(TENANT, credential, model)
    }

    #[test]
    fn a_model_nobody_marked_is_up() {
        let health = LocalHealth::new();
        assert!(!health.is_down(&key(SHARED, "claude-opus-5"), 0));
    }

    #[test]
    fn a_marked_model_is_down_until_its_cooldown_lapses() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 1_000, MINUTE);

        assert!(health.is_down(&key(SHARED, "claude-opus-5"), 1_000));
        assert!(health.is_down(&key(SHARED, "claude-opus-5"), 1_000 + MINUTE - 1));
        // The boundary is exclusive: at the expiry instant it is available
        // again, which is what "down *until*" means.
        assert!(!health.is_down(&key(SHARED, "claude-opus-5"), 1_000 + MINUTE));
    }

    #[test]
    fn one_model_going_down_says_nothing_about_its_sibling() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);
        assert!(!health.is_down(&key(SHARED, "claude-sonnet-5"), 0));
    }

    /// The whole point of [`CredentialScope`]. One developer's subscription
    /// hitting its 5-hour ceiling is a fact about their account, and the
    /// cooldown it earns is read off *their* headers — so applying it to anyone
    /// else charges a prefix rebuild to a caller who never hit a limit, for as
    /// long as that stranger's window.
    #[test]
    fn one_callers_exhausted_subscription_says_nothing_about_anothers() {
        let health = LocalHealth::new();
        let five_hours = 5 * HOUR;
        health.mark_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            0,
            five_hours,
        );

        assert!(health.is_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            MINUTE
        ));
        assert!(!health.is_down(
            &key(CredentialScope::Caller("tl_sk_beta"), "claude-opus-5"),
            MINUTE
        ));
    }

    /// The other half, and the reason this is a scope rather than a per-caller
    /// partition: when the gateway's own key is what refused, every caller
    /// shares the answer. That is the saving §3.2 is about — one request pays
    /// the discovery and the rest route around for free — and partitioning it
    /// would make each caller rediscover the same 429.
    #[test]
    fn a_refusal_on_the_gateways_own_credential_is_shared_by_every_caller() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);

        assert!(health.is_down(&key(SHARED, "claude-opus-5"), 0));
        // A caller whose own credential is not in play reads the shared scope,
        // because that is the credential their request would be served with.
        assert!(!health.is_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            0
        ));
    }

    /// A caller's cooldown and the gateway's own are independent entries for
    /// one model, and neither may be read for the other.
    #[test]
    fn a_callers_cooldown_and_the_shared_one_do_not_alias() {
        let health = LocalHealth::new();
        health.mark_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            0,
            5 * HOUR,
        );
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);

        // The shared entry lapses on its own minute, untouched by the caller's
        // five hours sitting beside it.
        assert!(!health.is_down(&key(SHARED, "claude-opus-5"), MINUTE));
        assert!(health.is_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            MINUTE
        ));
    }

    /// The tenant is one constant today, so nothing in the running gateway can
    /// reach this — which is the point of testing it here rather than through
    /// the gateway. `CacheScope` partitions on tenant and this table has to
    /// partition the same way, and the assertion that says so should already be
    /// passing on the day someone passes a second tenant rather than being
    /// written by whoever first notices it was missing.
    ///
    /// Note which entry is shared: both are [`CredentialScope::Shared`], which
    /// is exactly the pair that aliases if the tenant is dropped from the key.
    #[test]
    fn one_tenants_shared_cooldown_is_not_anothers() {
        let health = LocalHealth::new();
        health.mark_down(&HealthKey::new("acme", SHARED, "claude-opus-5"), 0, HOUR);

        assert!(health.is_down(&HealthKey::new("acme", SHARED, "claude-opus-5"), MINUTE));
        assert!(!health.is_down(&HealthKey::new("globex", SHARED, "claude-opus-5"), MINUTE));
    }

    /// A second failure inside a cooldown must not shorten it. Marking at
    /// `t=30s` with a 60s cooldown has to reach `t=90s`, and an implementation
    /// that simply overwrote would be indistinguishable here — which is why the
    /// out-of-order case below is tested too.
    #[test]
    fn a_second_failure_extends_the_cooldown() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);
        health.mark_down(&key(SHARED, "claude-opus-5"), 30_000, MINUTE);
        assert!(health.is_down(&key(SHARED, "claude-opus-5"), 89_000));
        assert!(!health.is_down(&key(SHARED, "claude-opus-5"), 90_000));
    }

    /// Two failures recorded out of order. The capture side writes these, and it
    /// drains in completion order rather than arrival order, so an older mark
    /// can land after a newer one — and must not cut the live cooldown short.
    #[test]
    fn a_late_arriving_older_mark_does_not_cut_a_cooldown_short() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 30_000, MINUTE);
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);
        assert!(health.is_down(&key(SHARED, "claude-opus-5"), 89_000));
    }

    #[test]
    fn the_report_lists_only_what_is_still_in_cooldown() {
        let health = LocalHealth::new();
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);
        health.mark_down(&key(SHARED, "claude-haiku-4-5"), 0, 2 * MINUTE);

        let shared = |model: &str, until_ms: u64| DownModel {
            tenant: TENANT.to_string(),
            model: model.to_string(),
            until_ms,
            shared: true,
        };

        assert_eq!(
            health.down(0),
            vec![
                shared("claude-haiku-4-5", 2 * MINUTE),
                shared("claude-opus-5", MINUTE),
            ]
        );
        assert_eq!(
            health.down(MINUTE),
            vec![shared("claude-haiku-4-5", 2 * MINUTE)]
        );
        assert!(health.down(2 * MINUTE).is_empty());
    }

    /// The report says *that* a caller is in cooldown without saying which one.
    /// An operator reading it still learns the thing they came for — whether
    /// the model is being routed around for the whole org or for one account.
    #[test]
    fn the_report_distinguishes_a_shared_cooldown_without_naming_a_caller() {
        let health = LocalHealth::new();
        health.mark_down(
            &key(CredentialScope::Caller("tl_sk_alpha"), "claude-opus-5"),
            0,
            MINUTE,
        );
        health.mark_down(&key(SHARED, "claude-haiku-4-5"), 0, 2 * MINUTE);

        let down = health.down(0);
        assert_eq!(
            down,
            vec![
                DownModel {
                    tenant: TENANT.to_string(),
                    model: "claude-haiku-4-5".to_string(),
                    until_ms: 2 * MINUTE,
                    shared: true,
                },
                DownModel {
                    tenant: TENANT.to_string(),
                    model: "claude-opus-5".to_string(),
                    until_ms: MINUTE,
                    shared: false,
                },
            ]
        );
        // The prefix appears nowhere in what an unauthenticated caller can read.
        assert!(!format!("{down:?}").contains("tl_sk_alpha"));
    }

    /// §3.6's taxonomy, both halves. The refusals matter more than the
    /// acceptances: each one is a request that would pay a prefix rebuild to
    /// fail in exactly the same way, or an operator error this would hide.
    #[test]
    fn only_the_failures_a_sibling_could_have_answered_are_worth_avoiding() {
        for status in [429, 529, 503, 502] {
            assert!(worth_avoiding(status), "{status}");
        }
        for status in [200, 400, 401, 403, 404, 413, 422, 500, 501, 504] {
            assert!(!worth_avoiding(status), "{status}");
        }
    }

    #[test]
    fn the_always_up_memo_never_reports_anything_down() {
        let health = AlwaysUp;
        health.mark_down(&key(SHARED, "claude-opus-5"), 0, MINUTE);
        assert!(!health.is_down(&key(SHARED, "claude-opus-5"), 0));
    }

    #[test]
    fn a_stated_reset_lengthens_the_cooldown_past_the_configured_floor() {
        // The case the flat sixty seconds gets wrong: a subscription window
        // five hours out, re-probed three hundred times to relearn it.
        assert_eq!(cooldown_ms(Some(5 * HOUR), 0, MINUTE), 5 * HOUR);
    }

    #[test]
    fn a_reset_sooner_than_the_floor_does_not_shorten_it() {
        // The operator's number is a floor, not a suggestion.
        assert_eq!(cooldown_ms(Some(10_000), 0, MINUTE), MINUTE);
    }

    #[test]
    fn a_reset_a_week_out_is_capped_at_a_day() {
        assert_eq!(
            cooldown_ms(Some(7 * 24 * HOUR), 0, MINUTE),
            MAX_HEALTH_COOLDOWN_MS
        );
    }

    #[test]
    fn a_reset_already_past_falls_back_to_the_floor() {
        // Clock skew, or a header read later than it was written. Neither may
        // underflow into a cooldown of forever.
        assert_eq!(cooldown_ms(Some(1_000), 5_000, MINUTE), MINUTE);
    }

    #[test]
    fn a_refusal_that_stated_nothing_uses_the_configured_cooldown() {
        // Bedrock's 503s, which is every failure this feature was built for.
        assert_eq!(cooldown_ms(None, 0, MINUTE), MINUTE);
    }

    #[test]
    fn a_configured_cooldown_above_the_cap_is_still_honoured() {
        // The cap guards against a misread header, not against an operator who
        // meant it. Clamping the two in the other order would panic here.
        let week = 7 * 24 * HOUR;
        assert_eq!(cooldown_ms(Some(5 * HOUR), 0, week), week);
        assert_eq!(cooldown_ms(None, 0, week), week);
    }
}
