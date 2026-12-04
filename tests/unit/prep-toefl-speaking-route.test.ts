/**
 * GET /api/prep/toefl-speaking and POST /api/prep/toefl-speaking/submit
 * (SCEN-SPK-07, 08, 09, 11, 12, 13, 15, 16, 17, 18, 19).
 *
 * STT and grading are faked at their module boundary; the Supabase clients are
 * faked at the PostgREST boundary. The route's identity gate, upload
 * validation, server-owned duration cap, honest status writes and single
 * service-role insert are exercised end to end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());
const transcribeAudioMock = vi.hoisted(() => vi.fn());
const gradeToeflSpeakingMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

vi.mock("@/lib/speech/stt-azure-client", () => ({
  transcribeAudio: transcribeAudioMock,
}));

vi.mock("@/lib/prep/toefl-speaking/grader", () => ({
  gradeToeflSpeaking: gradeToeflSpeakingMock,
}));

import { GET } from "@/app/api/prep/toefl-speaking/route";
import { POST } from "@/app/api/prep/toefl-speaking/submit/route";

type Row = Record<string, any>;

const CHILD = "11111111-1111-4111-8111-111111111111";
const OTHER_CHILD = "22222222-2222-4222-8222-222222222222";
const PARENT = "parent-1";
const OTHER_PARENT = "parent-2";

const PROMPT_INTEGRATED = "0c000000-0000-4000-8000-000000000003";
const PROMPT_INDEPENDENT = "0c000000-0000-4000-8000-000000000001";
const PROMPT_DRAFT = "0c000000-0000-4000-8000-0000000000ff";

const VALID_GRADE = {
  status: "graded" as const,
  grade: {
    rubric: {
      delivery: 3,
      language_use: 4,
      topic_development: 2,
      overall: 3,
    },
    feedback: {
      strengths: ["Clear opinion"],
      improvements: ["Add a detail"],
      model_response: "I prefer the library because it is quiet.",
    },
  },
};

type Query = {
  table: string;
  mode: "select" | "insert";
  columns: string;
  filters: Array<{ op: "eq" | "neq" | "in"; key: string; value: unknown }>;
  orders: Array<{ key: string; ascending: boolean }>;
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
      inserted: this.inserted,
    });

    if (this.mode === "insert") {
      const row: Row = {
        id: `submission-${++this.client.sequence}`,
        created_at: "2026-12-05T10:00:00.000Z",
        updated_at: "2026-12-05T10:00:00.000Z",
        ...this.inserted,
      };
      this.client.tables[this.table] = [...(this.client.tables[this.table] ?? []), row];
      return { data: [project(row, this.columns)], error: null };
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
    slug: "integrated-campus-gardens",
    task_type: "integrated",
    title: "Campus Gardens",
    prompt: "Summarize the lecture and explain how it responds to the reading.",
    reading_passage: "The newspaper wants a parking garage.",
    lecture_script: "The SECRET lecture script.",
    preparation_seconds: 20,
    response_seconds: 60,
    status: "published",
    audio_status: "draft",
    audio_url: null,
    audio_path: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function seed(overrides: { child?: Row; prompts?: Row[]; submissions?: Row[] } = {}) {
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
    prep_toefl_speaking_prompts: overrides.prompts ?? [
      prompt({
        id: PROMPT_INDEPENDENT,
        slug: "independent-study-place",
        task_type: "independent",
        title: "A Place to Study",
        prompt: "Describe a place where you concentrate.",
        reading_passage: null,
        lecture_script: null,
        preparation_seconds: 15,
        response_seconds: 45,
        audio_status: "not_required",
      }),
      prompt(),
      prompt({
        id: PROMPT_DRAFT,
        slug: "draft-prompt",
        title: "Draft Prompt",
        status: "draft",
      }),
    ],
    prep_toefl_speaking_submissions: overrides.submissions ?? [],
  };
}

function wire(options: { userId?: string | null; data?: ReturnType<typeof seed> } = {}) {
  const userId = options.userId === undefined ? CHILD : options.userId;
  const session = new SupabaseMock(options.data ?? seed(), userId);
  const service = new ServiceMock(session.tables, session);
  createClientMock.mockResolvedValue(session);
  createServiceRoleClientMock.mockResolvedValue(service);
  return { session };
}

function getRequest(childId: string): Request {
  return new Request(
    `http://localhost/api/prep/toefl-speaking?childId=${encodeURIComponent(childId)}`
  );
}

function submitRequest(options: {
  childId?: unknown;
  promptId?: unknown;
  durationSeconds?: unknown;
  audio?: FormDataEntryValue | null;
} = {}): Request {
  const form = new FormData();
  form.set(
    "childId",
    String(options.childId === undefined ? CHILD : options.childId)
  );
  form.set(
    "promptId",
    String(options.promptId === undefined ? PROMPT_INTEGRATED : options.promptId)
  );
  form.set(
    "durationSeconds",
    String(options.durationSeconds === undefined ? 42 : options.durationSeconds)
  );
  if (options.audio !== null) {
    form.set(
      "audio",
      options.audio ??
        new File([new Uint8Array([1, 2, 3])], "answer.webm", { type: "audio/webm" })
    );
  }
  return {
    formData: async () => form,
  } as unknown as Request;
}

function insertCalls(session: SupabaseMock) {
  return session.queries.filter(
    (query) => query.table === "prep_toefl_speaking_submissions" && query.mode === "insert"
  );
}

const fetchMock = vi.fn();

beforeEach(() => {
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
  transcribeAudioMock.mockReset();
  transcribeAudioMock.mockResolvedValue({ status: "ok", transcript: "The lecture says so." });
  gradeToeflSpeakingMock.mockReset();
  gradeToeflSpeakingMock.mockResolvedValue(VALID_GRADE);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("GET /api/prep/toefl-speaking", () => {
  it("SCEN-SPK-16: an eligible child reads published prompts and only their summaries", async () => {
    wire({
      data: seed({
        submissions: [
          {
            id: "own",
            child_id: CHILD,
            prompt_id: PROMPT_INTEGRATED,
            task_type: "integrated",
            transcript: "Own transcript.",
            duration_seconds: 60,
            status: "graded",
            rubric: VALID_GRADE.grade.rubric,
            feedback: VALID_GRADE.grade.feedback,
            graded_at: "2026-12-05T10:00:00.000Z",
            created_at: "2026-12-05T10:00:00.000Z",
          },
          {
            id: "foreign",
            child_id: OTHER_CHILD,
            prompt_id: PROMPT_INTEGRATED,
            task_type: "integrated",
            transcript: "Foreign transcript.",
            duration_seconds: 60,
            status: "graded",
            rubric: VALID_GRADE.grade.rubric,
            feedback: VALID_GRADE.grade.feedback,
            graded_at: "2026-12-05T10:00:00.000Z",
            created_at: "2026-12-05T10:00:00.000Z",
          },
        ],
      }),
    });

    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.prompts.map((row: Row) => row.id)).toEqual([
      PROMPT_INDEPENDENT,
      PROMPT_INTEGRATED,
    ]);
    expect(body.prompts[0]).not.toHaveProperty("lecture_script");
    expect(body.prompts[0]).not.toHaveProperty("audio_path");
    expect(body.prompts[1].preparation_seconds).toBe(20);
    expect(body.prompts[1].response_seconds).toBe(60);
    expect(body.submissions.map((row: Row) => row.id)).toEqual(["own"]);
  });

  it("SCEN-SPK-18: an owning parent may read the child's summaries", async () => {
    wire({ userId: PARENT, data: seed({ submissions: [] }) });
    const response = await GET(getRequest(CHILD));
    expect(response.status).toBe(200);
  });

  it("SCEN-SPK-17: a foreign parent and a child without the toefl track are denied", async () => {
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

  it("SCEN-SPK-19: a tampered session returns 401 before any child read", async () => {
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

describe("POST /api/prep/toefl-speaking/submit — success", () => {
  it("SCEN-SPK-07/09/13: transcribes, grades, caps duration and stores one row without audio", async () => {
    const { session } = wire();
    const response = await POST(
      submitRequest({ durationSeconds: 99_999 })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      status: "graded",
      task_type: "integrated",
      duration_seconds: 90,
      transcript: "The lecture says so.",
      rubric: VALID_GRADE.grade.rubric,
      feedback: VALID_GRADE.grade.feedback,
    });

    const inserts = insertCalls(session);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].inserted).toMatchObject({
      child_id: CHILD,
      prompt_id: PROMPT_INTEGRATED,
      task_type: "integrated",
      duration_seconds: 90,
      status: "graded",
      transcript: "The lecture says so.",
      rubric: VALID_GRADE.grade.rubric,
    });
    expect(inserts[0].inserted).not.toHaveProperty("audio");
    expect(transcribeAudioMock).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "audio/webm" })
    );
    expect(gradeToeflSpeakingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskType: "integrated",
        transcript: "The lecture says so.",
        readingPassage: "The newspaper wants a parking garage.",
      })
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the independent prompt's own 45 second response cap", async () => {
    const { session } = wire();
    const response = await POST(
      submitRequest({ promptId: PROMPT_INDEPENDENT, durationSeconds: 5000 })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).submission.duration_seconds).toBe(75);
    expect(insertCalls(session)[0].inserted).toMatchObject({
      task_type: "independent",
      duration_seconds: 75,
    });
  });
});

describe("POST /api/prep/toefl-speaking/submit — upload validation", () => {
  it("SCEN-SPK-08: missing, empty, unsupported or oversized uploads store nothing", async () => {
    for (const audio of [
      null,
      new File([], "empty.webm", { type: "audio/webm" }),
      new File([new Uint8Array([1])], "voice.mp4", { type: "audio/mp4" }),
      new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.wav", { type: "audio/wav" }),
    ] as const) {
      const { session } = wire();
      const response = await POST(submitRequest({ audio }));
      expect(response.status).toBe(400);
      expect(insertCalls(session)).toHaveLength(0);
      expect(transcribeAudioMock).not.toHaveBeenCalled();
    }
  });

  it("rejects a missing or unpublished prompt", async () => {
    const { session } = wire();
    const response = await POST(submitRequest({ promptId: PROMPT_DRAFT }));
    expect(response.status).toBe(404);
    expect(insertCalls(session)).toHaveLength(0);
    expect(transcribeAudioMock).not.toHaveBeenCalled();
  });

  it("rejects malformed ids", async () => {
    wire();
    expect((await POST(submitRequest({ childId: "nope" }))).status).toBe(400);
    expect((await POST(submitRequest({ promptId: "nope" }))).status).toBe(400);
  });
});

describe("POST /api/prep/toefl-speaking/submit — honest failure states", () => {
  it("SCEN-SPK-11: a missing STT key stores transcription_unavailable and never grades", async () => {
    transcribeAudioMock.mockResolvedValue({
      status: "transcription_unavailable",
      reason: "stt_not_configured",
    });
    const { session } = wire();
    const response = await POST(submitRequest());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.submission).toMatchObject({
      status: "transcription_unavailable",
      transcript: null,
      rubric: null,
      feedback: null,
      graded_at: null,
    });
    expect(insertCalls(session)[0].inserted).toMatchObject({
      status: "transcription_unavailable",
      transcript: null,
    });
    expect(gradeToeflSpeakingMock).not.toHaveBeenCalled();
  });

  it("SCEN-SPK-12: an STT failure stores transcription_failed without a rubric", async () => {
    transcribeAudioMock.mockResolvedValue({
      status: "transcription_failed",
      reason: "stt_timeout",
    });
    const { session } = wire();
    const response = await POST(submitRequest());
    expect(response.status).toBe(200);
    expect((await response.json()).submission).toMatchObject({
      status: "transcription_failed",
      transcript: null,
      rubric: null,
    });
    expect(insertCalls(session)).toHaveLength(1);
    expect(gradeToeflSpeakingMock).not.toHaveBeenCalled();
  });

  it("SCEN-SPK-15: a missing LLM key stores the transcript and grading_unavailable", async () => {
    gradeToeflSpeakingMock.mockResolvedValue({
      status: "grading_unavailable",
      reason: "provider_not_configured",
    });
    const { session } = wire();
    const response = await POST(submitRequest());
    expect(response.status).toBe(200);
    expect((await response.json()).submission).toMatchObject({
      status: "grading_unavailable",
      transcript: "The lecture says so.",
      rubric: null,
      feedback: null,
      graded_at: null,
    });
    expect(insertCalls(session)[0].inserted).toMatchObject({
      status: "grading_unavailable",
      transcript: "The lecture says so.",
    });
  });

  it("stores grading_failed when the provider output is malformed", async () => {
    gradeToeflSpeakingMock.mockResolvedValue({
      status: "grading_failed",
      reason: "invalid_provider_output",
    });
    wire();
    const response = await POST(submitRequest());
    expect(response.status).toBe(200);
    expect((await response.json()).submission).toMatchObject({
      status: "grading_failed",
      transcript: "The lecture says so.",
      rubric: null,
    });
  });
});

describe("POST /api/prep/toefl-speaking/submit — authorization", () => {
  it("SCEN-SPK-17: prep disabled, a missing toefl track, or a foreign child is denied", async () => {
    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: false, prep_tracks: ["toefl"] },
      }),
    });
    expect((await POST(submitRequest())).status).toBe(403);

    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: true, prep_tracks: ["ssat"] },
      }),
    });
    expect((await POST(submitRequest())).status).toBe(403);

    const { session } = wire({ userId: OTHER_CHILD });
    expect((await POST(submitRequest())).status).toBe(403);
    expect(insertCalls(session)).toHaveLength(0);
    expect(transcribeAudioMock).not.toHaveBeenCalled();
  });

  it("SCEN-SPK-18: an owning parent may not submit", async () => {
    const { session } = wire({ userId: PARENT });
    const response = await POST(submitRequest());
    expect(response.status).toBe(403);
    expect(insertCalls(session)).toHaveLength(0);
    expect(transcribeAudioMock).not.toHaveBeenCalled();
    expect(gradeToeflSpeakingMock).not.toHaveBeenCalled();
  });

  it("SCEN-SPK-19: a tampered session is rejected before any database or STT work", async () => {
    wire({ userId: null });
    const response = await POST(submitRequest());
    expect(response.status).toBe(401);
    const current = (await createClientMock.mock.results.at(-1)!.value) as SupabaseMock;
    expect(current.queries).toEqual([]);
    expect(transcribeAudioMock).not.toHaveBeenCalled();
  });
});
