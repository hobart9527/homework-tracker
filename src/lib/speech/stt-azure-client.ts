/**
 * Azure Speech-to-Text REST client for TOEFL speaking responses.
 *
 * Thin wrapper over the Azure short-audio recognition endpoint. No SDK
 * dependency: the caller supplies the recorded bytes and their upload MIME
 * type, and the request goes through an injectable `fetch` so tests never open
 * a socket.
 *
 * Honest failure mapping (design.md, "Shared provider and STT clients"):
 *   - missing `AZURE_SPEECH_KEY` -> `transcription_unavailable` before any
 *     request;
 *   - non-2xx, malformed JSON, an empty transcript or a timeout ->
 *     `transcription_failed`.
 *
 * Audio is transient: this module only returns text and never persists bytes.
 */

export type SttEnv = {
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
};

export type SttFailureReason =
  | "stt_not_configured"
  | "invalid_stt_output"
  | "stt_error"
  | "stt_timeout";

export type SttResult =
  | { status: "ok"; transcript: string }
  | { status: "transcription_unavailable"; reason: "stt_not_configured" }
  | { status: "transcription_failed"; reason: Exclude<SttFailureReason, "stt_not_configured"> };

export type TranscribeAudioInput = {
  audioBytes: Uint8Array;
  /** The upload's MIME type, forwarded unchanged to Azure. */
  contentType: string;
  fetchImpl?: typeof fetch;
  env?: SttEnv;
  timeoutMs?: number;
};

export const DEFAULT_STT_TIMEOUT_MS = 30_000;
export const DEFAULT_AZURE_SPEECH_REGION = "eastus";
export const STT_LANGUAGE = "en-US";

/** True when `AZURE_SPEECH_KEY` is present and non-empty after trimming. */
export function isSttConfigured(env: SttEnv = process.env as SttEnv): boolean {
  return (env.AZURE_SPEECH_KEY?.trim() ?? "").length > 0;
}

export function sttRegion(env: SttEnv = process.env as SttEnv): string {
  const region = env.AZURE_SPEECH_REGION?.trim();
  return region && region.length > 0 ? region : DEFAULT_AZURE_SPEECH_REGION;
}

export function sttEndpoint(region: string): string {
  return `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${STT_LANGUAGE}&format=detailed`;
}

/**
 * Azure returns `DisplayText` at the top level, or the same text inside
 * `NBest[0].Display`. Anything else, including an empty string, is rejected.
 */
function transcriptFrom(payload: unknown): string | null {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const raw = payload as Record<string, unknown>;

  const displayText = raw.DisplayText;
  if (typeof displayText === "string" && displayText.trim() !== "") {
    return displayText.trim();
  }

  const nbest = raw.NBest;
  if (Array.isArray(nbest) && nbest.length > 0) {
    const first = nbest[0];
    if (first != null && typeof first === "object" && !Array.isArray(first)) {
      const display = (first as Record<string, unknown>).Display;
      if (typeof display === "string" && display.trim() !== "") {
        return display.trim();
      }
    }
  }

  return null;
}

/**
 * Sends one short recording to Azure and returns a transcript or an explicit
 * failure. Every outcome is a value; transport and envelope problems never
 * throw.
 */
export async function transcribeAudio(
  input: TranscribeAudioInput
): Promise<SttResult> {
  const env = input.env ?? (process.env as SttEnv);
  const key = env.AZURE_SPEECH_KEY?.trim() ?? "";
  if (key === "") {
    return { status: "transcription_unavailable", reason: "stt_not_configured" };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_STT_TIMEOUT_MS
  );

  // The abort timer must cover the response body as well as the headers: a
  // provider that sends headers and then stalls must still become
  // `transcription_failed`/`stt_timeout` instead of hanging the request.
  try {
    const response = await fetchImpl(sttEndpoint(sttRegion(env)), {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": key,
        "content-type": input.contentType,
        accept: "application/json",
      },
      body: input.audioBytes as unknown as BodyInit,
      signal: controller.signal,
    });

    if (!response.ok) {
      return { status: "transcription_failed", reason: "stt_error" };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      return {
        status: "transcription_failed",
        reason: aborted ? "stt_timeout" : "invalid_stt_output",
      };
    }

    const transcript = transcriptFrom(payload);
    if (transcript === null) {
      return { status: "transcription_failed", reason: "invalid_stt_output" };
    }

    return { status: "ok", transcript };
  } catch (error) {
    const aborted =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return {
      status: "transcription_failed",
      reason: aborted ? "stt_timeout" : "stt_error",
    };
  } finally {
    clearTimeout(timeout);
  }
}
