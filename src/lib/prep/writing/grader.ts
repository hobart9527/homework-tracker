/**
 * SSAT writing rubric grader.
 *
 * The provider is an OpenAI-compatible chat completion endpoint configured
 * through the same env contract as the rest of Prep (`MINIMAX_API_KEY` /
 * `OPENAI_API_KEY`, `OPENAI_BASE_URL`). `fetch` is injectable so tests never
 * touch the network.
 *
 * The rubric is fixed at four 1–4 dimensions plus a 1–4 overall and bounded
 * strengths/improvements arrays. Anything malformed, missing, out of range or
 * unbounded is rejected as `grading_failed`; a missing key is
 * `grading_unavailable`. No score is ever derived or filled in locally.
 */

export const WRITING_DIMENSIONS = [
  "ideas",
  "organization",
  "language",
  "conventions",
] as const;

export type WritingDimension = (typeof WRITING_DIMENSIONS)[number];

export type WritingRubric = {
  ideas: number;
  organization: number;
  language: number;
  conventions: number;
  overall: number;
};

export type WritingFeedback = {
  strengths: string[];
  improvements: string[];
};

export type WritingGrade = {
  rubric: WritingRubric;
  feedback: WritingFeedback;
};

export type WritingGradeResult =
  | { status: "graded"; grade: WritingGrade }
  | { status: "grading_unavailable"; reason: "provider_not_configured" }
  | {
      status: "grading_failed";
      reason: "invalid_provider_output" | "provider_error" | "provider_timeout";
    };

export type WritingGraderEnv = {
  MINIMAX_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_WRITING_MODEL?: string;
  OPENAI_READING_MODEL?: string;
};

export type GradeWritingInput = {
  prompt: string;
  essay: string;
  wordCount: number;
  fetchImpl?: typeof fetch;
  env?: WritingGraderEnv;
};

const MIN_DIMENSION = 1;
const MAX_DIMENSION = 4;
const MAX_FEEDBACK_ITEMS = 5;
const MAX_FEEDBACK_CHARS = 400;
const PROVIDER_TIMEOUT_MS = 20_000;

const SYSTEM_PROMPT = [
  "You are an experienced SSAT writing coach grading a 25-minute practice essay.",
  "Return ONLY a JSON object with these keys:",
  '"ideas", "organization", "language", "conventions", "overall", "strengths", "improvements".',
  "Each of ideas, organization, language, conventions and overall is an integer from 1 to 4.",
  "strengths and improvements are arrays of 1 to 5 short, concrete strings.",
  "Do not return a predicted, scaled or percentile SSAT score. Do not return prose outside the JSON object.",
].join(" ");

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

function boundedStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length < 1 || value.length > MAX_FEEDBACK_ITEMS) return null;
  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (trimmed === "" || trimmed.length > MAX_FEEDBACK_CHARS) return null;
    strings.push(trimmed);
  }
  return strings;
}

/**
 * Strict normalization of one provider payload. Returns null for any shape
 * that does not match the rubric contract exactly, so a malformed provider
 * answer can never be stored as a partial score.
 */
export function validateWritingGrade(payload: unknown): WritingGrade | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const raw = payload as Record<string, unknown>;

  const dimensions: Partial<Record<WritingDimension, number>> = {};
  for (const dimension of WRITING_DIMENSIONS) {
    const value = raw[dimension];
    if (!isIntegerInRange(value, MIN_DIMENSION, MAX_DIMENSION)) return null;
    dimensions[dimension] = value;
  }

  const overall = raw.overall;
  if (!isIntegerInRange(overall, MIN_DIMENSION, MAX_DIMENSION)) return null;

  const strengths = boundedStrings(raw.strengths);
  const improvements = boundedStrings(raw.improvements);
  if (strengths === null || improvements === null) return null;

  return {
    rubric: {
      ideas: dimensions.ideas!,
      organization: dimensions.organization!,
      language: dimensions.language!,
      conventions: dimensions.conventions!,
      overall,
    },
    feedback: { strengths, improvements },
  };
}

type ProviderConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
};

function providerConfig(env: WritingGraderEnv): ProviderConfig {
  const miniMaxKey = env.MINIMAX_API_KEY;
  const apiKey = miniMaxKey || env.OPENAI_API_KEY || "";
  return {
    apiKey,
    baseUrl: miniMaxKey
      ? "https://api.minimaxi.com/v1"
      : env.OPENAI_BASE_URL || "https://api.minimaxi.com/v1",
    model: miniMaxKey
      ? "MiniMax-M2.7"
      : env.OPENAI_WRITING_MODEL || env.OPENAI_READING_MODEL || "MiniMax-M2.7",
  };
}

/** Extracts `choices[0].message.content` as a JSON string, or null. */
function providerContent(payload: unknown): string | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const choices = (payload as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (first == null || typeof first !== "object" || Array.isArray(first)) return null;
  const message = (first as Record<string, unknown>).message;
  if (message == null || typeof message !== "object" || Array.isArray(message)) return null;
  const content = (message as Record<string, unknown>).content;
  return typeof content === "string" ? content : null;
}

export async function gradeWriting(
  input: GradeWritingInput
): Promise<WritingGradeResult> {
  const config = providerConfig(
    (input.env ?? process.env) as WritingGraderEnv
  );
  if (config.apiKey === "") {
    // No key: honest unavailable state, no request, no fabricated score.
    return { status: "grading_unavailable", reason: "provider_not_configured" };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(
      `${config.baseUrl.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                `Prompt: ${input.prompt}`,
                "",
                `Essay (${input.wordCount} words):`,
                input.essay,
              ].join("\n"),
            },
          ],
        }),
        signal: controller.signal,
      }
    );
  } catch (error) {
    const aborted =
      error instanceof Error &&
      (error.name === "AbortError" || controller.signal.aborted);
    return {
      status: "grading_failed",
      reason: aborted ? "provider_timeout" : "provider_error",
    };
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    return { status: "grading_failed", reason: "provider_error" };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }

  const content = providerContent(payload);
  if (content === null) {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }

  const grade = validateWritingGrade(parsed);
  if (grade === null) {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }
  return { status: "graded", grade };
}
