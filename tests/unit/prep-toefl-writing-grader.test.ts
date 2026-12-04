/**
 * TOEFL writing rubric grader (SCEN-PTW-10, 11, 12).
 *
 * Every provider call is injected through `fetchImpl`; no test opens a socket.
 * The strict parser is the oracle: valid TOEFL rubric JSON becomes `graded`,
 * and any malformed, out-of-range or unbounded payload becomes
 * `grading_failed`. No score is ever invented.
 */
import { describe, expect, it, vi } from "vitest";
import {
  gradeToeflWriting,
  validateToeflWritingGrade,
} from "@/lib/prep/toefl-writing/grader";

const ENV = { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://llm.test/v1" };

const VALID = {
  task_fulfillment: 4,
  organization: 3,
  language_use: 5,
  development_and_accuracy: 2,
  overall: 4,
  strengths: ["Clear summary of the lecture", "Accurate comparison"],
  improvements: ["Add a specific detail", "Vary sentence structure"],
};

function providerResponse(payload: unknown) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function grade(payload: unknown, env: Record<string, string> = ENV) {
  const fetchImpl = vi.fn().mockResolvedValue(providerResponse(payload));
  return {
    fetchImpl,
    result: gradeToeflWriting({
      taskType: "integrated",
      prompt: "Summarize the lecture.",
      readingPassage: "The reading says one thing.",
      essay: "One two three four five.",
      wordCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env,
    }),
  };
}

describe("SCEN-PTW-10: a valid TOEFL rubric is stored", () => {
  it("returns the five dimensions and bounded feedback", async () => {
    const { result } = grade(VALID);
    await expect(result).resolves.toEqual({
      status: "graded",
      grade: {
        rubric: {
          task_fulfillment: 4,
          organization: 3,
          language_use: 5,
          development_and_accuracy: 2,
          overall: 4,
        },
        feedback: {
          strengths: ["Clear summary of the lecture", "Accurate comparison"],
          improvements: ["Add a specific detail", "Vary sentence structure"],
        },
      },
    });
  });

  it("sends the integrated reading, prompt and essay with strict JSON instructions", async () => {
    const { fetchImpl, result } = grade(VALID);
    await result;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://llm.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(init.body));
    expect(body.temperature).toBe(0);
    const userMessage = body.messages.find((message: { role: string }) => message.role === "user");
    expect(userMessage.content).toContain("The reading says one thing.");
    expect(userMessage.content).toContain("Summarize the lecture.");
    expect(userMessage.content).toContain("One two three four five.");
    const systemMessage = body.messages.find((message: { role: string }) => message.role === "system");
    expect(systemMessage.content).toContain("task_fulfillment");
    expect(systemMessage.content).toContain("1 to 5");
    expect(systemMessage.content).toContain("predicted");
  });

  it("omits the reading passage for an academic discussion prompt", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(providerResponse(VALID));
    await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Respond to the professor.",
      readingPassage: "Should not appear.",
      essay: "One two three.",
      wordCount: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    const body = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
    const userMessage = body.messages.find((message: { role: string }) => message.role === "user");
    expect(userMessage.content).toContain("Academic discussion");
    expect(userMessage.content).not.toContain("Should not appear.");
  });
});

describe("SCEN-PTW-12: a missing provider key is explicit", () => {
  it("reports grading_unavailable without calling fetch", async () => {
    const fetchImpl = vi.fn();
    const result = await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: {},
    });
    expect(result).toEqual({
      status: "grading_unavailable",
      reason: "provider_not_configured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("SCEN-PTW-11: malformed or out-of-range output is rejected", () => {
  it.each([
    ["non-object JSON", [1, 2, 3]],
    ["missing dimension", { ...VALID, organization: undefined }],
    ["zero dimension", { ...VALID, organization: 0 }],
    ["six dimension", { ...VALID, language_use: 6 }],
    ["fractional dimension", { ...VALID, development_and_accuracy: 2.5 }],
    ["string dimension", { ...VALID, task_fulfillment: "4" }],
    ["missing overall", { ...VALID, overall: undefined }],
    ["out-of-range overall", { ...VALID, overall: 6 }],
    ["missing strengths", { ...VALID, strengths: undefined }],
    ["empty strengths", { ...VALID, strengths: [] }],
    ["too many improvements", { ...VALID, improvements: ["a", "b", "c", "d", "e", "f"] }],
    ["non-string improvement", { ...VALID, improvements: [42] }],
    ["blank strength", { ...VALID, strengths: ["  "] }],
    ["overlong improvement", { ...VALID, improvements: ["x".repeat(401)] }],
  ])("fails %s", async (_label, payload) => {
    const { result } = grade(payload);
    await expect(result).resolves.toEqual({
      status: "grading_failed",
      reason: "invalid_provider_output",
    });
  });

  it("fails when the provider returns a non-JSON content string", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), {
        status: 200,
      })
    );
    const result = await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "grading_failed", reason: "invalid_provider_output" });
  });

  it("fails when the chat envelope is malformed", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [] }), { status: 200 })
    );
    const result = await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "grading_failed", reason: "invalid_provider_output" });
  });

  it("fails when the provider responds with an HTTP error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("nope", { status: 500 }));
    const result = await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "grading_failed", reason: "provider_error" });
  });

  it("fails when the network request throws", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("offline"));
    const result = await gradeToeflWriting({
      taskType: "academic_discussion",
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "grading_failed", reason: "provider_error" });
  });

  it("never invents a score when a dimension is absent", () => {
    const { overall: _overall, ...withoutOverall } = VALID;
    expect(validateToeflWritingGrade(withoutOverall)).toBeNull();
  });
});
