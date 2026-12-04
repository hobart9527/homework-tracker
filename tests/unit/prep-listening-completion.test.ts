/**
 * TOEFL Listening grading contract (SCEN-LIST-11, SCEN-LIST-12, SCEN-LIST-13,
 * SCEN-LIST-21).
 *
 * `complete_prep_session` is faked against the 075 contract: keys come from
 * stored listening questions whose lecture is published, Skip scores zero, a
 * flagged guess keeps its action state, and a client-claimed correctness is
 * never read. Static assertions hold migration 075 to the same contract, so the
 * model and SQL cannot drift apart silently.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { completePrepSession, sanitizeSessionAnswers } from "@/lib/prep/session";

type Row = Record<string, any>;

type ListeningDb = {
  sessions: Row[];
  lectures: Row[];
  questions: Row[];
  attempts: Row[];
  mistakes: Row[];
};

/** A contract-faithful fake of the 075 listening branch. */
function makeRpc(db: ListeningDb) {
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
        if (answer.domain !== "listening") {
          return {
            data: null,
            error: {
              message:
                "PREP_INPUT_INVALID: answer domain must be verbal_synonym, verbal_analogy, reading, quantitative, or listening",
            },
          };
        }
        const question = db.questions.find((row) => row.id === answer.itemRefId);
        const lecture = question
          ? db.lectures.find(
              (row) => row.id === question.lecture_id && row.status === "published"
            )
          : null;
        if (!question || !lecture) {
          return { data: null, error: { message: `PREP_ITEM_NOT_FOUND:${answer.itemRefId}` } };
        }
        graded.push({
          answer,
          key: question.correct_answer,
          explanation: question.explanation,
        });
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

function makeDb(): ListeningDb {
  return {
    sessions: [
      {
        id: "s-list",
        child_id: "child-1",
        session_mode: "daily_mix",
        prep_track: "toefl",
        completed_at: null,
      },
    ],
    lectures: [
      { id: "lecture-1", status: "published" },
      { id: "lecture-draft", status: "draft" },
      { id: "lecture-offline", status: "audio_unavailable" },
    ],
    questions: [
      {
        id: "lq-1",
        lecture_id: "lecture-1",
        status: "published",
        correct_answer: "The sleeping brain stays active and performs essential jobs.",
        explanation: "The lecturer rejects the shutdown idea.",
      },
      {
        id: "lq-2",
        lecture_id: "lecture-1",
        status: "published",
        correct_answer: "It moves important information into long-term storage.",
        explanation: "Deep sleep replays patterns into long-term storage.",
      },
      {
        id: "lq-3",
        lecture_id: "lecture-1",
        status: "published",
        correct_answer: "To suggest that the sleeping brain continues working on problems.",
        explanation: "The phrase supports the active-brain claim.",
      },
      {
        id: "lq-draft",
        lecture_id: "lecture-draft",
        status: "published",
        correct_answer: "Never gradable.",
        explanation: "Draft lecture.",
      },
      {
        id: "lq-offline",
        lecture_id: "lecture-offline",
        status: "published",
        correct_answer: "Never gradable.",
        explanation: "No audio.",
      },
    ],
    attempts: [],
    mistakes: [],
  };
}

const ANSWER = (itemRefId: string, selectedAnswer: string | null, actionState = "answered") => ({
  itemRefId,
  domain: "listening",
  selectedAnswer,
  actionState,
  timeSpentMs: 9_000,
});

function complete(rpcDb: ListeningDb, answers: unknown) {
  const rpc = vi.fn(makeRpc(rpcDb));
  return {
    rpc,
    promise: completePrepSession({
      rpcClient: { rpc },
      cardClient: { from: vi.fn() },
      sessionId: "s-list",
      childId: "child-1",
      durationSeconds: 120,
      answers,
    }),
  };
}

describe("SCEN-LIST-21: listening is an accepted answer domain", () => {
  it("sanitizeSessionAnswers accepts listening and strips claimed correctness", () => {
    const result = sanitizeSessionAnswers([
      {
        itemRefId: "lq-1",
        domain: "listening",
        selectedAnswer: "The sleeping brain stays active and performs essential jobs.",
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
          itemRefId: "lq-1",
          domain: "listening",
          selectedAnswer: "The sleeping brain stays active and performs essential jobs.",
          actionState: "answered",
          timeSpentMs: 4200,
        },
      ]);
    }
  });

  it("a wrong-domain pairing is rejected and records no attempt", async () => {
    const db = makeDb();
    const { rpc, promise } = complete(db, [
      { ...ANSWER("lq-1", "The sleeping brain stays active and performs essential jobs."), domain: "reading" },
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
});

describe("SCEN-LIST-11: listening attempts graded server-side", () => {
  it("grades a correct answer, a Skip and a Guessing Flag from stored keys", async () => {
    const db = makeDb();
    const { promise } = complete(db, [
      ANSWER("lq-1", "The sleeping brain stays active and performs essential jobs."),
      ANSWER("lq-2", null, "skipped"),
      ANSWER("lq-3", "To explain why dreams are difficult to remember.", "flagged_guess"),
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
        itemRefId: "lq-1",
        domain: "listening",
        isCorrect: true,
        actionState: "answered",
        explanation: "The lecturer rejects the shutdown idea.",
      },
      {
        itemRefId: "lq-2",
        domain: "listening",
        isCorrect: false,
        actionState: "skipped",
        explanation: "Deep sleep replays patterns into long-term storage.",
      },
      {
        itemRefId: "lq-3",
        domain: "listening",
        isCorrect: false,
        actionState: "flagged_guess",
        explanation: "The phrase supports the active-brain claim.",
      },
    ]);
    // The skip and the wrong guess reach the Mistake Vault; the correct answer does not.
    expect(db.mistakes.map((row) => row.item_ref_id).sort()).toEqual(["lq-2", "lq-3"]);
    expect(db.mistakes.every((row) => row.domain === "listening")).toBe(true);
  });
});

describe("SCEN-LIST-12: client-claimed correctness is ignored", () => {
  it("the stored key wins over a forged isCorrect", async () => {
    const db = makeDb();
    const { rpc, promise } = complete(db, [
      {
        ...ANSWER("lq-1", "A wrong option"),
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

describe("SCEN-LIST-13: unpublished parent lectures are not gradable", () => {
  it.each([
    ["draft lecture", "lq-draft"],
    ["audio_unavailable lecture", "lq-offline"],
  ])("rejects a question under a %s without recording an attempt", async (_label, questionId) => {
    const db = makeDb();
    const { promise } = complete(db, [ANSWER(questionId, "Never gradable.")]);
    const outcome = await promise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(400);
      expect(outcome.error).toContain("PREP_ITEM_NOT_FOUND");
    }
    expect(db.attempts).toEqual([]);
  });
});

describe("075 holds the same grading contract (static)", () => {
  const migration = readFileSync(
    resolve(process.cwd(), "supabase/migrations/075_toefl_listening_lab.sql"),
    "utf8"
  );
  const live = migration
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const opened = live.indexOf("FUNCTION public.complete_prep_session(");
  const start = live.indexOf("AS $$", opened) + "AS $$".length;
  const body = live.slice(start, live.indexOf("$$", start));

  it("accepts the listening attempt domain in both constraints", () => {
    expect(body).toContain(
      "'verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening'"
    );
    expect(live).toContain(
      "CHECK (domain IN ('verbal_synonym', 'verbal_analogy', 'reading', 'quantitative', 'listening'))"
    );
  });

  it("grades listening from the stored, published lecture's question key", () => {
    expect(body).toContain("FROM public.prep_listening_questions q");
    expect(body).toContain("JOIN public.prep_listening_lectures l ON l.id = q.lecture_id");
    expect(body).toContain("l.status = 'published'");
    expect(body).toContain("q.correct_answer INTO v_key");
    expect(body).toContain("q.explanation FROM public.prep_listening_questions");
    expect(body).toContain("v_selected = v_key");
    expect(body).toContain("PREP_ITEM_NOT_FOUND");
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

  it("preserves the earlier reading, verbal and quantitative branches", () => {
    expect(body).toContain("JOIN public.reading_articles a ON a.id = q.article_id");
    expect(body).toContain("FROM public.prep_quantitative_items i");
    expect(body).toContain("FROM public.prep_verbal_items i");
    expect(body).toContain("PREP_SRS_CONFLICT");
  });
});
