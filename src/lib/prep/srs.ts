/**
 * Spaced-repetition scheduling for vocabulary cards. This module is the one
 * TypeScript owner of SrsState transitions; its output feeds `vocabUpdates`
 * in complete_prep_session (see src/lib/prep/contracts.ts), never the client.
 * A new card is due immediately, a successful review moves the due time
 * forward, and a failed review re-queues the card within the same session.
 */
import type { SrsState } from "./contracts";

export const SRS_SCHEMA_VERSION = 1;
export const INITIAL_EASE = 2.5;
export const MIN_EASE = 1.3;
export const EASE_PENALTY_ON_LAPSE = 0.2;
/** A failed card comes back after this many minutes, inside the session. */
export const LAPSE_REQUEUE_MINUTES = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** New cards enter the due queue at once. */
export function createInitialSrsState(now: Date = new Date()): SrsState {
  return {
    schemaVersion: SRS_SCHEMA_VERSION,
    revision: 0,
    intervalDays: 0,
    ease: INITIAL_EASE,
    reps: 0,
    lapses: 0,
    dueAt: now.toISOString(),
    lastReviewedAt: null,
  };
}

function nextIntervalDays(state: SrsState): number {
  if (state.intervalDays <= 0) {
    return 1;
  }
  return Math.max(state.intervalDays + 1, Math.round(state.intervalDays * state.ease));
}

/** Correct answer: the interval grows and the due time moves forward. */
export function applySuccessfulReview(state: SrsState, now: Date = new Date()): SrsState {
  const intervalDays = nextIntervalDays(state);
  return {
    ...state,
    revision: state.revision + 1,
    intervalDays,
    reps: state.reps + 1,
    dueAt: new Date(now.getTime() + intervalDays * DAY_MS).toISOString(),
    lastReviewedAt: now.toISOString(),
  };
}

/**
 * Wrong answer: the interval collapses, the ease drops, and the card is
 * scheduled minutes (not days) ahead so it returns in the same session.
 */
export function applyFailedReview(state: SrsState, now: Date = new Date()): SrsState {
  return {
    ...state,
    revision: state.revision + 1,
    intervalDays: 0,
    ease: Math.max(MIN_EASE, Math.round((state.ease - EASE_PENALTY_ON_LAPSE) * 100) / 100),
    reps: 0,
    lapses: state.lapses + 1,
    dueAt: new Date(now.getTime() + LAPSE_REQUEUE_MINUTES * MINUTE_MS).toISOString(),
    lastReviewedAt: now.toISOString(),
  };
}
