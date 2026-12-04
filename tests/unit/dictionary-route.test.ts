import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());
const lookupChineseWordMock = vi.hoisted(() => vi.fn());
const providerCreateMock = vi.hoisted(() => vi.fn());
const openaiCtorMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));
vi.mock("@/lib/reading/dictionary-cccedict", () => ({
  lookupChineseWord: lookupChineseWordMock,
}));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: providerCreateMock } };
    constructor(...args: unknown[]) {
      // The provider client is cached module-wide, so every construction is
      // recorded once and assertions inspect that single config.
      openaiCtorMock(...args);
    }
  },
}));

import { GET } from "@/app/api/reading/dictionary/route";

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

/** Chainable children-table stub for the saveToVault ownership check. */
function childrenTable(result: unknown) {
  const builder: Record<string, unknown> = {};
  builder.select = () => builder;
  builder.eq = () => builder;
  builder.single = vi.fn().mockResolvedValue(result);
  return builder;
}

function request(query: string) {
  return new Request(`http://localhost/api/reading/dictionary?${query}`);
}

describe("dictionary route", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    lookupChineseWordMock.mockReset();
    providerCreateMock.mockReset();
    // Default: the provider knows nothing, so misses stay misses.
    providerCreateMock.mockRejectedValue(new Error("provider unavailable"));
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

describe("English fallback provider", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    providerCreateMock.mockReset();
    providerCreateMock.mockRejectedValue(new Error("provider unavailable"));
  });

  it("resolves an ordinary word outside the local lexicon via the fallback", async () => {
    providerCreateMock.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              phonetic: "/ˌserənˈdɪpɪti/",
              definitionEn: "The occurrence of happy discoveries by chance.",
              definitionZh: "意外的好运",
              rootsAffixes: { roots: ["serendip"], prefixes: [], suffixes: ["-ity"] },
              synonyms: ["fluke", "chance"],
              antonyms: [],
              vocabTier: "tier_3",
            }),
          },
        },
      ],
    });
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=serendipity&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      word: "serendipity",
      language: "en",
      found: true,
      definitionEn: "The occurrence of happy discoveries by chance.",
      vocabTier: "tier_3",
    });
    expect(providerCreateMock).toHaveBeenCalledTimes(1);
  });

  it("a genuine miss at both sources returns 404 with an explicit code", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=flibbertigibbet&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.found).toBe(false);
    expect(body.error).toBeTruthy();
  });

  it("a malformed provider payload is rejected, never fabricated", async () => {
    providerCreateMock.mockResolvedValue({
      choices: [
        {
          message: {
            // Missing definitionEn and a bogus tier.
            content: JSON.stringify({ phonetic: "/x/", vocabTier: "tier_9" }),
          },
        },
      ],
    });
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=flibbertigibbet&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.found).toBe(false);
  });

  it("non-JSON provider output is rejected as a miss", async () => {
    providerCreateMock.mockResolvedValue({
      choices: [{ message: { content: "<html>error page</html>" } }],
    });
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=flibbertigibbet&lang=en"));

    expect(response.status).toBe(404);
  });

  it("prototype-chain words never leak inherited members as lexicon hits", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    for (const word of ["constructor", "toString"]) {
      const response = await GET(request(`word=${encodeURIComponent(word)}&lang=en`));
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body.found).toBe(false);
    }
  });
});

describe("provider configuration", () => {
  beforeEach(() => {
    createClientMock.mockReset();
    providerCreateMock.mockReset();
    providerCreateMock.mockRejectedValue(new Error("provider timeout"));
  });

  it("constructs the provider client with a bounded timeout, no retries, and strict JSON", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    await GET(request("word=flibbertigibbet&lang=en"));

    // Client is cached module-wide; the recorded construction is the single
    // config the fallback uses for every lookup.
    expect(openaiCtorMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: 8000, maxRetries: 0 })
    );
    expect(providerCreateMock).toHaveBeenCalled();
    const requestArgs = providerCreateMock.mock.calls[0][0];
    expect(requestArgs.response_format).toEqual({ type: "json_object" });
  });

  it("a provider timeout returns the explicit not-found path, never a fabricated entry", async () => {
    createClientMock.mockResolvedValue(authClient("child-1"));

    const response = await GET(request("word=flibbertigibbet&lang=en"));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.found).toBe(false);
    expect(body.error).toBeTruthy();
    expect(body.definitionEn).toBeUndefined();
    expect(body.phonetic).toBeUndefined();
    expect(body.saved).toBeUndefined();
  });
});

describe("saveToVault", () => {
  const rpcSpy = vi.fn();

  beforeEach(() => {
    createClientMock.mockReset();
    providerCreateMock.mockReset();
    providerCreateMock.mockRejectedValue(new Error("provider unavailable"));
    rpcSpy.mockReset();
  });

  function savingClient(userId: string | null, childRow: unknown) {
    return authClient(userId, {
      from: vi.fn((name: string) => {
        if (name === "children") {
          return childrenTable(childRow);
        }
        throw new Error(`unexpected table ${name}`);
      }),
      rpc: rpcSpy,
    });
  }

  it("a child save calls prep_save_vocab_card once with the session child id", async () => {
    rpcSpy.mockResolvedValue({ data: { id: "card-9", word: "candid" }, error: null });
    createClientMock.mockResolvedValue(
      savingClient("child-1", { data: { id: "child-1" }, error: null })
    );

    const response = await GET(request("word=candid&lang=en&saveToVault=true"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.found).toBe(true);
    expect(body.saved).toBe(true);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith(
      "prep_save_vocab_card",
      expect.objectContaining({
        p_child_id: "child-1",
        p_word: "candid",
      })
    );
  });

  it("a parent session gets 403 and the RPC never runs", async () => {
    createClientMock.mockResolvedValue(
      savingClient("parent-1", { data: null, error: { message: "no row" } })
    );

    const response = await GET(request("word=candid&lang=en&saveToVault=true"));

    expect(response.status).toBe(403);
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it("an RPC failure is surfaced as an explicit error, not found:true", async () => {
    rpcSpy.mockResolvedValue({ data: null, error: { message: "PREP_FORBIDDEN: denied" } });
    createClientMock.mockResolvedValue(
      savingClient("child-1", { data: { id: "child-1" }, error: null })
    );

    const response = await GET(request("word=candid&lang=en&saveToVault=true"));
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.found).toBeUndefined();
  });

  it("a 404 lookup never saves, even with saveToVault=true", async () => {
    createClientMock.mockResolvedValue(
      savingClient("child-1", { data: { id: "child-1" }, error: null })
    );

    const response = await GET(request("word=zzqxwv&lang=en&saveToVault=true"));

    expect(response.status).toBe(404);
    expect(rpcSpy).not.toHaveBeenCalled();
  });
});
