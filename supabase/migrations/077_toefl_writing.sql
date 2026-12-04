-- 077_toefl_writing.sql
-- TOEFL Writing: seeded integrated / academic-discussion prompts and private,
-- server-graded submissions.
--
-- Contract: openspec/changes/add-toefl-writing (design.md, decisions
-- "Two task types, one table pair", "Prompts and submissions",
-- "Integrated lecture audio, prepared lazily and atomically").
--
-- Security model
--   * prep_toefl_writing_prompts: authenticated callers read published rows
--     only. `lecture_script` and `audio_path` are excluded from the column
--     grant, so the integrated lecture text can never reach a browser; only
--     the service role selects it to synthesize audio. Every prompt write is
--     service-role-only.
--   * prep_toefl_writing_submissions: a child reads and inserts only their own
--     rows; an owning parent reads household rows; no client role can update or
--     delete. Grading columns (`status`, `rubric`, `feedback`, `graded_at`) are
--     written by the trusted route through the service role and are absent
--     from the authenticated INSERT grant.
--   * A row is either `graded` with a full rubric, feedback and graded_at, or
--     it is not graded and carries none of them. A fabricated score is thus
--     unrepresentable without a rubric.
--
-- Prompt lifecycles
--   * `status` is publication visibility: draft -> published -> archived.
--   * `audio_status` is the integrated-lecture audio lifecycle:
--     draft -> preparing (atomic claim) -> ready, or preparing ->
--     audio_unavailable (retryable by a later claim).
--   * Academic-discussion prompts carry `audio_status = 'not_required'` and
--     never enter the preparation path.
--
-- Re-runnable: IF NOT EXISTS, duplicate_object guards, DROP + ADD constraints,
-- idempotent GRANT / REVOKE and ON CONFLICT DO NOTHING seeds with fixed ids.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_toefl_writing_submissions;
--   DROP TABLE IF EXISTS public.prep_toefl_writing_prompts;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) prep_toefl_writing_prompts: seeded TOEFL-style prompts
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_toefl_writing_prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  task_type TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  reading_passage TEXT,
  lecture_script TEXT,
  discussion_posts JSONB,
  word_min INTEGER NOT NULL,
  word_max INTEGER NOT NULL,
  time_limit_seconds INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  audio_status TEXT NOT NULL DEFAULT 'not_required',
  audio_url TEXT,
  audio_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.prep_toefl_writing_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_writing_prompts_task_type_check;
ALTER TABLE public.prep_toefl_writing_prompts
  ADD CONSTRAINT prep_toefl_writing_prompts_task_type_check
  CHECK (task_type IN ('integrated', 'academic_discussion'));

ALTER TABLE public.prep_toefl_writing_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_writing_prompts_status_check;
ALTER TABLE public.prep_toefl_writing_prompts
  ADD CONSTRAINT prep_toefl_writing_prompts_status_check
  CHECK (status IN ('draft', 'published', 'archived'));

-- The audio lifecycle, including the explicit academic-discussion state.
ALTER TABLE public.prep_toefl_writing_prompts
  DROP CONSTRAINT IF EXISTS prep_toefl_writing_prompts_audio_status_check;
ALTER TABLE public.prep_toefl_writing_prompts
  ADD CONSTRAINT prep_toefl_writing_prompts_audio_status_check
  CHECK (
    audio_status IN (
      'not_required',
      'draft',
      'preparing',
      'ready',
      'audio_unavailable'
    )
  );

-- An integrated prompt must carry both halves of the task; an academic
-- discussion must carry its posts and never require audio.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_prompts
    ADD CONSTRAINT prep_toefl_writing_prompts_task_shape_check
    CHECK (
      (
        task_type = 'integrated'
        AND reading_passage IS NOT NULL
        AND lecture_script IS NOT NULL
        AND audio_status <> 'not_required'
      )
      OR
      (
        task_type = 'academic_discussion'
        AND discussion_posts IS NOT NULL
        AND audio_status = 'not_required'
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_prompts
    ADD CONSTRAINT prep_toefl_writing_prompts_word_targets_check
    CHECK (word_min > 0 AND word_max >= word_min);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_prompts
    ADD CONSTRAINT prep_toefl_writing_prompts_time_limit_check
    CHECK (time_limit_seconds > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A ready lecture must have its audio; an unavailable one must not pretend.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_prompts
    ADD CONSTRAINT prep_toefl_writing_prompts_audio_shape_check
    CHECK (audio_status <> 'ready' OR audio_url IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_toefl_writing_prompts_published
  ON public.prep_toefl_writing_prompts (status)
  WHERE status = 'published';

-- ============================================================================
-- 2) prep_toefl_writing_submissions: one timed response, server-owned grading
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_toefl_writing_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  prompt_id UUID NOT NULL REFERENCES public.prep_toefl_writing_prompts(id) ON DELETE RESTRICT,
  task_type TEXT NOT NULL,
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

ALTER TABLE public.prep_toefl_writing_submissions
  DROP CONSTRAINT IF EXISTS prep_toefl_writing_submissions_status_check;
ALTER TABLE public.prep_toefl_writing_submissions
  ADD CONSTRAINT prep_toefl_writing_submissions_status_check
  CHECK (status IN ('grading', 'graded', 'grading_unavailable', 'grading_failed'));

ALTER TABLE public.prep_toefl_writing_submissions
  DROP CONSTRAINT IF EXISTS prep_toefl_writing_submissions_task_type_check;
ALTER TABLE public.prep_toefl_writing_submissions
  ADD CONSTRAINT prep_toefl_writing_submissions_task_type_check
  CHECK (task_type IN ('integrated', 'academic_discussion'));

-- The longest prompt is 20 minutes; 60 seconds of grace is the global cap.
-- The route also caps against the selected prompt's own limit.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_submissions
    ADD CONSTRAINT prep_toefl_writing_submissions_duration_seconds_check
    CHECK (duration_seconds >= 0 AND duration_seconds <= 1260);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_submissions
    ADD CONSTRAINT prep_toefl_writing_submissions_word_count_check
    CHECK (word_count > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_submissions
    ADD CONSTRAINT prep_toefl_writing_submissions_essay_length_check
    CHECK (char_length(essay) > 0 AND char_length(essay) <= 12000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A graded row carries its full rubric; an ungraded state carries none.
DO $$ BEGIN
  ALTER TABLE public.prep_toefl_writing_submissions
    ADD CONSTRAINT prep_toefl_writing_submissions_grading_shape_check
    CHECK (
      (status = 'graded' AND rubric IS NOT NULL AND feedback IS NOT NULL AND graded_at IS NOT NULL)
      OR
      (status <> 'graded' AND rubric IS NULL AND feedback IS NULL AND graded_at IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_toefl_writing_submissions_child
  ON public.prep_toefl_writing_submissions (child_id, created_at DESC);

-- ============================================================================
-- 3) Grants: published prompts are readable; submissions are row-bound
-- ============================================================================

REVOKE ALL ON TABLE public.prep_toefl_writing_prompts FROM PUBLIC, anon, authenticated;
-- `lecture_script` and `audio_path` are deliberately absent.
GRANT SELECT (id, slug, task_type, title, prompt, reading_passage, discussion_posts, word_min, word_max, time_limit_seconds, status, audio_status, audio_url, created_at) ON TABLE public.prep_toefl_writing_prompts TO authenticated;

REVOKE ALL ON TABLE public.prep_toefl_writing_submissions FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, child_id, prompt_id, task_type, essay, word_count, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at) ON TABLE public.prep_toefl_writing_submissions TO authenticated;
-- Only the client-writable columns. `task_type`, `status`, `rubric`, `feedback`
-- and `graded_at` are deliberately absent: the submit route owns them.
GRANT INSERT (child_id, prompt_id, essay, word_count, duration_seconds) ON TABLE public.prep_toefl_writing_submissions TO authenticated;

-- ============================================================================
-- 4) Row-level security
-- ============================================================================

ALTER TABLE public.prep_toefl_writing_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_toefl_writing_submissions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published TOEFL writing prompts"
    ON public.prep_toefl_writing_prompts FOR SELECT
    USING (status = 'published');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on TOEFL writing prompts"
    ON public.prep_toefl_writing_prompts FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Child reads own TOEFL writing submissions"
    ON public.prep_toefl_writing_submissions FOR SELECT
    USING (child_id IN (SELECT id FROM public.children WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent reads household TOEFL writing submissions"
    ON public.prep_toefl_writing_submissions FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Child inserts own TOEFL writing submissions"
    ON public.prep_toefl_writing_submissions FOR INSERT
    WITH CHECK (child_id IN (SELECT id FROM public.children WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on TOEFL writing submissions"
    ON public.prep_toefl_writing_submissions FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 5) Seed four published prompts: two integrated, two academic discussion
-- ============================================================================

INSERT INTO public.prep_toefl_writing_prompts (
  id, slug, task_type, title, prompt, reading_passage, lecture_script,
  discussion_posts, word_min, word_max, time_limit_seconds, status,
  audio_status
)
VALUES
  (
    '0d000000-0000-4000-8000-000000000001',
    'integrated-bees-navigation',
    'integrated',
    'How Bees Find Their Way',
    'Summarize the points made in the lecture, being sure to explain how they cast doubt on the specific points made in the reading passage.',
    'Many people assume that bees find flowers by following scent trails alone. A recent article argues that scent is the primary guide: bees detect a flower''s odor from a distance and fly directly toward the strongest source. The article also claims that bees remember a single landmark near each flower patch and return to it the same way every day. Finally, it suggests that bees cannot adjust their route once they have started, because their small brains cannot hold more than one map at a time.',
    'The lecture challenges each of these claims. First, the professor explains that scent travels unevenly in open air, so bees rely mainly on patterns of polarized light and on the position of the sun to hold a steady course. Second, experiments with marked bees show that they learn several landmarks and can approach a patch from different directions on different days. Finally, when researchers moved a familiar flower patch, the bees took a new route within minutes, which suggests their map is flexible rather than fixed.',
    NULL,
    150,
    225,
    1200,
    'published',
    'draft'
  ),
  (
    '0d000000-0000-4000-8000-000000000002',
    'integrated-urban-trees',
    'integrated',
    'Trees and City Heat',
    'Summarize the points made in the lecture, being sure to explain how they respond to the arguments in the reading passage.',
    'A city planning report recommends removing large street trees from narrow avenues. It argues that the roots damage sidewalks and pipes, that fallen leaves block drains, and that tall trees hide streetlights and make pedestrians feel unsafe. According to the report, replacing each large tree with low shrubs would keep the streets green while avoiding these costs.',
    'The lecture argues that removing large trees would make the city hotter and more expensive. The professor notes that a mature tree''s canopy shades pavement and lowers surface temperatures by several degrees, while low shrubs provide almost no shade. Leaf litter, she adds, is a manageable seasonal task and not a serious drain problem when streets are cleaned on schedule. Finally, she points out that well-lit, tree-lined streets are often rated as safer by residents, because the canopy softens glare and slows traffic.',
    NULL,
    150,
    225,
    1200,
    'published',
    'draft'
  ),
  (
    '0d000000-0000-4000-8000-000000000003',
    'discussion-library-hours',
    'academic_discussion',
    'Extending Library Hours',
    'Write a post responding to the professor''s question. Express and support your opinion, and contribute to the discussion with your own ideas.',
    NULL,
    NULL,
    '[
      {"author": "Professor Lin", "role": "professor", "text": "Our town library closes at six, but many students study late. Should the library stay open until ten on weeknights? Explain your view."},
      {"author": "Maya", "role": "classmate", "text": "I think it should. Many students share crowded homes and need a quiet place in the evening. The library could run a trial for one semester to see how many people come."},
      {"author": "Daniel", "role": "classmate", "text": "I am not sure. Staffing the building late costs money, and a quiet study room at school might serve the same students for less. We should compare the two options first."}
    ]'::jsonb,
    100,
    150,
    600,
    'published',
    'not_required'
  ),
  (
    '0d000000-0000-4000-8000-000000000004',
    'discussion-school-gardens',
    'academic_discussion',
    'School Vegetable Gardens',
    'Write a post responding to the professor''s question. Express and support your opinion, and contribute to the discussion with your own ideas.',
    NULL,
    NULL,
    '[
      {"author": "Professor Ortiz", "role": "professor", "text": "Some schools are turning part of their grounds into vegetable gardens. Do you think this is a good use of school space and time? Give reasons."},
      {"author": "Sofia", "role": "classmate", "text": "I support it. Students learn where food comes from, and working outside breaks up a long day of sitting in classrooms."},
      {"author": "Ethan", "role": "classmate", "text": "I worry about the upkeep. Someone has to water and weed the garden during summer, and not every school has a teacher who can take that on."}
    ]'::jsonb,
    100,
    150,
    600,
    'published',
    'not_required'
  )
ON CONFLICT DO NOTHING;

COMMIT;
