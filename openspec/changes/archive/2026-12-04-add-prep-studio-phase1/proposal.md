## Why

The family homework tracker currently serves daily habit tracking and general IB graded reading, but it has no place for exam-calibrated practice, spaced repetition, or error diagnostics. A Grade-7 child preparing for the SSAT (Middle → Upper transition) and TOEFL iBT needs a focused prep workspace that stays separate from the daily homework list, while parents still want prep completion to count toward existing habit `homeworks` without manual check-ins.

Phase 1 establishes `Prep Studio` as an isolated bounded context inside the same app, enabled per child, linked to the core system only through the `Auto Check-in` seam and the shared `Graded Reading` engine. This is the foundation that later Tier 2 changes (Quantitative Studio, Listening Lab, Writing/Speaking) build on.

## What Changes

- Add per-child Prep activation and pacing configuration: `prep_enabled`, `prep_tracks`, weekday `Adaptive Daily Mix` minutes, optional weekend `Section Block` minutes. Children with prep disabled keep the existing UI unchanged.
- Extend the English dictionary lookup to return phonetics, English definitions, roots/affixes, synonyms/antonyms, and Beck vocabulary tier; migrate the localStorage-only `VocabularyCollection` to Supabase-backed `prep_vocab_cards` with FSRS/SM-2 scheduling and source-sentence context, preserving legacy entries and importing them only by explicit opt-in.
- Add SSAT Verbal drills: `Synonym Speed Drill`, `Analogy Bridge Drill`, plus explicit `Skip Strategy` (0 points) and `Guessing Flag` (-0.25 penalty awareness) with raw accuracy and SSAT net-score feedback after submission.
- Upgrade `Graded Reading` with a `Passage Profile` (`general_ib` | `ssat_passage` | `toefl_passage`), exam question types, optional `evidence_span` anchors, single-page split/scroll exam layout, gentle WPM pacing, and English tap-to-lookup that can save into the vocabulary vault.
- Add a `Mistake Vault`: auto-ingest missed, skipped, and guessed Verbal and Reading items with a root-cause taxonomy, re-queue due reviews into the `Adaptive Daily Mix`, and support parent private import through CSV/text batch paste and photo/screenshot OCR.
- Add server-side `Prep Session` completion with SSAT raw/net scoring, SRS and Mistake Vault updates, and an idempotent `Auto Check-in` that returns explicit `created | deduped | skipped | failed`.
- Add a dedicated iPad-first `(prep)` child route group and parent-facing Prep settings plus `Dual-Track Assessment` diagnostics (question-type accuracy, Tier-2 vocabulary mastery, WPM trend, Skip/Guess net-score efficiency).
- Add five new `prep_*` Supabase tables with child/parent RLS policies and extend `children`, `reading_articles`, and `reading_questions`.

## Capabilities

### New Capabilities

- `prep-studio-activation`: Per-child Prep enablement, prep tracks, weekday/weekend pacing quotas, parent configuration, and child-facing Prep entry visibility.
- `prep-vocabulary-srs`: English dictionary lookups and a Supabase-backed vocabulary card store with spaced-repetition scheduling and source-sentence context.
- `prep-verbal-drills`: SSAT synonym and analogy drills with bridge identification, Skip Strategy, Guessing Flag, and raw/net score feedback.
- `reading-exam-profiles`: Passage Profile presets, exam-format reading question types, evidence anchors, single-page exam layouts, WPM pacing, and English lookup inside the shared reader.
- `prep-mistake-vault`: Automatic capture of missed/skipped/guessed items, root-cause classification, due re-drilling, and private CSV/text plus photo-OCR import.
- `prep-session-and-insights`: Prep Session lifecycle, server-side grading and idempotent Auto Check-in, child process-oriented mastery feedback, and parent diagnostic views.

### Modified Capabilities

None. The repository has no archived `openspec/specs/` capabilities yet; existing `Graded Reading` behavior is preserved as a compatibility requirement inside `reading-exam-profiles`.

## Impact

- **Database**: new migrations `supabase/migrations/071_*.sql`–`073_*.sql`; new tables `prep_vocab_cards`, `prep_verbal_items`, `prep_sessions`, `prep_item_attempts`, `prep_mistakes`; extensions to `children`, `reading_articles`, `reading_questions`; new RLS policies and indexes; `src/lib/supabase/types.ts` regeneration.
- **Backend**: `src/lib/prep/**`, `src/lib/auto-checkins.ts`, `src/app/api/prep/**`, `src/app/api/reading/dictionary/route.ts`, `src/app/api/reading/quiz/submit/route.ts`.
- **Reading engine**: `config/reading-standards.json`, `src/lib/reading/**`, `src/components/reading/*`.
- **UI**: `src/app/[locale]/(prep)/**`, `src/components/prep/**`, `src/components/parent/**`, `src/components/ui/ChildShell.tsx`, `src/messages/{zh,en}.json`.
- **Operations**: no production migration or deploy in this change; `supabase db push` and push/merge remain separately gated. RLS tests must run against an isolated test database or an approved policy-simulation harness.
- **Compatibility**: children and reading articles without Prep fields continue to behave exactly as today; `general_ib` reading regression suite must stay green.

## Baseline

- Base commit: `a038391721a43b5679dc730bbb17fb1b5b4f57df` (`main`).
- Full suite was not executed at author time: `node_modules` is absent and `supabase` CLI is not installed. `openspec validate add-prep-studio-phase1 --strict` passes; `freeze-check --structural` reports `tasks=6`, `maxWidth=3`, route `pipeline`.
- The three pre-existing OpenSpec changes fail strict validation for unrelated, pre-existing reasons; this change is the only one that passes.

## OPEN-DECISION

- **D-1 (entropy override)**: the package contains 6 capabilities and 46 source scopes, above the single-package entropy advisory. The user explicitly requested one Tier 3 change on 2026-12-03, so it is not split further. The brief's `t2` is split into `PREP-2` (`t2a`) and `PREP-3` (`t2b`) only to reach `maxWidth = 3`, because the combined packet carries 48 scenarios and two independent persistence seams.
