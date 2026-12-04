/**
 * TOEFL writing rubric grader.
 *
 * The shared provider plumbing owns the OpenAI-compatible request and timeout
 * (`@/lib/prep/writing/provider`). This module owns the TOEFL system prompt, the
 * five 1–5 dimensions and the strict validator. `fetch` is injectable so tests
 * never touch the network.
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

export const TOEFL_WRITING_DIMENSIONS = [
  "task_fulfillment",
  "organization",
  "language_use",
  "development_and_accuracy",
  "overall",
] as const;

export type ToeflWritingDimension = (typeof TOEFL_WRITING_DIMENSIONS)[number];

export type ToeflWritingRubric = {
  task_fulfillment: number;
  organization: number;
  language_use: number;
  development_and_accuracy: number;
  overall: number;
};

export type ToeflWritingFeedback = {
  strengths: string[];
  improvements: string[];
};

export type ToeflWritingGrade = {
  rubric: ToeflWritingRubric;
  feedback: ToeflWritingFeedback;
};

export type ToeflWritingGradeResult =
  | { status: "graded"; grade: ToeflWritingGrade }
  | { status: "grading_unavailable"; reason: "provider_not_configured" }
  | {
      status: "grading_failed";
      reason: "invalid_provider_output" | "provider_error" | "provider_timeout";
    };

export type ToeflWritingTaskType = "integrated" | "academic_discussion";

export type GradeToeflWritingInput = {
  taskType: ToeflWritingTaskType;
  prompt: string;
  essay: string;
  wordCount: number;
  /** The integrated task's reading passage; ignored for academic discussion. */
  readingPassage?: string | null;
  fetchImpl?: typeof fetch;
  env?: WritingProviderEnv;
};

const MIN_DIMENSION = 1;
const MAX_DIMENSION = 5;

const SYSTEM_PROMPT = [
  "You are an experienced TOEFL writing coach grading a timed practice response.",
  "Return ONLY a JSON object with these keys:",
  '"task_fulfillment", "organization", "language_use", "development_and_accuracy", "overall", "strengths", "improvements".',
  "Each of task_fulfillment, organization, language_use, development_and_accuracy and overall is an integer from 1 to 5.",
  "strengths and improvements are arrays of 1 to 5 short, concrete strings.",
  "Do not return a predicted, scaled, section or total TOEFL score. Do not return prose outside the JSON object.",
].join(" ");

function taskInstruction(taskType: ToeflWritingTaskType): string {
  if (taskType === "integrated") {
    return "Task: Integrated writing. Summarize the lecture and explain how it responds to the reading passage.";
  }
  return "Task: Academic discussion. Write a post that responds to the professor and contributes to the class discussion.";
}

/**
 * Strict normalization of one provider payload. Returns null for any shape
 * that does not match the rubric contract exactly, so a malformed provider
 * answer can never be stored as a partial score.
 */
export function validateToeflWritingGrade(
  payload: unknown
): ToeflWritingGrade | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const raw = payload as Record<string, unknown>;

  const dimensions: Partial<Record<ToeflWritingDimension, number>> = {};
  for (const dimension of TOEFL_WRITING_DIMENSIONS) {
    const value = raw[dimension];
    if (!isIntegerInRange(value, MIN_DIMENSION, MAX_DIMENSION)) return null;
    dimensions[dimension] = value;
  }

  const strengths = boundedStrings(raw.strengths);
  const improvements = boundedStrings(raw.improvements);
  if (strengths === null || improvements === null) return null;

  return {
    rubric: {
      task_fulfillment: dimensions.task_fulfillment!,
      organization: dimensions.organization!,
      language_use: dimensions.language_use!,
      development_and_accuracy: dimensions.development_and_accuracy!,
      overall: dimensions.overall!,
    },
    feedback: { strengths, improvements },
  };
}

export async function gradeToeflWriting(
  input: GradeToeflWritingInput
): Promise<ToeflWritingGradeResult> {
  const sections = [
    taskInstruction(input.taskType),
    "",
    `Prompt: ${input.prompt}`,
  ];
  if (input.taskType === "integrated" && input.readingPassage) {
    sections.push("", "Reading passage:", input.readingPassage);
  }
  sections.push("", `Essay (${input.wordCount} words):`, input.essay);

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

  const grade = validateToeflWritingGrade(parsed);
  if (grade === null) {
    return { status: "grading_failed", reason: "invalid_provider_output" };
  }
  return { status: "graded", grade };
}
