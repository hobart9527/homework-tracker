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

// Spy wrapper around the real mistake capture so tests can assert the
// service-role capture ran (or never ran) without changing its behavior.
vi.mock("@/lib/prep/mistakes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prep/mistakes")>();
  return { captureReadingMistakes: vi.fn(actual.captureReadingMistakes) };
});

const supabaseState: {
  userId: string | null;
  // Cookie-jar identity served by getSession(): kept distinct from the
  // verified userId so a test can simulate a tampered/stale session cookie.
  sessionUserId: string | null;
  getUserError: { message: string } | null;
  questions: Array<{ id: string; correct_answer: string; explanation?: string }>;
  insertedAttempts: Array<Record<string, unknown>>;
  sessionInsertError: { message: string } | null;
  serviceInsertedAttempts: Array<Record<string, unknown>>;
  serviceInsertError: { message: string } | null;
  serviceClientInstantiations: number;
  parentRow: Record<string, unknown> | null;
  childRows: Record<string, Record<string, unknown>>;
  passageProfile: string | null;
  prepEnabled: boolean;
  prepMistakes: Array<Record<string, any>>;
  mistakeError: { message: string } | null;
} = {
  userId: null,
  sessionUserId: null,
  getUserError: null,
  questions: [],
  insertedAttempts: [],
  sessionInsertError: null,
  serviceInsertedAttempts: [],
  serviceInsertError: null,
  serviceClientInstantiations: 0,
  parentRow: null,
  childRows: {},
  passageProfile: null,
  prepEnabled: true,
  prepMistakes: [],
  mistakeError: null,
};

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => {
    const singleData: Record<string, unknown> = {
      reading_articles: { language: "en", raz_level: "M", passage_profile: supabaseState.passageProfile },
      children: { id: supabaseState.userId, reading_level_en: "L3", reading_level_en_max: null, prep_enabled: supabaseState.prepEnabled },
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
            session: supabaseState.sessionUserId
              ? { user: { id: supabaseState.sessionUserId } }
              : null,
          },
        }),
        getUser: async () => {
          if (supabaseState.getUserError) {
            return { data: { user: null }, error: supabaseState.getUserError };
          }
          return {
            data: { user: supabaseState.userId ? { id: supabaseState.userId } : null },
            error: null,
          };
        },
      },
      from: (table: string) => makeChain(table),
    };
  },
  // Trusted server path for parent submissions and Prep mistake capture.
  // Separate capture array so a test can assert the attempt went through the
  // service client, not the session client (the RLS policy would deny a
  // parent INSERT). prep_mistakes is modeled with its defaults and the
  // (child_id, domain, item_ref_id) uniqueness.
  createServiceRoleClient: async () => {
    supabaseState.serviceClientInstantiations += 1;
    return {
    from: (table: string) => {
      if (table === "prep_mistakes") {
        const filters: Array<(row: Record<string, any>) => boolean> = [];
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = (col: string, value: unknown) => {
          filters.push((row) => row[col] === value);
          return chain;
        };
        chain.in = (col: string, values: unknown[]) => {
          filters.push((row) => values.includes(row[col]));
          return chain;
        };
        chain.update = (values: Record<string, unknown>) => ({
          eq: (col: string, value: unknown) => {
            if (supabaseState.mistakeError) {
              return Promise.resolve({ error: supabaseState.mistakeError });
            }
            supabaseState.prepMistakes
              .filter((row) => filters.every((f) => f(row)) && row[col] === value)
              .forEach((row) => Object.assign(row, values));
            return Promise.resolve({ error: null });
          },
        });
        chain.insert = (payload: Record<string, unknown>) => {
          if (supabaseState.mistakeError) {
            return Promise.resolve({ error: supabaseState.mistakeError });
          }
          // Column defaults from 071, so tests read the stored shape.
          supabaseState.prepMistakes.push({
            id: `mistake-${supabaseState.prepMistakes.length + 1}`,
            root_cause: "unclassified",
            status: "active",
            review_streak: 0,
            custom_snapshot: null,
            ...payload,
          });
          return Promise.resolve({ error: null });
        };
        chain.then = (resolve: (v: unknown) => unknown) =>
          Promise.resolve({
            data: supabaseState.prepMistakes.filter((row) => filters.every((f) => f(row))),
            error: supabaseState.mistakeError,
          }).then(resolve);
        return chain;
      }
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
    };
  },
}));

import { POST } from "@/app/api/reading/quiz/submit/route";
import { captureReadingMistakes } from "@/lib/prep/mistakes";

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
  supabaseState.sessionUserId = "child-A";
  supabaseState.getUserError = null;
  supabaseState.questions = [
    { id: "q1", correct_answer: "A", explanation: "because" },
    { id: "q2", correct_answer: "B" },
  ];
  supabaseState.insertedAttempts.length = 0;
  supabaseState.sessionInsertError = null;
  supabaseState.serviceInsertedAttempts.length = 0;
  supabaseState.serviceInsertError = null;
  supabaseState.serviceClientInstantiations = 0;
  supabaseState.parentRow = null;
  supabaseState.childRows = {};
  supabaseState.passageProfile = null;
  supabaseState.prepEnabled = true;
  supabaseState.prepMistakes.length = 0;
  supabaseState.mistakeError = null;
  vi.mocked(captureReadingMistakes).mockClear();
});

describe("quiz submit ownership (risk: auth)", () => {
  it("rejects unauthenticated submission with 401", async () => {
    supabaseState.userId = null;
    const res = await post({ childId: "child-A", articleId: "art-1", answers: [] });
    expect(res.status).toBe(401);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
  });

  // Identity regression (reviewer probe): a tampered/stale session cookie
  // makes getSession() return an authenticated user, but getUser() — the only
  // server-verified identity source — errors. The route must 401 before any
  // ownership lookup, grading, service-role client instantiation, attempt
  // insert, or Mistake Vault capture.
  it("ADV(auth): a tampered session cookie with failing getUser() is 401 and reaches nothing", async () => {
    // The cookie jar still claims a session user, but server-side
    // verification rejects it.
    supabaseState.sessionUserId = "child-A";
    supabaseState.userId = null;
    supabaseState.getUserError = { message: "Invalid JWT" };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "A" }],
      timeSpentSeconds: 30,
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
    // Zero privileged side-effects: no service-role client was ever built,
    // nothing was written, no capture ran.
    expect(supabaseState.serviceClientInstantiations).toBe(0);
    expect(supabaseState.insertedAttempts).toHaveLength(0);
    expect(supabaseState.serviceInsertedAttempts).toHaveLength(0);
    expect(captureReadingMistakes).not.toHaveBeenCalled();
    expect(supabaseState.prepMistakes).toHaveLength(0);
  });

  it("a verified user whose id matches childId submits successfully as before", async () => {
    supabaseState.passageProfile = "ssat_passage";

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [
        { questionId: "q1", selectedLabel: "A" },
        { questionId: "q2", selectedLabel: "B" },
      ],
      timeSpentSeconds: 30,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.score).toBe(2);
    // Verified child self-submit: session-client attempt insert, no
    // service-role client needed, capture path still armed for wrong answers.
    expect(supabaseState.insertedAttempts).toHaveLength(1);
    expect(supabaseState.insertedAttempts[0].child_id).toBe("child-A");
    expect(supabaseState.serviceClientInstantiations).toBe(0);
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

describe("Prep Mistake Vault capture (SCEN-VAULT-03)", () => {
  it("a wrong answer on an exam-profile passage stores one mistake per missed question", async () => {
    supabaseState.passageProfile = "ssat_passage";

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [
        { questionId: "q1", selectedLabel: "B" }, // wrong; key is A
        { questionId: "q2", selectedLabel: "B" }, // correct
      ],
      timeSpentSeconds: 30,
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prepMistakes).toEqual({ status: "captured", count: 1 });
    expect(supabaseState.prepMistakes).toHaveLength(1);
    expect(supabaseState.prepMistakes[0]).toMatchObject({
      child_id: "child-A",
      domain: "reading",
      item_ref_id: "q1",
      source: "auto_drill",
      root_cause: "unclassified",
      status: "active",
      review_streak: 0,
    });
  });

  it("a forged question id on an exam passage never mints a vault entry", async () => {
    supabaseState.passageProfile = "toefl_passage";

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "not-a-real-question", selectedLabel: "A" }],
    });

    expect(res.status).toBe(200);
    // Graded incorrect for scoring, but it references no real question.
    expect((await res.json()).prepMistakes).toBeUndefined();
    expect(supabaseState.prepMistakes).toHaveLength(0);
  });

  it("correct answers on an exam-profile passage capture nothing", async () => {
    supabaseState.passageProfile = "toefl_passage";

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [
        { questionId: "q1", selectedLabel: "A" },
        { questionId: "q2", selectedLabel: "B" },
      ],
    });

    expect(res.status).toBe(200);
    expect((await res.json()).prepMistakes).toBeUndefined();
    expect(supabaseState.prepMistakes).toHaveLength(0);
  });

  it("a general_ib article never captures mistakes, wrong answers included", async () => {
    supabaseState.passageProfile = "general_ib";

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    expect((await res.json()).prepMistakes).toBeUndefined();
    expect(supabaseState.prepMistakes).toHaveLength(0);
  });

  it("an article without a stored profile reads as general_ib and captures nothing", async () => {
    // passageProfile stays null, like a pre-migration row before the default applies.
    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    expect(supabaseState.prepMistakes).toHaveLength(0);
  });

  it("a child with Prep disabled captures nothing on an exam passage", async () => {
    supabaseState.passageProfile = "ssat_passage";
    supabaseState.prepEnabled = false;

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    // design.md: no Prep query or entry may run for a prep_enabled = false child.
    expect((await res.json()).prepMistakes).toBeUndefined();
    expect(supabaseState.prepMistakes).toHaveLength(0);
    // The quiz attempt itself is unaffected.
    expect(supabaseState.insertedAttempts).toHaveLength(1);
  });

  it("a parent submission never mutates the Mistake Vault, even for a wrong exam answer", async () => {
    supabaseState.userId = "parent-1";
    supabaseState.parentRow = { id: "parent-1" };
    supabaseState.childRows = { "child-A": { id: "child-A", parent_id: "parent-1", prep_enabled: true } };
    supabaseState.passageProfile = "ssat_passage";
    supabaseState.prepMistakes.push({
      id: "mistake-existing",
      child_id: "child-A",
      domain: "reading",
      item_ref_id: "q1",
      root_cause: "unclassified",
      status: "mastered",
      review_streak: 3,
      next_review_at: "2027-01-01T00:00:00.000Z",
      source: "auto_drill",
      custom_snapshot: null,
    });

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    // The attempt is stored through the trusted client as before, but review
    // state is parent-proof (SCEN-SESS-19 / PREP1-1): no capture ran.
    expect(supabaseState.serviceInsertedAttempts).toHaveLength(1);
    expect((await res.json()).prepMistakes).toBeUndefined();
    expect(supabaseState.prepMistakes[0]).toMatchObject({
      id: "mistake-existing",
      status: "mastered",
      review_streak: 3,
      next_review_at: "2027-01-01T00:00:00.000Z",
    });
  });

  it("a repeat miss re-opens a mastered entry and keeps its root cause", async () => {
    supabaseState.passageProfile = "ssat_passage";
    supabaseState.prepMistakes.push({
      id: "mistake-existing",
      child_id: "child-A",
      domain: "reading",
      item_ref_id: "q1",
      root_cause: "careless",
      status: "mastered",
      review_streak: 3,
      next_review_at: "2026-01-01T00:00:00.000Z",
      source: "auto_drill",
      custom_snapshot: null,
    });

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    expect(supabaseState.prepMistakes).toHaveLength(1);
    const entry = supabaseState.prepMistakes[0];
    expect(entry.id).toBe("mistake-existing");
    expect(entry.root_cause).toBe("careless");
    expect(entry.status).toBe("active");
    expect(entry.review_streak).toBe(0);
    expect(Date.parse(entry.next_review_at)).toBeGreaterThan(Date.parse("2026-01-01T00:00:00.000Z"));
  });

  it("a capture failure is surfaced in the response and never fails the stored attempt", async () => {
    supabaseState.passageProfile = "ssat_passage";
    supabaseState.mistakeError = { message: "prep_mistakes unavailable" };

    const res = await post({
      childId: "child-A",
      articleId: "art-1",
      answers: [{ questionId: "q1", selectedLabel: "B" }],
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.score).toBe(0);
    expect(body.prepMistakes.status).toBe("failed");
    expect(body.prepMistakes.reason).toContain("prep_mistakes unavailable");
    // The quiz attempt itself was stored before capture ran.
    expect(supabaseState.insertedAttempts).toHaveLength(1);
  });
});
