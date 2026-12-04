# Tasks — add-quantitative-studio

Tier 2 contract (`paseo-tier2`). Serial slices; one branch, one worker. Do not push, do not apply the migration to any database, do not touch production.

- [x] 1.1 T-01 Schema, deterministic engine, and grading branch
  - Depends on: none
  - Write scope: `supabase/migrations/074_quantitative_studio.sql`, `src/lib/supabase/types.ts`, `src/lib/prep/quantitative/**`, `tests/unit/prep-quantitative-templates.test.ts`, `tests/unit/prep-quantitative-completion.test.ts`
  - Entry: `src/lib/prep/quantitative/index.ts`
  - Verify with: `npx vitest run tests/unit/prep-quantitative-templates.test.ts tests/unit/prep-quantitative-completion.test.ts && npx tsc --noEmit`
  - Scenarios: SCEN-QS-01, SCEN-QS-02, SCEN-QS-03, SCEN-QS-04, SCEN-QS-05, SCEN-QS-06, SCEN-QS-07, SCEN-QS-11, SCEN-QS-12, SCEN-QS-13, SCEN-QS-22, SCEN-SESS-04, SCEN-SESS-05, SCEN-SESS-06

- [x] 2.1 T-02 Server routes and Daily Mix integration
  - Depends on: T-01
  - Write scope: `src/lib/prep/contracts.ts`, `src/lib/prep/session.ts`, `src/lib/prep/daily-mix.ts`, `src/app/api/prep/quantitative/route.ts`, `src/app/api/prep/sessions/complete/route.ts`, `src/app/api/prep/parent-insights/route.ts`, `tests/unit/prep-quantitative-route.test.ts`, `tests/unit/prep-daily-mix.test.ts`, `tests/unit/prep-session-checkin.test.ts`, `tests/unit/prep-parent-insights-route.test.ts`
  - Entry: `src/app/api/prep/quantitative/route.ts`
  - Verify with: `npx vitest run tests/unit/prep-quantitative-route.test.ts tests/unit/prep-daily-mix.test.ts tests/unit/prep-session-checkin.test.ts tests/unit/prep-parent-insights-route.test.ts`
  - Scenarios: SCEN-QS-08, SCEN-QS-09, SCEN-QS-10, SCEN-QS-14, SCEN-QS-15, SCEN-QS-16, SCEN-QS-20, SCEN-QS-21, SCEN-QS-23, SCEN-QS-24, SCEN-SESS-01, SCEN-SESS-02, SCEN-SESS-03

- [x] 3.1 T-03 Child drill UI and entry
  - Depends on: T-02
  - Write scope: `src/app/[locale]/(prep)/prep/quantitative/**`, `src/app/[locale]/(prep)/prep/page.tsx`, `src/components/prep/**`, `src/messages/zh.json`, `src/messages/en.json`, `tests/unit/prep-quantitative-ui.test.ts`
  - Entry: `src/app/[locale]/(prep)/prep/quantitative/page.tsx`
  - Verify with: `npx vitest run tests/unit/prep-quantitative-ui.test.ts`
  - Scenarios: SCEN-QS-17, SCEN-QS-18, SCEN-QS-19

- [x] 4.1 T-04 Gated integration and contract close-out
  - Depends on: T-03
  - Write scope: `tests/integration/prep-rls.test.ts`, `tests/unit/prep-rls-policies.test.ts`, `openspec/changes/add-quantitative-studio/tasks.md`, `openspec/changes/add-quantitative-studio/run-log.md`
  - Entry: `tests/integration/prep-rls.test.ts`
  - Verify with: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts tests/unit/prep-rls-policies.test.ts`
  - Scenarios: SCEN-QS-05, SCEN-QS-07, SCEN-QS-11, SCEN-QS-13
