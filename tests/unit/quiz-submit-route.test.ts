import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => null),
}));

vi.mock("@/lib/reading/auto-level", () => ({
  evaluateAutoLevel: vi.fn(() => ({ action: "hold", from: "L3", to: "L3", reasons: [] })),
  recomputeStats: vi.fn(() => ({
    total_articles_read: 1,
    articles_at_current_level: 1,
    accuracy_streak: 0,
  })),
}));

vi.mock("@/lib/auto-checkins", () => ({
  createReadingAutoCheckinServer: vi.fn(async () => ({ status: "success", homework_id: null })),
}));

const supabaseState: {
  userId: string | null;
  questions: Array<{ id: string; correct_answer: string; explanation?: string }>;
  insertedAttempts: Array<Record<string, unknown>>;
  sessionInsertError: { message: string } | null;
  serviceInsertedAttempts: Array<Record<string, unknown>>;
  serviceInsertError: { message: string } | null;
  parentRow: Record<string, unknown> | null;
  childRows: Record<string, Record<string, unknown>>;
} = {
  userId: null,
  questions: [],
  insertedAttempts: [],
  sessionInsertError: null,
  serviceInsertedAttempts: [],
  serviceInsertError: null,
  parentRow: null,
  childRows: {},
};

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => {
    const singleData: Record<string, unknown> = {
      reading_articles: { language: "en", raz_level: "M" },
      children: { id: supabaseState.userId, reading_level_en: "L3", reading_level_en_max: null },
      parents: supabaseState.parentRow,
    };
    const listData: Record<string, unknown[]> = {
      reading_questions: supabaseState.questions,
      reading_quiz_attempts: [],
    };
    const makeChain = (table: string): Record<string, unknown> => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = (_col: string, value?: unknown) => {
        // Ownership lookup: children are resolved by id so the route can
        // verify parent ownership before grading.
        if (table === "children" && value != null) {
          chain.__row = supabaseState.childRows[String(value)] ?? null;
        }
        return chain;
      };
      chain.order = () => chain;
      chain.limit = () => chain;
      chain.single = () => Promise.resolve({ data: singleData[table] ?? null, error: null });
      chain.maybeSingle = () =>
        Promise.resolve({ data: chain.__row ?? singleData[table] ?? null, error: null });
      chain.insert = (payload: Record<string, unknown>) => {
        if (table === "reading_quiz_attempts") {
          if (supabaseState.sessionInsertError) {
            return Promise.resolve({ error: supabaseState.sessionInsertError });
          }
          supabaseState.insertedAttempts.push(payload);
        }
        return Promise.resolve({ error: null });
      };
      chain.update = () => ({ eq: () => Promise.resolve({ error: null }) });
      chain.upsert = () => Promise.resolve({ error: null });
      // Make the chain awaitable: `await from(t).select().eq(...)` resolves
      // the list result.
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: listData[table] ?? [], error: null }).then(resolve);
      return chain;
    };
    return {
      auth: {
        getSession: async () => ({
          data: {
            session: supabaseState.userId
              ? { user: { id: supabaseState.userId } }
              : null,
          },
        }),
      },
      from: (table: string) => makeChain(table),
    };
  },
  // Trusted server path for parent submissions. Separate capture array so a
  // test can assert the attempt went through the service client, not the
  // session client (the RLS policy would deny a parent INSERT).
  createServiceRoleClient: async () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      chain.insert = (payload: Record<string, unknown>) => {
        if (table === "reading_quiz_attempts") {
          if (supabaseState.serviceInsertError) {
            return Promise.resolve({ error: supabaseState.serviceInsertError });
          }
          supabaseState.serviceInsertedAttempts.push(payload);
        }
        return Promise.resolve({ error: null });
      };
      return chain;
    },
  }),
}));

import { POST } from "@/app/api/reading/quiz/submit/route";

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/reading/quiz/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  supabaseState.userId = "child-A";
  supabaseState.questions = [
    { id: "q1", correct_answer: "A", explanation: "because" },
    { id: "q2", correct_answer: "B" },
  ];
  supabaseState.insertedAttempts.length = 0;
  supabaseState.sessionInsertError = null;
  supabaseState.serviceInsertedAttempts.length = 0;
  supabaseState.serviceInsertError = null;
  supabaseState.parentRow = null;
  supabaseState.childRows = {};
});

describe("quiz submit ownership (risk: auth)", () => {
  it("rejects unauthenticated submission with 401", async () => {
    supabaseState.userId = null;
    const res = await post({ childId: "child-A", articleId: "art-1", answers: [] });
    expect(res.status).toBe(401);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("ADV(auth): a body naming another child is forbidden and writes nothing", async () => {
    const res = await post({
      childId: "child-B",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
      timeSpentSeconds: 30,
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/Forbidden/);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("missing fields rejected with 400 before any write", async () => {
    const res = await post({ childId: "child-A" });
    expect(res.status).toBe(400);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("a parent may submit for a child they own, persisted through the trusted service client", async () => {
    supabaseState.userId = "parent-1";
    supabaseState.parentRow = { id: "parent-1" };
    supabaseState.childRows = { "child-A": { id: "child-A", parent_id: "parent-1" } };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
    });
    expect(res.status).toBe(200);
    // The attempt goes through createServiceRoleClient (the session client's
    // INSERT would be denied by the child-self-only RLS policy in 030).
    expect(supabaseState.serviceInsertedAttempts).toHaveLength(1);
    expect(supabaseState.serviceInsertedAttempts[0].child_id).toBe("child-A");
    expect(supabaseState.serviceInsertedAttempts[0].article_id).toBe("art-1");
    // Nothing written through the session client.
    expect(supabaseState.insertedAttempts).toHaveLength(0);
    const body = await res.json();
    expect(body.score).toBe(1);
  });

  it("a service-client insert denial surfaces an explicit 500, never a success response", async () => {
    supabaseState.userId = "parent-1";
    supabaseState.parentRow = { id: "parent-1" };
    supabaseState.childRows = { "child-A": { id: "child-A", parent_id: "parent-1" } };
    supabaseState.serviceInsertError = { message: "new row violates row-level security policy" };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/Failed to save quiz attempt/);
    expect(body.message).toContain("row-level security");
    // Nothing was stored.
    expect(supabaseState.serviceInsertedAttempts).toHaveLength(0);
  });

  it("a child self-submit insert failure also surfaces an explicit 500", async () => {
    supabaseState.userId = "child-A";
    // Force the session-client insert to fail (RLS denial, network, …).
    supabaseState.sessionInsertError = { message: "insert denied" };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/Failed to save quiz attempt/);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("a foreign parent is 403 before any grading", async () => {
    supabaseState.userId = "parent-other";
    supabaseState.parentRow = { id: "parent-other" };
    // child-A belongs to parent-1, not to parent-other.
    supabaseState.childRows = { "child-A": { id: "child-A", parent_id: "parent-1" } };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/Not your child/);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("a parent naming an unknown child is 403", async () => {
    supabaseState.userId = "parent-1";
    supabaseState.parentRow = { id: "parent-1" };
    supabaseState.childRows = {};

    const res = await post({ childId: "child-ghost", articleId: "art-1", answers: [] });
    expect(res.status).toBe(403);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  it("a non-parent non-child caller naming another child is 403", async () => {
    supabaseState.userId = "stranger-1";
    supabaseState.parentRow = null;

    const res = await post({ childId: "child-A", articleId: "art-1", answers: [] });
    expect(res.status).toBe(403);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });
});

describe("quiz grading", () => {
  it("grades answers against the article's questions and records the attempt for the session child", async () => {
    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [
        { questionId: "q1", selectedLabel: "A" },
        { questionId: "q2", selectedLabel: "A" },
      ],
      timeSpentSeconds: 42,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.score).toBe(1);
    expect(body.total).toBe(2);
    expect(body.pointsEarned).toBe(5);

    expect(supabaseState.insertedAttempts).toHaveLength(1);
    const attempt = supabaseState.insertedAttempts[0];
    expect(attempt.child_id).toBe("child-A");
    expect(attempt.article_id).toBe("art-1");
    expect(attempt.score).toBe(1);
  });

  it("ADV(verify boundary): forged question IDs cannot manufacture a score", async () => {
    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [
        { questionId: "not-a-real-question", selectedLabel: "A" },
        { questionId: "q1", selectedLabel: "B" },
      ],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Unknown question resolves against no correct answer → incorrect.
    expect(body.answers).toEqual([
      { question_id: "not-a-real-question", selected: "A", correct: false },
      { question_id: "q1", selected: "B", correct: false },
    ]);
    expect(body.score).toBe(0);
  });

  it("legacy zero-question article still records completion", async () => {
    supabaseState.questions = [];
    const res = await post({ childId: "child-A", articleId: "art-legacy", answers: [] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(0);
    expect(body.pointsEarned).toBe(0);
    expect(supabaseState.insertedAttempts).toHaveLength(1);
  });
});
