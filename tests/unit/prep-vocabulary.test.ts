import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const lookupChineseWordMock = vi.hoisted(() => vi.fn());
const providerCreateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));
vi.mock("@/lib/reading/dictionary-cccedict", () => ({
  lookupChineseWord: lookupChineseWordMock,
}));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: providerCreateMock } };
  },
}));

import { GET as dictionaryGET } from "@/app/api/reading/dictionary/route";
import { POST as vocabPOST } from "@/app/api/prep/vocab/route";
import {
  applyFailedReview,
  applySuccessfulReview,
  createInitialSrsState,
  LAPSE_REQUEUE_MINUTES,
} from "@/lib/prep/srs";

function authClient(userId: string | null, extra: Record<string, unknown> = {}) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: userId ? { user: { id: userId } } : null },
      }),
    },
    ...extra,
  };
}

function dictionaryRequest(query: string) {
  return new Request(`http://localhost/api/reading/dictionary?${query}`);
}

describe("SCEN-VOC-01: English word lookup", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    lookupChineseWordMock.mockReset();
    createClientMock.mockResolvedValue(authClient("child-1"));
  });

  it("returns phonetic, definitions, roots/affixes, synonyms, antonyms, and tier", async () => {
    const response = await dictionaryGET(dictionaryRequest("word=candid&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.found).toBe(true);
    expect(body.word).toBe("candid");
    expect(body.phonetic).toBeTruthy();
    expect(body.definitionEn).toBeTruthy();
    expect(body.rootsAffixes).toBeTruthy();
    expect(Array.isArray(body.synonyms)).toBe(true);
    expect(Array.isArray(body.antonyms)).toBe(true);
    expect(["tier_1", "tier_2", "tier_3"]).toContain(body.vocabTier);
  });
});

describe("SCEN-VOC-02: existing Chinese lookup preserved", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    lookupChineseWordMock.mockReset();
    createClientMock.mockResolvedValue(authClient("child-1"));
  });

  it("keeps the Chinese contract fields when no English selector is given", async () => {
    lookupChineseWordMock.mockResolvedValue({
      pinyin: "nǐ hǎo",
      definition: "hello; hi",
      traditional: "你好",
    });

    const response = await dictionaryGET(
      dictionaryRequest(`word=${encodeURIComponent("你好")}`)
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      word: "你好",
      pinyin: "nǐ hǎo",
      definition: "hello; hi",
      traditional: "你好",
    });
  });
});

describe("SCEN-VOC-03: unknown English word", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    lookupChineseWordMock.mockReset();
    providerCreateMock.mockReset();
    providerCreateMock.mockRejectedValue(new Error("provider unavailable"));
  });

  it("returns an explicit not-found result and never creates a card", async () => {
    const rpcSpy = vi.fn();
    createClientMock.mockResolvedValue(authClient("child-1", { rpc: rpcSpy }));

    const response = await dictionaryGET(
      dictionaryRequest("word=zzqxwv&lang=en")
    );
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.found).toBe(false);
    expect(body.error).toBeTruthy();
    expect(rpcSpy).not.toHaveBeenCalled();
  });
});

describe("vocabulary card route", () => {
  const rpcSpy = vi.fn();

  function vocabClient(userId: string | null) {
    return authClient(userId, { rpc: rpcSpy });
  }

  function vocabRequest(body: unknown) {
    return new Request("http://localhost/api/prep/vocab", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    createClientMock.mockReset();
    rpcSpy.mockReset();
  });

  it("SCEN-VOC-05: saving the same word twice updates one card, not two", async () => {
    const stored = {
      id: "card-1",
      child_id: "child-1",
      word: "candid",
      definition_en: "old",
    };
    rpcSpy
      .mockResolvedValueOnce({ data: stored, error: null })
      .mockResolvedValueOnce({
        data: { ...stored, definition_en: "Truthful and straightforward; frank." },
        error: null,
      });
    createClientMock.mockResolvedValue(vocabClient("child-1"));

    const first = await vocabPOST(vocabRequest({ childId: "child-1", word: "Candid" }));
    const second = await vocabPOST(
      vocabRequest({
        childId: "child-1",
        word: "candid",
        payload: { definitionEn: "Truthful and straightforward; frank." },
      })
    );
    const firstBody = await first.json();
    const secondBody = await second.json();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // Both saves resolve to the same upserted row, keyed on (child_id, word).
    expect(firstBody.card.id).toBe("card-1");
    expect(secondBody.card.id).toBe("card-1");
    expect(rpcSpy).toHaveBeenCalledTimes(2);
    expect(rpcSpy).toHaveBeenNthCalledWith(
      2,
      "prep_save_vocab_card",
      expect.objectContaining({ p_child_id: "child-1", p_word: "candid" })
    );
  });

  it("SCEN-VOC-11: the source article and context sentence reach the save RPC", async () => {
    rpcSpy.mockResolvedValue({
      data: {
        id: "card-2",
        child_id: "child-1",
        word: "resilient",
        source_article_id: "11111111-1111-1111-1111-111111111111",
        context_sentence: "The resilient bridge survived the storm.",
      },
      error: null,
    });
    createClientMock.mockResolvedValue(vocabClient("child-1"));

    const response = await vocabPOST(
      vocabRequest({
        childId: "child-1",
        word: "resilient",
        payload: {
          sourceArticleId: "11111111-1111-1111-1111-111111111111",
          contextSentence: "The resilient bridge survived the storm.",
        },
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith(
      "prep_save_vocab_card",
      expect.objectContaining({
        p_payload: expect.objectContaining({
          sourceArticleId: "11111111-1111-1111-1111-111111111111",
          contextSentence: "The resilient bridge survived the storm.",
        }),
      })
    );
    expect(body.card.source_article_id).toBe("11111111-1111-1111-1111-111111111111");
    expect(body.card.context_sentence).toBe("The resilient bridge survived the storm.");
  });

  it("adversarial: a child cannot save a card under another child's id", async () => {
    createClientMock.mockResolvedValue(vocabClient("child-2"));

    const response = await vocabPOST(
      vocabRequest({ childId: "child-1", word: "candid" })
    );

    expect(response.status).toBe(403);
    expect(rpcSpy).not.toHaveBeenCalled();
  });
});

describe("spaced repetition scheduling", () => {
  const now = new Date("2026-12-04T12:00:00.000Z");

  it("SCEN-VOC-06: a new card is due immediately", () => {
    const state = createInitialSrsState(now);

    expect(state.dueAt <= now.toISOString()).toBe(true);
    expect(state.intervalDays).toBe(0);
    expect(state.reps).toBe(0);
    expect(state.lapses).toBe(0);
    expect(state.revision).toBe(0);
    expect(state.schemaVersion).toBe(1);
  });

  it("SCEN-VOC-07: a successful review grows the interval and moves the due time forward", () => {
    const initial = createInitialSrsState(now);
    const afterFirst = applySuccessfulReview(initial, now);

    expect(afterFirst.intervalDays).toBe(1);
    expect(afterFirst.reps).toBe(1);
    expect(afterFirst.revision).toBe(1);
    expect(new Date(afterFirst.dueAt).getTime()).toBe(
      now.getTime() + 24 * 60 * 60 * 1000
    );

    const later = new Date(afterFirst.dueAt);
    const afterSecond = applySuccessfulReview(afterFirst, later);
    expect(afterSecond.intervalDays).toBeGreaterThan(afterFirst.intervalDays);
    expect(new Date(afterSecond.dueAt).getTime()).toBeGreaterThan(
      new Date(afterFirst.dueAt).getTime()
    );
  });

  it("SCEN-VOC-08: a failed review re-queues the card inside the same session", () => {
    const reviewed = applySuccessfulReview(
      applySuccessfulReview(createInitialSrsState(now), now),
      now
    );
    const failed = applyFailedReview(reviewed, now);

    expect(failed.lapses).toBe(1);
    expect(failed.reps).toBe(0);
    expect(failed.intervalDays).toBe(0);
    expect(failed.ease).toBeLessThan(reviewed.ease);
    const deltaMs = new Date(failed.dueAt).getTime() - now.getTime();
    // Minutes, not days: the card comes back before the session ends.
    expect(deltaMs).toBe(LAPSE_REQUEUE_MINUTES * 60 * 1000);
    expect(deltaMs).toBeLessThan(60 * 60 * 1000);
    expect(failed.revision).toBe(reviewed.revision + 1);
  });
});
