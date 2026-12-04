/**
 * SSAT writing rubric grader (SCEN-WRITE-07, 08, 09).
 *
 * Every provider call is injected through `fetchImpl`; no test opens a socket.
 * The strict parser is the oracle: valid rubric JSON becomes `graded`, and any
 * malformed, out-of-range or unbounded payload becomes `grading_failed`.
 */
import { describe, expect, it, vi } from "vitest";
import { gradeWriting, validateWritingGrade } from "@/lib/prep/writing/grader";

const ENV = { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://llm.test/v1" };

const VALID = {
  ideas: 3,
  organization: 2,
  language: 4,
  conventions: 3,
  overall: 3,
  strengths: ["Clear thesis", "Specific example"],
  improvements: ["Tighten the conclusion", "Vary sentence length"],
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
    result: gradeWriting({
      prompt: "Write about an unexpected helper.",
      essay: "One two three four five.",
      wordCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env,
    }),
  };
}

describe("SCEN-WRITE-07: a valid provider rubric is stored", () => {
  it("returns the four dimensions, overall and bounded feedback", async () => {
    const { result } = grade(VALID);
    await expect(result).resolves.toEqual({
      status: "graded",
      grade: {
        rubric: {
          ideas: 3,
          organization: 2,
          language: 4,
          conventions: 3,
          overall: 3,
        },
        feedback: {
          strengths: ["Clear thesis", "Specific example"],
          improvements: ["Tighten the conclusion", "Vary sentence length"],
        },
      },
    });
  });

  it("sends the prompt, essay and strict JSON instruction to the chat endpoint", async () => {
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
    expect(userMessage.content).toContain("Write about an unexpected helper.");
    expect(userMessage.content).toContain("One two three four five.");
    const systemMessage = body.messages.find((message: { role: string }) => message.role === "system");
    expect(systemMessage.content).toContain("ideas");
    expect(systemMessage.content).toContain("1 to 4");
    expect(systemMessage.content).toContain("predicted");
  });
});

describe("SCEN-WRITE-09: a missing provider key is explicit", () => {
  it("reports grading_unavailable without calling fetch", async () => {
    const fetchImpl = vi.fn();
    const result = await gradeWriting({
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

describe("SCEN-WRITE-08: malformed or out-of-range output is rejected", () => {
  it.each([
    ["non-JSON content", undefined],
    ["non-object JSON", [1, 2, 3]],
    ["missing dimension", { ...VALID, conventions: undefined }],
    ["out-of-range dimension", { ...VALID, ideas: 5 }],
    ["zero dimension", { ...VALID, organization: 0 }],
    ["fractional dimension", { ...VALID, language: 2.5 }],
    ["string dimension", { ...VALID, conventions: "3" }],
    ["out-of-range overall", { ...VALID, overall: 5 }],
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
    const result = await gradeWriting({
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
    const result = await gradeWriting({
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
    const result = await gradeWriting({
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
    const result = await gradeWriting({
      prompt: "Prompt",
      essay: "Essay",
      wordCount: 1,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "grading_failed", reason: "provider_error" });
  });

  it("fails without inventing an average when a dimension is absent", () => {
    const { overall: _overall, ...withoutOverall } = VALID;
    expect(validateWritingGrade(withoutOverall)).toBeNull();
  });
});
