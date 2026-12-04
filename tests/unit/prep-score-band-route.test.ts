import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /api/prep/score-band authorization matrix and derivation
 * (SCEN-BAND-01..04, 06, 09, 12). The route reads the same stored attempts as
 * parent insights over a 90-day window; denied callers read no child data and
 * a child session never receives a band.
 */

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

import { GET } from "@/app/api/prep/score-band/route";

type Row = Record<string, any>;

type ResolvedQuery = {
  table: string;
  columns: string;
  filters: Array<{ kind: string; key: string; value: any }>;
  orders: Array<{ key: string; ascending: boolean }>;
  range: { from: number; to: number } | null;
};

type TableData = Row[] | ((query: ResolvedQuery) => Row[] | { error: { message: string } });

function getPath(row: Row, key: string): any {
  return key.split(".").reduce((value: any, part: string) => value?.[part], row);
}

function compareValues(a: any, b: any): number {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : 1;
}

class QueryMock {
  private filters: ResolvedQuery["filters"] = [];
  private orders: ResolvedQuery["orders"] = [];
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;

  constructor(
    private client: SupabaseMock,
    private table: string,
    private columns: string = "*"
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
  order(key: string, opts: { ascending?: boolean } = {}) {
    this.orders.push({ key, ascending: opts.ascending ?? true });
    return this;
  }
  range(from: number, to: number) {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }

  maybeSingle(): Promise<{ data: Row | null; error: null }> {
    return this.resolve().then((result) => ({
      data: (result.data as Row[])[0] ?? null,
      error: null,
    }));
  }
  single() {
    return this.maybeSingle();
  }
  then<TResult1 = any, TResult2 = never>(
    onFulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.resolve().then(onFulfilled as any, onRejected);
  }

  private async resolve(): Promise<{ data: Row[]; error: { message: string } | null }> {
    const resolved: ResolvedQuery = {
      table: this.table,
      columns: this.columns,
      filters: [...this.filters],
      orders: [...this.orders],
      range: this.rangeFrom == null ? null : { from: this.rangeFrom, to: this.rangeTo ?? this.rangeFrom },
    };
    this.client.queries.push(resolved);

    const source = this.client.data[this.table];
    const produced = typeof source === "function" ? source(resolved) : source ?? [];
    if ("error" in produced) return { data: [], error: produced.error };
    let rows = [...produced];

    for (const filter of resolved.filters) {
      if (filter.kind === "eq") {
        rows = rows.filter((row) => getPath(row, filter.key) === filter.value);
      } else if (filter.kind === "in") {
        rows = rows.filter((row) => filter.value.includes(getPath(row, filter.key)));
      } else if (filter.kind === "gte") {
        rows = rows.filter((row) => getPath(row, filter.key) >= filter.value);
      } else if (filter.kind === "lte") {
        rows = rows.filter((row) => getPath(row, filter.key) <= filter.value);
      }
    }
    for (const order of [...resolved.orders].reverse()) {
      rows = [...rows].sort(
        (a, b) =>
          compareValues(getPath(a, order.key), getPath(b, order.key)) *
          (order.ascending ? 1 : -1)
      );
    }
    if (resolved.range) rows = rows.slice(resolved.range.from, resolved.range.to + 1);
    return { data: rows, error: null };
  }
}

class SupabaseMock {
  queries: ResolvedQuery[] = [];

  constructor(
    private sessionUserId: string | null,
    public data: Record<string, TableData>,
    private verifiedUserId: string | null = sessionUserId
  ) {}

  auth = {
    getSession: async () => ({
      data: { session: this.sessionUserId ? { user: { id: this.sessionUserId } } : null },
    }),
    getUser: async () => ({
      data: { user: this.verifiedUserId ? { id: this.verifiedUserId } : null },
      error: this.verifiedUserId ? null : { message: "Auth session missing" },
    }),
  };

  from(table: string) {
    return new QueryMock(this, table);
  }

  queriedTables(): string[] {
    return this.queries.map((query) => query.table);
  }

  filtersOf(table: string): Array<{ kind: string; key: string; value: any }> {
    return this.queries.filter((query) => query.table === table).flatMap((query) => query.filters);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = "2026-12-04T12:00:00.000Z";
const PARENT = "parent-1";
const OTHER_PARENT = "parent-2";
const CHILD = "11111111-1111-4111-8111-111111111111";
const FOREIGN_CHILD = "22222222-2222-4222-8222-222222222222";
const GHOST_CHILD = "99999999-9999-4999-8999-999999999999";

function attempt(partial: Partial<Row> & Pick<Row, "domain" | "created_at">): Row {
  return {
    id: `attempt-${partial.domain}-${partial.created_at}`,
    child_id: CHILD,
    is_correct: false,
    action_state: "answered",
    ...partial,
  };
}

const PREP_ATTEMPTS: Row[] = [
  // Verbal: 15 correct, 5 incorrect -> 0.75 over 20 answers (medium).
  ...Array.from({ length: 20 }, (_, index) =>
    attempt({
      id: `verbal-${index}`,
      domain: index % 4 === 3 ? "verbal_analogy" : "verbal_synonym",
      is_correct: index < 15,
      created_at: `2026-12-01T10:00:${String(index).padStart(2, "0")}.000Z`,
    })
  ),
  // Quantitative: 30 correct -> 1.0 over 30 answers (high).
  ...Array.from({ length: 30 }, (_, index) =>
    attempt({
      id: `quant-${index}`,
      domain: "quantitative",
      is_correct: true,
      created_at: `2026-12-02T10:00:${String(index).padStart(2, "0")}.000Z`,
    })
  ),
  // Reading Prep attempts: 3 correct.
  ...Array.from({ length: 3 }, (_, index) =>
    attempt({
      id: `reading-${index}`,
      domain: "reading",
      is_correct: true,
      created_at: `2026-12-03T10:00:0${index}.000Z`,
    })
  ),
  // Listening: 10 correct, 4 incorrect -> 14 answers (medium).
  ...Array.from({ length: 14 }, (_, index) =>
    attempt({
      id: `listening-${index}`,
      domain: "listening",
      is_correct: index < 10,
      created_at: `2026-12-03T11:00:${String(index).padStart(2, "0")}.000Z`,
    })
  ),
  // Outside the window -> excluded.
  attempt({ id: "old", domain: "verbal_synonym", is_correct: true, created_at: "2026-08-01T00:00:00.000Z" }),
  // Another child's attempt -> excluded by the child filter.
  attempt({ id: "foreign", child_id: FOREIGN_CHILD, domain: "verbal_synonym", is_correct: true, created_at: "2026-12-03T00:00:00.000Z" }),
];

const QUIZ_ATTEMPTS: Row[] = [
  {
    id: "quiz-ssat",
    child_id: CHILD,
    created_at: "2026-12-03T12:00:00.000Z",
    reading_articles: { passage_profile: "ssat_passage" },
    answers: [
      { question_id: "q1", selected: "B", correct: true },
      { question_id: "q2", selected: "A", correct: false },
    ],
  },
  {
    id: "quiz-general",
    child_id: CHILD,
    created_at: "2026-12-03T12:30:00.000Z",
    reading_articles: { passage_profile: "general_ib" },
    answers: [{ question_id: "q3", selected: "A", correct: true }],
  },
  {
    id: "quiz-old",
    child_id: CHILD,
    created_at: "2026-07-01T00:00:00.000Z",
    reading_articles: { passage_profile: "toefl_passage" },
    answers: [{ question_id: "q4", selected: "A", correct: true }],
  },
];

const WRITING_ROWS: Row[] = [
  {
    id: "writing-1",
    child_id: CHILD,
    status: "graded",
    graded_at: "2026-12-01T00:00:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
    rubric: {
      task_fulfillment: 3,
      organization: 3,
      language_use: 2,
      development_and_accuracy: 3,
      overall: 3,
    },
  },
  {
    id: "writing-2",
    child_id: CHILD,
    status: "graded",
    graded_at: "2026-12-03T00:00:00.000Z",
    created_at: "2026-12-03T00:00:00.000Z",
    rubric: {
      task_fulfillment: 4,
      organization: 4,
      language_use: 4,
      development_and_accuracy: 4,
      overall: 4,
    },
  },
  {
    id: "writing-3",
    child_id: CHILD,
    status: "graded",
    graded_at: "2026-12-02T00:00:00.000Z",
    created_at: "2026-12-02T00:00:00.000Z",
    rubric: {
      task_fulfillment: 2,
      organization: 2,
      language_use: 2,
      development_and_accuracy: 2,
      overall: 3,
    },
  },
  {
    // A graded row with a malformed rubric contributes no band or sample.
    id: "writing-malformed",
    child_id: CHILD,
    status: "graded",
    graded_at: "2026-12-04T00:00:00.000Z",
    created_at: "2026-12-04T00:00:00.000Z",
    rubric: { overall: 9 },
  },
  {
    id: "writing-pending",
    child_id: CHILD,
    status: "grading",
    graded_at: null,
    created_at: "2026-12-04T01:00:00.000Z",
    rubric: null,
  },
];

const SPEAKING_ROWS: Row[] = [
  {
    id: "speaking-1",
    child_id: CHILD,
    status: "graded",
    graded_at: "2026-12-03T00:00:00.000Z",
    created_at: "2026-12-03T00:00:00.000Z",
    rubric: { delivery: 3, language_use: 3, topic_development: 2, overall: 3 },
  },
];

const ALL_CHILDREN: Row[] = [
  { id: CHILD, parent_id: PARENT, prep_enabled: true },
  { id: FOREIGN_CHILD, parent_id: OTHER_PARENT, prep_enabled: false },
];
const ALL_PARENTS: Row[] = [{ id: PARENT }, { id: OTHER_PARENT }];

function makeClients(
  sessionUserId: string | null,
  overrides: {
    data?: Record<string, TableData>;
    serviceData?: Record<string, TableData>;
    verifiedUserId?: string | null;
  } = {}
) {
  const visibleChildren = ALL_CHILDREN.filter(
    (row) => row.parent_id === sessionUserId || row.id === sessionUserId
  );
  const verifiedUserId =
    overrides.verifiedUserId === undefined ? sessionUserId : overrides.verifiedUserId;
  const session = new SupabaseMock(
    sessionUserId,
    {
      children: visibleChildren,
      parents: ALL_PARENTS,
      prep_item_attempts: PREP_ATTEMPTS,
      reading_quiz_attempts: QUIZ_ATTEMPTS,
      prep_toefl_writing_submissions: WRITING_ROWS,
      prep_toefl_speaking_submissions: SPEAKING_ROWS,
      ...overrides.data,
    },
    verifiedUserId
  );
  const service = new SupabaseMock(sessionUserId, {
    children: ALL_CHILDREN,
    ...overrides.serviceData,
  });
  createClientMock.mockResolvedValue(session);
  createServiceRoleClientMock.mockResolvedValue(service);
  return { session, service };
}

function getRequest(childId?: string): Request {
  const query = childId ? `?childId=${encodeURIComponent(childId)}` : "";
  return new Request(`http://localhost/api/prep/score-band${query}`);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
  process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-secret";
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// SCEN-BAND-01..03: authorization
// ---------------------------------------------------------------------------

describe("GET /api/prep/score-band — authorization (SCEN-BAND-01..03)", () => {
  it("401 when there is no verified user, before any data query", async () => {
    const { session, service } = makeClients(null);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("401 when the cookie claims a user but getUser verifies nobody", async () => {
    const { session, service } = makeClients(PARENT, { verifiedUserId: null });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(401);
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not a uuid", "child-1"],
    ["an injected tail", `${CHILD}' OR '1'='1`],
  ])("400 for a malformed childId (%s) without touching the database", async (_label, childId) => {
    const { session, service } = makeClients(PARENT);
    const response = await GET(getRequest(childId));
    expect(response.status).toBe(400);
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 when the child requests their own band, before any data query", async () => {
    const { session, service } = makeClients(CHILD);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(403);
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 when a non-parent requests another household's child", async () => {
    const { session, service } = makeClients("some-non-parent-user");
    const response = await GET(getRequest(FOREIGN_CHILD));
    expect(response.status).toBe(403);
    expect(session.queriedTables().sort()).toEqual(["children", "parents"]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 for an unrelated parent with no child data anywhere", async () => {
    const { session, service } = makeClients(OTHER_PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(403);
    expect(Object.keys(await response.json())).toEqual(["error"]);
    const dataTables = [
      "prep_item_attempts",
      "reading_quiz_attempts",
      "prep_toefl_writing_submissions",
      "prep_toefl_speaking_submissions",
    ];
    expect(session.queriedTables().filter((table) => dataTables.includes(table))).toEqual([]);
    expect(service.queriedTables().filter((table) => dataTables.includes(table))).toEqual([]);
  });

  it("404 for a ghost child id", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(GHOST_CHILD));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Child not found" });
  });

  it("fails closed to 403 when the existence probe cannot run (no service key)", async () => {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    try {
      const { service } = makeClients(PARENT);
      const response = await GET(getRequest(GHOST_CHILD));
      expect(response.status).toBe(403);
      expect(service.queriedTables()).toEqual([]);
    } finally {
      if (key !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = key;
    }
  });
});

// ---------------------------------------------------------------------------
// SCEN-BAND-01/04/06/07/09: owning parent gets the bands
// ---------------------------------------------------------------------------

describe("GET /api/prep/score-band — estimated bands (SCEN-BAND-01/04/06/07/09)", () => {
  it("returns both track groups, every response labelled non-official", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.childId).toBe(CHILD);
    expect(body.windowDays).toBe(90);
    expect(body.windowStart).toBe("2026-09-06");
    expect(body.generatedAt).toBe(NOW);
    expect(body.truncated).toBe(false);
    expect(body.official).toBe(false);
    expect(body.method).toBe("accuracy_heuristic_v1");
    expect(body.note).toContain("不是官方分数");

    // SSAT: 0.75 -> 640 ±30; 1.0 -> 710; reading 0.8 -> 660 ±30.
    expect(body.ssat.sections.verbal).toEqual({
      status: "estimated",
      band: { low: 610, high: 670 },
      confidence: "medium",
      sampleSize: 20,
      method: "accuracy_heuristic_v1",
    });
    expect(body.ssat.sections.quantitative).toMatchObject({
      band: { low: 680, high: 710 },
      confidence: "high",
      sampleSize: 30,
    });
    expect(body.ssat.sections.reading).toMatchObject({
      band: { low: 630, high: 690 },
      confidence: "low",
      sampleSize: 5,
    });
    expect(body.ssat.total).toMatchObject({
      band: { low: 1920, high: 2070 },
      confidence: "low",
      sampleSize: 55,
    });

    // TOEFL: reading 0.8 * 30 = 24; listening 10/14; writing overall 4/5;
    // speaking overall 3/4.
    expect(body.toefl.sections.reading).toMatchObject({
      band: { low: 21, high: 27 },
      confidence: "low",
      sampleSize: 5,
    });
    expect(body.toefl.sections.listening).toMatchObject({
      band: { low: 18, high: 24 },
      confidence: "medium",
      sampleSize: 14,
    });
    expect(body.toefl.sections.writing).toMatchObject({
      band: { low: 21, high: 27 },
      confidence: "medium",
      sampleSize: 3,
    });
    expect(body.toefl.sections.speaking).toMatchObject({
      band: { low: 20, high: 26 },
      confidence: "low",
      sampleSize: 1,
    });
    expect(body.toefl.total).toMatchObject({
      band: { low: 80, high: 104 },
      confidence: "low",
      sampleSize: 23,
    });

    // No predicted/scaled/percentile key or value leaks into the response.
    expect(JSON.stringify(body)).not.toMatch(/predicted|scaled|percentile/i);
  });

  it("reads the 90-day window, the child scope and exam-profile quiz answers", async () => {
    const { session, service } = makeClients(PARENT);
    expect((await GET(getRequest(CHILD))).status).toBe(200);
    expect(service.queriedTables()).toEqual([]);

    for (const table of [
      "prep_item_attempts",
      "reading_quiz_attempts",
      "prep_toefl_writing_submissions",
      "prep_toefl_speaking_submissions",
    ]) {
      const childFilters = session
        .filtersOf(table)
        .filter((f) => f.kind === "eq" && f.key === "child_id");
      expect(childFilters.length).toBeGreaterThan(0);
      expect(childFilters.every((f) => f.value === CHILD)).toBe(true);
      const windowFilters = session
        .filtersOf(table)
        .filter((f) => f.kind === "gte" && f.key === "created_at");
      expect(windowFilters.every((f) => f.value === "2026-09-06T00:00:00.000Z")).toBe(true);
    }

    const profileFilters = session
      .filtersOf("reading_quiz_attempts")
      .filter((f) => f.kind === "in" && f.key === "reading_articles.passage_profile");
    expect(profileFilters).toHaveLength(1);
    expect(profileFilters[0].value).toEqual(["ssat_passage", "toefl_passage"]);
  });

  it("a child with no stored data gets explicit insufficient sections, never a fabricated band", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: [],
        reading_quiz_attempts: [],
        prep_toefl_writing_submissions: [],
        prep_toefl_speaking_submissions: [],
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    for (const section of [
      body.ssat.sections.verbal,
      body.ssat.sections.quantitative,
      body.ssat.sections.reading,
      body.toefl.sections.reading,
      body.toefl.sections.listening,
    ]) {
      expect(section).toMatchObject({ status: "insufficient_data", sampleSize: 0 });
      expect(section).not.toHaveProperty("band");
    }
    expect(body.ssat.sections.verbal.reason).toBe("no_answers");
    expect(body.toefl.sections.writing).toEqual({
      status: "insufficient_data",
      sampleSize: 0,
      reason: "no_graded_rubric",
    });
    expect(body.toefl.sections.speaking.reason).toBe("no_graded_rubric");
    expect(body.ssat.total).toEqual({
      status: "insufficient_data",
      sampleSize: 0,
      reason: "no_section_data",
    });
    expect(body.toefl.total.reason).toBe("no_section_data");
  });

  it("surfaces a database read failure as an explicit 500", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: () => ({ error: { message: "rls no-op detector fired" } }),
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "rls no-op detector fired" });
  });
});
