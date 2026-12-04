/**
 * Quantitative grading contract (SCEN-QS-11, SCEN-QS-12, SCEN-QS-22).
 *
 * `complete_prep_session` is faked against the 074 contract: keys come from
 * stored quantitative items, Skip scores zero, a flagged guess keeps its
 * action state, and a client-claimed correctness is never read. Static
 * assertions hold migration 074 to the same contract, so the model and SQL
 * cannot drift apart silently.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { completePrepSession } from "@/lib/prep/session";
import { sanitizeSessionAnswers } from "@/lib/prep/session";

type Row = Record<string, any>;

type QuantDb = {
  sessions: Row[];
  items: Row[];
  attempts: Row[];
  mistakes: Row[];
};

/** A contract-faithful fake of the 074 quantitative branch. */
function makeRpc(db: QuantDb) {
  return async (name: string, args: any) => {
    if (name !== "complete_prep_session") {
      return { data: null, error: { message: `unknown rpc ${name}` } };
    }
    const session = db.sessions.find((row) => row.id === args.p_session_id);
    if (!session) {
      return { data: null, error: { message: `PREP_SESSION_NOT_FOUND:${args.p_session_id}` } };
    }
    if (session.child_id !== args.p_child_id) {
      return { data: null, error: { message: "PREP_SESSION_FORBIDDEN" } };
    }

    let completedHere = false;
    if (session.completed_at == null) {
      const graded: Array<{ answer: any; key: string; explanation: string }> = [];
      for (const answer of args.p_answers) {
        if (answer.domain !== "quantitative") {
          return {
            data: null,
            error: {
              message:
                "PREP_INPUT_INVALID: answer domain must be verbal_synonym, verbal_analogy, reading, or quantitative",
            },
          };
        }
        const item = db.items.find(
          (row) => row.id === answer.itemRefId && row.status === "published"
        );
        if (!item) {
          return { data: null, error: { message: `PREP_ITEM_NOT_FOUND:${answer.itemRefId}` } };
        }
        graded.push({ answer, key: item.correct_answer, explanation: item.explanation });
      }

      completedHere = true;
      for (let index = 0; index < graded.length; index += 1) {
        const { answer, key, explanation } = graded[index];
        const isCorrect =
          answer.actionState !== "skipped" &&
          answer.selectedAnswer != null &&
          answer.selectedAnswer === key;
        const duplicate = db.attempts.some(
          (row) =>
            row.session_id === session.id &&
            row.domain === answer.domain &&
            row.item_ref_id === answer.itemRefId
        );
        if (duplicate) continue;
        db.attempts.push({
          id: `att-${db.attempts.length + 1}`,
          session_id: session.id,
          child_id: args.p_child_id,
          domain: answer.domain,
          item_ref_id: answer.itemRefId,
          selected_answer: answer.actionState === "skipped" ? null : answer.selectedAnswer,
          is_correct: isCorrect,
          action_state: answer.actionState,
          time_spent_ms: answer.timeSpentMs,
          sequence: index + 1,
          explanation_snapshot: explanation,
        });
        if (!isCorrect || answer.actionState === "flagged_guess") {
          const existing = db.mistakes.find(
            (row) =>
              row.child_id === args.p_child_id &&
              row.domain === answer.domain &&
              row.item_ref_id === answer.itemRefId
          );
          if (!existing) {
            db.mistakes.push({
              child_id: args.p_child_id,
              domain: answer.domain,
              item_ref_id: answer.itemRefId,
              status: "active",
            });
          }
        }
      }
      session.completed_at = new Date().toISOString();
    }

    const attempts = db.attempts
      .filter((row) => row.session_id === session.id)
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    const correct = attempts.filter((row) => row.is_correct).length;
    const skipped = attempts.filter((row) => row.action_state === "skipped").length;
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
        vocabApplied: 0,
        items: attempts.map((row) => ({
          itemRefId: row.item_ref_id,
          domain: row.domain,
          isCorrect: row.is_correct,
          actionState: row.action_state,
          explanation: row.explanation_snapshot ?? null,
        })),
      },
      error: null,
    };
  };
}

function makeDb(): QuantDb {
  return {
    sessions: [
      {
        id: "s-quant",
        child_id: "child-1",
        session_mode: "daily_mix",
        prep_track: "ssat",
        completed_at: null,
      },
    ],
    items: [
      {
        id: "q-1",
        domain: "arithmetic",
        difficulty: "ssat_middle",
        status: "published",
        correct_answer: "90",
        explanation: "Increase 75 by 20%: 75 + 15 = 90.",
      },
      {
        id: "q-2",
        domain: "algebra",
        difficulty: "ssat_middle",
        status: "published",
        correct_answer: "5",
        explanation: "Subtract 3, then divide by 2.",
      },
      {
        id: "q-3",
        domain: "geometry",
        difficulty: "ssat_middle",
        status: "published",
        correct_answer: "24",
        explanation: "Area is length × width.",
      },
      {
        id: "q-draft",
        domain: "arithmetic",
        difficulty: "ssat_middle",
        status: "draft",
        correct_answer: "1",
        explanation: "Never gradable.",
      },
    ],
    attempts: [],
    mistakes: [],
  };
}

const ANSWER = (itemRefId: string, selectedAnswer: string | null, actionState = "answered") => ({
  itemRefId,
  domain: "quantitative",
  selectedAnswer,
  actionState,
  timeSpentMs: 12_000,
});

function complete(rpcDb: QuantDb, answers: unknown) {
  const rpc = vi.fn(makeRpc(rpcDb));
  return {
    rpc,
    promise: completePrepSession({
      rpcClient: { rpc },
      cardClient: { from: vi.fn() },
      sessionId: "s-quant",
      childId: "child-1",
      durationSeconds: 90,
      answers,
    }),
  };
}

describe("SCEN-QS-22: quantitative is an accepted answer domain", () => {
  it("sanitizeSessionAnswers accepts quantitative and strips claimed correctness", () => {
    const result = sanitizeSessionAnswers([
      {
        itemRefId: "q-1",
        domain: "quantitative",
        selectedAnswer: "90",
        actionState: "answered",
        timeSpentMs: 4200,
        isCorrect: true,
        correct: true,
      },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.answers).toEqual([
        {
          itemRefId: "q-1",
          domain: "quantitative",
          selectedAnswer: "90",
          actionState: "answered",
          timeSpentMs: 4200,
        },
      ]);
    }
  });

  it("a wrong-domain pairing is rejected and records no attempt", async () => {
    const db = makeDb();
    const { rpc, promise } = complete(db, [
      { ...ANSWER("q-1", "90"), domain: "verbal_synonym" },
    ]);
    const outcome = await promise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(400);
      expect(outcome.error).toContain("PREP_INPUT_INVALID");
    }
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(db.attempts).toEqual([]);
  });

  it("rejects a domain outside the protocol", async () => {
    const result = sanitizeSessionAnswers([
      { itemRefId: "q-1", domain: "math", selectedAnswer: "90", actionState: "answered" },
    ]);
    expect(result.ok).toBe(false);
  });
});

describe("SCEN-QS-11: quantitative attempts graded server-side", () => {
  it("grades a correct answer, a Skip and a Guessing Flag from stored keys", async () => {
    const db = makeDb();
    const { promise } = complete(db, [
      ANSWER("q-1", "90", "answered"),
      ANSWER("q-2", null, "skipped"),
      ANSWER("q-3", "23", "flagged_guess"),
    ]);

    const outcome = await promise;
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result).toMatchObject({
      status: "completed",
      rawScore: 1,
      netScore: 0.75,
      correct: 1,
      incorrect: 1,
      skipped: 1,
      attempts: 3,
    });
    expect(outcome.result.items).toEqual([
      {
        itemRefId: "q-1",
        domain: "quantitative",
        isCorrect: true,
        actionState: "answered",
        explanation: "Increase 75 by 20%: 75 + 15 = 90.",
      },
      {
        itemRefId: "q-2",
        domain: "quantitative",
        isCorrect: false,
        actionState: "skipped",
        explanation: "Subtract 3, then divide by 2.",
      },
      {
        itemRefId: "q-3",
        domain: "quantitative",
        isCorrect: false,
        actionState: "flagged_guess",
        explanation: "Area is length × width.",
      },
    ]);
    // The skip (0) and the wrong guess (-0.25) both reach the Mistake Vault.
    expect(db.mistakes.map((row) => row.item_ref_id).sort()).toEqual(["q-2", "q-3"]);
    // The correct answer does not.
    expect(db.mistakes.some((row) => row.item_ref_id === "q-1")).toBe(false);
  });

  it("an unpublished item is rejected without recording an attempt", async () => {
    const db = makeDb();
    const { promise } = complete(db, [ANSWER("q-draft", "1")]);
    const outcome = await promise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(400);
      expect(outcome.error).toContain("PREP_ITEM_NOT_FOUND");
    }
    expect(db.attempts).toEqual([]);
  });
});

describe("SCEN-QS-12: client-claimed correctness is ignored", () => {
  it("the stored key wins over a forged isCorrect", async () => {
    const db = makeDb();
    const { rpc, promise } = complete(db, [
      {
        ...ANSWER("q-1", "80"),
        isCorrect: true,
        correct: true,
        score: 100,
      },
    ]);
    const outcome = await promise;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.correct).toBe(0);
      expect(outcome.result.incorrect).toBe(1);
    }
    const sent = rpc.mock.calls[0][1].p_answers[0];
    expect(Object.keys(sent).sort()).toEqual(
      ["actionState", "domain", "itemRefId", "selectedAnswer", "timeSpentMs"].sort()
    );
    expect(db.attempts[0].is_correct).toBe(false);
  });
});

describe("074 holds the same grading contract (static)", () => {
  const migration = readFileSync(
    resolve(process.cwd(), "supabase/migrations/074_quantitative_studio.sql"),
    "utf8"
  );
  const live = migration
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const opened = live.indexOf("FUNCTION public.complete_prep_session(");
  const start = live.indexOf("AS $$", opened) + "AS $$".length;
  const body = live.slice(start, live.indexOf("$$", start));

  it("accepts the quantitative attempt domain", () => {
    expect(body).toContain("'verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'");
    expect(live).toContain(
      "CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative'))"
    );
  });

  it("grades quantitative from the stored, published item key", () => {
    expect(body).toContain("FROM public.prep_quantitative_items i");
    expect(body).toContain("i.status = 'published'");
    expect(body).toContain("v_selected = v_key");
    expect(body).toContain("i.explanation FROM public.prep_quantitative_items");
  });

  it("keeps the frozen nine-key result and the server-only boundary", () => {
    const keys = [
      ...body.slice(body.lastIndexOf("jsonb_build_object(")).matchAll(/'(\w+)'\s*[,)]/g),
    ].map((match) => match[1]);
    expect(keys).toEqual([
      "status",
      "sessionId",
      "rawScore",
      "netScore",
      "correct",
      "incorrect",
      "skipped",
      "attempts",
      "vocabApplied",
    ]);
    expect(live).toContain(
      "REVOKE EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) FROM authenticated, anon;"
    );
    expect(live).toContain(
      "GRANT EXECUTE ON FUNCTION complete_prep_session(uuid, uuid, integer, jsonb, jsonb) TO service_role;"
    );
  });
});
