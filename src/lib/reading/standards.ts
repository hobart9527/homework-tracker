/**
 * Reading Level Standards — Single Source of Truth
 *
 * Sources:
 *   - English: RAZ-Kids levels A-Z, Lexile Grade Level Charts (hub.lexile.com)
 *   - Chinese: 新课标小学语文课程标准 各年级阅读量参考
 *
 * Data source: config/reading-standards.json
 * To adjust generation targets: edit the JSON file only.
 * Both content-generator.ts and quality-gate.ts import from here.
 */

import standardsData from "../../../config/reading-standards.json";
import type { PassageProfile, ReadingQuestionType } from "./types";

export type WordCountRange = { min: number; max: number };

// ─────────────────────────────────────────────
// Raw JSON data interfaces
// ─────────────────────────────────────────────

interface RawEnglishGradeData {
  razLevel: string;
  wordCountMin: number;
  wordCountMax: number;
  wpm: number;
  lexileScore: number;
  chapterCount: number;
  questionsPerChapter: number;
  wordsPerChapter: { min: number; max: number };
  blooms: { literal: number; infer: number; evaluate: number; synthesize: number };
  syntax: { simple: number; compound: number; complex: number };
  vocab: string;
  paragraphSentencesMin?: number;
  paragraphSentencesMax?: number;
  allowOpinion?: boolean;
  themeWords?: number;
}

interface RawChineseGradeData {
  charCountMin: number;
  charCountMax: number;
  wpm: number;
  chapterCount: number;
  questionsPerChapter: number;
  wordsPerChapter: { min: number; max: number };
  blooms: { literal: number; infer: number; evaluate: number; synthesize: number };
  syntax: { simple: number; compound: number; complex: number };
  vocab: string;
}

export interface IBGradeFramework {
  programme: "PYP" | "MYP" | "MYP / DP Prep";
  phase: string;
  primaryTheme: string;
  keyConcepts: string[];
  criteriaFocus: string;
  promptGuidanceEn: string;
  promptGuidanceZh: string;
}

interface RawStandardsData {
  english: Record<string, RawEnglishGradeData>;
  chinese: Record<string, RawChineseGradeData>;
  ibFrameworkByGrade?: Record<string, IBGradeFramework>;
  passageProfiles?: Record<string, RawPassageProfileData>;
}

interface RawPassageProfileData {
  label: string;
  wordCount: { min: number; max: number } | null;
  questionTypes: string[];
  singlePage: boolean;
  wpmTarget: number | null;
}

// ─────────────────────────────────────────────
// 1. Re-export standards from JSON with computed fields
// ─────────────────────────────────────────────

function isEnglishGradeData(v: unknown): v is RawEnglishGradeData {
  return (
    v !== null &&
    typeof v === "object" &&
    "razLevel" in v &&
    typeof (v as Record<string, unknown>).razLevel === "string"
  );
}

function isChineseGradeData(v: unknown): v is RawChineseGradeData {
  return (
    v !== null &&
    typeof v === "object" &&
    "charCountMin" in v &&
    typeof (v as Record<string, unknown>).charCountMin === "number"
  );
}

export const ENGLISH_STANDARDS: Record<number, EnglishGradeStandard> = Object.fromEntries(
  Object.entries((standardsData as unknown as RawStandardsData).english)
    .filter(([, data]) => isEnglishGradeData(data))
    .map(([grade, data]) => [
      Number(grade),
      {
        razLevel: data.razLevel,
        wordCountRange: { min: data.wordCountMin, max: data.wordCountMax },
        wpm: data.wpm,
        readingMinutes: {
          min: Math.ceil(data.wordCountMin / data.wpm),
          max: Math.ceil(data.wordCountMax / data.wpm),
        },
        lexileScore: data.lexileScore,
        chapterCount: data.chapterCount,
        questionsPerChapter: data.questionsPerChapter,
        wordsPerChapter: data.wordsPerChapter,
        blooms: data.blooms,
        syntax: data.syntax,
        vocab: data.vocab,
        paragraphSentencesMin: data.paragraphSentencesMin ?? 3,
        paragraphSentencesMax: data.paragraphSentencesMax ?? 7,
        allowOpinion: data.allowOpinion ?? false,
        themeWords: data.themeWords ?? 4,
      },
    ])
);

export const CHINESE_STANDARDS: Record<number, ChineseGradeStandard> = Object.fromEntries(
  Object.entries((standardsData as unknown as RawStandardsData).chinese)
    .filter(([, data]) => isChineseGradeData(data))
    .map(([grade, data]) => [
      Number(grade),
      {
        wordCountRange: { min: data.charCountMin, max: data.charCountMax },
        charCountRange: { min: data.charCountMin, max: data.charCountMax },
        wpm: data.wpm,
        readingMinutes: {
          min: Math.ceil(data.charCountMin / data.wpm),
          max: Math.ceil(data.charCountMax / data.wpm),
        },
        chapterCount: data.chapterCount ?? 1,
        questionsPerChapter: data.questionsPerChapter ?? 5,
        wordsPerChapter: data.wordsPerChapter ?? { min: data.charCountMin, max: data.charCountMax },
        blooms: data.blooms ?? { literal: 4, infer: 1, evaluate: 0, synthesize: 0 },
        syntax: data.syntax ?? { simple: 70, compound: 30, complex: 0 },
        vocab: data.vocab ?? "",
        paragraphSentencesMin: 3,
        paragraphSentencesMax: 7,
        allowOpinion: false,
        themeWords: 4,
      },
    ])
);

// ─────────────────────────────────────────────
// 2. Helper functions
// ─────────────────────────────────────────────

export function getEnglishStandard(grade: number): EnglishGradeStandard {
  const g = Math.min(Math.max(grade, 1), 10);
  return ENGLISH_STANDARDS[g];
}

export function getChineseStandard(grade: number): ChineseGradeStandard {
  const g = Math.min(Math.max(grade, 1), 10);
  return CHINESE_STANDARDS[g];
}

export function getWordCountRange(
  language: "en" | "zh",
  grade: number
): WordCountRange {
  return language === "en"
    ? getEnglishStandard(grade).wordCountRange
    : getChineseStandard(grade).charCountRange; // Chinese uses char count
}

export function getWPM(language: "en" | "zh", grade: number): number {
  return language === "en"
    ? getEnglishStandard(grade).wpm
    : getChineseStandard(grade).wpm;
}

export function getReadingMinutes(
  language: "en" | "zh",
  grade: number
): { min: number; max: number } {
  return language === "en"
    ? getEnglishStandard(grade).readingMinutes
    : getChineseStandard(grade).readingMinutes;
}

// ─────────────────────────────────────────────
// 4. New helpers: chapter & generation config
// ─────────────────────────────────────────────

export function getChapterCount(grade: number, language: "en" | "zh"): number {
  return language === "en"
    ? getEnglishStandard(grade).chapterCount
    : getChineseStandard(grade).chapterCount;
}

export function getQuestionsPerChapter(grade: number, language: "en" | "zh"): number {
  return language === "en"
    ? getEnglishStandard(grade).questionsPerChapter
    : getChineseStandard(grade).questionsPerChapter;
}

export function getTotalQuestionCount(grade: number, language: "en" | "zh"): number {
  const chapters = getChapterCount(grade, language);
  const perChapter = getQuestionsPerChapter(grade, language);
  return chapters * perChapter;
}

export function getBloomDistribution(grade: number, language: "en" | "zh"): { literal: number; infer: number; evaluate: number; synthesize: number } {
  return language === "en"
    ? getEnglishStandard(grade).blooms
    : getChineseStandard(grade).blooms;
}

export function getSyntaxDistribution(grade: number, language: "en" | "zh"): { simple: number; compound: number; complex: number } {
  return language === "en"
    ? getEnglishStandard(grade).syntax
    : getChineseStandard(grade).syntax;
}

export function getVocabScope(grade: number, language: "en" | "zh"): string {
  return language === "en"
    ? getEnglishStandard(grade).vocab
    : getChineseStandard(grade).vocab;
}

export function getWordsPerChapter(grade: number, language: "en" | "zh"): { min: number; max: number } {
  return language === "en"
    ? getEnglishStandard(grade).wordsPerChapter
    : getChineseStandard(grade).wordsPerChapter;
}

// ─────────────────────────────────────────────
// 5. Question type map (SSOT from reading-standards.json)
// ─────────────────────────────────────────────

export interface QuestionTypeEntry {
  bloom: string;
  criticalThinking: boolean;
  en: string;
  zh: string;
  prompt_en: string;
  prompt_zh: string;
}

const QUESTION_TYPE_MAP: Record<string, QuestionTypeEntry> =
  (standardsData as unknown as { questionTypes: Record<string, QuestionTypeEntry> }).questionTypes;

/**
 * Returns the canonical question type map. Each key is a question_type string
 * (e.g. "detail", "inference", "main_idea", "sequence", "vocabulary").
 *
 * `criticalThinking: true` means the type counts toward the IB critical-thinking
 * ratio (inference + main_idea + sequence).
 */
export function getQuestionTypeMap(): Record<string, QuestionTypeEntry> {
  return QUESTION_TYPE_MAP;
}

/**
 * Returns the set of question_type values that count as critical thinking.
 */
export function getCriticalThinkingTypes(): Set<string> {
  return new Set(
    Object.entries(QUESTION_TYPE_MAP)
      .filter(([, entry]) => entry.criticalThinking)
      .map(([type]) => type)
  );
}

/**
 * Given a bloom level key (literal/infer/evaluate/synthesize), return the
 * canonical question_type for the target language.
 */
export function bloomToQuestionType(bloom: string, language: "en" | "zh"): string {
  for (const entry of Object.values(QUESTION_TYPE_MAP)) {
    if (entry.bloom === bloom) return entry[language];
  }
  return "detail";
}

/**
 * Canonical question types matching the DB CHECK constraint and the SSOT
 * questionTypes map.  Always 5 values — "evaluate" and "synthesize" are Bloom
 * level names, not question_type names (evaluate → main_idea, synthesize → sequence).
 */
const CANONICAL_QUESTION_TYPES = new Set([
  "main_idea", "detail", "inference", "vocabulary", "sequence",
]);

/**
 * Exam question types added by migration 072 for exam Passage Profiles
 * (ssat_passage / toefl_passage). Never emitted for general_ib generation.
 */
export const EXAM_QUESTION_TYPES = new Set([
  "tone_attitude", "literary_device", "insert_text", "negative_factual", "prose_summary",
]);

/**
 * Normalize LLM question-type output.  Documented aliases
 * ("infer" → "inference", "vocab" → "vocabulary", "evaluate" → "main_idea",
 * "synthesize" → "sequence", etc.) and the five exam types map as before.
 * An unrecognized string KEEPS its normalized identity instead of being
 * silently relabeled to `detail`: the read-time renderer falls back to a
 * plain MCQ for unknown types, and the DB CHECK constraint rejects
 * unsupported types explicitly at write time.  Only non-string input (no
 * identity to preserve) still coerces to `detail`.
 */
export function coerceQuestionType(raw: unknown): ReadingQuestionType {
  if (typeof raw !== "string") return "detail";
  const key = raw.trim().toLowerCase().replace(/\s+/g, "_");
  if (key === "") return "detail";
  const aliasMap: Record<string, ReadingQuestionType> = {
    main_idea: "main_idea",
    mainidea: "main_idea",
    detail: "detail",
    details: "detail",
    inference: "inference",
    infer: "inference",
    vocabulary: "vocabulary",
    vocab: "vocabulary",
    sequence: "sequence",
    sequencing: "sequence",
    order: "sequence",
    evaluate: "main_idea",
    evaluation: "main_idea",
    synthesize: "sequence",
    synthesis: "sequence",
    tone_attitude: "tone_attitude",
    tone: "tone_attitude",
    attitude: "tone_attitude",
    literary_device: "literary_device",
    literary_devices: "literary_device",
    rhetoric: "literary_device",
    rhetorical_device: "literary_device",
    insert_text: "insert_text",
    insertion: "insert_text",
    sentence_insertion: "insert_text",
    negative_factual: "negative_factual",
    negative_fact: "negative_factual",
    except: "negative_factual",
    prose_summary: "prose_summary",
    summary: "prose_summary",
  };
  if (aliasMap[key]) return aliasMap[key];
  if (CANONICAL_QUESTION_TYPES.has(key)) return key as ReadingQuestionType;
  if (EXAM_QUESTION_TYPES.has(key)) return key as ReadingQuestionType;
  // Unsupported generated type: preserve its normalized identity so it is
  // never silently relabeled to `detail` (design.md "unknown or new types
  // never crash old articles"; the DB CHECK rejects it explicitly).
  return key as ReadingQuestionType;
}

export function gradeHasChapters(grade: number, language: "en" | "zh"): boolean {
  return getChapterCount(grade, language) > 1;
}

// ─────────────────────────────────────────────
// 6. Passage Profiles (exam presets; SCEN-READ-01..16)
// ─────────────────────────────────────────────

export interface PassageProfileSpec {
  profile: PassageProfile;
  label: string;
  /** Profile word-count band; null means no profile-level band (general_ib). */
  wordCountRange: WordCountRange | null;
  questionTypes: string[];
  /** Exam passages render single-page (no chapter/paged navigation). */
  singlePage: boolean;
  /** Advisory WPM pacing target; null means no indicator. */
  wpmTarget: number | null;
}

const GENERAL_IB_SPEC: PassageProfileSpec = {
  profile: "general_ib",
  label: "General IB",
  wordCountRange: null,
  questionTypes: ["main_idea", "detail", "inference", "vocabulary", "sequence"],
  singlePage: false,
  wpmTarget: null,
};

export const PASSAGE_PROFILES: Record<PassageProfile, PassageProfileSpec> = (() => {
  const raw = (standardsData as unknown as RawStandardsData).passageProfiles ?? {};
  const build = (profile: PassageProfile): PassageProfileSpec => {
    const entry = raw[profile];
    if (!entry) return GENERAL_IB_SPEC;
    return {
      profile,
      label: entry.label,
      wordCountRange: entry.wordCount ? { min: entry.wordCount.min, max: entry.wordCount.max } : null,
      questionTypes: entry.questionTypes,
      singlePage: entry.singlePage,
      wpmTarget: entry.wpmTarget ?? null,
    };
  };
  return {
    general_ib: build("general_ib"),
    ssat_passage: build("ssat_passage"),
    toefl_passage: build("toefl_passage"),
  };
})();

export function isPassageProfile(value: unknown): value is PassageProfile {
  return value === "general_ib" || value === "ssat_passage" || value === "toefl_passage";
}

/**
 * Read-path resolution (SCEN-READ-01): missing/empty profile defaults to
 * `general_ib` so every pre-migration article reads as a general article.
 */
export function resolvePassageProfile(raw: unknown): PassageProfile {
  if (raw === null || raw === undefined || raw === "") return "general_ib";
  if (isPassageProfile(raw)) return raw;
  return "general_ib";
}

/**
 * Write-path validation (SCEN-READ-02): a writer submitting an unsupported
 * Passage Profile is rejected; callers must preserve the previous value.
 * Throws on anything outside the three supported values.
 */
export function requirePassageProfile(raw: unknown): PassageProfile {
  if (isPassageProfile(raw)) return raw;
  throw new Error(`Unsupported passage profile: ${String(raw)}`);
}

export function getPassageProfileSpec(profile: PassageProfile): PassageProfileSpec {
  return PASSAGE_PROFILES[profile];
}

export function isExamPassageProfile(profile: unknown): boolean {
  return profile === "ssat_passage" || profile === "toefl_passage";
}

/**
 * Validate a passage word count against its profile band (SCEN-READ-03/04).
 * general_ib has no profile-level band and always passes here; grade-level
 * bands still apply via getWordCountRange.
 */
export function validatePassageWordCount(
  profile: PassageProfile,
  wordCount: number
): { ok: boolean; reason?: string } {
  const band = getPassageProfileSpec(profile).wordCountRange;
  if (!band) return { ok: true };
  if (wordCount < band.min || wordCount > band.max) {
    return {
      ok: false,
      reason: `word count ${wordCount} outside ${profile} band ${band.min}-${band.max}`,
    };
  }
  return { ok: true };
}

/**
 * Returns IB Programme Framework guidelines for a specific grade level (G1-G10).
 */
export function getIBFrameworkByGrade(grade: number): IBGradeFramework {
  const clamped = Math.min(Math.max(Math.round(grade), 1), 10);
  const frameworks = (standardsData as unknown as RawStandardsData).ibFrameworkByGrade;
  if (frameworks && frameworks[String(clamped)]) {
    return frameworks[String(clamped)];
  }
  // Fallback default
  if (clamped <= 4) {
    return {
      programme: "PYP",
      phase: `PYP Phase ${clamped}`,
      primaryTheme: "Where we are in place and time",
      keyConcepts: ["Form", "Causation", "Connection"],
      criteriaFocus: "Inference & Observation",
      promptGuidanceEn: "Inquiry into nature, communities, and changes.",
      promptGuidanceZh: "探究自然与生活变迁，注重因果与联系。",
    };
  }
  return {
    programme: "MYP",
    phase: `MYP Phase ${clamped - 4}`,
    primaryTheme: "Scientific and technical innovation",
    keyConcepts: ["Systems", "Perspective"],
    criteriaFocus: "Critical Analysis & Evidence Evaluation",
    promptGuidanceEn: "Analytical inquiry with contrasting perspectives.",
    promptGuidanceZh: "辩证思辨与论据评析，多重视角呈现。",
  };
}

// ─────────────────────────────────────────────
// 3. Type definitions (derived from JSON structure)
// ─────────────────────────────────────────────

export interface EnglishGradeStandard {
  razLevel: string;
  wordCountRange: { min: number; max: number };
  wpm: number;                          // words per minute (reading fluency)
  readingMinutes: { min: number; max: number };
  lexileScore: number;                  // typical mid-point Lexile score
  // Chapter & generation config
  chapterCount: number;
  questionsPerChapter: number;
  wordsPerChapter: { min: number; max: number };
  blooms: { literal: number; infer: number; evaluate: number; synthesize: number };
  syntax: { simple: number; compound: number; complex: number };
  vocab: string;
  paragraphSentencesMin: number;
  paragraphSentencesMax: number;
  allowOpinion: boolean;
  themeWords: number;
}

export interface ChineseGradeStandard {
  wordCountRange: { min: number; max: number };
  charCountRange: { min: number; max: number }; // for Chinese char counting
  wpm: number;                          // 字/分钟
  readingMinutes: { min: number; max: number };
  chapterCount: number;
  questionsPerChapter: number;
  wordsPerChapter: { min: number; max: number };
  blooms: { literal: number; infer: number; evaluate: number; synthesize: number };
  syntax: { simple: number; compound: number; complex: number };
  vocab: string;
  paragraphSentencesMin: number;
  paragraphSentencesMax: number;
  allowOpinion: boolean;
  themeWords: number;
}