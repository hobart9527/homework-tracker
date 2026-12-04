## Context

Phase 3 adds the TOEFL track's writing practice. The existing SSAT writing change (archived `add-ssat-writing`, migration 076) proved the standalone timed-essay shape: seeded prompts, private submissions, server-owned LLM rubric, honest failure states. TOEFL writing has two task types and, for the integrated task, a listening component that must not leak its transcript.

This change adds writing as a standalone timed exercise, not a Daily Mix item. The rubric is advisory practice feedback; no predicted or scaled TOEFL score is shown to the child.

## Decisions

### Two task types, one table pair

`prep_toefl_writing_prompts` carries `task_type`:

- `integrated`: a short reading passage plus a lecture the child listens to once or twice, then a 20-minute, 150–225 word response.
- `academic_discussion`: a professor question plus two classmate posts, then a 10-minute, 100–150 word reply.

Migration 077 seeds two prompts of each type. A submission references one prompt; the prompt's `task_type`, `time_limit_seconds`, and word targets are server-owned.

### Prompts and submissions

Prompts are readable by authenticated Prep callers only when `published`. The `lecture_script` column is excluded from the authenticated column grant, so the browser can never read the integrated lecture text; only the service role selects it to synthesize audio.

RLS: a child reads and inserts only their own submissions; an owning parent reads household submissions; neither can update or delete. Grading columns (`status`, `rubric`, `feedback`, `graded_at`) are service-role-only. A row is either `graded` with a full rubric, or ungraded with none of them.

### Integrated lecture audio, prepared lazily and atomically

Audio is not generated at migration time. `POST /api/prep/toefl-writing/prepare` claims a prompt with a conditional update (`status` in `draft | audio_unavailable`, `audio_url` null) to `preparing`, synthesizes the stored `lecture_script` through `synthesizeEnglish`, uploads MP3 to `reading-audios` at `audio/toefl-writing/<promptId>.mp3`, and publishes with a guarded update. A concurrent caller that loses the claim returns the stored/published state or an explicit `preparing` state; it never synthesizes twice. A synthesis or upload failure moves the prompt to `audio_unavailable`, which is retryable. Missing `AZURE_SPEECH_KEY` yields `audio_unavailable`, never a fake player.

Academic-discussion prompts use `audio_status = 'not_required'` and never enter this path.

### Shared LLM provider plumbing

The SSAT grader already holds the OpenAI-compatible request, timeout, payload extraction, and JSON parsing. Extract that plumbing into `src/lib/prep/writing/provider.ts` with an injectable `fetch`; keep the SSAT grader's exported API and behavior unchanged. The TOEFL grader supplies its own system prompt and strict validator.

TOEFL rubric: five 1–5 dimensions (`task_fulfillment`, `organization`, `language_use`, `development_and_accuracy`, `overall`) plus bounded `strengths`/`improvements`. Malformed, out-of-range, or unbounded output is `grading_failed`; a missing key is `grading_unavailable`. The server never fabricates a score.

### Grading lifecycle and retry

Submit flow: insert `grading`, grade, then write the result guarded by `status='grading'`. Both failure states are retryable through the same route from a non-`graded` status with a conditional update, so concurrent retries cannot double-grade. A `graded` submission is immutable.

### API and UI

- `GET /api/prep/toefl-writing?childId=...` returns published prompts (without `lecture_script`) and the child's submission summaries.
- `POST /api/prep/toefl-writing/prepare` verifies `getUser()`, child-only, `prep_enabled`, and the `toefl` track; it prepares integrated audio.
- `POST /api/prep/toefl-writing/submit` verifies the same gate, stores the essay with server-computed word count and prompt-derived duration cap, and returns the rubric or an explicit failure state.
- `/prep/toefl-writing` shows the task flow: read (integrated) → listen (max two plays, no transcript) → write with countdown and live word count → submit → rubric and concrete next steps.
- The Prep home exposes the writing entry when the `toefl` track is active. Parent insights gain a TOEFL writing group with submission count and latest rubric dimensions.

## Risks

- Live LLM and Azure calls cannot run in tests; request shapes, JSON validation, atomic claims, and failure paths are unit-tested with injected `fetch`/storage. Live behavior stays `UNVERIFIABLE` without keys.
- The integrated lecture transcript is the main privacy risk; it is protected by the column grant and never projected by GET.
- Prompt seeds must be long enough to be realistic but are still practice material, not official TOEFL content.

## Migration

`supabase/migrations/077_toefl_writing.sql`, additive and idempotent: create both tables with RLS and column grants; seed four prompts with fixed ids and `ON CONFLICT DO NOTHING`; no changes to session-completion behavior or existing writing tables.

Rollback: drop both tables. No production apply in this change.
