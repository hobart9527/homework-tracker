/**
 * GET /api/prep/listening and POST /api/prep/listening/prepare
 * (SCEN-LIST-01, 02, 03, 08, 09, 10, 16).
 *
 * Azure synthesis and Storage upload are mocked; the service-role client is
 * faked at the PostgREST boundary. Identity, eligibility, lazy idempotent
 * preparation, explicit audio_unavailable, and the safe projection are the
 * behavior under test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());
const isTtsConfiguredMock = vi.hoisted(() => vi.fn());
const synthesizeEnglishMock = vi.hoisted(() => vi.fn());
const uploadListeningAudioMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

vi.mock("@/lib/reading/tts-azure-client", () => ({
  isTtsConfigured: isTtsConfiguredMock,
  synthesizeEnglish: synthesizeEnglishMock,
}));

vi.mock("@/lib/reading/audio-uploader", () => ({
  uploadListeningAudio: uploadListeningAudioMock,
}));

import { GET } from "@/app/api/prep/listening/route";
import { POST } from "@/app/api/prep/listening/prepare/route";

type Row = Record<string, any>;

const CHILD = {
  id: "child-1",
  parent_id: "parent-1",
  prep_enabled: true,
  prep_tracks: ["toefl"],
};

const LECTURE = {
  id: "lecture-1",
  slug: "science-of-sleep",
  title: "The Science of Sleep",
  topic: "biology",
  difficulty: "toefl",
  duration_seconds: 100,
  script: "SECRET TRANSCRIPT: the sleeping brain is still at work.",
  audio_url: null,
  audio_path: null,
  status: "draft",
  created_at: "2026-12-01T00:00:00.000Z",
};

const QUESTIONS = [
  {
    id: "lq-1",
    lecture_id: "lecture-1",
    sequence: 1,
    question_type: "main_idea",
    stem: "What is the main point?",
    options: ["A", "B"],
    correct_answer: "A",
    explanation: "Because the lecturer says so.",
  },
  {
    id: "lq-2",
    lecture_id: "lecture-1",
    sequence: 2,
    question_type: "detail",
    stem: "What happens in deep sleep?",
    options: ["C", "D"],
    correct_answer: "C",
    explanation: "Stated in the lecture.",
  },
];

function project(row: Row, selected: string): Row {
  if (selected === "*") return { ...row };
  const projected: Row = {};
  for (const column of selected.split(",").map((part) => part.trim())) {
    projected[column] = row[column];
  }
  return projected;
}

function makeService(tables: Record<string, Row[]>) {
  const calls = { synthesis: 0, upload: 0 };

  const from = (table: string) => {
    const rows = tables[table];
    if (!rows) throw new Error(`unexpected table ${table}`);
    let mode: "select" | "update" = "select";
    let selected = "*";
    let patch: Row | null = null;
    let filters: Array<(row: Row) => boolean> = [];

    const matching = () => rows.filter((row) => filters.every((filter) => filter(row)));

    const resolve = (): { data: Row[]; error: null } => {
      const found = matching();
      if (mode === "update" && patch) {
        for (const row of found) Object.assign(row, patch);
      }
      return {
        data: found.map((row) => project(row, selected)),
        error: null,
      };
    };

    const builder: any = {
      select: (columns?: string) => {
        selected = columns ?? "*";
        return builder;
      },
      update: (values: Row) => {
        mode = "update";
        patch = values;
        return builder;
      },
      eq: (key: string, value: unknown) => {
        filters.push((row) => row[key] === value);
        return builder;
      },
      in: (key: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[key]));
        return builder;
      },
      is: (key: string, value: unknown) => {
        filters.push((row) => row[key] === value);
        return builder;
      },
      order: (_key: string, _options?: unknown) => builder,
      maybeSingle: async () => {
        const result = resolve();
        return { data: result.data[0] ?? null, error: null };
      },
      then: (
        onFulfilled: (value: { data: Row[]; error: null }) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
    };
    return builder;
  };

  return {
    tables,
    calls,
    client: { from: vi.fn(from) },
  };
}

function wire(options: {
  userId?: string | null;
  verifiedUserId?: string | null;
  child?: Row | null;
  lectures?: Row[];
  questions?: Row[];
  mistakes?: Row[];
  configured?: boolean;
} = {}) {
  const sessionUserId = options.userId === undefined ? "child-1" : options.userId;
  const verifiedUserId =
    options.verifiedUserId === undefined ? sessionUserId : options.verifiedUserId;

  const childQueries: unknown[] = [];
  const authClient = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: sessionUserId ? { user: { id: sessionUserId } } : null },
      }),
      getUser: vi.fn().mockResolvedValue({
        data: { user: verifiedUserId ? { id: verifiedUserId } : null },
        error: verifiedUserId ? null : { message: "Auth session missing" },
      }),
    },
    from: vi.fn((table: string) => {
      expect(table).toBe("children");
      const builder: any = {
        select: () => builder,
        eq: (_key: string, value: unknown) => {
          childQueries.push(value);
          return builder;
        },
        maybeSingle: async () => ({
          data: options.child === undefined ? CHILD : options.child,
          error: null,
        }),
      };
      return builder;
    }),
  };

  const service = makeService({
    prep_listening_lectures: (options.lectures ?? [{ ...LECTURE }]).map((row) => ({ ...row })),
    prep_listening_questions: (options.questions ?? QUESTIONS).map((row) => ({ ...row })),
    prep_mistakes: (options.mistakes ?? []).map((row) => ({ ...row })),
  });

  createClientMock.mockResolvedValue(authClient);
  createServiceRoleClientMock.mockResolvedValue(service.client);
  isTtsConfiguredMock.mockReturnValue(options.configured ?? true);
  synthesizeEnglishMock.mockImplementation(() => {
    service.calls.synthesis += 1;
    return Promise.resolve({
      audioBytes: new Uint8Array([1, 2, 3]),
      mimeType: "audio/mpeg",
      voice: "en-US-JennyNeural",
      durationSecondsEstimate: 67,
    });
  });
  uploadListeningAudioMock.mockImplementation((_client: unknown, input: { lectureId: string }) => {
    service.calls.upload += 1;
    return Promise.resolve({
      publicUrl: `https://cdn.example/reading-audios/audio/listening/${input.lectureId}.mp3`,
      storagePath: `audio/listening/${input.lectureId}.mp3`,
      voice: "en-US-JennyNeural",
      durationSecondsEstimate: 67,
    });
  });

  return { authClient, service, childQueries };
}

function getRequest(url = "http://localhost/api/prep/listening?childId=child-1") {
  return new Request(url);
}

function prepareRequest(body: unknown) {
  return new Request("http://localhost/api/prep/listening/prepare", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function expectSafe(payload: Row) {
  const text = JSON.stringify(payload);
  expect(text).not.toContain("SECRET TRANSCRIPT");
  expect(text).not.toContain("correct_answer");
  expect(text).not.toContain("explanation");
  expect(text).not.toContain("audio_path");
}

beforeEach(() => {
  createClientMock.mockReset();
  createServiceRoleClientMock.mockReset();
  isTtsConfiguredMock.mockReset();
  synthesizeEnglishMock.mockReset();
  uploadListeningAudioMock.mockReset();
});

describe("SCEN-LIST-08: an eligible child lists safe lectures", () => {
  it("returns safe metadata with question counts and no transcript or keys", async () => {
    wire();
    const response = await GET(getRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.lectures).toEqual([
      {
        id: "lecture-1",
        slug: "science-of-sleep",
        title: "The Science of Sleep",
        topic: "biology",
        difficulty: "toefl",
        durationSeconds: 100,
        audioUrl: null,
        status: "draft",
        questionCount: 2,
      },
    ]);
    expectSafe(body);
  });
});

describe("SCEN-LIST-01: preparation synthesizes, uploads and publishes once", () => {
  it("prepares a draft lecture and returns safe questions", async () => {
    const { service } = wire();
    const response = await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.lecture).toMatchObject({
      id: "lecture-1",
      audioUrl: "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3",
      status: "published",
    });
    expect(body.questions).toHaveLength(2);
    expect(body.questions[0]).toEqual({
      id: "lq-1",
      lecture_id: "lecture-1",
      sequence: 1,
      question_type: "main_idea",
      stem: "What is the main point?",
      options: ["A", "B"],
    });
    expect(service.calls).toEqual({ synthesis: 1, upload: 1 });
    expect(service.tables.prep_listening_lectures[0]).toMatchObject({
      status: "published",
      audio_url: "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3",
      audio_path: "audio/listening/lecture-1.mp3",
    });
    expectSafe(body);
    expect(synthesizeEnglishMock.mock.calls[0][0].text).toContain("SECRET TRANSCRIPT");
  });

  it("SCEN-LIST-03: a second request synthesizes nothing and returns the same URL", async () => {
    const { service } = wire();
    const first = await (
      await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }))
    ).json();
    const second = await (
      await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }))
    ).json();

    expect(service.calls).toEqual({ synthesis: 1, upload: 1 });
    expect(second.lecture.audioUrl).toBe(first.lecture.audioUrl);
    expect(second.questions).toEqual(first.questions);
  });
});

describe("SCEN-LIST-02: missing key or failed preparation is explicit", () => {
  it("marks the lecture audio_unavailable without synthesizing", async () => {
    const { service } = wire({ configured: false });
    const response = await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("audio_unavailable");
    expect(body.lecture.audioUrl).toBeNull();
    expect(body.questions).toEqual([]);
    expect(service.calls).toEqual({ synthesis: 0, upload: 0 });
    expect(service.tables.prep_listening_lectures[0].status).toBe("audio_unavailable");
    expectSafe(body);
  });

  it("marks the lecture audio_unavailable when synthesis or upload fails", async () => {
    const { service } = wire();
    synthesizeEnglishMock.mockRejectedValueOnce(new Error("Azure down"));
    const response = await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("audio_unavailable");
    expect(service.tables.prep_listening_lectures[0].status).toBe("audio_unavailable");
    expect(body).not.toHaveProperty("script");
  });
});

describe("SCEN-LIST-09: ineligible callers are denied and prepare nothing", () => {
  it.each([
    ["prep disabled", { ...CHILD, prep_enabled: false }],
    ["no toefl track", { ...CHILD, prep_tracks: ["ssat"] }],
    ["empty tracks", { ...CHILD, prep_tracks: [] }],
  ])("403 when %s", async (_label, child) => {
    wire({ child });
    const getResponse = await GET(getRequest());
    const prepareResponse = await POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );
    expect(getResponse.status).toBe(403);
    expect(prepareResponse.status).toBe(403);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
    expect(synthesizeEnglishMock).not.toHaveBeenCalled();
  });

  it("403 when childId is not the verified child or their child", async () => {
    wire({ userId: "parent-2" });
    expect((await GET(getRequest())).status).toBe(403);
    expect(
      (await POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" }))).status
    ).toBe(403);
  });

  it("403 when the child does not exist, without disclosing that", async () => {
    wire({ child: null });
    expect((await GET(getRequest())).status).toBe(403);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });
});

describe("SCEN-LIST-10: a tampered session is rejected", () => {
  it("401 before any ownership lookup or service-role read", async () => {
    const { authClient } = wire({ userId: "child-1", verifiedUserId: null });
    const getResponse = await GET(getRequest());
    const prepareResponse = await POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );
    expect(getResponse.status).toBe(401);
    expect(prepareResponse.status).toBe(401);
    expect(authClient.from).not.toHaveBeenCalled();
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });
});

describe("the owning parent can prepare on the child's behalf", () => {
  it("returns 200 for the parent of the child", async () => {
    wire({ userId: "parent-1" });
    const response = await POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("ready");
  });
});

describe("SCEN-LIST-16: scheduled listening refs keep plan order", () => {
  it("resolves a due listening mistake to its lecture before new lectures", async () => {
    wire({
      lectures: [
        { ...LECTURE },
        {
          ...LECTURE,
          id: "lecture-2",
          slug: "cities",
          title: "How Cities Cool Themselves",
          audio_url: "https://cdn.example/cities.mp3",
          audio_path: "audio/listening/lecture-2.mp3",
          status: "published",
        },
      ],
      questions: [
        ...QUESTIONS,
        {
          ...QUESTIONS[0],
          id: "lq-9",
          lecture_id: "lecture-2",
          sequence: 1,
          stem: "Second lecture question",
        },
      ],
      mistakes: [
        { id: "m-1", child_id: "child-1", domain: "listening", item_ref_id: "lq-9" },
      ],
    });

    const response = await POST(
      prepareRequest({
        childId: "child-1",
        lectureIds: ["lecture-1"],
        mistakeIds: ["m-1"],
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.lectures.map((entry: Row) => entry.lecture.id)).toEqual([
      "lecture-2",
      "lecture-1",
    ]);
    expect(body.lectures[0].status).toBe("ready");
    expect(body.lectures[0].questions[0].stem).toBe("Second lecture question");
    expectSafe(body);
  });

  it("returns an empty queue when no scheduled ref resolves", async () => {
    wire();
    const response = await POST(
      prepareRequest({ childId: "child-1", lectureIds: ["missing"] })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).lectures).toEqual([]);
  });
});

describe("request validation", () => {
  it.each([
    ["missing childId", { lectureId: "lecture-1" }],
    ["missing lectureId", { childId: "child-1" }],
    ["empty lectureId", { childId: "child-1", lectureId: "  " }],
    ["lectureIds not an array", { childId: "child-1", lectureIds: "x" }],
    ["lectureIds holds an empty id", { childId: "child-1", lectureIds: [""] }],
    ["mistakeIds not an array", { childId: "child-1", mistakeIds: 7 }],
  ])("400 for %s", async (_label, payload) => {
    wire();
    const response = await POST(prepareRequest(payload));
    expect(response.status).toBe(400);
    expect(createServiceRoleClientMock).not.toHaveBeenCalled();
  });

  it("404 for an unknown lecture id", async () => {
    wire();
    const response = await POST(
      prepareRequest({ childId: "child-1", lectureId: "missing" })
    );
    expect(response.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Claimed preparation (SCEN-LIST-22, 23, 24)
// ---------------------------------------------------------------------------

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function rowById(service: ReturnType<typeof makeService>, id: string): Row {
  const row = service.tables.prep_listening_lectures.find((entry) => entry.id === id);
  if (!row) throw new Error(`missing lecture ${id}`);
  return row;
}

describe("SCEN-LIST-22: concurrent preparation serializes on the database claim", () => {
  it("runs one synthesis and one upload, and both callers receive the same URL", async () => {
    const { service } = wire();

    const [first, second] = await Promise.all([
      POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" })),
      POST(prepareRequest({ childId: "child-1", lectureId: "lecture-1" })),
    ]);
    const firstBody = await first.json();
    const secondBody = await second.json();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(service.calls).toEqual({ synthesis: 1, upload: 1 });
    expect(firstBody.status).toBe("ready");
    expect(secondBody.status).toBe("ready");
    expect(firstBody.lecture.audioUrl).toBe(secondBody.lecture.audioUrl);
    expect(firstBody.lecture.audioUrl).toBe(
      "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3"
    );
    expect(rowById(service, "lecture-1").status).toBe("published");
  });
});

describe("SCEN-LIST-23: a slow failure cannot overwrite a published lecture", () => {
  it("keeps the newer published row when the failing claim loses its guard", async () => {
    const { service } = wire();
    const synthesis = deferred<{
      audioBytes: Uint8Array;
      mimeType: "audio/mpeg";
      voice: string;
      durationSecondsEstimate: number;
    }>();
    synthesizeEnglishMock.mockImplementationOnce(() => {
      service.calls.synthesis += 1;
      return synthesis.promise;
    });

    const pending = POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );

    // The claim holder is synthesizing; another request publishes the row.
    await vi.waitFor(() => {
      expect(rowById(service, "lecture-1").status).toBe("preparing");
    });
    Object.assign(rowById(service, "lecture-1"), {
      status: "published",
      audio_url: "https://cdn.example/reading-audios/audio/listening/winner.mp3",
      audio_path: "audio/listening/winner.mp3",
    });

    synthesis.reject(new Error("slow synthesis failed"));
    const response = await pending;
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.lecture.audioUrl).toBe(
      "https://cdn.example/reading-audios/audio/listening/winner.mp3"
    );
    // The guarded failure transition did not match the published row.
    expect(rowById(service, "lecture-1")).toMatchObject({
      status: "published",
      audio_url: "https://cdn.example/reading-audios/audio/listening/winner.mp3",
    });
    expect(service.calls.upload).toBe(0);
  });
});

describe("SCEN-LIST-24: an audio failure recovers on a later request", () => {
  it("retries an audio_unavailable lecture and publishes it once the key exists", async () => {
    const { service } = wire({ configured: false });

    const first = await POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );
    expect((await first.json()).status).toBe("audio_unavailable");
    expect(rowById(service, "lecture-1").status).toBe("audio_unavailable");
    expect(service.calls).toEqual({ synthesis: 0, upload: 0 });

    // The key is provisioned (or the network recovers): a later request claims
    // the retryable row instead of treating audio_unavailable as terminal.
    isTtsConfiguredMock.mockReturnValue(true);
    const second = await POST(
      prepareRequest({ childId: "child-1", lectureId: "lecture-1" })
    );
    const body = await second.json();

    expect(second.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.lecture.audioUrl).toBe(
      "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3"
    );
    expect(service.calls).toEqual({ synthesis: 1, upload: 1 });
    expect(rowById(service, "lecture-1").status).toBe("published");
  });
});
