/**
 * /prep/toefl-speaking child drill and entry (SCEN-SPK-20, 21, 22, 23).
 *
 * The API is faked at fetch, the Supabase client at its session boundary and
 * MediaRecorder/getUserMedia at the browser boundary. The behavior under test:
 * prompt-derived preparation and response countdowns, the two-play lecture cap
 * with no transcript, multipart submission, honest failure states, and no
 * predicted TOEFL score.
 */
import { createElement } from "react";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useTranslation", () => {
  const translate = (key: string, vars?: Record<string, unknown>) => {
    const dict: Record<string, string> = {
      "common.loading": "加载中",
      "prep.toeflSpeaking.title": "TOEFL 口语",
      "prep.toeflSpeaking.subtitle": "独立与综合口语练习。",
      "prep.toeflSpeaking.start": "开始 TOEFL 口语练习",
      "prep.toeflSpeaking.independentTitle": "独立口语",
      "prep.toeflSpeaking.integratedTitle": "综合口语",
      "prep.toeflSpeaking.choosePrompt": "选择题目",
      "prep.toeflSpeaking.readingLabel": "阅读材料",
      "prep.toeflSpeaking.lectureLabel": "讲座",
      "prep.toeflSpeaking.audioInstruction": "最多播放两次，不提供原文。",
      "prep.toeflSpeaking.play": "播放录音（剩余 {left} 次）",
      "prep.toeflSpeaking.playLimit": "播放次数已用完",
      "prep.toeflSpeaking.playsLeft": "剩余播放次数：{count}",
      "prep.toeflSpeaking.audioUnavailable": "音频暂时不可用。",
      "prep.toeflSpeaking.retryAudio": "重新准备音频",
      "prep.toeflSpeaking.preparing": "音频正在准备中。",
      "prep.toeflSpeaking.responseBudget": "作答时间：{seconds} 秒",
      "prep.toeflSpeaking.startTask": "开始任务",
      "prep.toeflSpeaking.prepTimer": "准备时间：{time}",
      "prep.toeflSpeaking.prepDone": "准备时间结束",
      "prep.toeflSpeaking.responseTimer": "录音中：{time}",
      "prep.toeflSpeaking.record": "开始录音",
      "prep.toeflSpeaking.rerecord": "重新录音",
      "prep.toeflSpeaking.stop": "停止录音",
      "prep.toeflSpeaking.recorded": "录音已就绪。",
      "prep.toeflSpeaking.recordError": "无法开始录音。",
      "prep.toeflSpeaking.permissionDenied": "麦克风权限被拒绝。",
      "prep.toeflSpeaking.unsupported": "当前浏览器无法录音。",
      "prep.toeflSpeaking.submit": "提交录音",
      "prep.toeflSpeaking.submitting": "转录并评分中…",
      "prep.toeflSpeaking.loadError": "加载失败。",
      "prep.toeflSpeaking.submitError": "提交失败。",
      "prep.toeflSpeaking.empty": "暂时没有题目。",
      "prep.toeflSpeaking.transcriptLabel": "你的转录文本",
      "prep.toeflSpeaking.rubric": "评分反馈",
      "prep.toeflSpeaking.rubricSubtitle": "这是练习反馈，不是 TOEFL 考试分数。",
      "prep.toeflSpeaking.dimension.delivery": "表达",
      "prep.toeflSpeaking.dimension.language_use": "语言运用",
      "prep.toeflSpeaking.dimension.topic_development": "话题展开",
      "prep.toeflSpeaking.dimension.overall": "总体",
      "prep.toeflSpeaking.nextSteps": "下一步改进",
      "prep.toeflSpeaking.strengths": "优点",
      "prep.toeflSpeaking.improvements": "改进建议",
      "prep.toeflSpeaking.modelResponse": "参考回答",
      "prep.toeflSpeaking.transcriptionUnavailable": "语音识别暂时不可用。",
      "prep.toeflSpeaking.transcriptionFailed": "录音未能转录。",
      "prep.toeflSpeaking.gradingUnavailable": "评分服务暂时不可用。",
      "prep.toeflSpeaking.gradingFailed": "评分没有成功完成。",
      "prep.toeflSpeaking.retry": "重新录音",
      "prep.toeflSpeaking.newResponse": "再练一题",
      "prep.toeflSpeaking.backHome": "返回",
      "prep.home.title": "备考练习",
      "prep.home.subtitle": "Adaptive Daily Mix",
      "prep.home.dailyMix": "每日混练",
      "prep.home.sectionBlock": "周末专项",
      "prep.home.budget": "时间预算：{minutes} 分钟",
      "prep.home.itemsInMix": "共 {count} 项",
      "prep.home.empty": "今天没有待练习的内容。",
      "prep.home.loadError": "练习内容加载失败。",
      "prep.home.start": "开始练习",
      "prep.home.weekendStart": "开始周末专项",
      "prep.home.weekendUnavailable": "未设置周末专项。",
      "prep.home.backHome": "返回",
      "prep.home.kindLabel.listening": "听力练习",
    };
    let text = dict[key] ?? key;
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.replaceAll(`{${name}}`, String(value));
      }
    }
    return text;
  };
  return { useTranslation: () => ({ t: translate }) };
});

vi.mock("next-intl", async () => ({
  useLocale: () => "zh",
}));

vi.mock("next/navigation", () => {
  const stableRouter = {
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  };
  return { useRouter: () => stableRouter };
});

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/client", () => ({
  createClient: createClientMock,
}));

import PrepToeflSpeakingDrill from "@/components/prep/PrepToeflSpeakingDrill";
import PrepHomeClient from "@/components/prep/PrepHomeClient";

const INDEPENDENT = {
  id: "0c000000-0000-4000-8000-000000000001",
  slug: "independent-study-place",
  task_type: "independent",
  title: "A Place to Study",
  prompt: "Describe a place where you concentrate best.",
  reading_passage: null,
  preparation_seconds: 1,
  response_seconds: 45,
  audio_status: "not_required",
  audio_url: null,
  created_at: "2026-12-01T00:00:00.000Z",
};

const INTEGRATED = {
  id: "0c000000-0000-4000-8000-000000000003",
  slug: "integrated-campus-gardens",
  task_type: "integrated",
  title: "Campus Gardens",
  prompt: "Summarize the lecture and explain how it responds to the reading.",
  reading_passage: "The newspaper wants a parking garage.",
  preparation_seconds: 1,
  response_seconds: 60,
  audio_status: "draft",
  audio_url: null,
  created_at: "2026-12-01T00:00:00.000Z",
};

const READY_AUDIO = {
  ...INTEGRATED,
  audio_status: "ready",
  audio_url: "https://cdn.test/audio/toefl-speaking/gardens.mp3",
};

const GRADED = {
  submission: {
    id: "33333333-3333-4333-8333-333333333333",
    prompt_id: INDEPENDENT.id,
    task_type: "independent",
    transcript: "I concentrate best in the quiet library.",
    duration_seconds: 30,
    status: "graded",
    rubric: {
      delivery: 3,
      language_use: 4,
      topic_development: 2,
      overall: 3,
    },
    feedback: {
      strengths: ["Clear opinion"],
      improvements: ["Add a specific detail", "Vary sentence length"],
      model_response: "I focus best in the library because it is quiet.",
    },
    graded_at: "2026-12-05T10:00:00.000Z",
    created_at: "2026-12-05T09:00:00.000Z",
  },
};

function failure(status: string) {
  return {
    submission: {
      ...GRADED.submission,
      status,
      transcript: status.startsWith("transcription") ? null : GRADED.submission.transcript,
      rubric: null,
      feedback: null,
      graded_at: null,
    },
  };
}

function makeSupabaseClient(child: Record<string, unknown> | null) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { user: { id: "child-1" } } },
      }),
    },
    from: vi.fn((table: string) => {
      if (table !== "children") throw new Error(`unexpected table ${table}`);
      const builder = {
        select: () => builder,
        eq: () => builder,
        single: vi.fn().mockResolvedValue({ data: child, error: null }),
      };
      return builder;
    }),
  };
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function stubFetch(options: {
  prompts?: unknown[];
  submission?: unknown;
  audioStatus?: "ready" | "audio_unavailable";
} = {}) {
  const prompts = options.prompts ?? [INDEPENDENT, INTEGRATED];
  const submitQueue = [options.submission ?? GRADED];
  const mock = vi.fn((url: string) => {
    if (url.includes("/api/prep/toefl-speaking/prepare")) {
      if (options.audioStatus === "audio_unavailable") {
        return Promise.resolve(
          jsonResponse({
            status: "audio_unavailable",
            prompt: { ...INTEGRATED, audio_status: "audio_unavailable" },
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ready", prompt: READY_AUDIO }));
    }
    if (url.includes("/api/prep/toefl-speaking?")) {
      return Promise.resolve(jsonResponse({ prompts, submissions: [] }));
    }
    if (url.includes("/api/prep/toefl-speaking/submit")) {
      return Promise.resolve(jsonResponse(submitQueue.shift() ?? GRADED));
    }
    if (url.includes("/api/prep/daily-mix")) {
      return Promise.resolve(
        jsonResponse({ mode: "daily_mix", budgetMinutes: 30, totalMinutes: 0, items: [] })
      );
    }
    return Promise.resolve(jsonResponse({}, 404));
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function renderWithRouter(component: typeof PrepToeflSpeakingDrill | typeof PrepHomeClient) {
  const router = {
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
  };
  const view = render(
    createElement(
      AppRouterContext.Provider,
      { value: router as unknown as AppRouterInstance },
      createElement(component)
    )
  );
  return { router, ...view };
}

async function waitForDrill() {
  await waitFor(() =>
    expect(screen.getByTestId("toefl-speaking-prompt")).toBeInTheDocument()
  );
}

async function advance(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function recordResponse() {
  fireEvent.click(screen.getByTestId("toefl-speaking-start"));
  await waitFor(() =>
    expect(screen.getByTestId("toefl-speaking-prep-timer")).toBeInTheDocument()
  );
  await advance(1200);
  await waitFor(() =>
    expect(screen.getByTestId("toefl-speaking-record")).not.toBeDisabled()
  );
  fireEvent.click(screen.getByTestId("toefl-speaking-record"));
  await waitFor(() =>
    expect(screen.getByTestId("toefl-speaking-stop")).toBeInTheDocument()
  );
  fireEvent.click(screen.getByTestId("toefl-speaking-stop"));
  await waitFor(() =>
    expect(screen.getByTestId("toefl-speaking-recorded")).toBeInTheDocument()
  );
}

class MockMediaRecorder {
  static isTypeSupported = vi.fn(
    (mimeType: string) => mimeType === "audio/webm;codecs=opus"
  );
  state = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(_stream: unknown, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType ?? "";
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob(["voice"], { type: "audio/webm" }),
    });
    this.onstop?.();
  }
}

function installMediaRecorder() {
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    writable: true,
    value: MockMediaRecorder,
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
      }),
    },
  });
}

beforeAll(() => {
  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
});

beforeEach(() => {
  createClientMock.mockReset();
  createClientMock.mockImplementation(() =>
    makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["toefl"] })
  );
  installMediaRecorder();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SCEN-SPK-20: task flow, preparation and recording", () => {
  it("starts the prep countdown at the prompt value, caps recording, and submits multipart", async () => {
    const fetchMock = stubFetch();
    renderWithRouter(PrepToeflSpeakingDrill);
    await waitForDrill();

    expect(screen.queryByTestId("toefl-speaking-prep-timer")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("toefl-speaking-start"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-prep-timer").textContent).toContain("00:01")
    );

    const record = screen.getByTestId("toefl-speaking-record") as HTMLButtonElement;
    expect(record).toBeDisabled();

    await advance(1200);
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-record")).not.toBeDisabled()
    );

    fireEvent.click(screen.getByTestId("toefl-speaking-record"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-response-timer")).toBeInTheDocument()
    );
    expect(screen.getByTestId("toefl-speaking-response-timer").textContent).toContain(
      "00:45"
    );

    // No auto-submit before the child asks for it.
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/submit"))
    ).toBe(false);

    fireEvent.click(screen.getByTestId("toefl-speaking-stop"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-recorded")).toBeInTheDocument()
    );

    fireEvent.click(screen.getByTestId("toefl-speaking-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-rubric")).toBeInTheDocument()
    );

    const submitCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/toefl-speaking/submit")
    );
    const body = (submitCall![1] as RequestInit).body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get("childId")).toBe("child-1");
    expect(body.get("promptId")).toBe(INDEPENDENT.id);
    expect(Number(body.get("durationSeconds"))).toBeGreaterThanOrEqual(0);
    expect(Number(body.get("durationSeconds"))).toBeLessThanOrEqual(45);
    expect(body.get("audio")).toBeTruthy();
  });

  it("shows an honest unsupported state when MediaRecorder is absent", async () => {
    stubFetch();
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    renderWithRouter(PrepToeflSpeakingDrill);
    await waitForDrill();
    fireEvent.click(screen.getByTestId("toefl-speaking-start"));
    await advance(1200);
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-record")).not.toBeDisabled()
    );
    fireEvent.click(screen.getByTestId("toefl-speaking-record"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-unsupported")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("toefl-speaking-stop")).not.toBeInTheDocument();
  });
});

describe("SCEN-SPK-21: integrated audio is limited and transcript-free", () => {
  it("caps playback at two and never renders a lecture transcript", async () => {
    stubFetch({ prompts: [INTEGRATED, INDEPENDENT] });
    const { container } = renderWithRouter(PrepToeflSpeakingDrill);
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-play")).toBeInTheDocument()
    );

    const play = screen.getByTestId("toefl-speaking-play") as HTMLButtonElement;
    expect(play.textContent).toContain("剩余 2 次");
    fireEvent.click(play);
    expect(play.textContent).toContain("剩余 1 次");
    fireEvent.click(play);
    expect(play).toBeDisabled();
    expect(play.textContent).toContain("播放次数已用完");
    expect(screen.queryByTestId("toefl-speaking-transcript")).not.toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("SECRET");
  });

  it("shows an explicit unavailable state when preparation fails", async () => {
    stubFetch({ prompts: [INTEGRATED], audioStatus: "audio_unavailable" });
    renderWithRouter(PrepToeflSpeakingDrill);
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-audio-unavailable")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("toefl-speaking-audio")).not.toBeInTheDocument();
    expect(screen.getByTestId("toefl-speaking-audio-retry")).toBeInTheDocument();
  });
});

describe("SCEN-SPK-22: rubric, transcript and rewrite are shown after grading", () => {
  it("renders the transcript, four dimensions and model response without a predicted score", async () => {
    stubFetch({ prompts: [INDEPENDENT] });
    const { container } = renderWithRouter(PrepToeflSpeakingDrill);
    await waitForDrill();
    await recordResponse();
    fireEvent.click(screen.getByTestId("toefl-speaking-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-rubric")).toBeInTheDocument()
    );
    expect(screen.getByTestId("toefl-speaking-transcript").textContent).toContain(
      "quiet library"
    );
    for (const [dimension, score] of [
      ["delivery", "3"],
      ["language_use", "4"],
      ["topic_development", "2"],
      ["overall", "3"],
    ] as const) {
      expect(
        screen.getByTestId(`toefl-speaking-dimension-${dimension}`).textContent
      ).toContain(score);
    }
    expect(screen.getByTestId("toefl-speaking-improvements").textContent).toContain(
      "Add a specific detail"
    );
    expect(screen.getByTestId("toefl-speaking-model-response").textContent).toContain(
      "I focus best in the library"
    );

    const text = container.textContent ?? "";
    expect(text).not.toMatch(/predicted|scaled|percentile|projected/i);
  });
});

describe("SCEN-SPK-23: failure states are shown honestly", () => {
  it.each([
    ["transcription_unavailable", "toefl-speaking-transcription-unavailable"],
    ["transcription_failed", "toefl-speaking-transcription-failed"],
    ["grading_unavailable", "toefl-speaking-grading-unavailable"],
    ["grading_failed", "toefl-speaking-grading-failed"],
  ])("%s renders its explicit state with no fabricated feedback", async (status, testId) => {
    stubFetch({ prompts: [INDEPENDENT], submission: failure(status) });
    renderWithRouter(PrepToeflSpeakingDrill);
    await waitForDrill();
    await recordResponse();
    fireEvent.click(screen.getByTestId("toefl-speaking-submit"));

    await waitFor(() => expect(screen.getByTestId(testId)).toBeInTheDocument());
    expect(screen.queryByTestId("toefl-speaking-rubric")).not.toBeInTheDocument();
    expect(screen.queryByTestId("toefl-speaking-transcript")).not.toBeInTheDocument();
    expect(screen.queryByTestId("toefl-speaking-model-response")).not.toBeInTheDocument();
    expect(screen.getByTestId("toefl-speaking-retry")).toBeInTheDocument();
  });
});

describe("SCEN-SPK-20: TOEFL children get an entry from /prep", () => {
  it("links to /prep/toefl-speaking for a TOEFL child", async () => {
    stubFetch();
    renderWithRouter(PrepHomeClient);
    await waitFor(() =>
      expect(screen.getByTestId("toefl-speaking-launch")).toBeInTheDocument()
    );
    expect(screen.getByTestId("toefl-speaking-launch").getAttribute("href")).toBe(
      "/prep/toefl-speaking"
    );
  });

  it("hides the entry when the toefl track is absent", async () => {
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] })
    );
    stubFetch();
    renderWithRouter(PrepHomeClient);
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());
    expect(screen.queryByTestId("toefl-speaking-launch")).not.toBeInTheDocument();
  });
});
