"use client";

import type { DailyMixItem, DailyMixKind } from "@/lib/prep/daily-mix";
import type { PrepSessionMode } from "@/lib/prep/contracts";
import type { DailyMixResponse, VerbalItem } from "./prepClient";

/**
 * Launcher → drill handoff. /prep assembles a session (mode, time budget, mix
 * queue) and stores it in sessionStorage; the verbal drill reads it back and
 * runs exactly what the launcher handed over: the plan's verbal items, both
 * synonym and analogy, in plan order, inside the plan's budget.
 */
export const PLAN_STORAGE_KEY = "prep.session-plan.v1";

/** The one mix kind the drill can run in this build. */
const LAUNCHABLE_KIND: DailyMixKind = "verbal";

const MIX_KINDS: readonly DailyMixKind[] = [
  "vocab_review",
  "mistake_redrill",
  "verbal",
  "reading",
  "quantitative",
  "listening",
];

export type PrepSessionPlan = {
  mode: PrepSessionMode;
  budgetMinutes: number;
  items: DailyMixItem[];
};

/**
 * The prefix of `items` that fits `budgetMinutes`, in order. This is the rule
 * of the server assembler (assembleDailyMix in src/lib/prep/daily-mix.ts): an
 * item starts while the running total is still under the budget, the single
 * item that crosses the budget is kept so the drill can finish, and nothing is
 * added after it. The same rule, so a mix the server already fitted is never
 * cut a second time; a stored plan can be stale or edited, so it is applied
 * again rather than trusted.
 */
export function fitToBudget(
  items: DailyMixItem[],
  budgetMinutes: number
): DailyMixItem[] {
  const fitted: DailyMixItem[] = [];
  let minutes = 0;
  for (const item of items) {
    if (minutes >= budgetMinutes) break;
    fitted.push(item);
    minutes += item.estimatedMinutes;
  }
  return fitted;
}

/**
 * One item of a session that the drill cannot run in this build (PREP5-2),
 * with the 1-based position it holds in the session.
 */
export type DeferredMixItem = DailyMixItem & { position: number };

export type LaunchDecision =
  | { launchable: true; plan: PrepSessionPlan; deferred: DeferredMixItem[] }
  | { launchable: false; deferred: DeferredMixItem[] };

/**
 * What a launcher does with an assembled mix: hand the drill the plan when at
 * least one verbal item fits the budget, or report that nothing can start.
 * `deferred` lists the other items of the fitted session in session order,
 * one entry per item with its position: a kind that appears twice keeps both
 * places, so nothing in the mix is dropped or folded away silently.
 */
export function decideLaunch(
  sessionMix: DailyMixResponse | null,
  mode: PrepSessionMode
): LaunchDecision {
  if (!sessionMix) return { launchable: false, deferred: [] };
  const items = fitToBudget(sessionMix.items, sessionMix.budgetMinutes);
  const deferred: DeferredMixItem[] = items.flatMap((item, index) =>
    item.kind === LAUNCHABLE_KIND ? [] : [{ ...item, position: index + 1 }]
  );
  if (!items.some((item) => item.kind === LAUNCHABLE_KIND)) {
    return { launchable: false, deferred };
  }
  return {
    launchable: true,
    deferred,
    plan: { mode, budgetMinutes: sessionMix.budgetMinutes, items },
  };
}

/**
 * The drill queue. Without a plan it is the standalone listing. With a plan it
 * is the plan's verbal items, in plan order, by item id and regardless of
 * whether each is a synonym or an analogy; only items that fit the budget and
 * are still listed are runnable. A plan that resolves to nothing yields an
 * empty queue rather than a substitute listing.
 */
export function buildDrillQueue(
  plan: PrepSessionPlan | null,
  listed: VerbalItem[]
): VerbalItem[] {
  if (!plan) return listed;
  const listedById = new Map(listed.map((item) => [item.id, item]));
  const queue: VerbalItem[] = [];
  for (const entry of fitToBudget(plan.items, plan.budgetMinutes)) {
    if (entry.kind !== LAUNCHABLE_KIND) continue;
    const item = listedById.get(entry.refId);
    // First occurrence only: the server stores one attempt per item and session.
    if (item && !queue.includes(item)) queue.push(item);
  }
  return queue;
}

export type QuantitativeQueue = {
  itemIds: string[];
  mistakeIds: string[];
};

/**
 * The quantitative drill's scheduled refs. `quantitative` entries are stored
 * item ids; `mistake_redrill` entries are mistake ids the server resolves to
 * their quantitative `item_ref_id`. Due mistakes keep their plan position in
 * `mistakeIds`, targeted drills keep theirs in `itemIds`, and each list is
 * deduplicated because one session stores one attempt per item.
 */
export function buildQuantitativeQueue(
  plan: PrepSessionPlan | null
): QuantitativeQueue {
  if (!plan) return { itemIds: [], mistakeIds: [] };
  const queue: QuantitativeQueue = { itemIds: [], mistakeIds: [] };
  for (const entry of fitToBudget(plan.items, plan.budgetMinutes)) {
    if (entry.kind === "quantitative") {
      if (!queue.itemIds.includes(entry.refId)) queue.itemIds.push(entry.refId);
    } else if (entry.kind === "mistake_redrill") {
      if (!queue.mistakeIds.includes(entry.refId)) queue.mistakeIds.push(entry.refId);
    }
  }
  return queue;
}

export type ListeningQueue = {
  lectureIds: string[];
  mistakeIds: string[];
};

/**
 * The listening drill's scheduled refs. `listening` entries are lecture ids;
 * `mistake_redrill` entries are mistake ids the server resolves to their
 * listening question's lecture. Mistakes keep their plan position, targeted
 * drills keep theirs, and each list is deduplicated.
 */
export function buildListeningQueue(
  plan: PrepSessionPlan | null
): ListeningQueue {
  if (!plan) return { lectureIds: [], mistakeIds: [] };
  const queue: ListeningQueue = { lectureIds: [], mistakeIds: [] };
  for (const entry of fitToBudget(plan.items, plan.budgetMinutes)) {
    if (entry.kind === "listening") {
      if (!queue.lectureIds.includes(entry.refId)) queue.lectureIds.push(entry.refId);
    } else if (entry.kind === "mistake_redrill") {
      if (!queue.mistakeIds.includes(entry.refId)) queue.mistakeIds.push(entry.refId);
    }
  }
  return queue;
}

function isQueueItem(value: unknown): value is DailyMixItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    MIX_KINDS.includes(item.kind as DailyMixKind) &&
    typeof item.refId === "string" &&
    typeof item.estimatedMinutes === "number" &&
    Number.isFinite(item.estimatedMinutes)
  );
}

/** The stored plan, or null when there is none or it is not shaped like one. */
export function readPlan(): PrepSessionPlan | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PLAN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed.mode === "daily_mix" || parsed.mode === "section_block") &&
      typeof parsed.budgetMinutes === "number" &&
      Number.isFinite(parsed.budgetMinutes) &&
      parsed.budgetMinutes > 0 &&
      Array.isArray(parsed.items) &&
      parsed.items.every(isQueueItem)
    ) {
      return parsed as unknown as PrepSessionPlan;
    }
    return null;
  } catch {
    return null;
  }
}

export function writePlan(plan: PrepSessionPlan): void {
  try {
    window.sessionStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify(plan));
  } catch {
    // sessionStorage unavailable: the drill falls back to a standalone run.
  }
}
