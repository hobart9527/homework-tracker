import { createElement, useState } from "react";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Parent Prep insights UI (SCEN-SESS-13) and the import drawer: four metric
 * groups from GET /api/prep/parent-insights, explicit empty/error states, no
 * predicted scores, and honest CSV/photo import outcomes — success text only
 * after a real server success.
 */

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/useTranslation", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        {
          "parent.prep.settingsTitle": "Prep 设置",
          "parent.prep.insightsTitle": "Prep 学习洞察",
        } as Record<string, string>
      )[key] ?? key,
  }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: createClientMock,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

import {
  PrepInsightsPanel,
  buildMasterySegments,
  formatPercent,
  formatPoints,
  questionTypeLabel,
} from "@/components/parent/PrepInsightsPanel";
import { PrepImportDrawer } from "@/components/parent/PrepImportDrawer";
import PrepInsightsClient from "@/app/[locale]/(parent)/settings/prep/insights/PrepInsightsClient";
import type { ParentPrepInsights } from "@/components/parent/prepParentClient";

const CHILD = "11111111-1111-4111-8111-111111111111";

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

const INSIGHTS: ParentPrepInsights = {
  childId: CHILD,
  generatedAt: "2026-12-04T12:00:00.000Z",
  windowDays: 90,
  windowStart: "2026-09-06",
  truncated: false,
  prepEnabled: true,
  questionTypes: {
    readingScope: "exam_passages",
    rows: [
      {
        key: "verbal_synonym:synonym",
        domain: "verbal_synonym",
        questionType: "synonym",
        correct: 3,
        incorrect: 1,
        skipped: 1,
        accuracy: 0.75,
      },
      {
        key: "verbal_analogy:analogy",
        domain: "verbal_analogy",
        questionType: "analogy",
        correct: 0,
        incorrect: 2,
        skipped: 0,
        accuracy: 0,
      },
      {
        key: "reading:detail",
        domain: "reading",
        questionType: "detail",
        correct: 1,
        incorrect: 1,
        skipped: 0,
        accuracy: 0.5,
      },
      {
        key: "reading:tone_attitude",
        domain: "reading",
        questionType: "tone_attitude",
        correct: 0,
        incorrect: 0,
        skipped: 1,
        accuracy: null,
      },
    ],
    unclassified: 2,
  },
  vocabulary: {
    tier: "tier_2",
    masteredIntervalDays: 21,
    total: 5,
    mastered: 2,
    learning: 2,
    new: 1,
    masteryRate: 0.4,
    method: "current_srs_state_replay",
    series: [
      { date: "2026-09-06", total: 1, mastered: 1, masteryRate: 1 },
      { date: "2026-11-25", total: 2, mastered: 1, masteryRate: 0.5 },
      { date: "2026-12-04", total: 5, mastered: 2, masteryRate: 0.4 },
    ],
  },
  wpm: {
    series: [],
    status: "unavailable",
    reason: "reading_duration_not_recorded",
  },
  writing: {
    submissions: 0,
    graded: 0,
    latestRubric: null,
    latestSubmissionId: null,
    latestGradedAt: null,
  },
  toeflWriting: {
    submissions: 0,
    graded: 0,
    latestRubric: null,
    latestSubmissionId: null,
    latestGradedAt: null,
  },
  toeflSpeaking: {
    submissions: 0,
    graded: 0,
    latestRubric: null,
    latestSubmissionId: null,
    latestGradedAt: null,
  },
  skipGuess: {
    attempts: 10,
    skipped: 2,
    flaggedGuesses: 2,
    flaggedCorrect: 1,
    flaggedIncorrect: 1,
    skipNetPoints: 0,
    guessNetPoints: 0.75,
    guessMinusSkip: 0.75,
    guessAccuracy: 0.5,
    answeredAccuracy: 0.5,
  },
};

const FORBIDDEN_SCORE_PATTERNS = [
  /\b\d{3,4}\s*(SSAT|scaled)\b/i,
  /\bSSAT\s*(scaled|percentile)\b/i,
  /\bscaled\s*score\b/i,
  /\bpercentile\b/i,
  /\bprojected\s*(score|test)\b/i,
  /\bpredicted\b/i,
  /预估|预测分/,
];

function expectNoForbiddenScoreText(container: HTMLElement) {
  const text = container.textContent ?? "";
  for (const pattern of FORBIDDEN_SCORE_PATTERNS) {
    expect(text).not.toMatch(pattern);
  }
}

function renderPanel() {
  return render(
    createElement(PrepInsightsPanel, { childId: CHILD, childName: "小明" })
  );
}

beforeEach(() => {
  createClientMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Insights panel
// ---------------------------------------------------------------------------

describe("PrepInsightsPanel", () => {
  it("renders all four metric groups from the endpoint, with Chinese labels", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(INSIGHTS))));

    const { container } = renderPanel();

    await waitFor(() =>
      expect(screen.getByTestId("insights-content")).toBeInTheDocument()
    );

    // Question types: grouped by domain with translated labels.
    expect(screen.getByTestId("insights-question-types")).toBeInTheDocument();
    const rows = screen.getAllByTestId("qt-row");
    expect(rows.map((row) => row.getAttribute("data-key"))).toEqual([
      "verbal_synonym:synonym",
      "verbal_analogy:analogy",
      "reading:detail",
      "reading:tone_attitude",
    ]);
    expect(rows[0].textContent).toContain("语文 · 同义词");
    expect(rows[2].textContent).toContain("阅读 · 细节题");
    expect(rows[3].textContent).toContain("态度题");
    // A skipped-only row has no accuracy, shown as —, not 0%.
    expect(rows[3].textContent).toContain("—");
    expect(rows[0].textContent).toContain("75%");
    expect(
      screen.getByTestId("insights-qt-unclassified").textContent
    ).toContain("2 条阅读记录无法确定题型");

    // Vocabulary: snapshot + trend.
    expect(screen.getByTestId("insights-vocabulary")).toBeInTheDocument();
    expect(screen.getByTestId("vocab-total").textContent).toContain("5");
    expect(screen.getByTestId("vocab-mastered").textContent).toContain("2");
    expect(screen.getByTestId("vocab-learning").textContent).toContain("2");
    expect(screen.getByTestId("vocab-new").textContent).toContain("1");
    expect(screen.getByTestId("vocab-mastery-rate").textContent).toContain("40%");
    expect(screen.getByTestId("insights-vocab-sparkline")).toBeInTheDocument();
    expect(screen.getAllByTestId("sparkline-segment").length).toBeGreaterThan(0);
    expect(screen.getByTestId("vocab-method-note").textContent).toContain(
      "按最近一次复习日期回溯"
    );

    // WPM: explicit empty state with the honest reason.
    expect(screen.getByTestId("insights-wpm")).toBeInTheDocument();
    expect(screen.getByTestId("insights-wpm-empty").textContent).toContain(
      "暂无阅读速度数据"
    );
    expect(screen.getByTestId("insights-wpm-empty").textContent).toContain(
      "不会用答题时间估算阅读速度"
    );

    // Skip vs Guess.
    expect(screen.getByTestId("insights-skip-guess")).toBeInTheDocument();
    expect(screen.getByTestId("sg-skipped").textContent).toContain("跳过 2 题");
    expect(screen.getByTestId("sg-skipped").textContent).toContain("0");
    expect(screen.getByTestId("sg-flagged").textContent).toContain(
      "标记猜测 2 题（对 1、错 1）"
    );
    expect(screen.getByTestId("sg-flagged").textContent).toContain("+0.75");
    expect(screen.getByTestId("sg-delta").textContent).toContain("多 0.75 分");
    expect(screen.getByTestId("sg-accuracy").textContent).toContain("50%");
    expect(screen.getByTestId("sg-accuracy").textContent).toContain("普通答题 50%");

    expectNoForbiddenScoreText(container);
  });

  it("shows the loading state before data arrives, then the content", async () => {
    let resolveFetch: (value: unknown) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => (resolveFetch = resolve)))
    );
    renderPanel();
    expect(screen.getByTestId("insights-loading")).toBeInTheDocument();
    await act(async () => {
      resolveFetch(jsonResponse(INSIGHTS));
    });
    await waitFor(() =>
      expect(screen.getByTestId("insights-content")).toBeInTheDocument()
    );
  });

  it("a 403 renders the explicit permission error and a retry, never the metrics", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ error: "Not your child" }, 403))
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPanel();

    await waitFor(() =>
      expect(screen.getByTestId("insights-error")).toBeInTheDocument()
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "没有权限查看这个孩子的 Prep 洞察。"
    );
    expect(screen.queryByTestId("insights-content")).not.toBeInTheDocument();

    // Retry works: a later success renders the content.
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(INSIGHTS)));
    act(() => {
      (screen.getByTestId("insights-retry") as HTMLButtonElement).click();
    });
    await waitFor(() =>
      expect(screen.getByTestId("insights-content")).toBeInTheDocument()
    );
  });

  it("a malformed 200 never renders metrics from a broken payload", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ bogus: true }))));
    renderPanel();
    await waitFor(() =>
      expect(screen.getByTestId("insights-error")).toBeInTheDocument()
    );
    expect(screen.queryByTestId("insights-content")).not.toBeInTheDocument();
  });

  it("empty groups render explicit empty states, not fabricated zeros", async () => {
    const empty: ParentPrepInsights = {
      ...INSIGHTS,
      questionTypes: { readingScope: "exam_passages", rows: [], unclassified: 0 },
      vocabulary: {
        ...INSIGHTS.vocabulary,
        total: 0,
        mastered: 0,
        learning: 0,
        new: 0,
        masteryRate: null,
        series: [],
      },
      skipGuess: { ...INSIGHTS.skipGuess, attempts: 0 },
    };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(empty))));
    const { container } = renderPanel();

    await waitFor(() =>
      expect(screen.getByTestId("insights-qt-empty")).toBeInTheDocument()
    );
    expect(screen.getByTestId("insights-qt-empty").textContent).toContain(
      "近 90 天没有可统计的答题记录"
    );
    expect(screen.getByTestId("insights-vocab-empty").textContent).toContain(
      "还没有 Tier-2 词卡"
    );
    expect(screen.getByTestId("insights-sg-empty").textContent).toContain(
      "近 90 天没有练习记录"
    );
    expect(screen.queryByTestId("insights-vocab-sparkline")).not.toBeInTheDocument();
    expectNoForbiddenScoreText(container);
  });

  it("surfaces the truncation note and the not-enabled context", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(jsonResponse({ ...INSIGHTS, truncated: true, prepEnabled: false }))
      )
    );
    renderPanel();
    await waitFor(() =>
      expect(screen.getByTestId("insights-truncated")).toBeInTheDocument()
    );
    expect(screen.getByTestId("insights-disabled-note").textContent).toContain(
      "当前未开启 Prep Studio"
    );
  });

  it("helper formatting stays exact", () => {
    expect(formatPercent(0.75)).toBe("75%");
    expect(formatPercent(null)).toBe("—");
    expect(formatPoints(0.75)).toBe("+0.75");
    expect(formatPoints(-0.25)).toBe("-0.25");
    expect(formatPoints(0)).toBe("0");
    expect(questionTypeLabel("reading", "detail")).toBe("细节题");
    expect(questionTypeLabel("reading", "tone_attitude")).toBe("态度题");
    expect(questionTypeLabel("verbal_synonym", "synonym")).toBe("同义词");
    // Unknown types keep their identity rather than being mislabeled.
    expect(questionTypeLabel("reading", "timetravel_essay")).toBe("timetravel_essay");
  });

  it("the mastery sparkline breaks the line at days without cards instead of interpolating", () => {
    const segments = buildMasterySegments(
      [
        { date: "2026-01-01", total: 1, mastered: 0, masteryRate: 0 },
        { date: "2026-01-02", total: 0, mastered: 0, masteryRate: null },
        { date: "2026-01-03", total: 2, mastered: 1, masteryRate: 0.5 },
        { date: "2026-01-04", total: 2, mastered: 2, masteryRate: 1 },
      ],
      600,
      120,
      24
    );
    expect(segments).toHaveLength(2);
    expect(segments[0].points).toHaveLength(1);
    expect(segments[1].points).toHaveLength(2);
    // y decreases as the rate rises (0 at the bottom, 1 at the top).
    expect(segments[1].points[0].y).toBeGreaterThan(segments[1].points[1].y);
    expect(segments[1].d.startsWith("M ")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Insights page client (child tabs + drawer trigger)
// ---------------------------------------------------------------------------

describe("PrepInsightsClient", () => {
  const children = [
    { id: CHILD, name: "小明", avatar: "🦊", prep_enabled: true },
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "小红",
      avatar: "🐰",
      prep_enabled: false,
    },
  ];

  it("selects the first child by default and switches children via tabs", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url).includes(CHILD)) return Promise.resolve(jsonResponse(INSIGHTS));
      return Promise.resolve(
        jsonResponse({ ...INSIGHTS, childId: children[1].id, prepEnabled: false })
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      createElement(PrepInsightsClient, {
        children,
        initialChildId: null,
        maxImportItems: 500,
      })
    );

    await waitFor(() =>
      expect(screen.getByTestId("insights-content")).toBeInTheDocument()
    );
    expect(fetchMock.mock.calls[0][0]).toContain(`childId=${CHILD}`);

    act(() => {
      (screen.getByTestId(`insights-child-tab-${children[1].id}`) as HTMLButtonElement).click();
    });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`childId=${children[1].id}`)
      )
    );
  });

  it("honors a valid initialChildId and ignores a foreign one", () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(INSIGHTS))));
    render(
      createElement(PrepInsightsClient, {
        children,
        initialChildId: "33333333-3333-4333-8333-333333333333",
        maxImportItems: 500,
      })
    );
    // Falls back to the first child; the drawer is wired to it.
    act(() => {
      (screen.getByTestId("open-import-drawer") as HTMLButtonElement).click();
    });
    const drawer = screen.getByTestId("prep-import-drawer");
    expect(drawer.getAttribute("aria-label")).toContain("小明");
  });

  it("shows the empty state with no children", () => {
    render(
      createElement(PrepInsightsClient, {
        children: [],
        initialChildId: null,
        maxImportItems: 500,
      })
    );
    expect(screen.getByTestId("prep-insights-no-children")).toBeInTheDocument();
    expect(screen.queryByTestId("open-import-drawer")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Import drawer
// ---------------------------------------------------------------------------

function DrawerHarness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      {!open ? (
        <button
          type="button"
          data-testid="reopen-drawer"
          onClick={() => setOpen(true)}
        >
          reopen
        </button>
      ) : null}
      <PrepImportDrawer
        isOpen={open}
        onClose={() => setOpen(false)}
        childId={CHILD}
        childName="小明"
        maxImportItems={500}
      />
    </>
  );
}

const OCR_PREVIEW = {
  preview: {
    extractedText: "lucid (adj.) clear, easy to understand",
    fields: {
      domain: "verbal_synonym",
      customSnapshot: {
        kind: "question",
        prompt: "lucid",
        choices: ["clear", "muddy", "rapid", "hidden", "fragile"],
        answer: "clear",
      },
    },
    previewToken: "token-abc",
  },
};

describe("PrepImportDrawer", () => {
  it("renders nothing when closed, and a dialog with the child in the label when open", () => {
    const { rerender } = render(
      createElement(PrepImportDrawer, {
        isOpen: false,
        onClose: () => {},
        childId: CHILD,
        childName: "小明",
        maxImportItems: 500,
      })
    );
    expect(screen.queryByTestId("prep-import-drawer")).not.toBeInTheDocument();

    rerender(
      createElement(PrepImportDrawer, {
        isOpen: true,
        onClose: () => {},
        childId: CHILD,
        childName: "小明",
        maxImportItems: 500,
      })
    );
    const dialog = screen.getByTestId("prep-import-drawer");
    expect(dialog.getAttribute("aria-label")).toContain("小明");
    expect(screen.getByText(/单次最多导入 500 条/)).toBeInTheDocument();
  });

  it("imports a valid CSV and lists the rejected lines with reasons", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          inserted: 1,
          errors: [{ line: 2, reason: "word rows need a word and a definition" }],
        })
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(DrawerHarness));

    fireEvent.change(screen.getByTestId("import-csv-input"), {
      target: { value: "word,abate,to lessen\nword,,no word" },
    });
    act(() => {
      (screen.getByTestId("import-csv-submit") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("import-success")).toBeInTheDocument()
    );
    expect(screen.getByTestId("import-success").textContent).toBe("已导入 1 条。");
    const errorEntry = screen.getByTestId("import-error-entry");
    expect(errorEntry.getAttribute("data-line")).toBe("2");
    expect(errorEntry.textContent).toContain("word rows need a word and a definition");

    const body = JSON.parse(
      String((fetchMock.mock.calls[0][1] as RequestInit).body)
    );
    expect(body).toEqual({
      childId: CHILD,
      source: "csv_import",
      text: "word,abate,to lessen\nword,,no word",
    });
    // The imported text is cleared so a second click cannot double-import.
    expect((screen.getByTestId("import-csv-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("zero inserted is never styled as success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({ inserted: 0, errors: [{ index: 0, reason: "customSnapshot must be a JSON object" }] })
        )
      )
    );
    render(createElement(DrawerHarness));
    fireEvent.change(screen.getByTestId("import-csv-input"), {
      target: { value: "question,reading,prompt,A|B,A" },
    });
    act(() => {
      (screen.getByTestId("import-csv-submit") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("import-none")).toBeInTheDocument()
    );
    expect(screen.getByTestId("import-none").textContent).toBe("没有导入任何条目。");
    expect(screen.queryByTestId("import-success")).not.toBeInTheDocument();
    expect(screen.getByTestId("import-error-entry").textContent).toContain("第 1 条");
  });

  it("an empty paste is rejected locally without a request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(DrawerHarness));
    act(() => {
      (screen.getByTestId("import-csv-submit") as HTMLButtonElement).click();
    });
    expect(screen.getByTestId("import-error").textContent).toBe("请先粘贴要导入的内容。");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [403, { error: "Not your child" }, "没有权限为这个孩子导入错题。"],
    [400, { error: "at most 500 items can be imported at once" }, "导入被拒绝"],
    [500, { error: "rpc exploded" }, "导入失败，请稍后重试。"],
    [0, null, "网络错误，导入未完成。"],
  ])("a failed batch (status %s) shows the failure and keeps the input", async (status, payload, message) => {
    const fetchMock =
      status === 0
        ? vi.fn(() => Promise.reject(new Error("offline")))
        : vi.fn(() => Promise.resolve(jsonResponse(payload, status)));
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(DrawerHarness));

    fireEvent.change(screen.getByTestId("import-csv-input"), {
      target: { value: "word,abate,to lessen" },
    });
    act(() => {
      (screen.getByTestId("import-csv-submit") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("import-error")).toBeInTheDocument());
    expect(screen.getByTestId("import-error").textContent).toContain(message);
    expect(screen.queryByTestId("import-success")).not.toBeInTheDocument();
    // The paste is preserved for fixing and retrying.
    expect((screen.getByTestId("import-csv-input") as HTMLTextAreaElement).value).toBe(
      "word,abate,to lessen"
    );
  });

  it("photo OCR flows preview → confirm with the returned token", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/prep/import/photo-ocr")) {
        return Promise.resolve(jsonResponse(OCR_PREVIEW));
      }
      if (String(url).includes("/api/prep/import/batch")) {
        return Promise.resolve(jsonResponse({ inserted: 1, errors: [] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(DrawerHarness));

    act(() => {
      (screen.getByTestId("import-tab-photo") as HTMLButtonElement).click();
    });

    const file = new File(["fake-png-bytes"], "question.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("import-photo-input"), {
      target: { files: [file] },
    });
    act(() => {
      (screen.getByTestId("import-photo-upload") as HTMLButtonElement).click();
    });

    // Preview stage: extracted content shown, nothing imported yet.
    await waitFor(() =>
      expect(screen.getByTestId("import-ocr-preview")).toBeInTheDocument()
    );
    expect(screen.getByTestId("ocr-domain").textContent).toContain("同义词");
    expect(screen.getByTestId("ocr-prompt").textContent).toBe("lucid");
    expect(screen.getByTestId("ocr-choices").textContent).toContain("clear（答案）");
    expect(
      fetchMock.mock.calls.every(
        (call) => !String(call[0]).includes("/api/prep/import/batch")
      )
    ).toBe(true);

    // The upload used multipart with the child bound.
    const ocrCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("photo-ocr")
    )!;
    expect((ocrCall[1] as RequestInit).body).toBeInstanceOf(FormData);

    act(() => {
      (screen.getByTestId("import-ocr-confirm") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("import-success")).toBeInTheDocument()
    );
    expect(screen.getByTestId("import-success").textContent).toBe("已导入 1 条。");

    const confirmCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/prep/import/batch")
    )!;
    const body = JSON.parse(String((confirmCall[1] as RequestInit).body));
    expect(body).toEqual({
      childId: CHILD,
      source: "photo_ocr",
      items: [OCR_PREVIEW.preview.fields],
      previewToken: "token-abc",
    });
    // After a successful import the preview is gone and the picker reset.
    expect(screen.queryByTestId("import-ocr-preview")).not.toBeInTheDocument();
  });

  it("an unsupported file type (415) is shown explicitly, never as success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(
            { error: "unsupported-format: PDF files are not supported; upload a photo or screenshot of one question" },
            415
          )
        )
      )
    );
    render(createElement(DrawerHarness));
    act(() => {
      (screen.getByTestId("import-tab-photo") as HTMLButtonElement).click();
    });

    const file = new File(["fake-pdf"], "worksheet.pdf", { type: "application/pdf" });
    fireEvent.change(screen.getByTestId("import-photo-input"), {
      target: { files: [file] },
    });
    act(() => {
      (screen.getByTestId("import-photo-upload") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("import-error")).toBeInTheDocument());
    expect(screen.getByTestId("import-error").textContent).toContain("不支持的文件格式");
    expect(screen.queryByTestId("import-ocr-preview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("import-success")).not.toBeInTheDocument();
  });

  it("an expired preview token clears the preview and asks for a re-scan", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (String(url).includes("photo-ocr")) {
        return Promise.resolve(jsonResponse(OCR_PREVIEW));
      }
      if (String(url).includes("batch")) {
        return Promise.resolve(jsonResponse({ error: "preview token expired" }, 401));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(DrawerHarness));
    act(() => {
      (screen.getByTestId("import-tab-photo") as HTMLButtonElement).click();
    });
    fireEvent.change(screen.getByTestId("import-photo-input"), {
      target: { files: [new File(["x"], "q.png", { type: "image/png" })] },
    });
    act(() => {
      (screen.getByTestId("import-photo-upload") as HTMLButtonElement).click();
    });
    await waitFor(() =>
      expect(screen.getByTestId("import-ocr-preview")).toBeInTheDocument()
    );

    act(() => {
      (screen.getByTestId("import-ocr-confirm") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("import-error")).toBeInTheDocument());
    expect(screen.getByTestId("import-error").textContent).toContain(
      "识别预览已过期或无效，请重新上传照片识别。"
    );
    expect(screen.queryByTestId("import-ocr-preview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("import-success")).not.toBeInTheDocument();
  });

  it("reopening the drawer resets stale results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ inserted: 1, errors: [] })))
    );
    render(createElement(DrawerHarness));
    fireEvent.change(screen.getByTestId("import-csv-input"), {
      target: { value: "word,abate,to lessen" },
    });
    act(() => {
      (screen.getByTestId("import-csv-submit") as HTMLButtonElement).click();
    });
    await waitFor(() =>
      expect(screen.getByTestId("import-success")).toBeInTheDocument()
    );

    // Close via Escape (the Modal's own close path) and reopen.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("prep-import-drawer")).not.toBeInTheDocument();
    act(() => {
      (screen.getByTestId("reopen-drawer") as HTMLButtonElement).click();
    });
    expect(screen.getByTestId("prep-import-drawer")).toBeInTheDocument();
    expect(screen.queryByTestId("import-success")).not.toBeInTheDocument();
    expect((screen.getByTestId("import-csv-input") as HTMLTextAreaElement).value).toBe("");
  });
});
