/**
 * Shared Prep Studio protocol. The database packet (supabase/migrations/071-073)
 * is the owner of these shapes; the Prep backend routes consume them as a
 * read-only interface.
 *
 * JSON keys are camelCase on the wire, including inside jsonb arguments. A
 * routine that returns a table row returns it with the stored column names.
 *
 * Every Prep routine reports a rejected call by raising, never by returning a
 * partial row. Handlers branch on the message prefix:
 *   PREP_FORBIDDEN           the caller may not act on that row
 *   PREP_INPUT_INVALID       malformed argument
 *   PREP_CONFIG_FORBIDDEN    a child wrote their own Prep settings
 *   PREP_SESSION_NOT_FOUND   no session has that id
 *   PREP_SESSION_FORBIDDEN   the session belongs to a different child
 *   PREP_ITEM_NOT_FOUND:<id> the item is missing or not visible to the child
 *   PREP_CARD_NOT_FOUND:<id> the card is missing or another child's
 *   PREP_SRS_CONFLICT:<id>   the card moved past expectedRevision
 */
import type { Json, Tables } from "@/lib/supabase/types";

// ---------------------------------------------------------------------------
// Frozen protocol (design.md, "Frozen TypeScript contract")
// ---------------------------------------------------------------------------

export type PrepDomain =
  | "verbal_synonym"
  | "verbal_analogy"
  | "reading"
  | "quantitative"
  | "listening";
export type PrepActionState = "answered" | "skipped" | "flagged_guess";
export type SrsState = { schemaVersion: 1; revision: number; intervalDays: number; ease: number; reps: number; lapses: number; dueAt: string; lastReviewedAt: string | null };
export type CompletePrepSessionInput = { sessionId: string; childId: string; durationSeconds: number; answers: Array<{ itemRefId: string; domain: PrepDomain; selectedAnswer: string | null; actionState: PrepActionState; timeSpentMs: number }>; vocabUpdates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> };
export type CompletePrepSessionResult = { status: "completed" | "already_completed"; sessionId: string; rawScore: number; netScore: number; correct: number; incorrect: number; skipped: number; attempts: number; vocabApplied: number; items: Array<{ itemRefId: string; domain: PrepDomain; isCorrect: boolean; actionState: PrepActionState; explanation: string | null }> };

/**
 * `complete_prep_session` is callable through the service-role client only.
 * It grades `answers` from the stored item keys and ignores any client-claimed
 * correctness. `vocabUpdates` comes from src/lib/prep/srs.ts, never from the
 * client. The stored revision becomes `expectedRevision + 1`.
 *
 * In the result, `rawScore` counts correct answers and `netScore` is
 * `correct - 0.25 * incorrect`, with skips contributing zero. `vocabApplied`
 * counts the transitions applied by that call, so it is 0 when the session
 * was already completed. `items` is the per-attempt review array rebuilt from
 * stored attempts after grading: each entry carries the graded item's stored
 * explanation (`null` when absent), so a replay returns the same array. No
 * answer keys cross the boundary — before submission the item listing carries
 * no correctness or explanation. The handler must not run a second Auto
 * Check-in for `already_completed`.
 */

// ---------------------------------------------------------------------------
// Checked RPC payloads (071)
// ---------------------------------------------------------------------------

/** Beck vocabulary tier of a dictionary result or saved card. */
export type PrepVocabTier = "tier_1" | "tier_2" | "tier_3";

/**
 * `p_payload` of `prep_save_vocab_card(p_child_id, p_word, p_payload)`, which
 * returns the saved `prep_vocab_cards` row. The caller must be `p_child_id`.
 * The word is stored lowercased and trimmed, and `(child_id, word)` is unique,
 * so a second save updates the existing card. Absent fields keep their stored
 * value. `srs_state` is never part of the payload: a re-save preserves the
 * schedule and a new card is due immediately.
 */
export type VocabCardPayload = {
  phonetic?: string | null;
  definitionEn?: string | null;
  definitionZh?: string | null;
  rootsAffixes?: Json | null;
  synonyms?: string[] | null;
  antonyms?: string[] | null;
  vocabTier?: PrepVocabTier;
  sourceArticleId?: string | null;
  contextSentence?: string | null;
};

/** Root-cause taxonomy of a Mistake Vault entry. */
export type MistakeRootCause =
  | "unknown_vocab"
  | "bridge_misread"
  | "inference_gap"
  | "careless"
  | "pacing_timeout"
  | "unclassified";

/**
 * `prep_reclassify_mistake(p_mistake_id, p_root_cause, p_status)` returns the
 * updated `prep_mistakes` row. The owning child may set either field; a parent
 * in that household may set the root cause only. A parent passing a non-null
 * status is rejected with `PREP_FORBIDDEN`, because mastery status and queue
 * eligibility are review state. Pass `null` for a field to keep its stored
 * value. Review scheduling (`next_review_at`, `review_streak`) is never
 * writable here.
 */
export type MistakeStatus = "active" | "mastered";

/** One row of `p_items` for `prep_import_mistakes`. */
export type MistakeImportItem = {
  domain: PrepDomain;
  /** The imported problem, in the shape the import route produces. */
  customSnapshot: Record<string, Json>;
  /** Defaults to `unclassified`. */
  rootCause?: MistakeRootCause;
};

/**
 * Result of `prep_import_mistakes(p_child_id, p_items, p_source)`. The caller
 * must be a parent of `p_child_id` and `p_source` is `csv_import` or
 * `photo_ocr`; at most 500 items are accepted per call. Valid rows are
 * inserted, and each invalid row is reported by its zero-based `index`.
 */
export type MistakeImportResult = {
  inserted: number;
  errors: Array<{ index: number; reason: string }>;
};

export type PrepSessionMode = "daily_mix" | "section_block";
export type PrepSessionTrack = "ssat" | "toefl" | "mixed";

/**
 * `prep_start_session(p_child_id, p_session_mode, p_prep_track)` returns the
 * new `prep_sessions` row with `started_at` set. The caller must be
 * `p_child_id`.
 */
export type StartPrepSessionInput = {
  childId: string;
  sessionMode: PrepSessionMode;
  prepTrack: PrepSessionTrack;
};
export type StartPrepSessionResult = Tables<"prep_sessions">;
