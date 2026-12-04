import OpenAI from "openai";
import { calculateObjectiveDifficulty } from "./difficulty";
import {
  getWordCountRange,
  getTotalQuestionCount,
  getChapterCount,
  getQuestionsPerChapter,
  getBloomDistribution,
  getSyntaxDistribution,
  getVocabScope,
  getWordsPerChapter,
  gradeHasChapters,
  getEnglishStandard,
  getChineseStandard,
  bloomToQuestionType,
  getQuestionTypeMap,
  coerceQuestionType,
  getIBFrameworkByGrade,
  getPassageProfileSpec,
  validatePassageWordCount,
  isExamPassageProfile,
} from "./standards";
import { parseJsonWithRecovery } from "./json-recovery";
import type { GeneratedArticle, GeneratedQuestion, ArticleChapter, EvidenceSpan, GenerationRoute, PassageProfile, VocabTierFocus } from "./types";

let _openai: OpenAI | null = null;
/** True when using MiniMax API directly (no proxy). */
function isDirectMiniMax(): boolean {
  return !!process.env.MINIMAX_API_KEY;
}
function getOpenAI(): OpenAI {
  if (!_openai) {
    const miniMaxKey = process.env.MINIMAX_API_KEY;
    _openai = new OpenAI({
      apiKey: miniMaxKey || process.env.OPENAI_API_KEY || "",
      baseURL: miniMaxKey ? "https://api.minimaxi.com/v1" : (process.env.OPENAI_BASE_URL || "https://api.minimaxi.com/v1"),
    });
  }
  return _openai;
}
/** Return correct model name: MiniMax native model when direct, proxy alias when via 9router. */
function getModel(): string {
  if (isDirectMiniMax()) return "MiniMax-M2.7";
  return process.env.OPENAI_READING_MODEL || "MiniMax-M2.7";
}
// ---------------------------------------------------------------------------
// Token usage tracking — module-level accumulator
// ---------------------------------------------------------------------------

interface TokenUsage {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

let _sessionUsage: TokenUsage = { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

export function resetTokenUsage(): void {
  _sessionUsage = { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

export function getTokenUsage(): TokenUsage {
  return { ..._sessionUsage };
}

// ---------------------------------------------------------------------------
// LLM call wrapper — per-call 429 retry with exponential backoff
// ---------------------------------------------------------------------------
async function callLLM(
  params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  const MAX_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await getOpenAI().chat.completions.create(params);
      if (result.usage) {
        _sessionUsage.calls++;
        _sessionUsage.prompt_tokens += result.usage.prompt_tokens ?? 0;
        _sessionUsage.completion_tokens += result.usage.completion_tokens ?? 0;
        _sessionUsage.total_tokens += result.usage.total_tokens ?? 0;
      }
      return result;
    } catch (err: any) {
      const status = err?.status || err?.response?.status;
      const is429 = status === 429;
      const is5xx = status != null && status >= 500 && status < 600;
      const isNetwork = !status && (err?.code === "ECONNRESET" || err?.code === "ETIMEDOUT" || err?.message?.includes("timeout"));
      if ((is429 || is5xx || isNetwork) && attempt < MAX_RETRIES) {
        const waitSec = is429 ? Math.min(15 * (attempt + 1), 60) : 5 * (attempt + 1);
        console.warn(`[callLLM] ${status || "network"} error (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retry in ${waitSec}s`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }
      throw err;
    }
  }
  throw new Error("callLLM: unreachable");
}


// ---------------------------------------------------------------------------
// Types
// The canonical types live in ./types.ts and are re-exported from index.ts.
// ---------------------------------------------------------------------------

export interface GenerateArticleOptions {
  sourceText: string;
  sourceUrl?: string;
  gradeLevel: number;
  category: string;
  topicKey: string;
}

// ---------------------------------------------------------------------------
// New unified API types
// ---------------------------------------------------------------------------

export type LevelVariant = "L1" | "L2" | "L3";

export interface GenerateReadingOptions {
  topicKey: string;
  language: "zh" | "en";
  category: string;
  // schoolGrade is the primary driver — maps directly to reading-standards.json
  schoolGrade?: number;
  // levelVariant for L1/L2/L3 backward compat (maps to L1→3, L2→6, L3→8)
  levelVariant?: LevelVariant;
  gradeLevel?: number; // deprecated
  sourceText?: string;
  recommendedLevels?: string[];
  contentWarnings?: string[];
  packId?: string;
  packOrder?: number;
  previousTopicSummary?: string;
  route?: "A" | "B" | "C";
  ibTheme?: string;
  textType?: string;
  // Exam Passage Profile request (migration 072). When set, the generated
  // article records the profile, the route used, and the Beck vocabulary
  // tier focus (SCEN-READ-15).
  passageProfile?: PassageProfile;
  vocabTierFocus?: VocabTierFocus;
}

/**
 * Resolve the Beck vocabulary tier focus for a generation request.
 * Explicit `vocabTierFocus` wins; otherwise exam profiles imply a tier
 * (SSAT → tier_2, TOEFL → tier_3). general_ib stays untagged.
 */
export function resolveVocabTierFocus(opts: {
  passageProfile?: PassageProfile;
  vocabTierFocus?: VocabTierFocus;
}): VocabTierFocus | undefined {
  if (opts.vocabTierFocus) return opts.vocabTierFocus;
  if (opts.passageProfile === "ssat_passage") return "tier_2";
  if (opts.passageProfile === "toefl_passage") return "tier_3";
  return undefined;
}

/** Effective generation route when the caller did not pin one. */
function effectiveRoute(opts: GenerateReadingOptions): GenerationRoute {
  if (opts.route) return opts.route;
  return opts.sourceText && opts.sourceText.trim().length >= 50 ? "B" : "C";
}

// ---------------------------------------------------------------------------
// Passage Profile generation bands (SCEN-READ-03/04)
// ---------------------------------------------------------------------------

/**
 * Profile word-count band that overrides the grade-level band for prompt
 * generation, mirroring `decideRoute` (profile band replaces grade band).
 * Returns null for general_ib / unset profiles — those keep the grade band
 * and every existing prompt unchanged (SCEN-READ-16).
 */
function getProfileWordCountBand(
  opts: GenerateReadingOptions
): { min: number; max: number } | null {
  if (!opts.passageProfile || opts.passageProfile === "general_ib") return null;
  return getPassageProfileSpec(opts.passageProfile).wordCountRange;
}

/**
 * Validate the ACTUAL generated length against the requested profile band on
 * every return path (SCEN-READ-03/04). general_ib has no profile band and
 * always passes, keeping general articles on their previous contract.
 * Out-of-band exam output is REJECTED — never silently returned.
 */
function validateGeneratedPassageBand(
  opts: GenerateReadingOptions,
  article: { content: string; word_count: number; chapters?: Array<{ word_count: number }> }
): void {
  if (!opts.passageProfile || opts.passageProfile === "general_ib") return;
  // Count the actual output, not the LLM-reported word_count: chapters sum
  // when chapterized, otherwise count from the content string. Language is
  // taken from the request opts (GeneratedArticle carries no language field).
  const actualCount = article.chapters && article.chapters.length > 0
    ? article.chapters.reduce((s, ch) => s + (ch.word_count || 0), 0)
    : opts.language === "zh"
      ? (article.content.match(/[一-鿿]/g) || []).length
      : article.content.split(/\s+/).filter(Boolean).length;
  const result = validatePassageWordCount(opts.passageProfile, actualCount);
  if (!result.ok) {
    throw new Error(
      `[passage-band] generated ${opts.passageProfile} passage rejected: ${result.reason}`
    );
  }
}

export interface LocalGeneratedIllustration {
  paragraph_index: number;
  scene_description: string;
}

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

/**
 * Behavior A — derive an effective grade from `recommendedLevels` if present.
 * Parses RAZ level codes (e.g., 'L5' → 5) and returns the upper bound (more
 * challenging side). Falls back to the explicit gradeLevel when the array is
 * empty/undefined or contains no parseable level codes.
 *
 * NEW: When levelVariant is set (L1/L2/L3), maps to a representative grade
 * for backward-compat with gradeLevel-dependent code.
 */
function deriveEffectiveGrade(options: GenerateReadingOptions): number {
  // schoolGrade takes highest precedence
  if (options.schoolGrade !== undefined && options.schoolGrade > 0) {
    return options.schoolGrade;
  }
  if (options.levelVariant) {
    const map: Record<LevelVariant, number> = { L1: 3, L2: 6, L3: 8 };
    return map[options.levelVariant];
  }
  const levels = options.recommendedLevels;
  if (!levels || levels.length === 0) return options.gradeLevel ?? 3;
  const nums = levels
    .map((l) => {
      const m = /^L(\d+)$/i.exec(l.trim());
      return m ? parseInt(m[1], 10) : NaN;
    })
    .filter((n) => Number.isFinite(n));
  if (nums.length === 0) return options.gradeLevel ?? 3;
  return Math.max(...nums);
}

/** Behavior B — age-appropriateness clause (only when raw gradeLevel < 5 AND warnings present). */
function buildAgeGateClauseEn(options: GenerateReadingOptions): string {
  const effectiveGrade = options.levelVariant
    ? ({ L1: 3, L2: 6, L3: 9 } as Record<LevelVariant, number>)[options.levelVariant]
    : (options.gradeLevel ?? 3);
  if (effectiveGrade >= 5) return "";
  const warnings = options.contentWarnings;
  if (!warnings || warnings.length === 0) return "";
  return `\n\nAGE-APPROPRIATENESS: This article must be suitable for a Grade ${effectiveGrade} child. The topic involves [${warnings.join(", ")}]. Use a kid-friendly, calm tone. Do NOT include graphic violence, political controversy, or anything frightening. Focus on factual context and human resilience.`;
}

function buildAgeGateClauseZh(options: GenerateReadingOptions): string {
  const effectiveGrade = options.levelVariant
    ? ({ L1: 3, L2: 6, L3: 9 } as Record<LevelVariant, number>)[options.levelVariant]
    : (options.gradeLevel ?? 3);
  if (effectiveGrade >= 5) return "";
  const warnings = options.contentWarnings;
  if (!warnings || warnings.length === 0) return "";
  return `\n\n适龄性要求：本文须适合${effectiveGrade}年级孩子阅读。题材涉及 [${warnings.join("、")}]。使用儿童友好、平和的语气。禁止血腥暴力描写、政治争议或令人恐惧的内容。聚焦于事实背景和人类的坚韧。`;
}

/** Behavior C — narrative-continuity clause (only when packOrder>1 AND previousTopicSummary present). */
function buildPackContinuityClauseEn(options: GenerateReadingOptions): string {
  if (!options.packOrder || options.packOrder <= 1) return "";
  if (!options.previousTopicSummary) return "";
  return `\n\nNARRATIVE CONTINUITY: This is article ${options.packOrder} in a series. The previous article covered: "${options.previousTopicSummary}". Build on that context naturally without re-explaining basics.`;
}

function buildPackContinuityClauseZh(options: GenerateReadingOptions): string {
  if (!options.packOrder || options.packOrder <= 1) return "";
  if (!options.previousTopicSummary) return "";
  return `\n\n叙事连贯性：这是系列中的第 ${options.packOrder} 篇。上一篇内容为："${options.previousTopicSummary}"。请自然延续语境，不要从头解释基础概念。`;
}

/** Behavior D — single-language lock clause (Q6, ALWAYS injected). */
const LANGUAGE_LOCK_EN =
  "\n\nLANGUAGE LOCK: Produce ONLY English. Do NOT include parallel Chinese translations, glossary entries, or summaries in another language.";
const LANGUAGE_LOCK_ZH =
  "\n\n语言锁定：仅输出中文。请勿夹带英文翻译、术语对照表或其他语言的摘要。注：classical_quote 字段中的 pinyin 和 translation 子字段是允许保留的例外。";

function repairJsonToError(raw: string): string {
  const truncated = raw.slice(0, 300);
  const summary = truncated
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
  return `JSON修复失败，请检查LLM返回。前300字符: "${summary}"`;
}

function displayTopicKey(opts: GenerateReadingOptions): string {
  if (opts.language === "zh") {
    const stripped = opts.topicKey.replace(/^zh-/, '').replace(/-/g, ' ');
    return `${opts.category}：${stripped}`;
  }
  return opts.topicKey;
}

// ---------------------------------------------------------------------------
// Grade-driven prompt builders — reads from reading-standards.json
// ---------------------------------------------------------------------------

function buildGradePromptEn(options: GenerateReadingOptions, grade: number): string {
  const ageGateClause = buildAgeGateClauseEn(options);
  const continuityClause = buildPackContinuityClauseEn(options);
  const ibTheme = options.ibTheme ?? "T1";
  const textType = options.textType ?? "fiction";
  const lang = options.language || "en";

  const enStd = getEnglishStandard(grade);
  // Profile band overrides the grade band (SCEN-READ-03/04), like decideRoute.
  const profileBand = getProfileWordCountBand(options);
  const std = {
    wordCountMin: profileBand?.min ?? getWordCountRange(lang, grade).min,
    wordCountMax: profileBand?.max ?? getWordCountRange(lang, grade).max,
    questionCount: getTotalQuestionCount(grade, lang),
    ...getBloomDistribution(grade, lang),
    ...getSyntaxDistribution(grade, lang),
    allowOpinion: enStd.allowOpinion,
    paragraphSentencesMin: enStd.paragraphSentencesMin,
    paragraphSentencesMax: enStd.paragraphSentencesMax,
    vocab: enStd.vocab,
    themeWords: enStd.themeWords,
  };

  const bloomsBloom = getBloomDistribution(grade, lang);
  const qSpec: Array<{ literal: number; infer: number; evaluate: number; synthesize: number }> = [];
  // Build sequential question spec
  for (let i = 0; i < std.questionCount; i++) {
    // Distribute bloom's evenly across questions
    const pos = i % 4;
    qSpec.push({
      literal: pos === 0 ? 1 : 0,
      infer: pos === 1 ? 1 : 0,
      evaluate: pos === 2 ? 1 : 0,
      synthesize: pos === 3 ? 1 : 0,
    });
  }

  const typeMap = getQuestionTypeMap();

  function qTypeForIndex(idx: number): string {
    const b = qSpec[idx] || qSpec[0];
    if (b.literal && bloomsBloom.literal > 0) return bloomToQuestionType("literal", lang);
    if (b.infer && bloomsBloom.infer > 0) return bloomToQuestionType("infer", lang);
    if (b.evaluate && bloomsBloom.evaluate > 0) return bloomToQuestionType("evaluate", lang);
    if (b.synthesize && bloomsBloom.synthesize > 0) return bloomToQuestionType("synthesize", lang);
    return "detail";
  }

  const questionLines = Array.from({ length: std.questionCount }, (_, i) => {
    const qt = qTypeForIndex(i);
    const entry = typeMap[qt];
    const hint = entry ? entry.prompt_en : `ask a ${qt} question`;
    return `Question #${i + 1}: question_type MUST be "${qt}" — ${hint}`;
  }).join("\n");

  const ibFramework = getIBFrameworkByGrade(grade);

  return `You are an expert children's reading content creator. You are adapting a source text for Grade ${grade} students under the IB ${ibFramework.programme} curriculum framework.

SOURCE TEXT:
${(options.sourceText || "").slice(0, 6000)}

--- GRADE ${grade} SPECIFICATIONS (IB ${ibFramework.programme} ${ibFramework.phase}) ---
CRITICAL: The article MUST be between ${std.wordCountMin} and ${std.wordCountMax} words. Aim for the midpoint (~${Math.round((std.wordCountMin + std.wordCountMax) / 2)} words). Do NOT cut short near the minimum. Provide rich narrative, context, and descriptive detail.
Sentence structure distribution:
  - Simple sentences: ${std.simple}%
  - Compound sentences: ${std.compound}%
  - Complex sentences: ${std.complex}%
Vocabulary: ${std.vocab}
Paragraphs: ${std.paragraphSentencesMin}-${std.paragraphSentencesMax} sentences each
${std.allowOpinion ? "May include opinion, analysis, or argumentation." : "Stay factual and narrative. No opinion or analysis."}

IB PROGRAMME: ${ibFramework.programme} (${ibFramework.phase})
IB PRIMARY THEME: ${ibFramework.primaryTheme}
IB KEY CONCEPTS: ${ibFramework.keyConcepts.join(", ")}
IB CRITERIA FOCUS: ${ibFramework.criteriaFocus}
IB GUIDANCE: ${ibFramework.promptGuidanceEn}

TEXT TYPE: ${textType}
CATEGORY: ${options.category}

--- QUESTIONS (${std.questionCount} total) ---
CRITICAL: Generate EXACTLY ${std.questionCount} questions.
${questionLines}

Each question has 4 options (A/B/C/D), exactly one correct answer.
Difficulty scale: 1 (easiest) to 5 (hardest).

--- IB MYP ENGLISH REQUIREMENTS ---
1. GENRE: "narrative" | "informative" | "opinion" | "literary"
2. AUTHOR'S PURPOSE: "to inform" | "to entertain" | "to persuade" | "to explain"
3. Include figurative language appropriate for Grade ${grade}.

--- OUTPUT FORMAT ---
CRITICAL: Your entire response must be ONLY a valid JSON object. Do NOT include any thinking process, explanations, markdown, code fences, or any text before or after the JSON.

Return ONLY this JSON structure:
{
  "title": "Engaging title for Grade ${grade}",
  "content": "Full article text...",
  "summary": "One-sentence summary (max 30 words)",
  "word_count": number,
  "estimated_minutes": number,
  "difficulty": number (1-5),
  "scene_description": "A single vivid sentence describing a key scene...",
  "genre": "narrative|informative|opinion|literary",
  "author_purpose": "to inform|to entertain|to persuade|to explain",
  "factual_accuracy": {
    "source_facts_declared": ["fact 1", "fact 2"],
    "facts_preserved_count": 2
  },
  "illustrations": [
    { "paragraph_index": 0, "scene_description": "..." }
  ],
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "Reading strategy tip (1-2 sentences), NOT the answer.",
      "explanation": "Why the correct answer is right, in child-friendly language."
    }
  ]
}

${ageGateClause}${continuityClause}${LANGUAGE_LOCK_EN}`;
}

export function buildEnglishPrompt(options: GenerateReadingOptions): string {
  const grade = deriveEffectiveGrade(options);
  return buildGradePromptEn(options, grade);
}

// ---------------------------------------------------------------------------
// Chinese grade-driven prompt — mirrors buildGradePromptEn
// ---------------------------------------------------------------------------

function buildGradePromptZh(options: GenerateReadingOptions, grade: number): string {
  const ageGateClause = buildAgeGateClauseZh(options);
  const continuityClause = buildPackContinuityClauseZh(options);
  const lang = "zh";
  const ibTheme = options.ibTheme ?? "T1";
  const textType = options.textType ?? "fiction";

  const zhStd = getChineseStandard(grade);
  // Profile band overrides the grade band (SCEN-READ-03/04), like decideRoute.
  const profileBand = getProfileWordCountBand(options);
  const std = {
    charCountMin: profileBand?.min ?? getWordCountRange(lang, grade).min,
    charCountMax: profileBand?.max ?? getWordCountRange(lang, grade).max,
    questionCount: getTotalQuestionCount(grade, lang),
    ...getBloomDistribution(grade, lang),
    ...getSyntaxDistribution(grade, lang),
    vocab: zhStd.vocab,
    paragraphSentencesMin: zhStd.paragraphSentencesMin,
    paragraphSentencesMax: zhStd.paragraphSentencesMax,
    allowOpinion: zhStd.allowOpinion,
    themeWords: zhStd.themeWords,
  };

  const bloomsBloom = getBloomDistribution(grade, lang);
  const qSpec: Array<{ literal: number; infer: number; evaluate: number; synthesize: number }> = [];
  for (let i = 0; i < std.questionCount; i++) {
    const pos = i % 4;
    qSpec.push({
      literal: pos === 0 ? 1 : 0,
      infer: pos === 1 ? 1 : 0,
      evaluate: pos === 2 ? 1 : 0,
      synthesize: pos === 3 ? 1 : 0,
    });
  }

  const typeMap = getQuestionTypeMap();

  function qTypeForGradeZh(idx: number): string {
    const b = qSpec[idx] || qSpec[0];
    if (b.literal && bloomsBloom.literal > 0) return bloomToQuestionType("literal", "zh");
    if (b.infer && bloomsBloom.infer > 0) return bloomToQuestionType("infer", "zh");
    if (b.evaluate && bloomsBloom.evaluate > 0) return bloomToQuestionType("evaluate", "zh");
    if (b.synthesize && bloomsBloom.synthesize > 0) return bloomToQuestionType("synthesize", "zh");
    return "detail";
  }

  const questionLines = Array.from({ length: std.questionCount }, (_, i) => {
    const qt = qTypeForGradeZh(i);
    const entry = typeMap[qt];
    const hint = entry ? entry.prompt_zh : `考察${qt}类型`;
    return `题目 #${i + 1}：question_type 必须为 "${qt}" — ${hint}`;
  }).join("\n");

  const ibFramework = getIBFrameworkByGrade(grade);

  return `你是一位专业的中文儿童阅读内容创作专家。你正为 IB ${ibFramework.programme} 框架下的${grade}年级（${ibFramework.phase}）学生创作阅读文章。

主题：${displayTopicKey(options)}
类别：${options.category}
${options.sourceText ? `原文参考：\n${(options.sourceText || "").slice(0, 4000)}\n` : ""}

--- ${grade}年级规格（IB ${ibFramework.programme} ${ibFramework.phase}）---
核心要求：文章字数必须在 ${std.charCountMin} 到 ${std.charCountMax} 字之间（不含标点）。
请以中位数约 ${Math.round((std.charCountMin + std.charCountMax) / 2)} 字为目标进行充分展开叙述与细节刻画，严禁贴着下限草草收尾。
句子结构分布：
  - 简单句：${std.simple}%
  - 并列句：${std.compound}%
  - 复合句：${std.complex}%
词汇范围：${std.vocab}
段落：每段 ${std.paragraphSentencesMin}-${std.paragraphSentencesMax} 句
${std.allowOpinion ? "可包含观点、分析或议论。" : "保持客观叙述。不要夹带个人观点或分析。"}

IB 项目：${ibFramework.programme}（${ibFramework.phase}）
IB 主题探究：${ibFramework.primaryTheme}
IB 核心概念：${ibFramework.keyConcepts.join("、")}
IB 评估焦点：${ibFramework.criteriaFocus}
IB 创作指引：${ibFramework.promptGuidanceZh}

文体：${textType}

--- 题目（共${std.questionCount}道）---
核心要求：生成恰好 ${std.questionCount} 道阅读理解题。
${questionLines}

每道题 4 个选项（A/B/C/D），仅一个正确答案。
难度等级：1（最简单）到 5（最难）。

inference 题目示例（必须模仿此格式生成至少1道类似题目）：
{
  "question_text": "从文中第三段可以推断出，主人公为什么选择了YYY？",
  "question_type": "inference",
  "options": [
    {"label":"A","text":"因为..."},
    {"label":"B","text":"因为..."},
    {"label":"C","text":"因为..."},
    {"label":"D","text":"因为..."}
  ],
  "correct_answer": "B",
  "difficulty": 3,
  "hint": "注意文中关于XXX的描写",
  "explanation": "文中提到...，因此可以推断..."
}

--- IB MYP 中文阅读要求 ---
1. 文体（genre）："记叙文" | "说明文" | "议论文" | "文学散文"
2. 文化关联（cultural_connection）：一句话说明本文涉及的文化关联点
3. ${grade >= 4 ? "至少使用一种修辞手法：比喻、拟人、排比或成语引用" : ""}
4. 包含 classical_quote（成语/古诗词/名言），含原文、拼音和译文

--- 输出格式 ---
核心要求：只返回 JSON。不要包含思考过程、markdown、代码块或额外文字。

返回严格 JSON 结构：
{
  "title": "适合${grade}年级的标题",
  "content": "完整文章内容...",
  "summary": "一句话总结（最多30字）",
  "word_count": number,
  "estimated_minutes": number,
  "difficulty": number (1-5),
  "scene_description": "一句话关键场景描述...",
  "genre": "记叙文|说明文|议论文|文学散文",
  "cultural_connection": "文化关联点一句话描述",
  "classical_quote": { "original": "原文", "pinyin": "拼音", "translation": "译文" },
  "factual_accuracy": {
    "source_facts_declared": ["事实1", "事实2"],
    "facts_preserved_count": 2
  },
  "illustrations": [
    { "paragraph_index": 0, "scene_description": "..." }
  ],
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "答题策略提示（1-2句），不要直接给答案。",
      "explanation": "为什么正确答案是对的，用儿童友好语言解释。"
    }
  ]
}

${ageGateClause}${continuityClause}${LANGUAGE_LOCK_ZH}`;
}

// Route A prompt: article content is passed as-is (no LLM rewrite).
// LLM only generates questions + metadata (summary, scene_description, genre).
// Content/word_count/difficulty/estimated_minutes are computed by caller.
const ROUTE_A_PROMPT_EN =
`You are a children's reading assessment expert. Given a complete article, create comprehension questions and metadata. DO NOT output the article content.

Article:
{{SOURCE_TEXT}}

Create {{QUESTION_COUNT}} comprehension questions.
Question types: {{FOCUS_AREAS}}
Mix of: detail, inference, evaluate (judgment/opinion), sequence (event connections/synthesis), vocabulary, main_idea, synthesize.
Each question MUST have EXACTLY 4 options labeled "A", "B", "C", "D" with non-empty text.
Exactly one correct answer. Difficulty scale: 1 (easiest) to 5 (hardest).

Also provide:
- scene_description: one vivid sentence describing a key scene
- summary: one-sentence summary (max 30 words)
- genre: "narrative"|"informative"|"opinion"|"literary"
- author_purpose: "to inform"|"to entertain"|"to persuade"|"to explain"
- illustrations: 1-2 objects with { paragraph_index, scene_description }

At least 30% of questions MUST be critical-thinking types (inference, evaluate, or sequence).

Question type distribution:
{{QUESTION_DISTRIBUTION}}

Return STRICT JSON:
{
  "summary": "one sentence",
  "scene_description": "key scene description",
  "genre": "narrative|informative|opinion|literary",
  "author_purpose": "to inform|to entertain|to persuade|to explain",
  "illustrations": [{ "paragraph_index": 0, "scene_description": "..." }],
  "questions": [
    {
      "question_text": "What is the main idea of the passage?",
      "question_type": "main_idea",
      "options": [
        {"label":"A","text":"First option text here"},
        {"label":"B","text":"Second option text here"},
        {"label":"C","text":"Third option text here"},
        {"label":"D","text":"Fourth option text here"}
      ],
      "correct_answer": "A",
      "difficulty": 3
    }
  ]
}`;

const ROUTE_A_PROMPT_ZH =
`你是一位中文儿童阅读测评专家。请根据给定的完整文章，创建阅读题和元数据。请勿输出文章正文。

文章：
{{SOURCE_TEXT}}

创建{{QUESTION_COUNT}}道阅读理解题。
题型：{{FOCUS_AREAS}}
混合题型：detail（细节）、inference（推理）、evaluate（评判/观点）、sequence（事件关联/综合）、vocabulary（词汇）、main_idea（主旨）、synthesize（综合）。
每道题必须有且仅有4个选项，标记为"A"、"B"、"C"、"D"，每个选项必须有文字内容。
只有一个正确答案。难度：1（最简单）到5（最难）。

还需提供：
- scene_description：一句话描述关键场景
- summary：一句话总结（最多30字）
- genre：记叙文|说明文|议论文|文学散文
- cultural_connection：一句话文化关联
- classical_quote：{ original, pinyin, translation }

题型分布标注在下方各题具体说明中，请严格按每道题指定的 question_type 执行。

返回严格JSON（每个选项必须包含 label 和 text 字段）：
{
  "summary": "一句话总结",
  "scene_description": "关键场景描述",
  "genre": "记叙文|说明文|议论文|文学散文",
  "cultural_connection": "文化关联描述",
  "classical_quote": { "original": "原文", "pinyin": "拼音", "translation": "译文" },
  "illustrations": [{ "paragraph_index": 0, "scene_description": "..." }],
  "questions": [
    {
      "question_text": "这篇文章的主要内容是什么？",
      "question_type": "main_idea",
      "options": [
        {"label":"A","text":"第一个选项"},
        {"label":"B","text":"第二个选项"},
        {"label":"C","text":"第三个选项"},
        {"label":"D","text":"第四个选项"}
      ],
      "correct_answer": "A",
      "difficulty": 3
    }
  ]
}`;

function buildEnglishRouteAPrompt(options: GenerateReadingOptions): string {
  const effectiveGrade = deriveEffectiveGrade(options);
  const lang = "en";
  const questionCount = effectiveGrade <= 4 ? 5 : 8;
  const focusAreas = effectiveGrade <= 4
    ? "Detail and vocabulary questions (easier)"
    : "Main idea and inference questions (more analytical)";
  const bloomDist = getBloomDistribution(effectiveGrade, lang);

  const ageGateClause = buildAgeGateClauseEn(options);
  const continuityClause = buildPackContinuityClauseEn(options);

  // Build question type distribution from SSOT bloom's
  const blooms = [bloomDist.literal, bloomDist.infer, bloomDist.evaluate, bloomDist.synthesize];
  const typeNames = ["literal", "infer", "evaluate", "synthesize"].map(b => bloomToQuestionType(b, "en"));
  const qTypes: string[] = [];
  for (let i = 0; i < questionCount; i++) {
    const pos = i % 4;
    qTypes.push(blooms[pos] > 0 ? typeNames[pos] : "detail");
  }
  const distribution = qTypes.map((t, i) =>
    `  Q${i + 1}: question_type="${t}"`
  ).join("\n");

  return ROUTE_A_PROMPT_EN
    .replace("{{SOURCE_TEXT}}", (options.sourceText || "").slice(0, 8000))
    .replace("{{QUESTION_COUNT}}", String(questionCount))
    .replace("{{FOCUS_AREAS}}", focusAreas)
    .replace("{{QUESTION_DISTRIBUTION}}", distribution)
    + ageGateClause + continuityClause + LANGUAGE_LOCK_EN;
}

function buildChineseRouteAPrompt(options: GenerateReadingOptions): string {
  const effectiveGrade = deriveEffectiveGrade(options);
  const lang = "zh";
  const questionCount = getTotalQuestionCount(effectiveGrade, lang);
  const bloomDist = getBloomDistribution(effectiveGrade, lang);
  const focusAreas = effectiveGrade <= 4
    ? "Detail and vocabulary questions (easier)"
    : "Main idea and inference questions (more analytical)";

  const sourceText = options.sourceText || "";
  const ageGateClause = buildAgeGateClauseZh(options);
  const continuityClause = buildPackContinuityClauseZh(options);

  // Build question type distribution from SSOT bloom's
  const qTypes: string[] = [];
  const blooms = [bloomDist.literal, bloomDist.infer, bloomDist.evaluate, bloomDist.synthesize];
  const typeNames = ["literal", "infer", "evaluate", "synthesize"].map(b => bloomToQuestionType(b, "zh"));
  for (let i = 0; i < questionCount; i++) {
    const pos = i % 4;
    qTypes.push(blooms[pos] > 0 ? typeNames[pos] : "detail");
  }
  const typeExamples = qTypes.map((t, i) =>
    `题${i + 1}: question_type="${t}"`
  ).join("\n");

  return ROUTE_A_PROMPT_ZH
    .replace("{{SOURCE_TEXT}}", sourceText.slice(0, 4000))
    .replace("{{QUESTION_COUNT}}", String(questionCount))
    .replace("{{FOCUS_AREAS}}", focusAreas)
    + `\n\n题型分布（基于${effectiveGrade}年级标准）:\n${typeExamples}\n`
    + ageGateClause + continuityClause + LANGUAGE_LOCK_ZH;
}

export function buildChinesePrompt(options: GenerateReadingOptions): string {
  const grade = deriveEffectiveGrade(options);
  return buildGradePromptZh(options, grade);
}

function buildEnglishRouteBPrompt(options: GenerateReadingOptions): string {
  const effectiveGrade = deriveEffectiveGrade(options);
  const lang = options.language || "en";
  // Profile band overrides the grade band (SCEN-READ-03/04), like decideRoute.
  const enRange = getProfileWordCountBand(options) ?? getWordCountRange("en", effectiveGrade);
  const targetWords = Math.round((enRange.min + enRange.max) / 2);
  const wordLimit = `${enRange.min}-${enRange.max} words (target ~${targetWords} words)`;
  const questionCount = getTotalQuestionCount(effectiveGrade, lang);

  const ageGateClause = buildAgeGateClauseEn(options);
  const continuityClause = buildPackContinuityClauseEn(options);

  // B1/B2: retain all facts, adjust vocabulary, sentence length, and adaptively elaborate if source is brief
  return `You are adapting a reading passage for a Grade ${effectiveGrade} student.

Original text:
${(options.sourceText || "").slice(0, 6000)}

CONSTRAINED ADAPTATION RULES:
1. RETAIN ALL FACTS: Keep every person, event, date, place, and key detail from the original. Do NOT contradict or remove existing facts.
2. ADAPTIVE EXPANSION & DETAIL: Target approximately ${targetWords} words (must be within ${enRange.min}-${enRange.max} words). If the original text is short, enrich the scene setting, sensory descriptions, character emotions, and historical/scientific context while remaining completely faithful to the original core facts. Do NOT cut short near the minimum.
3. VOCABULARY: Replace overly complex or archaic words with grade-appropriate synonyms suitable for Grade ${effectiveGrade}.
4. SENTENCE LENGTH: Split overly long sentences (>25 words) into clear, engaging sentences appropriate for Grade ${effectiveGrade}.
5. NARRATIVE FLOW: Maintain logical progression and narrative coherence.

Target length: ${wordLimit}
Question count: ${questionCount}
Question types: detail, inference, evaluate (judgment/opinion), sequence (event connections/synthesis), vocabulary, main_idea, synthesize

Also provide: scene_description, genre, author_purpose, illustrations, and factual_accuracy.

${ageGateClause}${continuityClause}${LANGUAGE_LOCK_EN}

Return STRICT JSON (same format as the standard prompt): {title, content, summary, word_count, estimated_minutes, difficulty, scene_description, genre, author_purpose, factual_accuracy, illustrations, questions}`;
}

function buildChineseRouteBPrompt(options: GenerateReadingOptions): string {
  const effectiveGrade = deriveEffectiveGrade(options);
  const lang = "zh";
  // Profile band overrides the grade band (SCEN-READ-03/04), like decideRoute.
  const zhRange = getProfileWordCountBand(options) ?? getWordCountRange("zh", effectiveGrade);
  const targetChars = Math.round((zhRange.min + zhRange.max) / 2);
  const charLimit = `${zhRange.min}-${zhRange.max}字（目标约${targetChars}字）`;
  const questionCount = getTotalQuestionCount(effectiveGrade, lang);
  const syntaxDist = getSyntaxDistribution(effectiveGrade, lang);
  const vocab = getVocabScope(effectiveGrade, lang);
  const bloomDist = getBloomDistribution(effectiveGrade, lang);

  const sourceText = options.sourceText || "";
  const ageGateClause = buildAgeGateClauseZh(options);
  const continuityClause = buildPackContinuityClauseZh(options);

  return `你是一位专业的中文儿童阅读改编专家。请将以下文言文/古文翻译改编成适合${effectiveGrade}年级的生动白话文。

原文：
${sourceText.slice(0, 4000)}

约束性改编规则（严格遵守）：
1. 逐句翻译与生动还原：原文的每一句话都要在白话文中得到充分还原，不可漏译。
2. 保留全部事实：原文中所有人物、事件、时间、地点必须完整保留。不得与原文事实冲突。
3. 篇幅与细节拓展（目标约${targetChars}字，必须落在${zhRange.min}-${zhRange.max}字之间）：若文言文原文篇幅较短，务必在忠实原意的前提下，展开对历史背景、人物神态动作、心理描写、场景环境与感官细节的丰富刻画，并用生动通俗的语言把道理或情节讲透，严禁贴着字数下限草率结束。
4. 词汇替换：生僻字替换为${effectiveGrade}年级课本常用字（${vocab}）。成语和典故要保留并融入白话解释。
5. 句子简化：长句拆分为简短白话句。每个白话句子一般不超过20-25字。
6. 结构自然：保持叙事脉络清晰连贯。

字数范围：${charLimit}
句子结构：简单句${syntaxDist.simple}%、并列句${syntaxDist.compound}%、复合句${syntaxDist.complex}%

创建${questionCount}道阅读理解题。
题型分布：detail（字面理解）${bloomDist.literal}%、inference（推理）${bloomDist.infer}%、evaluate（评判/观点）${bloomDist.evaluate}%、sequence（事件关联/综合）${bloomDist.synthesize}%
每道题必须提供4个选项（A/B/C/D），每个选项必须有 label 和 text，且只有一个正确答案。

还需提供：scene_description、genre（记叙文/说明文/议论文/文学散文）、cultural_connection、classical_quote（包含 original, pinyin, translation）、illustrations。

${ageGateClause}${continuityClause}${LANGUAGE_LOCK_ZH}

返回严格JSON格式：
{
  "title": "适合${effectiveGrade}年级的标题",
  "content": "白话文内容...",
  "summary": "一句话总结（最多30字）",
  "word_count": 0,
  "estimated_minutes": 5,
  "difficulty": 3,
  "scene_description": "关键场景描述",
  "genre": "记叙文",
  "cultural_connection": "文化关联描述",
  "classical_quote": { "original": "原文", "pinyin": "拼音", "translation": "译文" },
  "illustrations": [{ "paragraph_index": 0, "scene_description": "..." }],
  "questions": [
    {
      "question_text": "题目内容？",
      "question_type": "detail",
      "options": [
        {"label": "A", "text": "选项A内容"},
        {"label": "B", "text": "选项B内容"},
        {"label": "C", "text": "选项C内容"},
        {"label": "D", "text": "选项D内容"}
      ],
      "correct_answer": "A",
      "difficulty": 3,
      "hint": "提示",
      "explanation": "解释"
    }
  ]
}`;
}

// ---------------------------------------------------------------------------
// JSON parsing — delegated to json-recovery.ts
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Legacy API — preserved for backward compatibility.
// ---------------------------------------------------------------------------

function buildGenerationPrompt(options: GenerateArticleOptions): string {
  const enRange = getWordCountRange('en', options.gradeLevel);
  const wordLimit = `${enRange.min}-${enRange.max} words`;
  const questionCount = options.gradeLevel <= 4 ? 5 : 8;
  const focusAreas = options.gradeLevel <= 4
    ? "Detail and vocabulary questions (easier)"
    : "Main idea and inference questions (more analytical)";

  return `You are adapting a reading passage for a Grade ${options.gradeLevel} student (age ${options.gradeLevel + 5}).

Original passage:
${options.sourceText.slice(0, 6000)}

Create an adapted version suitable for Grade ${options.gradeLevel}. Requirements:
- Target length: ${wordLimit}
- Grade-appropriate vocabulary and sentence complexity
- Clear topic, engaging opening paragraph
- Category: ${options.category}

Also create ${questionCount} comprehension questions (return as array).
Question types to include: ${focusAreas}
Mix of: detail, inference, evaluate (judgment/opinion), sequence (event connections/synthesis), vocabulary, main_idea, synthesize.
Each question has 4 options (A/B/C/D), exactly one correct answer.
Difficulty scale: 1 (easiest) to 5 (hardest).

Return STRICT JSON (no markdown, no code fences):
{
  "title": "Article title (engaging for grade ${options.gradeLevel})",
  "content": "Full article text...",
  "summary": "One-sentence summary (max 30 words)",
  "word_count": number,
  "estimated_minutes": number,
  "difficulty": number (1-5),
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "A short tip (1-2 sentences) to help the child think about this question. Focus on reading strategy, NOT giving away the answer.",
      "explanation": "Why the correct answer is right, in child-friendly language. Briefly explain which part of the article supports it."
    }
  ]
}`;
}

export async function generateArticleContent(
  options: GenerateArticleOptions
): Promise<{ article: GeneratedArticle; questions: GeneratedQuestion[] }> {
  const isChinese = /[一-鿿]/.test(options.sourceText || options.topicKey);
  const language = isChinese ? "zh" : "en";
  const result = await generateReadingContent({
    topicKey: options.topicKey,
    language,
    category: options.category,
    schoolGrade: options.gradeLevel,
    sourceText: options.sourceText,
  });
  return {
    article: result.article,
    questions: result.questions,
  };
}

// ---------------------------------------------------------------------------
// New unified API
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Question type inference & option normalization (Model post-processing)
// ---------------------------------------------------------------------------

const STANDARD_LABELS = ["A", "B", "C", "D"];

const INFERENCE_PATTERNS_EN = [
  /^why\b/i, /^how\s+(do|does|did|can|could|would|might|is|are)\b/i,
  /what\s+(do\s+you\s+think|can\s+you\s+infer|might\s+have\s+happened|does\s+this\s+reveal|could\s+explain)/i,
  /what\s+reasoning\b/i, /draw.*conclusion/i, /imply|infer/i,
  /suggest.*about/i, /based\s+on.*what/i, /what\s+evidence\b/i,
  /likely\s+reason/i, /what\s+probably\b/i, /best\s+explain/i,
];

const INFERENCE_PATTERNS_ZH = [
  /^为什么/, /^怎么[会能样]/, /推测/, /推断/, /你觉得/, /你认为/,
  /暗示/, /说明了什么/, /从中可以.*出/, /可能是因为/, /根据.*推/,
  /最可能/, /合理.*解释/,
];

const EVALUATE_PATTERNS_EN = [
  /author.s?\s+(purpose|intent|point\s+of\s+view|perspective)/i,
  /do\s+you\s+(agree|think|believe)/i, /evaluate/i, /judge/i,
  /is\s+it\s+(fair|reasonable|important)/i, /should\s+they/i,
  /main\s+idea/i, /central\s+(theme|message|idea)/i, /best\s+title/i,
  /overall\s+(message|theme|meaning)/i, /passage\s+(is\s+mainly|mainly)\b/i,
  /what\s+is\s+the\s+theme/i, /story\s+(is\s+mainly|is\s+about)\b/i,
];

const EVALUATE_PATTERNS_ZH = [
  /作者.*意图/, /作者.*看法/, /你.*同意/, /你.*评价/, /是否合理/,
  /该不该/, /好不好/, /看法/,
  /主旨/, /中心思想/, /主要(内容|意思|观点|大意)/, /文章.*主要/,
  /故事.*主要/, /段意/, /最合适.*标题/,
];

const SYNTHESIZE_PATTERNS_EN = [
  /what\s+happened\s+(first|last|before|after)/i, /order\s+of\s+events/i,
  /which\s+(event|came)\s+first/i, /sequence/i, /timeline/i,
  /happened\s+(before|after|first|last|next)\b/i,
  /connect.*ideas/i, /how.*build/i, /combine|synthesize/i,
  /what\s+would\s+happen\s+if/i, /how\s+does.*relate/i,
];

const SYNTHESIZE_PATTERNS_ZH = [
  /先后顺序/, /先.*然后/, /首先.*接着/, /哪.*先/, /哪.*后/,
  /顺序/, /事件.*发生/,
  /综合/, /结合.*分析/, /如果.*会怎样/, /关联/,
];

export function inferQuestionType(q: {
  question_type?: string;
  question_text?: string;
  question?: string;
  [k: string]: unknown;
}): GeneratedQuestion["question_type"] {
  const original = (q.question_type || "detail").toLowerCase();
  if (original !== "detail") {
    return (coerceQuestionType(original) as GeneratedQuestion["question_type"]) || "detail";
  }

  const text = q.question_text || q.question || "";
  const isEn = /[a-zA-Z]/.test(text.charAt(0));

  if (isEn) {
    if (INFERENCE_PATTERNS_EN.some((p) => p.test(text))) return "inference";
    if (EVALUATE_PATTERNS_EN.some((p) => p.test(text))) return "main_idea";
    if (SYNTHESIZE_PATTERNS_EN.some((p) => p.test(text))) return "sequence";
  } else {
    if (INFERENCE_PATTERNS_ZH.some((p) => p.test(text))) return "inference";
    if (EVALUATE_PATTERNS_ZH.some((p) => p.test(text))) return "main_idea";
    if (SYNTHESIZE_PATTERNS_ZH.some((p) => p.test(text))) return "sequence";
  }
  return "detail";
}

function normalizeRawQuestionOptions(q: Record<string, unknown>): { label: string; text: string }[] {
  const raw = q.options;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is Record<string, unknown> => o !== null && typeof o === "object")
    .map((o) => ({
      label: typeof o.label === "string" ? o.label : "",
      text: typeof o.text === "string" ? o.text : "",
    }))
    .filter((o) => o.label || o.text);
}

export function normalizeQuestionOptions(
  rawOptions: unknown,
  correctAnswerRaw?: string
): { options: { label: string; text: string }[]; correct_answer: string } {
  let opts: { label: string; text: string }[] = [];
  if (Array.isArray(rawOptions)) {
    opts = rawOptions
      .filter((o): o is Record<string, unknown> => o !== null && typeof o === "object")
      .map((o) => ({
        label: typeof o.label === "string" ? o.label : "",
        text: typeof o.text === "string" ? o.text : "",
      }))
      .filter((o) => o.label || o.text);
  }

  // 1. Normalize labels to standard A/B/C/D
  const normalized = opts.map((o, i) => {
    let label = (o.label || "").trim().toUpperCase();
    if (/^[1-4]$/.test(label)) {
      label = STANDARD_LABELS[parseInt(label, 10) - 1];
    }
    if (/^[a-d]$/.test(label)) {
      label = label.toUpperCase();
    }
    if (!STANDARD_LABELS.includes(label)) {
      label = STANDARD_LABELS[i] || `X${i}`;
    }
    return { ...o, label };
  });

  // 2. Pad to 4 options if fewer
  while (normalized.length < 4) {
    const padLabel = STANDARD_LABELS[normalized.length];
    if (!padLabel) break;
    normalized.push({ label: padLabel, text: `[选项 ${padLabel}]` });
  }

  // 3. Normalize correct_answer
  let correctAnswer = (correctAnswerRaw || "").trim().toUpperCase();
  if (/^[1-4]$/.test(correctAnswer)) {
    correctAnswer = STANDARD_LABELS[parseInt(correctAnswer, 10) - 1];
  }

  // 4. Ensure correct_answer exists in options
  const normLabels = normalized.map((o) => o.label);
  if (!normLabels.includes(correctAnswer)) {
    const found = normLabels.find((l) => l.toUpperCase() === correctAnswer);
    correctAnswer = found || normLabels[0] || "A";
  }

  return { options: normalized, correct_answer: correctAnswer };
}

export function normalizeEvidenceSpan(raw: unknown): EvidenceSpan | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const idx = Number(obj.paragraph_index);
  const quote = typeof obj.quote === "string" ? obj.quote.trim() : "";
  if (!Number.isInteger(idx) || idx < 0 || !quote) return null;
  return { paragraph_index: idx, quote };
}

export function normalizeQuestions(result: Record<string, unknown>): GeneratedQuestion[] {
  const raw = result.questions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((q): q is Record<string, unknown> => q !== null && typeof q === "object")
    .filter((q) => {
      const text = q.question_text || q.question;
      return typeof text === "string" && text.trim() !== "";
    })
    .map((q) => {
      const questionText = String(q.question_text || q.question || "").trim();
      const rawType = String(q.question_type || "detail");
      const options = normalizeRawQuestionOptions(q);
      const inferredType = inferQuestionType({
        question_type: rawType,
        question_text: questionText,
      });

      return {
        question_text: questionText,
        question_type: inferredType,
        options,
        correct_answer: String(q.correct_answer || "").trim() || "A",
        difficulty: Number(q.difficulty) || 3,
        hint: typeof q.hint === "string" ? q.hint : undefined,
        explanation: typeof q.explanation === "string" ? q.explanation : undefined,
        evidence_span: normalizeEvidenceSpan(q.evidence_span),
      };
    });
}

function normalizeIllustrations(result: Record<string, unknown>): LocalGeneratedIllustration[] {
  const raw = result.illustrations;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((ill): ill is Record<string, unknown> => ill !== null && typeof ill === "object")
    .map((ill) => ({
      paragraph_index: Number(ill.paragraph_index) || 0,
      scene_description: String(ill.scene_description || "").trim(),
    }));
}

function validateRequiredFields(result: Record<string, unknown>): void {
  const missing: string[] = [];
  if (!result.title) missing.push("title");
  if (!result.content) missing.push("content");
  if (!Array.isArray(result.questions)) missing.push("questions");
  if (missing.length > 0) {
    throw new Error(`Content generation failed: missing required fields after JSON recovery: ${missing.join(", ")}`);
  }
}

// ---------------------------------------------------------------------------
// Chapterized content generation (Grade >= 4)
// ---------------------------------------------------------------------------

/**
 * Phase 1: Generate chapter outlines (headings + summaries).
 * Small prompt, low max_tokens — impossible to truncate.
 */
async function generateChapterOutline(
  grade: number,
  chapterCount: number,
  opts: GenerateReadingOptions
): Promise<{ title: string; chapters: ArticleChapter[] }> {
  const lang = opts.language || "en";
  const isEn = lang === "en";
  const isRouteB = opts.route === "B" && !!opts.sourceText;
  const sourceSegment = opts.sourceText ? opts.sourceText.slice(0, 3000) : "";
  const sourceGuidance = isRouteB
    ? `\nIMPORTANT — Route B (rewrite): Base each chapter ON THE SOURCE TEXT structure. Split the source across ${chapterCount} logical chapters, rewriting for Grade ${grade} reading level. Preserve all key facts.`
    : "";

  const outlinePrompt = isEn
    ? `Create a ${chapterCount}-chapter outline for a Grade ${grade} reading article.

Topic: ${opts.topicKey}
Category: ${opts.category}
${sourceSegment ? `Source text:\n${sourceSegment}` : ""}${sourceGuidance}

Return ONLY a JSON object:
{
  "title": "Engaging article title for Grade ${grade}",
  "chapters": [
    { "heading": "Chapter title", "summary": "What this chapter covers (1-2 sentences)" },
    ...
  ]
}

Exactly ${chapterCount} chapters.`
    : `为一个${grade}年级的阅读文章创建一个${chapterCount}章的提纲。

主题：${displayTopicKey(opts)}
类别：${opts.category}
${sourceSegment ? `原文参考：\n${sourceSegment.slice(0, 2000)}` : ""}${sourceGuidance}

返回严格JSON对象：
{
  "title": "为${grade}年级设计的文章标题",
  "chapters": [
    { "heading": "章节标题", "summary": "章节内容概述（1-2句话）" },
    ...
  ]
}

共${chapterCount}章。`;

  const modelName = getModel();
  const isMiniMax = modelName.toLowerCase().includes("minimax");

  const completion = await callLLM({
    model: modelName,
    messages: [
      { role: "system", content: "You create structured outlines. Return only valid JSON." },
      { role: "user", content: outlinePrompt },
    ],
    temperature: 0.7,
    max_tokens: 2048,
    response_format: { type: "json_object" },
    reasoning_split: true,
  } as any);

  const rawText = completion.choices?.[0]?.message?.content || "{}";
  let articleTitle: string;
  let outlines: Array<{ heading?: string; summary?: string }>;
  try {
    const parsed = parseJsonWithRecovery(rawText) as Record<string, unknown>;
    const chapters = (Array.isArray(parsed) ? parsed : (parsed.chapters || parsed.outline || [])) as Array<{ heading?: string; summary?: string }>;
    outlines = Array.isArray(chapters) ? chapters : [];
    articleTitle = typeof parsed.title === "string" ? parsed.title : "";
  } catch {
    outlines = [];
    articleTitle = "";
  }

  if (outlines.length === 0) {
    // Fallback: generate generic chapter headings
    outlines = Array.from({ length: chapterCount }, (_, i) => ({
      heading: isEn ? `Chapter ${i + 1}` : `第${i + 1}章`,
      summary: isEn ? `Part ${i + 1} of this article` : `本文第${i + 1}部分`,
    }));
  }

  return {
    title: articleTitle,
    chapters: outlines.slice(0, chapterCount).map((ch, i) => ({
      index: i,
      heading: ch.heading || (isEn ? `Chapter ${i + 1}` : `第${i + 1}章`),
      content: "",
      word_count: 0,
      summary: ch.summary || undefined,
    })),
  };
}

/**
 * Build system message with shared grade specifications for chapter prompts.
 * Moving these out of per-chapter user prompt saves ~1400 tokens per chapter call.
 */
function buildChapterSystemMessage(
  grade: number,
  lang: "en" | "zh",
  opts: GenerateReadingOptions,
): string {
  const wpc = getWordsPerChapter(grade, lang);
  if (lang === "en") {
    const enStd = getEnglishStandard(grade);
    const syntaxDist = getSyntaxDistribution(grade, "en");
    const vocab = getVocabScope(grade, "en");

    const depthAnchor = grade >= 6
      ? `\nACADEMIC DEPTH (G${grade}):
- Include ONE direct or paraphrased reference to a real source/expert/citation
- Use at least 3 AWL tier-2 words
- Present at least ONE viewpoint and a contrasting perspective
- Each paragraph must advance a specific idea — no filler sentences`
      : grade >= 4
      ? `\nREASONING DEPTH (G${grade}):
- Include ONE inference opportunity where reader connects two facts
- Use at least 2 grade-${grade} scope words
- Each paragraph should build on the previous one`
      : `\nCOMPREHENSION DEPTH (G3):
- Simple cause-effect connections between sentences
- Include ONE "why do you think" moment`;

    const targetWpc = Math.round((wpc.min + wpc.max) / 2);
    return `You write children's reading content. Return only valid JSON.

--- GRADE ${grade} SPECIFICATIONS ---
Each chapter: ${wpc.min}-${wpc.max} words (target ~${targetWpc} words, do not cut short near the lower bound).
Sentence structure:
  - Simple: ${syntaxDist.simple}%
  - Compound: ${syntaxDist.compound}%
  - Complex: ${syntaxDist.complex}%
Vocabulary: ${vocab}
Paragraphs: ${enStd.paragraphSentencesMin}-${enStd.paragraphSentencesMax} sentences each
IB: include at least one inference or reflection opportunity per chapter.${depthAnchor}`;
  }

  const zhStd = getChineseStandard(grade);
  const syntaxDistZh = getSyntaxDistribution(grade, "zh");
  const vocabZh = getVocabScope(grade, "zh");
  const targetWpcZh = Math.round((wpc.min + wpc.max) / 2);

  const depthAnchorZh = grade >= 6
    ? `\n学术深度（${grade}年级）：
- 至少一处对真实资料/专家/引用的直接或转述引用
- 至少3个学术词汇
- 至少一个观点及对比视角
- 每个段落必须有明确论点`
    : grade >= 4
    ? `\n推理深度（${grade}年级）：
- 至少一处推理机会，读者需连接两个事实
- 至少2个${grade}年级词汇
- 每个段落承接上一段`
    : `\n理解深度（3年级）：
- 简单因果关系
- 包含一处"你觉得为什么"的思考`;

  return `你创作儿童阅读内容。仅返回有效JSON。

--- ${grade}年级规格 ---
每章：${wpc.min}-${wpc.max}字（目标约${targetWpcZh}字，充分展开叙述，切勿贴着下限草草收尾）。
句子结构：简单句${syntaxDistZh.simple}%、并列句${syntaxDistZh.compound}%、复合句${syntaxDistZh.complex}%
词汇范围：${vocabZh}
段落：每段${zhStd.paragraphSentencesMin}-${zhStd.paragraphSentencesMax}句
IB要求：每章至少包含一个推理或思考机会。${depthAnchorZh}`;
}

/**
 * English chapter prompt — question distribution and output format.
 * Grade specs (syntax, vocab, depth) are in the system message.
 */
function buildChapterPromptEn(
  chapter: ArticleChapter,
  grade: number,
  chapterCount: number,
  opts: GenerateReadingOptions,
  wpc: { min: number; max: number },
  questionsPerChapter: number
): string {
  const bloomDist = getBloomDistribution(grade, "en");
  const blooms = [bloomDist.literal, bloomDist.infer, bloomDist.evaluate, bloomDist.synthesize];
  const typeNames = ["literal", "infer", "evaluate", "synthesize"].map(b => bloomToQuestionType(b, "en"));
  const qTypes: string[] = [];
  for (let i = 0; i < questionsPerChapter; i++) {
    const pos = i % 4;
    qTypes.push(blooms[pos] > 0 ? typeNames[pos] : "detail");
  }
  const typeExamples = qTypes.map((t, i) =>
    `  Q${i + 1}: question_type="${t}"`
  ).join("\n");

  const isRouteB = opts.route === "B" && !!opts.sourceText;
  const sourceSection = isRouteB
    ? `\nSOURCE TEXT FOR THIS CHAPTER (rewrite -- preserve all facts):
${(opts.sourceText || "").slice(0, 2000)}`
    : `\nSource reference:
${(opts.sourceText || "").slice(0, 2000)}`;

  const transitionCheck = chapter.index > 0
    ? `\nTRANSITION CHECK: This is chapter ${chapter.index + 1} of ${chapterCount}.
- DO NOT repeat facts, setting, or background already covered in chapter ${chapter.index}
- DO NOT jump ahead to events belonging in chapter ${chapter.index + 2}
- Start with a natural transition from where chapter ${chapter.index} ended
- If chapter ${chapter.index} had a question unanswered, address it here`
    : `\nTRANSITION CHECK: This is the FIRST chapter.
- Set the scene, introduce the topic
- Do NOT resolve the main question -- leave it for later chapters`;

  return `Write Chapter ${chapter.index + 1} of ${chapterCount} for a Grade ${grade} reading article.

Chapter heading: "${chapter.heading}"
Chapter summary: ${chapter.summary || ""}

Topic: ${displayTopicKey(opts)}
Category: ${opts.category}
${sourceSection}

Grade specs (word count, syntax, vocabulary, paragraphs): see system message.

--- QUESTIONS (${questionsPerChapter} for this chapter) ---
Generate EXACTLY ${questionsPerChapter} questions.
Question type distribution:
${typeExamples}
Each question has 4 options (A/B/C/D), exactly one correct answer.
Difficulty scale: 1 (easiest) to 5 (hardest).

--- OUTPUT FORMAT ---
CRITICAL: Return ONLY valid JSON. No explanations, no markdown, no code fences.

{
  "content": "Chapter text...",
  "word_count": number,
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "Reading strategy tip (1-2 sentences), NOT the answer.",
      "explanation": "Why the correct answer is right, in child-friendly language."
    }
  ]
}
${transitionCheck}`;
}

/**
 * Chinese chapter prompt — question distribution and output format.
 * Grade specs (syntax, vocab, depth) are in the system message.
 */
function buildChapterPromptZh(
  chapter: ArticleChapter,
  grade: number,
  chapterCount: number,
  opts: GenerateReadingOptions,
  wpc: { min: number; max: number },
  questionsPerChapter: number
): string {
  const bloomDist = getBloomDistribution(grade, "zh");
  const blooms = [bloomDist.literal, bloomDist.infer, bloomDist.evaluate, bloomDist.synthesize];
  const typeNames = ["literal", "infer", "evaluate", "synthesize"].map(b => bloomToQuestionType(b, "zh"));
  const qTypes: string[] = [];
  for (let i = 0; i < questionsPerChapter; i++) {
    const pos = i % 4;
    qTypes.push(blooms[pos] > 0 ? typeNames[pos] : "detail");
  }
  const typeExamples = qTypes.map((t, i) =>
    `  题${i + 1}: question_type="${t}"`
  ).join("\n");

  const isRouteB = opts.route === "B" && !!opts.sourceText;
  const sourceSection = isRouteB
    ? `\n原文参考（改写——保留所有事实）：
${(opts.sourceText || "").slice(0, 2000)}`
    : `\n原文参考：
${(opts.sourceText || "").slice(0, 2000)}`;

  const transitionCheckZh = chapter.index > 0
    ? `\n章节过渡检查：本章为第${chapter.index + 1}章，共${chapterCount}章。
- 不要重复第${chapter.index}章已覆盖的事实、背景或设定
- 不要跳至第${chapter.index + 2}章才应出现的内容
- 从第${chapter.index}章结尾处自然过渡
- 如第${chapter.index}章留有未解答的问题，本章应予以回应`
    : `\n章节过渡检查：本章为第一章。
- 介绍场景与话题
- 不要解决核心问题——留给后续章节`;

  return `请写${grade}年级阅读文章的第${chapter.index + 1}章。

章节标题："${chapter.heading}"
章节概述：${chapter.summary || ""}

主题：${displayTopicKey(opts)}
类别：${opts.category}
第${chapter.index + 1}章，共${chapterCount}章
${sourceSection}

年级规格（字数、句子结构、词汇）：参见系统消息。

同时创建${questionsPerChapter}道阅读理解题。
题型分布（基于${grade}年级标准）:
${typeExamples}
每道题4个选项（A/B/C/D），只有一个正确答案。

inference 题目示例（必须模仿此格式生成至少1道类似题目）：
{
  "question_text": "从文中第三段可以推断出，主人公为什么选择了YYY？",
  "question_type": "inference",
  "options": [
    {"label":"A","text":"因为..."},
    {"label":"B","text":"因为..."},
    {"label":"C","text":"因为..."},
    {"label":"D","text":"因为..."}
  ],
  "correct_answer": "B",
  "difficulty": 3,
  "hint": "注意文中关于XXX的描写",
  "explanation": "文中提到...，因此可以推断..."
}

返回严格JSON（只返回JSON，不要markdown代码块）：
{
  "content": "章节内容...",
  "word_count": number,
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "阅读策略提示（1-2句话），不是答案",
      "explanation": "为什么正确答案是对的，用儿童友好语言解释"
    }
  ]
}
${transitionCheckZh}`;
}

/**
 * Phase 2: Generate a single chapter's content + questions.
 * Each chapter is an independent API call — can be parallelized.
 */
async function generateSingleChapter(
  chapter: ArticleChapter,
  grade: number,
  chapterCount: number,
  opts: GenerateReadingOptions
): Promise<{ content: string; word_count: number; questions: GeneratedQuestion[] }> {
  const lang = opts.language || "en";
  const isEn = lang === "en";
  const wpc = getWordsPerChapter(grade, lang);
  const questionsPerChapter = getQuestionsPerChapter(grade, lang);

  const chapterPrompt = isEn
    ? buildChapterPromptEn(chapter, grade, chapterCount, opts, wpc, questionsPerChapter)
    : buildChapterPromptZh(chapter, grade, chapterCount, opts, wpc, questionsPerChapter);

  const modelName = getModel();
  const isMiniMax = modelName.toLowerCase().includes("minimax");

  // Grade-aware max_tokens: higher grades have more chapters, longer content,
  // and more questions per chapter. G7-8 (5 chapters, 1 Q each) needs more
  // headroom than G4-6 (3-4 chapters, 2 Q each).
  const chapterMaxTokens = grade >= 7 ? 24576 : 16384;

  const completion = await callLLM({
    model: modelName,
    messages: [
      {
        role: "system",
        content: buildChapterSystemMessage(grade, lang, opts),
      },
      { role: "user", content: chapterPrompt },
    ],
    temperature: 0.7,
    max_tokens: chapterMaxTokens,
    response_format: { type: "json_object" },
    reasoning_split: true,
  } as any);

  const rawText = completion.choices?.[0]?.message?.content || "{}";
  let result: Record<string, unknown>;
  try {
    result = parseJsonWithRecovery(rawText) as Record<string, unknown>;
  } catch {
    console.error(`[chapter ${chapter.index + 1}] JSON parse failed, raw length ${rawText.length}`);
    throw new Error(`Chapter ${chapter.index + 1} generation failed: LLM returned unparseable JSON`);
  }

  return {
    content: (result.content as string) || "",
    word_count: typeof result.word_count === "number" ? result.word_count : 0,
    questions: normalizeQuestions(result),
  };
}

/**
 * Chapterized generation: Phase 1 (outline) + Phase 2 (per-chapter content).
 * Each chapter is independent — can be dispatched in parallel.
 */
async function generateChapterizedContent(
  opts: GenerateReadingOptions,
  grade: number,
  lang: "en" | "zh"
): Promise<{
  article: GeneratedArticle;
  questions: GeneratedQuestion[];
  illustrations: LocalGeneratedIllustration[];
}> {
  // G3 uses 2 chapters (standards.json has chapterCount=1 for G3)
  // For G4+, use the standards-defined count
  const chapterCount = grade <= 3 ? 2 : getChapterCount(grade, lang);

  // Phase 1: outline (returns title + chapters array)
  const { title: outlineTitle, chapters: outlineChapters } = await generateChapterOutline(grade, chapterCount, opts);

  // Use LLM-generated title if available, fall back to topicKey cleanup
  const articleTitle = outlineTitle || opts.topicKey.replace(/^(en|zh)-/, "").replace(/-/g, " ") || "Untitled";

  // Phase 2: generate each chapter sequentially (respect API rate limits)
  // Future optimization: parallel with Pacer
  const chapters: ArticleChapter[] = [];
  const allQuestions: GeneratedQuestion[] = [];

  for (const outline of outlineChapters) {
    const result = await generateSingleChapter(outline, grade, chapterCount, opts);
    chapters.push({
      index: outline.index,
      heading: outline.heading,
      content: result.content,
      word_count: result.word_count,
      summary: outline.summary,
    });
    allQuestions.push(...result.questions);
  }

  const fullContent = chapters.map((ch) => ch.content).join("\n\n");
  const totalWordCount = chapters.reduce((s, ch) => s + ch.word_count, 0);

  const article: GeneratedArticle = {
    title: articleTitle,
    content: fullContent,
    summary: chapters[0]?.summary || "",
    word_count: totalWordCount,
    estimated_minutes: Math.max(1, Math.round(totalWordCount / (lang === "en" ? 100 : 80))),
    difficulty: grade >= 4 ? Math.min(5, grade - 1) : grade,
    scene_description: chapters[0]?.content?.slice(0, 100) || "",
    genre: (lang === "en" ? "informative" : "说明文") as GeneratedArticle["genre"],
    cultural_connection: lang === "zh" ? `本文涉及${opts.category ? "「" + opts.category + "」" : "文化"}相关内容，帮助读者了解相关文化背景知识。` : undefined,
    classical_quote: lang === "zh" ? { original: "学而不思则罔，思而不学则殆。", pinyin: "xué ér bù sī zé wǎng, sī ér bù xué zé dài.", translation: "Learning without thought is labor lost; thought without learning is perilous." } : undefined,
    author_purpose: "to inform",
    chapters,
    passage_profile: opts.passageProfile,
    vocab_tier_focus: resolveVocabTierFocus(opts),
    generation_route: effectiveRoute(opts),
  };
  // Profile band check on the actual output (SCEN-READ-03/04). general_ib
  // never enters this path (no chapterization bypass needed for it here).
  validateGeneratedPassageBand(opts, article);

  return {
    article,
    questions: allQuestions,
    illustrations: [],
  };
}

/**
 * Smart retry: regenerate questions only (not the full article).
 * Uses Route A style prompt — LLM sees existing article, generates new questions.
 */
export async function regenerateQuestionsOnly(
  article: GeneratedArticle,
  grade: number,
  lang: "en" | "zh",
  opts?: { category?: string; topicKey?: string }
): Promise<GeneratedQuestion[]> {
  const totalQ = getTotalQuestionCount(grade, lang);
  const bloomDist = getBloomDistribution(grade, lang);
  const blooms = [bloomDist.literal, bloomDist.infer, bloomDist.evaluate, bloomDist.synthesize];
  const typeNames = ["literal", "infer", "evaluate", "synthesize"].map(b => bloomToQuestionType(b, lang === "zh" ? "zh" : "en"));
  const qTypes: string[] = [];
  for (let i = 0; i < totalQ; i++) {
    const pos = i % 4;
    qTypes.push(blooms[pos] > 0 ? typeNames[pos] : "detail");
  }
  const questionDistribution = qTypes.map((t, i) => `  Q${i + 1}: question_type="${t}"`).join("\n");
  const focusAreas = [...new Set(qTypes)].join(", ");

  const sourceText = article.content || "";

  if (lang === "en") {
    const prompt = `You are a children's reading assessment expert. Given a complete article, create comprehension questions and metadata. DO NOT output the article content.

Article:
${sourceText}

Create ${totalQ} comprehension questions.
Question types: ${focusAreas}
Mix of: detail, inference, evaluate (judgment/opinion), sequence (event connections/synthesis), vocabulary, main_idea, synthesize.
Each question MUST have EXACTLY 4 options labeled "A", "B", "C", "D" with non-empty text.
Exactly one correct answer. Difficulty scale: 1 (easiest) to 5 (hardest).

Question type distribution:
${questionDistribution}

At least 30% of questions MUST be critical-thinking types (inference, evaluate, or sequence).

Return STRICT JSON with ONLY a "questions" array:
{
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": 3,
      "hint": "Reading strategy tip (1-2 sentences), NOT the answer.",
      "explanation": "Why the correct answer is right, in child-friendly language."
    }
  ]
}`;

    const resp = await callLLM({
      model: getModel(),
      messages: [
        { role: "system", content: "You are a children's reading assessment expert. Output only the requested JSON fields — no article content." },
        { role: "user", content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 4096,
      response_format: { type: "json_object" },
    });

    const text = resp.choices?.[0]?.message?.content || "{}";
    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonWithRecovery(text) as Record<string, unknown>;
    } catch {
      console.warn("[regen-questions] JSON recovery failed, returning empty");
      return [];
    }

    if (parsed.questions && Array.isArray(parsed.questions)) {
      return parsed.questions as GeneratedQuestion[];
    }
    if (Array.isArray(parsed)) {
      return parsed as GeneratedQuestion[];
    }
    return [];
  }

  // Chinese version
  const promptZh = `你是一位中文儿童阅读测评专家。请根据给定的完整文章，仅创建阅读理解题。请勿输出文章正文。

文章：
${sourceText}

创建${totalQ}道阅读理解题。
题型：${focusAreas}
混合题型：detail（细节）、inference（推理）、evaluate（评判/观点）、sequence（事件关联/综合）、vocabulary（词汇）、main_idea（主旨）、synthesize（综合）。
每道题必须有且仅有4个选项，标记为"A"、"B"、"C"、"D"，每个选项必须有文字内容。
只有一个正确答案。难度：1（最简单）到5（最难）。

题型分布：
${questionDistribution}

inference 题目示例（必须模仿此格式生成至少1道类似题目）：
{
  "question_text": "从文中第三段可以推断出，主人公为什么选择了YYY？",
  "question_type": "inference",
  "options": [
    {"label":"A","text":"因为..."},
    {"label":"B","text":"因为..."},
    {"label":"C","text":"因为..."},
    {"label":"D","text":"因为..."}
  ],
  "correct_answer": "B",
  "difficulty": 3,
  "hint": "注意文中关于XXX的描写",
  "explanation": "文中提到...，因此可以推断..."
}

返回严格JSON，只包含questions数组：
{
  "questions": [
    {
      "question_text": "...",
      "question_type": "detail|inference|evaluate|sequence|vocabulary|main_idea|synthesize",
      "options": [{"label":"A","text":"..."},{"label":"B","text":"..."},{"label":"C","text":"..."},{"label":"D","text":"..."}],
      "correct_answer": "A",
      "difficulty": number (1-5),
      "hint": "阅读策略提示（1-2句话），不是答案",
      "explanation": "为什么正确答案是对的，用儿童友好语言解释"
    }
  ]
}`;

  const resp = await callLLM({
    model: getModel(),
    messages: [
      { role: "system", content: "你是一位儿童阅读评估专家。只输出请求的JSON字段，不要输出文章内容。" },
      { role: "user", content: promptZh },
    ],
    temperature: 0.7,
    max_tokens: 4096,
    response_format: { type: "json_object" },
  });

  const text = resp.choices?.[0]?.message?.content || "{}";
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonWithRecovery(text) as Record<string, unknown>;
  } catch {
    console.warn("[regen-questions-zh] JSON recovery failed, returning empty");
    return [];
  }

  if (parsed.questions && Array.isArray(parsed.questions)) {
    return normalizeQuestions(parsed);
  }
  if (Array.isArray(parsed)) {
    return normalizeQuestions({ questions: parsed });
  }
  return [];
}

export async function generateReadingContent(
  opts: GenerateReadingOptions
): Promise<{
  article: GeneratedArticle;
  questions: GeneratedQuestion[];
  illustrations: LocalGeneratedIllustration[];
}> {
  const effectiveGradeForDifficulty = deriveEffectiveGrade(opts);

  // G3-G4: use single-pass generation (1 LLM call) for efficiency.
  // These articles are short (200-800 chars/words) and chapterized generation
  // often produces empty chapters. G5+ use chapterized for better depth.
  // Exam Passage Profiles bypass grade-driven chapter generation: their
  // word-count bands (SSAT 250-400 / TOEFL 650-750) are far below the G5+
  // grade bands, and the exam reader renders single-page (SCEN-READ-07/08).
  const lang = opts.language || "en";
  const useChapters = opts.route !== "A" && !isExamPassageProfile(opts.passageProfile) && effectiveGradeForDifficulty >= 5 && gradeHasChapters(effectiveGradeForDifficulty, lang);
  if (useChapters) {
    return generateChapterizedContent(opts, effectiveGradeForDifficulty, lang);
  }

  // Route A: source text is already grade-appropriate. Use it directly for
  // article content; only call LLM for questions + metadata.
  if (opts.route === "A") {
    const sourceText = opts.sourceText || "";
    const prompt = opts.language === "zh"
      ? buildChineseRouteAPrompt(opts)
      : buildEnglishRouteAPrompt(opts);

    // Compute content stats locally — no LLM needed.
    const wordCount = opts.language === "zh"
      ? (sourceText.match(/[一-鿿]/g) || []).length
      : sourceText.split(/\s+/).filter(Boolean).length;
    const estimatedMinutes = Math.max(1, Math.round(wordCount / (opts.language === "en" ? 100 : 80)));
    const difficulty = calculateObjectiveDifficulty({
      content: sourceText,
      language: opts.language,
      gradeLevel: effectiveGradeForDifficulty,
    }).difficulty;

    // LLM call: only for questions + metadata. Short prompt, low max_tokens.
    const isMiniMax = getModel().toLowerCase().includes("minimax");
    const completion = await callLLM({
      model: getModel(),
      messages: [
        {
          role: "system",
          content: "You are a children's reading assessment expert. Output only the requested JSON fields — no article content.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 4096,
      response_format: { type: "json_object" },
      reasoning_split: true,
    } as any);

    const rawText = completion.choices?.[0]?.message?.content || "{}";
    let result: Record<string, unknown>;
    try {
      result = parseJsonWithRecovery(rawText) as Record<string, unknown>;
    } catch {
      // If LLM fails for questions, still return article-only result.
      result = {};
    }

    const title = (result.title as string) ||
      (opts.sourceText?.split("\n")[0]?.slice(0, 80) || "Untitled");

    const article: GeneratedArticle = {
      title,
      content: sourceText,
      summary: (result.summary as string) || "",
      word_count: wordCount,
      estimated_minutes: estimatedMinutes,
      difficulty,
      scene_description: (result.scene_description as string) || "",
      genre: (result.genre as GeneratedArticle["genre"]) || (opts.language === "zh" ? "记叙文" : "informative"),
      author_purpose: (result.author_purpose as GeneratedArticle["author_purpose"]) || "to inform",
      cultural_connection: result.cultural_connection as string | undefined,
      classical_quote: result.classical_quote as { original: string; pinyin: string; translation: string } | undefined,
      factual_accuracy: undefined,
      passage_profile: opts.passageProfile,
      vocab_tier_focus: resolveVocabTierFocus(opts),
      generation_route: "A",
    };
    // Route A wordCount is computed from the actual source text above.
    validateGeneratedPassageBand(opts, article);

    return {
      article,
      questions: normalizeQuestions(result),
      illustrations: Array.isArray(result.illustrations)
        ? (result.illustrations as Record<string, unknown>[]).map((ill) => ({
            paragraph_index: (ill.paragraph_index as number) || 0,
            scene_description: (ill.scene_description as string) || "",
          } satisfies LocalGeneratedIllustration))
        : [],
    };
  }

  // Routes B/C: full LLM generation.
  const prompt = opts.route === "B"
    ? (opts.language === "zh" ? buildChineseRouteBPrompt(opts) : buildEnglishRouteBPrompt(opts))
    : (opts.language === "zh" ? buildChinesePrompt(opts) : buildEnglishPrompt(opts));

  const modelName = getModel();
  const isMiniMax = modelName.toLowerCase().includes("minimax");

  const completion = await callLLM({
    model: modelName,
    messages: [
      {
        role: "system",
        content:
          "You are an expert children's reading content creator. You create reading articles and comprehension questions for students. CRITICAL: Your entire response must be a single valid JSON object. Do NOT write the article as plain text outside the JSON. Put the full article text inside the JSON 'content' field. Do NOT include markdown code fences, <thinking> tags, or any text outside the JSON object.",
      },
      { role: "user", content: prompt },
    ],
    temperature: 0.7,
    max_tokens: opts.route === "B" ? 16384 : (opts.language === "zh" ? 16384 : 32768),
    response_format: { type: "json_object" },
    reasoning_split: true,
  } as any);

  const rawText = completion.choices?.[0]?.message?.content || "{}";
  let result: Record<string, unknown>;
  try {
    result = parseJsonWithRecovery(rawText) as Record<string, unknown>;
  } catch {
    throw new Error(repairJsonToError(rawText));
  }

  const content = result.content as string | undefined;
  const objResult = calculateObjectiveDifficulty({
    content: content || "",
    language: opts.language,
    gradeLevel: effectiveGradeForDifficulty,
    llmDifficulty: result.difficulty as number | undefined,
  });

  validateRequiredFields(result);

  const questions = normalizeQuestions(result);
  const illustrations = normalizeIllustrations(result);

  const article: GeneratedArticle = {
    title: (result.title as string) || "Untitled",
    content: content || "",
    summary: (result.summary as string) || "",
    word_count: (result.word_count as number) || 0,
    estimated_minutes: (result.estimated_minutes as number) || 5,
    difficulty: objResult.difficulty,
    scene_description: (result.scene_description as string) || "",
    genre: (result.genre as GeneratedArticle["genre"]) || (opts.language === "zh" ? "记叙文" : "informative"),
    author_purpose: (result.author_purpose as GeneratedArticle["author_purpose"]) || "to inform",
    cultural_connection: result.cultural_connection as string | undefined,
    classical_quote: result.classical_quote as { original: string; pinyin: string; translation: string } | undefined,
    factual_accuracy: result.factual_accuracy as { source_facts_declared: string[]; facts_preserved_count: number } | undefined,
    passage_profile: opts.passageProfile,
    vocab_tier_focus: resolveVocabTierFocus(opts),
    generation_route: effectiveRoute(opts),
  };
  // Validate the ACTUAL output length against the profile band — the
  // LLM-reported word_count is not trusted (SCEN-READ-04). Out-of-band exam
  // output is rejected here, never silently returned.
  validateGeneratedPassageBand(opts, article);

  return {
    article,
    questions,
    illustrations,
  };
}
