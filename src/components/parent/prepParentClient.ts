"use client";

/**
 * Parent Prep client seam: typed fetch wrappers for
 *   - GET  /api/prep/parent-insights
 *   - PATCH /api/prep/settings            (owned by PREP-2; not edited here)
 *   - POST /api/prep/import/batch         (owned by PREP-3; not edited here)
 *   - POST /api/prep/import/photo-ocr     (owned by PREP-3; not edited here)
 *
 * Every wrapper validates the success shape before resolving `ok: true` —
 * a malformed 200 is a failure, never a silent success. HTTP status codes
 * are the contract for the failure copy; the server's message is shown as
 * detail so nothing is hidden.
 */
import {
  PREP_WEEKDAY_MAX_MINUTES,
  PREP_WEEKDAY_MIN_MINUTES,
  PREP_WEEKEND_MAX_MINUTES,
  PREP_WEEKEND_MIN_MINUTES,
  type PrepTrack,
} from "@/lib/prep/activation";
import type {
  ParentPrepInsights,
  QuestionTypeInsightRow,
  ToeflSpeakingInsightGroup,
  ToeflWritingInsightGroup,
  VocabSeriesPoint,
} from "@/app/api/prep/parent-insights/route";
import type {
  ParentScoreBand,
} from "@/app/api/prep/score-band/route";
import type { ScoreBandSection } from "@/lib/prep/score-band";

export type {
  ParentPrepInsights,
  ParentScoreBand,
  QuestionTypeInsightRow,
  ScoreBandSection,
  ToeflSpeakingInsightGroup,
  ToeflWritingInsightGroup,
  VocabSeriesPoint,
};

export type FetchFailure = {
  ok: false;
  /** 0 for network failures (no HTTP response at all). */
  status: number;
  /** The server's `error` string when it sent one. */
  serverMessage: string | null;
};

// ---------------------------------------------------------------------------
// Shared JSON plumbing
// ---------------------------------------------------------------------------

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function serverMessageOf(payload: unknown): string | null {
  if (
    payload != null &&
    typeof payload === "object" &&
    typeof (payload as Record<string, unknown>).error === "string"
  ) {
    return (payload as Record<string, unknown>).error as string;
  }
  return null;
}

// ---------------------------------------------------------------------------
// GET /api/prep/parent-insights
// ---------------------------------------------------------------------------

function isQuestionRow(value: unknown): value is QuestionTypeInsightRow {
  const row = value as QuestionTypeInsightRow | null;
  return (
    row != null &&
    typeof row === "object" &&
    typeof row.key === "string" &&
    typeof row.domain === "string" &&
    typeof row.questionType === "string" &&
    typeof row.correct === "number" &&
    typeof row.incorrect === "number" &&
    typeof row.skipped === "number" &&
    (row.accuracy === null || typeof row.accuracy === "number")
  );
}

function isSeriesPoint(value: unknown): value is VocabSeriesPoint {
  const point = value as VocabSeriesPoint | null;
  return (
    point != null &&
    typeof point === "object" &&
    typeof point.date === "string" &&
    typeof point.total === "number" &&
    typeof point.mastered === "number" &&
    (point.masteryRate === null || typeof point.masteryRate === "number")
  );
}

function isToeflWritingGroup(value: unknown): value is ToeflWritingInsightGroup {
  const group = value as ToeflWritingInsightGroup | null;
  return (
    group != null &&
    typeof group === "object" &&
    typeof group.submissions === "number" &&
    typeof group.graded === "number" &&
    (group.latestSubmissionId === null || typeof group.latestSubmissionId === "string") &&
    (group.latestGradedAt === null || typeof group.latestGradedAt === "string") &&
    (group.latestRubric === null ||
      (typeof group.latestRubric === "object" &&
        typeof group.latestRubric.task_fulfillment === "number" &&
        typeof group.latestRubric.organization === "number" &&
        typeof group.latestRubric.language_use === "number" &&
        typeof group.latestRubric.development_and_accuracy === "number" &&
        typeof group.latestRubric.overall === "number"))
  );
}

function isToeflSpeakingGroup(value: unknown): value is ToeflSpeakingInsightGroup {
  const group = value as ToeflSpeakingInsightGroup | null;
  return (
    group != null &&
    typeof group === "object" &&
    typeof group.submissions === "number" &&
    typeof group.graded === "number" &&
    (group.latestSubmissionId === null || typeof group.latestSubmissionId === "string") &&
    (group.latestGradedAt === null || typeof group.latestGradedAt === "string") &&
    (group.latestRubric === null ||
      (typeof group.latestRubric === "object" &&
        typeof group.latestRubric.delivery === "number" &&
        typeof group.latestRubric.language_use === "number" &&
        typeof group.latestRubric.topic_development === "number" &&
        typeof group.latestRubric.overall === "number"))
  );
}

/**
 * Validates the response contract. A 200 with a malformed payload is a
 * failure: the UI must never render fabricated metrics.
 */
function parseParentPrepInsights(raw: unknown): ParentPrepInsights | null {
  if (raw == null || typeof raw !== "object") return null;
  const value = raw as ParentPrepInsights;
  const questionTypes = value.questionTypes;
  const vocabulary = value.vocabulary;
  const wpm = value.wpm;
  const skipGuess = value.skipGuess;
  if (
    typeof value.childId !== "string" ||
    typeof value.generatedAt !== "string" ||
    typeof value.windowDays !== "number" ||
    typeof value.windowStart !== "string" ||
    typeof value.truncated !== "boolean" ||
    typeof value.prepEnabled !== "boolean" ||
    questionTypes == null ||
    questionTypes.readingScope !== "exam_passages" ||
    !Array.isArray(questionTypes.rows) ||
    !questionTypes.rows.every(isQuestionRow) ||
    typeof questionTypes.unclassified !== "number" ||
    vocabulary == null ||
    vocabulary.tier !== "tier_2" ||
    typeof vocabulary.masteredIntervalDays !== "number" ||
    typeof vocabulary.total !== "number" ||
    typeof vocabulary.mastered !== "number" ||
    typeof vocabulary.learning !== "number" ||
    typeof vocabulary.new !== "number" ||
    (vocabulary.masteryRate !== null && typeof vocabulary.masteryRate !== "number") ||
    !Array.isArray(vocabulary.series) ||
    !vocabulary.series.every(isSeriesPoint) ||
    vocabulary.method !== "current_srs_state_replay" ||
    !isToeflWritingGroup(value.toeflWriting) ||
    !isToeflSpeakingGroup(value.toeflSpeaking) ||
    wpm == null ||
    !Array.isArray(wpm.series) ||
    typeof wpm.status !== "string" ||
    typeof wpm.reason !== "string" ||
    skipGuess == null ||
    typeof skipGuess.attempts !== "number" ||
    typeof skipGuess.skipped !== "number" ||
    typeof skipGuess.flaggedGuesses !== "number" ||
    typeof skipGuess.flaggedCorrect !== "number" ||
    typeof skipGuess.flaggedIncorrect !== "number" ||
    typeof skipGuess.skipNetPoints !== "number" ||
    typeof skipGuess.guessNetPoints !== "number" ||
    typeof skipGuess.guessMinusSkip !== "number" ||
    (skipGuess.guessAccuracy !== null && typeof skipGuess.guessAccuracy !== "number") ||
    (skipGuess.answeredAccuracy !== null && typeof skipGuess.answeredAccuracy !== "number")
  ) {
    return null;
  }
  return value;
}

export async function fetchParentPrepInsights(
  childId: string
): Promise<{ ok: true; insights: ParentPrepInsights } | FetchFailure> {
  let response: Response;
  try {
    response = await fetch(
      `/api/prep/parent-insights?childId=${encodeURIComponent(childId)}`
    );
  } catch {
    return { ok: false, status: 0, serverMessage: null };
  }
  const payload = await readJson(response);
  if (!response.ok) {
    return { ok: false, status: response.status, serverMessage: serverMessageOf(payload) };
  }
  const insights = parseParentPrepInsights(payload);
  if (!insights) {
    return { ok: false, status: response.status, serverMessage: "malformed response" };
  }
  return { ok: true, insights };
}

export function describeInsightsLoadFailure(status: number): string {
  switch (status) {
    case 400:
      return "请求无效，请重新选择孩子后再试。";
    case 401:
      return "登录已过期，请重新登录。";
    case 403:
      return "没有权限查看这个孩子的 Prep 洞察。";
    case 404:
      return "找不到这个孩子。";
    case 0:
      return "网络错误，请检查网络后重试。";
    default:
      return "洞察加载失败，请稍后重试。";
  }
}

// ---------------------------------------------------------------------------
// GET /api/prep/score-band
// ---------------------------------------------------------------------------

function isScoreBandSection(value: unknown): value is ScoreBandSection {
  const section = value as ScoreBandSection | null;
  if (section == null || typeof section !== "object") return false;
  if (section.status === "estimated") {
    return (
      section.band != null &&
      typeof section.band.low === "number" &&
      typeof section.band.high === "number" &&
      (section.confidence === "low" ||
        section.confidence === "medium" ||
        section.confidence === "high") &&
      typeof section.sampleSize === "number" &&
      section.method === "accuracy_heuristic_v1"
    );
  }
  if (section.status === "insufficient_data") {
    return (
      typeof section.sampleSize === "number" &&
      typeof section.reason === "string"
    );
  }
  return false;
}

function isScoreBandGroup(value: unknown, keys: string[]): boolean {
  const group = value as
    | { sections?: Record<string, unknown>; total?: unknown }
    | null;
  return (
    group != null &&
    typeof group === "object" &&
    group.sections != null &&
    typeof group.sections === "object" &&
    keys.every((key) => isScoreBandSection(group.sections![key])) &&
    isScoreBandSection(group.total)
  );
}

/**
 * Validates the score-band response. A 200 with a malformed payload is a
 * failure: the dashboard must never render a fabricated or partial band.
 */
function parseParentScoreBand(raw: unknown): ParentScoreBand | null {
  if (raw == null || typeof raw !== "object") return null;
  const value = raw as ParentScoreBand;
  if (
    typeof value.childId !== "string" ||
    typeof value.generatedAt !== "string" ||
    typeof value.windowDays !== "number" ||
    typeof value.windowStart !== "string" ||
    typeof value.truncated !== "boolean" ||
    value.official !== false ||
    value.method !== "accuracy_heuristic_v1" ||
    typeof value.note !== "string" ||
    !isScoreBandGroup(value.ssat, ["verbal", "quantitative", "reading"]) ||
    !isScoreBandGroup(value.toefl, ["reading", "listening", "writing", "speaking"])
  ) {
    return null;
  }
  return value;
}

export async function fetchParentPrepScoreBand(
  childId: string
): Promise<{ ok: true; band: ParentScoreBand } | FetchFailure> {
  let response: Response;
  try {
    response = await fetch(
      `/api/prep/score-band?childId=${encodeURIComponent(childId)}`
    );
  } catch {
    return { ok: false, status: 0, serverMessage: null };
  }
  const payload = await readJson(response);
  if (!response.ok) {
    return { ok: false, status: response.status, serverMessage: serverMessageOf(payload) };
  }
  const band = parseParentScoreBand(payload);
  if (!band) {
    return { ok: false, status: response.status, serverMessage: "malformed response" };
  }
  return { ok: true, band };
}

export function describeScoreBandLoadFailure(status: number): string {
  switch (status) {
    case 400:
      return "请求无效，请重新选择孩子后再试。";
    case 401:
      return "登录已过期，请重新登录。";
    case 403:
      return "没有权限查看这个孩子的分数区间。";
    case 404:
      return "找不到这个孩子。";
    case 0:
      return "网络错误，请检查网络后重试。";
    default:
      return "分数区间暂时无法加载。";
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/prep/settings (existing route; contract unchanged)
// ---------------------------------------------------------------------------

export type PrepSettingsValues = {
  prepEnabled: boolean;
  prepTracks: PrepTrack[];
  prepDailyMinutes: number;
  prepWeekendMinutes: number | null;
};

function parseSettings(payload: unknown): PrepSettingsValues | null {
  const settings = (payload as { settings?: unknown } | null)?.settings;
  const value = settings as PrepSettingsValues | null;
  if (
    value == null ||
    typeof value !== "object" ||
    typeof value.prepEnabled !== "boolean" ||
    !Array.isArray(value.prepTracks) ||
    typeof value.prepDailyMinutes !== "number" ||
    (value.prepWeekendMinutes !== null && typeof value.prepWeekendMinutes !== "number")
  ) {
    return null;
  }
  return {
    prepEnabled: value.prepEnabled,
    prepTracks: [...value.prepTracks],
    prepDailyMinutes: value.prepDailyMinutes,
    prepWeekendMinutes: value.prepWeekendMinutes,
  };
}

/**
 * Sends a changed-fields patch to the existing settings route. `ok: true`
 * only when the server returned a well-formed `settings` object; the caller
 * applies exactly that server state, never the local draft.
 */
export async function patchPrepSettings(
  patch: Record<string, unknown>
): Promise<{ ok: true; settings: PrepSettingsValues } | FetchFailure> {
  let response: Response;
  try {
    response = await fetch("/api/prep/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  } catch {
    return { ok: false, status: 0, serverMessage: null };
  }
  const payload = await readJson(response);
  if (!response.ok) {
    return { ok: false, status: response.status, serverMessage: serverMessageOf(payload) };
  }
  const settings = parseSettings(payload);
  if (!settings) {
    return { ok: false, status: response.status, serverMessage: "malformed response" };
  }
  return { ok: true, settings };
}

/**
 * Chinese copy for the settings route's validation messages. The messages'
 * field-name prefixes are part of the server's contract (activation.ts owns
 * them); the ranges come from the same module, so they can never drift.
 */
export function mapValidationMessage(serverMessage: string): string {
  if (serverMessage.startsWith("prepDailyMinutes")) {
    return `平日目标必须是 ${PREP_WEEKDAY_MIN_MINUTES}–${PREP_WEEKDAY_MAX_MINUTES} 之间的整数`;
  }
  if (serverMessage.startsWith("prepWeekendMinutes")) {
    return `周末目标必须留空，或填写 ${PREP_WEEKEND_MIN_MINUTES}–${PREP_WEEKEND_MAX_MINUTES} 之间的整数`;
  }
  if (serverMessage.startsWith("prepTracks")) {
    return "备考方向只能选择 SSAT 或 TOEFL";
  }
  if (serverMessage.startsWith("prepEnabled")) {
    return "开启状态只能为 是 或 否";
  }
  return serverMessage;
}

export function describeSettingsSaveFailure(status: number): string {
  switch (status) {
    case 400:
      return "保存被拒绝，设置未更新。";
    case 401:
      return "登录已过期，请重新登录后再保存。";
    case 403:
      return "没有权限修改这个孩子的 Prep 设置，设置未更新。";
    case 404:
      return "找不到这个孩子，设置未更新。";
    case 0:
      return "网络错误，设置未保存。";
    default:
      return "保存失败，服务器没有更新设置。";
  }
}

// ---------------------------------------------------------------------------
// POST /api/prep/import/batch and /api/prep/import/photo-ocr
// ---------------------------------------------------------------------------

export type ImportErrorEntry = { line?: number; index?: number; reason: string };

export type ImportBatchResult = {
  inserted: number;
  errors: ImportErrorEntry[];
};

function parseImportBatchResult(payload: unknown): ImportBatchResult | null {
  const value = payload as ImportBatchResult | null;
  if (
    value == null ||
    typeof value !== "object" ||
    typeof value.inserted !== "number" ||
    !Array.isArray(value.errors) ||
    !value.errors.every(
      (entry) =>
        entry != null &&
        typeof entry === "object" &&
        typeof (entry as { reason?: unknown }).reason === "string"
    )
  ) {
    return null;
  }
  return {
    inserted: value.inserted,
    errors: value.errors.map((entry) => ({
      line: typeof entry.line === "number" ? entry.line : undefined,
      index: typeof entry.index === "number" ? entry.index : undefined,
      reason: entry.reason,
    })),
  };
}

export type ImportBatchBody = {
  childId: string;
  source: "csv_import" | "photo_ocr";
  text?: string;
  items?: unknown[];
  previewToken?: string;
};

export async function postImportBatch(
  body: ImportBatchBody
): Promise<{ ok: true; result: ImportBatchResult } | FetchFailure> {
  let response: Response;
  try {
    response = await fetch("/api/prep/import/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, serverMessage: null };
  }
  const payload = await readJson(response);
  if (!response.ok) {
    return { ok: false, status: response.status, serverMessage: serverMessageOf(payload) };
  }
  const result = parseImportBatchResult(payload);
  if (!result) {
    return { ok: false, status: response.status, serverMessage: "malformed response" };
  }
  return { ok: true, result };
}

export type OcrPreview = {
  extractedText: string;
  fields: {
    domain: "verbal_synonym" | "verbal_analogy" | "reading";
    customSnapshot: {
      kind: "question";
      prompt: string;
      choices: string[];
      answer: string;
    };
  };
  previewToken: string;
};

function parseOcrPreview(payload: unknown): OcrPreview | null {
  const preview = (payload as { preview?: unknown } | null)?.preview as OcrPreview | null;
  if (
    preview == null ||
    typeof preview !== "object" ||
    typeof preview.extractedText !== "string" ||
    typeof preview.previewToken !== "string" ||
    preview.fields == null ||
    typeof preview.fields.domain !== "string" ||
    preview.fields.customSnapshot == null ||
    typeof preview.fields.customSnapshot !== "object" ||
    typeof preview.fields.customSnapshot.prompt !== "string" ||
    !Array.isArray(preview.fields.customSnapshot.choices) ||
    !preview.fields.customSnapshot.choices.every((choice) => typeof choice === "string") ||
    typeof preview.fields.customSnapshot.answer !== "string"
  ) {
    return null;
  }
  return preview;
}

export async function postPhotoOcr(
  childId: string,
  file: File
): Promise<{ ok: true; preview: OcrPreview } | FetchFailure> {
  let response: Response;
  try {
    const form = new FormData();
    form.append("childId", childId);
    form.append("file", file, file.name);
    response = await fetch("/api/prep/import/photo-ocr", {
      method: "POST",
      body: form,
    });
  } catch {
    return { ok: false, status: 0, serverMessage: null };
  }
  const payload = await readJson(response);
  if (!response.ok) {
    return { ok: false, status: response.status, serverMessage: serverMessageOf(payload) };
  }
  const preview = parseOcrPreview(payload);
  if (!preview) {
    return { ok: false, status: response.status, serverMessage: "malformed response" };
  }
  return { ok: true, preview };
}

export function describeImportFailure(status: number, photo: boolean): string {
  switch (status) {
    case 400:
      return "导入被拒绝，请检查内容格式后再试。";
    case 401:
      return photo
        ? "识别预览已过期或无效，请重新上传照片识别。"
        : "登录已过期，请重新登录。";
    case 403:
      return "没有权限为这个孩子导入错题。";
    case 404:
      return "找不到这个孩子。";
    case 413:
      return "图片太大，请压缩或裁剪为单题照片后再试。";
    case 415:
      return "不支持的文件格式：请上传单题的照片或截图（不支持 PDF）。";
    case 502:
      return photo
        ? "题目识别失败，请换一张更清晰的照片重试。"
        : "导入服务暂时不可用，请稍后重试。";
    case 0:
      return "网络错误，导入未完成。";
    default:
      return "导入失败，请稍后重试。";
  }
}
