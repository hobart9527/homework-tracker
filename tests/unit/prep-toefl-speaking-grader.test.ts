/**
 * TOEFL speaking grader (SCEN-SPK-13, 14, 15).
 *
 * The OpenAI-compatible provider is faked at `fetch`; no test opens a socket.
 * The contract under test: four 1–4 dimensions, bounded strengths and
 * improvements, one bounded model-response rewrite, and honest unavailable /
 * failed states.
 */
import { describe, expect, it, vi } from "vitest";
import {
  MODEL_RESPONSE_MAX_CHARS,
  gradeToeflSpeaking,
  validateToeflSpeakingGrade,
} from "@/lib/prep/toefl-speaking/grader";

const VALID = {
  delivery: 3,
  language_use: 4,
  topic_development: 2,
  overall: 3,
  strengths: ["Clear opinion"],
  improvements: ["Add one supporting detail"],
  model_response: "I prefer studying in a quiet library because it helps me focus.",
};

function providerResponse(payload: unknown, status = 200) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    { status, headers: { "content-type": "application/json" } }
  );
}

const ENV = { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://llm.test/v1", MINIMAX_API_KEY: "" };

describe("validateToeflSpeakingGrade", () => {
  it("accepts the strict shape with four 1–4 dimensions", () => {
    expect(validateToeflSpeakingGrade(VALID)).toEqual({
      rubric: {
        delivery: 3,
        language_use: 4,
        topic_development: 2,
        overall: 3,
      },
      feedback: {
        strengths: ["Clear opinion"],
        improvements: ["Add one supporting detail"],
        model_response: "I prefer studying in a quiet library because it helps me focus.",
      },
    });
  });

  it.each([
    ["non-object", null],
    ["missing dimension", { ...VALID, delivery: undefined }],
    ["out of range high", { ...VALID, overall: 5 }],
    ["out of range low", { ...VALID, language_use: 0 }],
    ["non-integer", { ...VALID, delivery: 2.5 }],
    ["unbounded strengths", { ...VALID, strengths: Array.from({ length: 6 }, () => "x") }],
    ["empty improvements", { ...VALID, improvements: [] }],
    ["missing model response", { ...VALID, model_response: undefined }],
    ["empty model response", { ...VALID, model_response: "   " }],
    ["oversized model response", { ...VALID, model_response: "x".repeat(MODEL_RESPONSE_MAX_CHARS + 1) }],
  ])("rejects %s", (_label, payload) => {
    expect(validateToeflSpeakingGrade(payload)).toBeNull();
  });
});

describe("gradeToeflSpeaking", () => {
  it("SCEN-SPK-13: returns a valid rubric and rewrite", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(providerResponse(VALID));
    const result = await gradeToeflSpeaking({
      taskType: "integrated",
      prompt: "Summarize the lecture.",
      readingPassage: "A reading passage.",
      transcript: "The lecture says the reading is wrong.",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });

    expect(result).toMatchObject({
      status: "graded",
      grade: {
        rubric: { delivery: 3, language_use: 4, topic_development: 2, overall: 3 },
        feedback: { model_response: VALID.model_response },
      },
    });

    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body));
    expect(body.messages[0].content).toContain("speaking coach");
    expect(body.messages[0].content).toContain("1 to 4");
    expect(body.messages[1].content).toContain("Reading passage:");
    expect(body.messages[1].content).toContain("The lecture says the reading is wrong.");
  });

  it("SCEN-SPK-15: a missing key is grading_unavailable without a request", async () => {
    const fetchImpl = vi.fn();
    const result = await gradeToeflSpeaking({
      taskType: "independent",
      prompt: "Describe a place.",
      transcript: "I like the library.",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: { OPENAI_API_KEY: "", MINIMAX_API_KEY: "" },
    });
    expect(result).toEqual({
      status: "grading_unavailable",
      reason: "provider_not_configured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["non-JSON content", new Response(JSON.stringify({ choices: [{ message: { content: "nope" } }] }))],
    ["non-2xx response", providerResponse(VALID, 500)],
    ["malformed provider JSON", new Response("not json")],
    ["invalid rubric", providerResponse({ ...VALID, overall: 9 })],
  ])("SCEN-SPK-14: %s is grading_failed", async (_label, response) => {
    const result = await gradeToeflSpeaking({
      taskType: "independent",
      prompt: "Describe a place.",
      transcript: "I like the library.",
      fetchImpl: vi.fn().mockResolvedValue(response) as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toMatchObject({ status: "grading_failed" });
  });
});
