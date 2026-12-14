# Settings UX Overhaul

Design and implementation summary for bringing the `/settings` tab (`Settings.tsx`, `Members.tsx`, `TeamsPanel.tsx`, `GithubPanel.tsx`, `JiraPanel.tsx`, `AnalysisPanel.tsx`, `settings-route.ts`, `routes/members.ts`, `routes/github.ts`, and `packages/store/src/invites.ts`) into visual, structural, and plain-language alignment with `Metrics` (`docs/internal/metrics-ux.md`), `Artifacts` (`docs/internal/artifacts-ux.md`), `Benchmarks` (`docs/internal/benchmarks-ux.md`), and `Gateway` (`docs/internal/gateway-ux.md`).

---

## 1. Sub-tab Architecture, Role Defaults & Deep-Linking (`Settings.tsx`, `settings-route.ts`, `App.tsx`)

- **5-sub-tab structure with personal divider:** Replaces the single ~2,800px stacked column with a pill `<SubtabNav>` matching `/gateway`:
  - **Admins & Owners:** `Organization · Teams · Integrations · Analysis | Your account` (defaulting `/settings` to `Organization`).
  - **Members & Team Leads:** `Your account | Organization · Teams` (defaulting `/settings` to `Your account`, hiding admin-only `Integrations` and `Analysis` tabs while allowing read-only visibility into `Organization` and `Teams`).
- **Attention indicator & cross-app deep links:** Lights an amber dot on `Integrations` when an active GitHub or Jira integration has a sync error or an incomplete GitHub App installation. Updates GitHub OAuth callbacks (`/settings/integrations?github=…`), `/members` → `/settings/organization`, `/teams` → `/settings/teams`, and setup callouts on `Artifacts` and `Metrics` (`Defect rate`) to deep-link directly to `/settings/integrations`, `/settings/analysis`, and `/settings/account`.

---

## 2. `Organization`, Unified `Members` & Dedicated `Teams` (`Settings.tsx`, `Members.tsx`, `TeamsPanel.tsx`, `invites.ts`)

- **De-jargoned `Organization` overview:** Removes the raw `org_…` database ID, unused `Slug` + misleading URL-slug hint, and internal `Routing: template | forked` badge (`routing_source`), replacing disabled non-owner inputs with clean read-only text and adding direct links to `Gateway` configuration, `Teams`, and `/onboarding` (`Open setup guide →`).
- **Unified `Members` card & invitation fixes:** Folds `Invite someone` into `Members` via `+ Invite member` and a dismissible show-once `<Panel>` with `<CopyField>`, adds sticky table column headers, search/status filters, a collapsible `Roles` scope legend, Title-cased role labels (`Owner`, `Admin`, `Team lead`, `Member`), `Assign a team` hints for teamless team leads, and `<ConfirmButton>` guards on `Remove` and `Withdraw`.
- **Invite expiry fix & 1-click link reissue (`POST /api/members/invite/reissue`):** Filters `listOutstandingInvites` by `expires_at > now()` so expired invitations accurately surface `Invitation expired` rather than `Invited`, and adds `reissueInvite` + `New link` so admins can rotate a 7-day link in place while preserving the pending member's ID, role, and team assignment (enforcing `canGrantRole` so non-owner admins cannot reissue `owner` invitations).
- **First-class `Teams` sub-tab:** Upgrades `TeamsPanel` into a self-contained team directory with per-team rosters, `Lead` badges, 1-click `Metrics →` links, inline `+ Add member` `<SearchSelect>` assignment, an `Unassigned members` triage card, collapsible historical attribution rules, and an informative empty state.

---

## 3. `Integrations`, `Analysis` & `Your account` (`GithubPanel.tsx`, `JiraPanel.tsx`, `AnalysisPanel.tsx`, `Settings.tsx`)

- **Autofill-safe `Integrations` & connected GitHub controls:** Replaces retired `"Task mining"` copy, places consistent connection status badges in `<CardHeader>`, adds `Refresh`, `Manage repositories ↗`, client-side repository filtering, and a `0`-repository action callout to connected `GitHub`, switches Jira's `apiToken` to `<SecretInput>` + `NO_AUTOFILL_PROPS` (eliminating Chrome password-manager autofill/overwrite collisions), and guards `Disconnect` / `Revoke` with `<ConfirmButton>`.
- **Plain-language `Analysis` with prerequisite awareness:** Aligns feature names with `Artifacts` and `Defect rate` (`Session enrichment`, `AI defect origin tracking`), removes `"blame"` / `"traced"` / `"serves on a credential of its own"` jargon, adds inline GitHub/Jira prerequisite hints and `Gateway → Usage` / `Gateway → Providers` links, and requires confirmation before turning off an active feature and revoking its dedicated gateway key.
- **Split `Your account` (`Profile & Git identity` + `Password & sessions`):** Adds a read-only summary strip (`Sign-in email`, `Team`, `Role` + scope description), dirty-checked inline saves, active commit-matching badges + `Reset to sign-in email` on `CommitIdentity`, and a separate `Password & sessions` card with visibility toggles, live 12-character guidance, and reset-only-on-success behavior.
