import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_VOCAB_STORAGE_KEY,
  buildLegacyImportPayload,
  importLegacyEnglishVocabulary,
  loadLegacyVocabulary,
  partitionLegacyEntries,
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
  it("imports English entries once, deduplicated, leaving Chinese entries in the legacy collection", async () => {
    seedLegacy([
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "Apple", language: "en", addedAt: "2026-01-02T00:00:00Z" },
      { word: "香蕉", language: "zh", addedAt: "2026-01-01T00:00:00Z" },
    ]);

    const payload = buildLegacyImportPayload(loadLegacyVocabulary());
    // Duplicate "apple"/"Apple" collapses to one card candidate.
    expect(payload).toHaveLength(1);
    expect(payload[0].word.toLowerCase()).toBe("apple");
    expect(payload[0].language).toBe("en");

    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const result = await importLegacyEnglishVocabulary(fetchImpl);

    expect(result.imported).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe("/api/prep/vocab/import");
    expect((init as RequestInit).method).toBe("POST");
    const body = JSON.parse(String((init as RequestInit).body));
    // No child id in the payload — the server attributes cards to the
    // signed-in child.
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).not.toHaveProperty("childId");

    // Chinese entries remain in the legacy collection.
    const remaining = loadLegacyVocabulary();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].word).toBe("香蕉");
  });

  it("failed import keeps every legacy entry untouched", async () => {
    const legacy = [
      { word: "apple", language: "en", addedAt: "2026-01-01T00:00:00Z" },
      { word: "苹果", language: "zh", addedAt: "2026-01-01T00:00:00Z" },
    ];
    seedLegacy(legacy);

    const fetchImpl = vi.fn(async () => ({ ok: false, status: 500 }) as Response);
    await expect(importLegacyEnglishVocabulary(fetchImpl)).rejects.toThrow(/import failed/);

    expect(loadLegacyVocabulary()).toEqual(legacy);
  });

  it("no English entries means no network call", async () => {
    seedLegacy([{ word: "苹果", language: "zh", addedAt: "2026-01-01T00:00:00Z" }]);
    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const result = await importLegacyEnglishVocabulary(fetchImpl);
    expect(result.imported).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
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
