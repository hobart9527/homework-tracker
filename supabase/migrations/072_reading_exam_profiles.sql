-- 072_reading_exam_profiles.sql
-- Passage Profile and exam question formats for the shared Graded Reading
-- engine.
--
-- Contract: openspec/changes/add-prep-studio-phase1, capability
-- reading-exam-profiles (SCEN-READ-01, SCEN-READ-02).
--
-- Additive and general_ib neutral:
--   * reading_articles.passage_profile defaults to general_ib, so every
--     existing article reads as general_ib after this migration.
--   * reading_questions.question_type keeps the seven types allowed by 067
--     and gains five exam types. Existing questions keep validating.
--   * No RLS policy on the reading tables changes.
--
-- Re-runnable: columns use IF NOT EXISTS; new constraints use duplicate_object
-- guards; the question_type constraint is DROP + ADD like 067.
--
-- Rollback (DO NOT EXECUTE; reference only; destructive for exam content):
--   ALTER TABLE public.reading_questions
--     DROP CONSTRAINT IF EXISTS reading_questions_evidence_span_check,
--     DROP COLUMN IF EXISTS evidence_span;
--   ALTER TABLE public.reading_questions
--     DROP CONSTRAINT IF EXISTS reading_questions_question_type_check;
--   ALTER TABLE public.reading_questions
--     ADD CONSTRAINT reading_questions_question_type_check
--     CHECK (question_type IN (
--       'main_idea', 'detail', 'inference', 'vocabulary', 'sequence',
--       'evaluate', 'synthesize'
--     ));
--   DROP INDEX IF EXISTS public.idx_reading_articles_exam_profile;
--   ALTER TABLE public.reading_articles
--     DROP CONSTRAINT IF EXISTS reading_articles_vocab_tier_focus_check,
--     DROP CONSTRAINT IF EXISTS reading_articles_passage_profile_check,
--     DROP COLUMN IF EXISTS vocab_tier_focus,
--     DROP COLUMN IF EXISTS passage_profile;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) reading_articles.passage_profile
-- ============================================================================

-- general_ib keeps the existing measured pagination and quiz CTA;
-- ssat_passage and toefl_passage select the single-page exam layout.
ALTER TABLE public.reading_articles
  ADD COLUMN IF NOT EXISTS passage_profile TEXT NOT NULL DEFAULT 'general_ib';

DO $$ BEGIN
  ALTER TABLE public.reading_articles
    ADD CONSTRAINT reading_articles_passage_profile_check
    CHECK (passage_profile IN ('general_ib', 'ssat_passage', 'toefl_passage'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_reading_articles_exam_profile
  ON public.reading_articles (passage_profile, status)
  WHERE passage_profile <> 'general_ib';

-- ============================================================================
-- 2) reading_articles.vocab_tier_focus
-- ============================================================================

-- Optional Beck tier tag for the target vocabulary of the passage.
ALTER TABLE public.reading_articles
  ADD COLUMN IF NOT EXISTS vocab_tier_focus TEXT;

DO $$ BEGIN
  ALTER TABLE public.reading_articles
    ADD CONSTRAINT reading_articles_vocab_tier_focus_check
    CHECK (vocab_tier_focus IS NULL OR vocab_tier_focus IN ('tier_2', 'tier_3'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 3) reading_questions: exam question types and evidence anchors
-- ============================================================================

-- All seven types from 067 plus the five exam types.
ALTER TABLE public.reading_questions
  DROP CONSTRAINT IF EXISTS reading_questions_question_type_check;

ALTER TABLE public.reading_questions
  ADD CONSTRAINT reading_questions_question_type_check
  CHECK (question_type IN (
    'main_idea', 'detail', 'inference', 'vocabulary', 'sequence',
    'evaluate', 'synthesize',
    'tone_attitude', 'literary_device', 'insert_text', 'negative_factual',
    'prose_summary'
  ));

-- Optional anchor { paragraph_index, quote } for post-quiz highlighting.
ALTER TABLE public.reading_questions
  ADD COLUMN IF NOT EXISTS evidence_span JSONB;

DO $$ BEGIN
  ALTER TABLE public.reading_questions
    ADD CONSTRAINT reading_questions_evidence_span_check
    CHECK (evidence_span IS NULL OR jsonb_typeof(evidence_span) = 'object');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMIT;
