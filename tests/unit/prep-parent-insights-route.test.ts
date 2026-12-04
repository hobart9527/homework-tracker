import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * SCEN-SESS-13/14: GET /api/prep/parent-insights authorization matrix and
 * metric derivation, with an RLS-aware Supabase mock. Every metric must come
 * from stored data; denied callers must get no child data.
 */

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

import { GET } from "@/app/api/prep/parent-insights/route";

// ---------------------------------------------------------------------------
// RLS-aware chainable Supabase mock
// ---------------------------------------------------------------------------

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
    if ("error" in produced) {
      return { data: [], error: produced.error };
    }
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
    if (resolved.range) {
      rows = rows.slice(resolved.range.from, resolved.range.to + 1);
    }
    return { data: rows, error: null };
  }
}

class SupabaseMock {
  queries: ResolvedQuery[] = [];

  constructor(
    private sessionUserId: string | null,
    public data: Record<string, TableData>,
    // The server-verified identity. Defaults to the session identity; a test
    // passes a different value to model a tampered or stale cookie.
    private verifiedUserId: string | null = sessionUserId
  ) {}

  auth = {
    getSession: async () => ({
      data: {
        session: this.sessionUserId ? { user: { id: this.sessionUserId } } : null,
      },
    }),
    getUser: async () => ({
      data: {
        user: this.verifiedUserId ? { id: this.verifiedUserId } : null,
      },
      error: this.verifiedUserId ? null : { message: "Auth session missing" },
    }),
  };

  from(table: string) {
    return new QueryMock(this, table);
  }

  /** Tables that were actually queried, in order. */
  queriedTables(): string[] {
    return this.queries.map((query) => query.table);
  }

  /** Every filter applied to queries of a table. */
  filtersOf(table: string): Array<{ kind: string; key: string; value: any }> {
    return this.queries
      .filter((query) => query.table === table)
      .flatMap((query) => query.filters);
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

const V = (n: number) => `55555555-5555-4555-8555-55555555000${n}`;
const QR = (n: number) => `66666666-6666-4666-8666-66666666000${n}`;

function attempt(
  partial: Partial<Row> & Pick<Row, "domain" | "item_ref_id" | "created_at">
): Row {
  return {
    id: partial.id ?? `attempt-${partial.domain}-${partial.item_ref_id}`,
    child_id: CHILD,
    is_correct: false,
    action_state: "answered",
    ...partial,
  };
}

const PREP_ATTEMPTS: Row[] = [
  // Synonyms: 3 correct, 1 incorrect, 1 skipped
  attempt({ domain: "verbal_synonym", item_ref_id: V(1), is_correct: true, created_at: "2026-12-01T10:00:00.000Z" }),
  attempt({ domain: "verbal_synonym", item_ref_id: V(2), is_correct: true, created_at: "2026-12-01T10:00:01.000Z" }),
  attempt({ domain: "verbal_synonym", item_ref_id: V(3), is_correct: false, created_at: "2026-12-01T10:00:02.000Z" }),
  attempt({ domain: "verbal_synonym", item_ref_id: V(4), is_correct: true, action_state: "flagged_guess", created_at: "2026-12-02T10:00:00.000Z" }),
  attempt({ domain: "verbal_synonym", item_ref_id: V(5), action_state: "skipped", created_at: "2026-12-02T10:00:01.000Z" }),
  // Analogies: 2 incorrect, one of them a flagged guess
  attempt({ domain: "verbal_analogy", item_ref_id: V(6), is_correct: false, created_at: "2026-12-02T10:00:02.000Z" }),
  attempt({ domain: "verbal_analogy", item_ref_id: V(7), is_correct: false, action_state: "flagged_guess", created_at: "2026-12-03T10:00:00.000Z" }),
  // Reading attempts from a Prep session
  attempt({ domain: "reading", item_ref_id: QR(1), is_correct: true, created_at: "2026-12-03T10:00:01.000Z" }),
  attempt({ domain: "reading", item_ref_id: QR(2), is_correct: false, created_at: "2026-12-03T10:00:02.000Z" }),
  // A reading attempt whose question no longer exists -> unclassified
  attempt({ domain: "reading", item_ref_id: QR(9), action_state: "skipped", created_at: "2026-12-03T10:00:03.000Z" }),
  // Outside the 90-day window -> excluded
  attempt({ domain: "verbal_synonym", item_ref_id: V(8), is_correct: true, created_at: "2026-08-01T00:00:00.000Z" }),
  // Another child's attempt -> excluded by the child filter
  attempt({ id: "attempt-foreign", child_id: FOREIGN_CHILD, domain: "verbal_synonym", item_ref_id: V(9), is_correct: true, created_at: "2026-12-03T10:00:04.000Z" }),
];

const READING_QUESTIONS: Row[] = [
  { id: QR(1), question_type: "detail" },
  { id: QR(2), question_type: "tone_attitude" },
  { id: QR(3), question_type: "inference" },
  { id: QR(4), question_type: "negative_factual" },
];

const QUIZ_ATTEMPTS: Row[] = [
  {
    id: "quiz-1",
    child_id: CHILD,
    article_id: "art-ssat",
    created_at: "2026-12-03T11:00:00.000Z",
    reading_articles: { passage_profile: "ssat_passage" },
    answers: [
      { question_id: QR(1), selected: "B", correct: false },
      { question_id: QR(3), selected: "A", correct: true },
      { question_id: QR(4), selected: "C", correct: true },
    ],
  },
  {
    id: "quiz-2",
    child_id: CHILD,
    article_id: "art-general",
    created_at: "2026-12-03T12:00:00.000Z",
    reading_articles: { passage_profile: "general_ib" },
    answers: [{ question_id: QR(1), selected: "A", correct: true }],
  },
  {
    id: "quiz-3",
    child_id: CHILD,
    article_id: "art-toefl",
    created_at: "2026-07-01T00:00:00.000Z",
    reading_articles: { passage_profile: "toefl_passage" },
    answers: [{ question_id: QR(3), selected: "A", correct: true }],
  },
];

function srs(intervalDays: number, lastReviewedAt: string | null): Row {
  return {
    schemaVersion: 1,
    revision: 6,
    intervalDays,
    ease: 2.5,
    reps: intervalDays > 0 ? 6 : 0,
    lapses: 0,
    dueAt: "2026-12-10T00:00:00.000Z",
    lastReviewedAt,
  };
}

const VOCAB_CARDS: Row[] = [
  // Mastered since 2026-12-02
  { id: "card-1", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-11-25T09:00:00.000Z", srs_state: srs(50, "2026-12-02T09:00:00.000Z") },
  // Learning (interval 8)
  { id: "card-2", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-11-28T09:00:00.000Z", srs_state: srs(8, "2026-12-03T09:00:00.000Z") },
  // New (never reviewed)
  { id: "card-3", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-12-03T09:00:00.000Z", srs_state: srs(0, null) },
  // Mastered, created and last reviewed before the window
  { id: "card-4", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-08-20T09:00:00.000Z", srs_state: srs(50, "2026-08-25T09:00:00.000Z") },
  // Lapsed and back to learning
  { id: "card-5", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-12-01T09:00:00.000Z", srs_state: { ...srs(0, "2026-12-03T10:00:00.000Z"), lapses: 1 } },
  // Not Tier-2 -> excluded
  { id: "card-6", child_id: CHILD, vocab_tier: "tier_3", created_at: "2026-11-01T00:00:00.000Z", srs_state: srs(50, "2026-12-01T09:00:00.000Z") },
  // Another child's Tier-2 card -> excluded
  { id: "card-7", child_id: FOREIGN_CHILD, vocab_tier: "tier_2", created_at: "2026-11-01T00:00:00.000Z", srs_state: srs(50, "2026-12-01T09:00:00.000Z") },
];

const ALL_CHILDREN: Row[] = [
  { id: CHILD, parent_id: PARENT, prep_enabled: true },
  { id: FOREIGN_CHILD, parent_id: OTHER_PARENT, prep_enabled: false },
];

const ALL_PARENTS: Row[] = [{ id: PARENT }, { id: OTHER_PARENT }];

/**
 * Builds the session and service clients. The session client only sees the
 * children rows the caller would see under RLS (own children for a parent,
 * self for a child); the service client sees everything and is only used for
 * the ghost-vs-foreign existence probe.
 */
function makeClients(
  sessionUserId: string | null,
  overrides: { data?: Record<string, TableData>; serviceData?: Record<string, TableData>; verifiedUserId?: string | null } = {}
) {
  const visibleChildren = ALL_CHILDREN.filter(
    (row) => row.parent_id === sessionUserId || row.id === sessionUserId
  );
  const verifiedUserId = overrides.verifiedUserId === undefined ? sessionUserId : overrides.verifiedUserId;
  const session = new SupabaseMock(sessionUserId, {
    children: visibleChildren,
    parents: ALL_PARENTS,
    prep_item_attempts: PREP_ATTEMPTS,
    reading_quiz_attempts: QUIZ_ATTEMPTS,
    reading_questions: READING_QUESTIONS,
    prep_vocab_cards: VOCAB_CARDS,
    prep_writing_submissions: [],
    ...overrides.data,
  }, verifiedUserId);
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
  return new Request(`http://localhost/api/prep/parent-insights${query}`);
}

/** Walks the JSON and returns every key and string value that looks like a score prediction. */
function findScoreLeak(value: unknown, path: string[] = []): string[] {
  const leaks: string[] = [];
  if (value == null) return leaks;
  if (typeof value === "string") {
    if (/\bpredicted\b|\bscaled\b|\bpercentile\b|score[_ -]?band/i.test(value)) {
      leaks.push([...path, value].join("."));
    }
    return leaks;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      leaks.push(...findScoreLeak(entry, [...path, String(index)]));
    });
    return leaks;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (/predict|scaled|percentile|scoreBand|estimatedScore/i.test(key)) {
        leaks.push([...path, key].join("."));
      }
      leaks.push(...findScoreLeak(entry, [...path, key]));
    }
  }
  return leaks;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
  // The ghost-vs-foreign existence probe needs a service key (the import
  // route tests do the same).
  process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-secret";
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// SCEN-SESS-14: authorization matrix
// ---------------------------------------------------------------------------

describe("GET /api/prep/parent-insights — authorization (SCEN-SESS-14)", () => {
  it("401 when there is no session", async () => {
    makeClients(null);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  it("401 when the cookie identity is stale and getUser verifies nobody, before any data or probe query", async () => {
    // The cookie claims the owning parent, but the server verifies no user.
    const { session, service } = makeClients(PARENT, { verifiedUserId: null });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not a uuid", "child-1"],
    ["a uuid with an injected tail", `${CHILD}' OR '1'='1`],
  ])("400 for a malformed childId (%s) without touching the database", async (_label, childId) => {
    const { session, service } = makeClients(PARENT);
    const response = await GET(getRequest(childId));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("childId");
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 when the child requests their own insights, before any data query", async () => {
    const { session, service } = makeClients(CHILD);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(403);
    expect(session.queriedTables()).toEqual([]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 when a caller who is not a parent requests another household's child", async () => {
    const { session, service } = makeClients("some-non-parent-user");
    const response = await GET(getRequest(FOREIGN_CHILD));
    expect(response.status).toBe(403);
    // No existence probe for non-parent callers, and no data table queries.
    expect(session.queriedTables().sort()).toEqual(["children", "parents"]);
    expect(service.queriedTables()).toEqual([]);
  });

  it("403 for an unrelated parent with no child data anywhere", async () => {
    const { session, service } = makeClients(OTHER_PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(Object.keys(body)).toEqual(["error"]);

    // No prep or reading table was read, on either client.
    const dataTables = [
      "prep_item_attempts",
      "reading_quiz_attempts",
      "reading_questions",
      "prep_vocab_cards",
    ];
    expect(session.queriedTables().filter((t) => dataTables.includes(t))).toEqual([]);
    expect(service.queriedTables().filter((t) => dataTables.includes(t))).toEqual([]);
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
// SCEN-SESS-13: the owning parent gets all four metric groups
// ---------------------------------------------------------------------------

describe("GET /api/prep/parent-insights — metric groups (SCEN-SESS-13)", () => {
  it("returns question-type accuracy, vocabulary mastery, WPM, and Skip/Guess metrics", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.childId).toBe(CHILD);
    expect(body.prepEnabled).toBe(true);
    expect(body.windowDays).toBe(90);
    expect(body.windowStart).toBe("2026-09-06");
    expect(body.generatedAt).toBe(NOW);
    expect(body.truncated).toBe(false);

    // --- Question-type accuracy matrix (reading = exam passages only) ---
    expect(body.questionTypes.readingScope).toBe("exam_passages");
    expect(body.questionTypes.unclassified).toBe(1);
    expect(body.questionTypes.rows).toEqual([
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 3,
        incorrect: 1,
        skipped: 1,
        accuracy: 0.75,
      },
      {
        key: "verbal_analogy:analogy",
        domain: "verbal_analogy",
        questionType: "analogy",
        correct: 0,
        incorrect: 2,
        skipped: 0,
        accuracy: 0,
      },
      // Prep session QR(1) correct + quiz QR(1) incorrect
      {
        key: "reading:detail",
        domain: "reading",
        questionType: "detail",
        correct: 1,
        incorrect: 1,
        skipped: 0,
        accuracy: 0.5,
      },
      {
        key: "reading:inference",
        domain: "reading",
        questionType: "inference",
        correct: 1,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
      {
        key: "reading:negative_factual",
        domain: "reading",
        questionType: "negative_factual",
        correct: 1,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
      {
        key: "reading:tone_attitude",
        domain: "reading",
        questionType: "tone_attitude",
        correct: 0,
        incorrect: 1,
        skipped: 0,
        accuracy: 0,
      },
    ]);

    // --- Tier-2 vocabulary mastery over time ---
    expect(body.vocabulary.tier).toBe("tier_2");
    expect(body.vocabulary.masteredIntervalDays).toBe(21);
    expect(body.vocabulary).toMatchObject({
      total: 5,
      mastered: 2,
      learning: 2,
      new: 1,
      masteryRate: 0.4,
      method: "current_srs_state_replay",
    });
    expect(body.vocabulary.series).toHaveLength(90);
    const seriesByDate = new Map(
      body.vocabulary.series.map((point: any) => [point.date, point])
    );
    // Window start: only the pre-window mastered card exists.
    expect(seriesByDate.get("2026-09-06")).toEqual({
      date: "2026-09-06",
      total: 1,
      mastered: 1,
      masteryRate: 1,
    });
    // card-1 joins the collection on 2026-11-25.
    expect(seriesByDate.get("2026-11-25")).toEqual({
      date: "2026-11-25",
      total: 2,
      mastered: 1,
      masteryRate: 0.5,
    });
    // card-1 reaches mastery on 2026-12-02.
    expect(seriesByDate.get("2026-12-02")).toEqual({
      date: "2026-12-02",
      total: 4,
      mastered: 2,
      masteryRate: 0.5,
    });
    // Today.
    expect(seriesByDate.get("2026-12-04")).toEqual({
      date: "2026-12-04",
      total: 5,
      mastered: 2,
      masteryRate: 0.4,
    });

    // --- WPM trend: no stored reading duration, so nothing is fabricated ---
    expect(body.wpm).toEqual({
      series: [],
      status: "unavailable",
      reason: "reading_duration_not_recorded",
    });

    // --- Skip vs Guess net-score impact ---
    expect(body.skipGuess).toEqual({
      attempts: 10,
      skipped: 2,
      flaggedGuesses: 2,
      flaggedCorrect: 1,
      flaggedIncorrect: 1,
      skipNetPoints: 0,
      guessNetPoints: 0.75,
      guessMinusSkip: 0.75,
      guessAccuracy: 0.5,
      answeredAccuracy: 0.5,
    });

    // The payload carries no predicted or scaled score, in any key or value.
    expect(findScoreLeak(body)).toEqual([]);
  });

  it("queries are scoped to the child and the window, and never use the service role", async () => {
    const { session, service } = makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);

    expect(service.queriedTables()).toEqual([]);

    for (const table of ["prep_item_attempts", "reading_quiz_attempts", "prep_vocab_cards"]) {
      const childFilters = session
        .filtersOf(table)
        .filter((f) => f.kind === "eq" && f.key === "child_id");
      expect(childFilters.every((f) => f.value === CHILD)).toBe(true);
      expect(childFilters.length).toBeGreaterThan(0);
    }
    const windowFilters = session
      .filtersOf("prep_item_attempts")
      .filter((f) => f.kind === "gte" && f.key === "created_at");
    expect(windowFilters.every((f) => f.value === "2026-09-06T00:00:00.000Z")).toBe(true);

    // Reading quiz attempts are restricted to exam passage profiles.
    const profileFilters = session
      .filtersOf("reading_quiz_attempts")
      .filter((f) => f.kind === "in" && f.key === "reading_articles.passage_profile");
    expect(profileFilters).toHaveLength(1);
    expect(profileFilters[0].value).toEqual(["ssat_passage", "toefl_passage"]);
  });

  it("a child with no stored data gets empty series, not fabricated values", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: [],
        reading_quiz_attempts: [],
        reading_questions: [],
        prep_vocab_cards: [],
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.questionTypes.rows).toEqual([]);
    expect(body.questionTypes.unclassified).toBe(0);
    expect(body.vocabulary).toMatchObject({
      total: 0,
      mastered: 0,
      learning: 0,
      new: 0,
      masteryRate: null,
      series: [],
    });
    expect(body.wpm.series).toEqual([]);
    expect(body.skipGuess).toMatchObject({
      attempts: 0,
      skipped: 0,
      flaggedGuesses: 0,
      skipNetPoints: 0,
      guessNetPoints: 0,
      guessMinusSkip: 0,
      guessAccuracy: null,
      answeredAccuracy: null,
    });
    expect(findScoreLeak(body)).toEqual([]);
  });

  it("pages past the 1000-row cap instead of silently truncating", async () => {
    const many = Array.from({ length: 1005 }, (_, index) =>
      attempt({
        id: `attempt-${index}`,
        domain: "verbal_synonym",
        item_ref_id: V(1),
        is_correct: true,
        created_at: "2026-12-01T10:00:00.000Z",
      })
    );
    const { session } = makeClients(PARENT, {
      data: { prep_item_attempts: many, reading_quiz_attempts: [], prep_vocab_cards: [] },
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.questionTypes.rows).toEqual([
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 1005,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
    ]);
    expect(body.truncated).toBe(false);

    const ranges = session.queries
      .filter((query) => query.table === "prep_item_attempts")
      .map((query) => query.range);
    expect(ranges).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ]);
  });

  it("reports truncation when a source exceeds the page cap instead of understating", async () => {
    const many = Array.from({ length: 20 * 1000 + 1 }, (_, index) =>
      attempt({
        id: `attempt-${index}`,
        domain: "verbal_synonym",
        item_ref_id: V(1),
        is_correct: true,
        created_at: "2026-12-01T10:00:00.000Z",
      })
    );
    makeClients(PARENT, {
      data: { prep_item_attempts: many, reading_quiz_attempts: [], prep_vocab_cards: [] },
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.truncated).toBe(true);
    expect(body.questionTypes.rows[0].correct).toBe(20 * 1000);
  });

  it("a database read failure surfaces as an explicit 500, not a partial 200", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: () => ({ error: { message: "rls no-op detector fired" } }),
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toBe("rls no-op detector fired");
  });

  it("keeps unknown question types instead of relabeling them", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: [
          attempt({ domain: "reading", item_ref_id: QR(1), is_correct: true, created_at: "2026-12-03T10:00:01.000Z" }),
        ],
        reading_questions: [{ id: QR(1), question_type: "Timetravel Essay" }],
        reading_quiz_attempts: [],
        prep_vocab_cards: [],
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.questionTypes.rows).toEqual([
      {
        key: "reading:timetravel_essay",
        domain: "reading",
        questionType: "timetravel_essay",
        correct: 1,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
    ]);
  });

  it("malformed stored rows degrade to no evidence instead of fabricated mastery", async () => {
    makeClients(PARENT, {
      data: {
        prep_item_attempts: [],
        reading_quiz_attempts: [
          {
            id: "quiz-broken",
            child_id: CHILD,
            article_id: "art-ssat",
            created_at: "2026-12-03T11:00:00.000Z",
            reading_articles: { passage_profile: "ssat_passage" },
            answers: "not-an-array",
          },
        ],
        reading_questions: [],
        prep_vocab_cards: [
          { id: "card-broken", child_id: CHILD, vocab_tier: "tier_2", created_at: "2026-11-25T09:00:00.000Z", srs_state: "corrupt" },
        ],
      },
    });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.questionTypes.rows).toEqual([]);
    expect(body.vocabulary).toMatchObject({ total: 1, mastered: 0, learning: 0, new: 1 });
  });
});

// ---------------------------------------------------------------------------
// Quantitative accuracy (SCEN-QS-20, SCEN-QS-21)
// ---------------------------------------------------------------------------

const QI = (n: number) => `77777777-7777-4777-8777-77777777000${n}`;

const QUANTITATIVE_ITEMS: Row[] = [
  { id: QI(1), domain: "arithmetic", difficulty: "ssat_middle", status: "published" },
  { id: QI(2), domain: "arithmetic", difficulty: "ssat_middle", status: "published" },
  { id: QI(3), domain: "geometry", difficulty: "ssat_upper", status: "published" },
  { id: QI(4), domain: "algebra", difficulty: "ssat_middle", status: "published" },
  { id: QI(5), domain: "word_problem", difficulty: "ssat_middle", status: "published" },
];

const QUANTITATIVE_ATTEMPTS: Row[] = [
  attempt({ domain: "quantitative", item_ref_id: QI(1), is_correct: true, created_at: "2026-12-01T09:00:00.000Z" }),
  attempt({ domain: "quantitative", item_ref_id: QI(2), is_correct: false, created_at: "2026-12-01T09:00:01.000Z" }),
  attempt({ domain: "quantitative", item_ref_id: QI(3), is_correct: true, created_at: "2026-12-02T09:00:00.000Z" }),
  attempt({ domain: "quantitative", item_ref_id: QI(4), action_state: "skipped", created_at: "2026-12-02T09:00:01.000Z" }),
  // The item row is gone: counted as unclassified, never guessed at.
  attempt({ domain: "quantitative", item_ref_id: QI(9), is_correct: true, created_at: "2026-12-03T09:00:00.000Z" }),
  // A non-quantitative attempt must not enter the quantitative group.
  attempt({ domain: "verbal_synonym", item_ref_id: V(1), is_correct: true, created_at: "2026-12-03T09:00:01.000Z" }),
];

function makeQuantitativeClients() {
  return makeClients(PARENT, {
    data: {
      prep_item_attempts: QUANTITATIVE_ATTEMPTS,
      prep_quantitative_items: QUANTITATIVE_ITEMS,
      reading_quiz_attempts: [],
      prep_vocab_cards: [],
    },
  });
}

describe("GET /api/prep/parent-insights — quantitative accuracy", () => {
  it("SCEN-QS-20: reports per-domain accuracy and leaves the existing groups intact", async () => {
    const { session } = makeQuantitativeClients();
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.quantitative).toEqual({
      rows: [
        { key: "quantitative:arithmetic", domain: "arithmetic", correct: 1, incorrect: 1, skipped: 0, accuracy: 0.5 },
        { key: "quantitative:algebra", domain: "algebra", correct: 0, incorrect: 0, skipped: 1, accuracy: null },
        { key: "quantitative:geometry", domain: "geometry", correct: 1, incorrect: 0, skipped: 0, accuracy: 1 },
      ],
      unclassified: 1,
    });

    // Existing groups keep their shape and scope; quantitative attempts are
    // not folded into the verbal/reading accuracy matrix.
    expect(body.questionTypes.readingScope).toBe("exam_passages");
    expect(body.questionTypes.unclassified).toBe(0);
    expect(body.questionTypes.rows).toEqual([
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 1,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
    ]);
    expect(body.vocabulary).toMatchObject({ tier: "tier_2", total: 0, mastered: 0 });
    expect(body.wpm.status).toBe("unavailable");
    expect(body.skipGuess).toMatchObject({
      attempts: 6,
      skipped: 1,
      flaggedGuesses: 0,
    });
    // No answer key or explanation is ever selected from the item table.
    const quantQueries = session.queries.filter(
      (query: ResolvedQuery) => query.table === "prep_quantitative_items"
    );
    for (const query of quantQueries) {
      expect(query.columns).not.toContain("correct_answer");
      expect(query.columns).not.toContain("explanation");
      expect(query.columns.trim()).toBe("id, domain");
    }
  });

  it("SCEN-QS-21: a child with no quantitative attempts gets an empty group, not an error", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.quantitative).toEqual({ rows: [], unclassified: 0 });
  });
});

// ---------------------------------------------------------------------------
// Listening accuracy (SCEN-LIST-20)
// ---------------------------------------------------------------------------

const QL = (n: number) => `88888888-8888-4888-8888-88888888000${n}`;

const LISTENING_QUESTIONS: Row[] = [
  { id: QL(1), lecture_id: "lecture-1", sequence: 1, question_type: "main_idea" },
  { id: QL(2), lecture_id: "lecture-1", sequence: 2, question_type: "detail" },
  { id: QL(3), lecture_id: "lecture-1", sequence: 3, question_type: "detail" },
];

const LISTENING_ATTEMPTS: Row[] = [
  attempt({ domain: "listening", item_ref_id: QL(1), is_correct: true, created_at: "2026-12-01T08:00:00.000Z" }),
  attempt({ domain: "listening", item_ref_id: QL(2), is_correct: false, created_at: "2026-12-01T08:00:01.000Z" }),
  attempt({ domain: "listening", item_ref_id: QL(3), action_state: "skipped", created_at: "2026-12-01T08:00:02.000Z" }),
  // The question row is gone: counted as unclassified, never guessed at.
  attempt({ domain: "listening", item_ref_id: QL(9), is_correct: true, created_at: "2026-12-02T08:00:00.000Z" }),
  // A non-listening attempt must not enter the listening group.
  attempt({ domain: "verbal_synonym", item_ref_id: V(1), is_correct: true, created_at: "2026-12-02T08:00:01.000Z" }),
];

describe("GET /api/prep/parent-insights — listening accuracy", () => {
  it("SCEN-LIST-20: reports listening accuracy and leaves the existing groups intact", async () => {
    const { session } = makeClients(PARENT, {
      data: {
        prep_item_attempts: LISTENING_ATTEMPTS,
        prep_listening_questions: LISTENING_QUESTIONS,
        reading_quiz_attempts: [],
        prep_vocab_cards: [],
      },
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.listening).toEqual({
      correct: 2,
      incorrect: 1,
      skipped: 1,
      accuracy: 0.6667,
      rows: [
        {
          key: "listening:detail",
          questionType: "detail",
          correct: 0,
          incorrect: 1,
          skipped: 1,
          accuracy: 0,
        },
        {
          key: "listening:main_idea",
          questionType: "main_idea",
          correct: 1,
          incorrect: 0,
          skipped: 0,
          accuracy: 1,
        },
      ],
      unclassified: 1,
    });

    // Existing groups keep their shape; listening attempts are not folded in.
    expect(body.questionTypes.rows).toEqual([
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 1,
        incorrect: 0,
        skipped: 0,
        accuracy: 1,
      },
    ]);
    expect(body.quantitative).toEqual({ rows: [], unclassified: 0 });
    expect(body.vocabulary).toMatchObject({ tier: "tier_2", total: 0, mastered: 0 });
    expect(body.wpm.status).toBe("unavailable");

    // The question lookup never selects keys, explanations or the transcript.
    const questionQueries = session.queries.filter(
      (query: ResolvedQuery) => query.table === "prep_listening_questions"
    );
    expect(questionQueries.length).toBeGreaterThan(0);
    for (const query of questionQueries) {
      expect(query.columns).not.toContain("correct_answer");
      expect(query.columns).not.toContain("explanation");
      expect(query.columns).not.toContain("script");
      expect(query.columns.trim()).toBe("id, question_type");
    }
  });

  it("SCEN-LIST-20: a child with no listening attempts gets an empty group, not an error", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.listening).toEqual({
      correct: 0,
      incorrect: 0,
      skipped: 0,
      accuracy: null,
      rows: [],
      unclassified: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// SSAT writing group (SCEN-WRITE-20)
// ---------------------------------------------------------------------------

const WRITING_RUBRIC = {
  ideas: 3,
  organization: 2,
  language: 4,
  conventions: 3,
  overall: 3,
};

function writingSubmission(partial: Row): Row {
  return {
    id: "writing-1",
    child_id: CHILD,
    prompt_id: "0e000000-0000-4000-8000-000000000001",
    essay: "PRIVATE ESSAY TEXT",
    word_count: 120,
    duration_seconds: 1400,
    status: "graded",
    rubric: null,
    feedback: null,
    graded_at: null,
    created_at: "2026-12-03T09:00:00.000Z",
    ...partial,
  };
}

describe("GET /api/prep/parent-insights — SSAT writing group", () => {
  it("SCEN-WRITE-20: reports the submission count and latest stored rubric", async () => {
    const { session } = makeClients(PARENT, {
      data: {
        prep_writing_submissions: [
          writingSubmission({
            id: "writing-old",
            status: "graded",
            rubric: { ...WRITING_RUBRIC, ideas: 1 },
            graded_at: "2026-12-03T10:00:00.000Z",
          }),
          writingSubmission({
            id: "writing-new",
            status: "graded",
            rubric: WRITING_RUBRIC,
            graded_at: "2026-12-04T10:00:00.000Z",
          }),
          writingSubmission({
            id: "writing-failed",
            status: "grading_failed",
            created_at: "2026-12-04T11:00:00.000Z",
          }),
          writingSubmission({
            id: "foreign-writing",
            child_id: FOREIGN_CHILD,
            status: "graded",
            rubric: WRITING_RUBRIC,
            graded_at: "2026-12-04T12:00:00.000Z",
          }),
        ],
      },
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.writing).toEqual({
      submissions: 3,
      graded: 2,
      latestRubric: WRITING_RUBRIC,
      latestSubmissionId: "writing-new",
      latestGradedAt: "2026-12-04T10:00:00.000Z",
    });

    // A malformed rubric is not guessed at, and the essay never leaves the DB.
    const writingQueries = session.queries.filter(
      (query: ResolvedQuery) => query.table === "prep_writing_submissions"
    );
    expect(writingQueries.length).toBeGreaterThan(0);
    for (const query of writingQueries) {
      expect(query.columns).not.toContain("essay");
      expect(query.columns.trim()).toBe("id, status, rubric, graded_at, created_at");
    }
  });

  it("SCEN-WRITE-20: a child with no writing submissions gets an empty group", async () => {
    makeClients(PARENT);
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.writing).toEqual({
      submissions: 0,
      graded: 0,
      latestRubric: null,
      latestSubmissionId: null,
      latestGradedAt: null,
    });
  });

  it("SCEN-WRITE-20: a graded row with a malformed rubric reports no latest rubric", async () => {
    makeClients(PARENT, {
      data: {
        prep_writing_submissions: [
          writingSubmission({
            status: "graded",
            rubric: { ...WRITING_RUBRIC, overall: 9 },
            graded_at: "2026-12-04T10:00:00.000Z",
          }),
        ],
      },
    });
    const response = await GET(getRequest(CHILD));
    const body = await response.json();
    expect(body.writing).toMatchObject({
      submissions: 1,
      graded: 1,
      latestRubric: null,
      latestSubmissionId: null,
      latestGradedAt: null,
    });
  });
});
