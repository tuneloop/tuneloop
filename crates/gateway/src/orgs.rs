//! What each organization's gateway is configured to do, held in memory.
//!
//! One `OrgRuntime` per organization, behind an `Arc`, swapped wholesale when a
//! new configuration is published. Nothing here reaches a database: the request
//! path resolves a key to an organization and an organization to its registry
//! with two map lookups and no round trip, which is the property that lets a
//! multi-tenant gateway keep the `dispatch_ms` a single-tenant one had.
//!
//! ## Why three states rather than "present or absent"
//!
//! A map that holds only what works cannot tell a brand-new organization from
//! one whose configuration stopped loading, and the two need different answers.
//! [`OrgState::Broken`] is an organization that exists and has nothing servable
//! — never published, or published something that will not compile — and it has
//! to be explicitly refusable rather than an accidental miss, with a reason
//! string a support answer can quote.
//!
//! [`OrgState::Stale`] is the important one: a *previous* configuration that
//! still works, held while a newer one refuses to load. Both `Live` and `Stale`
//! serve, from the same `Arc` and by the same code path — the difference is
//! what the log and `/healthz` say, not what the caller gets. An organization
//! whose latest publish is malformed keeps running on the last one that worked,
//! because the alternative is that a typo in a tier ladder takes a team's
//! session down.
//!
//! Only [`OrgState::Broken`] refuses.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

use tuneloop_core::routing::Routing;
use tuneloop_core::store::RoutingDraft;
use tuneloop_core::Registry;

use crate::classifier::Classifier;

/// One organization's compiled configuration.
///
/// The fields are the three things `Config` resolves into, and they are held
/// here rather than on `AppState` because they are per-tenant: two
/// organizations serving the same model id do so through their own providers,
/// their own credentials and their own tier ladder.
pub struct OrgRuntime {
    /// The published snapshot this was built from.
    ///
    /// `None` means it was built from a configuration *file* rather than from
    /// anything published — the YAML shim, which has no version because nobody
    /// published it. That is not a placeholder to be filled in: a 403 naming
    /// "config version 4" when the operator edited a file on disk would send
    /// them looking in the wrong place, so the refusal says nothing about a
    /// version instead. See `credential_plan`.
    pub version: Option<i64>,
    pub registry: Registry,
    /// The tier list, when this organization routes. `None` is an organization
    /// with no `routing:` section, where every request is served the model it
    /// names and nothing ever branches.
    pub routing: Option<Routing>,
    /// What kind of work a turn is asking for, answered before it dispatches.
    /// `None` is an organization with no `classifier:` section, or one that
    /// routes nothing — either way every decision is the default tier and no
    /// call is made.
    pub classifier: Option<Classifier>,
    /// The organization's routing drafts, built against this registry and
    /// these signals (docs/internal/draft-routing-configs.md). Held here rather than
    /// beside the runtime so that a draft is never served against a registry
    /// other than the one it was checked against: a publish rebuilds both.
    pub drafts: Drafts,
}

/// A routing block served on one key beside the published configuration.
///
/// It routes with the organization's providers, classifier and signals, and
/// differs from [`OrgRuntime::routing`] only in its lists and settings.
pub struct Draft {
    /// `routing_drafts.id`. The draft is served as `routing.model_id`, which
    /// ends in `-<id>`.
    pub id: String,
    /// The one key it is served on.
    pub key_id: String,
    pub routing: Routing,
}

/// An organization's live drafts: the rows they came from, and the ones that
/// built.
#[derive(Default)]
pub struct Drafts {
    /// Every row this runtime was built with, served or refused. What the
    /// next reconcile compares the table against, so a refused draft is not
    /// rebuilt on every pass; and what a publish is built with when the draft
    /// query does not answer.
    rows: Vec<RoutingDraft>,
    served: Vec<Draft>,
}

impl Drafts {
    pub fn new(rows: Vec<RoutingDraft>, served: Vec<Draft>) -> Self {
        Self { rows, served }
    }

    pub fn rows(&self) -> &[RoutingDraft] {
        &self.rows
    }

    pub fn served(&self) -> &[Draft] {
        &self.served
    }
}

impl std::fmt::Debug for OrgRuntime {
    /// Shape, never contents, for the same reason `ApiKey`'s is hand-written:
    /// `Registry` holds every provider's resolved credential as a plain string,
    /// so a derived `Debug` here would put all of them one `?org` away from a
    /// log line. What is printed is what an operator reading that line actually
    /// wants — which version, how many models, whether it routes.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrgRuntime")
            .field("version", &self.version)
            .field("models", &self.registry.advertised_models().len())
            .field("routes", &self.routing.is_some())
            .field("classifies", &self.classifier.is_some())
            .field("drafts", &self.drafts.served.len())
            .finish()
    }
}

/// The routing that answers a request, and whether it is a draft's.
#[derive(Debug, Clone, Copy)]
pub struct Routed<'a> {
    pub routing: &'a Routing,
    /// `routing_drafts.id`, when a draft answers.
    pub draft: Option<&'a str>,
}

impl OrgRuntime {
    /// The routing that answers this key naming this id, when one does.
    ///
    /// One place answers "is this request ours to decide", for the two handlers
    /// that ask -- `proxy`, which decides, and `count_tokens`, which inherits.
    /// Returning the borrow rather than a bool is what lets the caller hand the
    /// already-proven `&Routing` to whatever it calls next, instead of that
    /// function re-deriving it and needing a branch for a case the caller has
    /// ruled out.
    ///
    /// A question about the key as well as the model, for drafts
    /// (docs/internal/draft-routing-configs.md): the published `model_id` is the
    /// organization's on every key, and a draft's served id is routed on the
    /// one key it is bound to. On any other key it is `None`, so the request
    /// takes the named-model path and 404s as an unknown model would: another
    /// key cannot tell that a draft exists.
    pub fn routing_for(&self, key_id: &str, model: &str) -> Option<Routed<'_>> {
        if let Some(routing) = self.routing.as_ref().filter(|r| r.routes(model)) {
            return Some(Routed {
                routing,
                draft: None,
            });
        }
        self.drafts
            .served
            .iter()
            .find(|draft| draft.key_id == key_id && draft.routing.routes(model))
            .map(|draft| Routed {
                routing: &draft.routing,
                draft: Some(&draft.id),
            })
    }

    /// The routing a request was decided under, by the draft it named: the
    /// published one for `None`. For what runs after the decision and has
    /// only the request's record to go on -- a re-run's `lacks_data`.
    pub fn routing_of(&self, draft: Option<&str>) -> Option<&Routing> {
        match draft {
            None => self.routing.as_ref(),
            Some(id) => self
                .drafts
                .served
                .iter()
                .find(|d| d.id == id)
                .map(|d| &d.routing),
        }
    }

    /// The ids this key may route beyond the published `model_id`: the served
    /// ids of the drafts bound to it.
    pub fn draft_ids_for<'a>(&'a self, key_id: &'a str) -> impl Iterator<Item = &'a str> {
        self.drafts
            .served
            .iter()
            .filter(move |draft| draft.key_id == key_id)
            .map(|draft| draft.routing.model_id.as_str())
    }

    /// How long this organization avoids a model that refused, when the upstream
    /// did not say when it recovers.
    ///
    /// The default stands for an organization that configures no routing, which
    /// is also one whose traffic can never be marked down -- the memo is only
    /// consulted for routed requests. Answering anyway keeps the number an
    /// operator set and the number the writer uses the same one.
    pub fn health_cooldown_ms(&self) -> u64 {
        self.routing.as_ref().map_or(
            tuneloop_core::constants::DEFAULT_HEALTH_COOLDOWN_MS,
            |routing| routing.health_cooldown_ms,
        )
    }
}

/// What the gateway currently holds for one organization.
///
/// Produced by `reconcile`, consumed by the extractor and by `/healthz`. Every
/// field held here is read: what is only worth *saying once* is logged at the
/// transition instead of stored, because a stored copy nothing reads is a field
/// that drifts out of agreement with the log line beside it.
pub enum OrgState {
    /// Running the configuration it is supposed to be running.
    Live(Arc<OrgRuntime>),
    /// Running an older configuration because a newer one would not load.
    ///
    /// Serves traffic. The organization is not in trouble; its most recent
    /// publish is.
    Stale {
        runtime: Arc<OrgRuntime>,
        /// The version that was wanted and could not be had.
        ///
        /// Held, with `since_ms`, so that a repeat of the *same* failure can be
        /// told from a new one -- see [`Orgs::stale_since`]. The reason itself
        /// is not held: it is logged at the moment of the transition, and a
        /// second copy nothing reads is a field that rots.
        wanted: Option<i64>,
        /// When this organization first went stale over `wanted`, preserved
        /// across passes that fail the same way again.
        since_ms: u64,
    },
    /// Nothing servable, and never had anything servable.
    Broken {
        /// Both of these reach the caller, in the 503 -- see [`Unavailable`].
        /// An operator who has just published wants to know *which* version was
        /// refused, not only that something was.
        wanted: Option<i64>,
        error: String,
    },
}

impl OrgState {
    /// The configuration to serve this organization's traffic from, if any.
    pub fn servable(&self) -> Option<&Arc<OrgRuntime>> {
        match self {
            OrgState::Live(runtime) | OrgState::Stale { runtime, .. } => Some(runtime),
            OrgState::Broken { .. } => None,
        }
    }
}

/// Why an organization cannot serve.
///
/// Two cases and not one, because they are two different support answers: a key
/// naming an organization this gateway has never heard of is a key or a
/// database question, and an organization whose configuration will not load is
/// a publish question.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unavailable {
    /// No such organization is loaded here.
    Unknown,
    /// Loaded, and nothing about it is servable.
    Broken { wanted: Option<i64>, error: String },
}

impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // Deliberately not "no such organization". The caller holds a valid
            // key — it authenticated — so the thing they can act on is the
            // configuration, not their credential, and telling them the org does
            // not exist would send them to re-mint a key that is fine.
            Unavailable::Unknown => write!(
                f,
                "this organization has no published configuration on this gateway yet. \
                 Publish one and it is picked up within 30 seconds."
            ),
            Unavailable::Broken {
                wanted: Some(version),
                error,
            } => write!(
                f,
                "this organization's configuration version {version} could not be loaded: {error}"
            ),
            // No version to name, so the reason has to stand as a sentence on
            // its own. Wrapping it would produce "published configuration could
            // not be loaded: this organization has published nothing", which is
            // two answers to one question and neither of them the point.
            Unavailable::Broken {
                wanted: None,
                error,
            } => write!(f, "{error}"),
        }
    }
}

/// Every organization this gateway serves.
///
/// Cloning shares the map rather than copying it, the same way [`crate::auth::KeySet`]
/// does and for the same reason: the axum extractor holds one and the reconcile
/// task replaces entries in it.
#[derive(Clone, Default)]
pub struct Orgs(Arc<RwLock<HashMap<String, OrgState>>>);

impl Orgs {
    /// One organization, with nothing else in the map.
    ///
    /// Test-only: production fills this map from published snapshots, and a
    /// constructor that takes a runtime directly is a way to end up with a
    /// gateway serving configuration that was never validated or published.
    #[cfg(test)]
    pub fn of_one(org_id: &str, runtime: OrgRuntime) -> Self {
        let orgs = Self::default();
        orgs.set(org_id, OrgState::Live(Arc::new(runtime)));
        orgs
    }

    pub fn set(&self, org_id: &str, state: OrgState) {
        if let Ok(mut guard) = self.0.write() {
            guard.insert(org_id.to_string(), state);
        }
    }

    pub fn len(&self) -> usize {
        self.0.read().map(|g| g.len()).unwrap_or(0)
    }

    /// Whether this organization is known here at all, servable or not.
    pub fn holds(&self, org_id: &str) -> bool {
        self.0
            .read()
            .map(|g| g.contains_key(org_id))
            .unwrap_or(false)
    }

    /// The configuration this organization is currently serving from, if any.
    ///
    /// The same answer [`Orgs::runtime`] gives, without the reason for a no --
    /// what a reconcile needs, since it is deciding what to fetch rather than
    /// what to tell a caller.
    pub fn servable(&self, org_id: &str) -> Option<Arc<OrgRuntime>> {
        self.0
            .read()
            .ok()?
            .get(org_id)
            .and_then(OrgState::servable)
            .cloned()
    }

    /// Promote an organization back to `Live` without rebuilding it.
    ///
    /// The rollback case: an organization held `Stale` on version 3 while
    /// pointing at a broken 4 is `Live` the moment the pointer goes back to 3,
    /// and the runtime it is already serving is the right one. Rebuilding would
    /// mean a fetch, a decrypt and a registry build to arrive at what is
    /// already in hand -- and would swap the `Arc` under requests in flight for
    /// an identical one.
    pub fn mark_live(&self, org_id: &str) {
        let Ok(mut guard) = self.0.write() else {
            return;
        };
        if let Some(state @ OrgState::Stale { .. }) = guard.get_mut(org_id) {
            if let Some(runtime) = state.servable().cloned() {
                *state = OrgState::Live(runtime);
            }
        }
    }

    /// Since when this organization has been stale on *this same* version.
    ///
    /// `None` when it is not stale, or is stale over a different version --
    /// which makes a repeat failure distinguishable from a new one. A publish
    /// that stays broken for a day would otherwise put the identical warning in
    /// the log every thirty seconds, which is how a line worth reading becomes
    /// a line everybody filters.
    pub fn stale_since(&self, org_id: &str, over: Option<i64>) -> Option<u64> {
        match self.0.read().ok()?.get(org_id)? {
            OrgState::Stale {
                wanted, since_ms, ..
            } if *wanted == over => Some(*since_ms),
            _ => None,
        }
    }

    /// Every upstream any organization configures, deduplicated.
    ///
    /// For warming a TLS session to each at boot. Deduplicated because two
    /// tenants pointing at the same provider should cost one handshake rather
    /// than two -- and on a shared deployment that overlap is the common case.
    pub fn base_urls(&self) -> Vec<String> {
        let Ok(guard) = self.0.read() else {
            return Vec::new();
        };
        let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        for state in guard.values() {
            if let Some(runtime) = state.servable() {
                // Not a custom provider's: its address is its author's, and
                // a connection opened at boot is one no request chose.
                for provider in runtime.registry.providers().iter().filter(|p| {
                    p.provider_type != Some(tuneloop_core::catalog::ProviderType::Custom)
                }) {
                    seen.insert(provider.base_url.clone());
                }
            }
        }
        seen.into_iter().collect()
    }

    /// Forget every organization not in `keep`, and say how many went.
    ///
    /// An organization deleted in the control plane must stop being served.
    /// Only ever called with a list a query actually returned -- a failed query
    /// must not reach this, because an empty list would read as "every
    /// organization was deleted".
    pub fn retain(&self, keep: &HashSet<String>) -> usize {
        let Ok(mut guard) = self.0.write() else {
            return 0;
        };
        let before = guard.len();
        guard.retain(|org_id, _| keep.contains(org_id));
        before - guard.len()
    }

    /// How many organizations are serving, and how many are refusing.
    ///
    /// `Live` and `Stale` are one number because they are one behaviour: both
    /// serve, from the same `Arc`. The split that matters to whoever is reading
    /// `/healthz` is between an organization whose traffic is being answered and
    /// one whose traffic is getting a 503 -- and `stale` on its own is what a
    /// rollback drill watches, since an organization running on its previous
    /// snapshot is otherwise indistinguishable from one running on its latest.
    pub fn counts(&self) -> OrgCounts {
        let Ok(guard) = self.0.read() else {
            return OrgCounts::default();
        };
        let mut counts = OrgCounts::default();
        for state in guard.values() {
            match state {
                OrgState::Live(_) => counts.live += 1,
                OrgState::Stale { .. } => counts.stale += 1,
                OrgState::Broken { .. } => counts.broken += 1,
            }
        }
        counts
    }

    /// The configuration to serve this organization's traffic from.
    ///
    /// A poisoned lock reads as [`Unavailable::Unknown`] rather than panicking,
    /// on the same principle as `KeySet::identify`: refusing every request is
    /// loud and recoverable, and serving one from a map nobody can read is not
    /// a thing that can be done anyway.
    pub fn runtime(&self, org_id: &str) -> Result<Arc<OrgRuntime>, Unavailable> {
        let Ok(guard) = self.0.read() else {
            return Err(Unavailable::Unknown);
        };
        match guard.get(org_id) {
            Some(state) => state.servable().cloned().ok_or_else(|| match state {
                OrgState::Broken { wanted, error } => Unavailable::Broken {
                    wanted: *wanted,
                    error: error.clone(),
                },
                // `servable` returned None, so this is unreachable; written
                // as a match rather than an unwrap so that adding a fourth
                // state is a compile error here.
                OrgState::Live(_) | OrgState::Stale { .. } => Unavailable::Unknown,
            }),
            None => Err(Unavailable::Unknown),
        }
    }
}

/// How many organizations are in each state.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OrgCounts {
    pub live: usize,
    pub stale: usize,
    pub broken: usize,
}

impl std::fmt::Debug for Orgs {
    /// Counts, never contents. An `OrgRuntime` holds a `Registry`, which holds
    /// every provider's resolved credential; a `?orgs` in a `tracing` call must
    /// not be the thing that writes them to a log.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let counts = self.counts();
        write!(
            f,
            "Orgs {{ live: {}, stale: {}, broken: {} }}",
            counts.live, counts.stale, counts.broken
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> OrgRuntime {
        OrgRuntime {
            version: Some(1),
            registry: Registry::build(Vec::new()).expect("an empty registry"),
            routing: None,
            classifier: None,
            drafts: Drafts::default(),
        }
    }

    #[test]
    fn an_organization_nobody_loaded_is_unknown_rather_than_empty() {
        let orgs = Orgs::default();
        assert_eq!(orgs.runtime("org_nobody").err(), Some(Unavailable::Unknown));
        assert_eq!(orgs.len(), 0);
    }

    #[test]
    fn a_stale_organization_still_serves() {
        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            OrgState::Stale {
                runtime: Arc::new(runtime()),
                wanted: Some(2),
                since_ms: 1_000,
            },
        );
        // The whole point of holding the previous `Arc`: a bad publish must not
        // take a running team's session with it.
        assert!(orgs.runtime("org_alpha").is_ok());
    }

    #[test]
    fn a_broken_organization_refuses_and_says_why() {
        let orgs = Orgs::default();
        orgs.set(
            "org_alpha",
            OrgState::Broken {
                wanted: Some(1),
                error: "tier t2 names `glm-5.3`, which no provider serves".into(),
            },
        );
        let error = orgs
            .runtime("org_alpha")
            .expect_err("nothing to serve from");
        assert!(
            error.to_string().contains("glm-5.3"),
            "the reason has to survive to the caller: {error}"
        );
    }

    #[test]
    fn two_organizations_do_not_see_each_others_configuration() {
        let orgs = Orgs::default();
        orgs.set("org_alpha", OrgState::Live(Arc::new(runtime())));
        orgs.set(
            "org_beta",
            OrgState::Broken {
                wanted: None,
                error: "nothing published".into(),
            },
        );
        assert!(orgs.runtime("org_alpha").is_ok());
        assert!(orgs.runtime("org_beta").is_err());
    }

    #[test]
    fn the_debug_shape_counts_without_naming() {
        let orgs = Orgs::of_one("org_alpha", runtime());
        let rendered = format!("{orgs:?}");
        assert!(rendered.contains("live: 1"), "{rendered}");
        assert!(
            !rendered.contains("org_alpha"),
            "a Debug that names organizations is one `?orgs` away from naming their \
             credentials too: {rendered}"
        );
    }
}
