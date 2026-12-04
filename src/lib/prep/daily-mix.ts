/**
 * Adaptive Daily Mix assembly. Due vocabulary reviews and due Mistake Vault
 * re-drills come before new targeted drills; the mix respects the child's
 * Prep tracks, serves only published curriculum items, keeps household-private
 * items inside their household, and stops at the configured time budget with
 * at most one final item allowed to complete the current drill.
 */
import type { PrepTrack } from "./activation";

export type DailyMixKind =
  | "vocab_review"
  | "mistake_redrill"
  | "verbal"
  | "reading"
  | "quantitative"
  | "listening";

export const VOCAB_REVIEW_MINUTES = 1;
export const MISTAKE_REDRILL_MINUTES = 2;

export type DueVocabReview = {
  cardId: string;
  estimatedMinutes?: number;
};

export type DueMistakeRedrill = {
  mistakeId: string;
  estimatedMinutes?: number;
};

export type DailyMixCandidate = {
  kind: "verbal" | "reading" | "quantitative" | "listening";
  refId: string;
  estimatedMinutes: number;
  /** Content track; items whose track is not enabled are excluded. */
  track?: PrepTrack | null;
  /** Curriculum status; anything but `published` is excluded. */
  status?: "draft" | "published" | "archived";
  /** Household-private owner; null means a shared global item. */
  parentId?: string | null;
};

export type DailyMixItem = {
  kind: DailyMixKind;
  refId: string;
  estimatedMinutes: number;
};

export type AssembleDailyMixInput = {
  budgetMinutes: number;
  dueVocab: DueVocabReview[];
  dueMistakes: DueMistakeRedrill[];
  candidates: DailyMixCandidate[];
  tracks: string[];
  /** Parent id of the child's household, for private-item filtering. */
  householdParentId: string | null;
};

export type DailyMix = {
  items: DailyMixItem[];
  totalMinutes: number;
  budgetMinutes: number;
};

/**
 * A candidate reaches a child only when it is published, visible to the
 * child's household, and on one of the child's Prep tracks.
 */
export function isCandidateEligible(
  candidate: DailyMixCandidate,
  context: { tracks: string[]; householdParentId: string | null }
): boolean {
  if (candidate.status !== undefined && candidate.status !== "published") {
    return false;
  }
  if (candidate.parentId != null && candidate.parentId !== context.householdParentId) {
    return false;
  }
  if (candidate.track != null && !context.tracks.includes(candidate.track)) {
    return false;
  }
  return true;
}

/**
 * Due reviews first (vocabulary, then Mistake Vault re-drills), then targeted
 * drills. Items are added until the budget is reached; the single item that
 * crosses the budget is kept so the current drill can complete, and nothing
 * is added after it.
 */
export function assembleDailyMix(input: AssembleDailyMixInput): DailyMix {
  const context = { tracks: input.tracks, householdParentId: input.householdParentId };
  const ordered: DailyMixItem[] = [
    ...input.dueVocab.map((review) => ({
      kind: "vocab_review" as const,
      refId: review.cardId,
      estimatedMinutes: review.estimatedMinutes ?? VOCAB_REVIEW_MINUTES,
    })),
    ...input.dueMistakes.map((redrill) => ({
      kind: "mistake_redrill" as const,
      refId: redrill.mistakeId,
      estimatedMinutes: redrill.estimatedMinutes ?? MISTAKE_REDRILL_MINUTES,
    })),
    ...input.candidates
      .filter((candidate) => isCandidateEligible(candidate, context))
      .map((candidate) => ({
        kind: candidate.kind,
        refId: candidate.refId,
        estimatedMinutes: candidate.estimatedMinutes,
      })),
  ];

  const items: DailyMixItem[] = [];
  let totalMinutes = 0;
  for (const item of ordered) {
    if (totalMinutes >= input.budgetMinutes) {
      break;
    }
    items.push(item);
    totalMinutes += item.estimatedMinutes;
  }

  return { items, totalMinutes, budgetMinutes: input.budgetMinutes };
}
