/**
 * /prep/listening child drill and entry (SCEN-LIST-17, 18, 19).
 *
 * The API and completion routes are faked at fetch; the behavior under test is
 * the drill: a two-play limit, no transcript while answering, per-question
 * explanations only after submission, and no predicted score.
 */
import { createElement } from "react";
import { render, screen, act, waitFor } from "@testing-library/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useTranslation", () => {
  const translate = (key: string, vars?: Record<string, unknown>) => {
    const dict: Record<string, string> = {
      "common.loading": "加载中",
      "prep.listening.title": "TOEFL 听力",
      "prep.listening.subtitle": "学术讲座听力练习，答题时不显示原文。",
      "prep.listening.start": "开始听力练习",
      "prep.listening.instructions": "先听讲座录音，最多可以播放两次。",
      "prep.listening.play": "播放录音（剩余 {left} 次）",
      "prep.listening.playLimit": "播放次数已用完",
      "prep.listening.playsLeft": "剩余播放次数：{count}",
      "prep.listening.startQuestions": "开始答题",
      "prep.listening.meta": "{topic} · 约 {minutes} 分钟 · 第 {position}/{total} 篇",
      "prep.listening.skip": "跳过此题",
      "prep.listening.skipped": "已跳过",
      "prep.listening.submit": "提交答案",
      "prep.listening.nextLecture": "下一篇讲座",
      "prep.listening.accuracy": "正确率：{percent}%",
      "prep.listening.netScore":
        "净得分：{net}（答对 {correct}，答错 {incorrect}，跳过 {skipped}）",
      "prep.listening.explanation": "解析",
      "prep.listening.unavailable": "这篇讲座的音频暂时不可用，无法播放，也不会记录答案。",
      "prep.listening.continue": "继续",
      "prep.listening.loadError": "听力练习加载失败，请稍后重试。",
      "prep.listening.empty": "暂时没有可练习的听力讲座。",
      "prep.listening.sessionError": "听力练习提交失败，请重试。",
      "prep.listening.backHome": "返回",
      "prep.checkin.label": "今日打卡",
      "prep.checkin.created": "打卡成功，作业已记录。",
      "prep.checkin.deduped": "今天已经打过卡了。",
      "prep.checkin.skipped": "没有匹配的每日作业，未自动打卡。",
      "prep.checkin.failed": "打卡失败，练习成绩已保存，但作业记录未更新。",
      "prep.checkin.unknown": "打卡状态未知，请稍后查看。",
      "prep.home.title": "备考练习",
      "prep.home.subtitle": "Adaptive Daily Mix",
      "prep.home.dailyMix": "每日混练",
      "prep.home.sectionBlock": "周末专项",
      "prep.home.budget": "时间预算：{minutes} 分钟",
      "prep.home.itemsInMix": "共 {count} 项",
      "prep.home.empty": "今天没有待练习的内容，随时可以开始下一次练习。",
      "prep.home.loadError": "练习内容加载失败，请稍后重试。",
      "prep.home.start": "开始练习",
      "prep.home.weekendStart": "开始周末专项",
      "prep.home.weekendUnavailable": "家长未设置周末专项，练习每日混练即可。",
      "prep.home.backHome": "返回",
      "prep.home.unsupportedKind": "这次混练里没有可以启动的练习：{kinds}暂不支持，请换一个项目再试。",
      "prep.home.partialLaunch": "开始后只练习语文题目；{kinds}暂不支持，不会进入本次练习。",
      "prep.home.kindLabel.vocab_review": "词汇复习",
      "prep.home.kindLabel.mistake_redrill": "错题重练",
      "prep.home.kindLabel.verbal": "语文练习",
      "prep.home.kindLabel.reading": "阅读练习",
      "prep.home.kindLabel.quantitative": "数学练习",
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

import PrepListeningDrill from "@/components/prep/PrepListeningDrill";
import PrepHomeClient from "@/components/prep/PrepHomeClient";
import { PLAN_STORAGE_KEY, readPlan, writePlan } from "@/components/prep/sessionPlan";

const LECTURE = {
  id: "lecture-1",
  slug: "science-of-sleep",
  title: "The Science of Sleep",
  topic: "biology",
  difficulty: "toefl",
  durationSeconds: 100,
  audioUrl: "https://cdn.example/lecture-1.mp3",
  status: "published",
  // A leak canary: the drill must never render a transcript it was not meant
  // to receive, and the safe API does not send one.
  script: "SECRET TRANSCRIPT: the sleeping brain is still at work.",
};

const QUESTIONS = [
  {
    id: "lq-1",
    lecture_id: "lecture-1",
    sequence: 1,
    question_type: "main_idea",
    stem: "What is the main point of the lecture?",
    options: ["Sleep is a shutdown.", "The sleeping brain stays active."],
  },
  {
    id: "lq-2",
    lecture_id: "lecture-1",
    sequence: 2,
    question_type: "detail",
    stem: "What happens in deep sleep?",
    options: ["Memory is stored long-term.", "Dreams disappear."],
  },
];

const PREPARED = {
  status: "ready",
  lecture: { ...LECTURE, script: undefined },
  questions: QUESTIONS,
};

const COMPLETION = {
  status: "completed",
  sessionId: "session-list-1",
  rawScore: 1,
  netScore: 0.75,
  correct: 1,
  incorrect: 1,
  skipped: 0,
  attempts: 2,
  vocabApplied: 0,
  checkin: null,
  items: [
    {
      itemRefId: "lq-1",
      domain: "listening",
      isCorrect: true,
      actionState: "answered",
      explanation: "The lecturer rejects the shutdown idea.",
    },
    {
      itemRefId: "lq-2",
      domain: "listening",
      isCorrect: false,
      actionState: "answered",
      explanation: "Deep sleep moves details into long-term storage.",
    },
  ],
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
    rpc: vi.fn().mockResolvedValue({
      data: { id: "session-list-1", child_id: "child-1" },
      error: null,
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

function stubFetch(overrides: { lectures?: unknown[]; prepared?: unknown } = {}) {
  const mock = vi.fn((url: string, init?: RequestInit) => {
    if (url.includes("/api/prep/listening/prepare")) {
      return Promise.resolve(jsonResponse(overrides.prepared ?? PREPARED));
    }
    if (url.includes("/api/prep/listening?")) {
      return Promise.resolve(
        jsonResponse({ lectures: overrides.lectures ?? [LECTURE] })
      );
    }
    if (url.includes("/api/prep/sessions/complete")) {
      return Promise.resolve(jsonResponse(COMPLETION));
    }
    if (url.includes("/api/prep/daily-mix")) {
      return Promise.resolve(jsonResponse({ mode: "daily_mix", budgetMinutes: 30, totalMinutes: 3, items: [] }));
    }
    return Promise.resolve(jsonResponse({}, 404));
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function renderHome() {
  const router = { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn() };
  const view = render(
    createElement(
      AppRouterContext.Provider,
      { value: router as unknown as AppRouterInstance },
      createElement(PrepHomeClient)
    )
  );
  return { router, ...view };
}

function expectNoForbiddenScoreText(container: HTMLElement) {
  const text = container.textContent ?? "";
  expect(text).not.toMatch(/predicted|scaled|percentile|projected/i);
}

beforeEach(() => {
  window.sessionStorage.removeItem(PLAN_STORAGE_KEY);
  createClientMock.mockReset();
  createClientMock.mockImplementation(() =>
    makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["toefl"] })
  );
  vi.spyOn(window.HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(window.HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.removeItem(PLAN_STORAGE_KEY);
});

async function waitForListen() {
  await waitFor(() => expect(screen.getByTestId("listening-play")).toBeInTheDocument());
}

describe("SCEN-LIST-17: the two-play limit is enforced", () => {
  it("blocks a third play without touching recorded answers", async () => {
    stubFetch();
    render(createElement(PrepListeningDrill));
    await waitForListen();

    const play = screen.getByTestId("listening-play") as HTMLButtonElement;
    expect(play.getAttribute("data-plays")).toBe("0");

    act(() => play.click());
    act(() => play.click());

    expect(screen.getByTestId("listening-play").getAttribute("data-plays")).toBe("2");
    expect(screen.getByTestId("listening-play")).toBeDisabled();
    expect(screen.getByTestId("listening-play").textContent).toContain("播放次数已用完");
    expect(screen.getByTestId("listening-plays-left").textContent).toContain("0");

    act(() => screen.getByTestId("listening-play").click());
    expect(screen.getByTestId("listening-play").getAttribute("data-plays")).toBe("2");

    // No completion payload exists yet: a blocked play records no answer.
    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    expect(
      fetchMock.mock.calls.some((call) =>
        String(call[0]).includes("/api/prep/sessions/complete")
      )
    ).toBe(false);
  });
});

describe("SCEN-LIST-18: the transcript stays hidden while answering", () => {
  it("renders no transcript or answer key before submission", async () => {
    stubFetch();
    const { container } = render(createElement(PrepListeningDrill));
    await waitForListen();

    expect(screen.getByTestId("listening-start-questions")).toBeDisabled();
    act(() => screen.getByTestId("listening-play").click());
    expect(screen.getByTestId("listening-start-questions")).not.toBeDisabled();
    act(() => screen.getByTestId("listening-start-questions").click());

    expect(screen.getByTestId("listening-questions")).toBeInTheDocument();
    expect(screen.getAllByTestId("listening-question")).toHaveLength(2);
    const text = container.textContent ?? "";
    expect(text).not.toContain("SECRET TRANSCRIPT");
    expect(text).not.toContain("The lecturer rejects the shutdown idea.");
    expect(text).not.toContain("Deep sleep moves details into long-term storage.");
    expect(screen.queryByTestId("listening-explanation")).not.toBeInTheDocument();
    expectNoForbiddenScoreText(container);
  });
});

describe("SCEN-LIST-19: explanations appear after submission", () => {
  it("shows per-question results and explanations with no predicted score", async () => {
    const fetchMock = stubFetch();
    const { container } = render(createElement(PrepListeningDrill));
    await waitForListen();

    act(() => screen.getByTestId("listening-play").click());
    act(() => screen.getByTestId("listening-start-questions").click());

    // Answer both questions: first option of question 1, second of question 2.
    const options = screen.getAllByTestId("listening-option");
    act(() => options[0].click());
    act(() => options[3].click());
    expect(screen.getByTestId("listening-submit")).not.toBeDisabled();
    act(() => screen.getByTestId("listening-submit").click());

    await waitFor(() =>
      expect(screen.getByTestId("listening-accuracy")).toBeInTheDocument()
    );
    expect(screen.getAllByTestId("listening-explanation")).toHaveLength(2);
    expect(screen.getAllByTestId("listening-item-correctness").map((row) => row.textContent)).toEqual([
      "✓",
      "✗",
    ]);
    expect(screen.getByTestId("listening-net-score").textContent).toContain("0.75");
    expect(screen.getByTestId("listening-accuracy").textContent).toContain("50");
    expectNoForbiddenScoreText(container);

    const completionCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const body = JSON.parse(String((completionCall[1] as RequestInit).body));
    expect(body.answers.map((answer: { itemRefId: string; domain: string }) => [answer.itemRefId, answer.domain])).toEqual([
      ["lq-1", "listening"],
      ["lq-2", "listening"],
    ]);
  });
});

describe("scheduled plan refs", () => {
  it("sends a launched plan's lecture and mistake ids instead of listing", async () => {
    writePlan({
      mode: "daily_mix",
      budgetMinutes: 30,
      items: [
        { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
        { kind: "listening", refId: "lecture-1", estimatedMinutes: 3 },
      ],
    });
    const fetchMock = stubFetch({ prepared: { lectures: [PREPARED] } });

    render(createElement(PrepListeningDrill));
    await waitForListen();

    expect(
      fetchMock.mock.calls.some((call) =>
        String(call[0]).includes("/api/prep/listening?")
      )
    ).toBe(false);
    const prepareCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/listening/prepare")
    )!;
    expect(JSON.parse(String((prepareCall[1] as RequestInit).body))).toEqual({
      childId: "child-1",
      lectureIds: ["lecture-1"],
      mistakeIds: ["m-1"],
    });
  });
});

describe("entry from /prep", () => {
  it("a TOEFL child sees the listening launcher and launching writes the plan", async () => {
    const items = [
      { kind: "listening", refId: "lecture-1", estimatedMinutes: 3 },
      { kind: "verbal", refId: "v-1", estimatedMinutes: 1 },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse({ mode: "daily_mix", budgetMinutes: 30, totalMinutes: 4, items })
            : jsonResponse({}, 404)
        )
      )
    );

    const { router } = renderHome();
    await waitFor(() => expect(screen.getByTestId("listening-launch")).toBeInTheDocument());
    const launch = screen.getByTestId("listening-launch");
    expect(launch.getAttribute("data-plan")).toBe("true");

    act(() => launch.click());
    expect(router.push).toHaveBeenCalledWith("/prep/listening", { scroll: true });
    expect(readPlan()).toEqual({
      mode: "daily_mix",
      budgetMinutes: 30,
      items,
    });
  });

  it("an SSAT-only child sees no listening launcher", async () => {
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse({ mode: "daily_mix", budgetMinutes: 30, totalMinutes: 0, items: [] })
            : jsonResponse({}, 404)
        )
      )
    );

    renderHome();
    await waitFor(() => expect(screen.getByText("备考练习")).toBeInTheDocument());
    expect(screen.queryByTestId("listening-launch")).not.toBeInTheDocument();
  });
});
