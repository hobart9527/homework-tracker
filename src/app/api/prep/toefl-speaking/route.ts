import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isToeflSpeakingUuid } from "@/lib/prep/toefl-speaking/contracts";
import { resolveToeflSpeakingAccess } from "@/lib/prep/toefl-speaking/access";

/**
 * GET /api/prep/toefl-speaking?childId=...
 *
 * Returns published TOEFL speaking prompts and the child's submission
 * summaries for an eligible TOEFL child or an owning parent. Identity comes
 * from the verified `getUser()`.
 *
 * The projection omits `lecture_script` and `audio_path`: the integrated
 * lecture transcript never crosses this boundary.
 */

const SAFE_PROMPT_COLUMNS =
  "id, slug, task_type, title, prompt, reading_passage, preparation_seconds, response_seconds, audio_status, audio_url, created_at";
const SAFE_SUBMISSION_COLUMNS =
  "id, prompt_id, task_type, transcript, duration_seconds, status, rubric, feedback, graded_at, created_at";

export async function GET(request: Request) {
  const supabase = await createClient();
  // SCEN-SPK-19: a tampered cookie must fail before any child or provider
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
  if (!isToeflSpeakingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }

  const access = await resolveToeflSpeakingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const service = await createServiceRoleClient();

  const { data: prompts, error: promptsError } = await service
    .from("prep_toefl_speaking_prompts")
    .select(SAFE_PROMPT_COLUMNS)
    .eq("status", "published")
    .order("created_at", { ascending: true });
  if (promptsError) {
    return NextResponse.json({ error: promptsError.message }, { status: 500 });
  }

  const { data: submissions, error: submissionsError } = await service
    .from("prep_toefl_speaking_submissions")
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
