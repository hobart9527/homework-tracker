/**
 * Deterministic SSAT Quantitative item protocol.
 *
 * A template is a pure function of `(templateId, seed, difficulty)`: the seeded
 * RNG derives the parameters, the numeric answer is computed from them, and
 * every distractor comes from a declared trap transform. No LLM supplies a key.
 */

export const QUANTITATIVE_DOMAINS = [
  "arithmetic",
  "algebra",
  "geometry",
  "data_probability",
  "word_problem",
] as const;

export type QuantitativeDomain = (typeof QUANTITATIVE_DOMAINS)[number];

export const QUANTITATIVE_DIFFICULTIES = ["ssat_middle", "ssat_upper"] as const;

export type QuantitativeDifficulty = (typeof QUANTITATIVE_DIFFICULTIES)[number];

/** Every wrong option is produced by one of these declared trap transforms. */
export const QUANTITATIVE_TRAP_TYPES = [
  "sign_error",
  "unit_mismatch",
  "off_by_one",
  "reversed_ratio",
  "operation_order",
  "wrong_group",
] as const;

export type QuantitativeTrapType = (typeof QUANTITATIVE_TRAP_TYPES)[number];

export type GeneratedQuantitativeItem = {
  templateId: string;
  domain: QuantitativeDomain;
  difficulty: QuantitativeDifficulty;
  seed: number;
  stem: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
  /** Aligned with `options`; null marks the correct option. */
  trapTypes: Array<QuantitativeTrapType | null>;
};

export type QuantitativeGenerationErrorCode =
  | "UNKNOWN_TEMPLATE"
  | "UNKNOWN_DOMAIN"
  | "UNKNOWN_DIFFICULTY";

/** A rejected generation request. No item row may be written for it. */
export class QuantitativeGenerationError extends Error {
  readonly code: QuantitativeGenerationErrorCode;

  constructor(code: QuantitativeGenerationErrorCode, message: string) {
    super(message);
    this.name = "QuantitativeGenerationError";
    this.code = code;
  }
}

export function isQuantitativeDomain(value: unknown): value is QuantitativeDomain {
  return (
    typeof value === "string" &&
    (QUANTITATIVE_DOMAINS as readonly string[]).includes(value)
  );
}

export function isQuantitativeDifficulty(
  value: unknown
): value is QuantitativeDifficulty {
  return (
    typeof value === "string" &&
    (QUANTITATIVE_DIFFICULTIES as readonly string[]).includes(value)
  );
}
