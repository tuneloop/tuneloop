# Metrics UX Overhaul (AL-329)

Design and implementation plan for cleaning up layout, performance, chart hierarchy, drill-downs, and copy across the `/metrics` tab (`Metrics.tsx`, `TimeToShip.tsx`, `DefectRate.tsx`, `charts.tsx`, `routes/metrics.ts`, and `packages/store`).

Status (2026-12-11): built, merged as #288 on 2026-12-05.

---

## 1. Goals

1. **Fast initial load:** Eliminate redundant `block_artifacts_resolved` full-org materializations and heavy unused joins on initial `/metrics` load; render per-section skeletons rather than blank `"Loading…"` text.
2. **Cohesive executive header (Option A):** Span the 3 KPI tiles cleanly across 100% of the page width (`grid-cols-3`), show **both PR and Ticket headline figures side-by-side** in `Cost per shipped artifact` (matching `Time to ship`), and keep top-level tiles governed strictly by global scope controls (`Time window` + `Team`).
3. **Clear visual hierarchy per metric:** Lead every metric with **that metric's trend over time**, followed by **dimensional breakdown** (populated by default rather than an empty prompt card) and **scrollable, actionable item tables** with working `Sessions →` / Jira / GitHub links.
4. **Plain, user-facing language:** Strip internal pipeline jargon (`converted/unconverted`, `chained`, `latent`, `maturing`, `traced/inferred`, `blame`, SQL-spec footnotes) in favor of concise, self-explanatory labels and lightweight `?` tooltips where needed.

---

## 2. Page Chrome, Navigation & Controls

- **Heading & tab:** Keep `Metrics` in the top navigation bar (preserving single-noun nav symmetry alongside `Gateway`, `Sessions`, `Artifacts`, `Benchmarks`, `Settings`), and pair the page heading with a concise subtitle: *"Cost, speed, and quality across shipped pull requests and tickets."*
- **Global scope bar (above tiles):**
  - Reuse `<WindowPicker>` (`7d | 14d | 30d | 90d | All | Custom`, defaulting to `30d`) for parity with `Sessions` and `Artifacts`, including custom `from → to` date ranges.
  - Keep the admin `Team` selector (`All teams`, `<team>`, `No team`) on the right. For team leads and members, replace the 6 metric-specific legalese `scopeNote` sentences with a compact read-only scope badge in the same slot (`Team: <Name>` or `My activity`).
  - Drop the `"Last N days · change vs the N days before"` inline caption; show `"vs. previous period"` in the `%` delta tooltip.
- **3-column KPI tile strip (Option A):**
  - Change `TileGrid` on `/metrics` from `repeat(auto-fill, minmax(260px, 1fr))` (which left an empty 4th column) to `grid-cols-1 md:grid-cols-3`.
  - **Tile 1 — Cost per shipped artifact:** Dual-column layout matching `Time to ship`:
    - Left: `$X.XX` (`N PRs` + `%` delta)
    - Right: `$Y.YY` (`M tickets` + `%` delta)
    - Subtitle: `Average session spend per shipped item`
  - **Tile 2 — Time to ship:** Dual-column layout (`PRs` | `tickets`), subtitle: `Median time from open to merge or close`.
  - **Tile 3 — Defect rate:** Single PR figure (`X.X%` + `%` delta), pinned to the standard `14d` detection window on the headline tile (`N of M PRs led to a bug within 14d`).
  - Switching active metric tiles uses `window.history.pushState` (so browser Back returns to the previously viewed metric rather than exiting `/metrics`), while filter tweaks within a metric keep `replaceState`.
- **Metric-local filter bar (below tiles):**
  - Governs **only** the open metric's detail panels below — never mutates the 3 headline tiles above.
  - Spell out `Pull requests | Tickets` (matching `Artifacts`, without the redundant `ARTIFACT` prefix).
  - Standardize PR size labels to line-count sizes (`XS (1–10 lines)`, `S (11–100)`, `M (101–500)`, `L (501–1.5k)`, `XL (1.5k+)`) instead of subjective complexity labels (`Trivial` … `Highly Complex`).
  - Place the Ticket `Type` multi-select consistently in the metric filter bar on both `Cost` and `Time to ship`.
  - On `Defect rate`, rename `Lookback` (`7d..None`) to `Detection window` (`7d | 14d | 30d | 90d | Any time`).

---

## 3. Metric-by-Metric Changes

### 3.1 Cost per shipped artifact

1. **Panel 1 — Cost per merged PR / closed ticket over time (New primary chart):**
   - Line/bar trend of average cost per shipped unit per bucket, with interactive hover card showing `$X.XX avg · N shipped · $Y.YY total spend`.
   - Supports optional dimensional breakdown (`By: Repository | Size` for PRs; `By: Type` for tickets) in a companion **Cost per item by group** card (defaulted to `Repository` for PRs, `Type` for tickets).
2. **Panel 2 — Pull requests / Tickets by spend (Unified table):**
   - Replaces the standalone `Unconverted spend` table with an actionable table sorted by spend descending, with a segmented filter (`Shipped` | `Open & unmerged` | `All`), scrollable within `max-h-[420px]`, inline proportional spend bars, Title-cased status badges (`Merged`, `Open`, `Closed`, `Won't do`), `Last activity`, and clickable `Sessions →` links.
3. **Panel 3 — Session spend by outcome (Simplified stacked bar):**
   - Accounts for **100% of developer session spend** in the window so numbers reconcile directly with `Gateway → Usage`, split into three plain-English bands:
     1. **Shipped** (spend on merged PRs / closed tickets)
     2. **Open / unmerged** (spend on open or closed-unmerged PRs / tickets)
     3. **Unlinked sessions** (exploratory / non-PR / non-ticket sessions)
   - Fixes conversion percentage rounding (never display `100%` when unmerged/unlinked spend is non-zero) and formats all currency figures with thousands separators (`$2,154.67`).
4. **Throughput hover enrichment:**
   - Include total spend and average cost per item on hover across shipped counts.

### 3.2 Time to ship

1. **Panel 1 — Median time to ship (Single-axis line chart):**
   - Remove the dual-axis count bars from `ComboChart` so the chart cleanly plots **median duration** on a single Y-axis; keep shipped item count in the hover tooltip (`2.4h median · 6 PRs merged`).
   - Remove the repetitive summary/coaching paragraph beneath the chart.
2. **Panel 2 — Time to ship by repository / size / type:**
   - Default the breakdown dimension (`Repository` for PRs, `Type` for tickets) with an inline `By [Repository ▾]` selector in the card header so the card immediately renders useful bars instead of an empty prompt.
   - Keep the top trend chart single-line unless the user toggles group lines on.
3. **Panel 3 — Merged PRs / Closed tickets table:**
   - Wrap in `max-h-[420px] overflow-y-auto` with sticky headers.
   - Fix `Sessions →` drill-in (`/sessions?artifact=...`) in `packages/store` so artifacts reached via `session_artifacts` links (without block-level spend charges) also list their linked sessions instead of opening an empty Sessions page.

### 3.3 Defect rate

1. **Setup & analysis status callouts:**
   - When GitHub App or Jira is not connected, render a clear empty-state callout linking to `Settings` rather than `"0 of 0 PRs"`.
   - When `AI defect origin tracking` is disabled in `Settings → Analysis` and unattributed bugs exist, show a subtle admin hint linking to `Settings → Analysis`.
2. **Summary strip renames:**
   - `Defect rate` | `Linked to a PR` | `Median time to detect` | `Median time to fix` | `Unattributed bugs`.
3. **Panel 1 — Defect rate over time:**
   - Rename hatched-bar legend to `Window still open (< Wd since merge)` and remove the multi-sentence lookback riddle beneath the chart.
4. **Panel 2 — Defect rate by agent / repository / size:**
   - Default to `Repository` (or `Agent`) with an inline selector in the card header rather than rendering an empty placeholder card.
5. **Panel 3 — Bugs (Scrollable, de-jargoned):**
   - Constrain list height (`max-h-[420px] overflow-y-auto`).
   - Replace `traced` / `inferred` / `untraced` badges on collapsed rows: show the **introducing PR chip (`owner/repo#N`)** directly on linked rows, and `No fix PR` or `Unattributed` on unlinked rows.
   - Replace `"Nd latent"` / `"Nd to fix"` with `"detected in Nd"` / `"fixed in Nd"`.
   - Inside expanded `BugChain`:
     - Link `originSessionId` and `fixSessionId` to `/sessions?win=all&session=<id>` (`Claude Code · View session →`) whenever `policyViewerOf` permits the viewer to open that session.
     - Rename `"Root cause, as the model read it"` → `Root cause`.
     - Remove `"Found by the model, since blame alone couldn't say"`, `"N of the fix's removed lines blame to it"`, and `"a commit no PR carried"` (`Direct commit`).
     - Replace `"Not traced: the fix's removed lines didn't point to one PR clearly enough."` with `"Could not confidently link this fix to a single introducing PR."`
     - Remove the static pre-fix `"Where it lived, before the fix"` code block.
6. **Panel 4 — PRs that led to defects (Distinct PR rows + multi-bug links):**
   - Deduplicate `artifacts` in `composeDefectRate` by origin PR (`repo#number`) so row count matches the KPI tile's numerator (`N PRs · M bugs`).
   - Render all bugs introduced by a PR as clickable chips in the `Bugs` column (clicking expands and scrolls to that bug in `Bugs`, alongside an external Jira `↗` link).
   - Constrain table height (`max-h-[420px] overflow-y-auto`) with sticky `<thead>`, and rename `"Days to bug"` → `Time to detect`.

---

## 4. Shared Chart & Formatting Improvements (`charts.tsx`)

- **Interactive hover popover & column highlight:** Replace native browser `<svg><title>` tooltips with a lightweight React tooltip + subtle vertical column highlight band across `StackChart`, `LineChart`, and `RateBars` (working cleanly even on 0-value buckets and narrow multi-series bars).
- **Human-readable X-axis dates:** Format daily ticks as `Nov 12` (instead of `2026-11-12`), weekly ticks as `Oct 5` (instead of `2026-W41`, showing `Oct 5 – Oct 11, 2026` in the tooltip), and monthly ticks as `Nov '26`.
- **Number formatting:** Add thousands separators to `usd()` (`$2,154.67`), clean Y-axis rounding on `StackChart` so ticks don't mix `$0.00`, `$96.73`, and `$193`, and guard percentage rounding away from `100%` when a remainder exists.

---

## 5. Backend Performance & Store Changes

1. **Lightweight `/api/metrics/defect-rate/kpi`:** Add `defectRateKpi()` in `packages/store/src/defect-rate.ts` that skips `listDefectsEnriched`'s JSONB `evidence` fetch and omits the `pr_attribution_lines` `LATERAL` join (only needed when `by === 'harness'`), cutting the heaviest query on initial `/metrics` load.
2. **Combined dual-kind KPI endpoints:**
   - Update `/api/metrics/cost-artifact/kpi` (and `/api/metrics/cost-artifact`) to return both `pr` and `ticket` headline KPIs in one call (matching `/api/metrics/time-to-ship/kpi`), sharing a single `block_artifacts_resolved` materialization bounded to relevant sessions/artifacts.
   - Combine `timeToShipKpi('pr')` and `timeToShipKpi('ticket')` into a single SQL pass rather than materializing `block_artifacts_resolved` twice.
3. **Cost over time & shipped items by spend:**
   - Extend `costCurves` (or add `costTrend`) to return per-bucket shipped spend, shipped count, cost per unit, and optional `repo` / `size` / `type` breakdown, plus unlinked session spend (`spend - attributedSpend`).
   - Add `/api/metrics/cost-artifact/items` (or extend `/unconverted`) to support listing shipped and open/unmerged artifacts sorted by spend, with `Sessions →` reach.
4. **Session drill-in & defect session links:**
   - Update `/api/sessions` (`artifact_id` filter) to match `session_artifacts` links in addition to `block_artifacts_resolved` charges so `Sessions →` from `Time to ship` never lands on an empty list.
   - Return `originSessionOpenable` / `fixSessionOpenable` booleans (checked against the viewer's scope) alongside `originSessionId` / `fixSessionId` on defect detail responses, plus `{ githubConnected, jiraConnected, llmDefectsEnabled }` on `/api/metrics/defect-rate`.
