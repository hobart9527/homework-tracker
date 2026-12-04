-- 073_prep_session_completion.sql
-- complete_prep_session: the single server-authoritative writer for Prep
-- session completion.
--
-- Contract: openspec/changes/add-prep-studio-phase1, capability
-- prep-session-and-insights, requirement "Trusted completion boundary".
--
-- Trusted execution boundary
--   * SECURITY DEFINER with SET search_path = public.
--   * Execute is revoked from authenticated and anon and granted to
--     service_role only. The completion route authenticates the child session,
--     computes the SRS transition in src/lib/prep/srs.ts, and calls this
--     routine through the service-role client. p_vocab_updates is never taken
--     from the client.
--
-- What the routine guarantees
--   * p_child_id must equal prep_sessions.child_id.
--   * Every answer is graded from the stored key (prep_verbal_items for the
--     verbal domains, reading_questions for reading). The client payload
--     carries answers, action states and timing only; no correctness field
--     is read.
--   * Idempotent. A session that is already completed returns its stored
--     summary with status already_completed and applies nothing, so a retry
--     cannot duplicate attempts, Mistake Vault entries or SRS transitions.
--     The session row is locked first, so two concurrent completions of one
--     session serialize and the later one takes this path.
--   * Attempts are protected by UNIQUE(session_id, domain, item_ref_id).
--   * A wrong answer or a skip re-opens the linked Mistake Vault entry, due
--     now. A correctly answered Guessing Flag is captured as well, because
--     the flag itself is review evidence.
--   * p_vocab_updates [{ cardId, expectedRevision, nextState }] is applied
--     only while srs_state->>'revision' equals expectedRevision. The revision
--     is incremented in the same UPDATE. A stale revision raises
--     PREP_SRS_CONFLICT:<cardId> and rolls back the whole completion.
--
-- JSON keys are camelCase and mirror src/lib/prep/contracts.ts. Returned
-- numbers: rawScore is the count of correct answers and netScore is
-- correct - 0.25 x incorrect, with skips contributing zero.
-- vocabApplied counts the transitions applied by this call, so it is 0 when
-- the session was already completed.
-- items is the per-attempt review array built from stored attempts: each entry
-- carries itemRefId, domain, isCorrect, actionState, and the graded item's
-- stored explanation (null when absent) as copied when the attempt was graded.
-- A replay returns the same array, because it is rebuilt from
-- prep_item_attempts alone.
--
-- Review snapshot (PREP5-1)
--   * prep_item_attempts.sequence is the answer's position in p_answers, so
--     the review order is the submitted order. created_at cannot order the
--     rows: it is now() and identical for every attempt of one transaction.
--   * prep_item_attempts.explanation_snapshot is the graded item's stored
--     explanation at grading time. The review array never reads the
--     curriculum rows, so editing or deleting an item cannot change the
--     feedback of a past session.
--   * Attempts stored before these columns existed keep NULL in both: they
--     sort first, by id, and replay with a null explanation.
--
-- Error protocol (SQLSTATE / message prefix)
--   22023 PREP_INPUT_INVALID        malformed argument
--   22023 PREP_ITEM_NOT_FOUND:<id>  item is missing or is another household's private item
--   22023 PREP_CARD_NOT_FOUND:<id>  card is missing or belongs to another child
--   P0002 PREP_SESSION_NOT_FOUND    no session has that id
--   42501 PREP_SESSION_FORBIDDEN    session belongs to a different child
--   40001 PREP_SRS_CONFLICT:<id>    stale srs_state revision
--
-- Re-runnable: CREATE OR REPLACE; ADD COLUMN IF NOT EXISTS; GRANT / REVOKE
-- are idempotent.
--
-- The file also defines prep_session_review_items(uuid), the service-role
-- helper that builds the per-attempt review array consumed as the result's
-- items key. It lives outside the completion body so the completion result
-- keys stay exactly the frozen aggregate set.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP FUNCTION IF EXISTS public.complete_prep_session(uuid, uuid, integer, jsonb, jsonb);
--   DROP FUNCTION IF EXISTS public.prep_session_review_items(uuid);
--   ALTER TABLE public.prep_item_attempts DROP COLUMN IF EXISTS explanation_snapshot;
--   ALTER TABLE public.prep_item_attempts DROP COLUMN IF EXISTS sequence;

BEGIN;

SET LOCAL search_path = public;

-- Review snapshot columns (PREP5-1). Additive and nullable: attempts written
-- before this column pair existed keep NULL in both and still replay.
ALTER TABLE public.prep_item_attempts ADD COLUMN IF NOT EXISTS sequence integer;
ALTER TABLE public.prep_item_attempts ADD COLUMN IF NOT EXISTS explanation_snapshot text;

CREATE OR REPLACE FUNCTION public.complete_prep_session(
  p_session_id uuid,
  p_child_id uuid,
  p_duration_seconds integer,
  p_answers jsonb,        -- [{ itemRefId, domain, selectedAnswer, actionState, timeSpentMs }]
  p_vocab_updates jsonb   -- server-computed [{ cardId, expectedRevision, nextState }]
) returns jsonb           -- { status, sessionId, rawScore, netScore, correct, incorrect, skipped, attempts, vocabApplied, items: [{ itemRefId, domain, isCorrect, actionState, explanation }] }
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

  -- Lock the session row so that concurrent completions of one session
  -- serialize and a replay re-reads completed_at.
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

    -- 1) Grade every answer from the stored key and record the attempt. The
    -- ordinality is the answer's position in p_answers; it is stored as the
    -- attempt's review sequence (PREP5-1).
    FOR v_answer, v_sequence IN
      SELECT a, ord::integer FROM jsonb_array_elements(p_answers) WITH ORDINALITY AS t(a, ord)
    LOOP
      IF jsonb_typeof(v_answer) <> 'object' THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: every answer must be a JSON object' USING ERRCODE = '22023';
      END IF;

      v_domain := v_answer ->> 'domain';
      IF v_domain IS NULL
         OR v_domain NOT IN ('verbal_synonym', 'verbal_analogy', 'reading') THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: answer domain must be verbal_synonym, verbal_analogy, or reading'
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
      -- answer domain, so a synonym cannot be scored as an analogy.
      v_key := NULL;
      IF v_domain = 'reading' THEN
        SELECT q.correct_answer INTO v_key
          FROM public.reading_questions q
          JOIN public.reading_articles a ON a.id = q.article_id
         WHERE q.id = v_item_id
           AND a.status = 'published';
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

      -- Copy the graded item's stored explanation onto the attempt (PREP5-1).
      -- The lookup above already proved the item is published and gradable, so
      -- this reads the same row by primary key. The review array returns this
      -- copy and never the curriculum row, which may later be edited or deleted.
      v_explanation := CASE WHEN v_domain = 'reading' THEN
        (SELECT q.explanation FROM public.reading_questions q WHERE q.id = v_item_id)
        ELSE (SELECT i.explanation FROM public.prep_verbal_items i WHERE i.id = v_item_id)
      END;

      -- Exact match on the stored key, as the reading quiz does today.
      -- A skip never carries an answer and is never correct.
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

      -- 2) Mistake Vault capture, once per stored attempt.
      IF v_attempt = 1 AND NOT v_is_correct THEN
        -- Wrong answer or skip: re-queue the item, due now. An existing root
        -- cause is kept; only the review schedule is reset.
        INSERT INTO public.prep_mistakes (child_id, domain, item_ref_id, source)
        VALUES (p_child_id, v_domain, v_item_id, 'auto_drill')
        ON CONFLICT (child_id, domain, item_ref_id) WHERE item_ref_id IS NOT NULL
        DO UPDATE
          SET status = 'active',
              review_streak = 0,
              next_review_at = EXCLUDED.next_review_at;
      ELSIF v_attempt = 1 AND v_action = 'flagged_guess' THEN
        -- Correct guess: capture the entry once, leave an existing one alone.
        INSERT INTO public.prep_mistakes (child_id, domain, item_ref_id, source)
        VALUES (p_child_id, v_domain, v_item_id, 'auto_drill')
        ON CONFLICT (child_id, domain, item_ref_id) WHERE item_ref_id IS NOT NULL
        DO NOTHING;
      END IF;
    END LOOP;

    -- 3) Apply server-computed SRS transitions under an optimistic revision check.
    FOR v_update IN SELECT u FROM jsonb_array_elements(p_vocab_updates) AS u LOOP
      -- IS DISTINCT FROM, because a missing key yields NULL and `<>` would let it through.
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
      -- The table CHECK is the backstop; this raises a precise error before
      -- the update and keeps the whole completion transactional.
      v_shape_problem := public.prep_srs_state_problem(v_update -> 'nextState');
      IF v_shape_problem IS NOT NULL THEN
        RAISE EXCEPTION 'PREP_INPUT_INVALID: nextState.% is missing or has the wrong type', v_shape_problem
          USING ERRCODE = '22023';
      END IF;

      BEGIN
        -- The revision stored is always expectedRevision + 1, whatever
        -- nextState claims, so a stale writer can never move it backwards.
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

    -- 4) Mark the session completed. items_completed counts answered items;
    -- a skip is recorded as an attempt but not as a completed item.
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

  -- 5) Build the summary from stored attempts, so a replay returns the same
  -- numbers — and the same per-item explanations — as the call that completed
  -- the session. Each explanation is the copy stored on the attempt when it
  -- was graded; the curriculum row is not read here and nothing comes from the
  -- client payload. Explanations leave only after grading
  -- (SCEN-VERB-12 / SCEN-SESS-12).
  SELECT count(*),
         count(*) FILTER (WHERE a.is_correct),
         count(*) FILTER (WHERE a.action_state = 'skipped')
    INTO v_attempts, v_correct, v_skipped
    FROM public.prep_item_attempts a
   WHERE a.session_id = p_session_id;
  v_incorrect := v_attempts - v_correct - v_skipped;

  -- The result is the frozen nine-key aggregate summary merged with the
  -- per-attempt review array (PREP5-1). The merge runs in this order so the
  -- review payload cannot overwrite an aggregate key.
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

-- The per-attempt review array of a completed session (PREP5-1): every stored
-- attempt with the explanation copied onto it at grading time. Built from
-- prep_item_attempts alone, so a replay returns the same array even after the
-- curriculum row is edited or deleted. The explanation never comes from
-- anything a client submitted, and the answer keys never leave the database.
--
-- Order is (sequence, id): the submitted answer position, then the attempt id
-- as the tiebreaker. created_at is now() for every attempt of one transaction
-- and cannot order them. An attempt stored before the sequence column existed
-- keeps NULL, which sorts as 0: first, then by id.
--
-- Service-role only, like the completion routine: it exposes graded outcomes
-- and explanations, which only the completion path may hand to a child.
CREATE OR REPLACE FUNCTION public.prep_session_review_items(
  p_session_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(x.item ORDER BY x.sequence, x.id), '[]'::jsonb)
    FROM (
      SELECT COALESCE(a.sequence, 0) AS sequence,
             a.id,
             jsonb_build_object(
               'itemRefId', a.item_ref_id,
               'domain', a.domain,
               'isCorrect', a.is_correct,
               'actionState', a.action_state,
               'explanation', a.explanation_snapshot
             ) AS item
        FROM public.prep_item_attempts a
       WHERE a.session_id = p_session_id
    ) AS x;
$$;

-- server-only:
REVOKE EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM authenticated, anon;
GRANT EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) TO service_role;
-- Functions are executable by PUBLIC by default; close that path too.
REVOKE EXECUTE ON FUNCTION public.complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION prep_session_review_items(uuid) FROM authenticated, anon;
GRANT EXECUTE ON FUNCTION prep_session_review_items(uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.prep_session_review_items(uuid) FROM PUBLIC;

COMMIT;
