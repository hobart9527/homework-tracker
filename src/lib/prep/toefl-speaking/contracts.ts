/**
 * Shared TOEFL speaking limits and small derivations.
 *
 * The routes, the grader and the drill must agree on the task types, the
 * allowed upload types, the 10 MB cap and the per-prompt duration cap, so
 * those rules live here once. The prompt row owns `response_seconds`; the
 * grace is shared.
 */

export const TOEFL_SPEAKING_GRACE_SECONDS = 30;
export const TOEFL_SPEAKING_MAX_DURATION_SECONDS = 180;
export const TOEFL_SPEAKING_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export const TOEFL_SPEAKING_TASK_TYPES = ["independent", "integrated"] as const;

export type ToeflSpeakingTaskType = (typeof TOEFL_SPEAKING_TASK_TYPES)[number];

export const TOEFL_SPEAKING_ALLOWED_AUDIO_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/wav",
] as const;

export type ToeflSpeakingAudioType =
  (typeof TOEFL_SPEAKING_ALLOWED_AUDIO_TYPES)[number];

export type ToeflSpeakingSubmissionStatus =
  | "graded"
  | "transcription_unavailable"
  | "transcription_failed"
  | "grading_unavailable"
  | "grading_failed";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isToeflSpeakingUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isToeflSpeakingTaskType(
  value: unknown
): value is ToeflSpeakingTaskType {
  return (
    typeof value === "string" &&
    (TOEFL_SPEAKING_TASK_TYPES as readonly string[]).includes(value)
  );
}

export function isToeflSpeakingAudioType(
  value: unknown
): value is ToeflSpeakingAudioType {
  return (
    typeof value === "string" &&
    (TOEFL_SPEAKING_ALLOWED_AUDIO_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Caps a client-reported duration at the selected prompt's response time plus
 * grace. A missing or non-numeric claim becomes 0; a negative claim is clamped
 * to 0.
 */
export function capToeflSpeakingDuration(
  value: unknown,
  responseSeconds: number
): number {
  const limit =
    Number.isFinite(responseSeconds) && responseSeconds > 0
      ? Math.min(
          Math.floor(responseSeconds),
          TOEFL_SPEAKING_MAX_DURATION_SECONDS
        )
      : TOEFL_SPEAKING_MAX_DURATION_SECONDS;
  const max = limit + TOEFL_SPEAKING_GRACE_SECONDS;
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, Math.floor(value)), max);
}

/** Parses the multipart `durationSeconds` field without trusting it. */
export function parseDurationClaim(value: FormDataEntryValue | null): number {
  if (typeof value !== "string" || value.trim() === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
