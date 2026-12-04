/**
 * Mistake Vault domain logic (prep-mistake-vault capability).
 *
 * Ownership split: the database owns capture and scheduling writes
 * (`complete_prep_session` in 073 re-queues wrong/skipped answers;
 * `prep_reclassify_mistake` in 071 is the only client-reachable mutation).
 * This module owns the TypeScript side: the root-cause whitelist, due-queue
 * eligibility, and the checked RPC call with explicit error mapping.
 */
import type {
  MistakeRootCause,
  MistakeStatus,
} from "@/lib/prep/contracts";

/** Root-cause taxonomy, mirroring the CHECK constraint in 071. */
export const MISTAKE_ROOT_CAUSES: readonly MistakeRootCause[] = [
  "unknown_vocab",
  "bridge_misread",
  "inference_gap",
  "careless",
  "pacing_timeout",
  "unclassified",
];

export const DEFAULT_MISTAKE_ROOT_CAUSE: MistakeRootCause = "unclassified";

export const MISTAKE_STATUSES: readonly MistakeStatus[] = [
  "active",
  "mastered",
];

export function isMistakeRootCause(value: unknown): value is MistakeRootCause {
  return (
    typeof value === "string" &&
    (MISTAKE_ROOT_CAUSES as readonly string[]).includes(value)
  );
}

export type MistakeEntry = {
  id: string;
  child_id: string;
  domain: string;
  item_ref_id: string | null;
  custom_snapshot: Record<string, unknown> | null;
  root_cause: string;
  status: string;
  next_review_at: string;
  review_streak: number;
  source: string;
  created_at: string;
};

type SupabaseLike = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
  // PromiseLike, not Promise: the Supabase rpc() returns a PostgrestFilterBuilder,
  // which is awaitable but has no catch/finally.
  rpc: (
    name: string,
    args: Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => PromiseLike<{ data: any; error: { message: string } | null }>;
};

/**
 * Due-queue eligibility (SCEN-VAULT-07/08/09): an entry is eligible for the
 * next Adaptive Daily Mix when it is active and its review time has arrived.
 * Mastered entries never return, whatever their stored review time says.
 */
export function isMistakeDue(
  entry: Pick<MistakeEntry, "status" | "next_review_at">,
  now: Date = new Date()
): boolean {
  if (entry.status !== "active") return false;
  const dueAt = new Date(entry.next_review_at).getTime();
  return Number.isFinite(dueAt) && dueAt <= now.getTime();
}

export function filterDueMistakes<
  T extends Pick<MistakeEntry, "status" | "next_review_at">
>(entries: T[], now: Date = new Date()): T[] {
  return entries.filter((entry) => isMistakeDue(entry, now));
}

/**
 * Loads the entries due for review right now, oldest first. The query mirrors
 * idx_prep_mistakes_due_review (status active, next_review_at), so the index
 * serves it directly.
 */
export async function listDueMistakes(
  supabase: SupabaseLike,
  childId: string,
  now: Date = new Date()
): Promise<
  | { ok: true; entries: MistakeEntry[] }
  | { ok: false; status: number; error: string }
> {
  const { data, error } = await supabase
    .from("prep_mistakes")
    .select("*")
    .eq("child_id", childId)
    .eq("status", "active")
    .lte("next_review_at", now.toISOString())
    .order("next_review_at", { ascending: true });

  if (error) {
    return { ok: false, status: 500, error: error.message };
  }
  // Belt and braces: apply the eligibility rule in TypeScript as well, so a
  // mastered row with a past review time can never leak back into the queue.
  return { ok: true, entries: filterDueMistakes(data ?? [], now) };
}

export type ReclassifyResult =
  | { ok: true; mistake: MistakeEntry }
  | { ok: false; status: number; error: string };

/**
 * Reclassifies one entry through `prep_reclassify_mistake`. Validation runs
 * before the RPC so an invalid root cause is rejected without touching the
 * stored row (SCEN-VAULT-06). Review scheduling is never writable here; the
 * RPC keeps `next_review_at` and `review_streak` untouched.
 */
export async function reclassifyMistake(
  supabase: SupabaseLike,
  input: {
    mistakeId: string;
    rootCause?: string | null;
    status?: string | null;
  }
): Promise<ReclassifyResult> {
  if (!input.mistakeId) {
    return { ok: false, status: 400, error: "mistakeId is required" };
  }
  if (input.rootCause != null && !isMistakeRootCause(input.rootCause)) {
    return {
      ok: false,
      status: 400,
      error: `rootCause is not a supported root cause: ${input.rootCause}`,
    };
  }
  if (
    input.status != null &&
    !(MISTAKE_STATUSES as readonly string[]).includes(input.status)
  ) {
    return {
      ok: false,
      status: 400,
      error: `status must be active or mastered: ${input.status}`,
    };
  }

  const { data, error } = await supabase.rpc("prep_reclassify_mistake", {
    p_mistake_id: input.mistakeId,
    p_root_cause: input.rootCause ?? null,
    p_status: input.status ?? null,
  });

  if (error) {
    return { ok: false, ...mapPrepRpcError(error.message) };
  }
  if (!data) {
    // The RPC raises PREP_FORBIDDEN on a missing or foreign row; a null return
    // would be an RLS no-op and must surface explicitly, never as success.
    return { ok: false, status: 404, error: "mistake entry not found" };
  }
  return { ok: true, mistake: data as MistakeEntry };
}

export type MistakeCaptureResult =
  | { ok: true; captured: number }
  | { ok: false; error: string };

/**
 * Captures Prep reading mistakes from outside a Prep Session (SCEN-VAULT-03):
 * the exam-reader quiz path grades and stores its own attempts, so the wrong
 * answers are recorded here through the trusted service-role client — clients
 * hold no INSERT grant on prep_mistakes.
 *
 * Mirrors the wrong-answer branch of complete_prep_session (073): one entry
 * per (child_id, domain, item_ref_id), re-queued due now on a repeat miss,
 * with root_cause never touched — it stays `unclassified` unless a parent or
 * child already classified it. PostgREST cannot express the partial unique
 * index's WHERE predicate in an upsert, so this reads existing entries first;
 * an insert that loses the race to the unique index (23505) falls back to
 * re-opening the winner's row and the rest of the batch still runs.
 */
export async function captureReadingMistakes(
  service: SupabaseLike,
  childId: string,
  questionIds: string[],
  now: Date = new Date()
): Promise<MistakeCaptureResult> {
  const ids = [...new Set(questionIds)];
  if (ids.length === 0) return { ok: true, captured: 0 };

  const { data: existing, error: readError } = await service
    .from("prep_mistakes")
    .select("id, item_ref_id")
    .eq("child_id", childId)
    .eq("domain", "reading")
    .in("item_ref_id", ids);
  if (readError) {
    return { ok: false, error: readError.message };
  }

  const existingByRef = new Map(
    (existing ?? []).map((row: { id: string; item_ref_id: string }) => [row.item_ref_id, row.id] as const)
  );
  const nowIso = now.toISOString();

  for (const questionId of ids) {
    const existingId = existingByRef.get(questionId);
    if (existingId) {
      // Repeat miss: re-open the entry and reset the review schedule. The
      // stored root_cause and id are kept, exactly as in 073.
      const { error: updateError } = await service
        .from("prep_mistakes")
        .update({ status: "active", review_streak: 0, next_review_at: nowIso })
        .eq("id", existingId);
      if (updateError) {
        return { ok: false, error: updateError.message };
      }
      continue;
    }
    const { error: insertError } = await service
      .from("prep_mistakes")
      .insert({
        child_id: childId,
        domain: "reading",
        item_ref_id: questionId,
        source: "auto_drill",
        next_review_at: nowIso,
      });
    if (!insertError) {
      continue;
    }
    if ((insertError as { code?: string }).code !== "23505") {
      return { ok: false, error: insertError.message };
    }
    // A concurrent capture inserted this (child, domain, item) between the
    // read above and this insert. Re-open the winner's row instead of
    // aborting, so the remaining items of the batch are still captured.
    const { data: raced, error: raceReadError } = await service
      .from("prep_mistakes")
      .select("id")
      .eq("child_id", childId)
      .eq("domain", "reading")
      .eq("item_ref_id", questionId)
      .maybeSingle();
    if (raceReadError || !raced) {
      return {
        ok: false,
        error: raceReadError?.message ?? "insert conflicted but no existing entry was found",
      };
    }
    const { error: raceUpdateError } = await service
      .from("prep_mistakes")
      .update({ status: "active", review_streak: 0, next_review_at: nowIso })
      .eq("id", (raced as { id: string }).id);
    if (raceUpdateError) {
      return { ok: false, error: raceUpdateError.message };
    }
  }
  return { ok: true, captured: ids.length };
}

/** Maps the frozen RPC error protocol (contracts.ts) to HTTP-style outcomes. */
export function mapPrepRpcError(message: string): {
  status: number;
  error: string;
} {
  if (message.startsWith("PREP_FORBIDDEN") || message.startsWith("PREP_SESSION_FORBIDDEN")) {
    return { status: 403, error: message };
  }
  if (message.startsWith("PREP_SESSION_NOT_FOUND")) {
    return { status: 404, error: message };
  }
  if (
    message.startsWith("PREP_INPUT_INVALID") ||
    message.startsWith("PREP_ITEM_NOT_FOUND") ||
    message.startsWith("PREP_CARD_NOT_FOUND")
  ) {
    return { status: 400, error: message };
  }
  if (message.startsWith("PREP_SRS_CONFLICT")) {
    return { status: 409, error: message };
  }
  return { status: 500, error: message };
}
