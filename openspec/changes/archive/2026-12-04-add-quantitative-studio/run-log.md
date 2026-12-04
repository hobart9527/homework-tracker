# Run log — add-quantitative-studio

Tier 2 serial implementation on `change/add-quantitative-studio`, base `2ec602c86e14930c17bf31580531e999975ef55c`.

## Slices

| Task | Commit | Result |
| --- | --- | --- |
| T-01 schema, deterministic engine, grading branch | `8129e5a` lineage | Local commit; template + completion tests pass |
| T-02 server routes and Daily Mix | `3e5ca2f` lineage | Local commit; route, mix, check-in and insights tests pass |
| T-03 child drill UI and entry | `bc92df1` lineage | Local commit; timer, Skip/Flag, no-calculator tests pass |
| T-04 gated integration and close-out | this commit | Static + gated RLS probes pass |

## Decisions applied (defaults, no contract change)

- Default item count is 10 per request; the drill asks for 5.
- Every item has four options.
- The server chooses the seed unless a caller supplies one; tests pass explicit seeds for determinism.
- Quantitative candidates in Daily Mix are SSAT-only.
- Item retention/expiry is out of scope.

## Review fixes (tip `631db4e` amendment)

- `trap_types` is no longer granted to `authenticated`; static and gated probes assert the denial, and the route response stays safe-field-only.
- `POST /api/prep/quantitative` accepts `itemIds` / `mistakeIds`, resolves due quantitative mistakes first, keeps plan order, dedupes and skips unpublished rows.
- `/prep/quantitative` consumes `readPlan()` through `buildQuantitativeQueue`; a fresh listing is requested only when the plan is absent or resolves empty.
- The `/prep` quantitative launch writes the fitted plan when the mix has quantitative or mistake content.

## Verification

- `npx tsc --noEmit` — exit 0.
- `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts tests/unit/prep-rls-policies.test.ts` — 116 passed, 1 skipped (the unset-URL guard), exit 0.
- Full `npx vitest run` — 1135 passed, 54 failed, 41 skipped; no Prep test fails, consistent with the documented pre-existing failures outside Prep.
- `risk-scan.mjs 631db4e --working-tree` — `tierRequired=2 reviewRequired=true`, class `persistence`; RESULT `review-required`.

## Unverifiable

- Approved Supabase/Postgres was not available and was not touched. The PGlite database at `127.0.0.1:54329` is supplemental evidence only.
- Migration 074 was applied only to that disposable PGlite database by the gated test harness; it was not applied to any approved database.
- No `git push`, merge, deploy, or production write was performed.
