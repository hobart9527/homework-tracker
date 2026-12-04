import { createElement } from "react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Parent score-band dashboard (SCEN-BAND-12/13) and the child-facing
 * non-exposure check. The parent panel renders the estimate label, band,
 * confidence and sample size, and shows an explicit insufficient state. No
 * child Prep page or child API imports the score-band module.
 */

import { PrepInsightsPanel } from "@/components/parent/PrepInsightsPanel";
import type { ParentPrepInsights, ParentScoreBand, ScoreBandSection } from "@/components/parent/prepParentClient";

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
  questionTypes: { readingScope: "exam_passages", rows: [], unclassified: 0 },
  quantitative: { rows: [], unclassified: 0 },
  listening: { correct: 0, incorrect: 0, skipped: 0, accuracy: null, rows: [], unclassified: 0 },
  writing: { submissions: 0, graded: 0, latestRubric: null, latestSubmissionId: null, latestGradedAt: null },
  toeflWriting: { submissions: 0, graded: 0, latestRubric: null, latestSubmissionId: null, latestGradedAt: null },
  toeflSpeaking: { submissions: 0, graded: 0, latestRubric: null, latestSubmissionId: null, latestGradedAt: null },
  vocabulary: {
    tier: "tier_2",
    masteredIntervalDays: 21,
    total: 0,
    mastered: 0,
    learning: 0,
    new: 0,
    masteryRate: null,
    series: [],
    method: "current_srs_state_replay",
  },
  wpm: { series: [], status: "unavailable", reason: "reading_duration_not_recorded" },
  skipGuess: {
    attempts: 0,
    skipped: 0,
    flaggedGuesses: 0,
    flaggedCorrect: 0,
    flaggedIncorrect: 0,
    skipNetPoints: 0,
    guessNetPoints: 0,
    guessMinusSkip: 0,
    guessAccuracy: null,
    answeredAccuracy: null,
  },
};

function estimated(low: number, high: number, confidence: "low" | "medium" | "high", sampleSize: number): ScoreBandSection {
  return {
    status: "estimated",
    band: { low, high },
    confidence,
    sampleSize,
    method: "accuracy_heuristic_v1",
  };
}

const BAND: ParentScoreBand = {
  childId: CHILD,
  generatedAt: "2026-12-04T12:00:00.000Z",
  windowDays: 90,
  windowStart: "2026-09-06",
  truncated: false,
  official: false,
  method: "accuracy_heuristic_v1",
  note: "估算区间来自最近 90 天的练习记录，仅供参考，不是官方分数。",
  ssat: {
    sections: {
      verbal: estimated(610, 670, "medium", 20),
      quantitative: estimated(680, 710, "high", 30),
      reading: { status: "insufficient_data", sampleSize: 3, reason: "fewer_than_five_answers" },
    },
    total: estimated(1920, 2070, "low", 55),
  },
  toefl: {
    sections: {
      reading: estimated(21, 27, "low", 5),
      listening: estimated(18, 24, "medium", 14),
      writing: estimated(21, 27, "medium", 3),
      speaking: { status: "insufficient_data", sampleSize: 0, reason: "no_graded_rubric" },
    },
    total: estimated(80, 104, "low", 23),
  },
};

function stubFetch(band: ParentScoreBand = BAND) {
  const fetchMock = vi.fn((url: string) => {
    if (String(url).includes("/api/prep/score-band")) {
      return Promise.resolve(jsonResponse(band));
    }
    return Promise.resolve(jsonResponse(INSIGHTS));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderPanel() {
  return render(createElement(PrepInsightsPanel, { childId: CHILD, childName: "小明" }));
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PrepInsightsPanel — score-band card (SCEN-BAND-13)", () => {
  it("shows the estimate label, ranges, confidence and sample size", async () => {
    stubFetch();
    renderPanel();

    await waitFor(() =>
      expect(screen.getByTestId("insights-score-band")).toBeInTheDocument()
    );
    await waitFor(() =>
      expect(screen.getByTestId("score-band-ssat-verbal").getAttribute("data-status")).toBe("estimated")
    );

    // The explicit non-official label is always present.
    expect(screen.getByTestId("score-band-estimate-label").textContent).toContain("非官方分数");

    const verbal = screen.getByTestId("score-band-ssat-verbal");
    expect(verbal.textContent).toContain("610–670");
    expect(verbal.textContent).toContain("置信度 中");
    expect(verbal.textContent).toContain("样本 20");

    expect(screen.getByTestId("score-band-ssat-quantitative").textContent).toContain("680–710");
    expect(screen.getByTestId("score-band-ssat-total").textContent).toContain("1920–2070");
    expect(screen.getByTestId("score-band-toefl-writing").textContent).toContain("21–27");
    expect(screen.getByTestId("score-band-toefl-total").textContent).toContain("80–104");

    // The method name travels with the estimate.
    expect(screen.getByTestId("score-band-method").textContent).toContain("accuracy_heuristic_v1");
  });

  it("renders an explicit insufficient state instead of a zero or midpoint band", async () => {
    stubFetch();
    renderPanel();

    await waitFor(() =>
      expect(screen.getByTestId("score-band-ssat-reading").getAttribute("data-status")).toBe(
        "insufficient_data"
      )
    );
    const reading = screen.getByTestId("score-band-ssat-reading");
    expect(reading.textContent).toContain("数据不足（已答 3 题）");
    expect(reading.textContent).not.toMatch(/\d+–\d+/);

    const speaking = screen.getByTestId("score-band-toefl-speaking");
    expect(speaking.textContent).toContain("数据不足（已评分 0 份）");
    expect(speaking.textContent).not.toMatch(/\d+–\d+/);
  });

  it("a malformed score-band payload renders no band values", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          String(url).includes("/api/prep/score-band")
            ? jsonResponse({ bogus: true })
            : jsonResponse(INSIGHTS)
        )
      )
    );
    renderPanel();
    await waitFor(() => expect(screen.getByTestId("score-band-error")).toBeInTheDocument());
    expect(screen.queryByTestId("score-band-ssat-verbal")).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// SCEN-BAND-12: no child-facing exposure
// ---------------------------------------------------------------------------

function sourceFilesUnder(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFilesUnder(path));
    else if (/\.(?:ts|tsx)$/.test(entry)) files.push(path);
  }
  return files;
}

describe("child Prep surfaces never touch the score band (SCEN-BAND-12)", () => {
  const roots = [
    resolve(process.cwd(), "src/app/[locale]/(prep)"),
    resolve(process.cwd(), "src/components/prep"),
  ];

  it("no child page or child component imports or calls the score-band module", () => {
    const offenders: string[] = [];
    for (const root of roots) {
      for (const file of sourceFilesUnder(root)) {
        const source = readFileSync(file, "utf8");
        if (/score-band|scoreBand|ParentScoreBand/.test(source)) {
          offenders.push(file.replace(process.cwd(), ""));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the only score-band route is the parent-only API route", () => {
    const apiRoot = resolve(process.cwd(), "src/app/api/prep");
    const routes = sourceFilesUnder(apiRoot)
      .filter((file) => file.endsWith("route.ts"))
      .filter((file) => file.replace(process.cwd(), "").includes("/src/app/api/prep/score-band/"))
      .map((file) => file.replace(process.cwd(), ""));
    expect(routes).toEqual(["/src/app/api/prep/score-band/route.ts"]);
  });
});
