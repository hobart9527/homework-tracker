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
