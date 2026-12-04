/**
 * GET /api/prep/toefl-writing and POST /api/prep/toefl-writing/submit
 * (SCEN-PTW-07, 08, 09, 10, 12, 13, 14, 15, 16, 17, 18, 19).
 *
 * The LLM provider is faked with `globalThis.fetch`; no test opens a socket.
 * The Supabase clients are faked at the PostgREST boundary so the routes'
 * identity gate, server-owned counting, grading lifecycle and retry guards are
 * exercised end to end through the real TOEFL grader parser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

import { GET } from "@/app/api/prep/toefl-writing/route";
import { POST } from "@/app/api/prep/toefl-writing/submit/route";

type Row = Record<string, any>;

const CHILD = "11111111-1111-4111-8111-111111111111";
const OTHER_CHILD = "22222222-2222-4222-8222-222222222222";
const PARENT = "parent-1";
const OTHER_PARENT = "parent-2";

const PROMPT_INTEGRATED = "0d000000-0000-4000-8000-000000000001";
const PROMPT_DISCUSSION = "0d000000-0000-4000-8000-000000000003";
const PROMPT_DRAFT = "0d000000-0000-4000-8000-0000000000ff";

const EXISTING_SUBMISSION = "33333333-3333-4333-8333-333333333333";

const VALID_GRADE = {
  task_fulfillment: 4,
  organization: 3,
  language_use: 5,
  development_and_accuracy: 2,
  overall: 4,
  strengths: ["Clear summary"],
  improvements: ["Add a detail"],
};

function providerResponse(payload: unknown, status = 200) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }],
    }),
    { status, headers: { "content-type": "application/json" } }
  );
}

function request(body: unknown): Request {
  return new Request("http://localhost/api/prep/toefl-writing/submit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function getRequest(childId: string): Request {
  return new Request(
    `http://localhost/api/prep/toefl-writing?childId=${encodeURIComponent(childId)}`
  );
}

type Query = {
  table: string;
  mode: "select" | "insert" | "update";
  columns: string;
  filters: Array<{ op: "eq" | "neq" | "in"; key: string; value: unknown }>;
  orders: Array<{ key: string; ascending: boolean }>;
  patch: Row | null;
  inserted: Row | null;
};

function project(row: Row, columns: string): Row {
  if (columns === "*") return { ...row };
  const result: Row = {};
  for (const column of columns.split(",").map((part) => part.trim())) {
    result[column] = row[column];
  }
  return result;
}

class QueryMock {
  private filters: Query["filters"] = [];
  private orders: Query["orders"] = [];
  private columns = "*";
  private mode: Query["mode"] = "select";
  private patch: Row | null = null;
  private inserted: Row | null = null;

  constructor(
    private client: SupabaseMock,
    private table: string,
    private scope: "session" | "service"
  ) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  insert(values: Row) {
    this.mode = "insert";
    this.inserted = values;
    return this;
  }
  update(values: Row) {
    this.mode = "update";
    this.patch = values;
    return this;
  }
  eq(key: string, value: unknown) {
    this.filters.push({ op: "eq", key, value });
    return this;
  }
  neq(key: string, value: unknown) {
    this.filters.push({ op: "neq", key, value });
    return this;
  }
  in(key: string, value: unknown[]) {
    this.filters.push({ op: "in", key, value });
    return this;
  }
  order(key: string, options: { ascending?: boolean } = {}) {
    this.orders.push({ key, ascending: options.ascending ?? true });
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

  private rowsForScope(): Row[] {
    const rows = this.client.tables[this.table] ?? [];
    if (this.scope === "service") return rows;
    if (this.table === "children") {
      const userId = this.client.verifiedUserId;
      return rows.filter((row) => row.id === userId || row.parent_id === userId);
    }
    return rows;
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (filter.op === "eq") return row[filter.key] === filter.value;
      if (filter.op === "neq") return row[filter.key] !== filter.value;
      return (filter.value as unknown[]).includes(row[filter.key]);
    });
  }

  private async resolve(): Promise<{ data: Row[] | null; error: null }> {
    this.client.queries.push({
      table: this.table,
      mode: this.mode,
      columns: this.columns,
      filters: [...this.filters],
      orders: [...this.orders],
      patch: this.patch,
      inserted: this.inserted,
    });

    if (this.mode === "insert") {
      const row: Row = {
        id: this.inserted?.id ?? `submission-${++this.client.sequence}`,
        created_at: "2026-12-05T10:00:00.000Z",
        updated_at: "2026-12-05T10:00:00.000Z",
        rubric: null,
        feedback: null,
        graded_at: null,
        ...this.inserted,
      };
      this.client.tables[this.table] = [...(this.client.tables[this.table] ?? []), row];
      return { data: [project(row, this.columns)], error: null };
    }

    if (this.mode === "update") {
      const matched = this.rowsForScope().filter((row) => this.matches(row));
      for (const row of matched) Object.assign(row, this.patch);
      if (matched.length > 0) this.client.writes += 1;
      return { data: matched.map((row) => project(row, this.columns)), error: null };
    }

    let rows = this.rowsForScope().filter((row) => this.matches(row));
    for (const order of [...this.orders].reverse()) {
      rows = [...rows].sort((a, b) => {
        const left = a[order.key];
        const right = b[order.key];
        if (left === right) return 0;
        return (left < right ? -1 : 1) * (order.ascending ? 1 : -1);
      });
    }
    return { data: rows.map((row) => project(row, this.columns)), error: null };
  }
}

class SupabaseMock {
  queries: Query[] = [];
  writes = 0;
  sequence = 0;

  constructor(
    public tables: Record<string, Row[]>,
    public verifiedUserId: string | null = null
  ) {}

  auth = {
    getUser: async () => ({
      data: { user: this.verifiedUserId ? { id: this.verifiedUserId } : null },
      error: this.verifiedUserId ? null : { message: "Auth session missing" },
    }),
  };

  from(table: string) {
    return new QueryMock(this, table, "session");
  }
}

class ServiceMock {
  constructor(public tables: Record<string, Row[]>, public state: SupabaseMock) {}

  from(table: string) {
    return new QueryMock(this.state, table, "service");
  }
}

function prompt(overrides: Row = {}): Row {
  return {
    id: PROMPT_INTEGRATED,
    slug: "integrated-bees-navigation",
    task_type: "integrated",
    title: "How Bees Find Their Way",
    prompt: "Summarize the lecture and explain how it responds to the reading.",
    reading_passage: "Bees follow scent trails alone.",
    lecture_script: "The SECRET lecture script.",
    discussion_posts: null,
    word_min: 150,
    word_max: 225,
    time_limit_seconds: 1200,
    status: "published",
    audio_status: "draft",
    audio_url: null,
    audio_path: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function seed(overrides: {
  child?: Row;
  prompts?: Row[];
  submissions?: Row[];
} = {}) {
  return {
    children: [
      overrides.child ?? {
        id: CHILD,
        parent_id: PARENT,
        prep_enabled: true,
        prep_tracks: ["toefl"],
      },
      {
        id: OTHER_CHILD,
        parent_id: OTHER_PARENT,
        prep_enabled: true,
        prep_tracks: ["toefl"],
      },
    ],
    parents: [{ id: PARENT }, { id: OTHER_PARENT }],
    prep_toefl_writing_prompts: overrides.prompts ?? [
      prompt(),
      prompt({
        id: PROMPT_DISCUSSION,
        slug: "discussion-library-hours",
        task_type: "academic_discussion",
        title: "Extending Library Hours",
        prompt: "Write a post responding to the professor.",
        reading_passage: null,
        lecture_script: null,
        discussion_posts: [{ author: "Professor Lin", role: "professor", text: "Should it?" }],
        word_min: 100,
        word_max: 150,
        time_limit_seconds: 600,
        audio_status: "not_required",
      }),
      prompt({
        id: PROMPT_DRAFT,
        slug: "draft-prompt",
        title: "Draft Prompt",
        status: "draft",
      }),
    ],
    prep_toefl_writing_submissions: overrides.submissions ?? [],
  };
}

function wire(options: { userId?: string | null; data?: ReturnType<typeof seed> } = {}) {
  const userId = options.userId === undefined ? CHILD : options.userId;
  const session = new SupabaseMock(options.data ?? seed(), userId);
  const service = new ServiceMock(session.tables, session);
  createClientMock.mockResolvedValue(session);
  createServiceRoleClientMock.mockResolvedValue(service);
  return { session, service };
}

function submission(overrides: Row = {}): Row {
  return {
    id: EXISTING_SUBMISSION,
    child_id: CHILD,
    prompt_id: PROMPT_INTEGRATED,
    task_type: "integrated",
    essay: "One two three four five.",
    word_count: 5,
    duration_seconds: 1200,
    status: "grading_unavailable",
    rubric: null,
    feedback: null,
    graded_at: null,
    created_at: "2026-12-05T09:00:00.000Z",
    updated_at: "2026-12-05T09:00:00.000Z",
    ...overrides,
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(providerResponse(VALID_GRADE)));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_BASE_URL", "https://llm.test/v1");
  vi.stubEnv("MINIMAX_API_KEY", "");
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function insertCalls(session: SupabaseMock) {
  return session.queries.filter(
    (query) => query.table === "prep_toefl_writing_submissions" && query.mode === "insert"
  );
}

function gradedWrites(session: SupabaseMock) {
  return session.queries.filter(
    (query) =>
      query.table === "prep_toefl_writing_submissions" &&
      query.mode === "update" &&
      query.patch?.status === "graded"
  );
}

describe("GET /api/prep/toefl-writing", () => {
  it("SCEN-PTW-16: an eligible child reads published prompts and only their summaries", async () => {
    wire({
      data: seed({
        submissions: [
          submission({
            id: "own",
            child_id: CHILD,
            status: "graded",
            rubric: VALID_GRADE,
            graded_at: "2026-12-05T10:00:00.000Z",
          }),
          submission({ id: "foreign", child_id: OTHER_CHILD }),
        ],
      }),
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.prompts.map((row: Row) => row.id)).toEqual([
      PROMPT_INTEGRATED,
      PROMPT_DISCUSSION,
    ]);
    expect(body.prompts[0]).not.toHaveProperty("lecture_script");
    expect(body.prompts[0]).not.toHaveProperty("audio_path");
    expect(body.prompts[1].task_type).toBe("academic_discussion");
    expect(body.prompts[1].audio_status).toBe("not_required");
    expect(body.submissions.map((row: Row) => row.id)).toEqual(["own"]);
    expect(body.submissions[0]).not.toHaveProperty("essay");
  });

  it("SCEN-PTW-18: an owning parent may read the child's summaries", async () => {
    wire({ userId: PARENT, data: seed({ submissions: [submission()] }) });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submissions).toHaveLength(1);
  });

  it("SCEN-PTW-17: a foreign parent and a child without the toefl track are denied", async () => {
    wire({ userId: OTHER_PARENT });
    expect((await GET(getRequest(CHILD))).status).toBe(403);

    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: true, prep_tracks: ["ssat"] },
      }),
    });
    expect((await GET(getRequest(CHILD))).status).toBe(403);

    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: false, prep_tracks: ["toefl"] },
      }),
    });
    expect((await GET(getRequest(CHILD))).status).toBe(403);
  });

  it("SCEN-PTW-19: a tampered session returns 401 before any child read", async () => {
    wire({ userId: null });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(401);
    const current = (await createClientMock.mock.results.at(-1)!.value) as SupabaseMock;
    expect(current.queries).toEqual([]);
  });

  it("rejects a malformed child id", async () => {
    wire();
    expect((await GET(getRequest("not-a-uuid"))).status).toBe(400);
  });
});

describe("POST /api/prep/toefl-writing/submit — new submissions", () => {
  it("SCEN-PTW-07/09: computes the word count, caps duration and stores the rubric", async () => {
    const { session } = wire();
    const response = await POST(
      request({
        childId: CHILD,
        promptId: PROMPT_INTEGRATED,
        essay: "  One two   three four five.  ",
        durationSeconds: 99_999,
        // Client-claimed grading fields are ignored.
        wordCount: 999,
        taskType: "academic_discussion",
        rubric: { task_fulfillment: 5 },
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      status: "graded",
      task_type: "integrated",
      word_count: 5,
      duration_seconds: 1260,
      rubric: {
        task_fulfillment: 4,
        organization: 3,
        language_use: 5,
        development_and_accuracy: 2,
        overall: 4,
      },
      feedback: {
        strengths: ["Clear summary"],
        improvements: ["Add a detail"],
      },
    });

    const inserts = insertCalls(session);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].inserted).toMatchObject({
      child_id: CHILD,
      prompt_id: PROMPT_INTEGRATED,
      task_type: "integrated",
      essay: "One two   three four five.",
      word_count: 5,
      duration_seconds: 1260,
      status: "grading",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("SCEN-PTW-07/09: an academic-discussion submission uses its own prompt limit", async () => {
    const { session } = wire();
    const response = await POST(
      request({
        childId: CHILD,
        promptId: PROMPT_DISCUSSION,
        essay: "One two three.",
        durationSeconds: 5000,
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      task_type: "academic_discussion",
      duration_seconds: 660,
      status: "graded",
    });
    expect(insertCalls(session)[0].inserted).toMatchObject({
      task_type: "academic_discussion",
      duration_seconds: 660,
    });
  });

  it("SCEN-PTW-08: empty, whitespace-only and oversized essays store nothing", async () => {
    for (const essay of ["", "   \n\t ", "x".repeat(12_001)]) {
      const { session } = wire();
      const response = await POST(
        request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay })
      );
      expect(response.status).toBe(400);
      expect(insertCalls(session)).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("SCEN-PTW-07: a missing or unpublished prompt is rejected", async () => {
    const { session } = wire();
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_DRAFT, essay: "One two three." })
    );
    expect(response.status).toBe(404);
    expect(insertCalls(session)).toHaveLength(0);
  });

  it("SCEN-PTW-12: no provider key stores grading_unavailable and never calls fetch", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("MINIMAX_API_KEY", "");
    const { session } = wire();
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two three." })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      status: "grading_unavailable",
      rubric: null,
      feedback: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(gradedWrites(session)).toHaveLength(0);
  });

  it("SCEN-PTW-11: malformed provider output stores grading_failed", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(providerResponse({ ...VALID_GRADE, overall: 9 }))
    );
    const { session } = wire();
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two three." })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({ status: "grading_failed", rubric: null });
    expect(gradedWrites(session)).toHaveLength(0);
  });
});

describe("POST /api/prep/toefl-writing/submit — retry lifecycle", () => {
  it("SCEN-PTW-13: an unavailable submission grades on retry", async () => {
    const { session } = wire({ data: seed({ submissions: [submission()] }) });
    const response = await POST(
      request({ childId: CHILD, submissionId: EXISTING_SUBMISSION })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      id: EXISTING_SUBMISSION,
      status: "graded",
      task_type: "integrated",
    });
    expect(gradedWrites(session)).toHaveLength(1);
  });

  it("SCEN-PTW-14: a graded submission is immutable and makes no provider call", async () => {
    const existing = submission({
      status: "graded",
      rubric: VALID_GRADE,
      feedback: { strengths: ["Stored"], improvements: ["Stored"] },
      graded_at: "2026-12-05T09:30:00.000Z",
    });
    const { session } = wire({ data: seed({ submissions: [existing] }) });
    const response = await POST(
      request({ childId: CHILD, submissionId: EXISTING_SUBMISSION })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission.rubric).toEqual(VALID_GRADE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(session.writes).toBe(0);
  });

  it("SCEN-PTW-15: concurrent retries grade once and both observe the stored rubric", async () => {
    const { session } = wire({ data: seed({ submissions: [submission()] }) });

    const [first, second] = await Promise.all([
      POST(request({ childId: CHILD, submissionId: EXISTING_SUBMISSION })),
      POST(request({ childId: CHILD, submissionId: EXISTING_SUBMISSION })),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(firstBody.submission).toMatchObject({ status: "graded" });
    expect(secondBody.submission).toMatchObject({ status: "graded" });
    expect(secondBody.submission.rubric).toEqual(firstBody.submission.rubric);
    // One claim wins and is the only provider call; the loser reads the
    // stored row. The claim write plus the graded write are the only writes.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(session.writes).toBe(2);
    expect(
      (session.tables.prep_toefl_writing_submissions ?? []).filter(
        (row) => row.status === "graded"
      )
    ).toHaveLength(1);
  });
});

describe("POST /api/prep/toefl-writing/submit — authorization", () => {
  it("SCEN-PTW-17: prep disabled, a missing toefl track, or a foreign child is denied", async () => {
    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: false, prep_tracks: ["toefl"] },
      }),
    });
    expect(
      await POST(
        request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two." })
      )
    ).toMatchObject({ status: 403 });

    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: true, prep_tracks: ["ssat"] },
      }),
    });
    expect(
      await POST(
        request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two." })
      )
    ).toMatchObject({ status: 403 });

    const { session } = wire({ userId: OTHER_CHILD });
    expect(
      await POST(
        request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two." })
      )
    ).toMatchObject({ status: 403 });
    expect(insertCalls(session)).toHaveLength(0);
  });

  it("SCEN-PTW-18: an owning parent may not submit", async () => {
    const { session } = wire({ userId: PARENT });
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two." })
    );
    expect(response.status).toBe(403);
    expect(insertCalls(session)).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("SCEN-PTW-19: a tampered session is rejected before any database work", async () => {
    wire({ userId: null });
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_INTEGRATED, essay: "One two." })
    );
    expect(response.status).toBe(401);
    const current = (await createClientMock.mock.results.at(-1)!.value) as SupabaseMock;
    expect(current.queries).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
