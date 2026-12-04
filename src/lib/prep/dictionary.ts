/**
 * English dictionary lookup for Prep vocabulary. The local lexicon is the
 * first source; an optional fallback provider (e.g. an external dictionary
 * API) can be injected by the route. A word that neither source resolves
 * returns null, and the caller surfaces an explicit not-found result instead
 * of creating a vocabulary card.
 */
import type { PrepVocabTier } from "./contracts";

export type EnglishRootsAffixes = {
  roots: string[];
  prefixes: string[];
  suffixes: string[];
};

export type EnglishDictionaryEntry = {
  word: string;
  phonetic: string;
  definitionEn: string;
  definitionZh: string | null;
  rootsAffixes: EnglishRootsAffixes | null;
  synonyms: string[];
  antonyms: string[];
  vocabTier: PrepVocabTier;
};

export type EnglishDictionaryFallback = (
  word: string
) => Promise<EnglishDictionaryEntry | null>;

/** English headwords: letters with optional internal hyphen/apostrophe. */
export const ENGLISH_WORD_PATTERN = /^[a-z][a-z'-]*[a-z]$|^[a-z]$/i;

export function normalizeEnglishWord(word: string): string {
  return word.trim().toLowerCase();
}

const LOCAL_LEXICON: Record<string, EnglishDictionaryEntry> = {
  candid: {
    word: "candid",
    phonetic: "/ˈkændɪd/",
    definitionEn: "Truthful and straightforward; frank.",
    definitionZh: "坦率的；直言不讳的",
    rootsAffixes: { roots: ["cand (white, glowing)"], prefixes: [], suffixes: ["-id"] },
    synonyms: ["frank", "forthright", "honest"],
    antonyms: ["evasive", "guarded"],
    vocabTier: "tier_2",
  },
  benevolent: {
    word: "benevolent",
    phonetic: "/bəˈnevələnt/",
    definitionEn: "Well-meaning and kindly.",
    definitionZh: "仁慈的；善意的",
    rootsAffixes: {
      roots: ["bene (good)", "vol (wish)"],
      prefixes: [],
      suffixes: ["-ent"],
    },
    synonyms: ["kind", "charitable", "generous"],
    antonyms: ["malevolent", "unkind"],
    vocabTier: "tier_2",
  },
  meticulous: {
    word: "meticulous",
    phonetic: "/məˈtɪkjələs/",
    definitionEn: "Showing great attention to detail; very careful and precise.",
    definitionZh: "一丝不苟的；严谨的",
    rootsAffixes: { roots: ["metus (fear)"], prefixes: [], suffixes: ["-ulous"] },
    synonyms: ["thorough", "precise", "painstaking"],
    antonyms: ["careless", "sloppy"],
    vocabTier: "tier_2",
  },
  resilient: {
    word: "resilient",
    phonetic: "/rɪˈzɪliənt/",
    definitionEn: "Able to recover quickly from difficult conditions.",
    definitionZh: "有韧性的；能迅速恢复的",
    rootsAffixes: { roots: ["salire (to leap)"], prefixes: ["re-"], suffixes: ["-ent"] },
    synonyms: ["tough", "adaptable", "hardy"],
    antonyms: ["fragile", "delicate"],
    vocabTier: "tier_2",
  },
};

/**
 * Resolves an English headword. Returns null when neither the local lexicon
 * nor the fallback provider knows the word.
 */
export async function lookupEnglishWord(
  word: string,
  fallback?: EnglishDictionaryFallback
): Promise<EnglishDictionaryEntry | null> {
  const normalized = normalizeEnglishWord(word);
  if (!ENGLISH_WORD_PATTERN.test(normalized)) {
    return null;
  }
  const local = LOCAL_LEXICON[normalized];
  if (local) {
    return local;
  }
  if (fallback) {
    return fallback(normalized);
  }
  return null;
}
