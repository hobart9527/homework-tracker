import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_VOCAB_STORAGE_KEY,
  buildLegacyImportPayload,
  buildVocabSaveBody,
  importLegacyEnglishVocabulary,
  loadLegacyVocabulary,
  partitionLegacyEntries,
  saveVocabularyWord,
} from "@/components/reading/VocabularyCollection";

// jsdom here lacks localStorage (Node 22 shadows it with a broken getter);
// back it with a Map so the legacy-migration path can run.
const store = new Map<string, string>();
Object.defineProperty(window, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  },
});

function seedLegacy(items: unknown[]) {
  window.localStorage.setItem(LEGACY_VOCAB_STORAGE_KEY, JSON.stringify(items));
}

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(global.fetch).mockClear();
});

describe("SCEN-VOC-13: legacy entries preserved on upgrade", () => {
  it("opening the reader with legacy entries imports nothing and keeps localStorage intact", () => {
    const legacy = [
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "苹果", language: "zh", pinyin: "píng guǒ", addedAt: "2026-01-01T00:00:00Z" },
    ];
    seedLegacy(legacy);
    const rawBefore = window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY);

    const loaded = loadLegacyVocabulary();

    expect(loaded).toEqual(legacy);
    // Untouched: no import call, no localStorage mutation.
    expect(global.fetch).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY)).toBe(rawBefore);
  });
});

describe("SCEN-VOC-14: legacy import is explicit", () => {
  it("imports through POST /api/prep/vocab with childId and RPC payload keys", async () => {
    seedLegacy([
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z", articleId: "a-1", contextSentence: "An apple a day." },
      { word: "Apple", language: "en", addedAt: "2026-01-02T00:00:00Z" },
      { word: "香蕉", language: "zh", addedAt: "2026-01-01T00:00:00Z" },
    ]);

    // Duplicate "apple"/"Apple" collapses to one card candidate.
    const payload = buildLegacyImportPayload(loadLegacyVocabulary());
    expect(payload).toHaveLength(1);
    expect(payload[0].word.toLowerCase()).toBe("apple");
    expect(payload[0].language).toBe("en");

    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-7" } } } }) };
    const result = await importLegacyEnglishVocabulary(fetchImpl, auth);

    expect(result.imported).toBe(1);
    expect(result.failed).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    // Existing PREP-2 endpoint — not the nonexistent /api/prep/vocab/import.
    expect(String(url)).toBe("/api/prep/vocab");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse(String((init as RequestInit).body));
    // Route contract: childId from the authenticated child + RPC-compatible
    // payload keys (sourceArticleId / contextSentence), checked against
    // src/app/api/prep/vocab/route.ts (childId required) and
    // prep_save_vocab_card (payload keys).
    expect(body.childId).toBe("child-7");
    expect(body.word).toBe("apple");
    expect(body.payload.sourceArticleId).toBe("a-1");
    expect(body.payload.contextSentence).toBe("An apple a day.");
  });

  it("preserves the legacy array after a successful import (storage unchanged)", async () => {
    const legacy = [
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "香蕉", language: "zh", addedAt: "2026-01-01T00:00:00Z" },
    ];
    seedLegacy(legacy);
    const rawBefore = window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY);

    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-7" } } } }) };
    const result = await importLegacyEnglishVocabulary(fetchImpl, auth);

    expect(result.imported).toBe(1);
    // SCEN-VOC-13/14: import never deletes legacy entries — the child's
    // explicit remove action is the only deletion path; the server upsert
    // handles dedupe so re-importing creates no duplicate cards.
    expect(window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY)).toBe(rawBefore);
    expect(loadLegacyVocabulary()).toEqual(legacy);
    expect(result.remaining).toEqual(legacy);
  });

  it("failed import keeps every legacy entry untouched and reports the failed words", async () => {
    const legacy = [
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "banana", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "苹果", language: "zh", addedAt: "2026-01-01T00:00:00Z" },
    ];
    seedLegacy(legacy);
    const rawBefore = window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY);

    // Partial failure: banana's save returns 500, apple succeeds. Storage is
    // untouched either way and the failure is explicit, not a crash.
    const fetchImpl = vi.fn(async (_url, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return (
        body.word === "banana"
          ? { ok: false, status: 500 }
          : { ok: true, status: 200 }
      ) as Response;
    });
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-7" } } } }) };
    const result = await importLegacyEnglishVocabulary(fetchImpl, auth);

    expect(result.imported).toBe(1);
    expect(result.failed).toEqual([{ word: "banana", status: 500 }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY)).toBe(rawBefore);
    expect(loadLegacyVocabulary()).toEqual(legacy);
  });

  it("a rejected fetch is caught per word; later words still import", async () => {
    const legacy = [
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "banana", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "cherry", language: "en", addedAt: "2026-01-01T00:00:00Z" },
    ];
    seedLegacy(legacy);
    const rawBefore = window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY);

    // First fetch rejects at the transport level (offline, CORS, …); later
    // words must still be attempted and imported.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.word === "apple") {
        throw new TypeError("Failed to fetch");
      }
      return { ok: true, status: 200 } as Response;
    });
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-7" } } } }) };
    const result = await importLegacyEnglishVocabulary(fetchImpl, auth);

    // Every word was attempted despite the first rejection.
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // Partial result kept: banana and cherry imported, apple failed.
    expect(result.imported).toBe(2);
    expect(result.failed).toEqual([{ word: "apple", status: 0 }]);
    // Storage untouched.
    expect(window.localStorage.getItem(LEGACY_VOCAB_STORAGE_KEY)).toBe(rawBefore);
    expect(loadLegacyVocabulary()).toEqual(legacy);
  });

  it("all transports failing records every word as failed without throwing", async () => {
    seedLegacy([
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "banana", language: "en", addedAt: "2026-01-01T00:00:00Z" },
    ]);

    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-7" } } } }) };
    const result = await importLegacyEnglishVocabulary(fetchImpl, auth);

    expect(result.imported).toBe(0);
    expect(result.failed).toEqual([
      { word: "apple", status: 0 },
      { word: "banana", status: 0 },
    ]);
  });

  it("no English entries means no network call", async () => {
    seedLegacy([{ word: "苹果", language: "zh", addedAt: "2026-01-01T00:00:00Z" }]);
    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const result = await importLegacyEnglishVocabulary(fetchImpl);
    expect(result.imported).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("vocabulary save request contract (SCEN-READ-12 / SCEN-VOC-04)", () => {
  it("saveVocabularyWord posts childId and RPC payload keys to /api/prep/vocab", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const auth = { getSession: async () => ({ data: { session: { user: { id: "child-9" } } } }) };

    const ok = await saveVocabularyWord(
      { word: "quick", language: "en", articleId: "a-exam-1", contextSentence: "The quick fox." },
      fetchImpl,
      auth
    );

    expect(ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe("/api/prep/vocab");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse(String((init as RequestInit).body));
    // Mirrors src/app/api/prep/vocab/route.ts:20 (childId required and
    // session-checked) and prep_save_vocab_card payload keys.
    expect(body.childId).toBe("child-9");
    expect(body.word).toBe("quick");
    expect(body.payload.sourceArticleId).toBe("a-exam-1");
    expect(body.payload.contextSentence).toBe("The quick fox.");
  });

  it("saveVocabularyWord does not call the endpoint without a child session", async () => {
    const fetchImpl = vi.fn();
    const auth = { getSession: async () => ({ data: { session: null } }) };
    const ok = await saveVocabularyWord({ word: "quick", language: "en" }, fetchImpl, auth);
    expect(ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("buildVocabSaveBody omits absent article/context fields", () => {
    const body = buildVocabSaveBody({ word: "serene" }, "child-9");
    expect(body).toEqual({ childId: "child-9", word: "serene", payload: {} });
  });
});

describe("partitionLegacyEntries", () => {
  it("splits by language field, falling back to charset detection", () => {
    const { english, chinese } = partitionLegacyEntries([
      { word: "apple", language: "en", addedAt: "x" },
      { word: "苹果", language: "zh", addedAt: "x" },
      { word: "banana", language: "zh" as "zh", addedAt: "x" }, // mislabeled: charset wins? no — field wins
    ]);
    expect(english.map((i) => i.word)).toEqual(["apple"]);
    expect(chinese.map((i) => i.word)).toEqual(["苹果", "banana"]);
  });
});
