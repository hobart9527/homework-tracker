/**
 * POST /api/prep/toefl-writing/prepare
 * (SCEN-PTW-04, 05, 06, 18, 19).
 *
 * TTS and storage are faked at their module boundary; no test opens a socket.
 * The Supabase service client is faked at the PostgREST boundary so the
 * atomic claim, guarded publish/failure and concurrent-loser behavior are
 * exercised for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());
const isTtsConfiguredMock = vi.hoisted(() => vi.fn());
const synthesizeEnglishMock = vi.hoisted(() => vi.fn());
const uploadAudioMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

vi.mock("@/lib/reading/tts-azure-client", () => ({
  isTtsConfigured: isTtsConfiguredMock,
  synthesizeEnglish: synthesizeEnglishMock,
}));

vi.mock("@/lib/reading/audio-uploader", () => ({
  uploadToeflWritingAudio: uploadAudioMock,
}));

import { POST } from "@/app/api/prep/toefl-writing/prepare/route";

type Row = Record<string, any>;

const CHILD = "11111111-1111-4111-8111-111111111111";
const OTHER_CHILD = "22222222-2222-4222-8222-222222222222";
const PARENT = "parent-1";
const OTHER_PARENT = "parent-2";

const PROMPT_INTEGRATED = "0d000000-0000-4000-8000-000000000001";
const PROMPT_DISCUSSION = "0d000000-0000-4000-8000-000000000003";
const PROMPT_READY = "0d000000-0000-4000-8000-000000000002";
const PROMPT_DRAFT = "0d000000-0000-4000-8000-0000000000ff";

function request(body: unknown): Request {
  return new Request("http://localhost/api/prep/toefl-writing/prepare", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

type Query = {
  table: string;
  mode: "select" | "insert" | "update";
  columns: string;
  filters: Array<
    | { op: "eq" | "neq"; key: string; value: unknown }
    | { op: "is"; key: string; value: unknown }
    | { op: "in"; key: string; values: unknown[] }
  >;
  orders: Array<{ key: string; ascending: boolean }>;
  patch: Row | null;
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

  constructor(
    private client: SupabaseMock,
    private table: string,
    private scope: "session" | "service"
  ) {}

  select(columns: string) {
    this.columns = columns;
    return this;
  }
  update(values: Row) {
    this.mode = "update";
    this.patch = values;
    return this;
  }
  insert(values: Row) {
    throw new Error("prepare must not insert");
  }
  eq(key: string, value: unknown) {
    this.filters.push({ op: "eq", key, value });
    return this;
  }
  neq(key: string, value: unknown) {
    this.filters.push({ op: "neq", key, value });
    return this;
  }
  is(key: string, value: unknown) {
    this.filters.push({ op: "is", key, value });
    return this;
  }
  in(key: string, values: unknown[]) {
    this.filters.push({ op: "in", key, values });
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
      if (filter.op === "is") {
        const value = row[filter.key] ?? null;
        return value === filter.value;
      }
      return filter.values.includes(row[filter.key]);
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
    });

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

function seed(overrides: { child?: Row; prompts?: Row[] } = {}) {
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
        id: PROMPT_READY,
        slug: "integrated-ready",
        audio_status: "ready",
        audio_url: "https://cdn.test/ready.mp3",
        audio_path: "audio/toefl-writing/ready.mp3",
      }),
      prompt({
        id: PROMPT_DRAFT,
        slug: "draft-prompt",
        status: "draft",
      }),
    ],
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

beforeEach(() => {
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
  isTtsConfiguredMock.mockReset();
  isTtsConfiguredMock.mockReturnValue(true);
  synthesizeEnglishMock.mockReset();
  synthesizeEnglishMock.mockResolvedValue({
    audioBytes: new Uint8Array([1, 2, 3]),
    voice: "en-US-JennyNeural",
    durationSecondsEstimate: 90,
  });
  uploadAudioMock.mockReset();
  uploadAudioMock.mockResolvedValue({
    publicUrl: "https://cdn.test/audio/toefl-writing/prompt.mp3",
    storagePath: "audio/toefl-writing/prompt.mp3",
    voice: "en-US-JennyNeural",
    durationSecondsEstimate: 90,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function claimCalls(session: SupabaseMock) {
  return session.queries.filter(
    (query) => query.table === "prep_toefl_writing_prompts" && query.mode === "update"
  );
}

describe("SCEN-PTW-04: first prepare claims and publishes audio", () => {
  it("claims a draft integrated prompt, synthesizes, uploads and publishes it", async () => {
    const { session } = wire();
    const response = await POST(
      request({ childId: CHILD, promptId: PROMPT_INTEGRATED })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      status: "ready",
      prompt: {
        id: PROMPT_INTEGRATED,
        task_type: "integrated",
        audio_status: "ready",
        audio_url: "https://cdn.test/audio/toefl-writing/prompt.mp3",
      },
    });
    // The lecture script never crosses the boundary.
    expect(body.prompt).not.toHaveProperty("lecture_script");
    expect(body.prompt).not.toHaveProperty("audio_path");
    expect(JSON.stringify(body)).not.toContain("SECRET lecture script");

    expect(synthesizeEnglishMock).toHaveBeenCalledWith({ text: "The SECRET lecture script." });
    expect(uploadAudioMock).toHaveBeenCalledTimes(1);
    expect(uploadAudioMock.mock.calls[0][1]).toMatchObject({ promptId: PROMPT_INTEGRATED });

    const updates = claimCalls(session);
    expect(updates[0].patch).toEqual({ audio_status: "preparing" });
    expect(updates[0].filters).toEqual(
      expect.arrayContaining([
        { op: "is", key: "audio_url", value: null },
        { op: "in", key: "audio_status", values: ["draft", "audio_unavailable"] },
      ])
    );
    expect(updates.at(-1)?.patch).toMatchObject({
      audio_status: "ready",
      audio_url: "https://cdn.test/audio/toefl-writing/prompt.mp3",
      audio_path: "audio/toefl-writing/prompt.mp3",
    });
    expect(updates.at(-1)?.filters).toContainEqual({
      op: "eq",
      key: "audio_status",
      value: "preparing",
    });
  });

  it("returns an already-ready prompt without synthesizing again", async () => {
    wire();
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_READY }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("ready");
    expect(body.prompt.audio_url).toBe("https://cdn.test/ready.mp3");
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
    expect(uploadAudioMock).not.toHaveBeenCalled();
  });

  it("publishes an existing audio URL without synthesizing it again", async () => {
    const { session } = wire({
      data: seed({
        prompts: [
          prompt({
            audio_status: "audio_unavailable",
            audio_url: "https://cdn.test/existing.mp3",
          }),
        ],
      }),
    });
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("ready");
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
    expect(claimCalls(session).at(-1)?.patch).toEqual({ audio_status: "ready" });
  });
});

describe("SCEN-PTW-05: concurrent prepare synthesizes once", () => {
  it("lets one request claim and synthesize while the other observes", async () => {
    wire();
    const [first, second] = await Promise.all([
      POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED })),
      POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED })),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(["ready", "preparing"]).toContain(firstBody.status);
    expect(["ready", "preparing"]).toContain(secondBody.status);
    expect(synthesizeEnglishMock).toHaveBeenCalledTimes(1);
    expect(uploadAudioMock).toHaveBeenCalledTimes(1);
  });
});

describe("SCEN-PTW-06: missing key or provider failure is explicit and retryable", () => {
  it("reports audio_unavailable without synthesizing when the key is absent", async () => {
    isTtsConfiguredMock.mockReturnValue(false);
    const { session } = wire();
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("audio_unavailable");
    expect(body.prompt.audio_status).toBe("audio_unavailable");
    expect(body.prompt.audio_url).toBeNull();
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
    expect(uploadAudioMock).not.toHaveBeenCalled();
    expect(claimCalls(session).at(-1)?.patch).toEqual({ audio_status: "audio_unavailable" });
  });

  it("retries after the key appears and publishes audio", async () => {
    isTtsConfiguredMock.mockReturnValue(false);
    wire();
    const first = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect((await first.json()).status).toBe("audio_unavailable");

    isTtsConfiguredMock.mockReturnValue(true);
    const second = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect((await second.json()).status).toBe("ready");
    expect(synthesizeEnglishMock).toHaveBeenCalledTimes(1);
  });

  it("marks the prompt retryable when synthesis or upload fails", async () => {
    synthesizeEnglishMock.mockRejectedValueOnce(new Error("azure down"));
    const { session } = wire();
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("audio_unavailable");
    expect(uploadAudioMock).not.toHaveBeenCalled();
    expect(claimCalls(session).at(-1)?.patch).toEqual({ audio_status: "audio_unavailable" });

    const retry = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect((await retry.json()).status).toBe("ready");
  });
});

describe("Academic discussion never enters the audio path", () => {
  it("returns not_required without claiming or synthesizing", async () => {
    const { session } = wire();
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_DISCUSSION }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("not_required");
    expect(body.prompt.audio_status).toBe("not_required");
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
    expect(uploadAudioMock).not.toHaveBeenCalled();
    expect(claimCalls(session)).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("lecture_script");
  });
});

describe("Prepare authorization and validation", () => {
  it("SCEN-PTW-18: an owning parent may not prepare audio", async () => {
    const { session } = wire({ userId: PARENT });
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect(response.status).toBe(403);
    expect(session.queries.filter((query) => query.mode === "update")).toEqual([]);
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
  });

  it("SCEN-PTW-17: prep disabled, a missing toefl track, or a foreign child is denied", async () => {
    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: false, prep_tracks: ["toefl"] },
      }),
    });
    expect(
      (await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }))).status
    ).toBe(403);

    wire({
      data: seed({
        child: { id: CHILD, parent_id: PARENT, prep_enabled: true, prep_tracks: ["ssat"] },
      }),
    });
    expect(
      (await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }))).status
    ).toBe(403);

    const { session } = wire({ userId: OTHER_CHILD });
    expect(
      (await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }))).status
    ).toBe(403);
    expect(session.queries.filter((query) => query.mode === "update")).toEqual([]);
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
  });

  it("SCEN-PTW-19: a tampered session is rejected before any database work", async () => {
    wire({ userId: null });
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_INTEGRATED }));
    expect(response.status).toBe(401);
    const current = (await createClientMock.mock.results.at(-1)!.value) as SupabaseMock;
    expect(current.queries).toEqual([]);
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a missing or unpublished prompt", async () => {
    wire();
    const response = await POST(request({ childId: CHILD, promptId: PROMPT_DRAFT }));
    expect(response.status).toBe(404);
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
  });

  it("rejects malformed ids and bodies", async () => {
    wire();
    expect(
      (await POST(request({ childId: "nope", promptId: PROMPT_INTEGRATED }))).status
    ).toBe(400);
    expect(
      (await POST(request({ childId: CHILD, promptId: "nope" }))).status
    ).toBe(400);
  });
});
