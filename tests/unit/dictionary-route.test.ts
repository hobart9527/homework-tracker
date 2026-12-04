import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const lookupChineseWordMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));
vi.mock("@/lib/reading/dictionary-cccedict", () => ({
  lookupChineseWord: lookupChineseWordMock,
}));

import { GET } from "@/app/api/reading/dictionary/route";

function authClient(userId: string | null) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: userId ? { user: { id: userId } } : null },
      }),
    },
  };
}

function request(query: string) {
  return new Request(`http://localhost/api/reading/dictionary?${query}`);
}

describe("dictionary route", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    lookupChineseWordMock.mockReset();
  });

  it("rejects unauthenticated requests", async () => {
    createClientMock.mockResolvedValue(authClient(null));

    const response = await GET(request("word=candid&lang=en"));

    expect(response.status).toBe(401);
  });

  it("returns the full English entry for a known word with lang=en", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=meticulous&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      word: "meticulous",
      language: "en",
      found: true,
      vocabTier: "tier_2",
    });
    expect(body.phonetic).toBeTruthy();
    expect(body.definitionEn).toBeTruthy();
    expect(body.synonyms.length).toBeGreaterThan(0);
    expect(body.antonyms.length).toBeGreaterThan(0);
    expect(body.rootsAffixes).toBeTruthy();
  });

  it("returns an explicit not-found result for an unresolvable English word", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=zzqxwv&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.found).toBe(false);
  });

  it("adversarial: rejects an English lookup that is not a headword", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(
      request(`lang=en&word=${encodeURIComponent("candid' OR '1'='1")}`)
    );

    expect(response.status).toBe(400);
  });

  it("keeps the Chinese contract: no English selector, same fields", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));
    lookupChineseWordMock.mockResolvedValue({
      pinyin: "xué xí",
      definition: "to study; to learn",
    });

    const response = await GET(request(`word=${encodeURIComponent("学习")}`));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      word: "学习",
      pinyin: "xué xí",
      definition: "to study; to learn",
    });
  });

  it("keeps the Chinese miss shape when the word is not in the lexicon", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));
    lookupChineseWordMock.mockResolvedValue(null);

    const response = await GET(request(`word=${encodeURIComponent("龘龘")}`));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ word: "龘龘", pinyin: null, definition: null });
  });

  it("still rejects non-Chinese input when no English selector is given", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=candid"));

    expect(response.status).toBe(400);
  });
});
