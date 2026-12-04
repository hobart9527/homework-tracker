## Context

Phase 3 closes with the parent-facing assessment layer: a Score-Band Predictor across both tracks and a Telegram Prep weekly digest. The Phase 1 parent insights already expose accuracy matrices, vocabulary mastery, WPM status and skip/guess impact; they deliberately show no predicted exam score. This change adds an explicitly labelled estimate for parents only, and a scheduled summary that reuses the existing Telegram channel.

The child-facing UI is unchanged: no score band is ever returned to or rendered for a child.

## Decisions

### Score bands are a transparent heuristic, not an equated score

`GET /api/prep/score-band?childId=...` is parent-only. Every section returns either:

- `status: "insufficient_data"` with `sampleSize` and a reason, or
- `status: "estimated"` with a `band: { low, high }`, `confidence`, `sampleSize`, and `method: "accuracy_heuristic_v1"`.

The response always carries `official: false` and a plain-language note. The heuristic is fixed and documented so a parent can see exactly what the range means:

- SSAT sections (Verbal, Quantitative, Reading): `440 + accuracy × 270`, rounded to the nearest 10, with a ±30 band clamped to 440–710. The three section bands sum into a 1320–2130 total band.
- TOEFL sections (Reading, Listening, Writing, Speaking): `accuracy × 30` or the stored rubric's overall mapped onto 0–30, with a ±3 band clamped to 0–30. Four section bands sum into a 0–120 total band.
- Accuracy comes from the same stored attempts the insights route already reads (Prep item attempts plus exam-profile reading quiz answers). Writing and Speaking use the latest stored rubric dimensions.
- Sample-size confidence: 30+ answered items is `high`, 10–29 is `medium`, 5–9 is `low`; fewer than 5 is `insufficient_data`. Rubric-based sections need 1–2 graded responses for `low`, 3+ for `medium`.
- The window is 90 days. A missing metric never becomes a zero or a fabricated band.

This is intentionally not an official concordance. It is parent-facing process feedback and is labelled as an estimate.

### Weekly digest is cron-triggered and idempotent per parent/week

`GET /api/prep/weekly-digest` requires `x-cron-secret` matching `CRON_SECRET` (timing-safe). A missing server secret is a 503; a wrong or absent header is 401. The repository does not run a scheduler; an external cron calls this endpoint weekly.

The route computes the current UTC week (Monday `week_start`), reads every parent with a non-empty `telegram_chat_id`, and their `prep_enabled` children. For each parent it:

1. Claims `(parent_id, week_start)` in `prep_weekly_digest_deliveries` with a unique constraint and status `sending`; a duplicate claim is `skipped` and no message is sent.
2. Builds one plain-text digest covering each prep child: completed sessions, item attempts, accuracy, and graded writing/speaking counts. No transcript, answer key, or another household's data is included.
3. Sends through `sendTelegramTextMessage` using the parent's `telegram_bot_token` when present, else `TELEGRAM_BOT_TOKEN`.
4. Records `sent`, `skipped` (no bot token) or `failed` (with a bounded error) on the claimed row.

A failed Telegram send is recorded honestly and is not silently retried in the same week. The ledger is service-role-only; no client grant exposes it.

### Parent dashboard extension

`PrepInsightsPanel` gains a score-band section fed by the new endpoint. It shows the estimate label, band ranges, confidence and sample size, and an explicit "insufficient data" state. The child pages and APIs do not import the score-band module.

## Risks

- A heuristic band can look more authoritative than it is; the response and UI carry `official: false` and the method name, and no child ever sees it.
- The digest sends data to an external service; only aggregate counts and accuracy are included, never essays, transcripts, or answer keys.
- External Telegram and cron behavior cannot be exercised in tests; the sender and fetch are injectable, and the live path stays `UNVERIFIABLE`.
- The weekly claim prevents duplicate sends; a crash after claim but before send leaves a `sending` row that the next run reports as already claimed rather than sending twice.

## Migration

`supabase/migrations/079_prep_weekly_digest.sql`, additive and idempotent: create the delivery ledger with RLS and service-role-only access, a unique `(parent_id, week_start)` constraint, and status/error checks. No score-band table is needed; bands are computed from existing stored data.

Rollback: drop the ledger table. No production apply in this change.
