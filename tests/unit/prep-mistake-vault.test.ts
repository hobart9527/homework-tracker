/**
 * Mistake Vault: capture through session completion, root-cause taxonomy, and
 * the due review queue.
 *
 * The capture rules themselves live in the database (complete_prep_session,
 * 073); these tests drive the TypeScript seam (src/lib/prep/session.ts,
 * src/lib/prep/mistakes.ts) against fakes that implement the frozen RPC
 * contract, so the behavior under test is the orchestration and queue logic,
 * not a re-implementation of SQL.
 */
import { describe, expect, it, vi } from "vitest";
import {
  captureReadingMistakes,
  filterDueMistakes,
  isMistakeDue,
  isMistakeRootCause,
  listDueMistakes,
  reclassifyMistake,
  MISTAKE_ROOT_CAUSES,
} from "@/lib/prep/mistakes";
import { completePrepSession } from "@/lib/prep/session";

// ---------------------------------------------------------------------------
// In-memory PostgREST/RPC fake
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

function makeFakeSupabase(
  tables: Record<string, Row[]>,
  rpcHandler?: (name: string, args: any) => Promise<{ data: any; error: { message: string } | null }>,
  options?: {
    // Runs before each inserted row is stored; returning an error aborts the
    // insert, which models the unique index on prep_mistakes.
    onInsertRow?: (table: string, row: Row, rows: Row[]) => { message: string; code?: string } | null;
  }
) {
  function from(table: string) {
    const rows = (tables[table] ??= []);
    const filters: Array<(r: Row) => boolean> = [];
    let op: { kind: "insert"; rows: Row[] } | { kind: "update"; values: Row } | null = null;
    let limitN: number | null = null;
    let orderBy: { col: string; ascending: boolean } | null = null;

    const exec = () => {
      if (op?.kind === "insert") {
        if (options?.onInsertRow) {
          for (const row of op.rows) {
            const error = options.onInsertRow(table, row, rows);
            if (error) return { data: null, error };
          }
        }
        const inserted = op.rows.map((r, i) => ({ id: r.id ?? `${table}-${rows.length + i + 1}`, ...r }));
        rows.push(...inserted);
        return { data: inserted, error: null };
      }
      let matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op?.kind === "update") {
        const values = op.values;
        matched.forEach((r) => Object.assign(r, values));
        return { data: matched.map((r) => ({ ...r })), error: null };
      }
      if (orderBy) {
        const { col, ascending } = orderBy;
        matched = [...matched].sort((a, b) => {
          const av = new Date(a[col]).getTime();
          const bv = new Date(b[col]).getTime();
          return ascending ? av - bv : bv - av;
        });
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
      in: (c: string, values: unknown[]) => {
        filters.push((r) => values.includes(r[c]));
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
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderBy = { col, ascending: opts?.ascending !== false };
        return qb;
      },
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
        return {
          data: data?.[0] ?? null,
          error: error ?? (data?.[0] ? null : { message: "no rows" }),
        };
      },
      then: (resolve: any, reject: any) => Promise.resolve(exec()).then(resolve, reject),
    };
    return qb;
  }

  return { from, rpc: rpcHandler ?? (async () => ({ data: null, error: { message: "no rpc handler" } })) };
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
      // Pre-validate everything first: the real routine is transactional, so
      // a failure anywhere leaves no partial attempts or mistakes behind.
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
        if (!card) {
          return { data: null, error: { message: `PREP_CARD_NOT_FOUND:${u.cardId}` } };
        }
        if (card.srs_state?.revision !== u.expectedRevision) {
          return { data: null, error: { message: `PREP_SRS_CONFLICT:${u.cardId}` } };
        }
      }

      completedHere = true;
      for (const { a, key } of graded) {
        const isCorrect =
          a.actionState !== "skipped" && a.selectedAnswer != null && a.selectedAnswer === key;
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
        const existingMistake = db.mistakes.find(
          (m) => m.child_id === args.p_child_id && m.domain === a.domain && m.item_ref_id === a.itemRefId
        );
        if (!isCorrect) {
          if (existingMistake) {
            existingMistake.status = "active";
            existingMistake.review_streak = 0;
            existingMistake.next_review_at = new Date().toISOString();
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
        } else if (a.actionState === "flagged_guess" && !existingMistake) {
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
      },
      error: null,
    };
  };
}

/** Contract-faithful fake of prep_reclassify_mistake (071). */
function makeReclassifyFake(
  db: { mistakes: Row[] },
  auth: { userId: string; parentChildIds?: string[] }
) {
  return async (name: string, args: any) => {
    if (name !== "prep_reclassify_mistake") {
      return { data: null, error: { message: `unknown rpc ${name}` } };
    }
    if (args.p_root_cause != null && !isMistakeRootCause(args.p_root_cause)) {
      return { data: null, error: { message: "PREP_INPUT_INVALID: p_root_cause is not a supported root cause" } };
    }
    if (args.p_status != null && !["active", "mastered"].includes(args.p_status)) {
      return { data: null, error: { message: "PREP_INPUT_INVALID: p_status must be active or mastered" } };
    }
    const row = db.mistakes.find((m) => m.id === args.p_mistake_id);
    const isChildOwner = !!row && row.child_id === auth.userId;
    const isHouseholdParent = !!row && (auth.parentChildIds ?? []).includes(row.child_id);
    if (args.p_status != null && !isChildOwner) {
      return { data: null, error: { message: "PREP_FORBIDDEN: only the owning child can change review status" } };
    }
    if (!row || (!isChildOwner && !isHouseholdParent)) {
      return { data: null, error: { message: "PREP_FORBIDDEN: only the owning child or household parent can reclassify a mistake" } };
    }
    if (args.p_root_cause != null) row.root_cause = args.p_root_cause;
    if (args.p_status != null) row.status = args.p_status;
    return { data: { ...row }, error: null };
  };
}

function makeCompletionDb() {
  return {
    sessions: [
      { id: "s-1", child_id: "child-1", session_mode: "daily_mix", prep_track: "ssat", started_at: new Date().toISOString(), completed_at: null, duration_seconds: null, items_completed: 0, checkin_status: null, check_in_id: null },
    ],
    verbalItems: [
      { id: "v-syn-1", item_type: "synonym", status: "published", parent_id: null, correct_answer: "B" },
      { id: "v-ana-1", item_type: "analogy", status: "published", parent_id: null, correct_answer: "A" },
    ],
    readingQuestions: [
      { id: "r-q-1", article_id: "art-1", correct_answer: "C" },
    ],
    readingArticles: [{ id: "art-1", status: "published" }],
    attempts: [] as Row[],
    mistakes: [] as Row[],
    vocabCards: [] as Row[],
  };
}

// ---------------------------------------------------------------------------
// Automatic mistake capture (SCEN-VAULT-01/02/03/04/18)
// ---------------------------------------------------------------------------

describe("Mistake Vault capture through session completion", () => {
  it("SCEN-VAULT-01: a wrong synonym answer creates a vault entry linked to the item and attempt", async () => {
    const db = makeCompletionDb();
    const supabase = makeFakeSupabase(db as any, makeCompletePrepSessionFake(db));

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 120,
      answers: [
        { itemRefId: "v-syn-1", domain: "verbal_synonym", selectedAnswer: "A", actionState: "answered", timeSpentMs: 5000 },
      ],
    });

    expect(outcome.ok).toBe(true);
    const entry = db.mistakes.find((m) => m.item_ref_id === "v-syn-1");
    expect(entry).toBeDefined();
    expect(entry.child_id).toBe("child-1");
    expect(entry.domain).toBe("verbal_synonym");
    // Linked to the attempt's item and answer trail.
    const attempt = db.attempts.find((t) => t.item_ref_id === "v-syn-1");
    expect(attempt).toBeDefined();
    expect(attempt.is_correct).toBe(false);
    expect(attempt.session_id).toBe("s-1");
  });

  it("SCEN-VAULT-02: a skipped item creates a vault entry with the skipped attempt", async () => {
    const db = makeCompletionDb();
    const supabase = makeFakeSupabase(db as any, makeCompletePrepSessionFake(db));

    await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: [
        { itemRefId: "v-ana-1", domain: "verbal_analogy", selectedAnswer: null, actionState: "skipped", timeSpentMs: 0 },
      ],
    });

    const entry = db.mistakes.find((m) => m.item_ref_id === "v-ana-1");
    expect(entry).toBeDefined();
    const attempt = db.attempts.find((t) => t.item_ref_id === "v-ana-1");
    expect(attempt.action_state).toBe("skipped");
    expect(attempt.selected_answer).toBeNull();
  });

  it("SCEN-VAULT-03: a wrong reading answer creates a vault entry for that question", async () => {
    const db = makeCompletionDb();
    const supabase = makeFakeSupabase(db as any, makeCompletePrepSessionFake(db));

    await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 90,
      answers: [
        { itemRefId: "r-q-1", domain: "reading", selectedAnswer: "A", actionState: "answered", timeSpentMs: 8000 },
      ],
    });

    const entry = db.mistakes.find((m) => m.item_ref_id === "r-q-1");
    expect(entry).toBeDefined();
    expect(entry.domain).toBe("reading");
  });

  it("SCEN-VAULT-18: a correct flagged guess is captured as review evidence", async () => {
    const db = makeCompletionDb();
    const supabase = makeFakeSupabase(db as any, makeCompletePrepSessionFake(db));

    const outcome = await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 45,
      answers: [
        { itemRefId: "v-syn-1", domain: "verbal_synonym", selectedAnswer: "B", actionState: "flagged_guess", timeSpentMs: 3000 },
      ],
    });

    expect(outcome.ok && outcome.result.correct).toBe(1);
    const entry = db.mistakes.find((m) => m.item_ref_id === "v-syn-1");
    expect(entry).toBeDefined();
    expect(entry.status).toBe("active");
  });

  it("SCEN-VAULT-04: a captured mistake defaults to unclassified", async () => {
    const db = makeCompletionDb();
    const supabase = makeFakeSupabase(db as any, makeCompletePrepSessionFake(db));

    await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 30,
      answers: [
        { itemRefId: "v-syn-1", domain: "verbal_synonym", selectedAnswer: "D", actionState: "answered", timeSpentMs: 1000 },
      ],
    });

    expect(db.mistakes[0].root_cause).toBe("unclassified");
  });
});

// ---------------------------------------------------------------------------
// Root-cause taxonomy (SCEN-VAULT-05/06)
// ---------------------------------------------------------------------------

describe("Root-cause taxonomy", () => {
  const baseMistake = {
    id: "m-1",
    child_id: "child-1",
    domain: "verbal_synonym",
    item_ref_id: "v-syn-1",
    custom_snapshot: null,
    root_cause: "unclassified",
    status: "active",
    next_review_at: new Date(Date.now() + 86_400_000).toISOString(),
    review_streak: 0,
    source: "auto_drill",
    created_at: new Date().toISOString(),
  };

  it("SCEN-VAULT-05: a child reclassifies the root cause and the new value is stored", async () => {
    const db = { mistakes: [{ ...baseMistake }] };
    const supabase = makeFakeSupabase(db as any, makeReclassifyFake(db, { userId: "child-1" }));

    const result = await reclassifyMistake(supabase, { mistakeId: "m-1", rootCause: "unknown_vocab" });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mistake.root_cause).toBe("unknown_vocab");
    expect(db.mistakes[0].root_cause).toBe("unknown_vocab");
  });

  it("SCEN-VAULT-05: a household parent reclassifies the root cause", async () => {
    const db = { mistakes: [{ ...baseMistake }] };
    const supabase = makeFakeSupabase(db as any, makeReclassifyFake(db, { userId: "parent-1", parentChildIds: ["child-1"] }));

    const result = await reclassifyMistake(supabase, { mistakeId: "m-1", rootCause: "careless" });

    expect(result.ok).toBe(true);
    expect(db.mistakes[0].root_cause).toBe("careless");
  });

  it("SCEN-VAULT-06: an invalid root cause is rejected before the RPC and the stored value is kept", async () => {
    const db = { mistakes: [{ ...baseMistake }] };
    const rpc = vi.fn(makeReclassifyFake(db, { userId: "child-1" }));
    const supabase = makeFakeSupabase(db as any, rpc);

    const result = await reclassifyMistake(supabase, { mistakeId: "m-1", rootCause: "not_a_cause" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
    expect(db.mistakes[0].root_cause).toBe("unclassified");
  });

  it("SCEN-VAULT-06: a database-side invalid root cause maps to a 400 and keeps the row", async () => {
    const db = { mistakes: [{ ...baseMistake }] };
    // Bypass the TS whitelist by passing through `any`.
    const supabase = makeFakeSupabase(db as any, makeReclassifyFake(db, { userId: "child-1" }));

    const result = await reclassifyMistake(supabase, { mistakeId: "m-1", rootCause: "bogus" as any, });

    expect(result.ok).toBe(false);
    expect(db.mistakes[0].root_cause).toBe("unclassified");
  });

  it("reclassifying a missing or foreign entry surfaces an explicit error, not success", async () => {
    const db = { mistakes: [{ ...baseMistake }] };
    const supabase = makeFakeSupabase(db as any, makeReclassifyFake(db, { userId: "child-2" }));

    const result = await reclassifyMistake(supabase, { mistakeId: "m-1", rootCause: "careless" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Review queue and re-drilling (SCEN-VAULT-07/08/09)
// ---------------------------------------------------------------------------

describe("Review queue eligibility", () => {
  const NOW = new Date("2026-03-10T12:00:00.000Z");

  function entry(overrides: Partial<Row>): Row {
    return {
      id: "m-x",
      child_id: "child-1",
      domain: "reading",
      item_ref_id: "r-q-1",
      custom_snapshot: null,
      root_cause: "unclassified",
      status: "active",
      next_review_at: new Date(NOW.getTime() - 1000).toISOString(),
      review_streak: 0,
      source: "auto_drill",
      created_at: new Date(NOW.getTime() - 86_400_000).toISOString(),
      ...overrides,
    };
  }

  it("SCEN-VAULT-07: an active entry past its review time is due for the next daily mix", async () => {
    const db = { prep_mistakes: [entry({ id: "m-due" }), entry({ id: "m-future", next_review_at: new Date(NOW.getTime() + 86_400_000).toISOString() })] };
    const supabase = makeFakeSupabase(db as any);

    const result = await listDueMistakes(supabase, "child-1", NOW);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entries.map((e) => e.id)).toEqual(["m-due"]);
    }
  });

  it("SCEN-VAULT-08: a mastered entry is excluded from the due queue even when its review time passed", async () => {
    const db = { prep_mistakes: [entry({ id: "m-mastered", status: "mastered", review_streak: 3 })] };
    const supabase = makeFakeSupabase(db as any);

    const result = await listDueMistakes(supabase, "child-1", NOW);

    expect(result.ok && result.entries.length === 0).toBe(true);
    expect(filterDueMistakes(db.prep_mistakes, NOW)).toEqual([]);
    expect(isMistakeDue(db.prep_mistakes[0], NOW)).toBe(false);
  });

  it("SCEN-VAULT-08: marking an entry mastered removes it from the due queue", async () => {
    const mistakes = [entry({ id: "m-1" })];
    const db = { prep_mistakes: mistakes, mistakes };
    const supabase = makeFakeSupabase(db as any, makeReclassifyFake({ mistakes }, { userId: "child-1" }));

    expect((await listDueMistakes(supabase, "child-1", NOW)).ok).toBe(true);
    const before = await listDueMistakes(supabase, "child-1", NOW);
    expect(before.ok && before.entries.length === 1).toBe(true);

    const reclassified = await reclassifyMistake(supabase, { mistakeId: "m-1", status: "mastered" });
    expect(reclassified.ok).toBe(true);

    const after = await listDueMistakes(supabase, "child-1", NOW);
    expect(after.ok && after.entries.length === 0).toBe(true);
  });

  it("SCEN-VAULT-09: a failed review keeps the entry active and reschedules it due now", async () => {
    const db = makeCompletionDb();
    db.mistakes.push({
      id: "m-1",
      child_id: "child-1",
      domain: "verbal_synonym",
      item_ref_id: "v-syn-1",
      custom_snapshot: null,
      root_cause: "unknown_vocab",
      status: "active",
      next_review_at: new Date(Date.now() + 86_400_000).toISOString(),
      review_streak: 2,
      source: "auto_drill",
      created_at: new Date().toISOString(),
    });
    const tables = { ...db, prep_mistakes: db.mistakes };
    const supabase = makeFakeSupabase(tables as any, makeCompletePrepSessionFake(db));

    // The child fails the re-drill of the linked item.
    await completePrepSession({
      rpcClient: supabase,
      cardClient: supabase,
      sessionId: "s-1",
      childId: "child-1",
      durationSeconds: 60,
      answers: [
        { itemRefId: "v-syn-1", domain: "verbal_synonym", selectedAnswer: "A", actionState: "answered", timeSpentMs: 2000 },
      ],
    });

    const entry = db.mistakes[0];
    expect(entry.status).toBe("active");
    expect(entry.review_streak).toBe(0);
    // Scheduled again, due now — eligible for the next daily mix.
    expect(isMistakeDue(entry, new Date())).toBe(true);
    const due = await listDueMistakes(supabase, "child-1", new Date());
    expect(due.ok && due.entries.map((e) => e.id)).toEqual(["m-1"]);
    // The existing root cause survives the re-queue.
    expect(entry.root_cause).toBe("unknown_vocab");
  });
});

// ---------------------------------------------------------------------------
// Route-level: PATCH /api/prep/mistakes validation (SCEN-VAULT-06 at the API)
// ---------------------------------------------------------------------------

const createClientMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: vi.fn(),
}));

import { PATCH } from "@/app/api/prep/mistakes/route";

describe("PATCH /api/prep/mistakes", () => {
  it("SCEN-VAULT-06: rejects an unsupported root cause with 400 and never calls the RPC", async () => {
    const rpc = vi.fn();
    createClientMock.mockResolvedValue({
      auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: "child-1" } } } }) },
      from: vi.fn(),
      rpc,
    });

    const response = await PATCH(
      new Request("http://localhost/api/prep/mistakes", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mistakeId: "m-1", rootCause: "laziness" }),
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain("rootCause");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers", async () => {
    createClientMock.mockResolvedValue({
      auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) },
      from: vi.fn(),
      rpc: vi.fn(),
    });

    const response = await PATCH(
      new Request("http://localhost/api/prep/mistakes", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mistakeId: "m-1", rootCause: "careless" }),
      })
    );

    expect(response.status).toBe(401);
  });

  it("a parent cannot change review status through the API", async () => {
    const supabase = {
      auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: "parent-1" } } } }) },
      from: vi.fn((table: string) => {
        expect(table).toBe("parents");
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: { id: "parent-1" }, error: null }) }),
          }),
        };
      }),
      rpc: vi.fn(),
    };
    createClientMock.mockResolvedValue(supabase);

    const response = await PATCH(
      new Request("http://localhost/api/prep/mistakes", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mistakeId: "m-1", status: "mastered" }),
      })
    );

    expect(response.status).toBe(403);
    expect(supabase.rpc).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// captureReadingMistakes: the exam-reader capture seam (SCEN-VAULT-03)
// ---------------------------------------------------------------------------

describe("captureReadingMistakes", () => {
  const CHILD = "11111111-1111-4111-8111-111111111111";
  const Q1 = "66666666-6666-4666-8666-666666660001";
  const Q2 = "66666666-6666-4666-8666-666666660002";

  it("stores one auto_drill entry per missed question with the 071 defaults", async () => {
    const db = { prep_mistakes: [] as Row[] };
    const service = makeFakeSupabase(db);

    const result = await captureReadingMistakes(service, CHILD, [Q1, Q2]);

    expect(result).toEqual({ ok: true, captured: 2 });
    expect(db.prep_mistakes).toHaveLength(2);
    for (const row of db.prep_mistakes) {
      expect(row).toMatchObject({ child_id: CHILD, domain: "reading", source: "auto_drill" });
    }
    expect(db.prep_mistakes.map((row) => row.item_ref_id).sort()).toEqual([Q1, Q2].sort());
  });

  it("re-opens an existing entry and keeps its root cause, inserting the rest of the batch", async () => {
    const db = {
      prep_mistakes: [
        { id: "m-1", child_id: CHILD, domain: "reading", item_ref_id: Q1, root_cause: "inference_gap", status: "mastered", review_streak: 4, next_review_at: "2027-06-01T00:00:00.000Z", source: "auto_drill" },
      ] as Row[],
    };
    const service = makeFakeSupabase(db);

    const result = await captureReadingMistakes(service, CHILD, [Q1, Q2]);

    expect(result).toEqual({ ok: true, captured: 2 });
    expect(db.prep_mistakes).toHaveLength(2);
    const reopened = db.prep_mistakes.find((row) => row.id === "m-1");
    expect(reopened).toMatchObject({ root_cause: "inference_gap", status: "active", review_streak: 0 });
    expect(Date.parse(reopened.next_review_at)).toBeLessThan(Date.now() + 1000);
  });

  it("an empty miss list touches nothing", async () => {
    const db = { prep_mistakes: [] as Row[] };
    const result = await captureReadingMistakes(makeFakeSupabase(db), CHILD, []);
    expect(result).toEqual({ ok: true, captured: 0 });
    expect(db.prep_mistakes).toEqual([]);
  });

  it("a unique-key race on one item re-opens the winner and still captures the rest", async () => {
    const db = { prep_mistakes: [] as Row[] };
    // Model the race: the read sees an empty table; before the insert lands,
    // a concurrent capture stores q1, so the unique index rejects our insert.
    const service = makeFakeSupabase(db, undefined, {
      onInsertRow: (_table, payload) => {
        if (payload.item_ref_id !== Q1) return null;
        if (db.prep_mistakes.some((row) => row.item_ref_id === Q1)) return null;
        db.prep_mistakes.push({
          id: "raced",
          child_id: payload.child_id,
          domain: "reading",
          item_ref_id: Q1,
          root_cause: "careless",
          status: "mastered",
          review_streak: 2,
          next_review_at: "2027-01-01T00:00:00.000Z",
          source: "auto_drill",
        });
        return { message: 'duplicate key value violates unique constraint "uq_prep_mistakes_child_domain_item"', code: "23505" };
      },
    });

    const result = await captureReadingMistakes(service, CHILD, [Q1, Q2]);

    expect(result).toEqual({ ok: true, captured: 2 });
    // One row per item: the racer's entry is re-opened, q2 is inserted.
    expect(db.prep_mistakes).toHaveLength(2);
    const raced = db.prep_mistakes.find((row) => row.id === "raced");
    expect(raced).toMatchObject({ root_cause: "careless", status: "active", review_streak: 0 });
    expect(db.prep_mistakes.some((row) => row.item_ref_id === Q2)).toBe(true);
  });

  it("a non-conflict write failure is reported, not swallowed", async () => {
    const db = { prep_mistakes: [] as Row[] };
    const service = makeFakeSupabase(db, undefined, {
      onInsertRow: () => ({ message: "connection reset" }),
    });

    const result = await captureReadingMistakes(service, CHILD, [Q1]);

    expect(result).toEqual({ ok: false, error: "connection reset" });
  });
});
