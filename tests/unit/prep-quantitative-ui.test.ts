/**
 * /prep/quantitative child drill (SCEN-QS-17, 18, 19).
 *
 * The API and completion routes are faked at fetch; the behavior under test is
 * the drill: the timer resets per item, Skip and Guessing Flag submit their
 * action state honestly, explanations appear only after submission, and no
 * calculator or predicted score is ever rendered.
 */
import { createElement } from "react";
import { render, screen, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useTranslation", () => {
  const translate = (key: string, vars?: Record<string, unknown>) => {
    const dict: Record<string, string> = {
      "common.loading": "加载中",
      "prep.quantitative.title": "SSAT 数学练习",
      "prep.quantitative.subtitle": "限时逐题训练，不用计算器。",
      "prep.quantitative.timeLeft": "剩余时间：{seconds} 秒",
      "prep.quantitative.timeSpent": "用时：{seconds} 秒",
      "prep.quantitative.skip": "跳过（0 分）",
      "prep.quantitative.flagGuess": "标记为猜测",
      "prep.quantitative.flagged": "已标记猜测（答错 -0.25）",
      "prep.quantitative.submit": "提交答案",
      "prep.quantitative.accuracy": "正确率：{percent}%",
      "prep.quantitative.netScore":
        "净得分：{net}（答对 {correct}，答错 {incorrect}，跳过 {skipped}）",
      "prep.quantitative.explanation": "解析",
      "prep.quantitative.loadError": "题目加载失败，请稍后重试。",
      "prep.quantitative.empty": "暂时没有可练习的数学题目。",
      "prep.quantitative.sessionError": "练习提交失败，请重试。",
      "prep.quantitative.backHome": "返回",
      "prep.quantitative.domain.arithmetic": "算术",
      "prep.quantitative.domain.geometry": "几何",
      "prep.checkin.label": "今日打卡",
      "prep.checkin.created": "打卡成功，作业已记录。",
      "prep.checkin.deduped": "今天已经打过卡了。",
      "prep.checkin.skipped": "没有匹配的每日作业，未自动打卡。",
      "prep.checkin.failed": "打卡失败，练习成绩已保存，但作业记录未更新。",
      "prep.checkin.unknown": "打卡状态未知，请稍后查看。",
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
    preferch: vi.fn(),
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

import PrepQuantitativeDrill from "@/components/prep/PrepQuantitativeDrill";
import { PLAN_STORAGE_KEY, writePlan } from "@/components/prep/sessionPlan";

const ITEMS = [
  {
    id: "q-1",
    domain: "arithmetic",
    difficulty: "ssat_middle",
    stem: "A number is increased by 20%. If it starts at 75, what is the result?",
    options: ["90", "60", "15", "62.5"],
  },
  {
    id: "q-2",
    domain: "geometry",
    difficulty: "ssat_middle",
    stem: "A rectangle has length 6 cm and width 4 cm. What is its area?",
    options: ["24", "20", "10", "25"],
  },
];

const COMPLETION = {
  status: "completed",
  sessionId: "session-9",
  rawScore: 0,
  netScore: -0.25,
  correct: 0,
  incorrect: 1,
  skipped: 1,
  attempts: 2,
  vocabApplied: 0,
  checkin: null,
  items: [
    {
      itemRefId: "q-1",
      domain: "quantitative",
      isCorrect: false,
      actionState: "skipped",
      explanation: "Increase 75 by 20%: 75 + 15 = 90.",
    },
    {
      itemRefId: "q-2",
      domain: "quantitative",
      isCorrect: false,
      actionState: "flagged_guess",
      explanation: "Area is length × width = 6 × 4 = 24.",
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
      data: { id: "session-9", child_id: "child-1" },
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

function stubFetch() {
  const mock = vi.fn((url: string) =>
    Promise.resolve(
      url.includes("/api/prep/quantitative")
        ? jsonResponse({ items: ITEMS })
        : url.includes("/api/prep/sessions/complete")
          ? jsonResponse(COMPLETION)
          : jsonResponse({}, 404)
    )
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

async function waitForDrill() {
  await act(async () => {
    for (let i = 0; i < 200; i += 1) {
      await vi.advanceTimersByTimeAsync(50);
      if (screen.queryByTestId("quantitative-timer")) break;
    }
  });
  expect(screen.getByTestId("quantitative-timer")).toBeInTheDocument();
}

beforeEach(() => {
  window.sessionStorage.removeItem(PLAN_STORAGE_KEY);
  createClientMock.mockReset();
  createClientMock.mockImplementation(() =>
    makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SCHEDULED = [
  {
    id: "q-a",
    domain: "arithmetic",
    difficulty: "ssat_middle",
    stem: "Scheduled arithmetic item",
    options: ["1", "2", "3", "4"],
  },
  {
    id: "q-b",
    domain: "algebra",
    difficulty: "ssat_middle",
    stem: "Scheduled algebra item",
    options: ["5", "6", "7", "8"],
  },
];

describe("SCEN-QS-16/23: a launched plan reaches the drill and is consumed", () => {
  it("the daily-mix plan is sent as itemIds and mistakeIds, without count generation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    writePlan({
      mode: "daily_mix",
      budgetMinutes: 30,
      items: [
        { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
        { kind: "quantitative", refId: "q-a", estimatedMinutes: 2 },
        { kind: "verbal", refId: "v-1", estimatedMinutes: 1 },
        { kind: "quantitative", refId: "q-b", estimatedMinutes: 2 },
      ],
    });

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return Promise.resolve(
        jsonResponse({
          items: body.itemIds ? SCHEDULED : ITEMS,
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(PrepQuantitativeDrill));
    await waitForDrill();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({
      childId: "child-1",
      itemIds: ["q-a", "q-b"],
      mistakeIds: ["m-1"],
    });
    expect(screen.getByTestId("quantitative-stem").textContent).toContain("Scheduled");
  });

  it("falls back to a fresh listing only when the plan resolves empty", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    writePlan({
      mode: "daily_mix",
      budgetMinutes: 30,
      items: [{ kind: "quantitative", refId: "q-gone", estimatedMinutes: 2 }],
    });

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return Promise.resolve(
        jsonResponse({ items: body.count === undefined ? [] : ITEMS })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(PrepQuantitativeDrill));
    await waitForDrill();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const scheduled = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(scheduled.itemIds).toEqual(["q-gone"]);
    expect(scheduled.count).toBeUndefined();
    const fresh = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(fresh).toEqual({ childId: "child-1", count: 5 });
  });
});

describe("SCEN-QS-17: the timer resets per item", () => {
  it("counts down on one item and restarts at the band top on the next", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    stubFetch();

    render(createElement(PrepQuantitativeDrill));
    await waitForDrill();

    const initial = Number(
      screen.getByTestId("quantitative-timer").getAttribute("data-pacing-seconds")
    );
    expect(initial).toBe(30);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    const mid = Number(
      screen.getByTestId("quantitative-timer").getAttribute("data-pacing-seconds")
    );
    expect(mid).toBe(25);

    act(() => {
      (screen.getByTestId("quantitative-skip") as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The second item starts with a fresh clock, not the previous item's.
    expect(
      screen.getByTestId("quantitative-progress").getAttribute("data-queue-position")
    ).toBe("2");
    const reset = Number(
      screen.getByTestId("quantitative-timer").getAttribute("data-pacing-seconds")
    );
    expect(reset).toBe(30);
    expect(screen.getByTestId("quantitative-stem").textContent).toContain("rectangle");
  });
});

describe("SCEN-QS-18: Skip and flag submit honestly", () => {
  it("carries skipped and flagged_guess action states and shows net-score feedback without a predicted score", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const fetchMock = stubFetch();

    const { container } = render(createElement(PrepQuantitativeDrill));
    await waitForDrill();

    // Item 1: Skip (0 points).
    act(() => {
      (screen.getByTestId("quantitative-skip") as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Item 2: choose an option and flag it as a guess.
    act(() => {
      (screen.getAllByTestId("quantitative-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("quantitative-flag") as HTMLButtonElement).click();
    });
    expect(screen.getByTestId("quantitative-flag").getAttribute("data-flag-guess")).toBe("true");
    expect(screen.getByTestId("quantitative-flag").textContent).toContain("-0.25");

    act(() => {
      (screen.getByTestId("quantitative-submit") as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const completionCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const body = JSON.parse(String((completionCall[1] as RequestInit).body));
    expect(body.answers).toHaveLength(2);
    expect(body.answers[0]).toMatchObject({
      itemRefId: "q-1",
      domain: "quantitative",
      selectedAnswer: null,
      actionState: "skipped",
    });
    expect(body.answers[1]).toMatchObject({
      itemRefId: "q-2",
      domain: "quantitative",
      selectedAnswer: "24",
      actionState: "flagged_guess",
    });

    // Process feedback only: net score and per-item explanations, no predicted
    // or scaled score.
    expect(screen.getByTestId("quantitative-net-score").textContent).toContain("-0.25");
    expect(screen.getAllByTestId("quantitative-explanation")).toHaveLength(2);
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/predicted|scaled|percentile|projected/i);
  });
});

describe("SCEN-QS-19: no calculator affordance", () => {
  it("renders no calculator or scratchpad answer helper", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    const fetchMock = stubFetch();

    const { container } = render(createElement(PrepQuantitativeDrill));
    await waitForDrill();

    expect(screen.queryByTestId("calculator")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /calculator|计算器/i })).not.toBeInTheDocument();
    expect(container.textContent ?? "").not.toMatch(/calculator|计算器|scratchpad/i);

    // The drill still made exactly the quantitative request, not a calculator
    // helper endpoint.
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.every((url) => url.includes("/api/prep/quantitative"))).toBe(true);
  });
});
