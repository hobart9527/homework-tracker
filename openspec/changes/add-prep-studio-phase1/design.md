## Context

See `proposal.md` — Why. The implementation lands in an existing Next.js 14 App Router app with locale route groups `(child)`, `(parent)`, `(reader)`, Supabase auth, row-level security on child-owned tables, and idempotent numbered SQL migrations (latest `070`). `Graded Reading` already has articles, questions, chapters, quiz submission, and an `Auto Check-in` helper for reading completion (`src/lib/auto-checkins.ts:242-354`, returning `created | deduped | skipped | failed`); `VocabularyCollection` is localStorage-only (`hw-vocabulary-v1`, `src/components/reading/VocabularyCollection.tsx:14`). The dictionary route is Chinese-only (`CHINESE_CHAR_PATTERN`, `src/app/api/reading/dictionary/route.ts:5`) and has no fallback lookup. `QuizView` recognizes five question types and the app type map is narrower than the DB check constraint (`067` allows `evaluate` and `synthesize`). There is no existing `prep_*` schema, API, or UI, no SRS/scoring code, and `openspec/specs/` is empty, so every capability in this change is new.

Constraints that shape the design:

- Children authenticate as themselves (`auth.uid() = children.id`); parents authenticate as parents. Existing child RLS policies use `child_id IN (SELECT id FROM children WHERE auth.uid() = id)`; parent policies use `child_id IN (SELECT id FROM children WHERE parent_id IN (SELECT id FROM parents WHERE auth.uid() = id))` (`supabase/migrations/001_initial_schema.sql:109-130`). There is no `is_parent_of_child()` helper.
- API routes call `createClient()` + `supabase.auth.getSession()` directly; there is no shared auth wrapper. `POST /api/reading/quiz/submit` currently grades any `childId` sent by an authenticated caller and needs an ownership check when it gains Prep behavior.
- The app must remain usable for children with `prep_enabled = false`; no Prep query or entry may run for them.
- `general_ib` reading behavior must not change.
- No local Supabase CLI is installed in this workspace, and `node_modules` is currently absent; verification requires `npm install` per lockfile and either an approved test database or policy-simulation tests.
- No production migration, `supabase db push`, or GitHub push is part of this change.

## Goals / Non-Goals

**Goals:**

- Additive, idempotent schema with RLS enabled at table creation time.
- One server-authoritative grading path for Prep attempts and sessions.
- A single `Auto Check-in` seam that reuses existing check-in idempotency.
- Profile-driven reading rendering that leaves the `general_ib` code path intact.
- Testable pure modules for SRS scheduling, net-score calculation, and root-cause defaults.

**Non-Goals:**

- Applying migrations to production, backfilling child data, or changing existing `Graded Reading` questions.
- Quantitative Studio, TOEFL Listening/Speaking/Writing, full-book PDF parsing, or score-band prediction.
- Building a generic job queue, worker service, or external content connector for Prep.

## Decisions

### Decision: Three additive migrations, RLS in the same migration as each table

- `071_prep_studio_core_tables.sql`: `children` Prep columns; `prep_vocab_cards`, `prep_verbal_items`, `prep_sessions`, `prep_item_attempts`, `prep_mistakes`; indexes, uniqueness, FKs, `ENABLE ROW LEVEL SECURITY`, and policies.
- `072_reading_exam_profiles.sql`: `reading_articles.passage_profile`, `vocab_tier_focus`; `reading_questions.evidence_span`; expand the `question_type` check constraint.
- `073_prep_session_completion.sql`: completion RPC and any supporting indexes/constraints for idempotent session completion.

Rationale: migrations stay small enough to review and roll back; no window exists where a table is live without RLS. Alternative considered: one large migration, rejected for review and repair cost.

### Decision: Child-owned rows are read-only to clients; all mutations go through checked RPCs

- `prep_vocab_cards`, `prep_sessions`, and `prep_item_attempts` grant only `SELECT` to `authenticated`. Direct `INSERT/UPDATE/DELETE` is revoked. Writes happen through `SECURITY DEFINER` RPCs with an explicit `auth.uid()` child/parent check and `SET search_path = public`; service-role maintenance bypasses RLS as today. This prevents a child from writing `is_correct`, `completed_at`, or `srs_state` directly.
- `prep_mistakes`, `prep_sessions`, `prep_item_attempts`, and `prep_vocab_cards` grant only `SELECT` to children and household parents; root-cause reclassification and private imports go through checked RPCs, not direct table DML.
- Checked RPC surface (all `SECURITY DEFINER`, `SET search_path = public`, explicit `auth.uid()` ownership check, `REVOKE ALL ... FROM PUBLIC, anon`, `GRANT EXECUTE ... TO authenticated`):
  - `prep_save_vocab_card(p_child_id uuid, p_word text, p_payload jsonb) returns jsonb` — caller must equal `p_child_id`; normalizes word lower/trim; upserts `(child_id, word)`; rejects `srsState`; absent fields preserve stored values.
  - `prep_start_session(p_child_id uuid, p_session_mode text, p_prep_track text) returns jsonb` — caller must equal `p_child_id`; mode/track whitelist.
  - `prep_reclassify_mistake(p_mistake_id uuid, p_root_cause text, p_status text) returns jsonb` — a child may set root cause and status for their own entry; a household parent may set root cause only and a non-null `p_status` from a parent raises `PREP_FORBIDDEN`. Review scheduling (`next_review_at`, `review_streak`) is never writable.
  - `prep_import_mistakes(p_child_id uuid, p_items jsonb, p_source text) returns jsonb` — household parent only; per-row validation with `inserted` + indexed errors; at most 500 rows; source whitelist.
- Rejections raise; handlers branch on `PREP_FORBIDDEN`, `PREP_INPUT_INVALID`, `PREP_CONFIG_FORBIDDEN`, `PREP_SESSION_NOT_FOUND`, `PREP_SESSION_FORBIDDEN`, `PREP_ITEM_NOT_FOUND:<id>`, `PREP_CARD_NOT_FOUND:<id>`, `PREP_SRS_CONFLICT:<id>`.
- `prep_verbal_items` is curriculum: children select published global items plus their household's private published items; parents create/update/delete only their own private items; global items are service-role only.
- `children` Prep columns are parent-managed. A `BEFORE UPDATE OF prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes` trigger raises when `auth.uid() = OLD.id`, because the existing child row-update policy (`061_child_rls_children_reading_level.sql:19`) otherwise allows any own row column to change.
- Existing reading/learning tables are unchanged by this policy change.

Rationale: RLS row ownership answers "whose row", not "which columns may change". Column-level protection needs triggers or RPC-only writes, and the Prep tables are new so RPC-only is cheap. Alternative considered: column grants; rejected because a table-wide `UPDATE` grant already held by `authenticated` is not narrowed by column revokes without auditing every existing child write path.

Parent status ruling: SCEN-SESS-18's "review state" covers mastery status and queue eligibility, not only vocabulary `srs_state`. A parent may correct the root-cause label (VAULT-05) but must not mark a child's entry `mastered`, because that removes it from the due queue without child evidence.

### Decision: Server-authoritative grading with one completion RPC and an explicit SRS protocol

The client submits only answers, action states, and timing. The server loads stored item keys and grades; client-claimed correctness is ignored. `complete_prep_session` is the single writer for session completion and is server-only.

Trusted execution boundary: the routine is `SECURITY DEFINER` with `SET search_path = public`; `REVOKE EXECUTE ... FROM authenticated, anon` and `GRANT EXECUTE ... TO service_role` are part of migration `073`. The completion route authenticates the child session, verifies the session belongs to that child, rejects parent callers, loads the card revisions, computes `nextState` with `src/lib/prep/srs.ts`, and only then calls the RPC through `createServiceRoleClient()`. `p_vocab_updates` is never accepted from the client; the client payload contains answers, action states, timing, and vocabulary grades only. The RPC re-checks `p_child_id = prep_sessions.child_id` and `srs_state->>'revision' = expectedRevision`; it cannot be reached with an arbitrary child id because only the server route holds the execute grant.

Frozen SQL signature (`073_prep_session_completion.sql`):

```sql
complete_prep_session(
  p_session_id uuid,
  p_child_id uuid,
  p_duration_seconds integer,
  p_answers jsonb,        -- [{ itemRefId, domain, selectedAnswer, actionState, timeSpentMs }]
  p_vocab_updates jsonb   -- server-computed [{ cardId, expectedRevision, nextState }]
) returns jsonb           -- { status, sessionId, rawScore, netScore, correct, incorrect, skipped, attempts, vocabApplied, items: [{ itemRefId, domain, isCorrect, actionState, explanation }] }

-- server-only:
REVOKE EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM authenticated, anon;
GRANT EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM PUBLIC;
```

Completion validation:
- The session row is locked `FOR UPDATE`; a replay with `completed_at` already set returns `already_completed` with the summary recomputed from stored attempts and `vocabApplied = 0`, and writes no attempt, mistake, SRS, or check-in row.
- Every verbal item must be `status = 'published'` and its `item_type` must match the answer domain (`verbal_synonym` → `synonym`, `verbal_analogy` → `analogy`), in addition to the existing global/household ownership check.
- Every reading question must belong to a `reading_articles` row with `status = 'published'`; a draft article's question is rejected.
- Every `nextState` must contain the full frozen `SrsState` shape. The vocabulary CHECK constraint requires `schemaVersion = 1`, numeric `revision`, `intervalDays`, `ease`, `reps`, `lapses`, string `dueAt`, and string-or-null `lastReviewedAt`; the RPC also validates the shape before updating and raises `PREP_INPUT_INVALID` otherwise, rolling back the whole completion.
- A matching item or card that is missing, unpublished, mismatched, or outside the child's household raises `PREP_ITEM_NOT_FOUND`/`PREP_CARD_NOT_FOUND`; a stale revision raises `PREP_SRS_CONFLICT`.

Frozen TypeScript contract (`src/lib/prep/contracts.ts`, owned by the schema packet and consumed as a read-only interface by the backend packets):

```ts
type PrepDomain = "verbal_synonym" | "verbal_analogy" | "reading";
type PrepActionState = "answered" | "skipped" | "flagged_guess";
type SrsState = { schemaVersion: 1; revision: number; intervalDays: number; ease: number; reps: number; lapses: number; dueAt: string; lastReviewedAt: string | null };
type CompletePrepSessionInput = { sessionId: string; childId: string; durationSeconds: number; answers: Array<{ itemRefId: string; domain: PrepDomain; selectedAnswer: string | null; actionState: PrepActionState; timeSpentMs: number }>; vocabUpdates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> };
type CompletePrepSessionResult = { status: "completed" | "already_completed"; sessionId: string; rawScore: number; netScore: number; correct: number; incorrect: number; skipped: number; attempts: number; vocabApplied: number; items: Array<{ itemRefId: string; domain: PrepDomain; isCorrect: boolean; actionState: PrepActionState; explanation: string | null }> };
```

Ruling PREP5-1 extended the result with the per-attempt `items` review array: after grading, each stored attempt carries the graded item's stored `explanation` as copied onto the attempt while it was graded (`prep_item_attempts.explanation_snapshot`; reading: copied from `reading_questions.explanation`, verbal: from `prep_verbal_items.explanation`), or `null` when the item had none or the attempt predates the column. The array is ordered by the attempt's `sequence` (the answer's position in `answers`), then `id`; `created_at` is `now()` for every attempt of one completion and cannot order them. A replay reads `prep_item_attempts` only, so it returns the same array after the curriculum row is edited or deleted. The pre-submission item listing still carries no answer keys, correctness, or explanations.

The SRS transition is computed by `src/lib/prep/srs.ts` (authoritative algorithm, pure and unit-tested) and applied by the RPC only if `srs_state->>'revision'` equals `expectedRevision`; the RPC increments the revision in the same update. A stale revision raises `PREP_SRS_CONFLICT:<cardId>` and rolls back the whole completion. The handler re-reads the card and retries the whole idempotent completion at most three times, then returns `409` with the conflict. Attempts are protected by `UNIQUE(session_id, domain, item_ref_id)`, so retries cannot duplicate rows.

Rationale: one transaction owns grading, mistakes, session state, and SRS application; the algorithm stays in tested TypeScript instead of being duplicated in SQL; optimistic revision checks make overlapping reviews explicit rather than silently losing one. Alternative considered: implement SM-2 in SQL, rejected for duplicate algorithm ownership and weak unit-testability.

### Decision: UTC day is the one dedup definition

Prep Auto Check-in uses UTC day for both the lookup window and the existing unique index `(child_id, homework_id, (completed_at AT TIME ZONE 'UTC')::date)` (`065:17-22`). The reading helper's server-local `getLocalDayBounds` is not reused. This is a deliberate, documented behavior: two completions in the same UTC day are deduped even when they fall on different household-local dates. The alternative (adding a stored local-day column and a second unique index) is deferred because it changes the existing Check-in contract for all homework types.

Rationale: one definition, one index, no silent conflict with no matching row. Alternative considered: local-day column; deferred as a cross-cutting change.

### Decision: Reuse the existing Auto Check-in semantics

`createPrepAutoCheckinServer` mirrors `createReadingAutoCheckinServer`: it matches a daily habit Homework, attempts an idempotent Check-in, and returns `created | deduped | skipped | failed`. The session completion route persists the returned `checkin_status` and `check_in_id`. A check-in failure never rolls back the grading transaction; it is recorded as `failed` and surfaced explicitly.

Homework matching uses the same conservative strategy as reading: a daily habit Homework whose `type_name` (or type-group name) is one of `备考`, `Prep`, `SSAT`, `TOEFL`; first match wins. If none matches, return `skipped`. This keeps Phase 1 free of a new parent-selected binding column, which is recorded as an open question.

Dedup is stricter than the current reading helper. The reading helper dedups by a note substring containing the article id (`auto-checkins.ts:291-322`) while the database unique index is `(child_id, homework_id, (completed_at AT TIME ZONE 'UTC')::date)` (`065:17-22`), so a different article on the same day can hit the unique constraint and return `failed`. Prep queries the same UTC-day window used by the index and treats a unique-constraint violation as `deduped` after re-reading. This is a deliberate behavior change for the new seam only; the reading helper is not modified.

Rationale: one idempotency model, one set of failure semantics, no second homework-write path. Alternative considered: writing Check-ins directly in the completion RPC, rejected because it duplicates matching rules and existing unique-constraint handling.

### Decision: English dictionary extends the existing route

`GET /api/reading/dictionary` gains `lang` and `saveToVault`; the Chinese branch keeps the existing `CHINESE_CHAR_PATTERN` and `lookupChineseWord()` path unchanged. English resolution order is a local lexicon (`src/lib/prep/dictionary/lexicon.json`), then the existing OpenAI-compatible client with a strict JSON response and timeout, normalized into `{ word, phonetic, definition_en, definition_zh?, roots_affixes, synonyms, antonyms, vocab_tier }`; unknown words return `404` with an explicit code. Saving upserts `prep_vocab_cards` on `(child_id, word)` with child ownership derived from the session, never from the query string.

Rationale: one endpoint for both reader languages and no new cache table. Alternative considered: separate `/api/prep/dictionary`, rejected because the reader already calls one dictionary URL. A DB cache table is deferred until lookup volume justifies it.

### Decision: Profile-driven reading layout

`ArticleReader` selects a rendering mode from `passage_profile`. `general_ib` keeps the existing measured pagination and quiz CTA. `ssat_passage` and `toefl_passage` render a single-page split/scroll layout, disable chapter paging, add the advisory WPM indicator, enable English lookup/save, and pass `evidence_span` to the review renderer. `QuizView` uses a question-type renderer map with a default MCQ fallback, so unknown or new types never crash old articles. The new types must also be added to `ReadingQuestionType` (`src/lib/reading/types.ts:8`), `CANONICAL_QUESTION_TYPES` and the alias map (`src/lib/reading/standards.ts:283-315`), and the generation normalizer; otherwise `coerceQuestionType` silently turns them into `detail`. `POST /api/reading/quiz/submit` gains a child/parent ownership check before grading, matching the dashboard route pattern (`src/app/api/reading/stats/dashboard/route.ts:83-120`). The reader page adapter `src/app/[locale]/(reader)/reading/[id]/page.tsx:132` reconstructs article props and currently drops unknown fields; it must carry `passage_profile`, `vocab_tier_focus`, and `evidence_span` through to `ArticleReader` and `QuizView`, and a page-level test must prove the fetch-to-render path selects the exam branch.

Rationale: localizes change in two components and preserves the regression surface. Alternative considered: a separate exam reader component, rejected for duplicated TTS, lookup, and quiz plumbing; a small extracted shell is acceptable if branching grows.

### Decision: OCR preview before persistence

Photo/screenshot import posts one image to a multimodal endpoint that returns extracted fields plus a preview token; nothing is written until the parent confirms. Accepted types are image MIME types with a size cap; PDFs are rejected. CSV/text import validates row by row and returns per-row errors.

Rationale: prevents OCR errors from polluting the vault and keeps cost bounded. Alternative considered: direct OCR-to-vault, rejected because misread questions would be drilled.

### Decision: Legacy localStorage vocabulary is preserved and imported only by explicit opt-in

The existing `hw-vocabulary-v1` entries are not deleted or silently attributed. On first visit after upgrade, the reader shows a one-time import panel listing legacy entries; English entries can be imported into the current child's Supabase cards, while Chinese entries remain in localStorage because `prep_vocab_cards` is English-only in Phase 1. Dismissing the panel keeps every legacy entry and does not re-prompt on every render. The Supabase collection is authoritative for new saves; the legacy array remains readable until the child explicitly removes it.

Rationale: a shared iPad cannot prove which child saved a legacy word, so automatic import risks misattribution; silent deletion is data loss. Alternative considered: bulk auto-import into the signed-in child, rejected for attribution risk.

### Decision: Parent insights have a real server entry

`GET /api/prep/parent-insights?childId=...` is owned by the parent task. It authenticates a parent session, verifies `children.parent_id = auth.uid()`, and returns the question-type accuracy matrix, Tier-2 vocabulary mastery, WPM trend, and Skip/Guess net delta. The parent UI consumes this endpoint; component tests alone are not acceptance evidence for SCEN-SESS-13/14.

Rationale: R0 found the original task split left the endpoint ownerless. Alternative considered: computing insights in the page server component; rejected because the brief freezes an API contract and the authorization test belongs at the route boundary.

Ruling PREP6-1: Phase 1 returns the WPM group explicitly unavailable (`reading_duration_not_recorded`) rather than a fabricated trend, because no stored reading duration exists; reading accuracy is scoped to exam passages with unclassified rows reported, and vocabulary mastery uses `intervalDays >= 21` with a lower-bound history curve. Persisting reading duration is deferred to a later phase.

### Decision: UI routes and entry gating

- Child routes live under `src/app/[locale]/(prep)/prep/` (route groups add no URL segment): `/prep`, `/prep/verbal`, `/prep/vault`.
- The Prep layout self-gates the child session and redirects when `prep_enabled = false`; `src/middleware.ts` adds `/prep` to the child-protected list as defense in depth (current lists are at `:22-37`).
- `ChildShell` currently hardcodes `DEFAULT_TABS` (`src/components/ui/ChildShell.tsx:31-52`); it gains an optional `tabs` prop and the child layout passes the Prep tab only when the server-rendered child config says enabled. Touch targets stay at least `min-w-[44px] min-h-[44px]`.
- Parent settings extend the existing `/settings` area, with a Prep card, child toggle/quota form, insights page, and an import drawer built on the existing `Modal` primitive (`src/components/ui/Modal.tsx:20-58`).
- New copy goes into `src/messages/{zh,en}.json` under `prep.*` and `parent.prep.*`; `src/i18n/messages/` is an unused duplicate and must not be edited.
- The parent task does not edit message files; the child-UI task owns both `prep.*` and `parent.prep.*` keys so concurrent Write scopes stay disjoint.

Rationale: matches existing app structure and avoids a second navigation system. Alternative considered: a separate top-level app, rejected by ADR 0001.

Ruling PREP5-2 bounds Phase 1 queue execution: the child UI executes the verbal items of the assembled mix (synonyms and analogies, plan order, within budget). Vocabulary reviews, Mistake Vault re-drills, and Reading items are surfaced with their kind and position, never silently substituted or dropped, but their dedicated practice screens are deferred: reading execution needs the article reference that the Daily Mix contract does not currently carry, and vocabulary-review/mistake-redrill screens need a review API that does not exist. A mix with no verbal item remains explicitly unlaunchable instead of opening an unrelated drill. This is a Phase 1 product scope, not an implementation gap.

### Decision: Verification strategy

- Unit tests for SRS transitions, net-score math, root-cause defaults, CSV parsing, check-in status mapping, and response normalization.
- Handler tests with mocked Supabase clients for auth, RLS no-op detection, and explicit error states; follow the existing `vi.hoisted` + direct-handler-import pattern (`tests/unit/platform-sync-route.test.ts:1-30`).
- SQL-level tests parse migrations to assert every `prep_*` table enables RLS, has child and parent policies, and has the expected uniqueness/check constraints. True database RLS integration lives in `tests/integration/prep-rls.test.ts` behind `TEST_DATABASE_URL` and reports `UNVERIFIABLE` (skipped with a reason) when no approved database is available.
- `general_ib` regression tests must pass unchanged.
- Playwright covers the iPad viewport and `prefers-reduced-motion` for the new routes when the runner is configured; `playwright.config.js` currently has one chromium project and no viewport, so that config is part of the parent/E2E task.

## Risks / Trade-offs

- **RLS silently filters mutations** → every mutation uses `.select().single()` or an RPC that raises when no row is affected; endpoints map that to an explicit error.
- **Polymorphic `item_ref_id` has no foreign key** → validate `domain` + `item_ref_id` server-side before writing attempts/mistakes; never trust client references.
- **JSONB SRS drift** → version field, pure scheduler tests, and a single writer (completion RPC).
- **Auto Check-in partial failure** → grading commits first, `checkin_status = failed`, retry path is idempotent via the existing unique constraint.
- **Migration rollback is destructive** → document drop statements; production rollback requires explicit approval and a verified backup.
- **Reading regression** → keep `general_ib` on the existing branch and run the existing suite unchanged; the new question types must be added to the type map or they will be coerced to `detail`.
- **Existing quiz route has no child ownership check** → add the check in the reading task before extending grading; a test must prove a parent/child mismatch is rejected.
- **OCR cost and misreads** → MIME/size caps, preview-before-persist, parent-only access, rate limiting.
- **Supabase generated types are already stale** (`reading_history` and `reading_article_chapters` are missing) → add only the new Prep types by hand so the change does not silently rewrite unrelated generated types, then regenerate from the project before merge and review the diff.
- **Missing dependencies** → `node_modules` is absent and `supabase` CLI is not installed; run `npm install` per lockfile before verification, and do not treat install failure or a missing CLI as a code failure.

## Migration Plan

1. Add migrations `071`–`073` and hand-update `src/lib/supabase/types.ts`.
2. Apply in order to an approved staging/test database; run idempotency checks (apply twice) and RLS probes for child A, child B, owning parent, unrelated parent.
3. Deploy code behind `prep_enabled = false` defaults so no existing child sees the feature.
4. Enable Prep for the target child through the parent settings UI.
5. Rollback code first. Database rollback drops only the new objects and columns; it is destructive and requires explicit approval.

## Open Questions

- Which daily habit `Homework` rows should match a Prep Session in Phase 1: a dedicated Prep homework per track, or any homework whose type maps to Prep? The design defaults to conservative type-name matching (`备考`, `Prep`, `SSAT`, `TOEFL`) and reports `skipped` when none matches; a parent-selected binding column is deferred and does not change the specs.
- Should free-text CSV import accept Chinese headers? The design defaults to English header aliases plus a documented mapping; content language is independent.
