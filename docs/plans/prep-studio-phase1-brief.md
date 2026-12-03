# Prep Studio Phase 1 — Tier 3 Orchestration Brief (`add-prep-studio-phase1`)

> **Status**: Ready for OpenSpec (`openspec/changes/add-prep-studio-phase1/`) & Tier 3 Task Orchestration
> **Target Student Profile**: Grade 7 (G7) — SSAT (Middle → Upper transition) + TOEFL iBT
> **Authoritative Context**:
> - [GLOSSARY.md](../../GLOSSARY.md)
> - [ADR 0001: Modular Prep Studio Context](../adr/0001-prep-studio-modular-context.md)
> - [ADR 0002: Deterministic SSAT Math Generation](../adr/0002-deterministic-ssat-math-generation.md)
> - [PRODUCT.md](../../PRODUCT.md)
> - [.loom-policy.yaml](../../.loom-policy.yaml)

---

## 1. Why Tier 3 Orchestration

Phase 1 establishes a new bounded context (`Prep Studio`), adds multiple Supabase tables with child/parent RLS policies, upgrades the shared `Graded Reading` engine (`Passage Profile` + English dictionary), and introduces a dedicated iPad route group (`(prep)`) communicating with `homeworks`/`check_ins` via server-side `Auto Check-in`.

Per `.loom-policy.yaml`, `openspec/changes/**` and `supabase/migrations/**` are `governed_paths`. Phase 1 should run as a **Tier 3 spec-driven change** (`add-prep-studio-phase1`), whereas Phase 2 (`Quantitative Studio`, `TOEFL Listening Lab`, `SSAT Writing`) and Phase 3 (`TOEFL Speaking Lab`, `TOEFL Writing`, full `Dual-Track Assessment` parent dashboard) should follow as independent **Tier 2** changes on top of this foundation.

---

## 2. Scope & Explicit Boundaries

### 2.1 In-Scope for Phase 1
1. **Per-Child Prep Activation & Pacing Config**:
   - Toggle `Prep Studio` per child (`prep_enabled`, `prep_tracks`, weekday `Adaptive Daily Mix` target minutes `30–35`, optional weekend `Section Block` target `40–60`).
   - Children with `prep_enabled = false` see zero Prep UI changes.
2. **English Dictionary & Supabase SRS Vocabulary Engine**:
   - Extend `GET /api/reading/dictionary` to support English words alongside existing Chinese lookup (`CHINESE_CHAR_PATTERN`), returning phonetics, English definitions, roots/affixes, synonyms/antonyms, and Beck vocabulary tier (`tier_2` vs `tier_3`).
   - Migrate `VocabularyCollection` (`hw-vocabulary-v1` in `localStorage`) to Supabase `prep_vocab_cards` with FSRS/SM-2 spaced repetition scheduling and source-sentence context capture from `ArticleReader`.
3. **SSAT Verbal Studio**:
   - **Synonym Speed Drill**: 20–30s/item pacing, root/affix hints, Tier-2 focus.
   - **Analogy Bridge Drill**: train explicit relationship-bridge identification before selecting the matching pair.
   - **Skip Strategy & Net-Score Coaching**: explicit `Skip` (0 pt) and `Guessing Flag` (`-0.25` penalty awareness) controls during SSAT drills, displaying both raw accuracy and SSAT net-score impact after submission.
4. **Graded Reading Dual-Track Upgrade (`Passage Profile`)**:
   - Add `passage_profile` (`general_ib` | `ssat_passage` | `toefl_passage`) to `reading_articles`.
   - Extend `reading_questions.question_type` for exam formats (`tone_attitude`, `literary_device`, `insert_text`, `negative_factual`, `prose_summary`) plus optional `evidence_span` anchor in article text.
   - For `ssat_passage` (250–400 words, multi-genre incl. poetry/fiction/opinion) and `toefl_passage` (650–750 words, academic exposition), disable multi-chapter paging in favor of a single-page split/scroll reading view with gentle WPM pacing indicator and tap-to-highlight evidence review.
   - Align content generation pipeline with existing `Route A (Tier 1 source-direct) → Route B (Tier 2 factual-gated rewrite) → Route C (Tier 3 LLM fallback)` priority, and tag vocabulary with Beck `tier_2` / `tier_3`.
5. **`Mistake Vault` + Lightweight Private Import**:
   - Auto-ingest missed, `Skip`ped, and `Guessing Flag`-marked Verbal & Reading questions into `prep_mistakes` with root-cause taxonomy (`unknown_vocab`, `bridge_misread`, `inference_gap`, `careless`, `pacing_timeout`) and re-queue due reviews into `Adaptive Daily Mix`.
   - Support parent private import via (a) CSV/text batch paste (wordlists + MCQs) and (b) multimodal photo/screenshot OCR extraction directly into `Mistake Vault` (no full-book PDF parser).
6. **`Auto Check-in` Seam & `Dual-Track Assessment` Foundation**:
   - Server-side `Prep Session` completion triggers `Auto Check-in` against matching daily habit `homeworks` (following `createReadingAutoCheckinServer` transactional/idempotent semantics returning `created | deduped | skipped | failed`).
   - **Child UI**: process-oriented skill mastery, WPM trend, streak, and concrete explanations (no raw exam-score anxiety).
   - **Parent UI**: Phase 1 diagnostic view showing accuracy by question type, Tier-2 vocabulary mastery curve, and Skip/Guess net-score efficiency.

### 2.2 Explicitly Out-of-Scope (Deferred)
- **Phase 2 (Tier 2 follow-ons)**: `Quantitative Studio` (ADR 0002 deterministic math engine), `TOEFL Listening Lab` (Azure TTS lectures), `SSAT 25m Writing`.
- **Phase 3 (Tier 2 follow-ons)**: `TOEFL Speaking Lab` (STT + AI rewrite coaching), `TOEFL Writing`, full Parent Score-Band Predictor & Telegram Prep Weekly Digest.
- **Deferred Indefinitely**: US High School Interview / Story Bank.

---

## 3. Target Data Model & RLS Contract (Draft for Migration Packet)

### 3.1 Existing Table Extensions
- **`children`**:
  - `prep_enabled BOOLEAN NOT NULL DEFAULT false`
  - `prep_tracks TEXT[] NOT NULL DEFAULT '{}'` (allowed: `'ssat'`, `'toefl'`)
  - `prep_daily_minutes INTEGER NOT NULL DEFAULT 30`
- **`reading_articles`**:
  - `passage_profile TEXT NOT NULL DEFAULT 'general_ib' CHECK (passage_profile IN ('general_ib', 'ssat_passage', 'toefl_passage'))`
  - `vocab_tier_focus TEXT` (optional metadata for `tier_2` / `tier_3`)
- **`reading_questions`**:
  - Expand `question_type` CHECK constraint to add: `'tone_attitude'`, `'literary_device'`, `'insert_text'`, `'negative_factual'`, `'prose_summary'`.
  - `evidence_span JSONB` (nullable `{ paragraph_index, quote }` for post-quiz highlight).

### 3.2 New `Prep Studio` Tables (`prep_*`)
- **`prep_vocab_cards`**:
  - `id`, `child_id` (FK `children`), `word`, `language` (`'en'`), `phonetic`, `definition_en`, `definition_zh`, `roots_affixes` (`JSONB`), `synonyms` (`TEXT[]`), `antonyms` (`TEXT[]`), `vocab_tier` (`'tier_1' | 'tier_2' | 'tier_3'`), `source_article_id` (nullable FK `reading_articles`), `context_sentence`, `srs_state` (`JSONB` — interval, ease, reps, due_at), `created_at`, `UNIQUE(child_id, word)`.
- **`prep_verbal_items`**:
  - `id`, `source_type` (`'ai_generated' | 'lexicon_derived' | 'parent_imported'`), `item_type` (`'synonym' | 'analogy'`), `difficulty_level` (`'ssat_middle' | 'ssat_upper'`), `stem`, `bridge_type` (for analogies, e.g., `degree`, `part_whole`, `function`, `antonym`, `cause_effect`), `bridge_sentence`, `options` (`JSONB`), `correct_answer`, `explanation`, `vocab_tier` (`'tier_2' | 'tier_3'`), `status` (`'draft' | 'published' | 'archived'`), `parent_id` (nullable for private household items).
- **`prep_sessions`**:
  - `id`, `child_id`, `session_mode` (`'daily_mix' | 'section_block'`), `prep_track` (`'ssat' | 'toefl' | 'mixed'`), `started_at`, `completed_at`, `duration_seconds`, `items_completed`, `checkin_status` (`'created' | 'deduped' | 'skipped' | 'failed'`), `check_in_id` (nullable FK `check_ins`).
- **`prep_item_attempts`**:
  - `id`, `session_id` (FK `prep_sessions`), `child_id`, `domain` (`'verbal_synonym' | 'verbal_analogy' | 'reading'`), `item_ref_id`, `selected_answer`, `is_correct`, `action_state` (`'answered' | 'skipped' | 'flagged_guess'`), `time_spent_ms`, `created_at`.
- **`prep_mistakes`** (`Mistake Vault`):
  - `id`, `child_id`, `domain`, `item_ref_id` (nullable), `custom_snapshot` (`JSONB` — for photo-imported / external problems), `root_cause` (`'unknown_vocab' | 'bridge_misread' | 'inference_gap' | 'careless' | 'pacing_timeout' | 'unclassified'`), `status` (`'active' | 'mastered'`), `next_review_at`, `review_streak`, `source` (`'auto_drill' | 'photo_ocr' | 'csv_import'`), `created_at`.

### 3.3 Security & RLS Rules (Non-Negotiable)
- **Every `prep_*` table must enable RLS** with explicit policies for:
  - Child (`auth.uid() = child_id`): `SELECT / INSERT / UPDATE` strictly scoped to own `child_id` (no cross-child visibility; no deleting shared curriculum items).
  - Parent (`child_id IN (SELECT id FROM children WHERE parent_id = auth.uid())`): full household read + private import management.
- **No silent RLS failures**: all server route handlers verify mutations return row data and surface explicit error states (matching `.omc/packet-spec.json` lesson learned).
- **Homework Auto Check-in safety**: `prep_sessions` completion triggers server-side `createPrepAutoCheckinServer(...)` guarded by `(child_id, homework_id, local_day)` dedup + `uq_checkins_child_homework_day`.

---

## 4. API & UI Contracts (Draft)

### 4.1 Core Endpoints
- `GET /api/reading/dictionary?word=...&lang=en|zh` — Extend to support English lookups (server-side lexicon + LLM fallback cache) and optionally auto-upsert into `prep_vocab_cards` when `saveToVault=true`.
- `GET /api/prep/daily-mix?childId=...` — Returns today's `Adaptive Daily Mix` (due SRS cards + `Mistake Vault` re-drills + targeted Verbal/Reading mix) respecting weekday/weekend mode.
- `POST /api/prep/sessions/complete` — Server-side grading (SSAT raw + net score calculation with `Skip` / `Guessing Flag`), updates SRS intervals & `prep_mistakes`, and triggers `Auto Check-in` returning explicit `{ session, netScoreImpact, checkin_status }`.
- `GET/POST/PATCH /api/prep/vocab` — Manage `prep_vocab_cards` and SRS review updates.
- `GET/POST/PATCH /api/prep/mistakes` & `POST /api/prep/import/photo-ocr` & `POST /api/prep/import/batch` — Private CSV/text import & multimodal photo OCR extraction into `Mistake Vault`.
- `GET /api/prep/parent-insights?childId=...` — Parent-only `Dual-Track Assessment` metrics (question-type accuracy matrix, Tier-2 vocab mastery curve, WPM trend, Skip vs Guess net delta).

### 4.2 UI Route Groups & Shells
- **Child Entry**: When `child.prep_enabled === true`, expose a clean `备考` / `Prep` entry (preserving `ChildShell` touch targets ≥44pt and warm `forest/cream/coral/honey/ink` tokens per `PRODUCT.md` and `.impeccable/design.json`).
- **Dedicated Immersive Space (`src/app/[locale]/(prep)/...`)**:
  - `/prep` — Today's `Adaptive Daily Mix` & Weekend `Section Block` launcher (no raw predicted test score shown to child).
  - `/prep/verbal` — SRS flashcards + Synonym speed drill + Analogy bridge trainer with `Skip` & `Flag Guess` controls.
  - `/prep/vault` — `Mistake Vault` review queue + root-cause tags.
- **Shared Reading Bridge (`(reader)/reading/[id]`)**:
  - Detect `article.passage_profile`: render split/single-scroll exam layout when `ssat_passage` / `toefl_passage`, enable English tap-to-lookup → save to `prep_vocab_cards`, show gentle WPM pace bar, and highlight `evidence_span` in post-quiz review.
- **Parent Space (`(parent)/...`)**:
  - Child settings toggle for `prep_enabled` + `prep_tracks` + macro quotas.
  - Parent `Prep Insights` view + Private Import drawer (CSV/text + Photo OCR).

---

## 5. Recommended Tier 3 Packet Decomposition

Execute via OpenSpec (`openspec/changes/add-prep-studio-phase1/`) split into isolated write-scope packets:

1. **`t1-prep-schema-and-rls` (DB & Security)**
   - Write scope: `supabase/migrations/071_*.sql`..`073_*.sql`, `src/lib/supabase/types.ts`
   - Acceptance: idempotent migrations, fresh + incremental DB apply, full child/parent RLS unit/integration tests, zero unprotected mutations.
2. **`t2-vocab-verbal-mistake-apis` (Prep Backend & Auto Check-in)**
   - Write scope: `src/lib/prep/**`, `src/lib/auto-checkins.ts`, `src/app/api/prep/**`, `src/app/api/reading/dictionary/route.ts`
   - Acceptance: English dictionary lookup, FSRS/SRS scheduling, SSAT net-score (`-0.25`) + `Mistake Vault` ingestion, server-side `Auto Check-in` (`created|deduped|skipped|failed`), CSV + photo OCR import tests.
3. **`t3-reading-dual-track-upgrade` (Shared Reading Bridge)**
   - Write scope: `config/reading-standards.json`, `src/lib/reading/**`, `src/components/reading/ArticleReader.tsx`, `src/components/reading/QuizView.tsx`, `src/components/reading/VocabularyCollection.tsx`, `src/app/api/reading/quiz/submit/route.ts`
   - Acceptance: `general_ib` regression suite passes unchanged; `ssat_passage` & `toefl_passage` render single-page layout, new question types, evidence highlighting, English lookup → Supabase vocab save.
4. **`t4-prep-studio-child-ui` (Dedicated `(prep)` Shell & State Matrix)**
   - Write scope: `src/app/[locale]/(prep)/**`, `src/components/prep/**`, `src/components/ui/ChildShell.tsx`, `src/messages/zh.json`, `src/messages/en.json`
   - Acceptance: iPad-first touch targets (≥44pt), zero child-facing raw exam scores, honest server-driven `checkin_status` state matrix, `Skip`/`Guessing Flag` interactions, `prefers-reduced-motion` compliance.
5. **`t5-parent-insights-and-e2e` (Parent Diagnostics, Import UI & Verification)**
   - Write scope: `src/app/[locale]/(parent)/**`, `src/components/parent/**`, `tests/unit/prep-*.test.ts`, `e2e/prep-phase1.spec.ts`
   - Acceptance: Parent toggle, CSV/photo import workflow, `Dual-Track Assessment` diagnostics, full `vitest` + Playwright E2E green.
