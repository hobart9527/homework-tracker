import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { completePrepSession, type ComputeVocabNextState } from "@/lib/prep/session";
import { applyFailedReview, applySuccessfulReview } from "@/lib/prep/srs";
import { createPrepAutoCheckinServer } from "@/lib/auto-checkins";

/**
 * Server-computed SRS transitions: the client's grade ("known"/"unknown")
 * only selects which transition applies to the current state; the state
 * itself never crosses the client boundary.
 */
const computeVocabNextState: ComputeVocabNextState = (current, result, now) =>
  result === "known"
    ? applySuccessfulReview(current, now)
    : applyFailedReview(current, now);

/**
 * POST /api/prep/sessions/complete
 *
 * Server-authoritative session completion. The client submits answers,
 * action states, timing, and vocabulary grades only; grading and SRS
 * transitions happen inside the service-role RPC (073). The caller must be
 * the child who owns the session — a parent completion is rejected before
 * any mutation (SCEN-SESS-19).
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  // Identity must come from the server-verified getUser(): getSession() reads
  // the cookie's stored user id, which a caller can tamper with to pass the
  // child-only check before this route invokes the service-role RPC.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { sessionId, childId, durationSeconds, answers, vocabGrades } = body as {
    sessionId?: string;
    childId?: string;
    durationSeconds?: number;
    answers?: unknown;
    vocabGrades?: unknown;
  };

  if (!sessionId || !childId) {
    return NextResponse.json(
      { error: "sessionId and childId are required" },
      { status: 400 }
    );
  }

  // Only the owning child completes a Prep Session. A household parent is an
  // authenticated caller too, and is rejected here before anything mutates.
  if (user.id !== childId) {
    return NextResponse.json(
      { error: "Only the child can complete their own Prep session" },
      { status: 403 }
    );
  }

  // Explicit existence/ownership read: a session the child cannot see (wrong
  // id, or another child's row filtered by RLS) is a 404, never a silent
  // success (SCEN-SESS-11).
  const { data: sessionRow, error: sessionError } = await supabase
    .from("prep_sessions")
    .select("id, child_id")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError) {
    return NextResponse.json({ error: sessionError.message }, { status: 500 });
  }
  if (!sessionRow) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }
  if (sessionRow.child_id !== childId) {
    return NextResponse.json(
      { error: "Session belongs to a different child" },
      { status: 403 }
    );
  }

  const serviceClient = await createServiceRoleClient();
  const completion = await completePrepSession({
    rpcClient: serviceClient,
    cardClient: supabase,
    sessionId,
    childId,
    durationSeconds: durationSeconds ?? 0,
    answers,
    vocabGrades,
    computeVocabNextState,
  });

  if (!completion.ok) {
    return NextResponse.json(
      { error: completion.error },
      { status: completion.status }
    );
  }

  const result = completion.result;

  // Idempotency: a retried completion replays the stored summary and must not
  // run a second Auto Check-in (SCEN-SESS-06).
  if (result.status === "already_completed") {
    return NextResponse.json({ ...result, checkin: null });
  }

  const checkin = await createPrepAutoCheckinServer({
    supabase,
    childId,
    sessionId,
    rawScore: result.rawScore,
    netScore: result.netScore,
  });

  // The child has no UPDATE grant on prep_sessions, so the check-in outcome is
  // recorded through the service role. A silent no-op here would misreport the
  // seam state, so a missing row is an explicit error (SCEN-SESS-11).
  const { data: updated, error: updateError } = await serviceClient
    .from("prep_sessions")
    .update({
      checkin_status: checkin.status,
      check_in_id: checkin.check_in_id ?? null,
    })
    .eq("id", sessionId)
    .select("id")
    .maybeSingle();

  if (updateError || !updated) {
    return NextResponse.json(
      {
        ...result,
        checkin,
        error: `Session completed but the check-in state could not be recorded: ${
          updateError?.message ?? "no row updated"
        }`,
      },
      { status: 500 }
    );
  }

  return NextResponse.json({ ...result, checkin });
}
