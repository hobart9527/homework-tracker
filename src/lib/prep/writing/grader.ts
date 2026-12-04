/**
 * SSAT writing rubric grader.
 *
 * The provider is an OpenAI-compatible chat completion endpoint configured
 * through the shared Prep writing provider plumbing (`MINIMAX_API_KEY` /
 * `OPENAI_API_KEY`, `OPENAI_BASE_URL`). `fetch` is injectable so tests never
 * touch the network.
 *
 * The rubric is fixed at four 1–4 dimensions plus a 1–4 overall and bounded
 * strengths/improvements arrays. Anything malformed, missing, out of range or
 * unbounded is rejected as `grading_failed`; a missing key is
 * `grading_unavailable`. No score is ever derived or filled in locally.
 */

import {
  boundedStrings,
  isIntegerInRange,
  requestWritingCompletion,
  type WritingProviderEnv,
} from "./provider";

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

export type WritingGraderEnv = WritingProviderEnv;

export type GradeWritingInput = {
  prompt: string;
  essay: string;
  wordCount: number;
  fetchImpl?: typeof fetch;
  env?: WritingGraderEnv;
};

const MIN_DIMENSION = 1;
const MAX_DIMENSION = 4;

const SYSTEM_PROMPT = [
  "You are an experienced SSAT writing coach grading a 25-minute practice essay.",
  "Return ONLY a JSON object with these keys:",
  '"ideas", "organization", "language", "conventions", "overall", "strengths", "improvements".',
  "Each of ideas, organization, language, conventions and overall is an integer from 1 to 4.",
  "strengths and improvements are arrays of 1 to 5 short, concrete strings.",
  "Do not return a predicted, scaled or percentile SSAT score. Do not return prose outside the JSON object.",
].join(" ");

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

export async function gradeWriting(
  input: GradeWritingInput
): Promise<WritingGradeResult> {
  const result = await requestWritingCompletion({
    systemPrompt: SYSTEM_PROMPT,
    userContent: [
      `Prompt: ${input.prompt}`,
      "",
      `Essay (${input.wordCount} words):`,
      input.essay,
    ].join("\n"),
    fetchImpl: input.fetchImpl,
    env: input.env,
  });

  if (result.status !== "ok") return result;

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }

  const grade = validateWritingGrade(parsed);
  if (grade === null) {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }
  return { status: "graded", grade };
}
