"use client";

import { useState, useEffect } from "react";
import { IconTrash } from "@/components/ui/icons";
import { createClient } from "@/lib/supabase/client";

interface VocabularyItem {
  word: string;
  language: "zh" | "en";
  pinyin?: string;
  translation?: string;
  articleId?: string;
  contextSentence?: string;
  addedAt: string;
}

export const LEGACY_VOCAB_STORAGE_KEY = "hw-vocabulary-v1";
const STORAGE_KEY = LEGACY_VOCAB_STORAGE_KEY;

export function loadLegacyVocabulary(): VocabularyItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadVocabulary(): VocabularyItem[] {
  return loadLegacyVocabulary();
}

function saveVocabulary(items: VocabularyItem[]) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
}

function isEnglishWord(word: string): boolean {
  return /^[a-zA-Z][a-zA-Z'’-]*$/.test(word.trim());
}

function entryLanguage(item: VocabularyItem): "zh" | "en" {
  if (item.language === "zh" || item.language === "en") return item.language;
  return isEnglishWord(item.word) ? "en" : "zh";
}

/** Minimal auth surface used to resolve the signed-in child (testable seam). */
export interface VocabAuthLike {
  getSession: () => Promise<{ data: { session: { user: { id: string } } | null } }>;
}

/** Resolve the signed-in child id, or null when no child session exists. */
export async function getSessionChildId(
  auth: VocabAuthLike = createClient().auth
): Promise<string | null> {
  try {
    const { data: { session } } = await auth.getSession();
    return session?.user?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Build the RPC-compatible request body for the PREP-2 vocabulary route
 * (`POST /api/prep/vocab`): `childId` is checked against the session and
 * `payload` keys match `prep_save_vocab_card` (sourceArticleId,
 * contextSentence). `language` is not part of the RPC contract — English
 * words are the only exam-lookup path, and the RPC lowercases the word.
 */
export function buildVocabSaveBody(entry: {
  word: string;
  articleId?: string;
  contextSentence?: string;
}, childId: string): {
  childId: string;
  word: string;
  payload: { sourceArticleId?: string; contextSentence?: string };
} {
  return {
    childId,
    word: entry.word.trim(),
    payload: {
      ...(entry.articleId ? { sourceArticleId: entry.articleId } : {}),
      ...(entry.contextSentence ? { contextSentence: entry.contextSentence } : {}),
    },
  };
}

/**
 * Split legacy `hw-vocabulary-v1` entries by language (SCEN-VOC-13).
 * English entries are import candidates; Chinese entries always stay in the
 * legacy collection.
 */
export function partitionLegacyEntries(items: VocabularyItem[]): {
  english: VocabularyItem[];
  chinese: VocabularyItem[];
} {
  const english: VocabularyItem[] = [];
  const chinese: VocabularyItem[] = [];
  for (const item of items) {
    (entryLanguage(item) === "en" ? english : chinese).push(item);
  }
  return { english, chinese };
}

/**
 * Build the import payload for legacy English entries (SCEN-VOC-14):
 * English only, deduplicated case-insensitively by word so a duplicated
 * legacy entry cannot create two cards.
 */
export function buildLegacyImportPayload(items: VocabularyItem[]): Array<{
  word: string;
  language: "en";
  articleId?: string;
  contextSentence?: string;
}> {
  const { english } = partitionLegacyEntries(items);
  const seen = new Set<string>();
  const payload: Array<{ word: string; language: "en"; articleId?: string; contextSentence?: string }> = [];
  for (const item of english) {
    const key = item.word.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    payload.push({
      word: item.word.trim(),
      language: "en",
      ...(item.articleId ? { articleId: item.articleId } : {}),
      ...(item.contextSentence ? { contextSentence: item.contextSentence } : {}),
    });
  }
  return payload;
}

/**
 * Explicit legacy import (SCEN-VOC-14). Only runs when the child confirms.
 * Posts each deduplicated English entry through the existing
 * `POST /api/prep/vocab` route (there is no import endpoint): the server
 * attributes cards to the signed-in child and upserts per (child_id, word),
 * so re-importing never creates duplicate cards. The legacy
 * `hw-vocabulary-v1` collection is PRESERVED — imported entries stay there
 * and only the child's explicit remove action deletes entries
 * (SCEN-VOC-13/14); the Supabase side is the canonical card store.
 * Returns the imported count and the per-word failures; a partial failure
 * does not crash the collection (SCEN-VOC-14 / SCEN-READ-13 explicit states).
 */
export async function importLegacyEnglishVocabulary(
  fetchImpl: typeof fetch = fetch,
  auth?: Parameters<typeof getSessionChildId>[0]
): Promise<{
  imported: number;
  failed: Array<{ word: string; status: number }>;
  remaining: VocabularyItem[];
}> {
  const items = loadLegacyVocabulary();
  const payload = buildLegacyImportPayload(items);
  if (payload.length === 0) {
    return { imported: 0, failed: [], remaining: items };
  }

  const childId = await getSessionChildId(auth);
  if (!childId) {
    // No child session — nothing can be attributed; fail without a request.
    throw new Error("Legacy vocabulary import failed: not signed in as a child");
  }

  const failed: Array<{ word: string; status: number }> = [];
  for (const entry of payload) {
    try {
      const response = await fetchImpl("/api/prep/vocab", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          buildVocabSaveBody(
            { word: entry.word, articleId: entry.articleId, contextSentence: entry.contextSentence },
            childId
          )
        ),
      });
      if (!response.ok) {
        // Show errors per word (SCEN-READ-13); the collection stays usable.
        failed.push({ word: entry.word, status: response.status });
      }
    } catch {
      // Transport-level rejection (e.g. TypeError "Failed to fetch"): record
      // this word as failed and continue with the remaining words so later
      // entries still import and partial results are kept.
      failed.push({ word: entry.word, status: 0 });
    }
  }

  return {
    imported: payload.length - failed.length,
    failed,
    // Legacy storage is intentionally untouched (SCEN-VOC-13).
    remaining: items,
  };
}

/**
 * Save a word tapped in the reader to the child-owned vocabulary store
 * (SCEN-READ-12 / SCEN-VOC-04). Resolves the authenticated child id and posts
 * the RPC-compatible body to the PREP-2 route, which upserts one card per
 * (child_id, word) and attributes it to the signed-in child; the payload
 * carries the source article and context sentence when known.
 */
export async function saveVocabularyWord(
  entry: {
    word: string;
    language: "zh" | "en";
    articleId?: string;
    contextSentence?: string;
  },
  fetchImpl: typeof fetch = fetch,
  auth?: Parameters<typeof getSessionChildId>[0]
): Promise<boolean> {
  const childId = await getSessionChildId(auth);
  if (!childId) return false;
  const response = await fetchImpl("/api/prep/vocab", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildVocabSaveBody(entry, childId)),
  });
  return response.ok;
}

export function useVocabulary() {
  const [items, setItems] = useState<VocabularyItem[]>([]);

  useEffect(() => {
    setItems(loadVocabulary());
  }, []);

  const addWord = (
    word: string,
    language: "zh" | "en",
    pinyin?: string,
    extra?: { translation?: string; articleId?: string; contextSentence?: string }
  ) => {
    setItems((prev) => {
      const existing = prev.find((i) => i.word === word);
      // Upsert: one entry per word — update in place rather than duplicating.
      if (existing) {
        const next = prev.map((i) =>
          i.word === word
            ? {
                ...i,
                pinyin: pinyin ?? i.pinyin,
                translation: extra?.translation ?? i.translation,
                articleId: extra?.articleId ?? i.articleId,
                contextSentence: extra?.contextSentence ?? i.contextSentence,
              }
            : i
        );
        saveVocabulary(next);
        return next;
      }
      const next = [
        ...prev,
        {
          word,
          language,
          pinyin,
          translation: extra?.translation,
          articleId: extra?.articleId,
          contextSentence: extra?.contextSentence,
          addedAt: new Date().toISOString(),
        },
      ];
      saveVocabulary(next);
      return next;
    });
  };

  const removeWord = (word: string) => {
    setItems((prev) => {
      const next = prev.filter((i) => i.word !== word);
      saveVocabulary(next);
      return next;
    });
  };

  return { items, addWord, removeWord };
}

export function VocabularyCollection({ onClose }: { onClose?: () => void }) {
  const { items, removeWord } = useVocabulary();
  const englishLegacy = partitionLegacyEntries(items).english;
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [failedWords, setFailedWords] = useState<string[]>([]);
  const [importedCount, setImportedCount] = useState(0);

  const handleImport = async () => {
    // Explicit child action required (SCEN-VOC-14) — never auto-imports.
    setImporting(true);
    setImportError(null);
    setFailedWords([]);
    try {
      const result = await importLegacyEnglishVocabulary();
      setImportedCount(result.imported);
      // Per-word errors: each failed word is shown explicitly (SCEN-READ-13);
      // a partial failure leaves the collection usable for the rest.
      if (result.failed.length > 0) {
        setFailedWords(result.failed.map((f) => f.word));
        setImportError("部分生词导入失败");
      }
    } catch {
      setImportError("导入失败，请稍后重试");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-bold text-forest-800">生词本</h3>
        {onClose && (
          <button onClick={onClose} className="text-ink-400 hover:text-ink-600">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        )}
      </div>

      {englishLegacy.length > 0 && (
        <div className="rounded-xl bg-honey-100 border border-honey-200 p-3">
          <p className="text-sm text-honey-800 mb-2">
            发现 {englishLegacy.length} 个英文生词可以导入到你的词汇卡
          </p>
          <button
            onClick={handleImport}
            disabled={importing}
            className="w-full py-2 rounded-lg bg-primary text-white text-sm font-medium disabled:opacity-50"
          >
            {importing ? "导入中..." : "导入英文生词"}
          </button>
          {importError && (
            <p className="text-xs text-coral-600 mt-1">{importError}</p>
          )}
          {failedWords.length > 0 && (
            <p className="text-xs text-coral-600 mt-1" data-testid="import-failed-words">
              导入失败：{failedWords.join("、")}
            </p>
          )}
        </div>
      )}
      {importedCount > 0 && (
        <p className="text-sm text-forest-600" data-testid="import-success-count">已导入 {importedCount} 个英文生词</p>
      )}

      {items.length === 0 ? (
        <div className="text-center py-8 text-ink-400">
          <div className="text-3xl mb-2">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-10 h-10 mx-auto text-ink-300">
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
            </svg>
          </div>
          <p>阅读时查词会自动收录到这里</p>
        </div>
      ) : (
        <div className="space-y-2 max-h-[50vh] overflow-y-auto">
          {items.map((item) => (
            <div
              key={item.word}
              className="flex items-center justify-between p-3 rounded-xl bg-cream-50 hover:bg-cream-100 transition-colors"
            >
              <div>
                <div className="font-bold text-forest-800">{item.word}</div>
                {item.pinyin && (
                  <div className="text-sm text-ink-500">{item.pinyin}</div>
                )}
              </div>
              <button
                onClick={() => removeWord(item.word)}
                className="text-ink-400 hover:text-coral-500 transition-colors"
              >
                <IconTrash className="w-4 h-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
