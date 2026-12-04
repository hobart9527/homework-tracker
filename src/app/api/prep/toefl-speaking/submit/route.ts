import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import {
  TOEFL_SPEAKING_MAX_AUDIO_BYTES,
  capToeflSpeakingDuration,
  isToeflSpeakingAudioType,
  isToeflSpeakingUuid,
  parseDurationClaim,
  type ToeflSpeakingTaskType,
} from "@/lib/prep/toefl-speaking/contracts";
import { resolveToeflSpeakingAccess } from "@/lib/prep/toefl-speaking/access";
import { transcribeAudio } from "@/lib/speech/stt-azure-client";
import {
  gradeToeflSpeaking,
  type ToeflSpeakingGradeResult,
} from "@/lib/prep/toefl-speaking/grader";

/**
 * POST /api/prep/toefl-speaking/submit
 *
 * `multipart/form-data` with an `audio` file, `childId`, `promptId` and a
 * client-reported `durationSeconds`.
 *
 * The verified child is the only caller allowed to submit. The server reads
 * the prompt's server-owned task type and response time, validates the upload
 * (allowed MIME type, non-empty, at most 10 MB), caps the reported duration at
 * that prompt's response time plus grace, transcribes the bytes in memory,
 * grades the transcript, and writes exactly one final-status row through the
 * service role. Audio is never written to storage or the database.
 *
 * A missing STT key stores `transcription_unavailable`; an STT transport or
 * envelope failure stores `transcription_failed`; a missing LLM key stores
 * `grading_unavailable` after the transcript; malformed grading output stores
 * `grading_failed`. A failure never reaches a later stage, and no client
 * supplied transcript, rubric or status is ever read.
 */

const SUBMISSION_ROW_COLUMNS =
  "id, child_id, prompt_id, task_type, transcript, duration_seconds, status, rubric, feedback, graded_at, created_at, updated_at";

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

type SubmissionRow = {
  id: string;
  child_id: string;
  prompt_id: string;
  task_type: ToeflSpeakingTaskType;
  transcript: string | null;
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
  task_type: ToeflSpeakingTaskType;
  prompt: string;
  reading_passage: string | null;
  response_seconds: number;
};

type AudioUpload = {
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

function isAudioUpload(value: FormDataEntryValue | null): boolean {
  if (value == null || typeof value === "string") return false;
  const candidate = value as unknown as AudioUpload;
  return (
    typeof candidate.arrayBuffer === "function" &&
    typeof candidate.type === "string" &&
    typeof candidate.size === "number"
  );
}

function submissionResponse(row: SubmissionRow) {
  return NextResponse.json({
    submission: {
      id: row.id,
      prompt_id: row.prompt_id,
      task_type: row.task_type,
      transcript: row.transcript,
      duration_seconds: row.duration_seconds,
      status: row.status,
      rubric: row.rubric,
      feedback: row.feedback,
      graded_at: row.graded_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
  });
}

type FinalWrite = {
  status: string;
  transcript: string | null;
  rubric: unknown;
  feedback: unknown;
  graded_at: string | null;
};

function failureWrite(
  status: string,
  transcript: string | null
): FinalWrite {
  return {
    status,
    transcript,
    rubric: null,
    feedback: null,
    graded_at: null,
  };
}

async function storeSubmission(
  service: ServiceClient,
  values: {
    child_id: string;
    prompt_id: string;
    task_type: ToeflSpeakingTaskType;
    duration_seconds: number;
  },
  write: FinalWrite
): Promise<Response> {
  // SCEN-SPK-07: exactly one service-role row with the final state; no audio
  // bytes are part of this payload.
  const { data, error } = await service
    .from("prep_toefl_speaking_submissions")
    .insert({
      ...values,
      status: write.status,
      transcript: write.transcript,
      rubric: write.rubric,
      feedback: write.feedback,
      graded_at: write.graded_at,
    })
    .select(SUBMISSION_ROW_COLUMNS)
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) {
    return NextResponse.json({ error: "Submission was not stored" }, { status: 500 });
  }
  return submissionResponse(data as SubmissionRow);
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

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected multipart/form-data" },
      { status: 400 }
    );
  }

  const childId = form.get("childId");
  const promptId = form.get("promptId");
  if (!isToeflSpeakingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }
  if (!isToeflSpeakingUuid(promptId)) {
    return NextResponse.json({ error: "promptId must be a UUID" }, { status: 400 });
  }

  // SCEN-SPK-16/17/18/19: identity, ownership, prep enablement and the TOEFL
  // track are settled before any prompt read, STT call or write.
  const access = await resolveToeflSpeakingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  if (access.role !== "child") {
    return NextResponse.json(
      { error: "Only the child can submit TOEFL speaking" },
      { status: 403 }
    );
  }

  const audioEntry = form.get("audio");
  // SCEN-SPK-08: missing, empty, unsupported or oversized uploads store
  // nothing and never reach STT.
  if (!isAudioUpload(audioEntry)) {
    return NextResponse.json({ error: "Audio upload is required" }, { status: 400 });
  }
  const upload = audioEntry as unknown as AudioUpload;
  if (upload.size === 0) {
    return NextResponse.json({ error: "Audio upload is empty" }, { status: 400 });
  }
  if (upload.size > TOEFL_SPEAKING_MAX_AUDIO_BYTES) {
    return NextResponse.json(
      { error: "Audio upload exceeds 10 MB" },
      { status: 400 }
    );
  }
  if (!isToeflSpeakingAudioType(upload.type)) {
    return NextResponse.json(
      { error: "Audio must be audio/webm, audio/ogg or audio/wav" },
      { status: 400 }
    );
  }

  const service = await createServiceRoleClient();
  const { data: prompt, error: promptError } = await service
    .from("prep_toefl_speaking_prompts")
    .select("id, task_type, prompt, reading_passage, response_seconds")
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

  const values = {
    child_id: childId,
    prompt_id: promptId,
    task_type: promptRow.task_type,
    duration_seconds: capToeflSpeakingDuration(
      parseDurationClaim(form.get("durationSeconds")),
      promptRow.response_seconds
    ),
  };

  const audioBytes = new Uint8Array(await upload.arrayBuffer());
  const stt = await transcribeAudio({
    audioBytes,
    contentType: upload.type,
  });

  // SCEN-SPK-11/12: a transcription failure is stored explicitly and never
  // reaches the grader.
  if (stt.status === "transcription_unavailable") {
    return storeSubmission(service, values, failureWrite(stt.status, null));
  }
  if (stt.status === "transcription_failed") {
    return storeSubmission(service, values, failureWrite(stt.status, null));
  }

  let grade: ToeflSpeakingGradeResult;
  try {
    grade = await gradeToeflSpeaking({
      taskType: promptRow.task_type,
      prompt: promptRow.prompt,
      readingPassage: promptRow.reading_passage,
      transcript: stt.transcript,
    });
  } catch {
    grade = { status: "grading_failed", reason: "provider_error" };
  }

  // SCEN-SPK-13/15: the transcript is kept even when grading is unavailable or
  // malformed; no fabricated rubric is stored.
  if (grade.status !== "graded") {
    const status =
      grade.status === "grading_unavailable" ? "grading_unavailable" : "grading_failed";
    return storeSubmission(service, values, failureWrite(status, stt.transcript));
  }

  return storeSubmission(service, values, {
    status: "graded",
    transcript: stt.transcript,
    rubric: grade.grade.rubric,
    feedback: grade.grade.feedback,
    graded_at: new Date().toISOString(),
  });
}
