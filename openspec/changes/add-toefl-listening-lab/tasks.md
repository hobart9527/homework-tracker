# Tasks — add-toefl-listening-lab

Tier 2 contract (`paseo-tier2`). Serial slices; one branch, one worker. Do not push, do not apply the migration to any database, do not touch production. Real Azure calls are out of scope; tests mock the network.

- [x] 1.1 T-01 Schema, seed, and listening grading branch
  - Depends on: none
  - Write scope: `supabase/migrations/075_toefl_listening_lab.sql`, `src/lib/supabase/types.ts`, `tests/unit/prep-listening-completion.test.ts`, `tests/unit/prep-rls-policies.test.ts`
  - Entry: `supabase/migrations/075_toefl_listening_lab.sql`
  - Verify with: `npx vitest run tests/unit/prep-listening-completion.test.ts tests/unit/prep-rls-policies.test.ts && npx tsc --noEmit`
  - Scenarios: SCEN-LIST-05, SCEN-LIST-06, SCEN-LIST-07, SCEN-LIST-11, SCEN-LIST-12, SCEN-LIST-13, SCEN-LIST-21, SCEN-SESS-04, SCEN-SESS-05, SCEN-SESS-06, SCEN-QS-22

- [x] 2.1 T-02 English TTS and listening audio upload
  - Depends on: T-01
  - Write scope: `src/lib/reading/tts-azure-client.ts`, `src/lib/reading/audio-uploader.ts`, `tests/unit/prep-listening-tts.test.ts`
  - Entry: `src/lib/reading/tts-azure-client.ts`
  - Verify with: `npx vitest run tests/unit/prep-listening-tts.test.ts`
  - Scenarios: SCEN-LIST-04

- [x] 3.1 T-03 Listening API, preparation, Daily Mix, parent insights
  - Depends on: T-02
  - Write scope: `src/lib/prep/contracts.ts`, `src/lib/prep/daily-mix.ts`, `src/app/api/prep/listening/**`, `src/app/api/prep/sessions/complete/route.ts`, `src/app/api/prep/parent-insights/route.ts`, `tests/unit/prep-listening-route.test.ts`, `tests/unit/prep-daily-mix.test.ts`, `tests/unit/prep-parent-insights-route.test.ts`
  - Entry: `src/app/api/prep/listening/route.ts`
  - Verify with: `npx vitest run tests/unit/prep-listening-route.test.ts tests/unit/prep-daily-mix.test.ts tests/unit/prep-parent-insights-route.test.ts`
  - Scenarios: SCEN-LIST-01, SCEN-LIST-02, SCEN-LIST-03, SCEN-LIST-08, SCEN-LIST-09, SCEN-LIST-10, SCEN-LIST-14, SCEN-LIST-15, SCEN-LIST-16, SCEN-LIST-20, SCEN-LIST-22, SCEN-LIST-23, SCEN-LIST-24, SCEN-SESS-01, SCEN-SESS-02, SCEN-SESS-03

- [x] 4.1 T-04 Child listening drill UI and entry
  - Depends on: T-03
  - Write scope: `src/app/[locale]/(prep)/prep/listening/**`, `src/app/[locale]/(prep)/prep/page.tsx`, `src/components/prep/**`, `src/messages/zh.json`, `src/messages/en.json`, `tests/unit/prep-listening-ui.test.ts`
  - Entry: `src/app/[locale]/(prep)/prep/listening/page.tsx`
  - Verify with: `npx vitest run tests/unit/prep-listening-ui.test.ts`
  - Scenarios: SCEN-LIST-17, SCEN-LIST-18, SCEN-LIST-19

- [x] 5.1 T-05 Gated integration and close-out
  - Depends on: T-04
  - Write scope: `tests/integration/prep-rls.test.ts`, `openspec/changes/add-toefl-listening-lab/tasks.md`, `openspec/changes/add-toefl-listening-lab/run-log.md`
  - Entry: `tests/integration/prep-rls.test.ts`
  - Verify with: `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts`
  - Scenarios: SCEN-LIST-05, SCEN-LIST-06, SCEN-LIST-07, SCEN-LIST-11, SCEN-LIST-13
