/**
 * Shared SSAT writing limits and small derivations.
 *
 * The route and the drill must agree on the essay cap, the word count, the
 * 25-minute limit and its grace, so those values live here once.
 */

export const WRITING_LIMIT_SECONDS = 25 * 60;
export const WRITING_GRACE_SECONDS = 60;
export const WRITING_MAX_DURATION_SECONDS =
  WRITING_LIMIT_SECONDS + WRITING_GRACE_SECONDS;
export const WRITING_ESSAY_MAX_CHARS = 12_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isWritingUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export type WritingSubmissionStatus =
  | "grading"
  | "graded"
  | "grading_unavailable"
  | "grading_failed";

/** Server-owned word count: whitespace-separated tokens of the stored text. */
export function countWritingWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "") return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Caps a client-reported duration at the limit plus grace. A missing or
 * non-numeric claim becomes 0; a negative claim is clamped to 0.
 */
export function capWritingDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(
    Math.max(0, Math.floor(value)),
    WRITING_MAX_DURATION_SECONDS
  );
}
