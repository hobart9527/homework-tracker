# Tier 2 Tasks

<!--
  串行交付。每个任务只改自己 Write scope 内的文件；接口由 design.md 冻结。
-->

## 1. Schema, RLS and seeded prompts

- [x] 1.1 T-01 Create migration 078 and prove the speaking privacy model
  - Depends on: none
  - Write scope: supabase/migrations/078_toefl_speaking.sql, tests/unit/prep-toefl-speaking-rls.test.ts, tests/integration/prep-rls.test.ts
  - Entry: `supabase` migration applied on the PGlite probe database
  - Verify with: npx vitest run tests/unit/prep-toefl-speaking-rls.test.ts
  - Scenarios: SCEN-SPK-01, SCEN-SPK-02, SCEN-SPK-03

## 2. STT client, shared rubric provider and audio upload

- [x] 2.1 T-02 Add the Azure STT client, speaking grader and lecture upload path
  - Depends on: T-01
  - Write scope: src/lib/speech/stt-azure-client.ts, src/lib/prep/toefl-speaking/grader.ts, src/lib/reading/audio-uploader.ts, tests/unit/prep-toefl-speaking-grader.test.ts, tests/unit/prep-toefl-speaking-stt.test.ts
  - Entry: `npx vitest run tests/unit/prep-toefl-speaking-grader.test.ts tests/unit/prep-toefl-speaking-stt.test.ts`
  - Verify with: npx vitest run tests/unit/prep-toefl-speaking-grader.test.ts tests/unit/prep-toefl-speaking-stt.test.ts
  - Scenarios: SCEN-SPK-10, SCEN-SPK-13, SCEN-SPK-14

## 3. Routes: list, prepare and multipart submit

- [x] 3.1 T-03 Add speaking access, contracts, list/prepare/submit routes
  - Depends on: T-02
  - Write scope: src/lib/prep/toefl-speaking/contracts.ts, src/lib/prep/toefl-speaking/access.ts, src/app/api/prep/toefl-speaking/route.ts, src/app/api/prep/toefl-speaking/prepare/route.ts, src/app/api/prep/toefl-speaking/submit/route.ts, tests/unit/prep-toefl-speaking-route.test.ts, tests/unit/prep-toefl-speaking-prepare-route.test.ts
  - Entry: `GET/POST /api/prep/toefl-speaking*` route handlers
  - Verify with: npx vitest run tests/unit/prep-toefl-speaking-route.test.ts tests/unit/prep-toefl-speaking-prepare-route.test.ts
  - Scenarios: SCEN-SPK-04, SCEN-SPK-05, SCEN-SPK-06, SCEN-SPK-07, SCEN-SPK-08, SCEN-SPK-09, SCEN-SPK-11, SCEN-SPK-12, SCEN-SPK-15, SCEN-SPK-16, SCEN-SPK-17, SCEN-SPK-18, SCEN-SPK-19

## 4. Child drill and parent insight

- [x] 4.1 T-04 Build the speaking drill UI and parent group
  - Depends on: T-03
  - Write scope: src/app/[locale]/(prep)/prep/toefl-speaking/page.tsx, src/components/prep/PrepToeflSpeakingDrill.tsx, src/components/prep/PrepHomeClient.tsx, src/components/parent/PrepInsightsPanel.tsx, src/components/parent/prepParentClient.ts, src/app/api/prep/parent-insights/route.ts, src/messages/en.json, src/messages/zh.json, tests/unit/prep-toefl-speaking-ui.test.ts, tests/unit/prep-parent-insights-speaking.test.ts, tests/unit/prep-parent-insights.test.tsx, tests/unit/prep-parent-insights-writing.test.ts
  - Entry: `/prep/toefl-speaking` in the Prep shell
  - Verify with: npx vitest run tests/unit/prep-toefl-speaking-ui.test.ts tests/unit/prep-parent-insights-speaking.test.ts
  - Scenarios: SCEN-SPK-20, SCEN-SPK-21, SCEN-SPK-22, SCEN-SPK-23

## 5. Gated RLS probe and closeout

- [x] 5.1 T-05 Run the gated RLS probe and record verification
  - Depends on: T-04
  - Write scope: tests/integration/prep-rls.test.ts, openspec/changes/add-toefl-speaking-lab/tasks.md
  - Entry: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts`
  - Verify with: TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts
  - Scenarios: SCEN-SPK-02, SCEN-SPK-03
