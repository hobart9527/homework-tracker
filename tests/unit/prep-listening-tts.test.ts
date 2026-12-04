/**
 * English listening synthesis and audio upload (SCEN-LIST-04).
 *
 * Azure is never called: global `fetch` and the Supabase storage boundary are
 * faked. The contract under test is the request shape (SSML language, voice,
 * format, timeout), the shared error handling, and the storage path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MissingTtsKeyError,
  synthesizeChinese,
  synthesizeEnglish,
} from "@/lib/reading/tts-azure-client";
import { uploadListeningAudio } from "@/lib/reading/audio-uploader";

type FetchCall = [url: string, init: RequestInit];

function okResponse(bytes = new Uint8Array([1, 2, 3])) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => "",
  };
}

function stubFetch(response: unknown = okResponse()) {
  const mock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", mock);
  return mock;
}

beforeEach(() => {
  vi.stubEnv("AZURE_SPEECH_KEY", "test-key");
  vi.stubEnv("AZURE_SPEECH_REGION", "eastus");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("SCEN-LIST-04: English synthesis uses the existing TTS owner", () => {
  it("requests en-US SSML with the Jenny voice, neutral prosody and mp3 output", async () => {
    const fetchMock = stubFetch();

    const result = await synthesizeEnglish({ text: "Good morning, everyone." });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as FetchCall;
    expect(url).toBe(
      "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1"
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Ocp-Apim-Subscription-Key": "test-key",
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "homework-tracker-tts/1.0",
    });
    expect(init.body).toContain('xml:lang="en-US"');
    expect(init.body).toContain('<voice name="en-US-JennyNeural">');
    expect(init.body).toContain('<prosody rate="+0%" pitch="+0%">');
    expect(init.body).toContain("Good morning, everyone.");
    // The shared timeout signal is attached.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(result).toMatchObject({ voice: "en-US-JennyNeural", mimeType: "audio/mpeg" });
    expect(result.audioBytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("honours a custom voice and clamps the prosody rate", async () => {
    const fetchMock = stubFetch();
    await synthesizeEnglish({
      text: "One more lecture.",
      voice: "en-US-GuyNeural",
      speakingRatePercent: 99,
      pitchPercent: -8,
    });
    const [, init] = fetchMock.mock.calls[0] as FetchCall;
    expect(init.body).toContain('<voice name="en-US-GuyNeural">');
    expect(init.body).toContain('<prosody rate="+50%" pitch="-8%">');
  });

  it("estimates a 60-second lecture in a plausible range", async () => {
    stubFetch();
    const text = Array.from({ length: 150 }, (_, index) => `word${index}`).join(" ");
    const result = await synthesizeEnglish({ text });
    // 150 words at ≈150 wpm → 60 seconds.
    expect(result.durationSecondsEstimate).toBe(60);
  });

  it("raises MissingTtsKeyError without calling Azure when the key is absent", async () => {
    vi.stubEnv("AZURE_SPEECH_KEY", "");
    const fetchMock = stubFetch();
    await expect(synthesizeEnglish({ text: "hello" })).rejects.toBeInstanceOf(
      MissingTtsKeyError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shares the HTTP error path with Chinese synthesis", async () => {
    stubFetch({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      text: async () => "rate limited",
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await expect(synthesizeEnglish({ text: "hello" })).rejects.toThrow(
      "Azure TTS failed: 429 Too Many Requests — rate limited"
    );
  });

  it("keeps Chinese synthesis on its original SSML language and default voice", async () => {
    const fetchMock = stubFetch();
    await synthesizeChinese({ text: "你好" });
    const [, init] = fetchMock.mock.calls[0] as FetchCall;
    expect(init.body).toContain('xml:lang="zh-CN"');
    expect(init.body).toContain('<voice name="zh-CN-XiaoxiaoNeural">');
    expect(init.body).toContain('<prosody rate="-15%" pitch="+0%">');
  });
});

describe("uploadListeningAudio", () => {
  function makeStorage(options: { uploadError?: { message: string } | null; publicUrl?: string | null } = {}) {
    const upload = vi.fn().mockResolvedValue({ error: options.uploadError ?? null });
    const getPublicUrl = vi.fn(() => ({
      data: {
        publicUrl:
          options.publicUrl === undefined
            ? "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3"
            : options.publicUrl,
      },
    }));
    const from = vi.fn(() => ({ upload, getPublicUrl }));
    return { client: { storage: { from } } as never, from, upload, getPublicUrl };
  }

  it("uploads the lecture mp3 to reading-audios at audio/listening/<id>.mp3", async () => {
    const storage = makeStorage();
    const result = await uploadListeningAudio(storage.client, {
      lectureId: "lecture-1",
      audioBytes: new Uint8Array([1, 2]),
      voice: "en-US-JennyNeural",
      durationSecondsEstimate: 90,
    });

    expect(storage.from).toHaveBeenCalledWith("reading-audios");
    expect(storage.upload).toHaveBeenCalledWith(
      "audio/listening/lecture-1.mp3",
      new Uint8Array([1, 2]),
      { contentType: "audio/mpeg", upsert: true }
    );
    expect(storage.getPublicUrl).toHaveBeenCalledWith(
      "audio/listening/lecture-1.mp3"
    );
    expect(result).toEqual({
      publicUrl: "https://cdn.example/reading-audios/audio/listening/lecture-1.mp3",
      storagePath: "audio/listening/lecture-1.mp3",
      voice: "en-US-JennyNeural",
      durationSecondsEstimate: 90,
    });
  });

  it("throws when the upload fails or the public URL is missing", async () => {
    const failed = makeStorage({ uploadError: { message: "bucket denied" } });
    await expect(
      uploadListeningAudio(failed.client, {
        lectureId: "lecture-1",
        audioBytes: new Uint8Array([1]),
        voice: "en-US-JennyNeural",
        durationSecondsEstimate: 90,
      })
    ).rejects.toThrow("Audio upload failed: bucket denied");

    const missingUrl = makeStorage({ publicUrl: null });
    await expect(
      uploadListeningAudio(missingUrl.client, {
        lectureId: "lecture-1",
        audioBytes: new Uint8Array([1]),
        voice: "en-US-JennyNeural",
        durationSecondsEstimate: 90,
      })
    ).rejects.toThrow("public URL missing");
  });
});
