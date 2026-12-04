# Review Record

## R0

R0: human-accept(@a7bb1ffff0b106ff951a9236a72019a0f4f53f5d)

- Round 1 (anchasi `d695dd72-c4bf-47e0-8e08-2573a5078dbe`): BLOCKED with 7 contract findings.
- Round 2 (same reviewer): BLOCKED with 2 remaining findings.
- Post-R0 fixes: completion RPC is service-role only and never accepts client-supplied SRS transitions; a correctly answered Guessing Flag is captured in the Mistake Vault as required by the brief.
- CP-1: the human accepted these two post-round fixes on 2026-12-04 instead of authorizing a third R0 round.
- Database RLS behavior remains `UNVERIFIABLE` without an approved `TEST_DATABASE_URL`; static policy checks and the gated integration test are required.

## PREP-1

- Independent review (anchasi `d695dd72-c4bf-47e0-8e08-2573a5078dbe`) on `32092c4..1db51eb`: BLOCKED with 3 findings.
  1. A household parent could mark a child's Mistake Vault entry `mastered` through `prep_reclassify_mistake`, bypassing protected review state.
  2. The SRS shape CHECK accepted missing fields, so `nextState: {}` could erase the stored schedule.
  3. Completion accepted unpublished items and let a synonym item be submitted as an analogy, creating duplicate scored attempts.
- Fixes on `3d86c82`: parent status changes rejected while root-cause edits stay allowed; the full frozen `SrsState` shape is required by a shared CHECK/RPC helper; completion requires published items and `item_type`/domain agreement, and published reading articles.
- Verification: frozen Verify without a database `170 passed | 34 skipped` and prints `UNVERIFIABLE`; with a local PGlite socket database `34 passed | 1 skipped`; `tsc --noEmit` clean.
- Re-review: `CODE REVIEW: PASS` on `3d86c829b613f2f910b344b633b1b46e56d207a0`; all three findings resolved, no fix-induced blocker. Approved Supabase/Postgres integration remains `UNVERIFIABLE`; the PGlite run is supplemental evidence.

## PREP-2

- Independent review (anchasi `99ae3bf6-d386-4769-a779-dbb303118ed3`) on `3ca891e..25fa45d`: BLOCKED with 5 findings.
  1. Daily mix never included Reading content.
  2. English dictionary fallback provider was never wired.
  3. `saveToVault=true` did not save a vocabulary card.
  4. A correctly answered Guessing Flag was excluded from the Mistake Vault.
  5. Lexicon lookup read inherited prototype properties.
- Fixes on `9a16dbd`: Reading candidates from published SSAT/TOEFL articles; bounded OpenAI-compatible fallback; session-owned `prep_save_vocab_card` save with parent rejection; `flagged_guess` always eligible; own-property lexicon lookup.
- Re-review: BLOCKED with 2 findings (Verbal-before-Reading starvation; missing provider-bound assertions).
- Fixes on `704e890`: deterministic Verbal/Reading interleaving and provider config/timeout tests.
- Final re-review: `CODE REVIEW: PASS` on `704e8903d21142662d96eafef9f4091a121a9d66`; 61 tests pass, `tsc --noEmit` clean, `worker-check` PASS.

## PREP-3

- Pre-review sync: PREP-2 was merged first, so PREP-3's branch merged integration (`e54712f`) and wired `applySuccessfulReview`/`applyFailedReview` into session completion instead of the temporary `vocabGrades` rejection; type seams were corrected to `PromiseLike` on `d5f752b`/`e8d7424`.
- Independent review (anchasi `47d1d16f-0625-4e20-80b8-3b25df61c333`) on `d19323d..e8d7424`: BLOCKED with 3 findings.
  1. `photo_ocr` imports skipped preview-token verification when the token was absent.
  2. CSV parser accepted unterminated and misplaced quotes.
  3. A `{ data: null, error: null }` import RPC result was reported as HTTP 200 `inserted:0`.
- Fixes on `7dc259b` (token required, quote errors line-numbered, malformed result 500) and `fddf1e2` (quote opened inside an unquoted field rejected; full `MistakeImportResult` shape validated).
- Final re-review: `CODE REVIEW: PASS` on `fddf1e21aa84a4e3422a1cbc65b9e02559ed6efb`; 87 tests pass, `tsc --noEmit` clean, `worker-check` PASS. Approved Supabase/Postgres integration remains `UNVERIFIABLE`; no live database was exercised.

## PREP-4

- Independent review (anchasi `d26f8d8e-621f-498b-92ca-00fb97d7e764`) on the initial branch: BLOCKED with 6 findings.
  1. Reader vocabulary save omitted `childId` and used the wrong payload keys.
  2. Legacy import called a nonexistent `/api/prep/vocab/import`.
  3. Exam generation attached `passage_profile` after generation and never validated actual output length.
  4. Quiz submit rejected an owning parent.
  5. Import rewrote and removed legacy `hw-vocabulary-v1` entries.
  6. Unknown question types were silently coerced to `detail`.
- Fixes: `/api/prep/vocab` save/import contract, profile-band prompts and output validation, child/parent quiz ownership, legacy storage preserved, unknown type identity kept.
- Re-review: BLOCKED with 2 findings (owning-parent insert still used the parent session client and failed RLS silently; a rejected import fetch aborted the loop).
- Fixes on `ac49172`: verified-parent writes through the trusted server client with explicit insert failure; per-word transport error handling.
- Final re-review: `CODE REVIEW: PASS` on `ac49172895bdf198d77fcd701e3b4602983b37b5`; 85 tests pass, `tsc --noEmit` clean, `worker-check` PASS. The branch was rebased onto current integration to restore commit provenance; content unchanged from the reviewed fixes.

## PREP-5

- Independent review (anchasi `60465313-51fd-4cba-a5d9-cbdfdbd56235`) on the initial branch: BLOCKED with 6 findings, including a P0 route collision (`(prep)/page.tsx` and `(child)/page.tsx` both resolved to `/[locale]`).
  1. Prep pages resolved to `/`, `/verbal`, etc. instead of `/prep/*`.
  2. The pacing timer never reset between items.
  3. The analogy bridge never reached `POST /api/prep/verbal`.
  4. Daily Mix/Section Block launchers ignored the returned queue, mode, and budget.
  5. Per-item explanations were absent from child feedback.
  6. Unknown `checkin_status` values crashed the banner.
- Fixes: pages moved under `(prep)/prep/`, per-item timer reset, bridge POST before options unlock, queue/mode/budget dispatch, per-attempt completion `items[]` with explanation snapshots, unknown status normalization. Contract amendments `PREP5-1` (scope + result shape) and `PREP5-2` (verbal-only Phase 1 queue execution; deferred kinds surfaced with position) were recorded before the fixes.
- Re-review rounds: BLOCKED on invalid helper SQL, incomplete queue dispatch, live-read explanations; then BLOCKED on non-verbal execution (resolved by `PREP5-2`); then BLOCKED on missing weekend queue positions.
- Final re-review: `CODE REVIEW: PASS` on `32c30ef`; 59 UI tests and 46 session/contract tests pass, `tsc --noEmit` clean, `worker-check` PASS.
- Provider evidence: migration 073 creates/reapplies and the review helper executes on PGlite; replay after curriculum edit/delete is stable. Approved Supabase/Postgres integration remains `UNVERIFIABLE`; the gated run is `36 passed | 1 skipped` with the pre-existing `050` bootstrap DEGRADED. Answer keys and explanations are returned only after grading.

## PREP-6

- Independent review (anchasi `4ea55093-b8b9-47c5-b886-02becbd9ecb8`) on the initial branch: BLOCKED with 2 code findings and 1 contract finding.
  1. E2E provisioning reused an existing child and cleanup deleted every `csv_import` mistake for that child, including pre-existing rows.
  2. The WPM group was returned as `unavailable` without an authorizing contract amendment.
  3. The parent insert referenced a nonexistent `nickname` column.
- Contract amendment `PREP6-1` (committed at `0f2055a`): Phase 1 returns WPM explicitly unavailable (`reading_duration_not_recorded`) because no stored reading duration exists; reading accuracy is scoped to exam passages with unclassified rows reported; vocabulary mastery is `intervalDays >= 21` with a lower-bound history curve. This is recorded for CP-2 acceptance.
- Fixes on `363095e`: E2E creates a dedicated child per run, aborts on a name collision, and deletes only records the run created (child/parent ids, seeded record ids, captured CSV mistake ids); `nickname` removed.
- Final re-review: `CODE REVIEW: PASS` on `363095e63e1e0a16dc0817722bf92260156878a3`; 63 tests pass, `tsc --noEmit` clean, `worker-check` PASS, Playwright discovers 20 cases. Browser execution remains `UNVERIFIABLE` without `.env.local` and a dev server.

## FINAL

- Independent audit (anchasi `11b0794d-2a82-4460-b84e-eef152549ade`) at `d51f08b`: `FINAL: BLOCKED` with 3 findings.
  1. P1 — `071_prep_studio_core_tables.sql` granted table-wide `SELECT` on `prep_verbal_items` to `authenticated`, exposing `correct_answer`/`explanation` to children.
  2. P1 — `/api/prep/sessions/complete` and `/api/prep/parent-insights` authorized service-role work from `getSession()` identity (cookie-tamperable).
  3. P2 — exam-passage wrong answers in `/api/reading/quiz/submit` never reached the Mistake Vault (SCEN-VAULT-03).
- Fix commit `01fb79b` (`fix(prep): close final audit findings`): column-level grants excluding answer keys; `getUser()` on both privileged routes; exam-only `captureReadingMistakes` with idempotent upsert and surfaced failures. Static and gated tests added for each.
- Delta re-review (`11b0794d`) at `01fb79b`: `FINAL: BLOCKED` with 1 residual P2 — `/api/reading/quiz/submit` still derived identity from `getSession()` and reached `createServiceRoleClient()` without `getUser()`; the reviewer's probe returned 200 with failed verification. Findings 1 and 3 confirmed closed; finding 2 closed on two of three sites.
- Fix commit `9e0ef49` (`fix(prep): verify quiz submit identity with getUser`): verified `getUser()` gate before grading/ownership/service-role work; all ownership checks use the verified id; regression tests cover a tampered session cookie (401, zero service-role access, zero mistakes) and a verified self-submit. `risk-scan` clean.
- Acceptance re-executed at `9e0ef49`: 92/92 rows PASS (`/tmp/prep-acceptance-final3.json`).
- Approved Supabase/Postgres execution and real-browser E2E remain `UNVERIFIABLE`; PGlite gated run is supplemental (`37 passed | 1 skipped`, pre-existing `050` bootstrap DEGRADED).
- Final delta re-review (`11b0794d`) at `090cde4`: `FINAL: PASS`. No remaining findings; the quiz-submit auth residual is closed and the docs commit changed only `review.md`.
FINAL: pass(11b0794d@ce97e1078ea25ed489781244b0603b9c5222b703)
