import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isToeflWritingUuid } from "@/lib/prep/toefl-writing/contracts";
import { resolveToeflWritingAccess } from "@/lib/prep/toefl-writing/access";

/**
 * GET /api/prep/toefl-writing?childId=...
 *
 * Returns published TOEFL writing prompts and the child's submission
 * summaries for an eligible TOEFL child or an owning parent. Identity comes
 * from the verified `getUser()`.
 *
 * The projection omits `lecture_script` and `audio_path`: the integrated
 * lecture transcript never crosses this boundary. Submission summaries omit
 * the essay; the drill keeps the draft client-side.
 */

const SAFE_PROMPT_COLUMNS =
  "id, slug, task_type, title, prompt, reading_passage, discussion_posts, word_min, word_max, time_limit_seconds, audio_status, audio_url, created_at";
const SAFE_SUBMISSION_COLUMNS =
  "id, prompt_id, task_type, status, word_count, duration_seconds, rubric, feedback, graded_at, created_at";

export async function GET(request: Request) {
  const supabase = await createClient();
  // SCEN-PTW-19: a tampered cookie must fail before any child or provider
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
  if (!isToeflWritingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }

  const access = await resolveToeflWritingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const service = await createServiceRoleClient();

  const { data: prompts, error: promptsError } = await service
    .from("prep_toefl_writing_prompts")
    .select(SAFE_PROMPT_COLUMNS)
    .eq("status", "published")
    .order("created_at", { ascending: true });
  if (promptsError) {
    return NextResponse.json({ error: promptsError.message }, { status: 500 });
  }

  const { data: submissions, error: submissionsError } = await service
    .from("prep_toefl_writing_submissions")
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
