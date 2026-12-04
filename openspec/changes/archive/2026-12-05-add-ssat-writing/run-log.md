# Run log — add-ssat-writing

Tier 2 worker delivery. Branch `change/add-ssat-writing`, base `ef9efc7`.

## Decisions applied (defaults from the brief)

1. Three seeded published SSAT-style prompts with fixed ids.
2. 25-minute limit plus 60 seconds of grace (`1560` seconds, enforced in SQL and the route).
3. Essay text limit 12000 characters.
4. One submit endpoint serves both a new essay and a retry of a non-graded submission.
5. Writing is a standalone drill; it is not part of the Daily Mix.

## Slice verification

| Slice | Command | Result |
| :--- | :--- | :--- |
| T-01 | `npx vitest run tests/unit/prep-rls-policies.test.ts` | 95 passed (exit 0) |
| T-01 | `npx tsc --noEmit` | exit 0 |
| T-02 | `npx vitest run tests/unit/prep-writing-grader.test.ts` | 22 passed (exit 0) |
| T-03 | `npx vitest run tests/unit/prep-writing-route.test.ts tests/unit/prep-parent-insights-route.test.ts` | 16 + 26 passed (exit 0) |
| T-03 | `npx tsc --noEmit` | exit 0 |
| T-04 | `npx vitest run tests/unit/prep-writing-ui.test.ts` | 7 passed (exit 0) |
| T-04 | `npx tsc --noEmit` | exit 0 |
| T-05 | `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts` | 49 passed, 1 skipped (exit 0) |

The gated boot printed the known `DEGRADED` note for base migration
`050_add_dashboard_stats_rpc.sql` (`column ra.category_v2 does not exist`).
That base-chain gap predates this change and was reported as DEGRADED, not as a
writing failure; the 071-076 probes ran and passed.

## Full suite

`npx vitest run` → 25 failed files / 82 passed (107); 54 failed tests / 1257
passed / 49 skipped. None of the failures are Prep tests; all 54 are the
documented pre-existing failures outside Prep.

## Risk scan

`node …/paseo-pipeline/risk-scan.mjs ef9efc7 --cwd . --working-tree`

```
tierRequired=2 reviewRequired=true sources=14 scopes=3
classes: auth, concurrency, persistence
RESULT review-required
```

The risk classes come from the auth gate in the writing routes, the
conditional grading update, and migration 076. No scope expansion or new
mechanism was introduced.

## UNVERIFIABLE

- **Live LLM grading** — no provider key was used and real provider calls are
  out of scope. Tests inject `fetch`; the live request and real model output
  were not exercised.
- **Migration application to an approved Supabase/Postgres instance** — applying
  migration 076 to any database, `supabase db push`, production writes and
  deploys were explicitly not authorized. The gated run used the local PGlite
  database only.
- **Browser end-to-end / visual check** — jsdom UI tests cover timer, word
  count, rubric and failure states; no real browser session was run.

## Follow-ups

None recorded. The writing feature intentionally stays out of the Daily Mix.
