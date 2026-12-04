/**
 * TOEFL speaking rubric grader.
 *
 * The shared provider plumbing owns the OpenAI-compatible request and timeout
 * (`@/lib/prep/writing/provider`). This module owns the speaking system
 * prompt, the four 1–4 dimensions, the bounded strengths/improvements and the
 * one bounded model-response rewrite. `fetch` is injectable so tests never
 * touch the network.
 *
 * Anything malformed, missing, out of range or unbounded is rejected as
 * `grading_failed`; a missing key is `grading_unavailable`. No predicted or
 * scaled TOEFL score is ever requested, derived or stored.
 */

import {
  boundedStrings,
  isIntegerInRange,
  requestWritingCompletion,
  type WritingProviderEnv,
} from "@/lib/prep/writing/provider";

export const TOEFL_SPEAKING_DIMENSIONS = [
  "delivery",
  "language_use",
  "topic_development",
  "overall",
] as const;

export type ToeflSpeakingDimension = (typeof TOEFL_SPEAKING_DIMENSIONS)[number];

export type ToeflSpeakingRubric = {
  delivery: number;
  language_use: number;
  topic_development: number;
  overall: number;
};

export type ToeflSpeakingFeedback = {
  strengths: string[];
  improvements: string[];
  model_response: string;
};

export type ToeflSpeakingGrade = {
  rubric: ToeflSpeakingRubric;
  feedback: ToeflSpeakingFeedback;
};

export type ToeflSpeakingGradeResult =
  | { status: "graded"; grade: ToeflSpeakingGrade }
  | { status: "grading_unavailable"; reason: "provider_not_configured" }
  | {
      status: "grading_failed";
      reason: "invalid_provider_output" | "provider_error" | "provider_timeout";
    };

export type ToeflSpeakingTaskType = "independent" | "integrated";

export type GradeToeflSpeakingInput = {
  taskType: ToeflSpeakingTaskType;
  prompt: string;
  transcript: string;
  /** The integrated task's reading passage; ignored for independent tasks. */
  readingPassage?: string | null;
  fetchImpl?: typeof fetch;
  env?: WritingProviderEnv;
};

const MIN_DIMENSION = 1;
const MAX_DIMENSION = 4;
export const MODEL_RESPONSE_MAX_CHARS = 1200;

const SYSTEM_PROMPT = [
  "You are an experienced TOEFL speaking coach grading a timed practice response.",
  "Return ONLY a JSON object with these keys:",
  '"delivery", "language_use", "topic_development", "overall", "strengths", "improvements", "model_response".',
  "Each of delivery, language_use, topic_development and overall is an integer from 1 to 4.",
  "strengths and improvements are arrays of 1 to 5 short, concrete strings.",
  "model_response is one improved spoken-model answer of at most 1200 characters.",
  "Do not return a predicted, scaled, section or total TOEFL score. Do not return prose outside the JSON object.",
].join(" ");

function taskInstruction(taskType: ToeflSpeakingTaskType): string {
  if (taskType === "integrated") {
    return "Task: Integrated speaking. Summarize the lecture and explain how it responds to the reading passage.";
  }
  return "Task: Independent speaking. Answer the prompt with a clear opinion and supporting details.";
}

/**
 * Strict normalization of one provider payload. Returns null for any shape
 * that does not match the rubric contract exactly, so a malformed provider
 * answer can never be stored as a partial score.
 */
export function validateToeflSpeakingGrade(
  payload: unknown
): ToeflSpeakingGrade | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const raw = payload as Record<string, unknown>;

  const dimensions: Partial<Record<ToeflSpeakingDimension, number>> = {};
  for (const dimension of TOEFL_SPEAKING_DIMENSIONS) {
    const value = raw[dimension];
    if (!isIntegerInRange(value, MIN_DIMENSION, MAX_DIMENSION)) return null;
    dimensions[dimension] = value;
  }

  const strengths = boundedStrings(raw.strengths);
  const improvements = boundedStrings(raw.improvements);
  if (strengths === null || improvements === null) return null;

  const modelResponse = raw.model_response;
  if (typeof modelResponse !== "string") return null;
  const trimmedModelResponse = modelResponse.trim();
  if (
    trimmedModelResponse === "" ||
    trimmedModelResponse.length > MODEL_RESPONSE_MAX_CHARS
  ) {
    return null;
  }

  return {
    rubric: {
      delivery: dimensions.delivery!,
      language_use: dimensions.language_use!,
      topic_development: dimensions.topic_development!,
      overall: dimensions.overall!,
    },
    feedback: {
      strengths,
      improvements,
      model_response: trimmedModelResponse,
    },
  };
}

export async function gradeToeflSpeaking(
  input: GradeToeflSpeakingInput
): Promise<ToeflSpeakingGradeResult> {
  const sections = [
    taskInstruction(input.taskType),
    "",
    `Prompt: ${input.prompt}`,
  ];
  if (input.taskType === "integrated" && input.readingPassage) {
    sections.push("", "Reading passage:", input.readingPassage);
  }
  sections.push("", "Transcript of the spoken response:", input.transcript);

  const result = await requestWritingCompletion({
    systemPrompt: SYSTEM_PROMPT,
    userContent: sections.join("\n"),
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

  const grade = validateToeflSpeakingGrade(parsed);
  if (grade === null) {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }
  return { status: "graded", grade };
}
