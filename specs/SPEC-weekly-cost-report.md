---
type: spec
task_slug: weekly-cost-report
status: approved
created: 2026-12-09
tags: [web, days-view, cost, report]
test_framework: vitest
interview_rounds: 1
summary: Weekly (Mon–Sun) cost table in the 30-day multi-day view and the Markdown export, with week-over-week change, budget level and average per active day.
---

# SPEC: weekly-cost-report

## Intent

The multi-day view shows cost per day and per project, but not how spending trends week to week. A weekly roll-up in the 30-day view (and in the exported report) makes the trend and budget pressure visible at a glance.

## Outcomes

- The 30-day tab of the multi-day view shows a "weekly cost" table: one row per Mon–Sun week touching the range, newest first.
- Each row shows: week range, covered days (partial marker when < 7), total cost, average per active day, change vs previous week (USD per day and %), and budget level when `budget.dailyUsd` is set.
- The Markdown report exported with 30-day data contains a `## 每週成本` section with the same rows.

## In-Scope Scenarios

- **S1 (normal):** Given 30 days of `DaySummary` data spanning 5–6 calendar weeks, when the 30-day tab is open, then a weekly table lists every week with summed cost, edge weeks marked partial.
- **S2 (edge — in-progress week):** Given the current week has only 3 days so far, when weeks are compared, then the change is computed on average cost per covered day, so a short week is not shown as a drop.
- **S3 (edge — zero / no budget):** Given the previous week cost $0, or no budget is configured, then the percent change is null (shown as "—") and no budget level is shown.
- **S4 (export):** Given the export is produced from the 7-day tab (7 days), then the report has no weekly section; from the 30-day tab it has one.

## Non-Goals

- No new server endpoint or API change; weekly rows are derived client-side from `/api/summary/days`.
- No LINE notification for weekly cost.
- No persisted weekly data.
- No per-project weekly breakdown.
- No weekly table in the 7-day tab.

## Constraints

| Constraint | Value |
|---|---|
| Test framework | vitest (`npm test`) |
| Language | TypeScript, React (existing `web/` conventions) |
| Placement of logic | New pure module `web/src/logic/weekly.ts` |
| Week boundary | Monday 00:00 local; weekday derived from the `DaySummary.date` string (YYYY-MM-DD), not from `since`, so DST/timezone cannot shift it |
| Budget source | Existing `budget.dailyUsd` via `dailyBudget()`; level via existing `budgetLevel()` |
| UI language | Traditional Chinese, matching existing view strings |

## Irreversible Decisions

none

## Acceptance Criteria

Function under test: `weeklyCost(days, dailyBudget)` in `web/src/logic/weekly.ts`, returning week rows oldest → newest. Each row: `weekStart` (Monday YYYY-MM-DD), `days` (covered day count), `partial` (`days < 7`), `costUsd`, `avgPerActiveDay` (number | null), `change` (`{ perDayUsd, pct }` | null), `budgetUsd` (number | null), `level` (`BudgetLevel` | null).

### AC-001: Days group into Monday–Sunday weeks with summed cost

Rows from `weeklyCost` give `[weekStart, days, partial, costUsd]` per week, matching the golden table (including year-end and empty input).

### AC-002: Week-over-week change uses average cost per covered day

`change` is null for the first week; otherwise `perDayUsd = avg(cur) − avg(prev)` where avg = cost ÷ covered days, and `pct = round(perDayUsd ÷ avg(prev) × 100)`, null when `avg(prev)` is 0.

### AC-003: Average per active day counts only days with cost > 0

`avgPerActiveDay = costUsd ÷ (days with costUsd > 0)`, null when no day has cost.

### AC-004: Weekly budget is dailyUsd × covered days, rated by budgetLevel

With a budget: `budgetUsd = dailyBudget × days`, `level = budgetLevel(costUsd, budgetUsd)`. Without one: both null.

### AC-005: Exported report has a weekly section only for more than 7 days

`buildReport({ summary, days })` contains the heading `## 每週成本` iff `days` has more than 7 entries.

## Verification

| Scenario | Mode | AC |
|---|---|---|
| S1 | unit | AC-001, AC-003 |
| S2 | unit | AC-002 |
| S3 | unit | AC-002, AC-004 |
| S4 | unit | AC-005 |
| S1 (rendering in the 30-day tab, absent in the 7-day tab) | manual | — |

## Open Questions

none

## Refinement Decisions

- **Intent:** `[intent] none` — `intent.yaml` has no active or proposed intent. Undo cost: none.
- **Pure client-side module** (`web/src/logic/weekly.ts`) over existing `/api/summary/days` data; no server change. Undo cost: low.
- **Change metric is per covered day**, not raw totals, because the current week is usually partial; pct rounded to integer, null when previous average is 0 or there is no previous week. Undo cost: low (one function).
- **Average per active day** excludes $0 days; null when none. Undo cost: low.
- **Weekly budget** = `dailyUsd × covered days` via existing `budgetLevel()`; null level without a budget. Undo cost: low.
- **Export weekly section only when > 7 days** are passed (i.e. from the 30-day tab). Undo cost: low.
- **On-screen table verified manually**, not as a judgment AC: the harness has no UI rubric. Undo cost: none.
- **Weekday from the date string** (UTC parse of YYYY-MM-DD), so local timezone/DST cannot mis-assign a day. Undo cost: low.
- **Amendment 2026-12-09 (ship review):** `weeklyCost(days, budget, today?)` — when `today` is given, the in-progress day is left out of the week-over-week comparison (a week containing only today has `change: null`); totals, averages and budget still include today. `perDayUsd` is rounded to cents so float noise is not shown as a change, and `pct` is 0 whenever the rounded `perDayUsd` is 0. The exported report's column header says today is excluded. Golden rows are unchanged (they pass no `today`). Undo cost: low.
- **Golden rows hand-computed** from calendar facts (2026-11-30 and 2026-12-07 are Mondays, 2026-12-27 is a Sunday; verified with `Date.getUTCDay`). Undo cost: none.
