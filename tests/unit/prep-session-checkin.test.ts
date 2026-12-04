/**
 * Prep Session completion route and the Auto Check-in seam.
 *
 * complete_prep_session (073) is faked against its frozen contract; the
 * behavior under test is the route/session/check-in orchestration: auth,
 * forging resistance, idempotent retries, UTC-day dedup, and explicit failure
 * surfacing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completePrepSession } from "@/lib/prep/session";
import {
  createPrepAutoCheckinServer,
  getUtcDayBounds,
  shouldAutoCompletePrep,
} from "@/lib/auto-checkins";
import type { SrsState } from "@/lib/prep/contracts";

// ---------------------------------------------------------------------------
// In-memory PostgREST/RPC fake
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

function makeFakeSupabase(
  tables: Record<string, Row[]>,
  rpcHandler?: (name: string, args: any) => Promise<{ data: any; error: { message: string; code?: string } | null }>,
  options?: { failInsertTables?: Set<string>; uniqueCheckIns?: boolean }
) {
  function from(table: string) {
    const rows = (tables[table] ??= []);
    const filters: Array<(r: Row) => boolean> = [];
    let op: { kind: "insert"; rows: Row[] } | { kind: "update"; values: Row } | null = null;
    let limitN: number | null = null;

    const exec = () => {
      if (op?.kind === "insert") {
        if (options?.failInsertTables?.has(table)) {
          return { data: null, error: { message: `${table} insert failed` } };
        }
        if (table === "check_ins" && options?.uniqueCheckIns !== false) {
          const day = (r: Row) => new Date(r.completed_at).toISOString().slice(0, 10);
          for (const nr of op.rows) {
            if (rows.some((r) => r.child_id === nr.child_id && r.homework_id === nr.homework_id && day(r) === day(nr))) {
              return {
                data: null,
                error: { message: 'duplicate key value violates unique constraint "uq_checkins_child_homework_day"', code: "23505" },
              };
            }
          }
        }
        const inserted = op.rows.map((r, i) => ({ id: r.id ?? `${table}-${rows.length + i + 1}`, ...r }));
        rows.push(...inserted);
        return { data: inserted.map((r) => ({ ...r })), error: null };
      }
      let matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op?.kind === "update") {
        const values = op.values;
        matched.forEach((r) => Object.assign(r, values));
        return { data: matched.map((r) => ({ ...r })), error: null };
      }
      if (limitN != null) matched = matched.slice(0, limitN);
      return { data: matched.map((r) => ({ ...r })), error: null };
    };

    const qb: any = {
      select: () => qb,
      eq: (c: string, v: unknown) => {
        filters.push((r) => r[c] === v);
        return qb;
      },
      lte: (c: string, v: string) => {
        filters.push((r) => new Date(r[c]).getTime() <= new Date(v).getTime());
        return qb;
      },
      lt: (c: string, v: string) => {
        filters.push((r) => new Date(r[c]).getTime() < new Date(v).getTime());
        return qb;
      },
      gte: (c: string, v: string) => {
        filters.push((r) => new Date(r[c]).getTime() >= new Date(v).getTime());
        return qb;
      },
      order: () => qb,
      limit: (n: number) => {
        limitN = n;
        return qb;
      },
      insert: (payload: Row | Row[]) => {
        op = { kind: "insert", rows: Array.isArray(payload) ? payload : [payload] };
        return qb;
      },
      update: (values: Row) => {
        op = { kind: "update", values };
        return qb;
      },
      maybeSingle: async () => {
        const { data, error } = exec();
        return { data: data?.[0] ?? null, error };
      },
      single: async () => {
        const { data, error } = exec();
        return { data: data?.[0] ?? null, error: error ?? (data?.[0] ? null : { message: "no rows" }) };
      },
      then: (resolve: any, reject: any) => Promise.resolve(exec()).then(resolve, reject),
    };
    return qb;
  }

  return {
    from,
    rpc: rpcHandler ?? (async () => ({ data: null, error: { message: "no rpc handler" } })),
  };
}

/** Contract-faithful fake of complete_prep_session (073). */
function makeCompletePrepSessionFake(db: {
  sessions: Row[];
  verbalItems: Row[];
  readingQuestions: Row[];
  readingArticles: Row[];
  attempts: Row[];
  mistakes: Row[];
  vocabCards: Row[];
}) {
  return async (name: string, args: any) => {
    if (name !== "complete_prep_session") {
      return { data: null, error: { message: `unknown rpc ${name}` } };
    }
    const session = db.sessions.find((s) => s.id === args.p_session_id);
    if (!session) {
      return { data: null, error: { message: `PREP_SESSION_NOT_FOUND:${args.p_session_id}` } };
    }
    if (session.child_id !== args.p_child_id) {
      return { data: null, error: { message: "PREP_SESSION_FORBIDDEN: session does not belong to p_child_id" } };
    }

    let completedHere = false;
    if (session.completed_at == null) {
      // Transactional contract: validate everything before mutating anything.
      const graded: Array<{ a: any; key: string }> = [];
      for (const a of args.p_answers) {
        let key: string | null = null;
        if (a.domain === "reading") {
          const q = db.readingQuestions.find((r) => r.id === a.itemRefId);
          const article = q && db.readingArticles.find((ar) => ar.id === q.article_id);
          if (q && article?.status === "published") key = q.correct_answer;
        } else {
          const item = db.verbalItems.find(
            (i) =>
              i.id === a.itemRefId &&
              i.status === "published" &&
              i.item_type === (a.domain === "verbal_synonym" ? "synonym" : "analogy")
          );
          if (item) key = item.correct_answer;
        }
        if (key == null) {
          return { data: null, error: { message: `PREP_ITEM_NOT_FOUND:${a.itemRefId}` } };
        }
        graded.push({ a, key });
      }
      for (const u of args.p_vocab_updates) {
        const card = db.vocabCards.find((c) => c.id === u.cardId && c.child_id === args.p_child_id);
        if (!card) return { data: null, error: { message: `PREP_CARD_NOT_FOUND:${u.cardId}` } };
        if (card.srs_state?.revision !== u.expectedRevision) {
          return { data: null, error: { message: `PREP_SRS_CONFLICT:${u.cardId}` } };
        }
      }

      completedHere = true;
      for (const { a, key } of graded) {
        const isCorrect = a.actionState !== "skipped" && a.selectedAnswer != null && a.selectedAnswer === key;
        const dup = db.attempts.some(
          (t) => t.session_id === session.id && t.domain === a.domain && t.item_ref_id === a.itemRefId
        );
        if (dup) continue;
        db.attempts.push({
          id: `att-${db.attempts.length + 1}`,
          session_id: session.id,
          child_id: args.p_child_id,
          domain: a.domain,
          item_ref_id: a.itemRefId,
          selected_answer: a.actionState === "skipped" ? null : a.selectedAnswer,
          is_correct: isCorrect,
          action_state: a.actionState,
          time_spent_ms: a.timeSpentMs,
        });
        if (!isCorrect || a.actionState === "flagged_guess") {
          const existing = db.mistakes.find(
            (m) => m.child_id === args.p_child_id && m.domain === a.domain && m.item_ref_id === a.itemRefId
          );
          if (existing) {
            if (!isCorrect) {
              existing.status = "active";
              existing.review_streak = 0;
              existing.next_review_at = new Date().toISOString();
            }
          } else {
            db.mistakes.push({
              id: `m-${db.mistakes.length + 1}`,
              child_id: args.p_child_id,
              domain: a.domain,
              item_ref_id: a.itemRefId,
              custom_snapshot: null,
              root_cause: "unclassified",
              status: "active",
              next_review_at: new Date().toISOString(),
              review_streak: 0,
              source: "auto_drill",
              created_at: new Date().toISOString(),
            });
          }
        }
      }
      for (const u of args.p_vocab_updates) {
        const card = db.vocabCards.find((c) => c.id === u.cardId);
        card.srs_state = { ...u.nextState, revision: u.expectedRevision + 1 };
      }
      session.completed_at = new Date().toISOString();
      session.duration_seconds = args.p_duration_seconds;
    }

    const attempts = db.attempts.filter((t) => t.session_id === session.id);
    const correct = attempts.filter((t) => t.is_correct).length;
    const skipped = attempts.filter((t) => t.action_state === "skipped").length;
    const incorrect = attempts.length - correct - skipped;
    // Per-attempt review array rebuilt from stored attempts (073, PREP5-1):
    // explanations come from the graded item rows, never the client payload.
    const items = attempts.map((t) => ({
      itemRefId: t.item_ref_id,
      domain: t.domain,
      isCorrect: t.is_correct,
      actionState: t.action_state,
      explanation:
        t.domain === "reading"
          ? (db.readingQuestions.find((q) => q.id === t.item_ref_id)?.explanation ?? null)
          : (db.verbalItems.find((i) => i.id === t.item_ref_id)?.explanation ?? null),
    }));
    return {
      data: {
        status: completedHere ? "completed" : "already_completed",
        sessionId: session.id,
        rawScore: correct,
        netScore: Math.round((correct - 0.25 * incorrect) * 100) / 100,
        correct,
        incorrect,
        skipped,
        attempts: attempts.length,
        vocabApplied: completedHere ? args.p_vocab_updates.length : 0,
        items,
      },
      error: null,
    };
  };
}

function makeDb() {
  return {
    prep_sessions: [
      { id: "s-1", child_id: "child-1", session_mode: "daily_mix", prep_track: "ssat", started_at: new Date().toISOString(), completed_at: null, duration_seconds: null, items_completed: 0, checkin_status: null, check_in_id: null },
    ],
    prep_vocab_cards: [] as Row[],
    prep_item_attempts: [] as Row[],
    prep_mistakes: [] as Row[],
    homeworks: [
      { id: "hw-prep", child_id: "child-1", type_name: "备考", point_value: 5, repeat_type: "daily", is_active: true, type_group_id: null, group: null },
    ],
    check_ins: [] as Row[],
    // Grading keys for the RPC fake.
    verbalItems: [{ id: "v-1", item_type: "synonym", status: "published", parent_id: null, correct_answer: "B", explanation: "lucid comes from lux (light)" }],
    readingQuestions: [] as Row[],
    readingArticles: [] as Row[],
  };
}

type Db = ReturnType<typeof makeDb>;

function makeRpcDb(db: Db) {
  return {
    sessions: db.prep_sessions,
    verbalItems: db.verbalItems,
    readingQuestions: db.readingQuestions,
    readingArticles: db.readingArticles,
    attempts: db.prep_item_attempts,
    mistakes: db.prep_mistakes,
    vocabCards: db.prep_vocab_cards,
  };
}

// ---------------------------------------------------------------------------
// Route wiring
// ---------------------------------------------------------------------------

const createClientMock = vi.hoisted(() => vi.fn());
const createServiceRoleClientMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: createServiceRoleClientMock,
}));

import { POST } from "@/app/api/prep/sessions/complete/route";

function wireRoute(db: Db, options?: { userId?: string | null; failInsertTables?: Set<string>; serviceTables?: Record<string, Row[]> }) {
  const rpc = vi.fn(makeCompletePrepSessionFake(makeRpcDb(db)));
  const childClient = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: options?.userId === null ? null : { user: { id: options?.userId ?? "child-1" } } },
      }),
    },
    ...makeFakeSupabase(db as unknown as Record<string, Row[]>, rpc, { failInsertTables: options?.failInsertTables }),
  };
  const serviceClient = makeFakeSupabase(
    (options?.serviceTables ?? db) as unknown as Record<string, Row[]>,
    rpc
  );
  createClientMock.mockResolvedValue(childClient);
  createServiceRoleClientMock.mockResolvedValue(serviceClient);
  return { rpc, childClient, serviceClient };
}

function completionRequest(body: unknown) {
  return new Request("http://localhost/api/prep/sessions/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  sessionId: "s-1",
  childId: "child-1",
  durationSeconds: 300,
  answers: [
    { itemRefId: "v-1", domain: "verbal_synonym", selectedAnswer: "B", actionState: "answered", timeSpentMs: 4000 },
  ],
};

describe("POST /api/prep/sessions/complete", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects unauthenticated callers with 401", async () => {
    const db = makeDb();
    wireRoute(db, { userId: null });

    const response = await POST(completionRequest(VALID_BODY));
    expect(response.status).toBe(401);
  });

  it("SCEN-SESS-19: a parent completion is rejected and the session stays unchanged", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db, { userId: "parent-1" });

    const response = await POST(completionRequest(VALID_BODY));

    expect(response.status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
    expect(db.prep_sessions[0].completed_at).toBeNull();
    expect(db.prep_item_attempts).toEqual([]);
    expect(db.check_ins).toEqual([]);
  });

  it("SCEN-SESS-11: a session the child cannot see is an explicit 404, not success", async () => {
    const db = makeDb();
    wireRoute(db);

    const response = await POST(completionRequest({ ...VALID_BODY, sessionId: "s-missing" }));

    expect(response.status).toBe(404);
    expect(db.prep_sessions[0].completed_at).toBeNull();
  });

  it("SCEN-SESS-04 + SCEN-SESS-07: completion grades on the server, creates the check-in, and links it", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db);

    const response = await POST(completionRequest(VALID_BODY));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("completed");
    expect(body.rawScore).toBe(1);
    expect(body.checkin.status).toBe("created");
    expect(body.checkin.homework_id).toBe("hw-prep");
    expect(rpc).toHaveBeenCalledWith(
      "complete_prep_session",
      expect.objectContaining({ p_session_id: "s-1", p_child_id: "child-1" })
    );
    // The session row records the seam outcome and links the Check-in.
    const session = db.prep_sessions[0];
    expect(session.checkin_status).toBe("created");
    expect(session.check_in_id).toBe(db.check_ins[0].id);
    expect(db.check_ins[0].child_id).toBe("child-1");
    expect(db.check_ins[0].homework_id).toBe("hw-prep");
  });

  it("SCEN-SESS-05: client-claimed correctness never reaches the RPC", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db);

    const response = await POST(
      completionRequest({
        ...VALID_BODY,
        answers: [
          {
            itemRefId: "v-1",
            domain: "verbal_synonym",
            selectedAnswer: "A", // wrong; the stored key is B
            actionState: "answered",
            timeSpentMs: 1000,
            isCorrect: true,
            correct: true,
            score: 100,
          },
        ],
      })
    );

    expect(response.status).toBe(200);
    const rpcAnswers = rpc.mock.calls[0][1].p_answers;
    expect(rpcAnswers).toHaveLength(1);
    expect(Object.keys(rpcAnswers[0]).sort()).toEqual(
      ["actionState", "domain", "itemRefId", "selectedAnswer", "timeSpentMs"].sort()
    );
    // Graded from the stored key: wrong despite the claimed correctness.
    const body = await response.json();
    expect(body.correct).toBe(0);
    expect(body.incorrect).toBe(1);
    expect(db.prep_mistakes).toHaveLength(1);
  });

  it("SCEN-SESS-06: a retried completion replays the summary and runs no second check-in", async () => {
    const db = makeDb();
    wireRoute(db);

    const first = await POST(completionRequest(VALID_BODY));
    expect(first.status).toBe(200);
    expect(db.check_ins).toHaveLength(1);

    const retry = await POST(completionRequest(VALID_BODY));
    const body = await retry.json();
    expect(body.status).toBe("already_completed");
    expect(body.checkin).toBeNull();
    expect(db.check_ins).toHaveLength(1);
    expect(db.prep_item_attempts).toHaveLength(1);
  });

  it("two concurrent completions of one session produce exactly one check-in", async () => {
    const db = makeDb();
    wireRoute(db);

    const [a, b] = await Promise.all([
      POST(completionRequest(VALID_BODY)),
      POST(completionRequest(VALID_BODY)),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 200]);
    const bodies = [await a.json(), await b.json()];
    expect(bodies.map((x) => x.status).sort()).toEqual(["already_completed", "completed"]);
    expect(db.check_ins).toHaveLength(1);
    expect(db.prep_item_attempts).toHaveLength(1);
  });

  it("SCEN-SESS-08: an existing check-in on the same UTC day is deduped, not duplicated", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T23:30:00.000Z"));
    const db = makeDb();
    // Second session of the same UTC day.
    db.prep_sessions.push({ id: "s-2", child_id: "child-1", session_mode: "section_block", prep_track: "ssat", started_at: new Date().toISOString(), completed_at: null, duration_seconds: null, items_completed: 0, checkin_status: null, check_in_id: null });
    wireRoute(db);

    const first = await POST(completionRequest(VALID_BODY));
    expect((await first.json()).checkin.status).toBe("created");
    expect(db.check_ins).toHaveLength(1);

    const second = await POST(completionRequest({ ...VALID_BODY, sessionId: "s-2" }));
    const body = await second.json();
    expect(body.status).toBe("completed");
    expect(body.checkin.status).toBe("deduped");
    expect(body.checkin.check_in_id).toBe(db.check_ins[0].id);
    expect(db.check_ins).toHaveLength(1);
    expect(db.prep_sessions[1].checkin_status).toBe("deduped");
  });

  it("SCEN-SESS-17: same UTC date but different household-local dates still dedups", async () => {
    // Household at UTC+8: 2026-03-10T20:00Z is local March 11 04:00, while
    // 2026-03-10T01:00Z is local March 10 09:00. Different local dates, one
    // UTC day — the second completion is deduped.
    const db = makeDb();
    db.check_ins.push({
      id: "ci-earlier",
      child_id: "child-1",
      homework_id: "hw-prep",
      completed_at: "2026-03-10T01:00:00.000Z",
    });
    wireRoute(db);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T20:00:00.000Z"));
    const response = await POST(completionRequest(VALID_BODY));
    const body = await response.json();

    expect(body.checkin.status).toBe("deduped");
    expect(db.check_ins).toHaveLength(1);
    vi.useRealTimers();
  });

  it("SCEN-SESS-09: no matching homework returns skipped and leaves the session completed", async () => {
    const db = makeDb();
    db.homeworks = [
      { id: "hw-math", child_id: "child-1", type_name: "数学", point_value: 5, repeat_type: "daily", is_active: true, type_group_id: null, group: null },
      { id: "hw-weekly-prep", child_id: "child-1", type_name: "SSAT", point_value: 5, repeat_type: "weekly", is_active: true, type_group_id: null, group: null },
      { id: "hw-inactive", child_id: "child-1", type_name: "备考", point_value: 5, repeat_type: "daily", is_active: false, type_group_id: null, group: null },
    ];
    wireRoute(db);

    const response = await POST(completionRequest(VALID_BODY));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("completed");
    expect(body.checkin.status).toBe("skipped");
    expect(db.prep_sessions[0].completed_at).not.toBeNull();
    expect(db.prep_sessions[0].checkin_status).toBe("skipped");
    expect(db.check_ins).toEqual([]);
  });

  it("SCEN-SESS-10: a failed check-in write does not lose the completed session", async () => {
    const db = makeDb();
    wireRoute(db, { failInsertTables: new Set(["check_ins"]) });

    const response = await POST(completionRequest(VALID_BODY));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("completed");
    expect(body.checkin.status).toBe("failed");
    expect(body.checkin.reason).toBeTruthy();
    expect(db.prep_sessions[0].completed_at).not.toBeNull();
    expect(db.prep_sessions[0].checkin_status).toBe("failed");
  });

  it("SCEN-SESS-11: a check-in state update that affects no row is an explicit error", async () => {
    const db = makeDb();
    // The service client sees no session row, so the outcome update is a no-op.
    wireRoute(db, { serviceTables: { prep_sessions: [] } });

    const response = await POST(completionRequest(VALID_BODY));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toContain("check-in state could not be recorded");
  });

  it("SCEN-SESS-04: vocabulary grades are accepted and only server-computed SRS state reaches the RPC", async () => {
    const db = makeDb();
    db.prep_vocab_cards.push({
      id: "card-1",
      child_id: "child-1",
      word: "abate",
      srs_state: {
        schemaVersion: 1, revision: 2, intervalDays: 3, ease: 2.5, reps: 2,
        lapses: 0, dueAt: new Date().toISOString(), lastReviewedAt: null,
      },
    });
    const { rpc } = wireRoute(db);

    const response = await POST(
      completionRequest({
        ...VALID_BODY,
        // Client-smuggled state is ignored; grading only reads cardId/result.
        vocabGrades: [{ cardId: "card-1", result: "known", nextState: { revision: 99 } }],
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.vocabApplied).toBe(1);
    const update = rpc.mock.calls[0][1].p_vocab_updates[0];
    expect(update.expectedRevision).toBe(2);
    // Server-computed nextState (revision + 1), never the client-supplied 99.
    expect(update.nextState.revision).toBe(3);
    // known → successful review: interval 3 → 8 (ease 2.5), reps 2 → 3.
    expect(update.nextState.intervalDays).toBe(8);
    expect(update.nextState.reps).toBe(3);
    expect(update.nextState.lastReviewedAt).not.toBeNull();
    expect(db.prep_vocab_cards[0].srs_state.revision).toBe(3);
  });

  it("an unknown grade triggers the failed-review transition with an in-session requeue", async () => {
    const db = makeDb();
    db.prep_vocab_cards.push({
      id: "card-1",
      child_id: "child-1",
      word: "abate",
      srs_state: {
        schemaVersion: 1, revision: 2, intervalDays: 3, ease: 2.5, reps: 2,
        lapses: 0, dueAt: new Date().toISOString(), lastReviewedAt: null,
      },
    });
    const { rpc } = wireRoute(db);

    const response = await POST(
      completionRequest({ ...VALID_BODY, vocabGrades: [{ cardId: "card-1", result: "unknown" }] })
    );

    expect(response.status).toBe(200);
    const update = rpc.mock.calls[0][1].p_vocab_updates[0];
    // unknown → failed review: interval collapses, ease drops, lapse counted,
    // and the card returns minutes (not days) ahead.
    expect(update.nextState.revision).toBe(3);
    expect(update.nextState.intervalDays).toBe(0);
    expect(update.nextState.ease).toBe(2.3);
    expect(update.nextState.reps).toBe(0);
    expect(update.nextState.lapses).toBe(1);
    const requeueMs = new Date(update.nextState.dueAt).getTime() - Date.now();
    expect(requeueMs).toBeGreaterThan(0);
    expect(requeueMs).toBeLessThanOrEqual(10 * 60 * 1000);
  });

  it("an empty vocabGrades array completes the session without vocab updates", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db);

    const response = await POST(completionRequest({ ...VALID_BODY, vocabGrades: [] }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("completed");
    expect(body.vocabApplied).toBe(0);
    expect(rpc.mock.calls[0][1].p_vocab_updates).toEqual([]);
  });

  it("rejects malformed answers with 400", async () => {
    const db = makeDb();
    wireRoute(db);

    const response = await POST(
      completionRequest({ ...VALID_BODY, answers: [{ itemRefId: "v-1", domain: "math", actionState: "answered" }] })
    );
    expect(response.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// PREP5-1: per-attempt explanations in the completion result
// ---------------------------------------------------------------------------

describe("complete_prep_session result items (PREP5-1)", () => {
  it("the completion result carries per-item isCorrect, actionState, and the stored explanation", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db);

    const response = await POST(
      completionRequest({
        ...VALID_BODY,
        answers: [
          { itemRefId: "v-1", domain: "verbal_synonym", selectedAnswer: "B", actionState: "answered", timeSpentMs: 21_000 },
        ],
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      itemRefId: "v-1",
      domain: "verbal_synonym",
      isCorrect: true,
      actionState: "answered",
      explanation: "lucid comes from lux (light)",
    });
  });

  it("a replay (already_completed) returns the same stored items array", async () => {
    const db = makeDb();
    const { rpc } = wireRoute(db);
    const payload = {
      ...VALID_BODY,
      answers: [
        { itemRefId: "v-1", domain: "verbal_synonym", selectedAnswer: "B", actionState: "answered", timeSpentMs: 21_000 },
      ],
    };

    const first = await POST(completionRequest(payload));
    const replay = await POST(completionRequest(payload));

    const firstBody = await first.json();
    const replayBody = await replay.json();
    expect(replayBody.status).toBe("already_completed");
    expect(replayBody.checkin).toBeNull();
    expect(replayBody.items).toEqual(firstBody.items);
  });

  it("an item without an explanation yields explanation: null, not a fabricated string", async () => {
    const db = makeDb();
    db.verbalItems = [{ id: "v-1", item_type: "synonym", status: "published", parent_id: null, correct_answer: "B" }];
    const { rpc } = wireRoute(db);

    const response = await POST(
      completionRequest({
        ...VALID_BODY,
        answers: [
          { itemRefId: "v-1", domain: "verbal_synonym", selectedAnswer: "A", actionState: "answered", timeSpentMs: 5_000 },
        ],
      })
    );

    const body = await response.json();
    expect(body.items[0].isCorrect).toBe(false);
    expect(body.items[0].explanation).toBeNull();
  });

  it("completePrepSession normalizes a missing items array to [] instead of crashing callers", async () => {
    const rpcClient = {
      rpc: vi.fn().mockResolvedValue({
        data: {
          status: "completed",
          sessionId: "s-1",
          rawScore: 0,
          netScore: 0,
          correct: 0,
          incorrect: 0,
          skipped: 0,
          attempts: 0,
          vocabApplied: 0,
          // pre-PREP5-1 RPC image: no items array
        },
        error: null,
      }),
    };
    const cardClient = { from: vi.fn() };

    const outcome = await completePrepSession({
      rpcClient,
      cardClient,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 30,
      answers: [],
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(Array.isArray(outcome.result.items)).toBe(true);
      expect(outcome.result.items).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Session lib: SRS updates and the conflict retry protocol
// ---------------------------------------------------------------------------

describe("completePrepSession vocabulary updates", () => {
  const srs: SrsState = {
    schemaVersion: 1,
    revision: 2,
    intervalDays: 3,
    ease: 2.5,
    reps: 2,
    lapses: 0,
    dueAt: new Date().toISOString(),
    lastReviewedAt: null,
  };

  function makeVocabDb() {
    const db = makeDb();
    db.prep_vocab_cards.push({ id: "card-1", child_id: "child-1", word: "abate", srs_state: { ...srs } });
    return db;
  }

  const advance = (current: SrsState): SrsState => ({
    ...current,
    intervalDays: current.intervalDays * 2,
    reps: current.reps + 1,
    dueAt: new Date(Date.now() + current.intervalDays * 2 * 86_400_000).toISOString(),
  });

  it("SCEN-SESS-04: server-computed SRS transitions are applied with the stored revision", async () => {
    const db = makeVocabDb();
    const supabase = makeFakeSupabase(db as unknown as Record<string, Row[]>, makeCompletePrepSessionFake(makeRpcDb(db)));
    const compute = vi.fn(advance);

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 120,
      answers: VALID_BODY.answers,
      vocabGrades: [{ cardId: "card-1", result: "known" }],
      computeVocabNextState: compute,
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.status).toBe("completed");
      expect(outcome.result.vocabApplied).toBe(1);
    }
    expect(compute).toHaveBeenCalledWith(expect.objectContaining({ revision: 2 }), "known", expect.any(Date));
    const card = db.prep_vocab_cards[0];
    expect(card.srs_state.revision).toBe(3);
    expect(card.srs_state.intervalDays).toBe(6);
  });

  it("a stale revision triggers a retry with freshly read card state", async () => {
    const db = makeVocabDb();
    const baseRpc = makeCompletePrepSessionFake(makeRpcDb(db));
    let calls = 0;
    const flakyRpc = vi.fn(async (name: string, args: any) => {
      calls += 1;
      if (calls === 1 && args.p_vocab_updates.length > 0) {
        // A concurrent review moved the card forward between read and write.
        db.prep_vocab_cards[0].srs_state.revision = 3;
      }
      return baseRpc(name, args);
    });
    const supabase = makeFakeSupabase(db as unknown as Record<string, Row[]>, flakyRpc);

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: VALID_BODY.answers,
      vocabGrades: [{ cardId: "card-1", result: "known" }],
      computeVocabNextState: advance,
    });

    expect(outcome.ok).toBe(true);
    expect(flakyRpc).toHaveBeenCalledTimes(2);
    // Second attempt used the re-read revision 3; the stored revision became 4.
    expect(flakyRpc.mock.calls[1][1].p_vocab_updates[0].expectedRevision).toBe(3);
    expect(db.prep_vocab_cards[0].srs_state.revision).toBe(4);
  });

  it("a persistent conflict returns 409 after the retry budget is exhausted", async () => {
    const db = makeVocabDb();
    const alwaysConflict = vi.fn(async () => ({ data: null, error: { message: "PREP_SRS_CONFLICT:card-1" } }));
    const supabase = makeFakeSupabase(db as unknown as Record<string, Row[]>, alwaysConflict);

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: VALID_BODY.answers,
      vocabGrades: [{ cardId: "card-1", result: "known" }],
      computeVocabNextState: advance,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.status).toBe(409);
    expect(alwaysConflict).toHaveBeenCalledTimes(3);
    // The conflict rolled back every attempt: the session stays incomplete.
    expect(db.prep_sessions[0].completed_at).toBeNull();
  });

  it("vocabulary grades without a transition provider fail explicitly", async () => {
    const db = makeVocabDb();
    const supabase = makeFakeSupabase(db as unknown as Record<string, Row[]>, makeCompletePrepSessionFake(makeRpcDb(db)));

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: VALID_BODY.answers,
      vocabGrades: [{ cardId: "card-1", result: "known" }],
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.status).toBe(409);
    expect(db.prep_sessions[0].completed_at).toBeNull();
  });

  it("a grade for an unknown or foreign card is rejected before grading", async () => {
    const db = makeVocabDb();
    const rpc = vi.fn(makeCompletePrepSessionFake(makeRpcDb(db)));
    const supabase = makeFakeSupabase(db as unknown as Record<string, Row[]>, rpc);

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: VALID_BODY.answers,
      vocabGrades: [{ cardId: "card-other", result: "known" }],
      computeVocabNextState: advance,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Auto Check-in seam (lib level)
// ---------------------------------------------------------------------------

describe("createPrepAutoCheckinServer", () => {
  function makeCheckinDb() {
    return {
      homeworks: [
        { id: "hw-prep", child_id: "child-1", type_name: "备考", point_value: 5, repeat_type: "daily", is_active: true, type_group_id: null, group: null },
      ],
      check_ins: [] as Row[],
    };
  }

  it("matches a daily habit homework by type name and creates the check-in", async () => {
    const db = makeCheckinDb();
    const supabase = makeFakeSupabase(db);

    const result = await createPrepAutoCheckinServer({
      supabase,
      childId: "child-1",
      sessionId: "s-1",
      rawScore: 3,
      netScore: 2.75,
      now: new Date("2026-03-10T12:00:00Z"),
    });

    expect(result.status).toBe("created");
    expect(result.homework_id).toBe("hw-prep");
    expect(db.check_ins).toHaveLength(1);
    expect(db.check_ins[0].note).toContain("s-1");
  });

  it("a unique-constraint race is re-read and reported as deduped", async () => {
    const db = makeCheckinDb();
    const real = makeFakeSupabase(db, undefined, { uniqueCheckIns: true });
    // The racer's row exists in the table, but the first lookup snapshot (taken
    // before the racer committed) sees an empty window. The insert then hits
    // the unique index, and the re-read finds the winner.
    db.check_ins.push({
      id: "ci-race",
      child_id: "child-1",
      homework_id: "hw-prep",
      completed_at: "2026-03-10T08:00:00.000Z",
    });
    let firstCheckinRead = true;
    const racing: any = {
      from: (table: string) => {
        if (table !== "check_ins" || !firstCheckinRead) return real.from(table);
        firstCheckinRead = false;
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                gte: () => ({
                  lt: () => ({ limit: async () => ({ data: [], error: null }) }),
                }),
              }),
            }),
          }),
        };
      },
    };

    const result = await createPrepAutoCheckinServer({
      supabase: racing,
      childId: "child-1",
      sessionId: "s-1",
      rawScore: 1,
      netScore: 1,
      now: new Date("2026-03-10T12:00:00Z"),
    });

    expect(result.status).toBe("deduped");
    expect(result.check_in_id).toBe("ci-race");
    // Exactly one row: the racer's.
    expect(db.check_ins).toHaveLength(1);
  });

  it("getUtcDayBounds brackets exactly one UTC day", () => {
    const { start, end } = getUtcDayBounds(new Date("2026-03-10T23:59:59.000Z"));
    expect(start).toBe("2026-03-10T00:00:00.000Z");
    expect(end).toBe("2026-03-11T00:00:00.000Z");
  });

  it("shouldAutoCompletePrep matches type or group names case-insensitively", () => {
    expect(shouldAutoCompletePrep({ type_name: "备考" })).toBe(true);
    expect(shouldAutoCompletePrep({ type_name: "ssat" })).toBe(true);
    expect(shouldAutoCompletePrep({ type_name: "Math", group: { name: "TOEFL" } })).toBe(true);
    expect(shouldAutoCompletePrep({ type_name: "数学" })).toBe(false);
    expect(shouldAutoCompletePrep({ type_name: null, group: null })).toBe(false);
  });
});
