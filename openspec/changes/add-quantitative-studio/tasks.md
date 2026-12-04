# Tasks — add-quantitative-studio

Tier 2 change. One write scope; implement in the change worktree, verify, then close with `tier2-verify`.

## 1. Migration and schema

- [ ] 1.1 Create `supabase/migrations/074_quantitative_studio.sql`: `prep_quantitative_items` table with `UNIQUE(template_id, seed, domain, difficulty)`, RLS, published-only select policy, safe column grants, service-role-only writes.
- [ ] 1.2 Extend `prep_item_attempts_domain_check` and `prep_mistakes_domain_check` to include `quantitative` (idempotent drop/add).
- [ ] 1.3 Replace `complete_prep_session` with a quantitative grading branch reading `prep_quantitative_items`; keep existing branches, net-score rule, idempotency, and service-role-only execute.
- [ ] 1.4 Extend `src/lib/supabase/types.ts` with the new table shape.

## 2. Deterministic engine

- [ ] 2.1 `src/lib/prep/quantitative/` registry with at least one template per domain (`arithmetic`, `algebra`, `geometry`, `data_probability`, `word_problem`) per difficulty (`ssat_middle`, `ssat_upper`).
- [ ] 2.2 Seeded generation returns stem, four distinct options, computed answer, explanation, and trap types; numeric dedupe prevents a distractor equaling the answer.
- [ ] 2.3 Typed errors for unknown template/domain/difficulty; no writes on failure.

## 3. Server integration

- [ ] 3.1 `POST /api/prep/quantitative`: `getUser()` verification, child/parent ownership, `prep_enabled` + `ssat` gate, service-role generation with conflict re-select, safe projection only.
- [ ] 3.2 `src/lib/prep/contracts.ts` and `src/lib/prep/session.ts`: add `quantitative` to `PrepDomain` and payload validation.
- [ ] 3.3 `src/lib/prep/daily-mix.ts`: quantitative candidates for `ssat` children; skip for `toefl`-only; due quantitative mistakes first.
- [ ] 3.4 `src/app/api/prep/parent-insights/route.ts`: per-domain quantitative accuracy group.

## 4. Child UI

- [ ] 4.1 `/prep/quantitative` drill page and client component under `(prep)/prep/`.
- [ ] 4.2 Per-item timer reset, Skip, Guessing Flag, post-submit explanation, no calculator, no predicted score.
- [ ] 4.3 Entry from `/prep` when the `ssat` track is enabled.

## 5. Verification

- [ ] 5.1 Unit: templates, route, completion, daily mix, UI, parent insights.
- [ ] 5.2 Gated integration (`TEST_DATABASE_URL`): RLS denial of answer columns and writes, idempotent generation, quantitative grading and replay.
- [ ] 5.3 `npx tsc --noEmit`, `risk-scan`, full suite with the documented pre-existing failures unchanged.
- [ ] 5.4 Record `UNVERIFIABLE` items honestly (approved Supabase/Postgres, browser E2E) and close with `tier2-verify`.
