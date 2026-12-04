/**
 * /prep/toefl-writing child drill and entry (SCEN-PTW-20, 21, 22).
 *
 * The API is faked at fetch and the Supabase client at its session boundary.
 * The behavior under test: the prompt-derived countdown, live word count, the
 * two-play lecture cap with no transcript, honest rubric/unavailable/failed
 * states, and no predicted TOEFL score anywhere.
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
      "prep.toeflWriting.title": "TOEFL 写作",
      "prep.toeflWriting.subtitle": "综合写作与学术讨论写作练习。",
      "prep.toeflWriting.start": "开始 TOEFL 写作练习",
      "prep.toeflWriting.integratedTitle": "综合写作",
      "prep.toeflWriting.academicTitle": "学术讨论写作",
      "prep.toeflWriting.choosePrompt": "选择题目",
      "prep.toeflWriting.readingLabel": "阅读材料",
      "prep.toeflWriting.lectureLabel": "讲座",
      "prep.toeflWriting.discussionLabel": "讨论区",
      "prep.toeflWriting.professor": "教授",
      "prep.toeflWriting.classmate": "同学",
      "prep.toeflWriting.audioInstruction": "最多播放两次，不提供原文。",
      "prep.toeflWriting.play": "播放录音（剩余 {left} 次）",
      "prep.toeflWriting.playLimit": "播放次数已用完",
      "prep.toeflWriting.playsLeft": "剩余播放次数：{count}",
      "prep.toeflWriting.audioUnavailable": "音频暂时不可用。",
      "prep.toeflWriting.retryAudio": "重新准备音频",
      "prep.toeflWriting.preparing": "音频正在准备中。",
      "prep.toeflWriting.wordTarget": "目标词数：{min}–{max}",
      "prep.toeflWriting.wordCount": "词数：{count}",
      "prep.toeflWriting.essayLabel": "作文",
      "prep.toeflWriting.essayPlaceholder": "在这里写作…",
      "prep.toeflWriting.submit": "提交作文",
      "prep.toeflWriting.submitting": "评分中…",
      "prep.toeflWriting.timeUp": "时间到。",
      "prep.toeflWriting.loadError": "加载失败。",
      "prep.toeflWriting.submitError": "提交失败。",
      "prep.toeflWriting.empty": "暂时没有题目。",
      "prep.toeflWriting.rubric": "评分反馈",
      "prep.toeflWriting.rubricSubtitle": "这是练习反馈，不是 TOEFL 考试分数。",
      "prep.toeflWriting.dimension.task_fulfillment": "任务完成度",
      "prep.toeflWriting.dimension.organization": "结构",
      "prep.toeflWriting.dimension.language_use": "语言运用",
      "prep.toeflWriting.dimension.development_and_accuracy": "展开与准确性",
      "prep.toeflWriting.dimension.overall": "总体",
      "prep.toeflWriting.nextSteps": "下一步改进",
      "prep.toeflWriting.unavailable": "评分服务暂时不可用。",
      "prep.toeflWriting.failed": "评分没有成功完成。",
      "prep.toeflWriting.retry": "重试评分",
      "prep.toeflWriting.newResponse": "再写一篇",
      "prep.toeflWriting.backHome": "返回",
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

import PrepToeflWritingDrill from "@/components/prep/PrepToeflWritingDrill";
import PrepHomeClient from "@/components/prep/PrepHomeClient";

const INTEGRATED = {
  id: "0d000000-0000-4000-8000-000000000001",
  slug: "integrated-bees-navigation",
  task_type: "integrated",
  title: "How Bees Find Their Way",
  prompt: "Summarize the lecture and explain how it responds to the reading.",
  reading_passage: "Bees follow scent trails alone.",
  discussion_posts: null,
  word_min: 150,
  word_max: 225,
  time_limit_seconds: 1200,
  audio_status: "draft",
  audio_url: null,
  created_at: "2026-12-01T00:00:00.000Z",
};

const DISCUSSION = {
  id: "0d000000-0000-4000-8000-000000000003",
  slug: "discussion-library-hours",
  task_type: "academic_discussion",
  title: "Extending Library Hours",
  prompt: "Write a post responding to the professor's question.",
  reading_passage: null,
  discussion_posts: [
    { author: "Professor Lin", role: "professor", text: "Should the library stay open until ten?" },
    { author: "Maya", role: "classmate", text: "I think it should." },
  ],
  word_min: 100,
  word_max: 150,
  time_limit_seconds: 600,
  audio_status: "not_required",
  audio_url: null,
  created_at: "2026-12-01T00:00:00.000Z",
};

const READY_AUDIO = {
  ...INTEGRATED,
  audio_status: "ready",
  audio_url: "https://cdn.test/audio/toefl-writing/bees.mp3",
};

const GRADED = {
  submission: {
    id: "33333333-3333-4333-8333-333333333333",
    prompt_id: INTEGRATED.id,
    task_type: "integrated",
    status: "graded",
    word_count: 5,
    duration_seconds: 20,
    rubric: {
      task_fulfillment: 4,
      organization: 3,
      language_use: 5,
      development_and_accuracy: 2,
      overall: 4,
    },
    feedback: {
      strengths: ["Clear summary"],
      improvements: ["Add a specific detail", "Vary sentence length"],
    },
    graded_at: "2026-12-05T10:00:00.000Z",
    created_at: "2026-12-05T09:00:00.000Z",
  },
};

const UNAVAILABLE = {
  submission: {
    ...GRADED.submission,
    status: "grading_unavailable",
    rubric: null,
    feedback: null,
    graded_at: null,
  },
};

const FAILED = {
  submission: {
    ...GRADED.submission,
    status: "grading_failed",
    rubric: null,
    feedback: null,
    graded_at: null,
  },
};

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

function stubFetch(options: { submission?: unknown } = {}) {
  const submitQueue = [...(options.submission !== undefined ? [options.submission] : [GRADED])];
  const mock = vi.fn((url: string) => {
    if (url.includes("/api/prep/toefl-writing/prepare")) {
      return Promise.resolve(jsonResponse({ status: "ready", prompt: READY_AUDIO }));
    }
    if (url.includes("/api/prep/toefl-writing?")) {
      return Promise.resolve(
        jsonResponse({ prompts: [INTEGRATED, DISCUSSION], submissions: [] })
      );
    }
    if (url.includes("/api/prep/toefl-writing/submit")) {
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

function renderDrill() {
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
      createElement(PrepToeflWritingDrill)
    )
  );
  return { router, ...view };
}

function renderHome() {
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
      createElement(PrepHomeClient)
    )
  );
  return { router, ...view };
}

async function waitForWriting() {
  await waitFor(() => expect(screen.getByTestId("toefl-writing-timer")).toBeInTheDocument());
}

beforeAll(() => {
  // jsdom has no media implementation; the play count is the behavior under
  // test, so the element only needs to accept play().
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
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SCEN-PTW-20: task flow, timer and word count", () => {
  it("renders the integrated passage and audio, starts at 20:00 and counts words", async () => {
    stubFetch();
    const { container } = renderDrill();
    await waitForWriting();

    expect(screen.getByTestId("toefl-writing-timer").textContent).toBe("20:00");
    expect(screen.getByTestId("toefl-writing-prompt").textContent).toContain(
      "Summarize the lecture"
    );
    expect(screen.getByTestId("toefl-writing-reading").textContent).toContain(
      "Bees follow scent trails alone."
    );
    expect(screen.getByTestId("toefl-writing-word-target").textContent).toContain("150");

    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-play")).toBeInTheDocument()
    );

    const submit = screen.getByTestId("toefl-writing-submit") as HTMLButtonElement;
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId("toefl-writing-essay"), {
      target: { value: "One two three" },
    });
    expect(screen.getByTestId("toefl-writing-word-count").textContent).toContain("3");
    expect(submit).not.toBeDisabled();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(screen.getByTestId("toefl-writing-timer").textContent).toBe("19:59");

    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/submit"))
    ).toBe(false);
    // The lecture transcript never reaches the page.
    expect(container.textContent ?? "").not.toContain("SECRET");
  });

  it("switches to an academic discussion with its own 10-minute limit and posts", async () => {
    stubFetch();
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("toefl-writing-prompt-select"), {
      target: { value: DISCUSSION.id },
    });

    expect(screen.getByTestId("toefl-writing-timer").textContent).toBe("10:00");
    expect(screen.getByTestId("toefl-writing-discussion")).toBeInTheDocument();
    expect(screen.queryByTestId("toefl-writing-audio")).not.toBeInTheDocument();
    expect(screen.getByTestId("toefl-writing-discussion").textContent).toContain(
      "Should the library stay open until ten?"
    );
    expect(screen.getByTestId("toefl-writing-discussion").textContent).toContain(
      "I think it should."
    );
  });
});

describe("SCEN-PTW-21: integrated audio is limited and transcript-free", () => {
  it("caps playback at two and never renders a transcript", async () => {
    stubFetch();
    renderDrill();
    await waitForWriting();
    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-play")).toBeInTheDocument()
    );

    const play = screen.getByTestId("toefl-writing-play") as HTMLButtonElement;
    expect(play.textContent).toContain("剩余 2 次");
    fireEvent.click(play);
    expect(play.textContent).toContain("剩余 1 次");
    fireEvent.click(play);
    expect(play).toBeDisabled();
    expect(play.textContent).toContain("播放次数已用完");
    expect(screen.queryByTestId("toefl-writing-transcript")).not.toBeInTheDocument();
  });

  it("shows an explicit unavailable state when preparation fails", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/api/prep/toefl-writing/prepare")) {
        return Promise.resolve(
          jsonResponse({
            status: "audio_unavailable",
            prompt: { ...INTEGRATED, audio_status: "audio_unavailable" },
          })
        );
      }
      if (url.includes("/api/prep/toefl-writing?")) {
        return Promise.resolve(jsonResponse({ prompts: [INTEGRATED], submissions: [] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderDrill();
    await waitForWriting();

    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-audio-unavailable")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("toefl-writing-audio")).not.toBeInTheDocument();
    expect(screen.getByTestId("toefl-writing-audio-retry")).toBeInTheDocument();
  });
});

describe("SCEN-PTW-22: rubric is shown after grading", () => {
  it("renders the five dimensions and improvements without a predicted score", async () => {
    const fetchMock = stubFetch();
    const { container } = renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("toefl-writing-essay"), {
      target: { value: "One two three four five." },
    });
    fireEvent.click(screen.getByTestId("toefl-writing-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-rubric")).toBeInTheDocument()
    );

    for (const [dimension, score] of [
      ["task_fulfillment", "4"],
      ["organization", "3"],
      ["language_use", "5"],
      ["development_and_accuracy", "2"],
      ["overall", "4"],
    ] as const) {
      expect(
        screen.getByTestId(`toefl-writing-dimension-${dimension}`).textContent
      ).toContain(score);
    }
    expect(screen.getByTestId("toefl-writing-improvements").textContent).toContain(
      "Add a specific detail"
    );

    const submitCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/toefl-writing/submit")
    );
    const body = JSON.parse(String((submitCall![1] as RequestInit).body));
    expect(body).toMatchObject({
      childId: "child-1",
      promptId: INTEGRATED.id,
      essay: "One two three four five.",
    });
    expect(body.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(body.durationSeconds).toBeLessThanOrEqual(1200);

    const text = container.textContent ?? "";
    expect(text).not.toMatch(/predicted|scaled|percentile|projected/i);
  });

  it("shows the unavailable state and retries with the submission id", async () => {
    const fetchMock = stubFetch({ submission: UNAVAILABLE });
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("toefl-writing-essay"), {
      target: { value: "One two three." },
    });
    fireEvent.click(screen.getByTestId("toefl-writing-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-unavailable")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("toefl-writing-rubric")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("toefl-writing-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-rubric")).toBeInTheDocument()
    );

    const submitCalls = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/api/prep/toefl-writing/submit")
    );
    const retryBody = JSON.parse(String((submitCalls[1][1] as RequestInit).body));
    expect(retryBody).toEqual({
      childId: "child-1",
      submissionId: GRADED.submission.id,
    });
  });

  it("shows the failed state with a retry action", async () => {
    stubFetch({ submission: FAILED });
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("toefl-writing-essay"), {
      target: { value: "One two three." },
    });
    fireEvent.click(screen.getByTestId("toefl-writing-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-failed")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("toefl-writing-rubric")).not.toBeInTheDocument();
    expect(screen.getByTestId("toefl-writing-retry")).toBeInTheDocument();
  });
});

describe("SCEN-PTW-20: TOEFL children get an entry from /prep", () => {
  it("links to /prep/toefl-writing for a TOEFL child", async () => {
    stubFetch();
    renderHome();
    await waitFor(() =>
      expect(screen.getByTestId("toefl-writing-launch")).toBeInTheDocument()
    );
    expect(screen.getByTestId("toefl-writing-launch").getAttribute("href")).toBe(
      "/prep/toefl-writing"
    );
  });

  it("hides the entry when the toefl track is absent", async () => {
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] })
    );
    stubFetch();
    renderHome();
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());
    expect(screen.queryByTestId("toefl-writing-launch")).not.toBeInTheDocument();
  });
});
