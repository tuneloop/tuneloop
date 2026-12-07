# Benchmarks UX Overhaul

Design and implementation summary for bringing the `/benchmarks` tab (`SessionReplay.tsx`, `pages/studies/*`, `pages/benchmarks/*`, `SandboxPanel.tsx`, `SandboxImage.tsx`, `routes/studies.ts`, and `packages/store/src/studies.ts`) into visual, structural, and plain-language alignment with `Metrics` (`docs/metrics-ux.md`), `Artifacts` (`docs/artifacts-ux.md`), and `Onboarding`.

---

## 1. Benchmarks Home & Replay Setup (`StudyList.tsx`, `SandboxPanel.tsx`, `SandboxImage.tsx`)

- **Compact collapsible replay-environment bar:** When `sandbox.setup` is healthy and no repository images are actively building or failing, `SandboxPanel` and `SandboxImage` collapse into a single status bar (`Replay environment · Local Docker / Modal / Kubernetes · Prep & grading · Configure`), auto-expanding whenever setup is missing, failing, or actively building images.
- **Studies `<Card>` table with outcomes & filters:** Wraps the studies list in `<Card>` with contextual count + spend summaries, status `<Seg>` (`All | Running | Completed`), search input, `max-h-[calc(100vh-290px)]` scrolling, sticky `<SortTh>` button headers, `Candidates` (replacing `Tries` + the conflicting `Configs` count column), and a `Top result` column surfacing the best rated candidate's call and cost delta (`Better` / `No clear diff` / `Worse` · `38% cheaper` / `14% more expensive`).
- **Onboarding terminology alignment:** Replaces legacy `Mining model` / `mining asks` / `Mining key` / `the recipe agent` / `Ours | My own` copy with `Preparation & grading model`, `Judge panel`, `Default | Custom` base image, and `Repository sandbox images` (`Rebuild image`), and links failed install steps directly to `/sessions?win=all&session=<id>`.

---

## 2. Study, Session & Run Detail (`StudyPage.tsx`, `SessionPage.tsx`, `RunPage.tsx`, `Judging.tsx`)

- **Context-aware nouns & model-only decluttering:** Uses `Model` / `models` / `+ Add models` on model-comparison studies and `Routing config` / `routing configs` / `+ Add routing configs` on signal-routed studies. Hides routing-only noise (`Labelling` tile, `"0 labelled"`, and `Touched` column) on model-only studies, and renames `Touched` to `Re-routed turns` on signal-routed studies.
- **Unified `Results` card & interactive `Quality vs. cost` chart:** Merges `Against the baseline`, `Leaderboard`, and `Configs` into one sortable `<Card>` table (`vs. Baseline`, `Rating` + 90% CI, `Avg score`, `Spend / session` + cost delta, `Avg time`, `Sessions`). Upgrades `QualityCost` with `<Card>` framing, inline header toggles (`Labels`, `Pareto frontier`), a React hover popover, a dashed `1000` baseline reference line, and a distinct `Baseline` marker.
- **State-aware `Pipeline steps` & upgraded `Sessions` matrix:** Shows `Pipeline steps` near the top while a study is live or failed, and collapses it below `Sessions` once `done`. Adds status/repo/search filters, `max-h-[520px]` scrolling, sticky `<SortTh>` headers, `HARNESS_LABEL` formatting, and named model/config column headers in `Sessions`, plus URL-synced `?tab=grading`.
- **Session & Run page polish:** Moves `Runs` above `Original session changes` (`Reference`) on `SessionPage` and tucks technical snapshot flags inside a collapsible `Replay fidelity notes` disclosure. Adds `siblings` to `GET /api/study-runs/:id` (preserving reusing-study context via `?study=<id>`) for a 1-click same-session model switcher on `RunPage`, replaces raw `"0 messages sent"` / `"The candidate's session was not kept."` on queued/starting/cancelled runs with clear status placeholders, and fixes `/sessions?win=all&session=<id>` SPA links.

---

## 3. Creation Dialogs, Caching & Store Performance

- **Streamlined `NewStudy`, `AddConfigs`, and `AddSessions` dialogs:** Places a `Compare models | Route by signals` `<Seg>` at the top of `NewStudy` and `AddConfigs` so toggling never mutates out-of-viewport fields, pre-fills a default study name, defaults random session count (`Random sessions`) to `0` from the start in both `NewStudy` and `AddSessions`, collapses effort/support/concurrency controls behind `Advanced settings`, and aligns `SessionRangeField` with `<WindowPicker>`.
- **Instant navigation cache & parallelized store reads:** Adds bounded in-memory caches (`pages/studies/cache.ts`) across `StudyList`, `StudyPage`, `SessionPage`, and `RunPage` for instant Back/breadcrumb transitions, and folds `supportMeans` and `studySteps` into `readStudy`'s parallel `Promise.all` batch on every 4-second live poll.
