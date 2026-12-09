---
type: review
task_slug: weekly-cost-report
created: 2026-12-09
spec: "[[SPEC-weekly-cost-report]]"
plan: "[[PLAN-weekly-cost-report]]"
rounds: 2
---

# REVIEW: weekly-cost-report

Reviewer: `code-reviewer` (fresh context), 2 rounds. Round 2 reported no findings.

## Findings

| id | severity | file:line | finding | disposition | authority |
|---|---|---|---|---|---|
| R1-1 | P3 | web/src/logic/weekly.ts:96 | `fmtChange` omitted the percent when `pct` is null; SPEC S3 says it shows "—" | accepted | SPEC S3 — fixed: appends `（—）`; test added |
| R1-2 | P3 | web/src/logic/weekly.ts:34 | Malformed `date` made `toISOString()` throw, crashing the view and export | accepted | agent — fixed: rows with an invalid date are skipped; test added |
| R1-3 | P3 | web/src/logic/weekly.ts:58 | A calendar week absent from the data would make "change" compare against a non-adjacent week | rejected | shared/types.ts `DaySummary` doc: `/api/summary/days` returns one entry per day, empty days included, so no inner week is ever absent |
| R1-4 | P3 | tests/weeklyCost.test.ts | No unit tests for `fmtChange` formatting | accepted | agent — added `weekly formatting and hardening` tests |
| R1-5 | P3 | web/src/logic/weekly.ts:66 | `Math.round(-33.5)` = −33 (half toward +∞) | rejected | SPEC AC-002 specifies `round`; acceptable |

## Evidence

- RED: with a stub `weeklyCost` returning `[]`, 17/20 AC rows failed on their assertions; the 3 passing rows assert absence (empty input; 0- and 7-day exports have no weekly section).
- GREEN: `npm run typecheck` clean; `npm test` 41 files / 587 tests pass.
- `hm check --slug weekly-cost-report`: exit 3 (degraded) — the AC gate runs pytest only (vitest project) and the CI gate does not recognise `ci.yml`; approval, contract, security and CVE sections OK. Not reported as a pass.
- Manual (S1, S4) via Playwright against `npm run start` + `npm run dev:web`, 2026-12-09: the 7-day tab shows no weekly table; the 30-day tab shows 5 weeks newest first (12/7–12/13 partial 3 days, 11/9–11/15 partial 6 days), weekly total $0.23 matching the daily table total, budget $20/day × covered days ($60 / $140 / $120), increase in orange. The `.md` download from the 30-day tab contains `## 每週成本` with the same rows; the 7-day download does not. No console errors (4 warnings, all pre-existing: AudioContext autoplay, THREE.Clock deprecation).
