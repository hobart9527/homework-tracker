/**
 * TOEFL speaking parent insight group.
 *
 * The route is exercised through a PostgREST-shaped mock: the group is derived
 * from stored submissions only, counts only the requested child, never selects
 * the transcript, and never fabricates a rubric. A panel test proves the group
 * renders without a predicted score.
 */
import { createElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/prep/parent-insights/route";
import { PrepInsightsPanel } from "@/components/parent/PrepInsightsPanel";

type Row = Record<string, any>;

const PARENT = "55555555-5555-4555-8555-555555555555";
const CHILD = "11111111-1111-4111-8111-111111111111";
const FOREIGN_CHILD = "22222222-2222-4222-8222-222222222222";

const NOW = "2026-12-05T12:00:00.000Z";

const VALID_RUBRIC = {
  delivery: 3,
  language_use: 4,
  topic_development: 2,
  overall: 3,
};

type ResolvedQuery = {
  table: string;
  columns: string;
  filters: Array<{ kind: string; key: string; value: any }>;
  range: { from: number; to: number } | null;
};

class QueryMock {
  private filters: ResolvedQuery["filters"] = [];
  private rangeWindow: ResolvedQuery["range"] = null;

  constructor(
    private client: SupabaseMock,
    private table: string,
    private columns = "*"
  ) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  eq(key: string, value: any) {
    this.filters.push({ kind: "eq", key, value });
    return this;
  }
  in(key: string, value: any[]) {
    this.filters.push({ kind: "in", key, value });
    return this;
  }
  gte(key: string, value: any) {
    this.filters.push({ kind: "gte", key, value });
    return this;
  }
  lte(key: string, value: any) {
    this.filters.push({ kind: "lte", key, value });
    return this;
  }
  order() {
    return this;
  }
  range(from: number, to: number) {
    this.rangeWindow = { from, to };
    return this;
  }
  maybeSingle() {
    return this.resolve().then((result) => ({
      data: (result.data as Row[])[0] ?? null,
      error: null,
    }));
  }
  single() {
    return this.maybeSingle();
  }
  then<T>(onFulfilled?: ((value: any) => T) | null, onRejected?: ((reason: any) => T) | null) {
    return this.resolve().then(onFulfilled as any, onRejected as any);
  }

  private async resolve(): Promise<{ data: Row[]; error: null }> {
    this.client.queries.push({
      table: this.table,
      columns: this.columns,
      filters: [...this.filters],
      range: this.rangeWindow,
    });
    let rows = [...(this.client.data[this.table] ?? [])];
    for (const filter of this.filters) {
      if (filter.kind === "eq") {
        rows = rows.filter((row) => row[filter.key] === filter.value);
      } else if (filter.kind === "in") {
        rows = rows.filter((row) => filter.value.includes(row[filter.key]));
      } else if (filter.kind === "gte") {
        rows = rows.filter((row) => row[filter.key] >= filter.value);
      } else if (filter.kind === "lte") {
        rows = rows.filter((row) => row[filter.key] <= filter.value);
      }
    }
    if (this.rangeWindow) rows = rows.slice(this.rangeWindow.from, this.rangeWindow.to + 1);
    return { data: rows, error: null };
  }
}

class SupabaseMock {
  queries: ResolvedQuery[] = [];

  constructor(
    public data: Record<string, Row[]>,
    public verifiedUserId: string | null = PARENT
  ) {}

  auth = {
    getUser: async () => ({
      data: { user: this.verifiedUserId ? { id: this.verifiedUserId } : null },
      error: this.verifiedUserId ? null : { message: "Auth session missing" },
    }),
  };

  from(table: string) {
    return new QueryMock(this, table);
  }
}

function baseData(submissions: Row[]): Record<string, Row[]> {
  return {
    children: [{ id: CHILD, parent_id: PARENT, prep_enabled: true }],
    parents: [{ id: PARENT }],
    prep_item_attempts: [],
    reading_quiz_attempts: [],
    reading_questions: [],
    prep_vocab_cards: [],
    prep_writing_submissions: [],
    prep_toefl_writing_submissions: [],
    prep_toefl_speaking_submissions: submissions,
    prep_quantitative_items: [],
    prep_listening_questions: [],
  };
}

async function getInsights(submissions: Row[]) {
  const session = new SupabaseMock(baseData(submissions));
  createClientMock.mockResolvedValue(session);
  const response = await GET(
    new Request(`http://localhost/api/prep/parent-insights?childId=${CHILD}`)
  );
  expect(response.status).toBe(200);
  return { body: await response.json(), session };
}

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createClientMock,
}));

beforeEach(() => {
  createClientMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/prep/parent-insights — TOEFL speaking group", () => {
  it("counts only the child's submissions and returns the latest four-dimension rubric", async () => {
    const { body, session } = await getInsights([
      {
        id: "speaking-old",
        child_id: CHILD,
        status: "graded",
        rubric: { ...VALID_RUBRIC, overall: 2 },
        graded_at: "2026-12-01T10:00:00.000Z",
        created_at: "2026-12-01T09:00:00.000Z",
      },
      {
        id: "speaking-new",
        child_id: CHILD,
        status: "graded",
        rubric: VALID_RUBRIC,
        graded_at: "2026-12-04T10:00:00.000Z",
        created_at: "2026-12-04T09:00:00.000Z",
      },
      {
        id: "speaking-failed",
        child_id: CHILD,
        status: "transcription_failed",
        rubric: null,
        graded_at: null,
        created_at: "2026-12-03T09:00:00.000Z",
      },
      {
        id: "foreign-speaking",
        child_id: FOREIGN_CHILD,
        status: "graded",
        rubric: VALID_RUBRIC,
        graded_at: "2026-12-05T10:00:00.000Z",
        created_at: "2026-12-05T09:00:00.000Z",
      },
    ]);

    expect(body.toeflSpeaking).toEqual({
      submissions: 3,
      graded: 2,
      latestRubric: VALID_RUBRIC,
      latestSubmissionId: "speaking-new",
      latestGradedAt: "2026-12-04T10:00:00.000Z",
    });

    const queries = session.queries.filter(
      (query) => query.table === "prep_toefl_speaking_submissions"
    );
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query.filters).toContainEqual({ kind: "eq", key: "child_id", value: CHILD });
      expect(query.columns).not.toContain("transcript");
    }
  });

  it("returns an empty group for a child with no speaking submissions", async () => {
    const { body } = await getInsights([]);
    expect(body.toeflSpeaking).toEqual({
      submissions: 0,
      graded: 0,
      latestRubric: null,
      latestSubmissionId: null,
      latestGradedAt: null,
    });
  });

  it("never fabricates a rubric from a malformed stored row", async () => {
    const { body } = await getInsights([
      {
        id: "speaking-bad-rubric",
        child_id: CHILD,
        status: "graded",
        rubric: { ...VALID_RUBRIC, overall: 9 },
        graded_at: "2026-12-04T10:00:00.000Z",
        created_at: "2026-12-04T09:00:00.000Z",
      },
    ]);
    expect(body.toeflSpeaking).toMatchObject({
      submissions: 1,
      graded: 1,
      latestRubric: null,
      latestSubmissionId: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Panel rendering
// ---------------------------------------------------------------------------

const INSIGHTS = {
  childId: CHILD,
  generatedAt: NOW,
  windowDays: 90,
  windowStart: "2026-09-07",
  truncated: false,
  prepEnabled: true,
  questionTypes: { readingScope: "exam_passages", rows: [], unclassified: 0 },
  quantitative: { rows: [], unclassified: 0 },
  listening: { correct: 0, incorrect: 0, skipped: 0, accuracy: null, rows: [], unclassified: 0 },
  writing: {
    submissions: 0,
    graded: 0,
    latestRubric: null,
    latestSubmissionId: null,
    latestGradedAt: null,
  },
  toeflWriting: {
    submissions: 0,
    graded: 0,
    latestRubric: null,
    latestSubmissionId: null,
    latestGradedAt: null,
  },
  toeflSpeaking: {
    submissions: 2,
    graded: 1,
    latestRubric: VALID_RUBRIC,
    latestSubmissionId: "speaking-new",
    latestGradedAt: "2026-12-04T10:00:00.000Z",
  },
  vocabulary: {
    tier: "tier_2",
    masteredIntervalDays: 21,
    total: 0,
    mastered: 0,
    learning: 0,
    new: 0,
    masteryRate: null,
    series: [],
    method: "current_srs_state_replay",
  },
  wpm: { series: [], status: "unavailable", reason: "reading_duration_not_recorded" },
  skipGuess: {
    attempts: 0,
    skipped: 0,
    flaggedGuesses: 0,
    flaggedCorrect: 0,
    flaggedIncorrect: 0,
    skipNetPoints: 0,
    guessNetPoints: 0,
    guessMinusSkip: 0,
    guessAccuracy: null,
    answeredAccuracy: null,
  },
};

describe("PrepInsightsPanel — TOEFL speaking card", () => {
  it("renders submission counts and the four stored dimensions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => INSIGHTS,
      })
    );
    const { container } = render(
      createElement(PrepInsightsPanel, { childId: CHILD, childName: "小明" })
    );

    await waitFor(() =>
      expect(screen.getByTestId("insights-toefl-speaking")).toBeInTheDocument()
    );
    expect(screen.getByTestId("toefl-speaking-submissions").textContent).toContain("2");
    expect(screen.getByTestId("toefl-speaking-graded").textContent).toContain("1");
    for (const [dimension, score] of [
      ["delivery", "3"],
      ["language_use", "4"],
      ["topic_development", "2"],
      ["overall", "3"],
    ] as const) {
      expect(
        screen.getByTestId(`toefl-speaking-dimension-${dimension}`).textContent
      ).toContain(score);
    }
    expect(container.textContent ?? "").not.toMatch(/predicted|scaled|percentile/i);
  });
});
