# Run log — add-toefl-listening-lab

Tier 2 (`paseo-tier2`), base `6924b16d6eff0944751ef5712a39a269563c837c`.

## Slice verification

| Slice | Command | Result |
| :--- | :--- | :--- |
| T-01 | `npx vitest run tests/unit/prep-listening-completion.test.ts tests/unit/prep-rls-policies.test.ts` | 94 passed |
| T-01 | `npx tsc --noEmit` | exit 0 |
| T-02 | `npx vitest run tests/unit/prep-listening-tts.test.ts` | 8 passed |
| T-03 | `npx vitest run tests/unit/prep-listening-route.test.ts tests/unit/prep-daily-mix.test.ts tests/unit/prep-parent-insights-route.test.ts` | 61 passed |
| T-04 | `npx vitest run tests/unit/prep-listening-ui.test.ts` | 6 passed |
| T-04 | `npx vitest run tests/unit/prep-contracts.test.ts` | frozen contract v3 matches |
| T-05 | `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54329/postgres npx vitest run tests/integration/prep-rls.test.ts` | 46 passed, 1 skipped |
| All | `npx tsc --noEmit` | exit 0 |
| All | `npx vitest run` | 1195 passed, 54 failed (documented pre-existing, none in Prep), 46 skipped |
| All | `risk-scan.mjs 6924b16…` | `review-required` (auth, concurrency, persistence; oracle: integration assertions modified) |

## Pending decisions recorded

- Seeded lecture count: 2 (`science-of-sleep`, `how-cities-cool-themselves`).
- English voice: `en-US-JennyNeural`, neutral rate.
- Lecture speech: 100 s and 105 s (60–120 s band).
- Two-play limit enforced client-side in `/prep/listening`.
- Audio retention/cleanup: out of scope; same bucket and upsert behavior as reading audio.

## UNVERIFIABLE

- Real Azure Speech synthesis (network + key) was not executed; tests mock `fetch`.
- The approved Supabase/Postgres apply of migration 075 outside the PGlite probe database was not executed. `supabase db push` and production writes are not authorized.
- Independent risk review was not run by the worker; `risk-scan` reports `review-required`, and the orchestrator owns the independent review.

## Notes

- The frozen TypeScript contract moved to design.md v3: `PrepDomain` gains `listening`; everything else unchanged.
- `tests/integration/prep-rls.test.ts` now applies 075 and resets the seeded lectures to their draft, audio-free state at fixture time.
- `audio_unavailable` responses are HTTP 200 with an explicit `status`; the drill never receives `script`, `correct_answer`, `explanation`, or `audio_path`.

## Review fix (claimed preparation, SCEN-LIST-22/23/24)

Contract amended at `8df6da4`. Preparation now takes an atomic database claim:

- Migration 075 status CHECK gains `preparing` (`draft → preparing → published`, or `preparing → audio_unavailable`); RLS stays published-only.
- Claim: `UPDATE ... SET status='preparing' WHERE id=? AND audio_url IS NULL AND status IN ('draft','audio_unavailable') RETURNING ...`.
- Loser: polls briefly for the winner; `published` returns the stored URL/questions, a still-held claim returns an explicit HTTP 200 `preparing`, and a retryable row lets it claim once more.
- Success publish and failure transition are both guarded by `status='preparing'`.
- `audio_unavailable` is retryable, so a restored key or network recovers on a later request.

| Check | Command | Result |
| :--- | :--- | :--- |
| Lifecycle units | `npx vitest run tests/unit/prep-listening-route.test.ts tests/unit/prep-listening-completion.test.ts tests/unit/prep-rls-policies.test.ts` | 119 passed |
| Typecheck | `npx tsc --noEmit` | exit 0 |
| Gated probes | `TEST_DATABASE_URL=… npx vitest run tests/integration/prep-rls.test.ts` | 46 passed, 1 skipped |
| Full suite | `npx vitest run` | 1199 passed, 54 pre-existing failures (none in Prep), 46 skipped |
| Risk scan | `risk-scan.mjs 8df6da4 …` | `review-required` (persistence) |

New tests: concurrent prepares run one synthesis/upload and return the same URL; a slow failure cannot overwrite a published row; `audio_unavailable` recovers when the key returns.
