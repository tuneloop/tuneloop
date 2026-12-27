# First-Run Admin Onboarding UX

Status (2026-12-11): **built.** #273 (immediate gateway reconcile, `PUBLIC_GATEWAY_URL`), #274 (store, migration 024, routes), #275 (first-run signup, shell, Steps 1–2), #276 (Steps 3–4, first-study banner) and #277 (Gateway quickstart, README) merged on 2026-12-04. Follow-ups merged on 2026-12-05: #279 (Welcome screen), #280 (repo-bundle grace window), #281 (searched model picked on connect), #282 (newer model versions ranked first), #285 (Claude Code `settings.json` snippet) and #286 (show-once gateway key). Antigravity joined the harness lists with #293 and #294 (2026-12-09). Below is the design, with what the build changed noted where it applies.

A guided, full-screen onboarding flow for an admin bringing up `tuneloop-router` for the first time, focused on reaching a running **whole-session replay study** on the user's own coding-agent sessions with minimal setup friction.

---

## 1. Context, Goals & Non-Goals

### Context
- `tuneloop-router` is being prepared as an open-source repository.
- Our primary target persona is a developer/admin bringing up the full stack locally on their machine via `docker compose` (`README.md`, "With Docker Compose"), though the same flow must also behave cleanly on a fresh self-hosted Kubernetes deployment.
- **Session replay (studies)** — re-running real coding-agent sessions under candidate models to see how they perform on your own workloads — is our core value proposition.

### Why the flow changed
Before onboarding (`README.md`, steps 1–5, until #277), a new user who opened `http://localhost:4400` landed on an empty dashboard with six top-level tabs and had to discover and sequence five steps across three tabs before seeing value:
1. Fill out a four-field SaaS-style organization registration form.
2. Add a provider, manually tick catalog models, and know to click **Publish** on `Gateway`.
3. Configure `Benchmarks → Sandboxes`, pick a "Mining model", and save (which implicitly mints a Mining key).
4. Go to `Sessions → Import transcripts from your machine` and run the CLI.
5. Go back to `Benchmarks → + New study`, choose sessions, models, and baseline, and start a study.

Every infrastructure chore sat *in front* of the user's own data, and internal concepts (`Publish`, `Mining model`, `Mining key`, `Drafts`, support model roles) were exposed before the user had run a single replay.

### Design goals
1. **Sessions first, configuration just-in-time:** Get the user's existing local transcripts into Tuneloop in Step 1 so they immediately see and pick from their own work before entering API keys or touching infrastructure settings.
2. **Sensible defaults over configuration forms:** Auto-enable catalog models when a provider key is saved, auto-publish the gateway configuration behind the scenes, and pre-configure sandbox, mining/support models, and judging rubrics so the happy path needs zero infra tweaking.
3. **Honest local-Docker expectations:** Respect single-machine capacity (`maxSandboxes = 1` on local Docker), surface estimated API spend and first-run image/build time (~10–15 minutes cold start), and reassure users that imported transcripts and repos stay in their local Docker volumes.
4. **Clean escape hatches:** Support users who prefer to start by pointing live coding agents at the gateway instead of importing historical transcripts, and allow admins to explicitly skip setup and resume later.

### Non-goals (out of scope)
- **Invited user onboarding (`/invite`):** Onboarding teammates invited into an existing organization is a separate project. Non-admin roles never see this admin setup flow.
- **Signal-based / rule-based routing studies in onboarding:** Onboarding creates a whole-session model comparison study (`docs/internal/studies.md`, "Two paths"), which requires no signals, classifier, or published routing rules.
- **Parallelizing import and provider configuration:** Keep the wizard sequential and predictable for v1.

---

## 2. High-Level Flow Overview

```
Fresh Install (0 orgs)
  │
  ▼
[0. Create Admin Account]  (Email + Password; org auto-named, no SaaS clutter)
  │
  ▼
Full-Screen Onboarding View (no main app nav; "Skip setup →" always available)
  │
  ▼
[Welcome]  (#279; shown while nothing is imported; import token pre-minted behind it)
  │
  ├─► [Step 1: Get Started — Import Local Sessions]  (Primary path)
  │     • Shows ready-to-copy `npx` command immediately
  │     • Reassures data stays in local Docker volumes
  │     • Live poller shows uploaded/parsed sessions & repos → user clicks "Continue"
  │     │
  │     ▼
  │   [Step 2: Choose Sessions to Replay]
  │     • Presets: "1 recent session (Recommended)" | "3 recent sessions" | "Choose sessions…"
  │     • Renders selected session card(s) inline (title, repo, harness, turns, model)
  │     │
  │     ▼
  │   [Step 3: Connect Providers & Pick Models]
  │     • Add per-token provider key(s) via provider tiles or model search
  │     • Catalog models auto-enabled on provider save (no double selection)
  │     • Pick candidate models to try + confirm Baseline model (skippable nudge if
  │       original session's model isn't served)
  │     • Auto-publishes gateway config on "Continue"
  │     │
  │     ▼
  │   [Step 4: Review & Run Study]  (Consolidated single screen)
  │     • Sandbox row: Local Docker (default) with inline option to switch to Modal
  │     • Evaluation row: Default rubrics + auto-selected judge & prep models [Edit]
  │     • Summary callout: run count, estimated API spend, first-run Docker timing note
  │     • Primary CTA: "Run Study" (saves sandbox setup + creates study + marks complete)
  │     │
  │     ▼
  │   Land on `/benchmarks?study=<id>` with first-study orientation banner
  │
  └─► [Secondary link on Welcome and Step 1: "Point coding agents at our gateway instead"]
        │
        ▼
      [Step B1: Connect Providers]  (Allows subscription pass-through + per-token keys; auto-publishes)
        │
        ▼
      [Step B2: Connect Your Coding Agent]
        • Mints a `Default` `tl_sk_…` gateway key only if the user has none (#286)
        • Copy-paste setup tabs for Claude Code, Codex, opencode, pi, Antigravity + docs links
        • Non-blocking "Listening for first request…" indicator
        • Primary CTA: "Done — Go to Tuneloop" → marks complete, lands on `/sessions`
```

---

## 3. Screen-by-Screen UX Specification

### 3.0 Minimal First-Run Admin Account (`Auth.tsx`)
When `GET /api/auth/bootstrap` returns `{ anyOrgs: false }`:
- **Form fields:** Only **Email** and **Password** (minimum 12 characters).
- **Defaults:** `orgName` defaults to `"Personal"` (an owner renames it under `Settings`), and `name` is omitted. We keep real user + organization creation rather than a container-log generated password so ownership, keys, and `docs/internal/control-plane.md`'s multi-org invariants stay untouched without forcing users to grep `docker compose logs`.
- **Copy:**
  - Heading: `Set up your admin account`
  - Description: `Creates your admin account on this Tuneloop instance.` (#279 dropped "local")
  - Submit button: `Continue`
- Submitting signs the user in as `owner` and transitions directly into the full-screen onboarding view.
- *(Note: When `anyOrgs === true`, `Auth.tsx` behaves as before: leads with Sign in, and its secondary "Create an organization" form keeps the Organization Name field for multi-org hosts.)*

### 3.1 Onboarding Shell (Full-Screen View)
- Replaces the main app shell (`header` + 6-tab `nav` + `footer` in `App.tsx`) whenever the signed-in viewer is an `owner` or `admin` and their organization's onboarding status is `in_progress`.
- **Layout:** Clean centered canvas (`max-w-[820px]`, wider `max-w-[960px]` when browsing the session picker or rubrics editor) on the standard paper background.
- **Top bar:**
  - Left: Tuneloop logo + `tuneloop` wordmark.
  - Center: Compact step progress (`1. Import` · `2. Sessions` · `3. Models` · `4. Run`, or 2-step indicator on the Gateway branch). Clicking any completed earlier step navigates back to it without losing state.
  - Right: Explicit `Skip setup` button (`variant="ghost"`). Clicking marks onboarding `skipped` and opens the main app, which displays a subtle `Finish setup` button in the masthead (see §3.8).

### 3.2 Welcome, then Step 1 — Import Local Transcripts
- **Welcome screen (#279, `WelcomeStep.tsx`):** a screen of its own before Step 1, shown while nothing has been imported, with the step progress hidden until the user picks a track. It carries the hero messaging (`Welcome to Tuneloop` / `Tuneloop replays your coding agent sessions with different models, so you can see how models perform on your own workloads.`), `Let's go →` into Step 1, and the secondary link to the Gateway branch (§3.7).
- **Primary card — `Import transcripts from your machine`:**
  - **Immediate CLI command:** No "Make my import command" click required. While the Welcome screen shows, the UI fetches `GET /api/import/client` and mints one import token (`POST /api/import/tokens`) in the background (`lib/onboarding-import-token.ts`), caching `{ token, server, client }` in `sessionStorage` keyed by `user.id` and sharing one in-flight mint, so refreshing the browser or clicking through mid-mint reuses the same command instead of minting orphan tokens. A small `Regenerate token` link is available if needed. The command needs Node 22+ on the host. A Docker fallback for hosts without it was built (3d49951) and removed (dde9d0a): it hit a read-only `$HOME` npm cache, `node:22-slim` has no `git`, and the container's repo paths aren't the host's.
  - **Primary copyable command:**
    ```sh
    npx -y <server>/api/import/client/tuneloop-import-<hash>.tgz --server <server> --token <token>
    ```
  - **Privacy & scope reassurance (directly below the command):**
    - On a local Docker install (a `localhost` / `127.0.0.1` origin and a deployment offering Docker sandboxes, #280): `Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repos on this machine and stores them in your local Docker volumes. Nothing leaves your machine.`
    - Otherwise (e.g. self-hosted K8s): `Reads Claude Code, Codex, opencode, pi, and Antigravity transcripts and git repos on your machine and uploads them to this Tuneloop instance (<origin>).`
  - **Helpful flags (compact expandable disclosure):**
    - `Preview or narrow what gets imported`: shows `--dry-run` (preview without uploading), `--since 14` (days), `--dir ~/work/repo`, `--harness claude-code,codex`, `--limit 20`.
  - **Live import poller & progression:**
    - Starts polling `GET /api/onboarding/status` every 2 seconds as soon as Step 1 is active (and immediately on window `focus`), independent of whether the user clicked the `Copy` button or copied manually from the terminal.
    - **States:**
      1. *Idle (`uploads = 0`, `sessions = 0`):* Subtle pulsing dot — `Waiting for import command to run…` (`Continue` button disabled).
      2. *Uploading / parsing in progress (`uploadsPending > 0` or `runnableSessions > 0` while counts are still changing):* Live status banner — `Imported 14 sessions across 2 repos (3 still processing…)` (`Continue` enabled once `runnableSessions >= 1` and `reposImported >= 1`).
      3. *Upload received, 0 runnable sessions (`sessionsImported > 0`, `runnableSessions = 0` or `reposImported = 0`):* With runnable sessions but no repos yet, Step 1 keeps showing progress for 30 seconds after the last upload, timed by the server's clock, so repo bundles still streaming don't flash this warning (#280). Then an actionable warning — explains why (e.g. sessions ran outside a git repository, or `--no-repos` was passed) and suggests importing from a git-backed project directory (`--dir ~/path/to/repo`) or switching to the Gateway capture path below.
    - **No abrupt auto-jump:** Even once sessions arrive, the user clicks **`Continue →`** so we never yank the screen away mid-upload while git repo bundles are still streaming.
- **Secondary option (small muted text below the card):**
  - `Don't have local transcripts yet? Point your coding agents at our gateway to capture sessions going forward →` (switches to the Gateway Capture quickstart in §3.7).

### 3.3 Step 2 — Choose Sessions to Replay
- **Goal:** Pick a fast, high-signal set of sessions for a first study without blind mystery presets.
- **Preset selector (3 radio cards / segmented presets):**
  1. **`Most recent session` *(Recommended)*** — Pre-selects the 1 newest runnable session. Default choice on Docker deployments (`offered.includes('docker')`), with a short hint: `Fastest way to see results on local Docker (runs 1 sandbox at a time).`
  2. **`3 most recent sessions`** — Pre-selects up to 3 newest runnable sessions (hidden or disabled if fewer than 2 runnable sessions exist).
  3. **`Choose sessions`** — Opens the full searchable `SessionChooser` table (`q` search over title and opening prompt, repo, harness, turn count, date, estimated original cost) for hand-picking 1 to N sessions.
- **Smart preset filtering:**
  - When auto-picking for the `1` or `3` presets, prefer runnable sessions that made **at least one tool call**, newest first, falling back to the rest (`pickPresetSessions`, `lib/onboarding-sessions.ts`), so a question with no tool use isn't chosen ahead of real coding work when better candidates exist. (The design said ≥ 2 user turns; the build counts tool calls.)
- **Always show what's selected:**
  - Directly beneath the preset options, render the concrete **Selected Session Card(s)** even in preset mode:
    - Session title (or opening prompt preview), repository badge (`owner/repo` or local folder), harness badge (`Claude Code`, `Codex`, `opencode`, `pi`), turn count, original model (`claude-sonnet-5`, etc.), and relative timestamp.
    - Each card has a quick `Swap` / `Remove` action (switching to custom selection if modified).
- **Footer actions:** `← Back` · `Continue →` (requires ≥ 1 selected session).

### 3.4 Step 3 — Connect Providers & Pick Models
Combines provider setup and study model selection into one cohesive screen without making the user select models twice.

- **Important rule for this step:** Studies bill per token through the Mining key (`docs/internal/studies.md`, "The rule becomes configs"). Subscription pass-through provider types (`anthropic-subscription`, `openai-subscription`, where `allowClientCredential && billing === 'subscription'`) **cannot** serve background replays and are omitted from Step 3's provider picker, accompanied by a clear one-line note:
  > `Session replay calls models in the background and requires an API key billed per token (Claude Pro/Max and ChatGPT Plus subscriptions cannot run replays).`

- **Part A — Connect Model Providers:**
  - **Dual entry (Provider tiles + Model search):**
    - Top search bar: `Search models (e.g. claude-sonnet-5, gpt-6-sol, gemini-4-carbon, deepseek-v4-pro)…`
      - Searching filters both already-available models (from connected providers) and unconfigured catalog models. Clicking an unconfigured model opens the inline credential form for a provider that serves it (e.g. `Served by Anthropic, AWS Bedrock, Azure, or OpenRouter — connect one`).
    - Provider tiles right below for direct selection:
      - **Multi-family gateways:** `OpenRouter`, `LiteLLM`, `AWS Bedrock` (highlighted as `One key unlocks multiple model families`), `Azure`, `Custom Gateway`.
      - **Direct vendor APIs:** `Anthropic`, `OpenAI`, `Gemini`, `Together`, `Fireworks`, etc. (driven dynamically from the gateway's vocabulary).
  - **Streamlined credential save (no double model ticking):**
    - For standard catalog providers (`Anthropic`, `OpenAI`, `Gemini`, `Bedrock`, `Together`, `Fireworks`): user enters their API key (plus AWS region/secret for Bedrock) and clicks `Connect`. **All catalog models for that provider type are enabled automatically** on the provider row, less its decision-only models (`defaultEnabledCatalogModels`, `lib/onboarding-models.ts`), with an auto-generated provider name if left blank (e.g. `anthropic`, `openai`).
    - For `Azure`: asks for endpoint, API key, and which models/deployment names they have deployed.
    - For `OpenRouter` / `LiteLLM` / `Custom`: uses the existing `/api/config/custom/models` fetch flow (`CustomProvider.tsx`) to verify the key against the upstream endpoint and enable models from its live model list.
  - Connected providers appear as compact green-badged chips (`✓ Anthropic connected`, `✓ OpenRouter connected · + Add another provider`).

- **Part B — Pick Models to Try & Baseline:**
  - Unlocked/active as soon as ≥ 1 provider is connected.
  - **`Models to try` (multi-select chips/search):** User picks **1 to 8 candidate models** from their connected providers. A model found through the search and connected through its provider is selected here once the provider saves, unless it becomes the baseline or the list is full (#281).
  - **`Compare against (Baseline)`:**
    - Inspects `usualModel` across the sessions chosen in Step 2 (matching canonical model IDs across connected providers—e.g. a Claude Code session on `claude-opus-5` matches `anthropic/claude-opus-5` or `bedrock/claude-opus-5`).
    - **Case 1 — Original model is served by a connected provider:** Pre-selects it automatically (`Baseline: anthropic/claude-opus-5 (original session model)`) with a dropdown to change it if desired.
    - **Case 2 — Original model is NOT served by any connected provider:** Shows a non-blocking, skippable nudge banner:
      > `Your selected session originally ran on claude-opus-5. Connect Anthropic, Bedrock, or OpenRouter above to compare directly against it — or continue using <auto-picked model> as your baseline.`
      Pre-fills the baseline dropdown with one of their connected models (so if they selected 2 models `A` and `B`, `A` can serve as baseline and `B` as candidate—requiring at least 1 candidate distinct from the baseline).
  - **Validation before Continue:**
    - At least 1 candidate model distinct from the baseline (`runsOn.length >= 1`), and at most 8 candidate configs (`MAX_STUDY_CONFIGS`).
  - **Behind-the-scenes action on `Continue →`:**
    - Automatically compiles and publishes the organization's gateway configuration (`POST /api/config/publish` — valid with providers alone and no `routing:` block). Publishing at the end of Step 3 means the gateway's reconcile pass starts immediately while the user reviews Step 4 (and see §4.4 for immediate reconcile).

### 3.5 Step 4 — Review & Run Study (Consolidated Screen)
Replaces multiple "Looks Good" confirmation screens with one scannable summary card where defaults are already set and advanced controls stay tucked behind `[Change]` / `[Edit]`.

- **Section 1 — Study Overview & Cost/Time Estimate (top summary bar):**
  - Auto-generated editable study name (e.g. `First study · Dec 4`, or `<repo> model comparison`).
  - Summary metrics (`EstimateTiles` / `studyEstimate` from `lib/study-rule.ts`):
    - **Runs:** e.g. `1 session × 3 models (2 candidates + 1 baseline) = 3 runs`
    - **Estimated API spend:** e.g. `~$1.60` (computed from the chosen sessions' token usage priced against the models, plus support/grading averages). Includes a clear note: `Billed to your connected provider API keys.`
    - **Expected runtime (when sandbox provider = `docker`):**
      > `First study on local Docker downloads ~3.2 GB of sandbox & harness images once and runs 1 container at a time — expect ~10–15 minutes before the first run finishes (subsequent studies start in ~1 minute). Make sure Docker Desktop has ~10 GB of free disk space.`

- **Section 2 — Sandbox Infrastructure (`[Change]` expandable row):**
  - **Default collapsed state:**
    - When `docker` is in `sandbox.offered` (standard `docker compose` install):
      - Heading: `Replay Sandboxes · Local Docker`
      - Copy: `Sessions replay in isolated containers on your local machine without internet access (1 container at a time).`
      - Action link: `Use Modal instead` (expands the inline `Modal` token ID + token secret inputs and raises default parallelism from `1` to `4`).
    - When `docker` is NOT in `sandbox.offered` (e.g. a K8s install offering `kubernetes` or only `modal`):
      - Defaults to `kubernetes` if offered (collapsed), or expands `Modal` token fields directly if `modal` is the only offered provider.

- **Section 3 — Judging & Preparation (`[Edit]` expandable row):**
  - **Default collapsed state:**
    - Heading: `Evaluation & Prep · Default rubrics`
    - Copy: `Uses Tuneloop's default grading and pairwise judging rubrics, with <judges summary> auto-selected from your providers.`
    - Info icon `(i)` tooltip: `Also uses <miningModel> to prepare each session's sandbox, simulate follow-up user replies, and grade runs.`
    - Action link: `View & edit`
  - **Expanded state (when `View & edit` is clicked):**
    - Model pickers for **Judge panel** (`judges[]`, noting cross-family fairness), **Session prep & grading model** (`miningModel`, which also seeds `grader`, `simulator`, `environment`), and **Effort** (`high` default for both baseline and candidates, per `AL-270`).
    - Collapsible `RubricsEditor` (`pages/studies/Rubrics.tsx`) allowing criteria edits on the `session` and `session_answer` grading and judging rubrics.

- **Primary CTA:**
  - `← Back` · **`Run Study`** (prominent primary button).
  - Clicking **`Run Study`** executes in sequence:
    1. `PUT /api/sandbox` (saves `provider`, `maxSandboxes`, auto-selected or edited `miningModel`, `judges`, and Modal credentials if chosen; mints the `Mining` key).
    2. Ensures gateway config + Mining key are active (see §4.4).
    3. `POST /api/studies` (creates the whole-session study with `chosen` session IDs, `sessions: 0` random, `rule: { rules: [], default: candidates }`, `baseline: { model: baselineModel }`, `effort: { baseline: 'high', candidates: 'high' }`, `settings: { parallel, grader, simulator, environment }`, and optional edited `rubrics`).
    4. `POST /api/onboarding/complete` (marks org onboarding `completed`).
    5. Navigates to `/benchmarks?study=<study.id>&welcome=1`.

### 3.6 Post-Run Landing (`/benchmarks?study=<id>&welcome=1`)
Dropping a brand-new user onto a study page where every row says `Preparing` for 10+ minutes without context feels stuck. When `?welcome=1` is present (dropped from the URL via `replaceState` on dismiss):
- Renders a dismissible callout banner at the top of `StudyPage.tsx`:
  - Heading: `Your first study is running`
  - Body: `Tuneloop is preparing an isolated repo environment, replaying your session under each model, and grading the results side by side. This runs in the background — you can leave this tab open and watch live calls as they happen.`
  - Secondary CTA inside the banner: `Capture future sessions automatically → Connect coding agents to Gateway` (links to a clean "Connect an agent" dialog or `Gateway → Keys`).

### 3.7 Secondary Branch — Point Coding Agents at the Gateway
Entered when the user clicks *"Point your coding agents at our gateway to capture sessions going forward"* on Step 1.

- **Step B1 — Configure Providers & Models:**
  - Unlike session replay, live gateway traffic **does** support pass-through subscriptions (`Claude Subscription`, `ChatGPT Subscription`) alongside per-token API keys (`Anthropic`, `OpenAI`, `Gemini`, `Bedrock`, `OpenRouter`, `LiteLLM`, etc.).
  - User adds ≥ 1 provider. Catalog models are enabled automatically.
  - Clicking `Continue →` auto-publishes the gateway config (`POST /api/config/publish`). *(If they only added pass-through or named providers, named model IDs work immediately; auto-routing via `tuneloop-auto` remains an optional follow-up on the `Gateway → Routing` tab.)*

- **Step B2 — Connect Your Coding Agent:**
  - Mints a gateway API key (`POST /api/keys` with `name: "Default"`) only when the user has no active gateway key (`lib/onboarding-gateway-key.ts`, #286), and displays it once with a `Copy` button. The raw key lives in component memory alone, never `sessionStorage`. Coming back to B2 (a reload, or `Skip setup` then `Finish setup`) with a key already held shows that key's prefix and a `<your-gateway-key>` placeholder in the snippets, and `Mint new key` mints a fresh one on request.
  - **Tabbed harness setup instructions** (`Claude Code` | `Codex` | `opencode` | `pi` | `Antigravity`, the last since #293), adapted from `deploy/CONNECT.md` with the deployment's real gateway URL (`http://localhost:4318` under local `docker compose`) and the freshly minted `tl_sk_…` key pre-interpolated into copyable snippets, plus links to full client docs (`docs/internal/clients.md` / `deploy/CONNECT.md`). The Claude Code tab also gives a `~/.claude/settings.json` `env` block, which overrides shell exports, and sets `ANTHROPIC_API_KEY` only when no Claude subscription provider is connected (#285).
  - **Live connection check (non-blocking):**
    - Polls every 3 seconds for any captured request on the org (`requests` count > 0, or a lightweight `hasCapturedTraffic` field on onboarding status).
    - Shows `Listening for your first request…` → flips to `✓ Connected! Received your first request.` as soon as they send `"hi"` from their agent.
  - **Primary CTA:** `Done — Go to Tuneloop` (always enabled — the user does not have to send a test prompt to finish). Marks onboarding `completed` and lands on `/sessions?welcome=gateway` (where a banner reminds them that completed sessions will appear here and can be replayed under `Benchmarks`).

### 3.8 Skip & Resume Behavior
- Clicking **`Skip setup`** at any time calls `POST /api/onboarding/skip` (`status = 'skipped'`) and reveals the normal full application shell.
- While `status === 'skipped'` **and** the organization still has zero studies (`studies_count = 0`):
  - The top masthead (`App.tsx`) shows a compact `Finish setup` button next to the org badge (for `owner`/`admin` viewers only).
  - Clicking `Finish setup` sets onboarding active in the UI (or navigates to `/onboarding`) and resumes at the **first incomplete step**:
    - Has ≥ 1 runnable session? Jump straight to Step 2 (or Step 3 if already chosen).
    - Has ≥ 1 connected per-token provider? Step 3 already shows them connected.
- As soon as the organization creates its first study (even manually via `Benchmarks → + New study`), onboarding automatically transitions from `skipped` to `completed` so the `Finish setup` prompt disappears on its own.

---

## 4. UI Copy & Terminology Rules

Per `control-plane` conventions, onboarding text must use plain user-facing language and avoid internal pipeline jargon:

| Internal term (avoid) | User-facing wording in onboarding |
|---|---|
| `Publish snapshot` / `compiled config` / `draft` | Handled silently; if referenced in errors, say `saving model configuration` |
| `Mining model` | `Session prep & grading model` (explained in `(i)` tooltip: prepares the repo sandbox, plays follow-up user turns, and grades runs) |
| `Mining key` | Never mentioned in onboarding (minted automatically on sandbox save) |
| `Snapshot` / `harness layer` / `recipe agent` | `Preparing repo & sandbox environment` |
| `Agent run N` / `worker` / `cell` | `Replaying session` / `runs` |
| `tr_mineable_sessions` / `rebuilt` | `Runnable sessions` / `processing uploaded transcripts` |

*(Before merging implementation PRs, review final screen-by-screen strings in a short copy table.)*

---

## 5. Technical Architecture & Implementation Details

### 5.1 Database Schema & Existing-Deployment Backfill
Add a control-plane migration `control-plane/packages/store/migrations/024_onboarding.sql` (owned by the control plane; no Rust gateway schema change required):

```sql
CREATE TABLE IF NOT EXISTS org_onboarding (
  org_id      TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'skipped')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Existing deployments upgrading to this version must never be interrupted by
-- first-run onboarding if they already published a config, imported/captured
-- sessions, or created a study.
INSERT INTO org_onboarding (org_id, status)
SELECT o.id, 'completed'
FROM organizations o
WHERE o.active_config_version IS NOT NULL
   OR EXISTS (SELECT 1 FROM sessions s WHERE s.org_id = o.id)
   OR EXISTS (SELECT 1 FROM studies st WHERE st.org_id = o.id)
ON CONFLICT (org_id) DO NOTHING;
```

- **Default for newly created orgs:** An absent row in `org_onboarding` (or `status = 'in_progress'`) reads as `in_progress`.
- **Automatic completion:** Creating a study (`createStudy` in `packages/store/src/studies.ts`) upserts `status = 'completed'` in the same transaction so manual study creation after skipping also clears the `Finish setup` prompt.
- **Role scoping:** Only `owner` and `admin` (`isAdmin(viewer.role)`) see onboarding or the `Finish setup` button. `team-lead` and `member` viewers always go straight to the normal app shell.

### 5.2 API Surface

1. **Extend `GET /api/auth/me` (`routes/auth.ts`):**
   - Include `onboardingStatus: 'in_progress' | 'completed' | 'skipped'` on `me.org` (plus `hasStudies: boolean` or derive completion when a study exists) so `App.tsx` decides on first paint whether to render `<Onboarding />` or the tabbed shell with zero extra round-trips or layout flash.
2. **Relax `POST /api/auth/signup` (`routes/auth.ts`):**
   - Allow `orgName` to be optional/defaulted (`z.string().trim().max(120).optional().transform(v => v || 'Personal')`) so the minimal first-run signup form only sends `{ email, password }`.
3. **Onboarding state routes (`routes/onboarding.ts`):**
   - `GET /api/onboarding/status` (`canEditConfig`, owner/admin only): returns step readiness facts in one lightweight call for polling and resume:
     ```ts
     {
       status: 'in_progress' | 'completed' | 'skipped',
       gatewayOrigin: string,          // e.g. http://localhost:4318 (derived for browser copy snippets)
       imports: {
         uploadsTotal: number,
         uploadsPending: number,       // session_uploads not yet parsed by import-loop
         sessionsImported: number,     // sessions with cost_source = 'import'
         runnableSessions: number,     // mineable imported sessions in supported harnesses
         reposImported: number,        // distinct repos in repo_bundles for this org
       },
       capture: {
         requestsCaptured: number,     // for Step B2's live gateway check
       },
     }
     ```
     *Note on `gatewayOrigin`:* Under `docker-compose.yml`, `TUNELOOP_GATEWAY_URL` inside the `control-plane` container is `http://gateway:4318` (Docker internal DNS), whereas the user's host terminal reaches `http://localhost:4318`! Expose an optional `PUBLIC_GATEWAY_URL` env var (set to `http://localhost:4318` in `docker-compose.yml`, or derived on loopback when `TUNELOOP_GATEWAY_URL` is `http://gateway:4318`) so Step B2's copy-paste snippets never hand out `http://gateway:4318` to a host shell.
     *Added by #280:* `serverNow` and `imports.lastUploadAt`, read in one query so the repo-bundle grace window (§3.2) runs on the database's clock, and `offersDocker` (`SANDBOX_PROVIDERS` names `docker`), which gates the local-Docker privacy copy.
   - `POST /api/onboarding/skip` (`canEditConfig`): sets `status = 'skipped'`.
   - `POST /api/onboarding/complete` (`canEditConfig`): sets `status = 'completed'`.
   - `POST /api/onboarding/resume` (`canEditConfig`): sets `status = 'in_progress'` (or handled via `/onboarding` route in the SPA).

### 5.3 Auto-Selecting Mining, Support & Judge Models
When the user connects providers in Step 3, `miningModels(db, orgId)` returns all `<provider>/<model>` IDs served on an organization-owned credential. Step 4 needs deterministic defaults for `miningModel` (which also seeds `grader`, `simulator`, and `environment`) and `judges[]`:

1. **`miningModel` (prep, simulator, environment, grader):**
   - Rank connected servable models using a small preference tier list in `control-plane/apps/server/src/web/src/lib/onboarding-models.ts`:
     - **Tier 1 (Strong mid-tier workhorses — best cost/quality balance for prep, simulator & grading):** `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-sonnet-4-5`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-5.6-sol`, `gemini-4-carbon`, `gemini-3.1-pro-preview`, `deepseek-v4-pro`, `qwen3.8-max`, `kimi-k3.1-pro`, `glm-5.3`.
     - **Tier 2 (Frontier heavyweights — great quality, higher cost, used if no Tier 1 model is enabled):** `claude-opus-*`, `claude-fable-*`, `gpt-6*-astra`, `gemini-4-argon`, `muse-wonder-*`.
     - **Tier 3 (Fast/lightweight models — fallback only when nothing in Tier 1–2 is available):** `*-flash*`, `*-lite*`, `*-mini*`, `*-luna*`, `claude-haiku-*`.
   - Match by canonical model suffix (so `openrouter/anthropic/claude-sonnet-5` or `bedrock/claude-sonnet-5` matches `claude-sonnet-5`). If none match known patterns (e.g. a custom local model), fall back to the baseline model or first candidate model. Within a tier, a newer version of a model family ranks first (`compareVersionDesc`, #282).

2. **`judges[]` (pairwise judge panel):**
   - Per `SandboxPanel.tsx`, judges favour their own model family's output.
   - Group connected Tier 1 + Tier 2 servable models by **model family** (`claude`, `gpt`, `gemini`, `deepseek`, `qwen`, `kimi`, `glm`, `grok`, `minimax`, `other`).
   - If ≥ 2 families have a Tier 1/2 model available, pick **1 top model per family (up to 3)** to form a balanced cross-family judge panel.
   - If only 1 family is configured, leave `judges = []` (which makes the mining model judge, matching `SandboxPanel`'s existing `"Mining model judges"` default) and note in the expandable `View & edit` panel that adding a second model family reduces self-preference bias.

### 5.4 Closing the 30-Second Gateway Reconcile Gap
Per `README.md` ("Configure, publish, and mint a key"), the gateway polls Postgres for newly published configs and newly minted API keys every `RECONCILE_INTERVAL = 30s` (`crates/gateway/src/main.rs`).

In onboarding, two places hit the gateway right after writing rows:
1. **Step 4 (`Run Study`):** `PUT /api/sandbox` mints the `Mining` key right before `POST /api/studies` queues session prep on the `mining` worker, which immediately calls the gateway using that `Mining` key.
2. **Step B2 (`Connect Your Coding Agent`):** `POST /api/keys` mints a `tl_sk_…` key right after `POST /api/config/publish`, and the user immediately pastes the command into Claude Code or Codex.

**Mitigation (do both):**
- **Publish early:** Step 3 and Step B1 publish the gateway config as soon as the user clicks `Continue →`, before Step 4 / Step B2 renders.
- **Immediate gateway reconcile endpoint:** Add `POST /internal/config/reconcile` on `crates/gateway/src/app.rs` (authenticated by the existing `TUNELOOP_CONFIG_KEY`-derived internal bearer token already used by `/internal/config/validate`). Calling it triggers an immediate in-process reconcile pass (`store.reconcile()`). Have `POST /api/config/publish`, `POST /api/keys`, and `PUT /api/sandbox` fire-and-forget (or `await` with a short timeout) `validator.reconcile()` when `validator` is configured. That eliminates the 0–30 second `401` cold-start window across the entire product—not just onboarding.
- **As built (#273):** the endpoint wakes the gateway's reconcile loop and answers once a pass that began after the call has finished (`ReconcileTrigger::now`, `crates/gateway/src/reconcile.rs`). The control plane awaits it after publishing, minting or revoking a key, saving or deleting the sandbox setup, and creating a study, and logs a failure rather than failing the request. The 30-second pass stays as the fallback.

### 5.5 Component Reuse Map
Avoid duplicating existing forms and validation logic in `control-plane/apps/server/src/web/src/`:

| Onboarding piece | Existing code to reuse / extract |
|---|---|
| Step 1 CLI command + token | Extract command display & token helper from `components/ImportSessions.tsx` |
| Step 2 session search & picker | Reuse `pages/studies/SessionChooser.tsx` (`runnable: '1'`) + new compact preset cards |
| Step 3 catalog & custom providers | Extract `CredentialInputs` / provider creation from `pages/Providers.tsx` and reuse `CustomProviderForm` / `PRESETS` from `pages/CustomProvider.tsx` |
| Step 3 baseline & rule checks | Reuse `usualModel`, `checkStudyRule`, `expandStudy`, `sameAsBaseline` from `lib/study-rule.ts` |
| Step 4 cost estimate & rubrics | Reuse `studyEstimate`, `meanSessionCost` (`lib/study-rule.ts`) and `RubricsEditor` (`pages/studies/Rubrics.tsx`) |
| Step 4 Modal sandbox override | Extract Modal token inputs from `components/SandboxPanel.tsx` |

---

## 6. Edge Cases Checklist

- **Browser reload mid-onboarding:**
  - `org_onboarding.status` stays `in_progress`.
  - The import token (Step 1) is cached in `sessionStorage` so reloads don't mint extra tokens; if `sessionStorage` was cleared (new browser window), a fresh token can be minted cleanly.
  - The gateway key (Step B2) is never stored (#286): a reload finds the user's active key and shows its prefix rather than minting another.
  - Connected providers (saved as config rows) and imported sessions (saved in `sessions`) are read from the server on load, so resuming picks up with existing data intact.
- **Zero local transcripts on the user's machine:**
  - If the user runs the CLI and 0 transcripts exist, or if they run Tuneloop on a clean VM, the secondary link (`Point your coding agents at our gateway…`) is visible from the start on Step 1.
- **Transcripts uploaded without git repos (`reposImported = 0`):**
  - E.g. sessions run in `~/Desktop` scratch folders with no git repo. Step 1's status explains that session replay needs git-backed sessions so sandboxes can check out the starting commit, and either lets them import a git project folder (`--dir`) or switch to Gateway capture.
- **`mining_defaults` (`study_rubrics`) not written yet on fast boot:**
  - The `replay` worker writes default rubrics into `mining_defaults` on startup (`docs/internal/studies.md`, "Grading"). If the user reaches Step 4 while `studyOptions.defaults.rubrics` is still `null`, `POST /api/studies` without `rubrics` edits already uses the server/mining defaults; only opening the rubric editor waits on `defaults.rubrics`.
- **Single-model provider configuration:**
  - A comparison study requires at least 1 candidate model distinct from the baseline (`≥ 2` distinct models total, since effort defaults to `high` for both). Step 3 disables `Continue` with a clear prompt (`Select at least one model to compare against the baseline`) until ≥ 2 models are available or a second model/provider is added.
- **Deployment without Docker sandboxes (`SANDBOX_PROVIDERS` unset on K8s):**
  - Step 2 omits the "local Docker runs 1 sandbox at a time" copy if `'docker'` is not in `sandbox.offered`, and Step 4 either defaults to `'kubernetes'` (if offered) or expands the Modal token fields inline (if `'modal'` is the only offered sandbox provider).

---

## 7. Implementation Plan (Stacked PRs)

*Built as planned: PR 1 to PR 5 are #273 to #277, merged on 2026-12-04, with the follow-ups in the status line. Where the build differs from the plan, it is noted below.*

Following repository conventions (worktrees off `origin/main`, red→green route/store tests first, UI copy table confirmed before landing UI PRs):

1. **PR 1 (#273) — Gateway immediate reconcile + public gateway URL plumbing:**
   - Add `POST /internal/config/reconcile` on `crates/gateway` behind the internal bearer token, wire `Validator.reconcile()` in `@tuneloop/cp-config`, and invoke it from `POST /api/config/publish`, `POST /api/keys`, and `PUT /api/sandbox`.
   - Add `PUBLIC_GATEWAY_URL` (`http://localhost:4318` in `docker-compose.yml`) so control-plane onboarding snippets show the host-reachable gateway URL rather than `http://gateway:4318`.

2. **PR 2 (#274) — Onboarding store, migration `024_onboarding.sql`, and backend routes:**
   - Migration `024_onboarding.sql` with backfill marking existing active orgs `completed`.
   - Optional `orgName` default on `POST /api/auth/signup`; `onboardingStatus` exposed on `GET /api/auth/me`.
   - Auto-complete onboarding inside `createStudy`.
   - `GET /api/onboarding/status`, `POST /api/onboarding/skip`, `POST /api/onboarding/complete`, `POST /api/onboarding/resume` with full route + isolation tests (`routes/onboarding.test.ts`).

3. **PR 3 (#275) — Minimal first-run signup + Onboarding shell + Step 1 (Import) & Step 2 (Choose Sessions):**
   - Streamlined two-field `Auth.tsx` when `anyOrgs === false`.
   - Full-screen `<Onboarding />` container in `App.tsx` + `Skip setup` + masthead `Finish setup` button when skipped.
   - Step 1 (immediate CLI command with `sessionStorage` token cache, local-Docker privacy copy, Node 22 Docker fallback, live `GET /api/onboarding/status` poller). The Docker fallback was removed in dde9d0a (§3.2), and the Welcome screen came after, in #279.
   - Step 2 (`1 recent` / `3 recent` / `Choose sessions` presets, ≥2-turn preference, inline selected session cards). Built with a preference for sessions that made tool calls instead (§3.3).

4. **PR 4 (#276) — Step 3 (Providers & Models), Step 4 (Review & Run), and Post-Run Welcome:**
   - Step 3 provider tiles + model search, auto-enabling catalog models on save, custom/OpenRouter/LiteLLM support, subscription-provider filtering, baseline auto-match + skippable nudge, auto-publish on continue.
   - Deterministic `miningModel` and cross-family `judges[]` auto-selection (`lib/onboarding-models.ts` + unit tests).
   - Step 4 consolidated Review & Run screen (Docker/Modal toggle, expandable judging/prep/rubrics editor, cost & Docker runtime callout, one-click `Run Study`).
   - Dismissible first-study orientation banner on `StudyPage.tsx` (`?welcome=1`).

5. **PR 5 (#277) — Secondary Gateway Capture Quickstart (Steps B1 & B2) + README update:**
   - Step B1 provider setup (including subscription pass-through types) + auto-publish.
   - Step B2 auto-minted gateway key + copy-paste tabs for `Claude Code`, `Codex`, `opencode`, and `pi` + non-blocking live request poller + completion handoff to `/sessions`. Since then the key is minted only when the user has none and is never stored (#286), and an `Antigravity` tab joined (#293).
   - Simplify `README.md` ("With Docker Compose") to reflect the guided first-run onboarding flow.
