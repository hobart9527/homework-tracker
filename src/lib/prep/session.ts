/**
 * Prep Session completion orchestration (prep-session-and-insights capability).
 *
 * `complete_prep_session` (073) is the single server-authoritative writer and
 * is service-role only; this module is the handler-side wrapper that the
 * completion route calls. It owns:
 *   - payload sanitization (client-claimed correctness never reaches the RPC),
 *   - building `p_vocab_updates` from server-side card state and an injected
 *     SRS transition (never from the client),
 *   - the PREP_SRS_CONFLICT retry protocol, and
 *   - the frozen error-protocol mapping.
 *
 * The SRS algorithm itself is owned by src/lib/prep/srs.ts (PREP-2). It is
 * injected as `computeVocabNextState` so this module never duplicates the
 * algorithm; the completion route rejects payloads that carry vocabulary
 * grades until that module lands, rather than silently dropping the review.
 */
import type {
  CompletePrepSessionResult,
  PrepActionState,
  PrepDomain,
  SrsState,
} from "@/lib/prep/contracts";
import { isPrepDomain } from "@/lib/prep/import";
import { mapPrepRpcError } from "@/lib/prep/mistakes";

export const PREP_ACTION_STATES: readonly PrepActionState[] = [
  "answered",
  "skipped",
  "flagged_guess",
];

export type SessionAnswerInput = {
  itemRefId: string;
  domain: PrepDomain;
  selectedAnswer: string | null;
  actionState: PrepActionState;
  timeSpentMs: number;
};

export type VocabGradeInput = { cardId: string; result: "known" | "unknown" };

export type ComputeVocabNextState = (
  current: SrsState,
  result: VocabGradeInput["result"],
  now: Date
) => SrsState;

export const SRS_CONFLICT_MAX_RETRIES = 3;

type RpcClient = {
  rpc: (
    name: string,
    args: Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => PromiseLike<{ data: any; error: { message: string } | null }>;
};

type FromClient = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
};

/**
 * Whitelists the answer payload down to the fields the RPC grades from. Any
 * client-claimed correctness (`isCorrect`, `correct`, score fields) is
 * stripped here, so the RPC only ever sees answers, action states, and timing
 * (SCEN-SESS-05).
 */
export function sanitizeSessionAnswers(
  raw: unknown
): { ok: true; answers: SessionAnswerInput[] } | { ok: false; error: string } {
  if (raw == null) return { ok: true, answers: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "answers must be an array" };
  }
  const answers: SessionAnswerInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `answers[${i}] must be an object` };
    }
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.itemRefId !== "string" ||
      candidate.itemRefId.trim() === ""
    ) {
      return { ok: false, error: `answers[${i}].itemRefId must be a non-empty string` };
    }
    if (!isPrepDomain(candidate.domain)) {
      return {
        ok: false,
        error: `answers[${i}].domain must be verbal_synonym, verbal_analogy, reading, quantitative, or listening`,
      };
    }
    if (
      typeof candidate.actionState !== "string" ||
      !(PREP_ACTION_STATES as readonly string[]).includes(candidate.actionState)
    ) {
      return {
        ok: false,
        error: `answers[${i}].actionState must be answered, skipped, or flagged_guess`,
      };
    }
    if (
      candidate.selectedAnswer != null &&
      typeof candidate.selectedAnswer !== "string"
    ) {
      return { ok: false, error: `answers[${i}].selectedAnswer must be a string or null` };
    }
    const rawTimeSpentMs = candidate.timeSpentMs ?? 0;
    if (typeof rawTimeSpentMs !== "number" || !Number.isFinite(rawTimeSpentMs)) {
      return { ok: false, error: `answers[${i}].timeSpentMs must be a number` };
    }
    const timeSpentMs = Math.max(0, Math.floor(rawTimeSpentMs));
    answers.push({
      itemRefId: candidate.itemRefId,
      domain: candidate.domain,
      selectedAnswer:
        candidate.actionState === "skipped"
          ? null
          : (candidate.selectedAnswer as string | null) ?? null,
      actionState: candidate.actionState as PrepActionState,
      timeSpentMs,
    });
  }
  return { ok: true, answers };
}

export function sanitizeVocabGrades(
  raw: unknown
): { ok: true; grades: VocabGradeInput[] } | { ok: false; error: string } {
  if (raw == null) return { ok: true, grades: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "vocabGrades must be an array" };
  }
  const grades: VocabGradeInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `vocabGrades[${i}] must be an object` };
    }
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.cardId !== "string" || candidate.cardId.trim() === "") {
      return { ok: false, error: `vocabGrades[${i}].cardId must be a non-empty string` };
    }
    if (candidate.result !== "known" && candidate.result !== "unknown") {
      return { ok: false, error: `vocabGrades[${i}].result must be known or unknown` };
    }
    grades.push({ cardId: candidate.cardId, result: candidate.result });
  }
  return { ok: true, grades };
}

export type CompletionOutcome =
  | { ok: true; result: CompletePrepSessionResult }
  | { ok: false; status: number; error: string };

type VocabCardRow = {
  id: string;
  child_id: string;
  srs_state: SrsState | null;
};

async function buildVocabUpdates(
  cardClient: FromClient,
  childId: string,
  grades: VocabGradeInput[],
  computeVocabNextState: ComputeVocabNextState,
  now: Date
): Promise<
  | { ok: true; updates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> }
  | { ok: false; status: number; error: string }
> {
  const updates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> = [];
  for (const grade of grades) {
    const { data, error } = await cardClient
      .from("prep_vocab_cards")
      .select("id, child_id, srs_state")
      .eq("id", grade.cardId)
      .maybeSingle();
    if (error) {
      return { ok: false, status: 500, error: error.message };
    }
    const card = data as VocabCardRow | null;
    if (!card || card.child_id !== childId) {
      return {
        ok: false,
        status: 400,
        error: `PREP_CARD_NOT_FOUND:${grade.cardId}`,
      };
    }
    const current = card.srs_state;
    const expectedRevision =
      current && typeof current.revision === "number" ? current.revision : 0;
    if (!current) {
      return {
        ok: false,
        status: 400,
        error: `vocabulary card ${grade.cardId} has no SRS state to transition from`,
      };
    }
    updates.push({
      cardId: grade.cardId,
      expectedRevision,
      nextState: computeVocabNextState(current, grade.result, now),
    });
  }
  return { ok: true, updates };
}

/**
 * Runs one session completion through the server-only RPC. On a stale SRS
 * revision (`PREP_SRS_CONFLICT:<cardId>`) the whole completion is retried with
 * freshly read card state, at most SRS_CONFLICT_MAX_RETRIES times, matching
 * the frozen protocol; the RPC's own idempotency makes a retry safe.
 */
export async function completePrepSession(input: {
  rpcClient: RpcClient;
  cardClient: FromClient;
  sessionId: string;
  childId: string;
  durationSeconds: number;
  answers: unknown;
  vocabGrades?: unknown;
  computeVocabNextState?: ComputeVocabNextState;
  now?: Date;
}): Promise<CompletionOutcome> {
  const now = input.now ?? new Date();

  if (!input.sessionId || !input.childId) {
    return { ok: false, status: 400, error: "sessionId and childId are required" };
  }
  if (
    typeof input.durationSeconds !== "number" ||
    !Number.isFinite(input.durationSeconds) ||
    input.durationSeconds < 0
  ) {
    return {
      ok: false,
      status: 400,
      error: "durationSeconds must be zero or positive",
    };
  }

  const answersResult = sanitizeSessionAnswers(input.answers);
  if (!answersResult.ok) return { ok: false, status: 400, error: answersResult.error };

  const gradesResult = sanitizeVocabGrades(input.vocabGrades);
  if (!gradesResult.ok) return { ok: false, status: 400, error: gradesResult.error };

  if (gradesResult.grades.length > 0 && !input.computeVocabNextState) {
    // Loud refusal: dropping a vocabulary review silently would lose the
    // child's SRS progress. Callers (e.g. the sessions/complete route) must
    // wire computeVocabNextState from src/lib/prep/srs.ts.
    return {
      ok: false,
      status: 409,
      error: "vocab review unavailable: no SRS transition provider is configured",
    };
  }

  for (let attempt = 1; attempt <= SRS_CONFLICT_MAX_RETRIES; attempt += 1) {
    let vocabUpdates: Array<{ cardId: string; expectedRevision: number; nextState: SrsState }> = [];
    if (gradesResult.grades.length > 0) {
      const built = await buildVocabUpdates(
        input.cardClient,
        input.childId,
        gradesResult.grades,
        input.computeVocabNextState!,
        now
      );
      if (!built.ok) return { ok: false, status: built.status, error: built.error };
      vocabUpdates = built.updates;
    }

    const { data, error } = await input.rpcClient.rpc("complete_prep_session", {
      p_session_id: input.sessionId,
      p_child_id: input.childId,
      p_duration_seconds: Math.floor(input.durationSeconds),
      p_answers: answersResult.answers,
      p_vocab_updates: vocabUpdates,
    });

    if (error) {
      if (
        error.message.startsWith("PREP_SRS_CONFLICT") &&
        attempt < SRS_CONFLICT_MAX_RETRIES
      ) {
        // Stale revision: re-read the cards and retry the whole completion.
        continue;
      }
      return { ok: false, ...mapPrepRpcError(error.message) };
    }
    if (!data || typeof data !== "object") {
      return {
        ok: false,
        status: 500,
        error: "complete_prep_session returned no result",
      };
    }
    const result = data as CompletePrepSessionResult;
    // Defensive normalization: the frozen contract carries a per-attempt
    // `items` review array; an RPC image that predates it yields undefined,
    // which callers would otherwise crash on. Normalize to an empty array —
    // never fabricate explanations the server did not send.
    if (!Array.isArray(result.items)) {
      result.items = [];
    }
    return { ok: true, result };
  }

  return {
    ok: false,
    status: 409,
    error: "PREP_SRS_CONFLICT: vocabulary cards changed during completion",
  };
}
