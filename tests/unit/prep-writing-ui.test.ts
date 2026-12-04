/**
 * /prep/writing child drill and entry (SCEN-WRITE-17, 18, 19).
 *
 * The API is faked at fetch and the Supabase client at its session boundary.
 * The behavior under test: the 25-minute countdown, live word count, honest
 * rubric rendering, explicit unavailable/failed states with retry, and no
 * predicted SSAT score anywhere.
 */
import { createElement } from "react";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useTranslation", () => {
  const translate = (key: string, vars?: Record<string, unknown>) => {
    const dict: Record<string, string> = {
      "common.loading": "加载中",
      "prep.writing.title": "SSAT 写作",
      "prep.writing.subtitle": "25 分钟限时写作。",
      "prep.writing.start": "开始写作练习",
      "prep.writing.promptLabel": "题目",
      "prep.writing.choosePrompt": "选择题目",
      "prep.writing.wordCount": "词数：{count}",
      "prep.writing.essayLabel": "作文",
      "prep.writing.essayPlaceholder": "在这里写作…",
      "prep.writing.submit": "提交作文",
      "prep.writing.submitting": "评分中…",
      "prep.writing.timeUp": "时间到，你可以写完后再提交。",
      "prep.writing.loadError": "写作练习加载失败，请稍后重试。",
      "prep.writing.submitError": "提交失败，请重试。",
      "prep.writing.empty": "暂时没有可练习的写作题目。",
      "prep.writing.rubric": "评分反馈",
      "prep.writing.rubricSubtitle": "这是练习反馈，不是 SSAT 考试分数。",
      "prep.writing.dimension.ideas": "观点与展开",
      "prep.writing.dimension.organization": "结构",
      "prep.writing.dimension.language": "语言运用",
      "prep.writing.dimension.conventions": "语法与书写规范",
      "prep.writing.overall": "总体",
      "prep.writing.nextSteps": "下一步改进",
      "prep.writing.unavailable": "评分服务暂时不可用，作文已保存。",
      "prep.writing.failed": "评分没有成功完成，作文已保存。",
      "prep.writing.retry": "重试评分",
      "prep.writing.newEssay": "再写一篇",
      "prep.writing.backHome": "返回",
      "prep.home.title": "备考练习",
      "prep.home.subtitle": "Adaptive Daily Mix",
      "prep.home.dailyMix": "每日混练",
      "prep.home.sectionBlock": "周末专项",
      "prep.home.budget": "时间预算：{minutes} 分钟",
      "prep.home.itemsInMix": "共 {count} 项",
      "prep.home.empty": "今天没有待练习的内容。",
      "prep.home.loadError": "练习内容加载失败，请稍后重试。",
      "prep.home.start": "开始练习",
      "prep.home.weekendStart": "开始周末专项",
      "prep.home.weekendUnavailable": "家长未设置周末专项。",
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

import PrepWritingDrill from "@/components/prep/PrepWritingDrill";
import PrepHomeClient from "@/components/prep/PrepHomeClient";

const PROMPTS = [
  {
    id: "0e000000-0000-4000-8000-000000000001",
    slug: "the-unexpected-help",
    genre: "narrative",
    title: "An Unexpected Helper",
    prompt: "Write a story about unexpected help.",
    created_at: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "0e000000-0000-4000-8000-000000000002",
    slug: "school-start-time",
    genre: "persuasive",
    title: "A Later School Start",
    prompt: "Argue for or against a later start.",
    created_at: "2026-12-01T00:00:00.000Z",
  },
];

const GRADED = {
  submission: {
    id: "33333333-3333-4333-8333-333333333333",
    prompt_id: PROMPTS[0].id,
    status: "graded",
    word_count: 5,
    duration_seconds: 1200,
    rubric: {
      ideas: 3,
      organization: 2,
      language: 4,
      conventions: 3,
      overall: 3,
    },
    feedback: {
      strengths: ["Clear thesis"],
      improvements: ["Tighten the conclusion", "Vary sentence length"],
    },
    graded_at: "2026-12-05T10:00:00.000Z",
    created_at: "2026-12-05T09:00:00.000Z",
    updated_at: "2026-12-05T10:00:00.000Z",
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

function stubFetch(options: { submissions?: unknown[] } = {}) {
  const queue = [...(options.submissions ?? [GRADED])];
  const mock = vi.fn((url: string) => {
    if (url.includes("/api/prep/writing?")) {
      return Promise.resolve(jsonResponse({ prompts: PROMPTS, submissions: [] }));
    }
    if (url.includes("/api/prep/writing/submit")) {
      return Promise.resolve(jsonResponse(queue.shift() ?? GRADED));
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
      createElement(PrepWritingDrill)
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
  await waitFor(() => expect(screen.getByTestId("writing-timer")).toBeInTheDocument());
}

beforeEach(() => {
  createClientMock.mockReset();
  createClientMock.mockImplementation(() =>
    makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SCEN-WRITE-17: timer and live word count", () => {
  it("starts at 25 minutes, updates the word count, and never auto-submits", async () => {
    stubFetch();
    renderDrill();
    await waitForWriting();

    expect(screen.getByTestId("writing-timer").textContent).toBe("25:00");
    expect(screen.getByTestId("writing-prompt").textContent).toContain(
      "Write a story about unexpected help."
    );

    const submit = screen.getByTestId("writing-submit") as HTMLButtonElement;
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId("writing-essay"), {
      target: { value: "One two three" },
    });
    expect(screen.getByTestId("writing-word-count").textContent).toContain("3");
    expect(submit).not.toBeDisabled();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(screen.getByTestId("writing-timer").textContent).toBe("24:59");

    const fetchMock = fetch as ReturnType<typeof vi.fn>;
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/submit"))
    ).toBe(false);
  });
});

describe("SCEN-WRITE-18: rubric is shown after grading", () => {
  it("renders the four dimensions, overall and improvements without a predicted score", async () => {
    const fetchMock = stubFetch();
    const { container } = renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("writing-essay"), {
      target: { value: "One two three four five." },
    });
    fireEvent.click(screen.getByTestId("writing-submit"));

    await waitFor(() => expect(screen.getByTestId("writing-rubric")).toBeInTheDocument());

    for (const [dimension, score] of [
      ["ideas", "3"],
      ["organization", "2"],
      ["language", "4"],
      ["conventions", "3"],
    ] as const) {
      expect(screen.getByTestId(`writing-dimension-${dimension}`).textContent).toContain(score);
    }
    expect(screen.getByTestId("writing-overall").textContent).toContain("3 / 4");
    expect(screen.getByTestId("writing-improvements").textContent).toContain(
      "Tighten the conclusion"
    );

    const submitCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/writing/submit")
    );
    expect(submitCall).toBeTruthy();
    const body = JSON.parse(String((submitCall![1] as RequestInit).body));
    expect(body).toMatchObject({
      childId: "child-1",
      promptId: PROMPTS[0].id,
      essay: "One two three four five.",
    });
    expect(body.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(body.durationSeconds).toBeLessThanOrEqual(1500);

    const text = container.textContent ?? "";
    expect(text).not.toMatch(/predicted|scaled|percentile|projected/i);
  });

  it("lets the child choose another prompt", async () => {
    stubFetch();
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("writing-prompt-select"), {
      target: { value: PROMPTS[1].id },
    });
    expect(screen.getByTestId("writing-prompt").textContent).toContain(
      "Argue for or against a later start."
    );
  });
});

describe("SCEN-WRITE-19: unavailable and failed grading are honest", () => {
  it("shows the unavailable state and retries with the submission id", async () => {
    const fetchMock = stubFetch({ submissions: [UNAVAILABLE, GRADED] });
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("writing-essay"), {
      target: { value: "One two three." },
    });
    fireEvent.click(screen.getByTestId("writing-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("writing-unavailable")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("writing-rubric")).not.toBeInTheDocument();
    expect(screen.getByTestId("writing-unavailable").textContent).toContain(
      "评分服务暂时不可用"
    );

    fireEvent.click(screen.getByTestId("writing-retry"));
    await waitFor(() => expect(screen.getByTestId("writing-rubric")).toBeInTheDocument());

    const submitCalls = fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/api/prep/writing/submit")
    );
    expect(submitCalls).toHaveLength(2);
    const retryBody = JSON.parse(String((submitCalls[1][1] as RequestInit).body));
    expect(retryBody).toEqual({
      childId: "child-1",
      submissionId: GRADED.submission.id,
    });
  });

  it("shows the failed state with a retry action", async () => {
    stubFetch({ submissions: [FAILED] });
    renderDrill();
    await waitForWriting();

    fireEvent.change(screen.getByTestId("writing-essay"), {
      target: { value: "One two three." },
    });
    fireEvent.click(screen.getByTestId("writing-submit"));

    await waitFor(() => expect(screen.getByTestId("writing-failed")).toBeInTheDocument());
    expect(screen.queryByTestId("writing-rubric")).not.toBeInTheDocument();
    expect(screen.getByTestId("writing-retry")).toBeInTheDocument();
  });
});

describe("SCEN-WRITE-17: SSAT children get an entry from /prep", () => {
  it("links to /prep/writing for an SSAT child", async () => {
    stubFetch();
    renderHome();
    await waitFor(() => expect(screen.getByTestId("writing-launch")).toBeInTheDocument());
    expect(screen.getByTestId("writing-launch").getAttribute("href")).toBe("/prep/writing");
  });

  it("hides the entry when the ssat track is absent", async () => {
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["toefl"] })
    );
    stubFetch();
    renderHome();
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());
    expect(screen.queryByTestId("writing-launch")).not.toBeInTheDocument();
  });
});
