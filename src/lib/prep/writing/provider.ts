/**
 * Shared OpenAI-compatible chat-completion plumbing for Prep writing graders.
 *
 * The SSAT grader and the TOEFL writing grader own different system prompts and
 * validators; the request shape, provider configuration, timeout, envelope
 * extraction and transport-failure mapping live here once. `fetch` is
 * injectable so tests never open a socket and no key ever reaches a test.
 *
 * A missing key is `grading_unavailable` before any request. A failed request,
 * timeout, non-2xx response or malformed envelope is `grading_failed`. The
 * caller owns JSON parsing and validation of the model's answer.
 */

export type WritingProviderEnv = {
  MINIMAX_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_WRITING_MODEL?: string;
  OPENAI_READING_MODEL?: string;
};

export type WritingProviderFailure =
  | { status: "grading_unavailable"; reason: "provider_not_configured" }
  | {
      status: "grading_failed";
      reason: "invalid_provider_output" | "provider_error" | "provider_timeout";
    };

export type WritingProviderResult =
  | { status: "ok"; content: string }
  | WritingProviderFailure;

export type WritingProviderInput = {
  systemPrompt: string;
  userContent: string;
  fetchImpl?: typeof fetch;
  env?: WritingProviderEnv;
  timeoutMs?: number;
};

export const DEFAULT_PROVIDER_TIMEOUT_MS = 20_000;

const MAX_FEEDBACK_ITEMS = 5;
const MAX_FEEDBACK_CHARS = 400;

/** True when `value` is an integer inside the inclusive [min, max] range. */
export function isIntegerInRange(
  value: unknown,
  min: number,
  max: number
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/** 1–5 trimmed, non-empty, bounded strings, or null for any other shape. */
export function boundedStrings(value: unknown): string[] | null {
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

type ProviderConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
};

export function providerConfig(env: WritingProviderEnv): ProviderConfig {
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

/** Extracts `choices[0].message.content` as a string, or null. */
export function providerContent(payload: unknown): string | null {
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

/**
 * Sends one chat completion and returns the model's content string. Every
 * outcome is a value; this never throws for transport or envelope problems.
 */
export async function requestWritingCompletion(
  input: WritingProviderInput
): Promise<WritingProviderResult> {
  const config = providerConfig((input.env ?? process.env) as WritingProviderEnv);
  if (config.apiKey === "") {
    // No key: honest unavailable state, no request.
    return { status: "grading_unavailable", reason: "provider_not_configured" };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS
  );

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
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userContent },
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

  return { status: "ok", content };
}
