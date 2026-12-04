-- 071_prep_studio_core_tables.sql
-- Prep Studio core schema: per-child Prep configuration, the five prep_* tables,
-- their row-level security, and the checked RPCs that own client mutations.
--
-- Contract: openspec/changes/add-prep-studio-phase1 (design.md, decision
-- "Child-owned rows are read-only to clients; all mutations go through checked RPCs").
--
-- Security model
--   * Every prep_* table enables row-level security in this migration.
--   * prep_vocab_cards, prep_sessions, prep_item_attempts and prep_mistakes are
--     SELECT-only for children and household parents. Writes go through
--     SECURITY DEFINER RPCs with an explicit auth.uid() check:
--       prep_save_vocab_card, prep_start_session, prep_reclassify_mistake,
--       prep_import_mistakes (here) and complete_prep_session (073, server-only).
--   * prep_verbal_items is curriculum. Children read published global items plus
--     their own household's published private items. A parent manages only the
--     private items they own. Global items are service-role only.
--   * The children Prep columns are parent-managed. Migration 061 lets a child
--     update any column of their own row, so a trigger rejects a child's write
--     to the four Prep columns.
--
-- Error protocol (SQLSTATE / message prefix), shared with 073:
--   42501 PREP_FORBIDDEN             caller is not allowed to act on that row or field
--   42501 PREP_CONFIG_FORBIDDEN      child wrote their own Prep columns
--   22023 PREP_INPUT_INVALID         malformed argument
--
-- Re-runnable: tables use IF NOT EXISTS; constraints and policies use
-- duplicate_object guards; the trigger is DROP + CREATE; functions are
-- CREATE OR REPLACE; GRANT / REVOKE are idempotent.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP FUNCTION IF EXISTS public.prep_start_session(uuid, text, text);
--   DROP FUNCTION IF EXISTS public.prep_import_mistakes(uuid, jsonb, text);
--   DROP FUNCTION IF EXISTS public.prep_reclassify_mistake(uuid, text, text);
--   DROP FUNCTION IF EXISTS public.prep_save_vocab_card(uuid, text, jsonb);
--   DROP TABLE IF EXISTS public.prep_mistakes, public.prep_item_attempts,
--     public.prep_sessions, public.prep_verbal_items, public.prep_vocab_cards;
--   DROP TRIGGER IF EXISTS trg_children_prep_config_parent_only ON public.children;
--   DROP FUNCTION IF EXISTS public.reject_child_prep_config_update();
--   ALTER TABLE public.children
--     DROP CONSTRAINT IF EXISTS children_prep_tracks_check,
--     DROP CONSTRAINT IF EXISTS children_prep_daily_minutes_check,
--     DROP CONSTRAINT IF EXISTS children_prep_weekend_minutes_check,
--     DROP COLUMN IF EXISTS prep_enabled, prep_tracks,
--       prep_daily_minutes, prep_weekend_minutes;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) children: per-child Prep activation and pacing quotas (parent-managed)
-- ============================================================================

ALTER TABLE public.children
  ADD COLUMN IF NOT EXISTS prep_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS prep_tracks TEXT[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS prep_daily_minutes INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS prep_weekend_minutes INTEGER;

-- Allowed tracks are a subset of ssat, toefl.
DO $$ BEGIN
  ALTER TABLE public.children
    ADD CONSTRAINT children_prep_tracks_check
    CHECK (prep_tracks <@ ARRAY['ssat', 'toefl']::text[]);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Weekday Adaptive Daily Mix target.
DO $$ BEGIN
  ALTER TABLE public.children
    ADD CONSTRAINT children_prep_daily_minutes_check
    CHECK (prep_daily_minutes BETWEEN 30 AND 35);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Optional weekend Section Block target.
DO $$ BEGIN
  ALTER TABLE public.children
    ADD CONSTRAINT children_prep_weekend_minutes_check
    CHECK (prep_weekend_minutes IS NULL OR prep_weekend_minutes BETWEEN 40 AND 60);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A child may update their own row (061) but never their Prep settings.
CREATE OR REPLACE FUNCTION public.reject_child_prep_config_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.uid() = OLD.id THEN
    RAISE EXCEPTION 'PREP_CONFIG_FORBIDDEN: Prep settings are managed by the parent'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_children_prep_config_parent_only ON public.children;
CREATE TRIGGER trg_children_prep_config_parent_only
  BEFORE UPDATE OF prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes
  ON public.children
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_child_prep_config_update();

-- ============================================================================
-- 2) prep_vocab_cards: child-owned SRS vocabulary (English only in Phase 1)
-- ============================================================================

-- srs_state keys mirror SrsState in src/lib/prep/contracts.ts. A new card is
-- due immediately. complete_prep_session (073) is the only writer after insert.
CREATE TABLE IF NOT EXISTS public.prep_vocab_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  word TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  phonetic TEXT,
  definition_en TEXT,
  definition_zh TEXT,
  roots_affixes JSONB,
  synonyms TEXT[] NOT NULL DEFAULT '{}'::text[],
  antonyms TEXT[] NOT NULL DEFAULT '{}'::text[],
  vocab_tier TEXT NOT NULL DEFAULT 'tier_2',
  source_article_id UUID REFERENCES public.reading_articles(id) ON DELETE SET NULL,
  context_sentence TEXT,
  srs_state JSONB NOT NULL DEFAULT jsonb_build_object(
    'schemaVersion', 1,
    'revision', 0,
    'intervalDays', 0,
    'ease', 2.5,
    'reps', 0,
    'lapses', 0,
    'dueAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastReviewedAt', NULL
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(child_id, word)
);

DO $$ BEGIN
  ALTER TABLE public.prep_vocab_cards
    ADD CONSTRAINT prep_vocab_cards_language_check
    CHECK (language IN ('en'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_vocab_cards
    ADD CONSTRAINT prep_vocab_cards_vocab_tier_check
    CHECK (vocab_tier IN ('tier_1', 'tier_2', 'tier_3'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The one owner of the SrsState shape from src/lib/prep/contracts.ts. Returns
-- NULL for a complete state, otherwise the first key that is missing or has
-- the wrong JSON type. The table CHECK and complete_prep_session both call
-- this, so they can never disagree. Every comparison is fail-closed: a missing
-- key yields NULL, and NULL never IS DISTINCT FROM the expected type.
CREATE OR REPLACE FUNCTION public.prep_srs_state_problem(p_state jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_key text;
BEGIN
  IF jsonb_typeof(p_state) IS DISTINCT FROM 'object' THEN
    RETURN 'object';
  END IF;
  IF (p_state -> 'schemaVersion') IS DISTINCT FROM '1'::jsonb THEN
    RETURN 'schemaVersion';
  END IF;
  FOREACH v_key IN ARRAY ARRAY['revision', 'intervalDays', 'ease', 'reps', 'lapses'] LOOP
    IF jsonb_typeof(p_state -> v_key) IS DISTINCT FROM 'number' THEN
      RETURN v_key;
    END IF;
  END LOOP;
  IF jsonb_typeof(p_state -> 'dueAt') IS DISTINCT FROM 'string' THEN
    RETURN 'dueAt';
  END IF;
  IF (p_state -> 'lastReviewedAt') IS DISTINCT FROM 'null'::jsonb
     AND jsonb_typeof(p_state -> 'lastReviewedAt') IS DISTINCT FROM 'string' THEN
    RETURN 'lastReviewedAt';
  END IF;
  RETURN NULL;
END;
$$;
-- Left executable by default: the table CHECK calls it under whichever role
-- writes the row, and it takes nothing but the value it checks.

-- Dropped first so that re-applying upgrades databases created by the weaker
-- revision of this CHECK.
ALTER TABLE public.prep_vocab_cards
  DROP CONSTRAINT IF EXISTS prep_vocab_cards_srs_state_check;

ALTER TABLE public.prep_vocab_cards
  ADD CONSTRAINT prep_vocab_cards_srs_state_check
  CHECK (public.prep_srs_state_problem(srs_state) IS NULL);

CREATE INDEX IF NOT EXISTS idx_prep_vocab_cards_child_due
  ON public.prep_vocab_cards (child_id, ((srs_state ->> 'dueAt')));

-- ============================================================================
-- 3) prep_verbal_items: SSAT synonym / analogy curriculum
-- ============================================================================

-- parent_id is NULL for shared global items (service-role only) and set for
-- household-private items owned by that parent.
CREATE TABLE IF NOT EXISTS public.prep_verbal_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type TEXT NOT NULL,
  item_type TEXT NOT NULL,
  difficulty_level TEXT NOT NULL,
  stem TEXT NOT NULL,
  bridge_type TEXT,
  bridge_sentence TEXT,
  options JSONB NOT NULL,
  correct_answer TEXT NOT NULL,
  explanation TEXT,
  vocab_tier TEXT NOT NULL DEFAULT 'tier_2',
  status TEXT NOT NULL DEFAULT 'draft',
  parent_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_source_type_check
    CHECK (source_type IN ('ai_generated', 'lexicon_derived', 'parent_imported'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_item_type_check
    CHECK (item_type IN ('synonym', 'analogy'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_difficulty_level_check
    CHECK (difficulty_level IN ('ssat_middle', 'ssat_upper'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_options_check
    CHECK (jsonb_typeof(options) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_vocab_tier_check
    CHECK (vocab_tier IN ('tier_2', 'tier_3'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_verbal_items
    ADD CONSTRAINT prep_verbal_items_status_check
    CHECK (status IN ('draft', 'published', 'archived'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_verbal_items_published
  ON public.prep_verbal_items (item_type, difficulty_level)
  WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_prep_verbal_items_parent
  ON public.prep_verbal_items (parent_id)
  WHERE parent_id IS NOT NULL;

-- ============================================================================
-- 4) prep_sessions, prep_item_attempts, prep_mistakes
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  session_mode TEXT NOT NULL,
  prep_track TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  duration_seconds INTEGER,
  items_completed INTEGER NOT NULL DEFAULT 0,
  checkin_status TEXT,
  check_in_id UUID REFERENCES public.check_ins(id) ON DELETE SET NULL
);

DO $$ BEGIN
  ALTER TABLE public.prep_sessions
    ADD CONSTRAINT prep_sessions_session_mode_check
    CHECK (session_mode IN ('daily_mix', 'section_block'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_sessions
    ADD CONSTRAINT prep_sessions_prep_track_check
    CHECK (prep_track IN ('ssat', 'toefl', 'mixed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_sessions
    ADD CONSTRAINT prep_sessions_duration_seconds_check
    CHECK (duration_seconds IS NULL OR duration_seconds >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_sessions
    ADD CONSTRAINT prep_sessions_items_completed_check
    CHECK (items_completed >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- NULL until the completion handler records its Auto Check-in outcome.
DO $$ BEGIN
  ALTER TABLE public.prep_sessions
    ADD CONSTRAINT prep_sessions_checkin_status_check
    CHECK (checkin_status IS NULL OR checkin_status IN ('created', 'deduped', 'skipped', 'failed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_sessions_child_started
  ON public.prep_sessions (child_id, started_at DESC);

-- item_ref_id is polymorphic on purpose: prep_verbal_items.id for the verbal
-- domains, reading_questions.id for reading. There is no foreign key, so
-- complete_prep_session resolves and grades every reference itself.
CREATE TABLE IF NOT EXISTS public.prep_item_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES public.prep_sessions(id) ON DELETE CASCADE,
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  item_ref_id UUID NOT NULL,
  selected_answer TEXT,
  is_correct BOOLEAN NOT NULL DEFAULT false,
  action_state TEXT NOT NULL DEFAULT 'answered',
  time_spent_ms INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(session_id, domain, item_ref_id)
);

DO $$ BEGIN
  ALTER TABLE public.prep_item_attempts
    ADD CONSTRAINT prep_item_attempts_domain_check
    CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_item_attempts
    ADD CONSTRAINT prep_item_attempts_action_state_check
    CHECK (action_state IN ('answered', 'skipped', 'flagged_guess'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_item_attempts
    ADD CONSTRAINT prep_item_attempts_time_spent_ms_check
    CHECK (time_spent_ms >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_item_attempts_child_domain
  ON public.prep_item_attempts (child_id, domain);

-- Mistake Vault. item_ref_id is NULL for photo-OCR and CSV imports, which
-- carry the problem in custom_snapshot instead.
CREATE TABLE IF NOT EXISTS public.prep_mistakes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id UUID NOT NULL REFERENCES public.children(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  item_ref_id UUID,
  custom_snapshot JSONB,
  root_cause TEXT NOT NULL DEFAULT 'unclassified',
  status TEXT NOT NULL DEFAULT 'active',
  next_review_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  review_streak INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'auto_drill',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_domain_check
    CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_root_cause_check
    CHECK (root_cause IN (
      'unknown_vocab', 'bridge_misread', 'inference_gap', 'careless',
      'pacing_timeout', 'unclassified'
    ));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_status_check
    CHECK (status IN ('active', 'mastered'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_review_streak_check
    CHECK (review_streak >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_source_check
    CHECK (source IN ('auto_drill', 'photo_ocr', 'csv_import'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.prep_mistakes
    ADD CONSTRAINT prep_mistakes_item_or_snapshot_check
    CHECK (item_ref_id IS NOT NULL OR custom_snapshot IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Upsert key for automatic capture: one entry per child, domain and item.
-- The predicate leaves imported snapshots (item_ref_id NULL) outside the key,
-- because the same problem may be imported more than once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_prep_mistakes_child_domain_item
  ON public.prep_mistakes (child_id, domain, item_ref_id)
  WHERE item_ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_prep_mistakes_due_review
  ON public.prep_mistakes (child_id, next_review_at)
  WHERE status = 'active';

-- ============================================================================
-- 5) Grants: child-owned rows are read-only for clients
-- ============================================================================

-- Supabase grants table access to the API roles by default privileges. The
-- Prep tables narrow that here: nothing for anon or PUBLIC, SELECT only for
-- authenticated. Service-role maintenance keeps its default access and
-- bypasses RLS as it does for every other table.

REVOKE ALL ON TABLE public.prep_vocab_cards FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.prep_vocab_cards TO authenticated;

REVOKE ALL ON TABLE public.prep_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.prep_sessions TO authenticated;

REVOKE ALL ON TABLE public.prep_item_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.prep_item_attempts TO authenticated;

REVOKE ALL ON TABLE public.prep_mistakes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.prep_mistakes TO authenticated;

-- prep_verbal_items also allows parent DML on their own private rows; the
-- policies below keep that to rows the parent owns.
-- SELECT is column-level: correct_answer and explanation are graded
-- server-side (complete_prep_session runs as the service role) and must never
-- be readable straight from the table, bypassing /api/prep/verbal's safe
-- projection. Parents keep table-wide INSERT/UPDATE/DELETE for managing
-- their own items; none of that needs to read the answer columns back.
REVOKE ALL ON TABLE public.prep_verbal_items FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, source_type, item_type, difficulty_level, stem, bridge_type, bridge_sentence, options, vocab_tier, status, parent_id, created_at) ON TABLE public.prep_verbal_items TO authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.prep_verbal_items TO authenticated;

-- ============================================================================
-- 6) Row-level security
-- ============================================================================

ALTER TABLE public.prep_vocab_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_verbal_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_item_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prep_mistakes ENABLE ROW LEVEL SECURITY;

-- prep_vocab_cards -----------------------------------------------------------

DO $$ BEGIN
  CREATE POLICY "Child can view own prep vocab cards"
    ON public.prep_vocab_cards FOR SELECT
    USING (
      child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent can view children prep vocab cards"
    ON public.prep_vocab_cards FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep vocab cards"
    ON public.prep_vocab_cards FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- prep_sessions --------------------------------------------------------------

DO $$ BEGIN
  CREATE POLICY "Child can view own prep sessions"
    ON public.prep_sessions FOR SELECT
    USING (
      child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent can view children prep sessions"
    ON public.prep_sessions FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep sessions"
    ON public.prep_sessions FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- prep_item_attempts ---------------------------------------------------------

DO $$ BEGIN
  CREATE POLICY "Child can view own prep item attempts"
    ON public.prep_item_attempts FOR SELECT
    USING (
      child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent can view children prep item attempts"
    ON public.prep_item_attempts FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep item attempts"
    ON public.prep_item_attempts FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- prep_mistakes --------------------------------------------------------------

DO $$ BEGIN
  CREATE POLICY "Child can view own prep mistakes"
    ON public.prep_mistakes FOR SELECT
    USING (
      child_id IN (SELECT id FROM public.children WHERE auth.uid() = id)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Parent can view children prep mistakes"
    ON public.prep_mistakes FOR SELECT
    USING (
      child_id IN (
        SELECT id FROM public.children
        WHERE parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep mistakes"
    ON public.prep_mistakes FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- prep_verbal_items ----------------------------------------------------------

-- Children read published global items plus published items imported by their
-- own household. Draft and archived items never reach a child.
DO $$ BEGIN
  CREATE POLICY "Child can read published prep verbal items"
    ON public.prep_verbal_items FOR SELECT
    USING (
      status = 'published'
      AND (
        parent_id IS NULL
        OR parent_id IN (
          SELECT parent_id FROM public.children WHERE id = auth.uid()
        )
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A parent manages only the private items they own, so shared global items
-- cannot be edited or deleted by a parent. The owner must be a parent account:
-- a child is an auth user too, and must not become the owner of a private item.
DO $$ BEGIN
  CREATE POLICY "Parent can manage own private prep verbal items"
    ON public.prep_verbal_items FOR ALL
    USING (parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id))
    WITH CHECK (parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep verbal items"
    ON public.prep_verbal_items FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 7) Checked RPCs: the only client-reachable write paths
-- ============================================================================

-- Upserts one card per (child, word). A re-save refreshes the dictionary
-- fields that are present and leaves srs_state untouched, so the schedule is
-- never reset by a dictionary lookup.
CREATE OR REPLACE FUNCTION public.prep_save_vocab_card(
  p_child_id uuid,
  p_word text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_word text;
  v_tier text;
  v_article_id uuid;
  v_synonyms text[];
  v_antonyms text[];
  v_card public.prep_vocab_cards%ROWTYPE;
BEGIN
  -- Child-only: the caller must be the child that will own the card.
  IF p_child_id IS NULL
     OR auth.uid() IS DISTINCT FROM p_child_id
     OR NOT EXISTS (SELECT 1 FROM public.children c WHERE c.id = p_child_id) THEN
    RAISE EXCEPTION 'PREP_FORBIDDEN: only the owning child can save a vocabulary card'
      USING ERRCODE = '42501';
  END IF;

  IF p_payload IS NULL THEN
    p_payload := '{}'::jsonb;
  END IF;
  IF jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  -- srs_state has a single writer after insert: complete_prep_session (073).
  IF p_payload ? 'srsState' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: srsState is managed by session completion' USING ERRCODE = '22023';
  END IF;

  v_word := lower(btrim(p_word));
  IF v_word IS NULL OR v_word = '' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: word is required' USING ERRCODE = '22023';
  END IF;

  v_tier := COALESCE(p_payload ->> 'vocabTier', 'tier_2');
  IF v_tier NOT IN ('tier_1', 'tier_2', 'tier_3') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: vocabTier must be tier_1, tier_2, or tier_3' USING ERRCODE = '22023';
  END IF;

  -- Absent and null fields stay NULL, so that a re-save keeps the stored value.
  IF jsonb_typeof(p_payload -> 'synonyms') IS NOT NULL
     AND jsonb_typeof(p_payload -> 'synonyms') NOT IN ('array', 'null') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: synonyms must be an array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_payload -> 'antonyms') IS NOT NULL
     AND jsonb_typeof(p_payload -> 'antonyms') NOT IN ('array', 'null') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: antonyms must be an array' USING ERRCODE = '22023';
  END IF;
  v_synonyms := CASE
    WHEN jsonb_typeof(p_payload -> 'synonyms') = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(p_payload -> 'synonyms'))
  END;
  v_antonyms := CASE
    WHEN jsonb_typeof(p_payload -> 'antonyms') = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(p_payload -> 'antonyms'))
  END;
  v_article_id := nullif(p_payload ->> 'sourceArticleId', '');
  IF v_article_id IS NOT NULL THEN
    BEGIN
      v_article_id := v_article_id::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'PREP_INPUT_INVALID: sourceArticleId must be a UUID' USING ERRCODE = '22023';
    END;
  END IF;

  BEGIN
    INSERT INTO public.prep_vocab_cards AS card (
      child_id, word, phonetic, definition_en, definition_zh, roots_affixes,
      synonyms, antonyms, vocab_tier, source_article_id, context_sentence
    )
    VALUES (
      p_child_id,
      v_word,
      nullif(p_payload ->> 'phonetic', ''),
      nullif(p_payload ->> 'definitionEn', ''),
      nullif(p_payload ->> 'definitionZh', ''),
      nullif(p_payload -> 'rootsAffixes', 'null'::jsonb),
      COALESCE(v_synonyms, '{}'::text[]),
      COALESCE(v_antonyms, '{}'::text[]),
      v_tier,
      v_article_id,
      nullif(p_payload ->> 'contextSentence', '')
    )
    ON CONFLICT (child_id, word) DO UPDATE
      SET phonetic = COALESCE(EXCLUDED.phonetic, card.phonetic),
          definition_en = COALESCE(EXCLUDED.definition_en, card.definition_en),
          definition_zh = COALESCE(EXCLUDED.definition_zh, card.definition_zh),
          roots_affixes = COALESCE(EXCLUDED.roots_affixes, card.roots_affixes),
          synonyms = CASE
            WHEN jsonb_typeof(p_payload -> 'synonyms') = 'array' THEN EXCLUDED.synonyms
            ELSE card.synonyms
          END,
          antonyms = CASE
            WHEN jsonb_typeof(p_payload -> 'antonyms') = 'array' THEN EXCLUDED.antonyms
            ELSE card.antonyms
          END,
          vocab_tier = CASE
            WHEN p_payload ? 'vocabTier' THEN EXCLUDED.vocab_tier
            ELSE card.vocab_tier
          END,
          source_article_id = COALESCE(EXCLUDED.source_article_id, card.source_article_id),
          context_sentence = COALESCE(EXCLUDED.context_sentence, card.context_sentence)
    RETURNING * INTO v_card;
    -- srs_state is deliberately absent from SET: a re-save preserves the schedule.
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: sourceArticleId does not match a reading article'
      USING ERRCODE = '22023';
  END;

  RETURN to_jsonb(v_card);
END;
$$;

REVOKE ALL ON FUNCTION public.prep_save_vocab_card(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prep_save_vocab_card(uuid, text, jsonb) TO authenticated;

-- A child starts their own session. complete_prep_session (073) owns every
-- later write to the session row, apart from the check-in fields that the
-- completion handler records with the service role.
CREATE OR REPLACE FUNCTION public.prep_start_session(
  p_child_id uuid,
  p_session_mode text,
  p_prep_track text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session public.prep_sessions%ROWTYPE;
BEGIN
  -- Child-only: the caller must be the child the session belongs to.
  IF p_child_id IS NULL
     OR auth.uid() IS DISTINCT FROM p_child_id
     OR NOT EXISTS (SELECT 1 FROM public.children c WHERE c.id = p_child_id) THEN
    RAISE EXCEPTION 'PREP_FORBIDDEN: only the child can start their own Prep session'
      USING ERRCODE = '42501';
  END IF;

  IF p_session_mode IS NULL OR p_session_mode NOT IN ('daily_mix', 'section_block') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_session_mode must be daily_mix or section_block'
      USING ERRCODE = '22023';
  END IF;
  IF p_prep_track IS NULL OR p_prep_track NOT IN ('ssat', 'toefl', 'mixed') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_prep_track must be ssat, toefl, or mixed'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.prep_sessions (child_id, session_mode, prep_track)
  VALUES (p_child_id, p_session_mode, p_prep_track)
  RETURNING * INTO v_session;

  RETURN to_jsonb(v_session);
END;
$$;

REVOKE ALL ON FUNCTION public.prep_start_session(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prep_start_session(uuid, text, text) TO authenticated;

-- A child sets the root cause and status of their own entry. A household
-- parent may set the root cause only; mastery status and queue eligibility are
-- review state, so a parent status change is rejected. Review scheduling fields
-- (next_review_at, review_streak) are never writable here either.
-- Pass NULL to keep the current value of either field.
CREATE OR REPLACE FUNCTION public.prep_reclassify_mistake(
  p_mistake_id uuid,
  p_root_cause text,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row jsonb;
BEGIN
  IF p_mistake_id IS NULL THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_mistake_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_root_cause IS NOT NULL
     AND p_root_cause NOT IN (
       'unknown_vocab', 'bridge_misread', 'inference_gap', 'careless',
       'pacing_timeout', 'unclassified'
     ) THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_root_cause is not a supported root cause'
      USING ERRCODE = '22023';
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'mastered') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_status must be active or mastered'
      USING ERRCODE = '22023';
  END IF;
  -- Review state belongs to the child. A parent may correct the root cause,
  -- but mastery status and queue eligibility are not parent-editable.
  IF p_status IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.prep_mistakes m
        WHERE m.id = p_mistake_id AND m.child_id = auth.uid()
     ) THEN
    RAISE EXCEPTION 'PREP_FORBIDDEN: only the owning child can change review status'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.prep_mistakes AS m
     SET root_cause = COALESCE(p_root_cause, m.root_cause),
         status = COALESCE(p_status, m.status)
   WHERE m.id = p_mistake_id
     AND (
       m.child_id = auth.uid()
       OR m.child_id IN (
         SELECT c.id FROM public.children c
         WHERE c.parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
       )
     )
  RETURNING to_jsonb(m) INTO v_row;

  -- Same outcome for a missing row and a row the caller does not own.
  IF v_row IS NULL THEN
    RAISE EXCEPTION 'PREP_FORBIDDEN: only the owning child or household parent can reclassify a mistake'
      USING ERRCODE = '42501';
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.prep_reclassify_mistake(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prep_reclassify_mistake(uuid, text, text) TO authenticated;

-- A parent imports household-private problems for one of their children.
-- Each row is validated on its own: valid rows are inserted and invalid rows
-- are reported by index with a reason, so a batch never fails as a whole.
-- Imported entries start active and due immediately; review scheduling is
-- never caller-supplied.
CREATE OR REPLACE FUNCTION public.prep_import_mistakes(
  p_child_id uuid,
  p_items jsonb,
  p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item jsonb;
  v_index integer;
  v_reason text;
  v_domain text;
  v_root_cause text;
  v_inserted integer := 0;
  v_errors jsonb := '[]'::jsonb;
BEGIN
  -- Parent-only: the caller must be in the household of p_child_id.
  IF p_child_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.children c
       WHERE c.id = p_child_id
         AND c.parent_id IN (SELECT id FROM public.parents WHERE auth.uid() = id)
     ) THEN
    RAISE EXCEPTION 'PREP_FORBIDDEN: only a parent in the household can import mistakes'
      USING ERRCODE = '42501';
  END IF;

  IF p_source IS NULL OR p_source NOT IN ('csv_import', 'photo_ocr') THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_source must be csv_import or photo_ocr'
      USING ERRCODE = '22023';
  END IF;
  IF p_items IS NULL THEN
    p_items := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: p_items must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) > 500 THEN
    RAISE EXCEPTION 'PREP_INPUT_INVALID: at most 500 items can be imported at once'
      USING ERRCODE = '22023';
  END IF;

  FOR v_index IN 0 .. jsonb_array_length(p_items) - 1 LOOP
    v_item := p_items -> v_index;
    v_reason := NULL;
    v_domain := v_item ->> 'domain';
    v_root_cause := COALESCE(v_item ->> 'rootCause', 'unclassified');

    IF jsonb_typeof(v_item) <> 'object' THEN
      v_reason := 'item must be a JSON object';
    ELSIF v_domain IS NULL
       OR v_domain NOT IN ('verbal_synonym', 'verbal_analogy', 'reading') THEN
      v_reason := 'domain must be verbal_synonym, verbal_analogy, or reading';
    ELSIF v_root_cause NOT IN (
      'unknown_vocab', 'bridge_misread', 'inference_gap', 'careless',
      'pacing_timeout', 'unclassified'
    ) THEN
      v_reason := 'rootCause is not a supported root cause';
    -- IS DISTINCT FROM, because a missing key yields NULL and `<>` would let it through.
    ELSIF jsonb_typeof(v_item -> 'customSnapshot') IS DISTINCT FROM 'object' THEN
      v_reason := 'customSnapshot must be a JSON object';
    END IF;

    IF v_reason IS NULL THEN
      INSERT INTO public.prep_mistakes (
        child_id, domain, item_ref_id, custom_snapshot, root_cause,
        status, next_review_at, review_streak, source
      )
      VALUES (
        p_child_id, v_domain, NULL, v_item -> 'customSnapshot', v_root_cause,
        'active', now(), 0, p_source
      );
      v_inserted := v_inserted + 1;
    ELSE
      v_errors := v_errors || jsonb_build_object('index', v_index, 'reason', v_reason);
    END IF;
  END LOOP;

  RETURN jsonb_build_object('inserted', v_inserted, 'errors', v_errors);
END;
$$;

REVOKE ALL ON FUNCTION public.prep_import_mistakes(uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prep_import_mistakes(uuid, jsonb, text) TO authenticated;

COMMIT;
