# Gateway UX Overhaul

Design and implementation summary for bringing the `/gateway` tab (`Gateway.tsx`, `PublishBar.tsx`, `Providers.tsx`, `CustomProvider.tsx`, `Routing.tsx`, `Versions.tsx`, `Keys.tsx`, `Usage.tsx`, `packages/config`, and `packages/store`) into visual, structural, and plain-language alignment with `Metrics` (`docs/internal/metrics-ux.md`), `Artifacts` (`docs/internal/artifacts-ux.md`), `Benchmarks` (`docs/internal/benchmarks-ux.md`), and `Onboarding`.

---

## 1. Shell, `PublishBar` & Secret Input Ergonomics (`Gateway.tsx`, `PublishBar.tsx`, `input.tsx`, `config-state.tsx`)

- **Browser autofill & password-prompt elimination:** Introduces `<SecretInput>` (`type="text"` masked with CSS `-webkit-text-security: disc` plus a `Show / Hide` toggle and `NO_AUTOFILL_PROPS`) across `Providers.tsx`, `CustomProvider.tsx`, and `ProviderSetupCard.tsx`, preventing Chromium from auto-filling provider prefixes with the user's sign-in email or prompting `"Save password?"` when saving API keys.
- **Draft vs. live sub-tab separation & role clarity:** Keeps sub-tab order `Providers · Signals · Routing · Versions | Keys · Usage` with a vertical divider separating draft-published configuration tabs from live `Keys` and `Usage`, adds `View only` badges for non-admin viewers, replaces `"Loading…"` strings with pulse skeletons, and deduplicates `/api/config/validate` dry-runs in `ConfigProvider`.
- **`PublishBar` polish:** Adds an optional inline version note input (`placeholder="Optional version note…"`), explicit first-publish messaging when `activeConfigVersion === null`, and plain-language warning/error summaries (`Published with warnings:`).

---

## 2. `Providers`, Decoupled `Signals` & `Routing` (`Providers.tsx`, `CustomProvider.tsx`, `Routing.tsx`, `025_decouple_signals.sql`)

- **Human-readable providers, `-api` prefixes, reordering & collapsed fallback map:** Displays friendly catalog names (`Anthropic API`, `OpenAI API`, `AWS Bedrock`, `Claude Subscription`, etc.), defaults blank `-platform` instance prefixes to `anthropic-api` and `openai-api`, adds `↑` / `↓` provider priority reordering (`POST /api/providers/reorder`), adds search filtering and `classifier only` badges to `ModelPicker`, labels `CustomProviderForm` token rate columns (`Input ($/M)`, `Output ($/M)`, plus cache rates under `More`), and collapses `BareNames` into a compact `Unprefixed model fallback` (`Off | Same billing type | Any provider`) disclosure with a searchable lazy-loaded resolved model map.
- **Decoupled `Signals` & `Classifier` (`025_decouple_signals.sql`):** Extracts `org_classifier` from `org_routing` (`POST /api/classifier`, `POST /api/signals/seed`) so organizations can define or seed signals, select a classifier model, publish top-level `signals` + `classifier` without `routing`, and run signal-routed `/benchmarks` studies against a single-model baseline before turning live auto-routing on. Disabling auto-routing preserves configured signals and classifier settings.
- **Structured editors & plain-language `Routing`:** Replaces comma-separated model strings with ordered, reorderable model chips + `<ModelInput>` (`ModelChainEditor`), replaces pipe-delimited `value | description` signal textareas with structured rows, uses seconds consistently in timeout/cooldown inputs, adds `<ConfirmButton>` guards and `↑` / `↓` rule reordering (`POST /api/rules/reorder`), collapses prompt templates and advanced EV-horizon parameters, and removes internal jargon (`Pay-as-you-go`, `AI classifier`, `Request header`, `Built-in agent prompt`, `Default fallback models`, `Auto-routing model ID`).

---

## 3. `Versions`, `Keys` & `Usage` (`Versions.tsx`, `Keys.tsx`, `Usage.tsx`)

- **`Versions` safeguards & collapsed JSON:** Always requires `<ConfirmButton>` before rolling back live gateway traffic, highlights the `Active` version row in a scroll-constrained history list, and collapses `Draft document` into `Inspect compiled configuration (JSON)` with one-click `Copy JSON`.
- **`Keys` table, token kinds & agent setup snippets:** Renames `"Mint"` to `Create a gateway key` / `Create key`, adds `<ConfirmButton>` on `Revoke`, badges `Gateway key` (`tl_sk_…`) vs. `Import token` (`tl_imp_…`), hides revoked keys behind `Show N revoked`, and embeds a collapsible `Connect your coding agent` card (`Claude Code | Codex | opencode | pi` via `buildHarnessConfig` and `gatewayOrigin` on `GET /api/keys`) auto-expanded and pre-filled upon key creation.
- **`Usage` volume KPIs, interactive chart & clean empty state:** Adds URL-synced time windows (`24h | 7d | 30d | 90d | Custom`, default `30d`) with in-memory caching, a single empty-state card linking to `Gateway → Keys` when `requests === 0`, 4 headline KPI tiles (`Requests`, `Pay-as-you-go spend`, `Subscription usage (est.)`, `Tokens` — never summing pay-as-you-go and subscription figures), an interactive daily SVG bar chart with metric toggle and hover popovers, `report.unpriced` notices, de-jargoned `Auto-routing` (`Context pending`, `Kept session model`), and sortable `By model` and `By gateway key` tables.
