-- 078_toefl_speaking.sql
-- TOEFL Speaking: seeded independent / integrated prompts and private,
-- server-transcribed, server-graded submissions.
--
-- Contract: openspec/changes/add-toefl-speaking-lab (design.md, decisions
-- "Two task types, one table pair", "Prompts and submissions", "Audio is
-- uploaded, transcribed, then discarded", "Integrated lecture audio").
--
-- Security model
--   * prep_toefl_speaking_prompts: authenticated callers read published rows
--     only. `lecture_script` and `audio_path` are excluded from the column
--     grant, so the integrated lecture text can never reach a browser; only
--     the service role selects it to synthesize audio. Every prompt write is
--     service-role-only.
--   * prep_toefl_speaking_submissions: a child reads only their own rows; an
--     owning parent reads household rows. No client role receives INSERT,
--     UPDATE or DELETE: every submission is written by the trusted route
--     through the service role after server-side transcription and grading.
--   * Grading columns are service-owned. A graded row carries a transcript,
--     rubric, feedback and graded_at; a transcription failure carries no
--     transcript and no grading columns; a grading failure carries the
--     transcript but no rubric, feedback or graded_at. A fabricated score is
--     therefore unrepresentable.
--
-- No audio is stored: the tables have no audio column, and uploads are
-- transcribed in memory then discarded.
--
-- Re-runnable: IF NOT EXISTS, duplicate_object guards, DROP + ADD constraints,
-- idempotent GRANT / REVOKE and ON CONFLICT DO NOTHING seeds with fixed ids.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_toefl_speaking_submissions;
--   DROP TABLE IF EXISTS public.prep_toefl_speaking_prompts;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) prep_toefl_speaking_prompts: seeded TOEFL-style speaking prompts
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_toefl_speaking_prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  task_type TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  reading_passage TEXT,
  lecture_script TEXT,
  preparation_seconds INTEGER NOT NULL,
  response_seconds INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  audio_status TEXT NOT NULL DEFAULT 'not_required',
  audio_url TEXT,
  audio_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.prep_toefl_speaking_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_speaking_prompts_task_type_check;
ALTER TABLE public.prep_toefl_speaking_prompts
  ADD CONSTRAINT prep_toefl_speaking_prompts_task_type_check
  CHECK (task_type IN ('independent', 'integrated'));

ALTER TABLE public.prep_toefl_speaking_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_speaking_prompts_status_check;
ALTER TABLE public.prep_toefl_speaking_prompts
  ADD CONSTRAINT prep_toefl_speaking_prompts_status_check
  CHECK (status IN ('draft', 'published', 'archived'));

ALTER TABLE public.prep_toefl_speaking_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_speaking_prompts_audio_status_check;
ALTER TABLE public.prep_toefl_speaking_prompts
  ADD CONSTRAINT prep_toefl_speaking_prompts_audio_status_check
  CHECK (
    audio_status IN (
      'not_required',
      'draft',
      'preparing',
      'ready',
      'audio_unavailable'
    )
  );

-- An independent task has no source material and never requires audio; an
-- integrated task carries both the reading and the lecture script.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_prompts
    ADD CONSTRAINT prep_toefl_speaking_prompts_task_shape_check
    CHECK (
      (
        task_type = 'independent'
        AND reading_passage IS NULL
        AND lecture_script IS NULL
        AND audio_status = 'not_required'
      )
      OR
      (
        task_type = 'integrated'
        AND reading_passage IS NOT NULL
        AND lecture_script IS NOT NULL
        AND audio_status <> 'not_required'
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The official task timings are server-owned: independent 15/45, integrated
-- 20/60. A submission copies the prompt's response time into its cap.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_prompts
    ADD CONSTRAINT prep_toefl_speaking_prompts_timing_check
    CHECK (
      (
        task_type = 'independent'
        AND preparation_seconds = 15
        AND response_seconds = 45
      )
      OR
      (
        task_type = 'integrated'
        AND preparation_seconds = 20
        AND response_seconds = 60
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A ready lecture must have its audio; an unavailable one must not pretend.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_prompts
    ADD CONSTRAINT prep_toefl_speaking_prompts_audio_shape_check
    CHECK (audio_status <> 'ready' OR audio_url IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_toefl_speaking_prompts_published
  ON public.prep_toefl_speaking_prompts (status)
  WHERE status = 'published';

-- ============================================================================
-- 2) prep_toefl_speaking_submissions: transcript + rubric, no audio
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_toefl_speaking_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  prompt_id UUID NOT NULL REFERENCES public.prep_toefl_speaking_prompts(id) ON DELETE RESTRICT,
  task_type TEXT NOT NULL,
  transcript TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  rubric JSONB,
  feedback JSONB,
  graded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.prep_toefl_speaking_submissions
  DROP CONSTRAINT IF EXISTS prep_toefl_speaking_submissions_status_check;
ALTER TABLE public.prep_toefl_speaking_submissions
  ADD CONSTRAINT prep_toefl_speaking_submissions_status_check
  CHECK (
    status IN (
      'graded',
      'transcription_unavailable',
      'transcription_failed',
      'grading_unavailable',
      'grading_failed'
    )
  );

ALTER TABLE public.prep_toefl_speaking_submissions
  DROP CONSTRAINT IF EXISTS prep_toefl_speaking_submissions_task_type_check;
ALTER TABLE public.prep_toefl_speaking_submissions
  ADD CONSTRAINT prep_toefl_speaking_submissions_task_type_check
  CHECK (task_type IN ('independent', 'integrated'));

-- The longest response is 60 seconds; 30 seconds of grace is the route cap.
-- The database keeps a wider global ceiling so a future prompt revision does
-- not require a table rewrite.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_submissions
    ADD CONSTRAINT prep_toefl_speaking_submissions_duration_seconds_check
    CHECK (duration_seconds >= 0 AND duration_seconds <= 180);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_submissions
    ADD CONSTRAINT prep_toefl_speaking_submissions_transcript_length_check
    CHECK (transcript IS NULL OR (char_length(transcript) > 0 AND char_length(transcript) <= 12000));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A graded row carries the transcript, rubric, feedback and graded_at. A
-- transcription failure carries none of them; a grading failure keeps the
-- transcript but carries no rubric, feedback or graded_at.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_speaking_submissions
    ADD CONSTRAINT prep_toefl_speaking_submissions_shape_check
    CHECK (
      (
        status = 'graded'
        AND transcript IS NOT NULL
        AND rubric IS NOT NULL
        AND feedback IS NOT NULL
        AND graded_at IS NOT NULL
      )
      OR
      (
        status IN ('transcription_unavailable', 'transcription_failed')
        AND transcript IS NULL
        AND rubric IS NULL
        AND feedback IS NULL
        AND graded_at IS NULL
      )
      OR
      (
        status IN ('grading_unavailable', 'grading_failed')
        AND transcript IS NOT NULL
        AND rubric IS NULL
        AND feedback IS NULL
        AND graded_at IS NULL
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_toefl_speaking_submissions_child
  ON public.prep_toefl_speaking_submissions (child_id, created_at DESC);

-- ============================================================================
-- 3) Grants: published prompts are readable; submissions are read-only
-- ============================================================================

REVOKE ALL ON TABLE public.prep_toefl_speaking_prompts FROM PUBLIC, anon, authenticated;
-- `lecture_script` and `audio_path` are deliberately absent.
GRANT SELECT (id, slug, task_type, title, prompt, reading_passage, preparation_seconds, response_seconds, status, audio_status, audio_url, created_at) ON TABLE public.prep_toefl_speaking_prompts TO authenticated;

REVOKE ALL ON TABLE public.prep_toefl_speaking_submissions FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, child_id, prompt_id, task_type, transcript, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_toefl_speaking_submissions TO authenticated;
-- No INSERT / UPDATE / DELETE: every write is service-role after server-side
-- transcription and grading.

-- ============================================================================
-- 4) Row-level security
-- ============================================================================

ALTER TABLE public.prep_toefl_speaking_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_toefl_speaking_submissions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published TOEFL speaking prompts"
    ON public.prep_toefl_speaking_prompts FOR SELECT
    USING (status = 'published');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on TOEFL speaking prompts"
    ON public.prep_toefl_speaking_prompts FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Child reads own TOEFL speaking submissions"
    ON public.prep_toefl_speaking_submissions FOR SELECT
    USING (child_id IN (SELECT id FROM public.children WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent reads household TOEFL speaking submissions"
    ON public.prep_toefl_speaking_submissions FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on TOEFL speaking submissions"
    ON public.prep_toefl_speaking_submissions FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 5) Seed four published prompts: two independent, two integrated
-- ============================================================================

INSERT INTO public.prep_toefl_speaking_prompts (
  id, slug, task_type, title, prompt, reading_passage, lecture_script,
  preparation_seconds, response_seconds, status, audio_status
)
VALUES
  (
    '0c000000-0000-4000-8000-000000000001',
    'independent-study-place',
    'independent',
    'A Place to Study',
    'Describe a place where you concentrate best. Explain why this place helps you focus, and include details from your own experience.',
    NULL,
    NULL,
    15,
    45,
    'published',
    'not_required'
  ),
  (
    '0c000000-0000-4000-8000-000000000002',
    'independent-group-work',
    'independent',
    'Learning in Groups',
    'Some students learn best by studying alone, while others prefer to study in groups. Which way do you prefer? Give reasons and examples to support your choice.',
    NULL,
    NULL,
    15,
    45,
    'published',
    'not_required'
  ),
  (
    '0c000000-0000-4000-8000-000000000003',
    'integrated-campus-gardens',
    'integrated',
    'Campus Gardens',
    'Summarize the points made in the lecture, being sure to explain how they respond to the arguments in the reading passage.',
    'The university newspaper argues that the empty lot beside the science building should become a parking garage. It says that parking is scarce during weekday lectures, that a garage would collect fees for the university, and that a garden would require constant maintenance that students cannot provide.',
    'The lecture argues that a campus garden would be a better use of the lot. First, the professor points out that most students live within walking distance and that a small garage would only add a few dozen spaces, so the parking benefit is limited. Second, she explains that a garden could host biology and environmental classes, giving the university educational value that a garage cannot provide. Finally, she notes that student volunteers already run a garden club and that a modest tool budget would cover upkeep, so the maintenance concern is overstated.',
    20,
    60,
    'published',
    'draft'
  ),
  (
    '0c000000-0000-4000-8000-000000000004',
    'integrated-late-classes',
    'integrated',
    'Later Class Times',
    'Summarize the points made in the lecture, being sure to explain how they respond to the arguments in the reading passage.',
    'A student petition asks the university to move all morning classes to the afternoon. It argues that students are not alert before ten o''clock, that later classes would reduce absences, and that afternoon classes would leave mornings free for part-time jobs.',
    'The lecture challenges the petition. The professor first explains that alertness depends more on sleep habits than on the clock, and that students who start early tend to keep earlier bedtimes. Second, she reports that the pilot section moved to the afternoon did not reduce absences, because afternoon jobs and sports conflicts increased. Finally, she notes that many part-time campus jobs are available in the morning, so shifting classes would not necessarily create more work time. The university, she concludes, should teach sleep planning rather than move every class.',
    20,
    60,
    'published',
    'draft'
  )
ON CONFLICT DO NOTHING;

COMMIT;
