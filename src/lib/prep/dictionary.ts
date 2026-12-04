/**
 * English dictionary lookup for Prep vocabulary. The local lexicon is the
 * first source; the OpenAI-compatible provider is the fallback. A word that
 * neither source resolves returns null, and the caller surfaces an explicit
 * not-found result instead of creating a vocabulary card.
 */
import OpenAI from "openai";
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
  // Own-property lookup: inherited members (constructor, toString, __proto__)
  // must never resolve to a lexicon hit.
  if (Object.prototype.hasOwnProperty.call(LOCAL_LEXICON, normalized)) {
    return LOCAL_LEXICON[normalized];
  }
  if (fallback) {
    return fallback(normalized);
  }
  return null;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible fallback provider
// ---------------------------------------------------------------------------

/** Bounded provider timeout; a slow provider never hangs the route. */
const PROVIDER_TIMEOUT_MS = 8000;

let _providerClient: OpenAI | null = null;

/**
 * Reuses the same provider env contract as
 * src/lib/reading/content-generator.ts (MINIMAX_API_KEY / OPENAI_API_KEY,
 * base URL, model alias). No new provider abstraction is introduced.
 */
function getProviderClient(): OpenAI {
  if (!_providerClient) {
    const miniMaxKey = process.env.MINIMAX_API_KEY;
    _providerClient = new OpenAI({
      apiKey: miniMaxKey || process.env.OPENAI_API_KEY || "",
      baseURL: miniMaxKey
        ? "https://api.minimaxi.com/v1"
        : (process.env.OPENAI_BASE_URL || "https://api.minimaxi.com/v1"),
      timeout: PROVIDER_TIMEOUT_MS,
      maxRetries: 0,
    });
  }
  return _providerClient;
}

function getProviderModel(): string {
  if (process.env.MINIMAX_API_KEY) return "MiniMax-M2.7";
  return process.env.OPENAI_READING_MODEL || "MiniMax-M2.7";
}

const VOCAB_TIERS: readonly PrepVocabTier[] = ["tier_1", "tier_2", "tier_3"];

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Strict normalization of a provider payload. Anything malformed returns
 * null; the provider's word is never trusted over the requested headword.
 */
export function normalizeProviderEntry(
  word: string,
  payload: unknown
): EnglishDictionaryEntry | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const raw = payload as Record<string, unknown>;

  const definitionEn = raw.definitionEn ?? raw.definition_en;
  if (typeof definitionEn !== "string" || definitionEn.trim() === "") {
    return null;
  }
  const definitionZh = raw.definitionZh ?? raw.definition_zh;
  if (definitionZh !== undefined && definitionZh !== null && typeof definitionZh !== "string") {
    return null;
  }
  const phonetic = raw.phonetic;
  if (phonetic !== undefined && phonetic !== null && typeof phonetic !== "string") {
    return null;
  }
  const synonyms = raw.synonyms;
  if (synonyms !== undefined && synonyms !== null && !isStringArray(synonyms)) {
    return null;
  }
  const antonyms = raw.antonyms;
  if (antonyms !== undefined && antonyms !== null && !isStringArray(antonyms)) {
    return null;
  }
  const vocabTier = raw.vocabTier ?? raw.vocab_tier;
  if (typeof vocabTier !== "string" || !VOCAB_TIERS.includes(vocabTier as PrepVocabTier)) {
    return null;
  }

  let rootsAffixes: EnglishRootsAffixes | null = null;
  const ra = raw.rootsAffixes ?? raw.roots_affixes;
  if (ra !== undefined && ra !== null) {
    if (
      typeof ra !== "object" ||
      Array.isArray(ra) ||
      !isStringArray((ra as Record<string, unknown>).roots) ||
      !isStringArray((ra as Record<string, unknown>).prefixes) ||
      !isStringArray((ra as Record<string, unknown>).suffixes)
    ) {
      return null;
    }
    const shaped = ra as { roots: string[]; prefixes: string[]; suffixes: string[] };
    rootsAffixes = { roots: shaped.roots, prefixes: shaped.prefixes, suffixes: shaped.suffixes };
  }

  return {
    word,
    phonetic: typeof phonetic === "string" ? phonetic : "",
    definitionEn: definitionEn.trim(),
    definitionZh: typeof definitionZh === "string" ? definitionZh : null,
    rootsAffixes,
    synonyms: Array.isArray(synonyms) ? synonyms : [],
    antonyms: Array.isArray(antonyms) ? antonyms : [],
    vocabTier: vocabTier as PrepVocabTier,
  };
}

/**
 * Fallback resolution through the OpenAI-compatible provider with a strict
 * JSON response. Provider errors and malformed payloads resolve to null (not
 * found); a fabricated entry is never returned.
 */
export const openaiEnglishFallback: EnglishDictionaryFallback = async (word) => {
  try {
    const completion = await getProviderClient().chat.completions.create({
      model: getProviderModel(),
      messages: [
        {
          role: "system",
          content:
            "You are an English dictionary for SSAT/TOEFL students. Reply with a single JSON object only, with keys: " +
            "phonetic (string or null), definitionEn (string, required), definitionZh (string or null), " +
            "rootsAffixes ({roots: string[], prefixes: string[], suffixes: string[]} or null), " +
            "synonyms (string[]), antonyms (string[]), vocabTier (one of tier_1, tier_2, tier_3).",
        },
        { role: "user", content: `Define the English headword: ${word}` },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
    });
    const content = completion.choices?.[0]?.message?.content;
    if (!content) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      console.warn("[dictionary fallback] provider returned non-JSON payload");
      return null;
    }
    return normalizeProviderEntry(word, parsed);
  } catch (err) {
    console.warn("[dictionary fallback] provider error:", err);
    return null;
  }
};
