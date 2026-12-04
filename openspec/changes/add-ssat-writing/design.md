## Context

Phase 1 delivered Prep Studio; Quantitative Studio and TOEFL Listening Lab finished Phase 2 items 1–2. The `ssat` track has Verbal, Quantitative, and exam reading, but no writing practice. The brief lists `SSAT 25m Writing` as the last Phase 2 Tier 2 follow-on.

This change adds writing as a standalone timed exercise, not a Daily Mix item: prompts are seeded, the child writes for 25 minutes, and a server-side LLM grades against a fixed rubric. The rubric result is advisory practice feedback, not an official SSAT score.

## Decisions

### Timed standalone exercise, not a session item

Writing is not mixed into the Adaptive Daily Mix or graded by `complete_prep_session`. It has its own tables, routes, and page. Reason: a 25-minute essay cannot fit the 30–35 minute mix budget or the per-item attempt shape, and forcing it in would distort both.

### Prompts and submissions

Migration 076 creates `prep_writing_prompts` (seeded with three published SSAT-style prompts) and `prep_writing_submissions`. A submission stores the essay, server-computed `word_count`, client-reported `duration_seconds` capped at 25 minutes + a small grace, and a `status` of `grading | graded | grading_unavailable | grading_failed`. Only `graded` rows carry rubric JSON.

RLS: a child reads and inserts only their own submissions; an owning parent reads household submissions; neither can update grading columns (service role only). Prompts are readable by authenticated users only when `published`; only the service role writes.

### LLM rubric grading with honest failure

`src/lib/prep/writing/grader.ts` asks an OpenAI-compatible chat endpoint for strict JSON with four 1–4 dimensions (ideas and development, organization, language use, conventions), a 1–4 overall, and bounded `strengths`/`improvements` arrays. The parser rejects out-of-range or malformed output as `grading_failed`. Provider configuration follows the existing `OPENAI_BASE_URL`/`OPENAI_API_KEY` (or `MINIMAX_API_KEY`) convention with an injectable `fetch`; no key means `grading_unavailable` and the submission stays retryable. The server never substitutes a fake score.

Rejected alternative: grade in the browser. It would expose the prompt template, allow forged scores, and break the rule that scores are server-owned.

### Grading lifecycle and retry

Submit flow: insert `grading`, grade, then write the result guarded by `status='grading'`. On provider absence set `grading_unavailable`; on malformed provider output set `grading_failed`. Both are retryable through `POST /api/prep/writing/submit` with an existing submission id; a retry only proceeds from a non-`graded` status and uses a conditional update, so concurrent retries cannot double-grade. A `graded` row is immutable.

### API and UI

- `GET /api/prep/writing?childId=...` returns published prompts and the child's submission summaries (status, score when graded, timestamps).
- `POST /api/prep/writing/submit` verifies `getUser()`, child or owning parent (parents may view, not submit), `prep_enabled`, and the `ssat` track; it stores the essay, grades it, and returns the rubric or the explicit failure state.
- `/prep/writing` shows the prompt, a 25-minute countdown, word count, and submit; after grading it shows the rubric with concrete next steps and never a predicted SSAT score.
- Parent insights gain a writing group with submission count and latest rubric dimensions.

## Risks

- The live LLM call cannot run in tests; request shape, JSON validation, and failure paths are unit-tested with injected `fetch`, and the live call is recorded `UNVERIFIABLE` when no key is configured.
- LLM scoring is inherently variable; the contract treats it as advisory and stores the rubric snapshot so later model changes cannot rewrite history.
- Essay text is private: no grants or routes expose another household's writing.

## Migration

`supabase/migrations/076_ssat_writing.sql`, additive and idempotent: create both tables with RLS and column grants; seed three prompts with fixed ids and `ON CONFLICT DO NOTHING`; no changes to session-completion behavior.

Rollback: drop both tables. No production apply in this change.
