# Tasks — add-ssat-writing

Tier 2 contract (`paseo-tier2`). Serial slices; one branch, one worker. Do not push, do not apply the migration to any database, do not touch production. Real LLM calls are out of scope; tests inject `fetch`.

- [x] 1.1 T-01 Schema, seeded prompts, and RLS
  - Depends on: none
  - Write scope: `supabase/migrations/076_ssat_writing.sql`, `src/lib/supabase/types.ts`, `tests/unit/prep-rls-policies.test.ts`
  - Entry: `supabase/migrations/076_ssat_writing.sql`
  - Verify with: `npx vitest run tests/unit/prep-rls-policies.test.ts && npx tsc --noEmit`
  - Scenarios: SCEN-WRITE-01, SCEN-WRITE-03

- [x] 2.1 T-02 Rubric grader with strict validation
  - Depends on: T-01
  - Write scope: `src/lib/prep/writing/**`, `tests/unit/prep-writing-grader.test.ts`
  - Entry: `src/lib/prep/writing/grader.ts`
  - Verify with: `npx vitest run tests/unit/prep-writing-grader.test.ts`
  - Scenarios: SCEN-WRITE-07, SCEN-WRITE-08

- [x] 3.1 T-03 Writing routes, grading lifecycle, parent insights
  - Depends on: T-02
  - Write scope: `src/app/api/prep/writing/**`, `src/app/api/prep/parent-insights/route.ts`, `tests/unit/prep-writing-route.test.ts`, `tests/unit/prep-parent-insights-route.test.ts`
  - Entry: `src/app/api/prep/writing/submit/route.ts`
  - Verify with: `npx vitest run tests/unit/prep-writing-route.test.ts tests/unit/prep-parent-insights-route.test.ts`
  - Scenarios: SCEN-WRITE-04, SCEN-WRITE-05, SCEN-WRITE-06, SCEN-WRITE-09, SCEN-WRITE-10, SCEN-WRITE-11, SCEN-WRITE-12, SCEN-WRITE-13, SCEN-WRITE-14, SCEN-WRITE-15, SCEN-WRITE-16, SCEN-WRITE-20, SCEN-SESS-13, SCEN-SESS-14

- [ ] 4.1 T-04 Child writing UI and entry
  - Depends on: T-03
  - Write scope: `src/app/[locale]/(prep)/prep/writing/**`, `src/app/[locale]/(prep)/prep/page.tsx`, `src/components/prep/**`, `src/messages/zh.json`, `src/messages/en.json`, `tests/unit/prep-writing-ui.test.ts`
  - Entry: `src/app/[locale]/(prep)/prep/writing/page.tsx`
  - Verify with: `npx vitest run tests/unit/prep-writing-ui.test.ts`
  - Scenarios: SCEN-WRITE-17, SCEN-WRITE-18, SCEN-WRITE-19

- [ ] 5.1 T-05 Gated integration and close-out
  - Depends on: T-04
  - Write scope: `tests/integration/prep-rls.test.ts`, `openspec/changes/add-ssat-writing/tasks.md`, `openspec/changes/add-ssat-writing/run-log.md`
  - Entry: `tests/integration/prep-rls.test.ts`
  - Verify with: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts`
  - Scenarios: SCEN-WRITE-01, SCEN-WRITE-02, SCEN-WRITE-03
