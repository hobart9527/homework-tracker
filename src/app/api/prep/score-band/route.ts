import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import {
  SCORE_BAND_METHOD,
  SCORE_BAND_WINDOW_DAYS,
  TOEFL_SPEAKING_MAX_OVERALL,
  TOEFL_TOTAL_MAX,
  TOEFL_TOTAL_MIN,
  TOEFL_WRITING_MAX_OVERALL,
  SSAT_TOTAL_MAX,
  SSAT_TOTAL_MIN,
  readToeflSpeakingRubric,
  readToeflWritingRubric,
  ssatAccuracyBand,
  toeflAccuracyBand,
  toeflRubricBand,
  totalBand,
  type ScoreBandSection,
} from "@/lib/prep/score-band";

/**
 * GET /api/prep/score-band?childId=...
 *
 * Parent-only, explicitly non-official score-band estimates across the SSAT and
 * TOEFL tracks (SCEN-BAND-01..13). The route reads the same stored attempts as
 * GET /api/prep/parent-insights over the same 90-day window and delegates all
 * math to src/lib/prep/score-band.ts. Every response carries `official: false`
 * and the frozen method name; a child session is denied before any data read.
 *
 * Authorization matrix (identical to the parent insights route):
 *   - no verified session                 -> 401
 *   - missing / malformed childId         -> 400
 *   - the child itself, or a non-parent   -> 403 (before any child data)
 *   - a parent of another household       -> 403
 *   - a ghost child (no row anywhere)     -> 404
 *   - the owning parent                   -> 200
 */

const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const EXAM_PASSAGE_PROFILES = ["ssat_passage", "toefl_passage"] as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Response contract (consumed by PrepInsightsPanel via prepParentClient)
// ---------------------------------------------------------------------------

export type ScoreBandTrackSections = Record<string, ScoreBandSection>;

export type ParentScoreBand = {
  childId: string;
  generatedAt: string;
  windowDays: number;
  windowStart: string;
  /** True when a source hit the page cap and older rows were dropped. */
  truncated: boolean;
  /** This is a heuristic estimate, never an official concordance. */
  official: false;
  method: typeof SCORE_BAND_METHOD;
  note: string;
  ssat: {
    sections: {
      verbal: ScoreBandSection;
      quantitative: ScoreBandSection;
      reading: ScoreBandSection;
    };
    total: ScoreBandSection;
  };
  toefl: {
    sections: {
      reading: ScoreBandSection;
      listening: ScoreBandSection;
      writing: ScoreBandSection;
      speaking: ScoreBandSection;
    };
    total: ScoreBandSection;
  };
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Counts = { correct: number; incorrect: number };

function utcDateStringOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function advanceUtcDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDateStringOf(d);
}

function addAttempt(counts: Counts, row: { is_correct: boolean | null; action_state: string | null }) {
  if (row.action_state === "skipped") return;
  if (row.is_correct === true) counts.correct += 1;
  else counts.incorrect += 1;
}

type ParsedQuizAnswer = { correct: boolean };

/**
 * Keeps only well-formed quiz answers. `reading_quiz_attempts.answers` is a
 * JSON column written as [{ question_id, selected, correct }]; malformed
 * entries are dropped, never guessed at.
 */
function parseQuizAnswers(raw: unknown): ParsedQuizAnswer[] {
  if (!Array.isArray(raw)) return [];
  const parsed: ParsedQuizAnswer[] = [];
  for (const entry of raw) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.question_id !== "string" ||
      candidate.question_id.trim() === "" ||
      typeof candidate.correct !== "boolean"
    ) {
      continue;
    }
    parsed.push({ correct: candidate.correct });
  }
  return parsed;
}

type PageResult<T> = { rows: T[]; truncated: boolean } | { error: string };

async function readPages<T>(
  buildPage: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<PageResult<T>> {
  const rows: T[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const { data, error } = await buildPage(from, to);
    if (error) return { error: error.message };
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

type SubmissionRow = {
  id: string;
  status: string;
  rubric: unknown;
  graded_at: string | null;
  created_at: string;
};

/**
 * Reads the latest valid stored rubric and counts valid graded responses.
 * A malformed rubric contributes no band and no sample; it is never guessed.
 */
function latestRubric<T extends { overall: number }>(
  rows: SubmissionRow[],
  read: (value: unknown) => T | null
): { latest: T | null; graded: number } {
  let graded = 0;
  let latest: T | null = null;
  let latestTime = "";
  for (const row of rows) {
    if (row.status !== "graded") continue;
    const rubric = read(row.rubric);
    if (rubric === null) continue;
    graded += 1;
    const time = row.graded_at ?? row.created_at;
    if (time > latestTime) {
      latestTime = time;
      latest = rubric;
    }
  }
  return { latest, graded };
}

async function childExists(childId: string): Promise<boolean | null> {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    const service = await createServiceRoleClient();
    const { data, error } = await service
      .from("children")
      .select("id")
      .eq("id", childId)
      .maybeSingle();
    if (error) return null;
    return data !== null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const supabase = await createClient();
  // Identity comes from the server-verified getUser(), never the cookie claim.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const childId = searchParams.get("childId") ?? "";
  if (!UUID_PATTERN.test(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }

  // A child session never sees a band, even for their own id.
  if (user.id === childId) {
    return NextResponse.json(
      { error: "Only a parent can view score bands" },
      { status: 403 }
    );
  }

  const { data: child, error: childError } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled")
    .eq("id", childId)
    .maybeSingle();
  if (childError) {
    return NextResponse.json({ error: childError.message }, { status: 500 });
  }

  if (!child) {
    const { data: parentRow, error: parentError } = await supabase
      .from("parents")
      .select("id")
      .eq("id", user.id)
      .maybeSingle();
    if (parentError) {
      return NextResponse.json({ error: parentError.message }, { status: 500 });
    }
    if (!parentRow) {
      return NextResponse.json(
        { error: "Only a parent can view score bands" },
        { status: 403 }
      );
    }
    const exists = await childExists(childId);
    if (exists === false) {
      return NextResponse.json({ error: "Child not found" }, { status: 404 });
    }
    return NextResponse.json({ error: "Not your child" }, { status: 403 });
  }

  if (child.parent_id !== user.id) {
    return NextResponse.json({ error: "Not your child" }, { status: 403 });
  }

  const now = new Date();
  const windowStart = advanceUtcDate(
    utcDateStringOf(now),
    -(SCORE_BAND_WINDOW_DAYS - 1)
  );
  const sinceIso = `${windowStart}T00:00:00.000Z`;

  let truncated = false;

  // 1) Prep item attempts in the window (all domains, skips included so the
  //    score helper can exclude them from the sample).
  const attemptRows = await readPages<{
    domain: string;
    is_correct: boolean | null;
    action_state: string | null;
    created_at: string;
  }>((from, to) =>
    supabase
      .from("prep_item_attempts")
      .select("domain, is_correct, action_state, created_at")
      .eq("child_id", childId)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in attemptRows) {
    return NextResponse.json({ error: attemptRows.error }, { status: 500 });
  }
  truncated = truncated || attemptRows.truncated;

  // 2) Graded Reading quiz attempts on exam-profile passages (the same reading
  //    content the parent insights route reads).
  const quizRows = await readPages<{
    answers: unknown;
    created_at: string;
  }>((from, to) =>
    supabase
      .from("reading_quiz_attempts")
      .select("answers, created_at, reading_articles!inner(passage_profile)")
      .eq("child_id", childId)
      .gte("created_at", sinceIso)
      .in("reading_articles.passage_profile", [...EXAM_PASSAGE_PROFILES])
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in quizRows) {
    return NextResponse.json({ error: quizRows.error }, { status: 500 });
  }
  truncated = truncated || quizRows.truncated;

  // 3) TOEFL writing and speaking rubrics in the same window. Essays and
  //    transcripts are never selected.
  const writingRows = await readPages<SubmissionRow>((from, to) =>
    supabase
      .from("prep_toefl_writing_submissions")
      .select("id, status, rubric, graded_at, created_at")
      .eq("child_id", childId)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in writingRows) {
    return NextResponse.json({ error: writingRows.error }, { status: 500 });
  }
  truncated = truncated || writingRows.truncated;

  const speakingRows = await readPages<SubmissionRow>((from, to) =>
    supabase
      .from("prep_toefl_speaking_submissions")
      .select("id, status, rubric, graded_at, created_at")
      .eq("child_id", childId)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in speakingRows) {
    return NextResponse.json({ error: speakingRows.error }, { status: 500 });
  }
  truncated = truncated || speakingRows.truncated;

  // -------------------------------------------------------------------------
  // Accuracy samples. Reading combines Prep reading attempts with exam-profile
  // quiz answers (SCEN-BAND-08), and both tracks read the same sample because
  // attempts carry no per-track reading profile.
  // -------------------------------------------------------------------------

  const verbal: Counts = { correct: 0, incorrect: 0 };
  const quantitative: Counts = { correct: 0, incorrect: 0 };
  const reading: Counts = { correct: 0, incorrect: 0 };
  const listening: Counts = { correct: 0, incorrect: 0 };

  for (const row of attemptRows.rows) {
    if (row.domain === "verbal_synonym" || row.domain === "verbal_analogy") {
      addAttempt(verbal, row);
    } else if (row.domain === "quantitative") {
      addAttempt(quantitative, row);
    } else if (row.domain === "reading") {
      addAttempt(reading, row);
    } else if (row.domain === "listening") {
      addAttempt(listening, row);
    }
  }
  for (const row of quizRows.rows) {
    for (const answer of parseQuizAnswers(row.answers)) {
      if (answer.correct) reading.correct += 1;
      else reading.incorrect += 1;
    }
  }

  const writing = latestRubric(writingRows.rows, readToeflWritingRubric);
  const speaking = latestRubric(speakingRows.rows, readToeflSpeakingRubric);

  const ssatSections = {
    verbal: ssatAccuracyBand(verbal),
    quantitative: ssatAccuracyBand(quantitative),
    reading: ssatAccuracyBand(reading),
  };
  const toeflSections = {
    reading: toeflAccuracyBand(reading),
    listening: toeflAccuracyBand(listening),    writing: toeflRubricBand({
      overall: writing.latest?.overall ?? null,
      maxOverall: TOEFL_WRITING_MAX_OVERALL,
      graded: writing.graded,
    }),
    speaking: toeflRubricBand({
      overall: speaking.latest?.overall ?? null,
      maxOverall: TOEFL_SPEAKING_MAX_OVERALL,
      graded: speaking.graded,
    }),
  };

  const band: ParentScoreBand = {
    childId,
    generatedAt: now.toISOString(),
    windowDays: SCORE_BAND_WINDOW_DAYS,
    windowStart,
    official: false,
    method: SCORE_BAND_METHOD,
    note: "估算区间来自最近 90 天的练习记录，仅供参考，不是官方分数。",
    ssat: {
      sections: ssatSections,
      total: totalBand(Object.values(ssatSections), SSAT_TOTAL_MIN, SSAT_TOTAL_MAX),
    },
    toefl: {
      sections: toeflSections,
      total: totalBand(Object.values(toeflSections), TOEFL_TOTAL_MIN, TOEFL_TOTAL_MAX),
    },
  };

  return NextResponse.json({ ...band, truncated });
}
