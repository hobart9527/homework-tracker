import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import type { PrepActionState, PrepDomain, SrsState } from "@/lib/prep/contracts";
import {
  scoreAttempts,
  type ScoreableAttempt,
} from "@/lib/prep/scoring";
import { coerceQuestionType } from "@/lib/reading/standards";

/**
 * GET /api/prep/parent-insights?childId=...
 *
 * Parent diagnostic insights (prep-session-and-insights, SCEN-SESS-13/14):
 * the question-type accuracy matrix, Tier-2 vocabulary mastery over time, a
 * WPM trend, and the Skip-vs-Guess net-score impact. Every metric is derived
 * from stored data only; a metric with no data returns an empty series with
 * an explicit reason, never a fabricated value. No predicted or scaled exam
 * score is ever returned.
 *
 * Authorization matrix:
 *   - no session                         -> 401
 *   - missing / malformed childId        -> 400
 *   - the child itself                   -> 403 (parent session only)
 *   - a caller who is not a parent       -> 403
 *   - a parent of another household      -> 403 (no child data)
 *   - a ghost child (no row anywhere)    -> 404
 *   - the owning parent                  -> 200
 *
 * The 403/404 split is resolved with a service-role existence probe that
 * answers one boolean for an id the caller already holds. It runs only for a
 * verified parent account and is never used for the owning-parent read path;
 * responses to denied callers carry no child attributes.
 *
 * WPM gap: no reading-duration value is persisted anywhere. The reading
 * quiz's `time_spent_seconds` is quiz-answering time (QuizView starts its
 * clock when the quiz mounts, after the reading phase), and the exam
 * reader's advisory WPM indicator is client-only and discarded. A WPM trend
 * built from those numbers would misstate reading speed, so the group is
 * returned as an explicit empty series with reason
 * `reading_duration_not_recorded`.
 */

// Route modules may only export HTTP handlers and type declarations
// (Next.js route-field validation), so these stay module-private. The values
// travel in the response (windowDays, masteredIntervalDays) and are asserted
// by tests.
const INSIGHTS_WINDOW_DAYS = 90;
const VOCAB_MASTERED_INTERVAL_DAYS = 21;

const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const EXAM_PASSAGE_PROFILES = ["ssat_passage", "toefl_passage"] as const;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Response contract (consumed by src/components/parent/PrepInsightsPanel.tsx)
// ---------------------------------------------------------------------------

export type QuestionTypeInsightRow = {
  key: string;
  domain: PrepDomain;
  questionType: string;
  correct: number;
  incorrect: number;
  skipped: number;
  /** correct / (correct + incorrect), rounded to 4dp; null when nothing was answered. */
  accuracy: number | null;
};

export type VocabSeriesPoint = {
  /** UTC calendar date, YYYY-MM-DD. */
  date: string;
  /** Tier-2 cards in the collection by end of that day (by created_at). */
  total: number;
  /** Cards mastered as of that day (see `vocabulary.method`). */
  mastered: number;
  /** mastered / total, rounded to 4dp; null on days with no cards. */
  masteryRate: number | null;
};

export type QuantitativeAccuracyRow = {
  /** Stable key: `quantitative:<content domain>`. */
  key: string;
  /** The item's content domain: arithmetic, algebra, geometry, data_probability, word_problem. */
  domain: string;
  correct: number;
  incorrect: number;
  skipped: number;
  /** correct / (correct + incorrect), rounded to 4dp; null when nothing was answered. */
  accuracy: number | null;
};

export type ListeningAccuracyRow = {
  /** Stable key: `listening:<question type>`. */
  key: string;
  /** The stored TOEFL Listening question type. */
  questionType: string;
  correct: number;
  incorrect: number;
  skipped: number;
  /** correct / (correct + incorrect), rounded to 4dp; null when nothing was answered. */
  accuracy: number | null;
};

export type WritingInsightGroup = {
  /** Stored SSAT writing submissions in the window. */
  submissions: number;
  /** Submissions that reached `graded`. */
  graded: number;
  /** The latest valid stored rubric snapshot, or null when none exists. */
  latestRubric: {
    ideas: number;
    organization: number;
    language: number;
    conventions: number;
    overall: number;
  } | null;
  latestSubmissionId: string | null;
  latestGradedAt: string | null;
};

export type ToeflWritingInsightGroup = {
  /** Stored TOEFL writing submissions (all task types, all time). */
  submissions: number;
  /** Submissions that reached `graded`. */
  graded: number;
  /** The latest valid stored five-dimension 1–5 rubric, or null. */
  latestRubric: {
    task_fulfillment: number;
    organization: number;
    language_use: number;
    development_and_accuracy: number;
    overall: number;
  } | null;
  latestSubmissionId: string | null;
  latestGradedAt: string | null;
};

export type ToeflSpeakingInsightGroup = {
  /** Stored TOEFL speaking submissions (all task types, all time). */
  submissions: number;
  /** Submissions that reached `graded`. */
  graded: number;
  /** The latest valid stored four-dimension 1–4 rubric, or null. */
  latestRubric: {
    delivery: number;
    language_use: number;
    topic_development: number;
    overall: number;
  } | null;
  latestSubmissionId: string | null;
  latestGradedAt: string | null;
};

export type ParentPrepInsights = {
  childId: string;
  generatedAt: string;
  windowDays: number;
  windowStart: string;
  /** True when a source hit the page cap and older rows were dropped. */
  truncated: boolean;
  prepEnabled: boolean;
  questionTypes: {
    /** Reading accuracy counts exam-profile passages only, like the Daily Mix. */
    readingScope: "exam_passages";
    rows: QuestionTypeInsightRow[];
    /** Reading attempts whose question type could not be resolved. */
    unclassified: number;
  };
  /**
   * Quantitative accuracy by content domain. The group is always present; a
   * child with no quantitative attempts gets an empty row list, never an error
   * (SCEN-QS-21). Existing groups keep their shape.
   */
  quantitative: {
    rows: QuantitativeAccuracyRow[];
    /** Quantitative attempts whose item row could not be resolved. */
    unclassified: number;
  };
  /**
   * Listening accuracy for the same window. The group is always present; a
   * child with no listening attempts gets zeroed totals and no rows, never an
   * error (SCEN-LIST-20). Keys and transcripts are never selected.
   */
  listening: {
    correct: number;
    incorrect: number;
    skipped: number;
    /** correct / (correct + incorrect), rounded to 4dp; null when nothing was answered. */
    accuracy: number | null;
    rows: ListeningAccuracyRow[];
    /** Listening attempts whose question row could not be resolved. */
    unclassified: number;
  };
  /**
   * SSAT writing submissions with the latest stored rubric (SCEN-WRITE-20).
   * The group is always present; a child with no writing submissions gets zero
   * counts and a null rubric, never fabricated feedback.
   */
  writing: WritingInsightGroup;
  /**
   * TOEFL writing submissions with the latest stored five-dimension rubric.
   * The group is always present; a child with no TOEFL writing submissions
   * gets zero counts and a null rubric, never fabricated feedback.
   */
  toeflWriting: ToeflWritingInsightGroup;
  /**
   * TOEFL speaking submissions with the latest stored four-dimension rubric.
   * The group is always present; a child with no speaking submissions gets
   * zero counts and a null rubric. The transcript is never selected.
   */
  toeflSpeaking: ToeflSpeakingInsightGroup;
  vocabulary: {
    tier: "tier_2";
    masteredIntervalDays: number;
    total: number;
    mastered: number;
    learning: number;
    new: number;
    masteryRate: number | null;
    series: VocabSeriesPoint[];
    /**
     * The series replays current SRS state: a card counts as mastered from
     * the UTC date of the review that produced its current mastered interval.
     * Past-day values are a lower bound (a card that reached mastery and
     * later lapsed is only counted mastered again after its latest review);
     * today's value is exact. Review timestamps before the latest one are not
     * stored, so nothing more precise can be derived honestly.
     */
    method: "current_srs_state_replay";
  };
  wpm: {
    series: Array<{ date: string; wpm: number; wordCount: number }>;
    status: "unavailable";
    reason: "reading_duration_not_recorded";
  };
  skipGuess: {
    attempts: number;
    skipped: number;
    flaggedGuesses: number;
    flaggedCorrect: number;
    flaggedIncorrect: number;
    /** Net points earned by skipping; zero by the SSAT rule (computed, not hardcoded). */
    skipNetPoints: number;
    /** Net points earned by flagged guesses: correct * 1 - incorrect * 0.25. */
    guessNetPoints: number;
    /** guessNetPoints - skipNetPoints: positive means flagging beat skipping. */
    guessMinusSkip: number;
    guessAccuracy: number | null;
    answeredAccuracy: number | null;
  };
};

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** UTC calendar date (YYYY-MM-DD) of a timestamp, or null when unparsable. */
function utcDateOf(iso: string | null | undefined): string | null {
  if (typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function utcDateStringOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function advanceUtcDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDateStringOf(d);
}

/**
 * Reads one stored rubric snapshot. A malformed row yields null instead of a
 * guessed value; the writing group then reports no latest rubric.
 */
function storedWritingRubric(
  value: unknown
): WritingInsightGroup["latestRubric"] {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const dimensions = ["ideas", "organization", "language", "conventions"] as const;
  const rubric: NonNullable<WritingInsightGroup["latestRubric"]> = {
    ideas: 0,
    organization: 0,
    language: 0,
    conventions: 0,
    overall: 0,
  };
  for (const dimension of dimensions) {
    const number = raw[dimension];
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < 1 ||
      number > 4
    ) {
      return null;
    }
    rubric[dimension] = number;
  }
  const overall = raw.overall;
  if (typeof overall !== "number" || !Number.isInteger(overall) || overall < 1 || overall > 4) {
    return null;
  }
  rubric.overall = overall;
  return rubric;
}

/**
 * Reads one stored TOEFL rubric snapshot. A malformed row yields null instead
 * of a guessed value; the group then reports no latest rubric.
 */
function storedToeflWritingRubric(
  value: unknown
): ToeflWritingInsightGroup["latestRubric"] {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const dimensions = [
    "task_fulfillment",
    "organization",
    "language_use",
    "development_and_accuracy",
    "overall",
  ] as const;
  const rubric: NonNullable<ToeflWritingInsightGroup["latestRubric"]> = {
    task_fulfillment: 0,
    organization: 0,
    language_use: 0,
    development_and_accuracy: 0,
    overall: 0,
  };
  for (const dimension of dimensions) {
    const number = raw[dimension];
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < 1 ||
      number > 5
    ) {
      return null;
    }
    rubric[dimension] = number;
  }
  return rubric;
}

function storedToeflSpeakingRubric(
  value: unknown
): ToeflSpeakingInsightGroup["latestRubric"] {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const dimensions = [
    "delivery",
    "language_use",
    "topic_development",
    "overall",
  ] as const;
  const rubric: NonNullable<ToeflSpeakingInsightGroup["latestRubric"]> = {
    delivery: 0,
    language_use: 0,
    topic_development: 0,
    overall: 0,
  };
  for (const dimension of dimensions) {
    const number = raw[dimension];
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < 1 ||
      number > 4
    ) {
      return null;
    }
    rubric[dimension] = number;
  }
  return rubric;
}

// ---------------------------------------------------------------------------
// Paged reads
// ---------------------------------------------------------------------------
//
// PostgREST caps a single response at 1000 rows by default, which would
// silently truncate a busy child's window. Every window read pages with an
// explicit limit and a (created_at, id) tiebreaker order — created_at alone
// is identical for all attempts of one session completion and cannot order
// them.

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
    if (batch.length < PAGE_SIZE) {
      return { rows, truncated: false };
    }
  }
  return { rows, truncated: true };
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

/**
 * Whether a children row with this id exists at all. True or false answers
 * the 403-vs-404 split; null means "could not determine" (no service key, or
 * the probe failed), which fails closed to 403.
 */
async function childExists(childId: string): Promise<boolean | null> {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }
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
// Question-type accuracy
// ---------------------------------------------------------------------------

type AttemptBucket = {
  domain: PrepDomain;
  questionType: string;
  attempts: ScoreableAttempt[];
};

const DOMAIN_ORDER: readonly PrepDomain[] = [
  "verbal_synonym",
  "verbal_analogy",
  "reading",
];

type ParsedQuizAnswer = { questionId: string; correct: boolean };

/**
 * Keeps only well-formed quiz answers. `reading_quiz_attempts.answers` is a
 * JSON column written as [{ question_id, selected, correct }] by the quiz
 * submit/retake routes; malformed entries are dropped, never guessed at.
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
    parsed.push({ questionId: candidate.question_id, correct: candidate.correct });
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Tier-2 vocabulary mastery
// ---------------------------------------------------------------------------

type VocabStage = "new" | "learning" | "mastered";

type VocabCardFacts = {
  createdDate: string | null;
  lastReviewDate: string | null;
  intervalDays: number;
};

/**
 * Extracts the mastery facts of one card from its stored SRS state. A card
 * with a malformed state has no review evidence: it reads as "new" (never
 * as mastered), so a broken row can never inflate mastery.
 */
function vocabCardFacts(row: {
  created_at: string | null;
  srs_state: unknown;
}): VocabCardFacts {
  const state =
    row.srs_state != null && typeof row.srs_state === "object"
      ? (row.srs_state as Partial<SrsState>)
      : null;
  const intervalDays =
    state && typeof state.intervalDays === "number" && Number.isFinite(state.intervalDays)
      ? state.intervalDays
      : 0;
  const lastReviewDate =
    state && typeof state.lastReviewedAt === "string"
      ? utcDateOf(state.lastReviewedAt)
      : null;
  return {
    createdDate: utcDateOf(row.created_at),
    lastReviewDate,
    intervalDays,
  };
}

/**
 * Stage of one card from stored SRS facts. "new" means never reviewed
 * (lastReviewedAt is set on every transition, so null is exact). "mastered"
 * means the current interval is at least VOCAB_MASTERED_INTERVAL_DAYS days —
 * the standard mature-card threshold; with the scheduler in srs.ts it takes
 * six consecutive successful reviews to reach.
 */
function vocabStage(card: VocabCardFacts): VocabStage {
  if (card.lastReviewDate == null) return "new";
  return card.intervalDays >= VOCAB_MASTERED_INTERVAL_DAYS ? "mastered" : "learning";
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const supabase = await createClient();
  // Identity must come from the server-verified getUser(): getSession() trusts
  // the cookie's stored user id, and this route's ghost-vs-foreign split runs
  // a service-role existence probe gated on who the caller is.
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
    return NextResponse.json(
      { error: "childId must be a UUID" },
      { status: 400 }
    );
  }

  // A child is never a parent: insights are parent-session only (SCEN-SESS-14).
  if (user.id === childId) {
    return NextResponse.json(
      { error: "Only a parent can view Prep insights" },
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
    // RLS hid the row: the child does not exist, or it belongs to another
    // household. Only a verified parent account may learn which (the service
    // probe answers one boolean and returns no child attributes); a child or
    // any other caller is simply denied.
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
        { error: "Only a parent can view Prep insights" },
        { status: 403 }
      );
    }
    const exists = await childExists(childId);
    if (exists === false) {
      return NextResponse.json({ error: "Child not found" }, { status: 404 });
    }
    // The child exists in another household, or existence could not be
    // determined: deny without disclosing anything further.
    return NextResponse.json({ error: "Not your child" }, { status: 403 });
  }

  if (child.parent_id !== user.id) {
    // Defensive: RLS should already make this unreachable.
    return NextResponse.json({ error: "Not your child" }, { status: 403 });
  }

  const now = new Date();
  const windowStart = advanceUtcDate(utcDateStringOf(now), -(INSIGHTS_WINDOW_DAYS - 1));
  const sinceIso = `${windowStart}T00:00:00.000Z`;

  let truncated = false;

  // 1) Prep session attempts in the window (verbal + reading domains).
  const attemptRows = await readPages((from, to) =>
    supabase
      .from("prep_item_attempts")
      .select("domain, item_ref_id, is_correct, action_state, created_at")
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
  const prepAttempts = attemptRows.rows;

  // 2) Graded Reading quiz attempts on exam-profile passages (the Prep
  //    reading content, same scope as the Daily Mix reading candidates).
  const quizRows = await readPages((from, to) =>
    supabase
      .from("reading_quiz_attempts")
      .select("answers, article_id, created_at, reading_articles!inner(passage_profile)")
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

  // 3) Question types of every reading item referenced by either source.
  const referencedQuestionIds = new Set<string>();
  for (const row of prepAttempts) {
    if (row.domain === "reading") {
      referencedQuestionIds.add(row.item_ref_id);
    }
  }
  const parsedQuizAnswers = quizRows.rows.map((row) => parseQuizAnswers(row.answers));
  for (const answers of parsedQuizAnswers) {
    for (const answer of answers) {
      referencedQuestionIds.add(answer.questionId);
    }
  }

  const questionTypeById = new Map<string, string>();
  const questionIdList = [...referencedQuestionIds];
  for (let i = 0; i < questionIdList.length; i += 100) {
    const chunk = questionIdList.slice(i, i + 100);
    const { data: questions, error: questionsError } = await supabase
      .from("reading_questions")
      .select("id, question_type")
      .in("id", chunk);
    if (questionsError) {
      return NextResponse.json({ error: questionsError.message }, { status: 500 });
    }
    for (const question of questions ?? []) {
      const type = coerceQuestionType(question.question_type);
      questionTypeById.set(question.id, type);
    }
  }

  // 4) Tier-2 vocabulary cards (all-time; the series window applies to the
  //    dates, not to which cards exist).
  const cardRows = await readPages((from, to) =>
    supabase
      .from("prep_vocab_cards")
      .select("id, created_at, srs_state")
      .eq("child_id", childId)
      .eq("vocab_tier", "tier_2")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in cardRows) {
    return NextResponse.json({ error: cardRows.error }, { status: 500 });
  }
  truncated = truncated || cardRows.truncated;

  // 5) SSAT writing submissions (all time; the latest rubric is a stored
  //    snapshot, so later model changes cannot rewrite it).
  const writingRows = await readPages<{
    id: string;
    status: string;
    rubric: unknown;
    graded_at: string | null;
    created_at: string;
  }>((from, to) =>
    supabase
      .from("prep_writing_submissions")
      .select("id, status, rubric, graded_at, created_at")
      .eq("child_id", childId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in writingRows) {
    return NextResponse.json({ error: writingRows.error }, { status: 500 });
  }
  truncated = truncated || writingRows.truncated;

  // 6) TOEFL writing submissions (all time; the latest rubric is a stored
  //    snapshot). Grading columns are service-read only; the essay is never
  //    selected.
  const toeflWritingRows = await readPages<{
    id: string;
    status: string;
    rubric: unknown;
    graded_at: string | null;
    created_at: string;
  }>((from, to) =>
    supabase
      .from("prep_toefl_writing_submissions")
      .select("id, status, rubric, graded_at, created_at")
      .eq("child_id", childId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in toeflWritingRows) {
    return NextResponse.json({ error: toeflWritingRows.error }, { status: 500 });
  }
  truncated = truncated || toeflWritingRows.truncated;

  // 7) TOEFL speaking submissions (all time; the latest rubric is a stored
  //    snapshot). The transcript is private household data and is never
  //    selected for the parent summary.
  const toeflSpeakingRows = await readPages<{
    id: string;
    status: string;
    rubric: unknown;
    graded_at: string | null;
    created_at: string;
  }>((from, to) =>
    supabase
      .from("prep_toefl_speaking_submissions")
      .select("id, status, rubric, graded_at, created_at")
      .eq("child_id", childId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if ("error" in toeflSpeakingRows) {
    return NextResponse.json({ error: toeflSpeakingRows.error }, { status: 500 });
  }
  truncated = truncated || toeflSpeakingRows.truncated;

  // -------------------------------------------------------------------------
  // Question-type accuracy (SCEN-SESS-13). Skips count separately, accuracy
  // follows scoreAttempts' definition: correct / (correct + incorrect).
  // -------------------------------------------------------------------------

  const buckets = new Map<string, AttemptBucket>();
  let unclassified = 0;

  function pushAttempt(domain: PrepDomain, questionType: string, attempt: ScoreableAttempt) {
    const key = `${domain}:${questionType}`;
    const bucket = buckets.get(key) ?? { domain, questionType, attempts: [] };
    bucket.attempts.push(attempt);
    buckets.set(key, bucket);
  }

  for (const row of prepAttempts) {
    const attempt: ScoreableAttempt = {
      isCorrect: row.is_correct === true,
      actionState: row.action_state as PrepActionState,
    };
    if (row.domain === "verbal_synonym") {
      pushAttempt("verbal_synonym", "synonym", attempt);
    } else if (row.domain === "verbal_analogy") {
      pushAttempt("verbal_analogy", "analogy", attempt);
    } else if (row.domain === "reading") {
      const type = questionTypeById.get(row.item_ref_id);
      if (!type) {
        unclassified += 1;
      } else {
        pushAttempt("reading", type, attempt);
      }
    }
  }

  for (const answers of parsedQuizAnswers) {
    for (const answer of answers) {
      const type = questionTypeById.get(answer.questionId);
      if (!type) {
        unclassified += 1;
        continue;
      }
      pushAttempt("reading", type, { isCorrect: answer.correct, actionState: "answered" });
    }
  }

  const questionTypeRows: QuestionTypeInsightRow[] = [...buckets.values()]
    .map((bucket) => {
      const score = scoreAttempts(bucket.attempts);
      const answered = score.correct + score.incorrect;
      return {
        key: `${bucket.domain}:${bucket.questionType}`,
        domain: bucket.domain,
        questionType: bucket.questionType,
        correct: score.correct,
        incorrect: score.incorrect,
        skipped: score.skipped,
        accuracy: answered === 0 ? null : roundTo(score.rawAccuracy, 4),
      };
    })
    .sort(
      (a, b) =>
        DOMAIN_ORDER.indexOf(a.domain) - DOMAIN_ORDER.indexOf(b.domain) ||
        a.questionType.localeCompare(b.questionType)
    );

  // -------------------------------------------------------------------------
  // Quantitative accuracy by content domain (SCEN-QS-20/21). The attempt
  // domain is the protocol value `quantitative`; the item row owns the content
  // domain. Answer keys and explanations are never selected.
  // -------------------------------------------------------------------------

  const QUANTITATIVE_DOMAIN_ORDER = [
    "arithmetic",
    "algebra",
    "geometry",
    "data_probability",
    "word_problem",
  ];
  const quantitativeIds = [
    ...new Set(
      prepAttempts
        .filter((row) => row.domain === "quantitative")
        .map((row) => row.item_ref_id)
    ),
  ];
  const quantitativeDomainById = new Map<string, string>();
  for (let i = 0; i < quantitativeIds.length; i += 100) {
    const chunk = quantitativeIds.slice(i, i + 100);
    const { data: items, error: itemsError } = await supabase
      .from("prep_quantitative_items")
      .select("id, domain")
      .in("id", chunk);
    if (itemsError) {
      return NextResponse.json({ error: itemsError.message }, { status: 500 });
    }
    for (const item of items ?? []) {
      quantitativeDomainById.set(item.id, item.domain);
    }
  }

  const quantitativeBuckets = new Map<string, ScoreableAttempt[]>();
  let quantitativeUnclassified = 0;
  for (const row of prepAttempts) {
    if (row.domain !== "quantitative") continue;
    const contentDomain = quantitativeDomainById.get(row.item_ref_id);
    if (!contentDomain) {
      quantitativeUnclassified += 1;
      continue;
    }
    const bucket = quantitativeBuckets.get(contentDomain) ?? [];
    bucket.push({
      isCorrect: row.is_correct === true,
      actionState: row.action_state as PrepActionState,
    });
    quantitativeBuckets.set(contentDomain, bucket);
  }

  const quantitativeRows: QuantitativeAccuracyRow[] = [
    ...quantitativeBuckets.entries(),
  ]
    .map(([domain, attempts]) => {
      const score = scoreAttempts(attempts);
      const answered = score.correct + score.incorrect;
      return {
        key: `quantitative:${domain}`,
        domain,
        correct: score.correct,
        incorrect: score.incorrect,
        skipped: score.skipped,
        accuracy: answered === 0 ? null : roundTo(score.rawAccuracy, 4),
      };
    })
    .sort(
      (a, b) =>
        QUANTITATIVE_DOMAIN_ORDER.indexOf(a.domain) -
          QUANTITATIVE_DOMAIN_ORDER.indexOf(b.domain) ||
        a.domain.localeCompare(b.domain)
    );

  // -------------------------------------------------------------------------
  // Listening accuracy by question type (SCEN-LIST-20). The attempt domain is
  // `listening`; the question row owns the type. Keys and transcript are never
  // selected.
  // -------------------------------------------------------------------------

  const listeningIds = [
    ...new Set(
      prepAttempts
        .filter((row) => row.domain === "listening")
        .map((row) => row.item_ref_id)
    ),
  ];
  const listeningTypeById = new Map<string, string>();
  for (let i = 0; i < listeningIds.length; i += 100) {
    const chunk = listeningIds.slice(i, i + 100);
    const { data: questions, error: questionsError } = await supabase
      .from("prep_listening_questions")
      .select("id, question_type")
      .in("id", chunk);
    if (questionsError) {
      return NextResponse.json({ error: questionsError.message }, { status: 500 });
    }
    for (const question of questions ?? []) {
      listeningTypeById.set(question.id, question.question_type);
    }
  }

  const listeningBuckets = new Map<string, ScoreableAttempt[]>();
  let listeningUnclassified = 0;
  for (const row of prepAttempts) {
    if (row.domain !== "listening") continue;
    const questionType = listeningTypeById.get(row.item_ref_id);
    if (!questionType) {
      listeningUnclassified += 1;
      continue;
    }
    const bucket = listeningBuckets.get(questionType) ?? [];
    bucket.push({
      isCorrect: row.is_correct === true,
      actionState: row.action_state as PrepActionState,
    });
    listeningBuckets.set(questionType, bucket);
  }

  const listeningRows: ListeningAccuracyRow[] = [...listeningBuckets.entries()]
    .map(([questionType, attempts]) => {
      const score = scoreAttempts(attempts);
      const answered = score.correct + score.incorrect;
      return {
        key: `listening:${questionType}`,
        questionType,
        correct: score.correct,
        incorrect: score.incorrect,
        skipped: score.skipped,
        accuracy: answered === 0 ? null : roundTo(score.rawAccuracy, 4),
      };
    })
    .sort((a, b) => a.questionType.localeCompare(b.questionType));

  const listeningTotal = scoreAttempts(
    prepAttempts
      .filter((row) => row.domain === "listening")
      .map((row) => ({
        isCorrect: row.is_correct === true,
        actionState: row.action_state as PrepActionState,
      }))
  );

  // -------------------------------------------------------------------------
  // Skip vs Guess net-score impact (prep_item_attempts, this window).
  // -------------------------------------------------------------------------

  const scoreable = prepAttempts.map((row) => ({
    isCorrect: row.is_correct === true,
    actionState: row.action_state as PrepActionState,
  }));
  const skippedAttempts = scoreable.filter((a) => a.actionState === "skipped");
  const flaggedAttempts = scoreable.filter((a) => a.actionState === "flagged_guess");
  const answeredAttempts = scoreable.filter((a) => a.actionState === "answered");

  const skipScore = scoreAttempts(skippedAttempts);
  const guessScore = scoreAttempts(flaggedAttempts);
  const answeredScore = scoreAttempts(answeredAttempts);

  const skipGuess: ParentPrepInsights["skipGuess"] = {
    attempts: scoreable.length,
    skipped: skippedAttempts.length,
    flaggedGuesses: flaggedAttempts.length,
    flaggedCorrect: guessScore.correct,
    flaggedIncorrect: guessScore.incorrect,
    skipNetPoints: roundTo(skipScore.netScore, 2),
    guessNetPoints: roundTo(guessScore.netScore, 2),
    guessMinusSkip: roundTo(guessScore.netScore - skipScore.netScore, 2),
    guessAccuracy:
      guessScore.correct + guessScore.incorrect === 0
        ? null
        : roundTo(guessScore.rawAccuracy, 4),
    answeredAccuracy:
      answeredScore.correct + answeredScore.incorrect === 0
        ? null
        : roundTo(answeredScore.rawAccuracy, 4),
  };

  // -------------------------------------------------------------------------
  // Tier-2 vocabulary mastery snapshot and replay series.
  // -------------------------------------------------------------------------

  const cards = cardRows.rows.map(vocabCardFacts);
  const stages = cards.map(vocabStage);

  const snapshot = {
    total: cards.length,
    mastered: stages.filter((stage) => stage === "mastered").length,
    learning: stages.filter((stage) => stage === "learning").length,
    new: stages.filter((stage) => stage === "new").length,
  };

  const series: VocabSeriesPoint[] = [];
  if (snapshot.total > 0) {
    const today = utcDateStringOf(now);
    for (let day = windowStart; day <= today; day = advanceUtcDate(day, 1)) {
      const total = cards.filter(
        (card) => card.createdDate != null && card.createdDate <= day
      ).length;
      const mastered = cards.filter(
        (card) =>
          card.lastReviewDate != null &&
          card.lastReviewDate <= day &&
          card.intervalDays >= VOCAB_MASTERED_INTERVAL_DAYS
      ).length;
      series.push({
        date: day,
        total,
        mastered,
        masteryRate: total === 0 ? null : roundTo(mastered / total, 4),
      });
    }
  }

  // -------------------------------------------------------------------------
  // SSAT writing group: counts plus the latest valid stored rubric.
  // -------------------------------------------------------------------------

  let writingGraded = 0;
  let latestRubric: WritingInsightGroup["latestRubric"] = null;
  let latestSubmissionId: string | null = null;
  let latestGradedAt: string | null = null;
  let latestTime = "";

  for (const row of writingRows.rows) {
    if (row.status !== "graded") continue;
    writingGraded += 1;
    const rubric = storedWritingRubric(row.rubric);
    if (rubric === null) continue;
    const time = row.graded_at ?? row.created_at;
    if (time > latestTime) {
      latestTime = time;
      latestRubric = rubric;
      latestSubmissionId = row.id;
      latestGradedAt = row.graded_at;
    }
  }

  const writing: WritingInsightGroup = {
    submissions: writingRows.rows.length,
    graded: writingGraded,
    latestRubric,
    latestSubmissionId,
    latestGradedAt,
  };

  // -------------------------------------------------------------------------
  // TOEFL writing group: counts plus the latest valid stored rubric.
  // -------------------------------------------------------------------------

  let toeflWritingGraded = 0;
  let toeflLatestRubric: ToeflWritingInsightGroup["latestRubric"] = null;
  let toeflLatestSubmissionId: string | null = null;
  let toeflLatestGradedAt: string | null = null;
  let toeflLatestTime = "";

  for (const row of toeflWritingRows.rows) {
    if (row.status !== "graded") continue;
    toeflWritingGraded += 1;
    const rubric = storedToeflWritingRubric(row.rubric);
    if (rubric === null) continue;
    const time = row.graded_at ?? row.created_at;
    if (time > toeflLatestTime) {
      toeflLatestTime = time;
      toeflLatestRubric = rubric;
      toeflLatestSubmissionId = row.id;
      toeflLatestGradedAt = row.graded_at;
    }
  }

  const toeflWriting: ToeflWritingInsightGroup = {
    submissions: toeflWritingRows.rows.length,
    graded: toeflWritingGraded,
    latestRubric: toeflLatestRubric,
    latestSubmissionId: toeflLatestSubmissionId,
    latestGradedAt: toeflLatestGradedAt,
  };

  // -------------------------------------------------------------------------
  // TOEFL speaking group: counts plus the latest valid stored rubric.
  // -------------------------------------------------------------------------

  let toeflSpeakingGraded = 0;
  let toeflSpeakingLatestRubric: ToeflSpeakingInsightGroup["latestRubric"] = null;
  let toeflSpeakingLatestSubmissionId: string | null = null;
  let toeflSpeakingLatestGradedAt: string | null = null;
  let toeflSpeakingLatestTime = "";

  for (const row of toeflSpeakingRows.rows) {
    if (row.status !== "graded") continue;
    toeflSpeakingGraded += 1;
    const rubric = storedToeflSpeakingRubric(row.rubric);
    if (rubric === null) continue;
    const time = row.graded_at ?? row.created_at;
    if (time > toeflSpeakingLatestTime) {
      toeflSpeakingLatestTime = time;
      toeflSpeakingLatestRubric = rubric;
      toeflSpeakingLatestSubmissionId = row.id;
      toeflSpeakingLatestGradedAt = row.graded_at;
    }
  }

  const toeflSpeaking: ToeflSpeakingInsightGroup = {
    submissions: toeflSpeakingRows.rows.length,
    graded: toeflSpeakingGraded,
    latestRubric: toeflSpeakingLatestRubric,
    latestSubmissionId: toeflSpeakingLatestSubmissionId,
    latestGradedAt: toeflSpeakingLatestGradedAt,
  };

  const insights: ParentPrepInsights = {
    childId,
    generatedAt: now.toISOString(),
    windowDays: INSIGHTS_WINDOW_DAYS,
    windowStart,
    truncated,
    prepEnabled: child.prep_enabled,
    questionTypes: {
      readingScope: "exam_passages",
      rows: questionTypeRows,
      unclassified,
    },
    quantitative: {
      rows: quantitativeRows,
      unclassified: quantitativeUnclassified,
    },
    listening: {
      correct: listeningTotal.correct,
      incorrect: listeningTotal.incorrect,
      skipped: listeningTotal.skipped,
      accuracy:
        listeningTotal.correct + listeningTotal.incorrect === 0
          ? null
          : roundTo(listeningTotal.rawAccuracy, 4),
      rows: listeningRows,
      unclassified: listeningUnclassified,
    },
    writing,
    toeflWriting,
    toeflSpeaking,
    vocabulary: {
      tier: "tier_2",
      masteredIntervalDays: VOCAB_MASTERED_INTERVAL_DAYS,
      ...snapshot,
      masteryRate:
        snapshot.total === 0 ? null : roundTo(snapshot.mastered / snapshot.total, 4),
      series,
      method: "current_srs_state_replay",
    },
    wpm: {
      series: [],
      status: "unavailable",
      reason: "reading_duration_not_recorded",
    },
    skipGuess,
  };

  return NextResponse.json(insights);
}
