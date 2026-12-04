import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import {
  TOEFL_WRITING_ESSAY_MAX_CHARS,
  capToeflWritingDuration,
  countToeflWritingWords,
  isToeflWritingUuid,
  type ToeflWritingTaskType,
} from "@/lib/prep/toefl-writing/contracts";
import { resolveToeflWritingAccess } from "@/lib/prep/toefl-writing/access";
import {
  gradeToeflWriting,
  type ToeflWritingGradeResult,
} from "@/lib/prep/toefl-writing/grader";

/**
 * POST /api/prep/toefl-writing/submit
 *
 * Body for a new essay: `{ childId, promptId, essay, durationSeconds? }`.
 * Body for a retry: `{ childId, submissionId }`.
 *
 * The verified child is the only caller allowed to submit. The server reads
 * the prompt's `task_type` and time limit, computes the word count, caps the
 * reported duration at that prompt's limit plus grace, stores the row as
 * `grading` before calling the provider, and writes the result with a
 * conditional update that never matches an already-graded row. Retries from
 * `grading_unavailable` or `grading_failed` use the stored essay; a graded row
 * is returned untouched and makes no provider call. No client-supplied score,
 * rubric or task type is ever read.
 */

const SUBMISSION_ROW_COLUMNS =
  "id, child_id, prompt_id, task_type, essay, word_count, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at";

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

type SubmissionRow = {
  id: string;
  child_id: string;
  prompt_id: string;
  task_type: ToeflWritingTaskType;
  essay: string;
  word_count: number;
  duration_seconds: number;
  status: string;
  rubric: unknown;
  feedback: unknown;
  graded_at: string | null;
  created_at: string;
  updated_at: string;
};

type PromptRow = {
  id: string;
  title: string;
  prompt: string;
  task_type: ToeflWritingTaskType;
  reading_passage: string | null;
  time_limit_seconds: number;
};

const MAX_CONCURRENT_READS = 10;
const CONCURRENT_READ_MS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readSubmission(
  service: ServiceClient,
  submissionId: string,
  childId: string
): Promise<{ row: SubmissionRow | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_submissions")
    .select(SUBMISSION_ROW_COLUMNS)
    .eq("id", submissionId)
    .eq("child_id", childId)
    .maybeSingle();
  if (error) return { row: null, error: error.message };
  return { row: (data as SubmissionRow | null) ?? null, error: null };
}

/**
 * A losing concurrent retry re-reads; if the winner is still grading, it waits
 * briefly so the caller observes the stored outcome instead of a transient
 * state. A stuck `grading` row is returned as-is and stays retryable.
 */
async function readSettled(
  service: ServiceClient,
  submissionId: string,
  childId: string
): Promise<{ row: SubmissionRow | null; error: string | null }> {
  for (let attempt = 0; attempt < MAX_CONCURRENT_READS; attempt += 1) {
    const result = await readSubmission(service, submissionId, childId);
    if (result.error || !result.row || result.row.status !== "grading") return result;
    await sleep(CONCURRENT_READ_MS);
  }
  return readSubmission(service, submissionId, childId);
}

function submissionResponse(row: SubmissionRow) {
  return NextResponse.json({
    submission: {
      id: row.id,
      prompt_id: row.prompt_id,
      task_type: row.task_type,
      status: row.status,
      word_count: row.word_count,
      duration_seconds: row.duration_seconds,
      rubric: row.rubric,
      feedback: row.feedback,
      graded_at: row.graded_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
  });
}

async function finishGrading(
  service: ServiceClient,
  row: SubmissionRow,
  prompt: PromptRow,
  mode: "new" | "retry" = "new"
): Promise<Response> {
  let target = row;

  // SCEN-PTW-15: a retry claims the row before any provider call. The
  // conditional UPDATE is the mutex: of two concurrent retries, only the
  // claimant grades. The loser waits for the stored outcome and never calls
  // the provider. A row already `grading` (an in-flight first attempt) is
  // never graded a second time.
  if (mode === "retry" && target.status === "grading") {
    const settled = await readSettled(service, target.id, target.child_id);
    if (settled.row) return submissionResponse(settled.row);
    return NextResponse.json({ error: "Submission not found" }, { status: 404 });
  }
  if (mode === "retry" && target.status !== "graded") {
    const { data: claimed, error: claimError } = await service
      .from("prep_toefl_writing_submissions")
      .update({ status: "grading", updated_at: new Date().toISOString() })
      .eq("id", target.id)
      .eq("child_id", target.child_id)
      .in("status", ["grading_unavailable", "grading_failed"])
      .select(SUBMISSION_ROW_COLUMNS)
      .maybeSingle();
    if (claimError) {
      return NextResponse.json({ error: claimError.message }, { status: 500 });
    }
    if (!claimed) {
      const settled = await readSettled(service, target.id, target.child_id);
      if (settled.row) return submissionResponse(settled.row);
      return NextResponse.json({ error: "Submission not found" }, { status: 404 });
    }
    target = claimed as SubmissionRow;
  }

  let result: ToeflWritingGradeResult;
  try {
    result = await gradeToeflWriting({
      taskType: prompt.task_type,
      prompt: prompt.prompt,
      readingPassage: prompt.reading_passage,
      essay: target.essay,
      wordCount: target.word_count,
    });
  } catch {
    result = { status: "grading_failed", reason: "provider_error" };
  }

  const now = new Date().toISOString();

  if (result.status === "graded") {
    const { data, error } = await service
      .from("prep_toefl_writing_submissions")
      .update({
        status: "graded",
        rubric: result.grade.rubric,
        feedback: result.grade.feedback,
        graded_at: now,
        updated_at: now,
      })
      .eq("id", target.id)
      .eq("child_id", target.child_id)
      .neq("status", "graded")
      .select(SUBMISSION_ROW_COLUMNS)
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (data) return submissionResponse(data as SubmissionRow);

    // Another attempt graded first: return its stored rubric, never overwrite.
    const settled = await readSettled(service, target.id, target.child_id);
    if (settled.row) return submissionResponse(settled.row);
    return NextResponse.json({ error: "Submission not found" }, { status: 404 });
  }

  const failureStatus =
    result.status === "grading_unavailable" ? "grading_unavailable" : "grading_failed";
  const { data, error } = await service
    .from("prep_toefl_writing_submissions")
    .update({
      status: failureStatus,
      rubric: null,
      feedback: null,
      graded_at: null,
      updated_at: now,
    })
    .eq("id", target.id)
    .eq("child_id", target.child_id)
    .neq("status", "graded")
    .select(SUBMISSION_ROW_COLUMNS)
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (data) return submissionResponse(data as SubmissionRow);

  const settled = await readSettled(service, target.id, target.child_id);
  if (settled.row) return submissionResponse(settled.row);
  return NextResponse.json({ error: "Submission not found" }, { status: 404 });
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be an object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const childId = body.childId;
  if (!isToeflWritingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }

  // SCEN-PTW-19: identity and ownership are settled before any write or
  // provider call.
  const access = await resolveToeflWritingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  // SCEN-PTW-18: an owning parent may read but never submits.
  if (access.role !== "child") {
    return NextResponse.json(
      { error: "Only the child can submit TOEFL writing" },
      { status: 403 }
    );
  }

  const service = await createServiceRoleClient();
  const retryId = body.submissionId;

  if (retryId !== undefined && retryId !== null) {
    if (!isToeflWritingUuid(retryId)) {
      return NextResponse.json({ error: "submissionId must be a UUID" }, { status: 400 });
    }
    const existing = await readSubmission(service, retryId, childId);
    if (existing.error) {
      return NextResponse.json({ error: existing.error }, { status: 500 });
    }
    if (!existing.row) {
      return NextResponse.json({ error: "Submission not found" }, { status: 404 });
    }
    // SCEN-PTW-14: a graded row is immutable and is returned without a
    // provider call.
    if (existing.row.status === "graded") {
      return submissionResponse(existing.row);
    }

    const { data: prompt, error: promptError } = await service
      .from("prep_toefl_writing_prompts")
      .select("id, title, prompt, task_type, reading_passage, time_limit_seconds")
      .eq("id", existing.row.prompt_id)
      .maybeSingle();
    if (promptError) {
      return NextResponse.json({ error: promptError.message }, { status: 500 });
    }
    if (!prompt) {
      return NextResponse.json({ error: "Prompt not found" }, { status: 404 });
    }

    return finishGrading(service, existing.row, prompt as PromptRow, "retry");
  }

  const promptId = body.promptId;
  if (!isToeflWritingUuid(promptId)) {
    return NextResponse.json({ error: "promptId must be a UUID" }, { status: 400 });
  }

  if (typeof body.essay !== "string") {
    return NextResponse.json({ error: "essay must be a string" }, { status: 400 });
  }
  const rawEssay = body.essay;
  const essay = rawEssay.trim();
  // SCEN-PTW-08: empty, whitespace-only or oversized text stores nothing.
  if (essay === "" || countToeflWritingWords(essay) === 0) {
    return NextResponse.json({ error: "Essay is empty" }, { status: 400 });
  }
  if (rawEssay.length > TOEFL_WRITING_ESSAY_MAX_CHARS) {
    return NextResponse.json(
      { error: `Essay exceeds ${TOEFL_WRITING_ESSAY_MAX_CHARS} characters` },
      { status: 400 }
    );
  }

  const { data: prompt, error: promptError } = await service
    .from("prep_toefl_writing_prompts")
    .select("id, title, prompt, task_type, reading_passage, time_limit_seconds")
    .eq("id", promptId)
    .eq("status", "published")
    .maybeSingle();
  if (promptError) {
    return NextResponse.json({ error: promptError.message }, { status: 500 });
  }
  if (!prompt) {
    return NextResponse.json({ error: "Prompt not found" }, { status: 404 });
  }

  const promptRow = prompt as PromptRow;

  // SCEN-PTW-07/09: the task type, word count and duration are server-owned,
  // and the row exists as `grading` before the provider is called.
  const { data: inserted, error: insertError } = await service
    .from("prep_toefl_writing_submissions")
    .insert({
      child_id: childId,
      prompt_id: promptId,
      task_type: promptRow.task_type,
      essay,
      word_count: countToeflWritingWords(essay),
      duration_seconds: capToeflWritingDuration(
        body.durationSeconds,
        promptRow.time_limit_seconds
      ),
      status: "grading",
    })
    .select(SUBMISSION_ROW_COLUMNS)
    .single();
  if (insertError) {
    return NextResponse.json({ error: insertError.message }, { status: 500 });
  }
  if (!inserted) {
    return NextResponse.json({ error: "Submission was not stored" }, { status: 500 });
  }

  return finishGrading(service, inserted as SubmissionRow, promptRow);
}
