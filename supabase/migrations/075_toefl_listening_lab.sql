-- 075_toefl_listening_lab.sql
-- TOEFL Listening Lab: curated lecture curriculum, answer-key protection, and
-- the listening branch of the single grading routine.
--
-- Contract: openspec/changes/add-toefl-listening-lab (design.md, decisions
-- "Lecture curriculum and lazy audio", "Answer keys and transcripts stay
-- server-side", "Grading in the existing routine").
--
-- Security model
--   * prep_listening_lectures.script is the transcript. No client role receives
--     a grant on it. prep_listening_questions.correct_answer and explanation are
--     service-role-only.
--   * Authenticated callers read only published lectures (and questions of a
--     published lecture). Draft and audio_unavailable rows are invisible; the
--     trusted API reads them through the service role to prepare audio.
--   * No client role receives INSERT / UPDATE / DELETE.
--
-- complete_prep_session keeps its frozen signature and every Phase 1/2 branch;
-- the only addition is the `listening` domain, graded from the stored question
-- key with the published-lecture check. The attempt and mistake domain CHECKs
-- grow by exactly one value.
--
-- Error protocol (unchanged): the listening path rejects a missing,
-- unpublished, or wrong-domain question with 22023 PREP_ITEM_NOT_FOUND:<id>.
--
-- Re-runnable: IF NOT EXISTS, duplicate_object guards, DROP + ADD constraints,
-- CREATE OR REPLACE, idempotent GRANT / REVOKE and ON CONFLICT DO NOTHING seeds.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_listening_questions;
--   DROP TABLE IF EXISTS public.prep_listening_lectures;
--   ALTER TABLE public.prep_item_attempts DROP CONSTRAINT IF EXISTS prep_item_attempts_domain_check;
--   ALTER TABLE public.prep_item_attempts ADD CONSTRAINT prep_item_attempts_domain_check
--     CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'));
--   ALTER TABLE public.prep_mistakes DROP CONSTRAINT IF EXISTS prep_mistakes_domain_check;
--   ALTER TABLE public.prep_mistakes ADD CONSTRAINT prep_mistakes_domain_check
--     CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'));
--   Restore the 074 complete_prep_session body.

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) prep_listening_lectures: curated academic lectures
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_listening_lectures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  topic TEXT NOT NULL,
  difficulty TEXT NOT NULL DEFAULT 'toefl',
  duration_seconds INTEGER NOT NULL,
  script TEXT NOT NULL,
  audio_url TEXT,
  audio_path TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Status lifecycle: draft -> preparing (atomic claim) -> published, or
-- preparing -> audio_unavailable (guarded failure, retryable by a later claim).
-- The constraint is dropped first so re-applying upgrades columns created
-- before this amendment.
ALTER TABLE public.prep_listening_lectures
  DROP CONSTRAINT IF EXISTS prep_listening_lectures_status_check;
ALTER TABLE public.prep_listening_lectures
  ADD CONSTRAINT prep_listening_lectures_status_check
  CHECK (status IN ('draft', 'preparing', 'published', 'audio_unavailable'));

DO $$ BEGIN
  ALTER TABLE public.prep_listening_lectures
    ADD CONSTRAINT prep_listening_lectures_duration_seconds_check
    CHECK (duration_seconds > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_listening_lectures_published
  ON public.prep_listening_lectures (status)
  WHERE status = 'published';

-- ============================================================================
-- 2) prep_listening_questions: one stable sequence per lecture
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_listening_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lecture_id UUID NOT NULL REFERENCES public.prep_listening_lectures(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  question_type TEXT NOT NULL,
  stem TEXT NOT NULL,
  options JSONB NOT NULL,
  correct_answer TEXT NOT NULL,
  explanation TEXT NOT NULL,
  UNIQUE(lecture_id, sequence)
);

DO $$ BEGIN
  ALTER TABLE public.prep_listening_questions
    ADD CONSTRAINT prep_listening_questions_sequence_check
    CHECK (sequence > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_listening_questions
    ADD CONSTRAINT prep_listening_questions_options_check
    CHECK (jsonb_typeof(options) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_listening_questions_lecture
  ON public.prep_listening_questions (lecture_id, sequence);

-- ============================================================================
-- 3) Attempt and mistake domains accept listening
-- ============================================================================

ALTER TABLE public.prep_item_attempts
  DROP CONSTRAINT IF EXISTS prep_item_attempts_domain_check;
ALTER TABLE public.prep_item_attempts
  ADD CONSTRAINT prep_item_attempts_domain_check
  CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening'));

ALTER TABLE public.prep_mistakes
  DROP CONSTRAINT IF EXISTS prep_mistakes_domain_check;
ALTER TABLE public.prep_mistakes
  ADD CONSTRAINT prep_mistakes_domain_check
  CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening'));

-- ============================================================================
-- 4) Grants: published safe columns only, service role owns writes
-- ============================================================================

REVOKE ALL ON TABLE public.prep_listening_lectures FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at) ON TABLE public.prep_listening_lectures TO authenticated;

REVOKE ALL ON TABLE public.prep_listening_questions FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, lecture_id, sequence, question_type, stem, options) ON TABLE public.prep_listening_questions TO authenticated;

-- ============================================================================
-- 5) Row-level security
-- ============================================================================

ALTER TABLE public.prep_listening_lectures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_listening_questions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published listening lectures"
    ON public.prep_listening_lectures FOR SELECT
    USING (status = 'published');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on listening lectures"
    ON public.prep_listening_lectures FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published listening questions"
    ON public.prep_listening_questions FOR SELECT
    USING (
      lecture_id IN (
        SELECT id FROM public.prep_listening_lectures WHERE status = 'published'
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on listening questions"
    ON public.prep_listening_questions FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 6) complete_prep_session: add the listening grading branch
-- ============================================================================

CREATE OR REPLACE FUNCTION public.complete_prep_session(
  p_session_id uuid,
  p_child_id uuid,
  p_duration_seconds integer,
  p_answers jsonb,
  p_vocab_updates jsonb
) returns jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session public.prep_sessions%ROWTYPE;
  v_answer jsonb;
  v_update jsonb;
  v_domain text;
  v_action text;
  v_item_id uuid;
  v_selected text;
  v_key text;
  v_is_correct boolean;
  v_time_ms integer;
  v_sequence integer;
  v_explanation text;
  v_attempt integer;
  v_card_id uuid;
  v_expected numeric;
  v_shape_problem text;
  v_attempts integer := 0;
  v_correct integer := 0;
  v_skipped integer := 0;
  v_incorrect integer := 0;
  v_vocab_applied integer := 0;
  v_completed_here boolean := false;
BEGIN
  IF p_session_id IS NULL OR p_child_id IS NULL THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_session_id and p_child_id are required' USING ERRCODE = '22023';
  END IF;
  IF p_duration_seconds IS NULL OR p_duration_seconds < 0 THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_duration_seconds must be zero or positive' USING ERRCODE = '22023';
  END IF;
  IF p_answers IS NULL THEN
    p_answers := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_answers) <> 'array' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_answers must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF p_vocab_updates IS NULL THEN
    p_vocab_updates := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_vocab_updates) <> 'array' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_vocab_updates must be a JSON array' USING ERRCODE = '22023';
  END IF;

  SELECT s.* INTO v_session
    FROM public.prep_sessions s
   WHERE s.id = p_session_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PREP_SESSION_NOT_FOUND:%', p_session_id USING ERRCODE = 'P0002';
  END IF;
  IF v_session.child_id <> p_child_id THEN
    RAISE EXCEPTION 'PREP_SESSION_FORBIDDEN: session does not belong to p_child_id' USING ERRCODE = '42501';
  END IF;

  IF v_session.completed_at IS NULL THEN
    v_completed_here := true;

    FOR v_answer, v_sequence IN
      SELECT a, ord::integer FROM jsonb_array_elements(p_answers) WITH ORDINALITY AS t(a, ord)
    LOOP
      IF jsonb_typeof(v_answer) <> 'object' THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: every answer must be a JSON object' USING ERRCODE = '22023';
      END IF;

      v_domain := v_answer ->> 'domain';
      IF v_domain IS NULL
         OR v_domain NOT IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening') THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: answer domain must be verbal_synonym, verbal_analogy, reading, quantitative, or listening'
          USING ERRCODE = '22023';
      END IF;

      v_action := v_answer ->> 'actionState';
      IF v_action IS NULL OR v_action NOT IN ('answered', 'skipped', 'flagged_guess') THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: actionState must be answered, skipped, or flagged_guess'
          USING ERRCODE = '22023';
      END IF;

      v_item_id := NULL;
      BEGIN
        v_item_id := (v_answer ->> 'itemRefId')::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        v_item_id := NULL;
      END;
      IF v_item_id IS NULL THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: itemRefId must be a UUID' USING ERRCODE = '22023';
      END IF;

      -- Only published curriculum is gradable. Reading questions inherit
      -- publication from their article; verbal items must also match the
      -- answer domain. A quantitative item is gradable only under the
      -- `quantitative` attempt domain, and a listening question only under
      -- `listening` with a published parent lecture.
      v_key := NULL;
      IF v_domain = 'reading' THEN
        SELECT q.correct_answer INTO v_key
          FROM public.reading_questions q
          JOIN public.reading_articles a ON a.id = q.article_id
         WHERE q.id = v_item_id
           AND a.status = 'published';
      ELSIF v_domain = 'quantitative' THEN
        SELECT i.correct_answer INTO v_key
          FROM public.prep_quantitative_items i
         WHERE i.id = v_item_id
           AND i.status = 'published';
      ELSIF v_domain = 'listening' THEN
        SELECT q.correct_answer INTO v_key
          FROM public.prep_listening_questions q
          JOIN public.prep_listening_lectures l ON l.id = q.lecture_id
         WHERE q.id = v_item_id
           AND l.status = 'published';
      ELSE
        SELECT i.correct_answer INTO v_key
          FROM public.prep_verbal_items i
         WHERE i.id = v_item_id
           AND i.status = 'published'
           AND i.item_type = CASE
             WHEN v_domain = 'verbal_synonym' THEN 'synonym'
             ELSE 'analogy'
           END
           AND (
             i.parent_id IS NULL
             OR i.parent_id IN (
               SELECT c.parent_id FROM public.children c WHERE c.id = p_child_id
             )
           );
      END IF;
      IF v_key IS NULL THEN
        RAISE EXCEPTION 'PREP_ITEM_NOT_FOUND:%', v_item_id USING ERRCODE = '22023';
      END IF;

      v_explanation := CASE
        WHEN v_domain = 'reading' THEN
          (SELECT q.explanation FROM public.reading_questions q WHERE q.id = v_item_id)
        WHEN v_domain = 'quantitative' THEN
          (SELECT i.explanation FROM public.prep_quantitative_items i WHERE i.id = v_item_id)
        WHEN v_domain = 'listening' THEN
          (SELECT q.explanation FROM public.prep_listening_questions q WHERE q.id = v_item_id)
        ELSE
          (SELECT i.explanation FROM public.prep_verbal_items i WHERE i.id = v_item_id)
      END;

      v_selected := v_answer ->> 'selectedAnswer';
      v_is_correct := v_action <> 'skipped'
                      AND v_selected IS NOT NULL
                      AND v_selected = v_key;

      v_time_ms := 0;
      BEGIN
        v_time_ms := GREATEST(0, (v_answer ->> 'timeSpentMs')::integer);
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: timeSpentMs must be an integer' USING ERRCODE = '22023';
      END;

      INSERT INTO public.prep_item_attempts (
        session_id, child_id, domain, item_ref_id, selected_answer,
        is_correct, action_state, time_spent_ms, sequence, explanation_snapshot
      )
      VALUES (
        p_session_id, p_child_id, v_domain, v_item_id,
        CASE WHEN v_action = 'skipped' THEN NULL ELSE v_selected END,
        v_is_correct, v_action, v_time_ms, v_sequence, v_explanation
      )
      ON CONFLICT (session_id, domain, item_ref_id) DO NOTHING;
      GET DIAGNOSTICS v_attempt = ROW_COUNT;

      IF v_attempt = 1 AND NOT v_is_correct THEN
        INSERT INTO public.prep_mistakes (child_id, domain, item_ref_id, source)
        VALUES (p_child_id, v_domain, v_item_id, 'auto_drill')
        ON CONFLICT (child_id, domain, item_ref_id) WHERE item_ref_id IS NOT NULL
        DO UPDATE
          SET status = 'active',
              review_streak = 0,
              next_review_at = EXCLUDED.next_review_at;
      ELSIF v_attempt = 1 AND v_action = 'flagged_guess' THEN
        INSERT INTO public.prep_mistakes (child_id, domain, item_ref_id, source)
        VALUES (p_child_id, v_domain, v_item_id, 'auto_drill')
        ON CONFLICT (child_id, domain, item_ref_id) WHERE item_ref_id IS NOT NULL
        DO NOTHING;
      END IF;
    END LOOP;

    FOR v_update IN SELECT u FROM jsonb_array_elements(p_vocab_updates) AS u LOOP
      IF jsonb_typeof(v_update) IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_update -> 'nextState') IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_update -> 'expectedRevision') IS DISTINCT FROM 'number' THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: every vocabulary update needs cardId, expectedRevision, and nextState'
          USING ERRCODE = '22023';
      END IF;

      v_card_id := NULL;
      BEGIN
        v_card_id := (v_update ->> 'cardId')::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        v_card_id := NULL;
      END;
      IF v_card_id IS NULL THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: cardId must be a UUID' USING ERRCODE = '22023';
      END IF;
      v_expected := (v_update ->> 'expectedRevision')::numeric;
      IF v_expected < 0 OR v_expected <> floor(v_expected) THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: expectedRevision must be a non-negative integer'
          USING ERRCODE = '22023';
      END IF;
      v_shape_problem := public.prep_srs_state_problem(v_update -> 'nextState');
      IF v_shape_problem IS NOT NULL THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: nextState.% is missing or has the wrong type', v_shape_problem
          USING ERRCODE = '22023';
      END IF;

      BEGIN
        UPDATE public.prep_vocab_cards c
           SET srs_state = v_update -> 'nextState'
                          || jsonb_build_object('revision', v_expected + 1)
         WHERE c.id = v_card_id
           AND c.child_id = p_child_id
           AND (c.srs_state ->> 'revision')::numeric = v_expected;
      EXCEPTION WHEN check_violation THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: nextState does not match the SrsState shape'
          USING ERRCODE = '22023';
      END;

      IF NOT FOUND THEN
        IF EXISTS (
          SELECT 1 FROM public.prep_vocab_cards c
           WHERE c.id = v_card_id AND c.child_id = p_child_id
        ) THEN
          RAISE EXCEPTION 'PREP_SRS_CONFLICT:%', v_card_id USING ERRCODE = '40001';
        END IF;
        RAISE EXCEPTION 'PREP_CARD_NOT_FOUND:%', v_card_id USING ERRCODE = '22023';
      END IF;
      v_vocab_applied := v_vocab_applied + 1;
    END LOOP;

    UPDATE public.prep_sessions s
       SET completed_at = now(),
           duration_seconds = p_duration_seconds,
           items_completed = (
             SELECT count(*)
               FROM public.prep_item_attempts a
              WHERE a.session_id = s.id AND a.action_state <> 'skipped'
           )
     WHERE s.id = p_session_id
       AND s.completed_at IS NULL;
    IF NOT FOUND THEN
      v_completed_here := false;
    END IF;
  END IF;

  SELECT count(*),
         count(*) FILTER (WHERE a.is_correct),
         count(*) FILTER (WHERE a.action_state = 'skipped')
    INTO v_attempts, v_correct, v_skipped
    FROM public.prep_item_attempts a
   WHERE a.session_id = p_session_id;
  v_incorrect := v_attempts - v_correct - v_skipped;

  RETURN jsonb_build_object(
           'items', public.prep_session_review_items(p_session_id)
         )
         || jsonb_build_object(
    'status', CASE WHEN v_completed_here THEN 'completed' ELSE 'already_completed' END,
    'sessionId', p_session_id,
    'rawScore', v_correct,
    'netScore', round(v_correct::numeric - 0.25 * v_incorrect, 2),
    'correct', v_correct,
    'incorrect', v_incorrect,
    'skipped', v_skipped,
    'attempts', v_attempts,
    'vocabApplied', v_vocab_applied
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM authenticated, anon;
GRANT EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM PUBLIC;

-- ============================================================================
-- 7) Seed lectures and questions (fixed ids, idempotent)
-- ============================================================================

INSERT INTO public.prep_listening_lectures
  (id, slug, title, topic, difficulty, duration_seconds, script, status)
VALUES
  (
    '0f000000-0000-4000-8000-000000000001',
    'science-of-sleep',
    'The Science of Sleep',
    'biology',
    'toefl',
    100,
    'Good morning, everyone. Today we are going to look at what happens in the brain while we sleep. For a long time, people thought sleep was simply a period when the body shut down. Modern research tells a very different story. During sleep, the brain stays highly active and performs several essential jobs. One of the most important is memory consolidation. When you learn something new, the information is first held in a temporary part of the brain. During deep sleep, the brain replays those patterns and moves the important details into long-term storage. This is why a good night of sleep after studying can improve your recall more than an extra hour of studying. Sleep also affects our emotions. A brain that has not slept enough reacts more strongly to minor frustrations and is less able to calm itself. Finally, sleep helps the body repair tissue and strengthen the immune system. So when someone says they will sleep on a problem, they may be describing something real: the sleeping brain is still at work.',
    'draft'
  ),
  (
    '0f000000-0000-4000-8000-000000000002',
    'how-cities-cool-themselves',
    'How Cities Cool Themselves',
    'environmental science',
    'toefl',
    105,
    'In this lecture, we will examine a problem that affects almost every large city: the urban heat island. Concrete and asphalt absorb heat during the day and release it slowly at night, so a city can be several degrees warmer than the countryside around it. This extra heat raises energy costs, because buildings must run air conditioning for longer periods. It also creates health risks during heat waves, especially for older residents. City planners have developed several responses. The simplest is to plant more trees. Trees provide shade and release water vapor, which cools the air around them. Another approach is to paint roofs white or install reflective materials. A light-colored roof reflects sunlight instead of absorbing it, so the building below stays cooler. Some cities have gone further and replaced dark pavement with lighter surfaces. None of these solutions works everywhere, and each costs money, but together they can lower temperatures by several degrees. The key lesson is that urban heat is not only a climate problem; it is also a design problem that cities can address directly.',
    'draft'
  )
ON CONFLICT DO NOTHING;

INSERT INTO public.prep_listening_questions
  (id, lecture_id, sequence, question_type, stem, options, correct_answer, explanation)
VALUES
  (
    '0f000000-0000-4000-8000-000000000011',
    '0f000000-0000-4000-8000-000000000001',
    1,
    'main_idea',
    'What is the main point of the lecture?',
    '["Sleep is a period when the body completely shuts down.", "The sleeping brain stays active and performs essential jobs.", "People need less sleep as they get older.", "Dreams are the only purpose of sleep."]'::jsonb,
    'The sleeping brain stays active and performs essential jobs.',
    'The lecturer rejects the old idea that sleep is a shutdown and explains the brain''s active work.'
  ),
  (
    '0f000000-0000-4000-8000-000000000012',
    '0f000000-0000-4000-8000-000000000001',
    2,
    'detail',
    'According to the lecture, what is one effect of deep sleep?',
    '["It removes memories that are no longer needed.", "It moves important information into long-term storage.", "It stops the brain from replaying patterns.", "It reduces the need for the immune system."]'::jsonb,
    'It moves important information into long-term storage.',
    'Deep sleep replays patterns and moves important details into long-term storage.'
  ),
  (
    '0f000000-0000-4000-8000-000000000013',
    '0f000000-0000-4000-8000-000000000001',
    3,
    'inference',
    'Why does the lecturer mention the phrase "sleep on a problem"?',
    '["To show that problems should be avoided until morning.", "To suggest that the sleeping brain continues working on problems.", "To argue that people worry too much at night.", "To explain why dreams are difficult to remember."]'::jsonb,
    'To suggest that the sleeping brain continues working on problems.',
    'The phrase supports the claim that the sleeping brain is still at work.'
  ),
  (
    '0f000000-0000-4000-8000-000000000021',
    '0f000000-0000-4000-8000-000000000002',
    1,
    'main_idea',
    'What is the lecture mainly about?',
    '["Why rural areas are cooler than cities.", "How cities can reduce the urban heat island effect.", "Why air conditioning is unhealthy.", "How trees produce water vapor."]'::jsonb,
    'How cities can reduce the urban heat island effect.',
    'The lecture describes the urban heat island and several responses to it.'
  ),
  (
    '0f000000-0000-4000-8000-000000000022',
    '0f000000-0000-4000-8000-000000000002',
    2,
    'detail',
    'What happens to heat absorbed by concrete and asphalt?',
    '["It disappears immediately.", "It is released slowly at night.", "It is converted into water vapor.", "It is reflected back into space."]'::jsonb,
    'It is released slowly at night.',
    'The lecturer says these materials absorb heat by day and release it slowly at night.'
  ),
  (
    '0f000000-0000-4000-8000-000000000023',
    '0f000000-0000-4000-8000-000000000002',
    3,
    'inference',
    'What can be inferred about lighter-colored roofs?',
    '["They are useful only in cold climates.", "They reduce how much sunlight the building absorbs.", "They are more expensive than planting trees.", "They increase the need for air conditioning."]'::jsonb,
    'They reduce how much sunlight the building absorbs.',
    'A light-colored roof reflects sunlight instead of absorbing it, so the building stays cooler.'
  )
ON CONFLICT DO NOTHING;

COMMIT;
