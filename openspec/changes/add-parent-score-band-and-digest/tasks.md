# Tier 2 Tasks

<!--
  串行交付。每个任务只改自己 Write scope 内的文件；接口由 design.md 冻结。
-->

## 1. Ledger schema and shared band math

- [x] 1.1 T-01 Create migration 079 and the pure score-band module
  - Depends on: none
  - Write scope: supabase/migrations/079_prep_weekly_digest.sql, src/lib/prep/score-band.ts, tests/unit/prep-score-band.test.ts, tests/unit/prep-weekly-digest-rls.test.ts
  - Entry: `npx vitest run tests/unit/prep-score-band.test.ts tests/unit/prep-weekly-digest-rls.test.ts`
  - Verify with: npx vitest run tests/unit/prep-score-band.test.ts tests/unit/prep-weekly-digest-rls.test.ts
  - Scenarios: SCEN-BAND-04, SCEN-BAND-05, SCEN-BAND-06, SCEN-BAND-07, SCEN-BAND-08, SCEN-BAND-09, SCEN-BAND-10, SCEN-BAND-11, SCEN-DIG-10, SCEN-DIG-11

## 2. Score-band route and dashboard

- [x] 2.1 T-02 Add the parent-only score-band route and dashboard cards
  - Depends on: T-01
  - Write scope: src/app/api/prep/score-band/route.ts, src/components/parent/PrepInsightsPanel.tsx, src/components/parent/prepParentClient.ts, src/app/[locale]/(parent)/settings/prep/insights/page.tsx, src/messages/en.json, src/messages/zh.json, tests/unit/prep-score-band-route.test.ts, tests/unit/prep-score-band-ui.test.ts
  - Entry: `GET /api/prep/score-band?childId=...` and the parent insights page
  - Verify with: npx vitest run tests/unit/prep-score-band-route.test.ts tests/unit/prep-score-band-ui.test.ts
  - Scenarios: SCEN-BAND-01, SCEN-BAND-02, SCEN-BAND-03, SCEN-BAND-12, SCEN-BAND-13

## 3. Weekly digest builder and cron route

- [x] 3.1 T-03 Add the digest text builder and cron-authenticated route
  - Depends on: T-01
  - Write scope: src/lib/prep/weekly-digest.ts, src/app/api/prep/weekly-digest/route.ts, tests/unit/prep-weekly-digest.test.ts, tests/unit/prep-weekly-digest-route.test.ts
  - Entry: `GET /api/prep/weekly-digest` with `x-cron-secret`
  - Verify with: npx vitest run tests/unit/prep-weekly-digest.test.ts tests/unit/prep-weekly-digest-route.test.ts
  - Scenarios: SCEN-DIG-01, SCEN-DIG-02, SCEN-DIG-03, SCEN-DIG-04, SCEN-DIG-05, SCEN-DIG-06, SCEN-DIG-07, SCEN-DIG-08, SCEN-DIG-09

## 4. Gated RLS probe and closeout

- [x] 4.1 T-04 Run the gated RLS probe and record verification
  - Depends on: T-02, T-03
  - Write scope: tests/integration/prep-rls.test.ts, openspec/changes/add-parent-score-band-and-digest/tasks.md
  - Entry: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts`
  - Verify with: TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts
  - Scenarios: SCEN-DIG-10
  - Verification (2026-12-05): probe written into `tests/integration/prep-rls.test.ts`; **UNVERIFIED** — no database was running and Docker was not started. The dispatcher runs the gated command later.
