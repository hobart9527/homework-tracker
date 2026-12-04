/**
 * Parent-facing score-band heuristic (SCEN-BAND-04..11).
 *
 * This module is pure: it turns stored answer counts and stored rubric
 * snapshots into an explicitly non-official estimate. It never reads the
 * database, never guesses a missing metric, and never returns a band when the
 * sample is too small.
 *
 * The contract (openspec/changes/add-parent-score-band-and-digest/design.md):
 *   - SSAT sections: 440 + accuracy × 270, rounded to the nearest 10, ±30,
 *     clamped to 440–710. Three section bands sum to 1320–2130.
 *   - TOEFL sections: accuracy × 30 or the rubric overall mapped onto 0–30,
 *     ±3, clamped to 0–30. Four section bands sum to 0–120.
 *   - Confidence: 5–9 answers low, 10–29 medium, 30+ high; rubric sections
 *     need 1–2 graded responses for low and 3+ for medium.
 *   - Fewer than 5 answers (or no graded rubric) is `insufficient_data` with a
 *     reason and no band.
 *
 * Every estimated section carries the frozen method name and is parent-only;
 * no child-facing page or API imports this module.
 */

export const SCORE_BAND_METHOD = "accuracy_heuristic_v1" as const;

/** The parent-insights window; scores use the same 90 stored days. */
export const SCORE_BAND_WINDOW_DAYS = 90;

export const SSAT_SECTION_MIN = 440;
export const SSAT_SECTION_MAX = 710;
export const SSAT_TOTAL_MIN = 1320;
export const SSAT_TOTAL_MAX = 2130;
export const TOEFL_SECTION_MIN = 0;
export const TOEFL_SECTION_MAX = 30;
export const TOEFL_TOTAL_MIN = 0;
export const TOEFL_TOTAL_MAX = 120;

/** Item-answer confidence boundaries (answered items, skips excluded). */
export const ATTEMPT_LOW_MIN = 5;
export const ATTEMPT_MEDIUM_MIN = 10;
export const ATTEMPT_HIGH_MIN = 30;

/** Graded-rubric confidence boundaries. */
export const RUBRIC_LOW_MIN = 1;
export const RUBRIC_MEDIUM_MIN = 3;

export type ScoreBandConfidence = "low" | "medium" | "high";

export type ScoreBandInsufficientReason =
  | "no_answers"
  | "fewer_than_five_answers"
  | "no_graded_rubric"
  | "no_section_data";

export type ScoreBandEstimate = {
  status: "estimated";
  band: { low: number; high: number };
  confidence: ScoreBandConfidence;
  sampleSize: number;
  method: typeof SCORE_BAND_METHOD;
};

export type ScoreBandInsufficient = {
  status: "insufficient_data";
  sampleSize: number;
  reason: ScoreBandInsufficientReason;
};

export type ScoreBandSection = ScoreBandEstimate | ScoreBandInsufficient;

export type AccuracyCounts = {
  correct: number;
  incorrect: number;
};

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundToNearest(value: number, step: number): number {
  return Math.round(value / step) * step;
}

/** Answered items only: skips are not an answer and never enter a sample. */
export function answeredCount(counts: AccuracyCounts): number {
  return nonNegativeInteger(counts.correct) + nonNegativeInteger(counts.incorrect);
}

/** correct / (correct + incorrect), or null when nothing was answered. */
export function accuracyOf(counts: AccuracyCounts): number | null {
  const answered = answeredCount(counts);
  if (answered === 0) return null;
  return nonNegativeInteger(counts.correct) / answered;
}

export function attemptConfidence(sampleSize: number): ScoreBandConfidence | null {
  if (sampleSize >= ATTEMPT_HIGH_MIN) return "high";
  if (sampleSize >= ATTEMPT_MEDIUM_MIN) return "medium";
  if (sampleSize >= ATTEMPT_LOW_MIN) return "low";
  return null;
}

export function rubricConfidence(graded: number): ScoreBandConfidence | null {
  if (graded >= RUBRIC_MEDIUM_MIN) return "medium";
  if (graded >= RUBRIC_LOW_MIN) return "low";
  return null;
}

export function insufficientData(
  sampleSize: number,
  reason: ScoreBandInsufficientReason
): ScoreBandInsufficient {
  return { status: "insufficient_data", sampleSize: nonNegativeInteger(sampleSize), reason };
}

function estimated(
  low: number,
  high: number,
  confidence: ScoreBandConfidence,
  sampleSize: number
): ScoreBandEstimate {
  return {
    status: "estimated",
    band: { low, high },
    confidence,
    sampleSize,
    method: SCORE_BAND_METHOD,
  };
}

/** SSAT section band: 440 + accuracy × 270, nearest 10, ±30, clamped 440–710. */
export function ssatAccuracyBand(counts: AccuracyCounts): ScoreBandSection {
  const sampleSize = answeredCount(counts);
  const confidence = attemptConfidence(sampleSize);
  if (confidence === null) {
    return insufficientData(
      sampleSize,
      sampleSize === 0 ? "no_answers" : "fewer_than_five_answers"
    );
  }
  const accuracy = accuracyOf(counts) ?? 0;
  const center = roundToNearest(
    SSAT_SECTION_MIN + accuracy * (SSAT_SECTION_MAX - SSAT_SECTION_MIN),
    10
  );
  return estimated(
    clamp(center - 30, SSAT_SECTION_MIN, SSAT_SECTION_MAX),
    clamp(center + 30, SSAT_SECTION_MIN, SSAT_SECTION_MAX),
    confidence,
    sampleSize
  );
}

/** TOEFL accuracy section: accuracy × 30, rounded, ±3, clamped 0–30. */
export function toeflAccuracyBand(counts: AccuracyCounts): ScoreBandSection {
  const sampleSize = answeredCount(counts);
  const confidence = attemptConfidence(sampleSize);
  if (confidence === null) {
    return insufficientData(
      sampleSize,
      sampleSize === 0 ? "no_answers" : "fewer_than_five_answers"
    );
  }
  const accuracy = accuracyOf(counts) ?? 0;
  const center = Math.round(accuracy * TOEFL_SECTION_MAX);
  return estimated(
    clamp(center - 3, TOEFL_SECTION_MIN, TOEFL_SECTION_MAX),
    clamp(center + 3, TOEFL_SECTION_MIN, TOEFL_SECTION_MAX),
    confidence,
    sampleSize
  );
}

/**
 * TOEFL rubric section: the stored overall mapped onto 0–30, ±3, clamped
 * 0–30. `graded` is the number of graded responses with a valid rubric; a
 * missing rubric is insufficient data, never a fabricated attempt count.
 */
export function toeflRubricBand(args: {
  overall: number | null;
  maxOverall: number;
  graded: number;
}): ScoreBandSection {
  const graded = nonNegativeInteger(args.graded);
  const confidence = rubricConfidence(graded);
  if (confidence === null || args.overall == null) {
    return insufficientData(graded, "no_graded_rubric");
  }
  const center = Math.round(
    (clamp(args.overall, 0, args.maxOverall) / args.maxOverall) * TOEFL_SECTION_MAX
  );
  return estimated(
    clamp(center - 3, TOEFL_SECTION_MIN, TOEFL_SECTION_MAX),
    clamp(center + 3, TOEFL_SECTION_MIN, TOEFL_SECTION_MAX),
    confidence,
    graded
  );
}

const CONFIDENCE_RANK: Record<ScoreBandConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

/**
 * Total band over only the sections that are estimated. An unavailable
 * section contributes nothing (never a zero). The total's confidence is the
 * weakest contributing section's confidence.
 */
export function totalBand(
  sections: ScoreBandSection[],
  min: number,
  max: number
): ScoreBandSection {
  const available = sections.filter(
    (section): section is ScoreBandEstimate => section.status === "estimated"
  );
  if (available.length === 0) {
    return insufficientData(0, "no_section_data");
  }
  const low = clamp(
    available.reduce((sum, section) => sum + section.band.low, 0),
    min,
    max
  );
  const high = clamp(
    available.reduce((sum, section) => sum + section.band.high, 0),
    min,
    max
  );
  const confidence = available.reduce<ScoreBandConfidence>(
    (weakest, section) =>
      CONFIDENCE_RANK[section.confidence] < CONFIDENCE_RANK[weakest]
        ? section.confidence
        : weakest,
    "high"
  );
  const sampleSize = available.reduce((sum, section) => sum + section.sampleSize, 0);
  return estimated(low, high, confidence, sampleSize);
}

// ---------------------------------------------------------------------------
// Stored rubric readers
// ---------------------------------------------------------------------------

export type StoredToeflWritingRubric = {
  task_fulfillment: number;
  organization: number;
  language_use: number;
  development_and_accuracy: number;
  overall: number;
};

export type StoredToeflSpeakingRubric = {
  delivery: number;
  language_use: number;
  topic_development: number;
  overall: number;
};

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * Reads a stored five-dimension TOEFL writing rubric (each dimension 1–5).
 * A malformed snapshot yields null; the caller then reports no rubric rather
 * than inventing one.
 */
export function readToeflWritingRubric(
  value: unknown
): StoredToeflWritingRubric | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const dimensions = [
    "task_fulfillment",
    "organization",
    "language_use",
    "development_and_accuracy",
    "overall",
  ] as const;
  const rubric = {} as StoredToeflWritingRubric;
  for (const dimension of dimensions) {
    const numeric = raw[dimension];
    if (!isIntegerInRange(numeric, 1, 5)) return null;
    rubric[dimension] = numeric;
  }
  return rubric;
}

/**
 * Reads a stored four-dimension TOEFL speaking rubric (each dimension 1–4).
 * A malformed snapshot yields null.
 */
export function readToeflSpeakingRubric(
  value: unknown
): StoredToeflSpeakingRubric | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const dimensions = [
    "delivery",
    "language_use",
    "topic_development",
    "overall",
  ] as const;
  const rubric = {} as StoredToeflSpeakingRubric;
  for (const dimension of dimensions) {
    const numeric = raw[dimension];
    if (!isIntegerInRange(numeric, 1, 4)) return null;
    rubric[dimension] = numeric;
  }
  return rubric;
}

export const TOEFL_WRITING_MAX_OVERALL = 5;
export const TOEFL_SPEAKING_MAX_OVERALL = 4;
