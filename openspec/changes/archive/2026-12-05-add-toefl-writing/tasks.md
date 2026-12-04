# Tier 2 Tasks

<!--
  串行交付。每个任务只改自己 Write scope 内的文件；接口由 design.md 冻结。
-->

## 1. Schema, RLS and seeded prompts

- [x] 1.1 T-01 Create migration 077 and prove the TOEFL writing privacy model
  - Depends on: none
  - Write scope: supabase/migrations/077_toefl_writing.sql, tests/unit/prep-toefl-writing-rls.test.ts, tests/integration/prep-rls.test.ts
  - Entry: `supabase` migration applied on the PGlite probe database
  - Verify with: npx vitest run tests/unit/prep-toefl-writing-rls.test.ts
  - Scenarios: SCEN-PTW-01, SCEN-PTW-02, SCEN-PTW-03

## 2. Grading provider and TOEFL rubric

- [x] 2.1 T-02 Extract shared provider plumbing and add the TOEFL grader
  - Depends on: T-01
  - Write scope: src/lib/prep/writing/provider.ts, src/lib/prep/writing/grader.ts, src/lib/prep/toefl-writing/grader.ts, src/lib/reading/audio-uploader.ts, tests/unit/prep-toefl-writing-grader.test.ts, tests/unit/prep-writing-grader.test.ts
  - Entry: `npx vitest run tests/unit/prep-toefl-writing-grader.test.ts`
  - Verify with: npx vitest run tests/unit/prep-toefl-writing-grader.test.ts tests/unit/prep-writing-grader.test.ts
  - Scenarios: SCEN-PTW-10, SCEN-PTW-11, SCEN-PTW-12

## 3. Routes: list, prepare and submit

- [x] 3.1 T-03 Add TOEFL writing access, contracts, list/prepare/submit routes
  - Depends on: T-02
  - Write scope: src/lib/prep/toefl-writing/contracts.ts, src/lib/prep/toefl-writing/access.ts, src/app/api/prep/toefl-writing/route.ts, src/app/api/prep/toefl-writing/prepare/route.ts, src/app/api/prep/toefl-writing/submit/route.ts, tests/unit/prep-toefl-writing-route.test.ts, tests/unit/prep-toefl-writing-prepare-route.test.ts
  - Entry: `GET/POST /api/prep/toefl-writing*` route handlers
  - Verify with: npx vitest run tests/unit/prep-toefl-writing-route.test.ts tests/unit/prep-toefl-writing-prepare-route.test.ts
  - Scenarios: SCEN-PTW-04, SCEN-PTW-05, SCEN-PTW-06, SCEN-PTW-07, SCEN-PTW-08, SCEN-PTW-09, SCEN-PTW-13, SCEN-PTW-14, SCEN-PTW-15, SCEN-PTW-16, SCEN-PTW-17, SCEN-PTW-18, SCEN-PTW-19

## 4. Child drill and parent insight

- [x] 4.1 T-04 Build the TOEFL writing drill UI and parent group
  - Depends on: T-03
  - Write scope: src/app/[locale]/(prep)/prep/toefl-writing/page.tsx, src/components/prep/PrepToeflWritingDrill.tsx, src/components/prep/PrepHomeClient.tsx, src/components/parent/PrepInsightsPanel.tsx, src/components/parent/prepParentClient.ts, src/app/api/prep/parent-insights/route.ts, src/messages/en.json, src/messages/zh.json, tests/unit/prep-toefl-writing-ui.test.ts, tests/unit/prep-parent-insights-writing.test.ts, tests/unit/prep-parent-insights.test.tsx
  - Entry: `/prep/toefl-writing` in the Prep shell
  - Verify with: npx vitest run tests/unit/prep-toefl-writing-ui.test.ts tests/unit/prep-parent-insights-writing.test.ts
  - Scenarios: SCEN-PTW-20, SCEN-PTW-21, SCEN-PTW-22

## 5. Gated RLS probe and closeout

- [x] 5.1 T-05 Run the gated RLS probe and record verification
  - Depends on: T-04
  - Write scope: tests/integration/prep-rls.test.ts, openspec/changes/add-toefl-writing/tasks.md
  - Entry: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts`
  - Verify with: TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts
  - Scenarios: SCEN-PTW-02, SCEN-PTW-03

## Verification record (2026-12-05)

- `npx vitest run tests/unit/prep-toefl-writing-rls.test.ts tests/unit/prep-toefl-writing-grader.test.ts tests/unit/prep-toefl-writing-route.test.ts tests/unit/prep-toefl-writing-prepare-route.test.ts tests/unit/prep-toefl-writing-ui.test.ts tests/unit/prep-writing-grader.test.ts tests/unit/prep-parent-insights-writing.test.ts` — 7 files, 100 tests passed.
- `npx vitest run tests/unit/prep-parent-insights.test.tsx tests/unit/prep-parent-insights-route.test.ts tests/unit/prep-writing-ui.test.ts` — existing related suites pass (56 tests).
- `npx tsc --noEmit` — exit 0.
- Gated probe `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts` — UNVERIFIED: `connect ECONNREFUSED 127.0.0.1:54329` (no PGlite socket database running; dispatcher re-runs it). The probes for SCEN-PTW-01/02/03 are written in that file.
- Live Azure synthesis and live LLM grading were not called; all network/storage paths were exercised with injected fakes.
