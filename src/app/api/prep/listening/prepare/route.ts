import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isTtsConfigured, synthesizeEnglish } from "@/lib/reading/tts-azure-client";
import { uploadListeningAudio } from "@/lib/reading/audio-uploader";

/**
 * POST /api/prep/listening/prepare
 *
 * Body: `{ childId, lectureId }` for a standalone drill, or
 * `{ childId, lectureIds?, mistakeIds? }` for a launched Daily Mix plan
 * (mistake-derived lectures first, then targeted drills, deduplicated).
 *
 * Verifies `getUser()`, the child/owning-parent relationship, `prep_enabled`
 * and the `toefl` track, then prepares audio lazily through the trusted
 * service-role client. A lecture whose audio is missing is synthesized with
 * English Azure TTS and uploaded to `reading-audios`; when the key is absent,
 * or synthesis/upload fails, the lecture becomes `audio_unavailable` and the
 * response says so with HTTP 200 — never a fake URL. Preparation is
 * idempotent: a lecture that already has an audio URL is returned unchanged.
 *
 * Only safe fields cross the boundary: no `script`, `correct_answer`,
 * `explanation` or storage path.
 */

const SAFE_QUESTION_COLUMNS = "id, lecture_id, sequence, question_type, stem, options";
const FULL_LECTURE_COLUMNS =
  "id, slug, title, topic, difficulty, duration_seconds, script, audio_url, audio_path, status, created_at";
const MAX_SCHEDULE_REFS = 20;

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

type FullLecture = {
  id: string;
  slug: string;
  title: string;
  topic: string;
  difficulty: string;
  duration_seconds: number;
  script: string;
  audio_url: string | null;
  audio_path: string | null;
  status: string;
};

type SafeLecture = {
  id: string;
  slug: string;
  title: string;
  topic: string;
  difficulty: string;
  durationSeconds: number;
  audioUrl: string | null;
  status: string;
};

type SafeQuestion = {
  id: string;
  lecture_id: string;
  sequence: number;
  question_type: string;
  stem: string;
  options: unknown;
};

type PreparedLecture = {
  status: "ready" | "preparing" | "audio_unavailable";
  lecture: SafeLecture;
  questions: SafeQuestion[];
};

function safeLecture(row: FullLecture): SafeLecture {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    topic: row.topic,
    difficulty: row.difficulty,
    durationSeconds: row.duration_seconds,
    audioUrl: row.audio_url,
    status: row.status,
  };
}

function isIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCHEDULE_REFS &&
    value.every((entry) => typeof entry === "string" && entry.trim() !== "")
  );
}

async function loadQuestions(
  service: ServiceClient,
  lectureId: string
): Promise<{ questions: SafeQuestion[]; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_questions")
    .select(SAFE_QUESTION_COLUMNS)
    .eq("lecture_id", lectureId)
    .order("sequence", { ascending: true });
  if (error) return { questions: [], error: error.message };
  return { questions: (data ?? []) as SafeQuestion[], error: null };
}

/** How long a losing request waits to observe the winner's outcome. */
const CLAIM_RETRY_LIMIT = 2;
const PREPARING_POLL_ATTEMPTS = 10;
const PREPARING_POLL_MS = 10;

type PreparationOutcome = { prepared: PreparedLecture | null; error: string | null };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function preparingState(lecture: FullLecture): PreparedLecture {
  return { status: "preparing", lecture: safeLecture(lecture), questions: [] };
}

function unavailableState(lecture: FullLecture): PreparedLecture {
  return {
    status: "audio_unavailable",
    lecture: safeLecture({ ...lecture, status: "audio_unavailable" }),
    questions: [],
  };
}

async function readLecture(
  service: ServiceClient,
  lectureId: string
): Promise<{ lecture: FullLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .select(FULL_LECTURE_COLUMNS)
    .eq("id", lectureId)
    .maybeSingle();
  if (error) return { lecture: null, error: error.message };
  return { lecture: (data as FullLecture | null) ?? null, error: null };
}

async function readyState(
  service: ServiceClient,
  lecture: FullLecture
): Promise<PreparationOutcome> {
  const questions = await loadQuestions(service, lecture.id);
  if (questions.error) return { prepared: null, error: questions.error };
  return {
    prepared: {
      status: "ready",
      lecture: safeLecture(lecture),
      questions: questions.questions,
    },
    error: null,
  };
}

/**
 * The atomic claim: only a draft or audio_unavailable row without audio can
 * move to `preparing`, and only one request's UPDATE can match it.
 */
async function claimPreparation(
  service: ServiceClient,
  lectureId: string
): Promise<{ lecture: FullLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .update({ status: "preparing" })
    .eq("id", lectureId)
    .is("audio_url", null)
    .in("status", ["draft", "audio_unavailable"])
    .select(FULL_LECTURE_COLUMNS)
    .maybeSingle();
  if (error) return { lecture: null, error: error.message };
  return { lecture: (data as FullLecture | null) ?? null, error: null };
}

/** Guarded publish: a lost claim cannot overwrite newer state. */
async function publishClaim(
  service: ServiceClient,
  lectureId: string,
  audioUrl: string,
  storagePath: string
): Promise<{ lecture: FullLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .update({ audio_url: audioUrl, audio_path: storagePath, status: "published" })
    .eq("id", lectureId)
    .eq("status", "preparing")
    .select(FULL_LECTURE_COLUMNS)
    .maybeSingle();
  if (error) return { lecture: null, error: error.message };
  return { lecture: (data as FullLecture | null) ?? null, error: null };
}

/** Guarded failure: only the claim holder may mark the lecture unavailable. */
async function failClaim(
  service: ServiceClient,
  lectureId: string
): Promise<{ lecture: FullLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .update({ status: "audio_unavailable" })
    .eq("id", lectureId)
    .eq("status", "preparing")
    .select(FULL_LECTURE_COLUMNS)
    .maybeSingle();
  if (error) return { lecture: null, error: error.message };
  return { lecture: (data as FullLecture | null) ?? null, error: null };
}

/**
 * A losing request observes the winner: `published` returns the stored audio
 * and questions, `preparing` stays an explicit non-error state, and a row that
 * returned to a retryable state yields null so the caller can claim again.
 */
async function observePreparation(
  service: ServiceClient,
  lectureId: string
): Promise<PreparationOutcome> {
  const read = await readLecture(service, lectureId);
  if (read.error) return { prepared: null, error: read.error };
  if (!read.lecture) return { prepared: null, error: null };
  if (read.lecture.status === "published" && read.lecture.audio_url) {
    return readyState(service, read.lecture);
  }
  if (read.lecture.status === "preparing") {
    return { prepared: preparingState(read.lecture), error: null };
  }
  return { prepared: null, error: null };
}

/**
 * Waits briefly for the claim holder. A published row wins; a row that fell
 * back to a retryable state returns null; a claim still in flight after the
 * short poll returns the explicit `preparing` state for a client retry.
 */
async function waitForOutcome(
  service: ServiceClient,
  lectureId: string
): Promise<PreparationOutcome> {
  let last: FullLecture | null = null;
  for (let attempt = 0; attempt < PREPARING_POLL_ATTEMPTS; attempt += 1) {
    const read = await readLecture(service, lectureId);
    if (read.error) return { prepared: null, error: read.error };
    if (!read.lecture) return { prepared: null, error: null };
    last = read.lecture;
    if (read.lecture.status === "published" && read.lecture.audio_url) {
      return readyState(service, read.lecture);
    }
    if (read.lecture.status !== "preparing") {
      return { prepared: null, error: null };
    }
    if (attempt < PREPARING_POLL_ATTEMPTS - 1) await sleep(PREPARING_POLL_MS);
  }
  return { prepared: last ? preparingState(last) : null, error: null };
}

async function publishExistingAudio(
  service: ServiceClient,
  lecture: FullLecture
): Promise<{ lecture: FullLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .update({ status: "published" })
    .eq("id", lecture.id)
    .eq("status", lecture.status)
    .select(FULL_LECTURE_COLUMNS)
    .maybeSingle();
  if (error) return { lecture: null, error: error.message };
  return { lecture: (data as FullLecture | null) ?? null, error: null };
}

/**
 * Runs after a won claim. Both terminal writes are guarded by the claim
 * state, so a request that lost the claim — or whose claim was superseded —
 * can never overwrite a newer published row.
 */
async function runPreparation(
  service: ServiceClient,
  lecture: FullLecture
): Promise<PreparationOutcome> {
  if (!isTtsConfigured()) {
    const failed = await failClaim(service, lecture.id);
    if (failed.error) return { prepared: null, error: failed.error };
    if (!failed.lecture) return observePreparation(service, lecture.id);
    return { prepared: unavailableState(failed.lecture), error: null };
  }

  try {
    const audio = await synthesizeEnglish({ text: lecture.script });
    const upload = await uploadListeningAudio(service, {
      lectureId: lecture.id,
      audioBytes: audio.audioBytes,
      voice: audio.voice,
      durationSecondsEstimate: audio.durationSecondsEstimate,
    });
    const published = await publishClaim(
      service,
      lecture.id,
      upload.publicUrl,
      upload.storagePath
    );
    if (published.error) return { prepared: null, error: published.error };
    if (!published.lecture) {
      // The claim was lost after synthesis: report the newer state, never
      // overwrite it.
      return observePreparation(service, lecture.id);
    }
    return readyState(service, published.lecture);
  } catch {
    const failed = await failClaim(service, lecture.id);
    if (failed.error) return { prepared: null, error: failed.error };
    if (failed.lecture) {
      // The status stays retryable: a later claim recovers.
      return { prepared: unavailableState(failed.lecture), error: null };
    }
    // Another request already published or moved the row on; its state wins.
    return observePreparation(service, lecture.id);
  }
}

/**
 * Returns the lecture prepared for a drill. A missing lecture is null; a
 * published lecture with audio is never synthesized twice. Retryable rows are
 * claimed atomically, and a loser observes the winner instead of writing.
 */
async function prepareLecture(
  service: ServiceClient,
  lectureId: string
): Promise<PreparationOutcome> {
  let last: FullLecture | null = null;

  for (let attempt = 0; attempt < CLAIM_RETRY_LIMIT; attempt += 1) {
    const read = await readLecture(service, lectureId);
    if (read.error) return { prepared: null, error: read.error };
    if (!read.lecture) return { prepared: null, error: null };
    last = read.lecture;

    if (read.lecture.status === "published" && read.lecture.audio_url) {
      return readyState(service, read.lecture);
    }

    if (read.lecture.status === "preparing") {
      const observed = await waitForOutcome(service, lectureId);
      if (observed.error) return observed;
      if (observed.prepared) return observed;
      continue;
    }

    if (read.lecture.audio_url) {
      // Audio already exists but the row was never published: publish it
      // without synthesizing again.
      const published = await publishExistingAudio(service, read.lecture);
      if (published.error) return { prepared: null, error: published.error };
      if (published.lecture) return readyState(service, published.lecture);
      continue;
    }

    if (
      read.lecture.status !== "draft" &&
      read.lecture.status !== "audio_unavailable"
    ) {
      return { prepared: unavailableState(read.lecture), error: null };
    }

    const claim = await claimPreparation(service, lectureId);
    if (claim.error) return { prepared: null, error: claim.error };
    if (claim.lecture) return runPreparation(service, claim.lecture);

    // The claim was won by another request: observe it, then retry once if it
    // fell back to a retryable state.
    const observed = await waitForOutcome(service, lectureId);
    if (observed.error) return observed;
    if (observed.prepared) return observed;
  }

  return {
    prepared: last ? preparingState(last) : null,
    error: null,
  };
}

async function resolveScheduledLectureIds(
  service: ServiceClient,
  childId: string,
  lectureIds: string[],
  mistakeIds: string[]
): Promise<{ lectureIds: string[]; error: string | null }> {
  const ordered: string[] = [];
  const push = (id: string) => {
    if (id && !ordered.includes(id)) ordered.push(id);
  };

  if (mistakeIds.length > 0) {
    const { data: mistakes, error } = await service
      .from("prep_mistakes")
      .select("id, item_ref_id")
      .in("id", mistakeIds)
      .eq("child_id", childId)
      .eq("domain", "listening");
    if (error) return { lectureIds: [], error: error.message };

    const refById = new Map(
      (mistakes ?? []).map((mistake) => [mistake.id, mistake.item_ref_id])
    );
    const questionIds: string[] = [];
    for (const mistakeId of mistakeIds) {
      const ref = refById.get(mistakeId);
      if (ref && !questionIds.includes(ref)) questionIds.push(ref);
    }

    if (questionIds.length > 0) {
      const { data: questions, error: questionError } = await service
        .from("prep_listening_questions")
        .select("id, lecture_id")
        .in("id", questionIds);
      if (questionError) return { lectureIds: [], error: questionError.message };
      const lectureByQuestion = new Map(
        (questions ?? []).map((question) => [question.id, question.lecture_id])
      );
      for (const questionId of questionIds) {
        const lectureId = lectureByQuestion.get(questionId);
        if (lectureId) push(lectureId);
      }
    }
  }

  for (const lectureId of lectureIds) push(lectureId);
  return { lectureIds: ordered, error: null };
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

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { childId, lectureId, lectureIds, mistakeIds } = body as {
    childId?: unknown;
    lectureId?: unknown;
    lectureIds?: unknown;
    mistakeIds?: unknown;
  };

  if (typeof childId !== "string" || childId.trim() === "") {
    return NextResponse.json(
      { error: "childId must be a non-empty string" },
      { status: 400 }
    );
  }
  const scheduled =
    lectureIds !== undefined || mistakeIds !== undefined;
  if (scheduled) {
    if (lectureIds !== undefined && !isIdList(lectureIds)) {
      return NextResponse.json(
        { error: `lectureIds must be an array of at most ${MAX_SCHEDULE_REFS} non-empty ids` },
        { status: 400 }
      );
    }
    if (mistakeIds !== undefined && !isIdList(mistakeIds)) {
      return NextResponse.json(
        { error: `mistakeIds must be an array of at most ${MAX_SCHEDULE_REFS} non-empty ids` },
        { status: 400 }
      );
    }
  } else if (typeof lectureId !== "string" || lectureId.trim() === "") {
    return NextResponse.json(
      { error: "lectureId must be a non-empty string" },
      { status: 400 }
    );
  }

  const { data: child, error: childError } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled, prep_tracks")
    .eq("id", childId)
    .maybeSingle();
  if (childError) {
    return NextResponse.json({ error: childError.message }, { status: 500 });
  }
  if (!child) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (user.id !== child.id && user.id !== child.parent_id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const tracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
  if (!child.prep_enabled || !tracks.includes("toefl")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const service = await createServiceRoleClient();

  if (scheduled) {
    const resolved = await resolveScheduledLectureIds(
      service,
      childId,
      (lectureIds as string[] | undefined) ?? [],
      (mistakeIds as string[] | undefined) ?? []
    );
    if (resolved.error) {
      return NextResponse.json({ error: resolved.error }, { status: 500 });
    }
    const prepared: PreparedLecture[] = [];
    for (const id of resolved.lectureIds) {
      const result = await prepareLecture(service, id);
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: 500 });
      }
      if (result.prepared) prepared.push(result.prepared);
    }
    return NextResponse.json({ lectures: prepared });
  }

  const result = await prepareLecture(service, lectureId as string);
  if (result.error) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  if (!result.prepared) {
    return NextResponse.json({ error: "Lecture not found" }, { status: 404 });
  }
  return NextResponse.json(result.prepared);
}
