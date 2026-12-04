# Tasks — add-prep-studio-phase1

DAG: PREP-1 → (PREP-2 | PREP-3 | PREP-4) → PREP-5 → PREP-6. `maxWidth = 3` after PREP-1.
The brief's `t2-vocab-verbal-mistake-apis` packet is split into PREP-2 (`t2a`) and PREP-3 (`t2b`) because the combined packet carries 48 scenarios and two independent persistence seams (vocabulary/verbal scoring vs. Mistake Vault/session check-in). `t1`, `t3`, `t4`, `t5` keep their brief names and boundaries. PREP-1 ships the shared `src/lib/prep/contracts.ts` skeleton so PREP-2 and PREP-3 can run without a hand-copied protocol.

## 1. t1-prep-schema-and-rls (DB, Security & Shared Contract)

- [x] PREP-1: t1-prep-schema-and-rls — additive migrations, RLS, protected columns, idempotent completion RPC, shared protocol skeleton
  - Done: source=3d86c82 review=worker
  - Depends on: none
  - Write scope: supabase/migrations/071_prep_studio_core_tables.sql, supabase/migrations/072_reading_exam_profiles.sql, supabase/migrations/073_prep_session_completion.sql, src/lib/supabase/types.ts, src/lib/prep/contracts.ts, tests/unit/prep-schema.test.ts, tests/unit/prep-rls-policies.test.ts, tests/unit/prep-contracts.test.ts, tests/integration/prep-rls.test.ts
  - Entry: supabase/migrations/071_prep_studio_core_tables.sql
  - Verify with: npx vitest run tests/unit/prep-schema.test.ts tests/unit/prep-rls-policies.test.ts tests/unit/prep-contracts.test.ts tests/integration/prep-rls.test.ts
  - Scenarios: SCEN-ACT-01, SCEN-ACT-10, SCEN-VOC-09, SCEN-VOC-10, SCEN-VOC-12, SCEN-READ-01, SCEN-READ-02, SCEN-VAULT-16, SCEN-VAULT-17, SCEN-VAULT-19, SCEN-SESS-15, SCEN-SESS-16, SCEN-SESS-18, SCEN-SESS-20, SCEN-SESS-21
  - Est: L
  - Risk-surface: persistence, auth
  - Required: yes

## 2. t2a-prep-vocab-verbal-apis (Prep Backend A)

- [x] PREP-2: t2a-prep-vocab-verbal-apis — English dictionary, SRS vocab, activation config, verbal scoring, daily mix
  - Done: source=704e890 review=worker
  - Depends on: PREP-1
  - Reads: src/lib/prep/contracts.ts
  - Write scope: src/lib/prep/activation.ts, src/lib/prep/dictionary.ts, src/lib/prep/srs.ts, src/lib/prep/scoring.ts, src/lib/prep/daily-mix.ts, src/app/api/reading/dictionary/route.ts, src/app/api/prep/settings/route.ts, src/app/api/prep/vocab/route.ts, src/app/api/prep/daily-mix/route.ts, src/app/api/prep/verbal/route.ts, tests/unit/prep-activation.test.ts, tests/unit/prep-vocabulary.test.ts, tests/unit/prep-verbal-scoring.test.ts, tests/unit/prep-daily-mix.test.ts, tests/unit/dictionary-route.test.ts
  - Entry: src/app/api/prep/daily-mix/route.ts
  - Verify with: npx vitest run tests/unit/prep-activation.test.ts tests/unit/prep-vocabulary.test.ts tests/unit/prep-verbal-scoring.test.ts tests/unit/prep-daily-mix.test.ts tests/unit/dictionary-route.test.ts
  - Scenarios: SCEN-ACT-02, SCEN-ACT-03, SCEN-ACT-04, SCEN-ACT-07, SCEN-ACT-08, SCEN-ACT-09, SCEN-VOC-01, SCEN-VOC-02, SCEN-VOC-03, SCEN-VOC-05, SCEN-VOC-06, SCEN-VOC-07, SCEN-VOC-08, SCEN-VOC-11, SCEN-VERB-04, SCEN-VERB-05, SCEN-VERB-06, SCEN-VERB-07, SCEN-VERB-08, SCEN-VERB-09, SCEN-VERB-10, SCEN-VERB-11, SCEN-SESS-01, SCEN-SESS-02, SCEN-SESS-03
  - Est: L
  - Risk-surface: auth
  - Required: yes

## 3. t2b-prep-mistakes-session-apis (Prep Backend B)

- [x] PREP-3: t2b-prep-mistakes-session-apis — Mistake Vault, CSV/photo import, session grading, Auto Check-in seam
  - Done: source=fddf1e2 review=worker
  - Depends on: PREP-1
  - Reads: src/lib/prep/contracts.ts
  - Write scope: src/lib/prep/mistakes.ts, src/lib/prep/import.ts, src/lib/prep/session.ts, src/lib/auto-checkins.ts, src/app/api/prep/mistakes/route.ts, src/app/api/prep/import/batch/route.ts, src/app/api/prep/import/photo-ocr/route.ts, src/app/api/prep/sessions/complete/route.ts, tests/unit/prep-mistake-vault.test.ts, tests/unit/prep-import.test.ts, tests/unit/prep-session-checkin.test.ts
  - Entry: src/app/api/prep/sessions/complete/route.ts
  - Verify with: npx vitest run tests/unit/prep-mistake-vault.test.ts tests/unit/prep-import.test.ts tests/unit/prep-session-checkin.test.ts
  - Scenarios: SCEN-VAULT-01, SCEN-VAULT-02, SCEN-VAULT-03, SCEN-VAULT-04, SCEN-VAULT-05, SCEN-VAULT-06, SCEN-VAULT-07, SCEN-VAULT-08, SCEN-VAULT-09, SCEN-VAULT-10, SCEN-VAULT-11, SCEN-VAULT-12, SCEN-VAULT-13, SCEN-VAULT-14, SCEN-VAULT-15, SCEN-VAULT-18, SCEN-SESS-04, SCEN-SESS-05, SCEN-SESS-06, SCEN-SESS-07, SCEN-SESS-08, SCEN-SESS-09, SCEN-SESS-10, SCEN-SESS-11, SCEN-SESS-17, SCEN-SESS-19
  - Est: L
  - Risk-surface: persistence, concurrency, external-write
  - Required: yes

## 4. t3-reading-dual-track-upgrade (Shared Reading Bridge)

- [x] PREP-4: t3-reading-dual-track-upgrade — Passage Profile adapter, exam question types, evidence review, WPM, English lookup, legacy vocabulary, quiz ownership
  - Done: source=ac49172 review=worker
  - Depends on: PREP-1
  - Reads: src/app/[locale]/(reader)/reading/[id]/page.tsx, tests/unit/standards.test.ts, tests/unit/reading-content-generator.test.ts
  - Write scope: config/reading-standards.json, src/lib/reading/types.ts, src/lib/reading/standards.ts, src/lib/reading/content-generator.ts, src/lib/reading/route-analyzer.ts, src/components/reading/ArticleReader.tsx, src/components/reading/QuizView.tsx, src/components/reading/VocabularyCollection.tsx, src/app/[locale]/(reader)/reading/[id]/page.tsx, src/app/api/reading/quiz/submit/route.ts, src/app/api/reading/articles/[id]/route.ts, tests/unit/reading-exam-profiles.test.ts, tests/unit/reading-exam-reader.test.tsx, tests/unit/reading-page-exam-profile.test.tsx, tests/unit/vocabulary-legacy-migration.test.ts, tests/unit/quiz-submit-route.test.ts
  - Entry: src/app/[locale]/(reader)/reading/[id]/page.tsx
  - Verify with: npx vitest run tests/unit/reading-exam-profiles.test.ts tests/unit/reading-exam-reader.test.tsx tests/unit/reading-page-exam-profile.test.tsx tests/unit/vocabulary-legacy-migration.test.ts tests/unit/quiz-submit-route.test.ts tests/unit/standards.test.ts tests/unit/reading-content-generator.test.ts
  - Scenarios: SCEN-READ-03, SCEN-READ-04, SCEN-READ-05, SCEN-READ-06, SCEN-READ-07, SCEN-READ-08, SCEN-READ-09, SCEN-READ-10, SCEN-READ-11, SCEN-READ-12, SCEN-READ-13, SCEN-READ-14, SCEN-READ-15, SCEN-READ-16, SCEN-VOC-04, SCEN-VOC-13, SCEN-VOC-14
  - Est: L
  - Risk-surface: auth
  - Required: yes

## 5. t4-prep-studio-child-ui (Dedicated `(prep)` Shell)

- [x] PREP-5: t4-prep-studio-child-ui — `(prep)` routes, ChildShell entry, drill/vault UI, honest check-in states
  - Done: source=32c30ef review=worker
  - Depends on: PREP-2, PREP-3, PREP-4
  - Write scope: src/app/[locale]/(prep)/, src/components/prep/, src/components/ui/ChildShell.tsx, src/app/[locale]/(child)/layout.tsx, src/app/[locale]/(child)/page.tsx, src/middleware.ts, src/messages/zh.json, src/messages/en.json, supabase/migrations/073_prep_session_completion.sql, src/lib/prep/contracts.ts, src/lib/prep/session.ts, openspec/changes/add-prep-studio-phase1/design.md, tests/unit/prep-child-ui.test.tsx, tests/unit/prep-child-entry.test.tsx, tests/unit/prep-session-checkin.test.ts, tests/unit/prep-contracts.test.ts
  - Entry: src/app/[locale]/(prep)/prep/page.tsx
  - Verify with: npx vitest run tests/unit/prep-child-ui.test.tsx tests/unit/prep-child-entry.test.tsx
  - Scenarios: SCEN-ACT-05, SCEN-ACT-06, SCEN-VERB-01, SCEN-VERB-02, SCEN-VERB-03, SCEN-VERB-12, SCEN-SESS-12
  - Est: L
  - Risk-surface: auth
  - Required: yes

## 6. t5-parent-insights-and-e2e (Parent Diagnostics & Verification)

- [x] PREP-6: t5-parent-insights-and-e2e — parent Prep settings, insights API/UI, import drawer, iPad/reduced-motion E2E
  - Done: source=363095e review=worker
  - Depends on: PREP-2, PREP-3, PREP-4, PREP-5
  - Write scope: src/app/[locale]/(parent)/, src/components/parent/, src/app/api/prep/parent-insights/route.ts, playwright.config.js, e2e/prep-phase1.spec.ts, tests/unit/prep-parent-insights.test.tsx, tests/unit/prep-parent-insights-route.test.ts, tests/unit/prep-parent-settings.test.tsx
  - Reads: src/messages/zh.json, src/messages/en.json, src/components/ui/Modal.tsx, src/components/parent/SettingsShell.tsx
  - Entry: SCEN-SESS-13 = src/app/api/prep/parent-insights/route.ts; SCEN-SESS-14 = src/app/api/prep/parent-insights/route.ts
  - Verify with: npx vitest run tests/unit/prep-parent-insights-route.test.ts tests/unit/prep-parent-insights.test.tsx tests/unit/prep-parent-settings.test.tsx
  - Scenarios: SCEN-SESS-13, SCEN-SESS-14
  - Est: M
  - Required: yes
