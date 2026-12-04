import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";

/**
 * GET /api/prep/listening?childId=...
 *
 * Lists the TOEFL Listening curriculum for an eligible child (Prep enabled and
 * the `toefl` track) or an owning parent. Identity comes from the verified
 * `getUser()`, never from the cookie's stored id.
 *
 * The projection is safe: the transcript (`script`), the storage path, answer
 * keys and explanations never cross this boundary. Draft lectures are listed
 * with no audio URL so the drill can ask the trusted prepare route to
 * synthesize their audio lazily; `audio_unavailable` is reported honestly.
 */

const SAFE_LECTURE_COLUMNS =
  "id, slug, title, topic, difficulty, duration_seconds, audio_url, status, created_at";
const SAFE_QUESTION_COLUMNS = "id, lecture_id, sequence, question_type, stem, options";

export type SafeListeningLecture = {
  id: string;
  slug: string;
  title: string;
  topic: string;
  difficulty: string;
  durationSeconds: number;
  audioUrl: string | null;
  status: string;
  questionCount: number;
};

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

type LectureRow = {
  id: string;
  slug: string;
  title: string;
  topic: string;
  difficulty: string;
  duration_seconds: number;
  audio_url: string | null;
  status: string;
};

function safeLecture(
  row: LectureRow,
  questionCount: number
): SafeListeningLecture {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    topic: row.topic,
    difficulty: row.difficulty,
    durationSeconds: row.duration_seconds,
    audioUrl: row.audio_url,
    status: row.status,
    questionCount,
  };
}

export async function GET(request: Request) {
  const supabase = await createClient();
  // SCEN-LIST-10: a tampered session cookie must fail here, before any
  // ownership lookup or service-role read.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const childId = searchParams.get("childId");
  if (typeof childId !== "string" || childId.trim() === "") {
    return NextResponse.json(
      { error: "Missing required parameter: childId" },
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
  // A missing row and another household's row are the same denial.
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
  const { data: lectures, error: lecturesError } = await service
    .from("prep_listening_lectures")
    .select(SAFE_LECTURE_COLUMNS)
    .order("created_at", { ascending: true });
  if (lecturesError) {
    return NextResponse.json({ error: lecturesError.message }, { status: 500 });
  }

  const { data: questions, error: questionsError } = await service
    .from("prep_listening_questions")
    .select("id, lecture_id");
  if (questionsError) {
    return NextResponse.json({ error: questionsError.message }, { status: 500 });
  }

  const countByLecture = new Map<string, number>();
  for (const question of questions ?? []) {
    countByLecture.set(
      question.lecture_id,
      (countByLecture.get(question.lecture_id) ?? 0) + 1
    );
  }

  return NextResponse.json({
    lectures: (lectures ?? []).map((row) =>
      safeLecture(row as LectureRow, countByLecture.get(row.id) ?? 0)
    ),
  });
}
