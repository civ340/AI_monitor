---
type: plan
task_slug: weekly-cost-report
status: complete
created: 2026-12-09
spec: "[[SPEC-weekly-cost-report]]"
summary: Pure weeklyCost() module, a weekly section in the Markdown report, and a weekly table in the 30-day DaysView tab.
---

# PLAN: weekly-cost-report

One phase is enough: a single new pure module plus two small, client-only call sites; no server, API or storage change.

- **Phase 1** — scope: `web/src/logic/weekly.ts` (new), `web/src/logic/report.ts` (weekly section), `web/src/DaysView.tsx` (table in 30-day tab), `web/src/styles.css` (if needed), `tests/weeklyCost.test.ts` (new) · exit: `npx vitest run tests/weeklyCost.test.ts && npm run typecheck && npm test` · risk: low — client-only, additive; export Markdown gains a section · rollback: revert the phase's files.

## 🚧 Contract Boundaries

### Do not change

- server/
- shared/types.ts
- config.json

## Decisions

- ADR-001: Weeks are Monday–Sunday; weekly table only in the 30-day tab plus the Markdown export; rows show change vs previous week, budget level and average per active day. **Decided by:** user (/hm:spec interview, 2026-12-09)
- ADR-002: Week-over-week change compares average cost per covered day; weekday derived from the `date` string, not `since`. **Decided by:** user (approved SPEC Refinement Decisions)
- ADR-003: Golden rows pasted into the TypeScript test as literal constants (`AC_NNN_ROWS`); `export-golden` in harness-maker 0.66.1 has no `--inline` flag and writes `specs/SPEC-weekly-cost-report.golden.json`, whose content is pasted unchanged. **Decided by:** agent
