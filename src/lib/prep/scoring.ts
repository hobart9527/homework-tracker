/**
 * Verbal drill scoring: bridge-type validation and the SSAT net-score
 * feedback model. Net score is `correct - 0.25 * incorrect`; a Skip is an
 * explicit zero-point action, and a Guessing Flag marks an answer that takes
 * the penalty when wrong but earns the full point when right.
 */
import type { PrepActionState } from "./contracts";

export const BRIDGE_TYPES = [
  "degree",
  "part-whole",
  "function",
  "antonym",
  "cause-effect",
] as const;
export type BridgeType = (typeof BRIDGE_TYPES)[number];

export function isSupportedBridgeType(value: unknown): value is BridgeType {
  return typeof value === "string" && (BRIDGE_TYPES as readonly string[]).includes(value);
}

/** SSAT wrong-answer penalty; skips contribute zero. */
export const INCORRECT_PENALTY = 0.25;

export type ScoreableAttempt = {
  isCorrect: boolean;
  actionState: PrepActionState;
};

/** Net-score impact of one attempt: +1 correct, -0.25 incorrect, 0 skipped. */
export function attemptNetPoints(attempt: ScoreableAttempt): number {
  if (attempt.actionState === "skipped") {
    return 0;
  }
  return attempt.isCorrect ? 1 : -INCORRECT_PENALTY;
}

/**
 * Skipped, incorrect, and flagged-guess attempts flow into the Mistake Vault
 * (ruling R0-2-2 / SCEN-VAULT-18): a correctly answered Guessing Flag is
 * captured too, because the child marked their uncertainty.
 */
export function isMistakeVaultEligible(attempt: ScoreableAttempt): boolean {
  return (
    attempt.actionState === "skipped" ||
    attempt.actionState === "flagged_guess" ||
    !attempt.isCorrect
  );
}

export type SessionScore = {
  attempts: number;
  correct: number;
  incorrect: number;
  skipped: number;
  /** Count of correct answers. */
  rawScore: number;
  /** correct - 0.25 * incorrect, skips contribute zero. */
  netScore: number;
  /** correct / (correct + incorrect); skips are excluded. */
  rawAccuracy: number;
};

export function scoreAttempts(attempts: ScoreableAttempt[]): SessionScore {
  let correct = 0;
  let incorrect = 0;
  let skipped = 0;
  for (const attempt of attempts) {
    if (attempt.actionState === "skipped") {
      skipped += 1;
    } else if (attempt.isCorrect) {
      correct += 1;
    } else {
      incorrect += 1;
    }
  }
  const answered = correct + incorrect;
  return {
    attempts: attempts.length,
    correct,
    incorrect,
    skipped,
    rawScore: correct,
    netScore: correct - INCORRECT_PENALTY * incorrect,
    rawAccuracy: answered === 0 ? 0 : correct / answered,
  };
}
