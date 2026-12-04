-- 076_ssat_writing.sql
-- SSAT 25-minute Writing: seeded prompts and private, server-graded submissions.
--
-- Contract: openspec/changes/add-ssat-writing (design.md, decisions
-- "Prompts and submissions", "LLM rubric grading with honest failure",
-- "Grading lifecycle and retry", "API and UI").
--
-- Security model
--   * prep_writing_prompts: authenticated callers read published rows only;
--     every write is service-role-only.
--   * prep_writing_submissions: a child reads and inserts only their own rows;
--     an owning parent reads household rows; no client role can update or
--     delete. Essay text never crosses a household boundary.
--   * Grading columns (`status`, `rubric`, `feedback`, `graded_at`) are written
--     by the trusted route through the service role. The authenticated INSERT
--     grant names only the client-writable columns.
--   * A row is either `graded` with a rubric, feedback and graded_at, or it is
--     not graded and carries none of them. This makes an honest failure state
--     representable and a fabricated score unrepresentable without a rubric.
--
-- Re-runnable: IF NOT EXISTS, duplicate_object guards, DROP + ADD constraints,
-- idempotent GRANT / REVOKE, and ON CONFLICT DO NOTHING seeds with fixed ids.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_writing_submissions;
--   DROP TABLE IF EXISTS public.prep_writing_prompts;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) prep_writing_prompts: seeded SSAT-style prompts
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_writing_prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  genre TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.prep_writing_prompts
  DROP CONSTRAINT IF EXISTS prep_writing_prompts_status_check;
ALTER TABLE public.prep_writing_prompts
  ADD CONSTRAINT prep_writing_prompts_status_check
  CHECK (status IN ('draft', 'published', 'archived'));

CREATE INDEX IF NOT EXISTS idx_prep_writing_prompts_published
  ON public.prep_writing_prompts (status)
  WHERE status = 'published';

-- ============================================================================
-- 2) prep_writing_submissions: one timed essay, server-computed word count
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_writing_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  prompt_id UUID NOT NULL REFERENCES public.prep_writing_prompts(id) ON DELETE RESTRICT,
  essay TEXT NOT NULL,
  word_count INTEGER NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'grading',
  rubric JSONB,
  feedback JSONB,
  graded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.prep_writing_submissions
  DROP CONSTRAINT IF EXISTS prep_writing_submissions_status_check;
ALTER TABLE public.prep_writing_submissions
  ADD CONSTRAINT prep_writing_submissions_status_check
  CHECK (status IN ('grading', 'graded', 'grading_unavailable', 'grading_failed'));

-- The cap is 25 minutes plus 60 seconds of grace, enforced in the database so
-- a route bug cannot store a claimed longer duration.
DO $$ BEGIN
  ALTER TABLE public.prep_writing_submissions
    ADD CONSTRAINT prep_writing_submissions_duration_seconds_check
    CHECK (duration_seconds >= 0 AND duration_seconds <= 1560);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_writing_submissions
    ADD CONSTRAINT prep_writing_submissions_word_count_check
    CHECK (word_count > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_writing_submissions
    ADD CONSTRAINT prep_writing_submissions_essay_length_check
    CHECK (char_length(essay) > 0 AND char_length(essay) <= 12000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A graded row carries its full rubric; an ungraded state carries none.
DO $$ BEGIN
  ALTER TABLE public.prep_writing_submissions
    ADD CONSTRAINT prep_writing_submissions_grading_shape_check
    CHECK (
      (status = 'graded' AND rubric IS NOT NULL AND feedback IS NOT NULL AND graded_at IS NOT NULL)
      OR
      (status <> 'graded' AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_writing_submissions_child
  ON public.prep_writing_submissions (child_id, created_at DESC);

-- ============================================================================
-- 3) Grants: published prompts are readable; submissions are row-bound
-- ============================================================================

REVOKE ALL ON TABLE public.prep_writing_prompts FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, slug, genre, title, prompt, status, created_at) ON TABLE public.prep_writing_prompts TO authenticated;

REVOKE ALL ON TABLE public.prep_writing_submissions FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, child_id, prompt_id, essay, word_count, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_writing_submissions TO authenticated;
-- Only the client-writable columns. `status`, `rubric`, `feedback` and
-- `graded_at` are deliberately absent: the submit route owns grading.
GRANT INSERT (child_id, prompt_id, essay, word_count, duration_seconds) ON TABLE public.prep_writing_submissions TO authenticated;

-- ============================================================================
-- 4) Row-level security
-- ============================================================================

ALTER TABLE public.prep_writing_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_writing_submissions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published writing prompts"
    ON public.prep_writing_prompts FOR SELECT
    USING (status = 'published');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on writing prompts"
    ON public.prep_writing_prompts FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Child reads own writing submissions"
    ON public.prep_writing_submissions FOR SELECT
    USING (child_id IN (SELECT id FROM public.children WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent reads household writing submissions"
    ON public.prep_writing_submissions FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Child inserts own writing submissions"
    ON public.prep_writing_submissions FOR INSERT
    WITH CHECK (child_id IN (SELECT id FROM public.children WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on writing submissions"
    ON public.prep_writing_submissions FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 5) Seed three published SSAT-style prompts (fixed ids, idempotent)
-- ============================================================================

INSERT INTO public.prep_writing_prompts (id, slug, genre, title, prompt, status)
VALUES
  (
    '0e000000-0000-4000-8000-000000000001',
    'the-unexpected-help',
    'narrative',
    'An Unexpected Helper',
    'Write a story about a time when help arrived from an unexpected place. Your story should have a clear beginning, middle, and end, and should show how the main character changed.',
    'published'
  ),
  (
    '0e000000-0000-4000-8000-000000000002',
    'school-start-time',
    'persuasive',
    'A Later School Start',
    'Your school is considering starting classes one hour later. Write an essay that argues for or against the change. Support your position with specific reasons and examples.',
    'published'
  ),
  (
    '0e000000-0000-4000-8000-000000000003',
    'learning-from-failure',
    'expository',
    'Learning from Failure',
    'Explain why failure can be a useful teacher. Use a real or imagined example to show what someone can learn from a mistake and how that lesson changes their later actions.',
    'published'
  )
ON CONFLICT DO NOTHING;

COMMIT;
