import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isWritingUuid } from "@/lib/prep/writing/contracts";
import { resolveWritingAccess } from "@/lib/prep/writing/access";

/**
 * GET /api/prep/writing?childId=...
 *
 * Returns published writing prompts and the child's submission summaries for
 * an eligible SSAT child or an owning parent. Identity comes from the verified
 * `getUser()`. The projection intentionally omits the essay: the drill keeps
 * the draft client-side and the summary only needs status, score and times.
 */

const SAFE_PROMPT_COLUMNS = "id, slug, genre, title, prompt, created_at";
const SAFE_SUBMISSION_COLUMNS =
  "id, prompt_id, status, word_count, duration_seconds, rubric, feedback, graded_at, created_at";

export async function GET(request: Request) {
  const supabase = await createClient();
  // SCEN-WRITE-16: a tampered cookie must fail before any child or provider
  // lookup.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const childId = searchParams.get("childId") ?? "";
  if (!isWritingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }

  const access = await resolveWritingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const service = await createServiceRoleClient();

  const { data: prompts, error: promptsError } = await service
    .from("prep_writing_prompts")
    .select(SAFE_PROMPT_COLUMNS)
    .eq("status", "published")
    .order("created_at", { ascending: true });
  if (promptsError) {
    return NextResponse.json({ error: promptsError.message }, { status: 500 });
  }

  const { data: submissions, error: submissionsError } = await service
    .from("prep_writing_submissions")
    .select(SAFE_SUBMISSION_COLUMNS)
    .eq("child_id", childId)
    .order("created_at", { ascending: false });
  if (submissionsError) {
    return NextResponse.json({ error: submissionsError.message }, { status: 500 });
  }

  return NextResponse.json({
    prompts: prompts ?? [],
    submissions: submissions ?? [],
  });
}
