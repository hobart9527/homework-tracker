/**
 * Shared TOEFL writing limits and small derivations.
 *
 * The routes and the drill must agree on the task types, the essay cap, the
 * word count and the per-prompt duration cap, so those rules live here once.
 * The prompt row owns `time_limit_seconds`; the grace is shared.
 */

export const TOEFL_WRITING_GRACE_SECONDS = 60;
export const TOEFL_WRITING_MAX_DURATION_SECONDS = 20 * 60 + 60;
export const TOEFL_WRITING_ESSAY_MAX_CHARS = 12_000;

export const TOEFL_WRITING_TASK_TYPES = [
  "integrated",
  "academic_discussion",
] as const;

export type ToeflWritingTaskType = (typeof TOEFL_WRITING_TASK_TYPES)[number];

export type ToeflWritingSubmissionStatus =
  | "grading"
  | "graded"
  | "grading_unavailable"
  | "grading_failed";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isToeflWritingUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isToeflWritingTaskType(
  value: unknown
): value is ToeflWritingTaskType {
  return (
    typeof value === "string" &&
    (TOEFL_WRITING_TASK_TYPES as readonly string[]).includes(value)
  );
}

/** Server-owned word count: whitespace-separated tokens of the stored text. */
export function countToeflWritingWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "") return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Caps a client-reported duration at the selected prompt's limit plus grace.
 * A missing or non-numeric claim becomes 0; a negative claim is clamped to 0.
 */
export function capToeflWritingDuration(
  value: unknown,
  timeLimitSeconds: number
): number {
  const limit = Number.isFinite(timeLimitSeconds) && timeLimitSeconds > 0
    ? Math.min(Math.floor(timeLimitSeconds), TOEFL_WRITING_MAX_DURATION_SECONDS)
    : TOEFL_WRITING_MAX_DURATION_SECONDS;
  const max = limit + TOEFL_WRITING_GRACE_SECONDS;
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, Math.floor(value)), max);
}
