## Context

Phase 1 (`add-prep-studio-phase1`, archived) established the Prep Studio seams this change reuses: `prep_sessions`, `prep_item_attempts`, `prep_mistakes`, the trusted `complete_prep_session` routine, SSAT net scoring, the Adaptive Daily Mix assembler, `/api/prep/sessions/complete`, and the `(prep)/prep` route group. ADR 0002 requires deterministic math generation.

## Decisions

### Deterministic template engine, persisted items

`src/lib/prep/quantitative/` owns a template registry. A template is a pure function of `(templateId, seed, difficulty)` returning `{ stem, options, correctAnswer, explanation, trapTypes }`. Seeded RNG derives parameters; the answer is computed from those parameters; distractors are generated from declared trap transforms (sign error, unit mismatch, off-by-one, reversed ratio) and deduplicated numerically.

Generated items are persisted into `prep_quantitative_items` with `UNIQUE(template_id, seed, domain, difficulty)`. Persistence is required because the completion routine grades from stored keys, replay must be stable after generation, and the Mistake Vault stores `item_ref_id`. The trusted server inserts with `ON CONFLICT DO NOTHING` and re-selects, so concurrent requests converge on one row.

Rejected alternative: grade by regenerating from `itemRefId` at completion time. It removes the table but makes every read a code-execution trust boundary, cannot enforce "unpublished item rejected", and breaks replay if a template changes in a later deploy.

### Answer-key protection

RLS permits authenticated `SELECT` only for `status = 'published'`. Column grants expose `id, template_id, domain, difficulty, stem, options, trap_types, status, created_at`; `correct_answer` and `explanation` are service-role-only. Only the service role can insert or update. This mirrors the Phase 1 `prep_verbal_items` fix.

### Grading owner

`complete_prep_session` stays the single grading authority. Migration 074 replaces the function with an added branch: when `domain = 'quantitative'`, the key and explanation are read from `prep_quantitative_items` (published only, domain matched). The existing Verbal/Reading branches are unchanged. Client-claimed correctness remains excluded by the route sanitizer and the RPC.

### Net score

The Phase 1 rule is reused verbatim: `net = correct − 0.25 × incorrect`, Skip = 0, and a flagged guess follows the existing attempt semantics. No new scoring path is introduced.

### Daily Mix and Mistake Vault

`assembleDailyMix` gains a quantitative candidate source gated on the `ssat` track. Ordering stays due-vocab → due-mistakes → targeted drills; quantitative drills join the targeted pool and obey the existing budget rule that keeps the item crossing the budget. Mistake Vault capture and re-drill reuse `domain = 'quantitative'` with `item_ref_id` pointing at the persisted item.

### API and UI

`POST /api/prep/quantitative` verifies `getUser()`, checks `prep_enabled` and the `ssat` track, generates through the service role, and returns safe fields only. The child route `/prep/quantitative` renders the drill; it reuses the Phase 1 session-completion payload with `domain: 'quantitative'`. No calculator control and no predicted score.

## Risks

- Template coverage is bounded by authored templates; the registry contract requires at least one template per domain per difficulty.
- Persisted items grow unbounded; retention is out of scope for Phase 1 of this change and recorded here as a follow-up rather than silently added.
- LLM rephrasing is optional and must never alter numbers, options, or keys; the engine's deterministic output is authoritative.

## Migration

`supabase/migrations/074_quantitative_studio.sql`, additive and idempotent: create `prep_quantitative_items` with RLS, policies, column grants; drop/re-add the two domain CHECK constraints to include `quantitative`; replace `complete_prep_session` with the quantitative branch; keep service-role-only execute.

Rollback: drop the new table, restore the two constraints without `quantitative`, and restore the 073 function body. No production apply in this change.

## Frozen TypeScript contract (v2)

Supersedes the Phase 1 frozen block: `PrepDomain` gains `quantitative`. Everything else is unchanged, so session payloads stay compatible.

```ts
type PrepDomain = "verbal_synonym" | "verbal_analogy" | "reading" | "quantitative";
type PrepActionState = "answered" | "skipped" | "flagged_guess";
type SrsState = { schemaVersion: 1; revision: number; intervalDays: number; ease: number; reps: number; lapses: number; dueAt: string; lastReviewedAt: string | null };
type CompletePrepSessionInput = { sessionId: string; childId: string; durationSeconds: number; answers: Array<{ itemRefId: string; domain: PrepDomain; selectedAnswer: string | null; actionState: PrepActionState; timeSpentMs: number }>; vocabUpdates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> };
type CompletePrepSessionResult = { status: "completed" | "already_completed"; sessionId: string; rawScore: number; netScore: number; correct: number; incorrect: number; skipped: number; attempts: number; vocabApplied: number; items: Array<{ itemRefId: string; domain: PrepDomain; isCorrect: boolean; actionState: PrepActionState; explanation: string | null }> };
```

## Review amendment (answer metadata and scheduled queues)

`trap_types` is retained server-side but is never granted to `authenticated`: it is aligned with `options` and a `null` entry marks the correct option, so exposing it leaks the key. The migration grants only `id, template_id, domain, difficulty, stem, options, status, created_at`; the route's safe projection already excludes it.

The drill executes scheduled content, not only a fresh listing. `POST /api/prep/quantitative` accepts optional `itemIds` and `mistakeIds`: item ids resolve directly, mistake ids resolve through `prep_mistakes` filtered to `domain = 'quantitative'` and their stored `item_ref_id`, and non-quantitative mistakes are ignored. `/prep/quantitative` reads the launcher's session plan, passes scheduled `quantitative` and `mistake_redrill` refs in plan order, and only generates a fresh set when the plan has none. This keeps the due-mistake-first ordering meaningful on the quantitative page.
