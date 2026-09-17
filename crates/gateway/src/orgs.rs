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

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use tuneloop_core::routing::Routing;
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
            .finish()
    }
}

impl OrgRuntime {
    /// The tier ladder, when this organization routes the id the client named.
    ///
    /// One place answers "is this request ours to decide", for the two handlers
    /// that ask -- `proxy`, which decides, and `count_tokens`, which inherits.
    /// Returning the borrow rather than a bool is what lets the caller hand the
    /// already-proven `&Routing` to whatever it calls next, instead of that
    /// function re-deriving it and needing a branch for a case the caller has
    /// ruled out.
    pub fn routing_for(&self, model: &str) -> Option<&Routing> {
        self.routing
            .as_ref()
            .filter(|routing| routing.routes(model))
    }
}

/// What the gateway currently holds for one organization.
///
/// `Stale` and `Broken` are consumed here and by the extractor, and produced by
/// R4's reconcile against published snapshots -- there is nothing at this
/// milestone that can *make* one, because a gateway configured from a file
/// refuses to boot on a configuration it cannot load rather than starting up
/// degraded. That is the right behaviour for an operator's own file and the
/// wrong one for a tenant's publish, which is the whole reason these two exist.
#[allow(dead_code)]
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
        wanted: Option<i64>,
        error: String,
        since_ms: u64,
    },
    /// Nothing servable, and never had anything servable.
    Broken {
        wanted: Option<i64>,
        error: String,
        since_ms: u64,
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
    Broken { error: String },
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
            Unavailable::Broken { error } => write!(
                f,
                "this organization's published configuration could not be loaded: {error}"
            ),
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
    /// One organization, for a gateway configured from a file.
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
                OrgState::Broken { error, .. } => Unavailable::Broken {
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
                error: "version 2 names a model no provider serves".into(),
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
                since_ms: 1_000,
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
                since_ms: 0,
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
