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

const SAFE_LECTURE_COLUMNS =
  "id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at";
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
  status: "ready" | "audio_unavailable";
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

/**
 * Returns the lecture prepared for a drill. The stored row decides what is
 * needed; a published lecture with an audio URL is never synthesized twice.
 */
async function prepareLecture(
  service: ServiceClient,
  lectureId: string
): Promise<{ prepared: PreparedLecture | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_listening_lectures")
    .select(FULL_LECTURE_COLUMNS)
    .eq("id", lectureId)
    .maybeSingle();
  if (error) return { prepared: null, error: error.message };
  if (!data) return { prepared: null, error: null };

  let lecture = data as FullLecture;

  if (lecture.status !== "audio_unavailable" && !lecture.audio_url) {
    if (!isTtsConfigured()) {
      const { error: updateError } = await service
        .from("prep_listening_lectures")
        .update({ status: "audio_unavailable" })
        .eq("id", lecture.id);
      if (updateError) return { prepared: null, error: updateError.message };
      return {
        prepared: {
          status: "audio_unavailable",
          lecture: safeLecture({ ...lecture, status: "audio_unavailable" }),
          questions: [],
        },
        error: null,
      };
    }

    try {
      const audio = await synthesizeEnglish({ text: lecture.script });
      const upload = await uploadListeningAudio(service, {
        lectureId: lecture.id,
        audioBytes: audio.audioBytes,
        voice: audio.voice,
        durationSecondsEstimate: audio.durationSecondsEstimate,
      });
      const { data: updated, error: updateError } = await service
        .from("prep_listening_lectures")
        .update({
          audio_url: upload.publicUrl,
          audio_path: upload.storagePath,
          status: "published",
        })
        .eq("id", lecture.id)
        .select(SAFE_LECTURE_COLUMNS)
        .maybeSingle();
      if (updateError) return { prepared: null, error: updateError.message };
      if (!updated) return { prepared: null, error: "lecture row disappeared" };
      lecture = { ...lecture, ...(updated as Partial<FullLecture>), status: "published" } as FullLecture;
    } catch {
      // Explicit, honest state: the lecture is not playable and the client is
      // told so. A later request may retry once the key/network recovers.
      const { data: updated, error: updateError } = await service
        .from("prep_listening_lectures")
        .update({ status: "audio_unavailable" })
        .eq("id", lecture.id)
        .select(SAFE_LECTURE_COLUMNS)
        .maybeSingle();
      if (updateError) return { prepared: null, error: updateError.message };
      return {
        prepared: {
          status: "audio_unavailable",
          lecture: safeLecture(
            (updated as FullLecture | null) ?? {
              ...lecture,
              status: "audio_unavailable",
            }
          ),
          questions: [],
        },
        error: null,
      };
    }
  } else if (lecture.audio_url && lecture.status === "draft") {
    const { data: updated, error: updateError } = await service
      .from("prep_listening_lectures")
      .update({ status: "published" })
      .eq("id", lecture.id)
      .select(SAFE_LECTURE_COLUMNS)
      .maybeSingle();
    if (updateError) return { prepared: null, error: updateError.message };
    lecture = { ...lecture, status: "published" };
    if (updated) Object.assign(lecture, updated);
  }

  if (lecture.status !== "published" || !lecture.audio_url) {
    return {
      prepared: {
        status: "audio_unavailable",
        lecture: safeLecture({ ...lecture, status: "audio_unavailable" }),
        questions: [],
      },
      error: null,
    };
  }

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
