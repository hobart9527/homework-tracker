import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));

import { GET as verbalGET, POST as verbalPOST } from "@/app/api/prep/verbal/route";
import { isCandidateEligible, type DailyMixCandidate } from "@/lib/prep/daily-mix";
import {
  attemptNetPoints,
  isMistakeVaultEligible,
  isSupportedBridgeType,
  scoreAttempts,
  type ScoreableAttempt,
} from "@/lib/prep/scoring";

function authOnly(userId: string | null) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: userId ? { user: { id: userId } } : null },
      }),
    },
  };
}

function postRequest(body: unknown) {
  return new Request("http://localhost/api/prep/verbal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("SCEN-VERB-04: bridge types recorded", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    createClientMock.mockResolvedValue(authOnly("child-1"));
  });

  it.each(["degree", "part-whole", "function", "antonym", "cause-effect"])(
    "records the supported bridge type %s",
    async (bridgeType) => {
      const response = await verbalPOST(
        postRequest({ childId: "child-1", itemRefId: "item-1", bridgeType })
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.recorded.bridgeType).toBe(bridgeType);
      expect(isSupportedBridgeType(bridgeType)).toBe(true);
    }
  );

  it("rejects an unsupported bridge type", async () => {
    const response = await verbalPOST(
      postRequest({ childId: "child-1", itemRefId: "item-1", bridgeType: "rhyme" })
    );

    expect(response.status).toBe(400);
    expect(isSupportedBridgeType("rhyme")).toBe(false);
  });
});

describe("skip and guessing flag scoring", () => {
  it("SCEN-VERB-05: a skip is a zero-point attempt eligible for the Mistake Vault", () => {
    const skip: ScoreableAttempt = { isCorrect: false, actionState: "skipped" };

    expect(attemptNetPoints(skip)).toBe(0);
    expect(isMistakeVaultEligible(skip)).toBe(true);

    const score = scoreAttempts([skip]);
    expect(score.skipped).toBe(1);
    expect(score.netScore).toBe(0);
    expect(score.rawScore).toBe(0);
  });

  it("SCEN-VERB-06: a flagged guess is stored as flagged_guess and penalized when wrong", () => {
    const guessedWrong: ScoreableAttempt = { isCorrect: false, actionState: "flagged_guess" };

    expect(guessedWrong.actionState).toBe("flagged_guess");
    expect(attemptNetPoints(guessedWrong)).toBe(-0.25);
  });

  it("SCEN-VAULT-18 (R0-2-2): a correctly answered Guessing Flag still enters the Mistake Vault", () => {
    const guessedRight: ScoreableAttempt = { isCorrect: true, actionState: "flagged_guess" };

    expect(isMistakeVaultEligible(guessedRight)).toBe(true);
    // Net scoring is unchanged: the correct guess still earns the full point.
    expect(attemptNetPoints(guessedRight)).toBe(1);
  });

  it("SCEN-VERB-07: 8 correct, 4 incorrect, 2 skipped yields net 7.00 with raw accuracy", () => {
    const attempts: ScoreableAttempt[] = [
      ...Array.from({ length: 8 }, () => ({ isCorrect: true, actionState: "answered" as const })),
      ...Array.from({ length: 4 }, () => ({ isCorrect: false, actionState: "answered" as const })),
      ...Array.from({ length: 2 }, () => ({ isCorrect: false, actionState: "skipped" as const })),
    ];

    const score = scoreAttempts(attempts);

    expect(score.rawScore).toBe(8);
    expect(score.netScore).toBe(7);
    expect(Number(score.netScore.toFixed(2))).toBe(7.0);
    expect(score.skipped).toBe(2);
    expect(score.rawAccuracy).toBeCloseTo(8 / 12, 5);
  });

  it("SCEN-VERB-08: a guessed wrong answer takes the -0.25 penalty", () => {
    const score = scoreAttempts([
      { isCorrect: true, actionState: "answered" },
      { isCorrect: false, actionState: "flagged_guess" },
    ]);

    expect(score.netScore).toBe(0.75);
  });

  it("SCEN-VERB-09: a guessed correct answer earns the full point with no penalty", () => {
    const score = scoreAttempts([
      { isCorrect: true, actionState: "flagged_guess" },
    ]);

    expect(score.netScore).toBe(1);
    expect(score.rawScore).toBe(1);
  });
});

describe("verbal content eligibility", () => {
  const base: DailyMixCandidate = {
    kind: "verbal",
    refId: "item-1",
    estimatedMinutes: 1,
    track: "ssat",
    status: "published",
    parentId: null,
  };
  const context = { tracks: ["ssat"], householdParentId: "parent-1" };

  it("SCEN-VERB-10: draft and archived items are excluded from drills", () => {
    expect(isCandidateEligible({ ...base, status: "draft" }, context)).toBe(false);
    expect(isCandidateEligible({ ...base, status: "archived" }, context)).toBe(false);
    expect(isCandidateEligible({ ...base, status: "published" }, context)).toBe(true);
  });

  it("SCEN-VERB-11: a private item reaches only its own household", () => {
    expect(
      isCandidateEligible({ ...base, parentId: "parent-1" }, context)
    ).toBe(true);
    expect(
      isCandidateEligible({ ...base, parentId: "parent-2" }, context)
    ).toBe(false);
    expect(isCandidateEligible({ ...base, parentId: null }, context)).toBe(true);
  });
});

describe("verbal items route", () => {
  const CHILD = { id: "child-1", parent_id: "parent-1", prep_enabled: true };

  function makeClient(options: { userId: string | null; items?: unknown[] }) {
    const eqCalls: Array<[string, unknown]> = [];
    const orCalls: string[] = [];
    const builder: Record<string, unknown> = {};
    builder.select = () => builder;
    builder.eq = (key: string, value: unknown) => {
      eqCalls.push([key, value]);
      return builder;
    };
    builder.or = (clause: string) => {
      orCalls.push(clause);
      return builder;
    };
    builder.single = vi.fn().mockResolvedValue({ data: CHILD, error: null });
    builder.then = (resolve: (value: unknown) => unknown) =>
      resolve({ data: options.items ?? [], error: null });

    const client = {
      ...authOnly(options.userId),
      from: vi.fn(() => builder),
    };
    return { client, eqCalls, orCalls };
  }

  beforeEach(() => {
    createClientMock.mockReset();
  });

  it("SCEN-VERB-10/11: queries published items visible to the child's household only", async () => {
    const { client, eqCalls, orCalls } = makeClient({
      userId: "child-1",
      items: [{ id: "item-1", item_type: "synonym", status: "published", parent_id: null }],
    });
    createClientMock.mockResolvedValue(client);

    const response = await verbalGET(
      new Request("http://localhost/api/prep/verbal?childId=child-1")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(eqCalls).toContainEqual(["status", "published"]);
    expect(orCalls).toContain("parent_id.is.null,parent_id.eq.parent-1");
  });

  it("adversarial: an outsider account cannot list a child's drill items", async () => {
    const { client } = makeClient({ userId: "parent-2" });
    createClientMock.mockResolvedValue(client);

    const response = await verbalGET(
      new Request("http://localhost/api/prep/verbal?childId=child-1")
    );

    expect(response.status).toBe(403);
  });
});
