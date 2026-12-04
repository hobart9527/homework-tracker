/**
 * Azure STT client (SCEN-SPK-10, 11, 12).
 *
 * `fetch` is injected; no test opens a socket. The contract under test: the
 * endpoint/headers, both transcript shapes, the missing-key state, and every
 * transport/envelope failure mapping.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STT_TIMEOUT_MS,
  isSttConfigured,
  sttEndpoint,
  transcribeAudio,
  type SttEnv,
} from "@/lib/speech/stt-azure-client";

const AUDIO = new Uint8Array([1, 2, 3, 4]);
const ENV: SttEnv = { AZURE_SPEECH_KEY: "speech-key", AZURE_SPEECH_REGION: "westus" };

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("STT configuration", () => {
  it("requires a non-empty key and defaults the region to eastus", () => {
    expect(isSttConfigured({})).toBe(false);
    expect(isSttConfigured({ AZURE_SPEECH_KEY: "   " })).toBe(false);
    expect(isSttConfigured({ AZURE_SPEECH_KEY: "key" })).toBe(true);
    expect(sttEndpoint("eastus")).toContain("eastus.stt.speech.microsoft.com");
  });
});

describe("transcribeAudio", () => {
  it("SCEN-SPK-11: a missing key is transcription_unavailable before any request", async () => {
    const fetchImpl = vi.fn();
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/webm",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: {},
    });
    expect(result).toEqual({
      status: "transcription_unavailable",
      reason: "stt_not_configured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts the bytes, key and upload content type to the regional endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ DisplayText: "Hello world." }));
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/ogg",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });

    expect(result).toEqual({ status: "ok", transcript: "Hello world." });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://westus.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed"
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Ocp-Apim-Subscription-Key": "speech-key",
      "content-type": "audio/ogg",
    });
    expect(init.body).toBe(AUDIO);
  });

  it("SCEN-SPK-10: reads NBest[0].Display when DisplayText is absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ RecognitionStatus: "Success", NBest: [{ Display: "  Second shape.  " }] })
    );
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/wav",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "ok", transcript: "Second shape." });
  });

  it.each([
    ["non-2xx", () => Promise.resolve(jsonResponse({}, 500))],
    ["malformed JSON", () => Promise.resolve(new Response("not json", { status: 200 }))],
    ["missing transcript", () => Promise.resolve(jsonResponse({ RecognitionStatus: "Success" }))],
    ["empty transcript", () => Promise.resolve(jsonResponse({ DisplayText: "   " }))],
    ["non-string display", () => Promise.resolve(jsonResponse({ DisplayText: 7 }))],
  ])("SCEN-SPK-12: %s maps to transcription_failed", async (_label, response) => {
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/webm",
      fetchImpl: vi.fn(response) as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toMatchObject({ status: "transcription_failed" });
  });

  it("SCEN-SPK-12: a transport failure maps to transcription_failed", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("network down"));
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/webm",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
    });
    expect(result).toEqual({ status: "transcription_failed", reason: "stt_error" });
  });

  it("SCEN-SPK-12: a timeout aborts the request and maps to transcription_failed", async () => {
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/webm",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
      timeoutMs: 5,
    });
    expect(result).toEqual({ status: "transcription_failed", reason: "stt_timeout" });
  });

  it("SCEN-SPK-12: a timeout also covers a stalled response body", async () => {
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise<unknown>((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              });
            }),
        } as unknown as Response)
    );
    const result = await transcribeAudio({
      audioBytes: AUDIO,
      contentType: "audio/webm",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: ENV,
      timeoutMs: 5,
    });
    expect(result).toEqual({ status: "transcription_failed", reason: "stt_timeout" });
  });

  it("uses a 30 second default timeout", () => {
    expect(DEFAULT_STT_TIMEOUT_MS).toBe(30_000);
  });
});
