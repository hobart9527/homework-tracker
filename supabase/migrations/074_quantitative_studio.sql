-- 074_quantitative_studio.sql
-- SSAT Quantitative Studio: persisted deterministic items, answer-key
-- protection, and the quantitative branch of the single grading routine.
--
-- Contract: openspec/changes/add-quantitative-studio (design.md, decisions
-- "Deterministic template engine, persisted items", "Answer-key protection",
-- "Grading owner").
--
-- Security model
--   * prep_quantitative_items is curriculum. Authenticated callers read only
--     published rows, and only the safe columns. correct_answer, explanation and
--     trap_types are service-role-only: trap_types is aligned with options and a
--     null entry marks the correct option, so it is answer metadata too.
--   * No client role receives INSERT / UPDATE / DELETE. The trusted quantitative
--     route inserts through the service role, so a generated key is always
--     code-computed and never client-supplied.
--   * UNIQUE(template_id, seed, domain, difficulty) makes generation
--     idempotent: concurrent requests converge on one stored item.
--
-- complete_prep_session keeps its frozen signature and every Phase 1 branch;
-- the only addition is the `quantitative` domain, graded from the stored item
-- key with the published-status check. The attempt and mistake domain CHECKs
-- grow by exactly one value.
--
-- Error protocol (unchanged from 073): the quantitative path rejects an
-- unknown, archived, or wrong-domain item with 22023 PREP_ITEM_NOT_FOUND:<id>.
--
-- Re-runnable: IF NOT EXISTS, duplicate_object guards, DROP + ADD constraints,
-- CREATE OR REPLACE, idempotent GRANT / REVOKE.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_quantitative_items;
--   ALTER TABLE public.prep_item_attempts DROP CONSTRAINT IF EXISTS prep_item_attempts_domain_check;
--   ALTER TABLE public.prep_item_attempts ADD CONSTRAINT prep_item_attempts_domain_check
--     CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading'));
--   ALTER TABLE public.prep_mistakes DROP CONSTRAINT IF EXISTS prep_mistakes_domain_check;
--   ALTER TABLE public.prep_mistakes ADD CONSTRAINT prep_mistakes_domain_check
--     CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading'));
--   Restore the 073 complete_prep_session body.

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) prep_quantitative_items: generated SSAT Quantitative curriculum
-- ============================================================================

-- A row is uniquely identified by the template that rendered it, the seed that
-- derived its parameters, its content domain and its difficulty. Explanations
-- and keys are stored, not regenerated at grading time, so replay stays stable
-- across deploys and the completion routine never executes template code.
CREATE TABLE IF NOT EXISTS public.prep_quantitative_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id TEXT NOT NULL,
  seed INTEGER NOT NULL,
  domain TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  stem TEXT NOT NULL,
  options JSONB NOT NULL,
  correct_answer TEXT NOT NULL,
  explanation TEXT NOT NULL,
  trap_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'published',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(template_id, seed, domain, difficulty)
);

DO $$ BEGIN
  ALTER TABLE public.prep_quantitative_items
    ADD CONSTRAINT prep_quantitative_items_domain_check
    CHECK (domain IN ('arithmetic', 'algebra', 'geometry', 'data_probability', 'word_problem'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_quantitative_items
    ADD CONSTRAINT prep_quantitative_items_difficulty_check
    CHECK (difficulty IN ('ssat_middle', 'ssat_upper'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_quantitative_items
    ADD CONSTRAINT prep_quantitative_items_options_check
    CHECK (jsonb_typeof(options) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_quantitative_items
    ADD CONSTRAINT prep_quantitative_items_trap_types_check
    CHECK (jsonb_typeof(trap_types) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_quantitative_items
    ADD CONSTRAINT prep_quantitative_items_status_check
    CHECK (status IN ('draft', 'published', 'archived'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_quantitative_items_published
  ON public.prep_quantitative_items (domain, difficulty)
  WHERE status = 'published';

-- ============================================================================
-- 2) Attempt and mistake domains accept quantitative
-- ============================================================================

-- Dropped first so re-applying upgrades databases created before 074.
ALTER TABLE public.prep_item_attempts
  DROP CONSTRAINT IF EXISTS prep_item_attempts_domain_check;
ALTER TABLE public.prep_item_attempts
  ADD CONSTRAINT prep_item_attempts_domain_check
  CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'));

ALTER TABLE public.prep_mistakes
  DROP CONSTRAINT IF EXISTS prep_mistakes_domain_check;
ALTER TABLE public.prep_mistakes
  ADD CONSTRAINT prep_mistakes_domain_check
  CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'));

-- ============================================================================
-- 3) Grants: published safe columns only, service role owns writes
-- ============================================================================

REVOKE ALL ON TABLE public.prep_quantitative_items FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, template_id, domain, difficulty, stem, options, status, created_at) ON TABLE public.prep_quantitative_items TO authenticated;

-- ============================================================================
-- 4) Row-level security
-- ============================================================================

ALTER TABLE public.prep_quantitative_items ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Authenticated can read published quantitative items"
    ON public.prep_quantitative_items FOR SELECT
    USING (status = 'published');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on quantitative items"
    ON public.prep_quantitative_items FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 5) complete_prep_session: add the quantitative grading branch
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
         OR v_domain NOT IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative') THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: answer domain must be verbal_synonym, verbal_analogy, reading, or quantitative'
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
      -- `quantitative` attempt domain, and its content domain is never taken
      -- from the client.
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

COMMIT;
