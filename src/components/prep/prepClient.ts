"use client";

import type { PrepCheckinStatus } from "./PrepCheckinBanner";
import type {
  PrepActionState,
  PrepDomain,
} from "@/lib/prep/contracts";

/**
 * Client-side Prep session seam. All state comes from the server: the session
 * row is created by `prep_start_session` (071), graded by
 * `POST /api/prep/sessions/complete` (073 via the route), and the check-in
 * outcome is whatever the completion response reports — never a local guess.
 */

/**
 * One drill option as stored in the `options` JSONB column. Elements are
 * plain strings (SSAT choice words); `{ label, text }` objects from the
 * reading quiz format are tolerated and flattened to their text.
 */
export type VerbalOption = string | { label?: string; text?: string };

export type VerbalItem = {
  id: string;
  source_type: string;
  item_type: "synonym" | "analogy";
  difficulty_level: string;
  stem: string;
  bridge_type: string | null;
  bridge_sentence: string | null;
  /** JSONB `options` array. The answer key and explanation stay server-side. */
  options: VerbalOption[];
  vocab_tier: string;
  status: string;
  parent_id: string | null;
};

/** Flattens one options element to its display text. */
export function verbalOptionText(option: VerbalOption): string {
  if (typeof option === "string") return option;
  return option.text ?? option.label ?? "";
}

export type DailyMixItem = {
  kind:
    | "vocab_review"
    | "mistake_redrill"
    | "verbal"
    | "reading"
    | "quantitative"
    | "listening";
  refId: string;
  estimatedMinutes: number;
};

export type DailyMixResponse = {
  mode: "daily_mix" | "section_block";
  budgetMinutes: number;
  totalMinutes: number;
  items: DailyMixItem[];
};

export type CompletionSummary = {
  status: "completed" | "already_completed";
  sessionId: string;
  rawScore: number;
  netScore: number;
  correct: number;
  incorrect: number;
  skipped: number;
  attempts: number;
  vocabApplied: number;
};

/**
 * One graded attempt in the completion response (073 `items` array). The
 * explanation is the graded item's stored text, sent by the server only after
 * grading — never part of the pre-submission listing. `explanation` is null
 * when the item has none.
 */
export type CompletionItem = {
  itemRefId: string;
  domain: PrepDomain;
  isCorrect: boolean;
  actionState: PrepActionState;
  explanation: string | null;
};

export type CompletionResponse = CompletionSummary & {
  items?: CompletionItem[];
  checkin: {
    status: PrepCheckinStatus;
    check_in_id?: string;
    reason?: string;
    homework_id: string | null;
  } | null;
  /** Present only when the route could not record the check-in state. */
  error?: string;
};

/**
 * One answered item in the drill. The client tracks what the child did; the
 * completion response only reports aggregates, so per-item correctness is
 * never displayed (the answer key never crosses the client boundary).
 */
export type AttemptRecord = {
  itemRefId: string;
  domain: PrepDomain;
  selectedAnswer: string | null;
  actionState: PrepActionState;
  timeSpentMs: number;
};

export type SessionAnswer = {
  itemRefId: string;
  domain: PrepDomain;
  selectedAnswer: string | null;
  actionState: PrepActionState;
  timeSpentMs: number;
};

const CHECKIN_STATUSES: readonly PrepCheckinStatus[] = [
  "created",
  "deduped",
  "skipped",
  "failed",
];

/**
 * Maps the completion response onto the honest check-in state. Only the four
 * known statuses pass through; anything else — a missing check-in object
 * (e.g. `already_completed` replays) or an unexpected runtime string —
 * normalizes to `unknown`, never success.
 */
export function resolveCheckinStatus(
  response: CompletionResponse
): PrepCheckinStatus | "unknown" {
  if (response.checkin && CHECKIN_STATUSES.includes(response.checkin.status)) {
    return response.checkin.status;
  }
  return "unknown";
}

export async function startPrepSession(
  childId: string,
  sessionMode: "daily_mix" | "section_block",
  prepTrack: "ssat" | "toefl" | "mixed"
): Promise<string> {
  const { createClient } = await import("@/lib/supabase/client");
  const supabase = createClient();
  const { data, error } = await supabase.rpc("prep_start_session", {
    p_child_id: childId,
    p_session_mode: sessionMode,
    p_prep_track: prepTrack,
  });
  if (error || !data || typeof data.id !== "string") {
    throw new Error(error?.message ?? "prep_start_session returned no session");
  }
  return data.id;
}

export async function completePrepSession(
  sessionId: string,
  childId: string,
  durationSeconds: number,
  answers: SessionAnswer[]
): Promise<CompletionResponse> {
  const response = await fetch("/api/prep/sessions/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId,
      childId,
      durationSeconds,
      answers,
    }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(body?.error ?? `completion failed: ${response.status}`);
  }
  return (await response.json()) as CompletionResponse;
}
