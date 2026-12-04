-- 079_prep_weekly_digest.sql
-- Prep weekly digest delivery ledger.
--
-- Contract: openspec/changes/add-parent-score-band-and-digest (design.md,
-- "Weekly digest is cron-triggered and idempotent per parent/week").
--
-- The cron route claims one row per (parent, week_start) before sending, so a
-- repeated run cannot send a second Telegram message. A row stores only the
-- parent, the UTC week start, the delivery status, the send timestamp and a
-- bounded error string. It never stores the digest body: essays, transcripts,
-- answer keys and other household data have no column here.
--
-- Security model
--   * RLS is enabled in the creating migration.
--   * Every client privilege is revoked; anon and authenticated cannot read
--     or write the ledger.
--   * Exactly one policy admits the service role, which is the only writer.
--
-- Re-runnable: the table uses IF NOT EXISTS, constraints are guarded with
-- duplicate_object, the policy is guarded, and REVOKE is idempotent.
--
-- Rollback (DO NOT EXECUTE; reference only):
--   DROP TABLE IF EXISTS public.prep_weekly_digest_deliveries;

BEGIN;

SET LOCAL search_path = public;

-- ============================================================================
-- 1) Delivery ledger: one row per parent per UTC week
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prep_weekly_digest_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID NOT NULL REFERENCES public.parents(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending',
  sent_at TIMESTAMPTZ,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT prep_weekly_digest_deliveries_parent_week_unique
    UNIQUE (parent_id, week_start)
);

DO $$ BEGIN
  ALTER TABLE public.prep_weekly_digest_deliveries
    ADD CONSTRAINT prep_weekly_digest_deliveries_status_check
    CHECK (status IN ('sending', 'sent', 'skipped', 'failed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A failure is recorded honestly, but the ledger is not a log sink: the
-- bounded error keeps a Telegram or network message from growing the row.
DO $$ BEGIN
  ALTER TABLE public.prep_weekly_digest_deliveries
    ADD CONSTRAINT prep_weekly_digest_deliveries_error_length_check
    CHECK (error IS NULL OR char_length(error) <= 1000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_prep_weekly_digest_deliveries_week
  ON public.prep_weekly_digest_deliveries (week_start, status);

-- ============================================================================
-- 2) Grants: the ledger is service-role-only
-- ============================================================================

REVOKE ALL ON TABLE public.prep_weekly_digest_deliveries FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 3) Row-level security
-- ============================================================================

ALTER TABLE public.prep_weekly_digest_deliveries ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "Service role full access on prep weekly digest deliveries"
    ON public.prep_weekly_digest_deliveries FOR ALL
    USING (auth.role() = 'service_role')
    WITH CHECK (auth.role() = 'service_role');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMIT;
