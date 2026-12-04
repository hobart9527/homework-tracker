import { createElement } from "react";
import { render, screen, waitFor, within, act } from "@testing-library/react";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Prep-specific translation dictionary (overrides the setup-file mock for
// this file — test-level vi.mock wins). `t` is hoisted so its identity is
// stable across renders: components use it in effect deps.
vi.mock("@/hooks/useTranslation", () => {
  const translate = (key: string, vars?: Record<string, unknown>) => {
      const dict: Record<string, string> = {
        "common.loading": "加载中",
        "prep.nav.entry": "备考",
        "prep.home.title": "备考练习",
        "prep.home.subtitle": "Adaptive Daily Mix",
        "prep.home.dailyMix": "每日混练",
        "prep.home.sectionBlock": "周末专项",
        "prep.home.budget": "时间预算：{minutes} 分钟",
        "prep.home.itemsInMix": "共 {count} 项",
        "prep.home.empty": "今天没有待练习的内容，随时可以开始下一次练习。",
        "prep.home.loadError": "练习内容加载失败，请稍后重试。",
        "prep.home.weekendUnavailable": "家长未设置周末专项，练习每日混练即可。",
        "prep.home.kindLabel.vocab_review": "词汇复习",
        "prep.home.kindLabel.mistake_redrill": "错题重练",
        "prep.home.kindLabel.verbal": "语文练习",
        "prep.home.kindLabel.reading": "阅读练习",
        "prep.home.unsupportedKind": "这次混练里没有可以启动的练习：{kinds}暂不支持，请换一个项目再试。",
        "prep.home.partialLaunch": "开始后只练习语文题目；{kinds}暂不支持，不会进入本次练习。",
        "prep.home.kindLabel.quantitative": "数学练习",
        "prep.quantitative.title": "SSAT 数学练习",
        "prep.quantitative.subtitle": "限时逐题训练，不用计算器。",
        "prep.quantitative.start": "开始数学练习",
        "prep.verbal.title": "SSAT 语文练习",
        "prep.verbal.synonymDrill": "同义词速练",
        "prep.verbal.analogyDrill": "类比桥梁训练",
        "prep.verbal.timeLeft": "剩余时间：{seconds} 秒",
        "prep.verbal.timeSpent": "用时：{seconds} 秒",
        "prep.verbal.hintReveal": "显示提示",
        "prep.verbal.hintShown": "词根/词缀：{hint}",
        "prep.verbal.hintUnavailable": "这道题没有可用的词根提示。",
        "prep.verbal.bridgePrompt": "先选出这两个词之间的关系",
        "prep.verbal.bridgeRequired": "请先确定题干的关系桥梁，再选择答案。",
        "prep.verbal.skip": "跳过（0 分）",
        "prep.verbal.flagGuess": "标记为猜测",
        "prep.verbal.flagged": "已标记猜测（答错 -0.25）",
        "prep.verbal.submit": "提交答案",
        "prep.verbal.loadError": "题目加载失败，请稍后重试。",
        "prep.verbal.empty": "暂时没有可练习的题目。",
        "prep.verbal.sessionError": "练习提交失败，请重试。",
        "prep.verbal.accuracy": "正确率：{percent}%",
        "prep.verbal.netScore":
          "净得分：{net}（答对 {correct}，答错 {incorrect}，跳过 {skipped}）",
        "prep.verbal.timing": "本题用时 {seconds} 秒",
        "prep.verbal.backHome": "返回",
        "prep.checkin.label": "今日打卡",
        "prep.checkin.created": "打卡成功，作业已记录。",
        "prep.checkin.deduped": "今天已经打过卡了。",
        "prep.checkin.skipped": "没有匹配的每日作业，未自动打卡。",
        "prep.checkin.failed": "打卡失败，练习成绩已保存，但作业记录未更新。",
        "prep.checkin.unknown": "打卡状态未知，请稍后查看。",
        "prep.vault.title": "错题本",
        "prep.vault.subtitle": "复习队列",
        "prep.vault.dueNow": "待复习",
        "prep.vault.all": "全部",
        "prep.vault.empty": "错题本是空的，继续保持！",
        "prep.vault.loadError": "错题本加载失败，请稍后重试。",
        "prep.vault.rootCauseLabel": "错因",
        "prep.vault.markMastered": "标记为已掌握",
        "prep.vault.markActive": "恢复复习",
        "prep.vault.updateError": "更新失败，请重试。",
        "prep.vault.reviewAt": "下次复习：{date}",
        "prep.vault.rootCause.unknown_vocab": "词汇不认识",
        "prep.vault.rootCause.bridge_misread": "关系看错",
        "prep.vault.rootCause.inference_gap": "推理不足",
        "prep.vault.rootCause.careless": "粗心",
        "prep.vault.rootCause.pacing_timeout": "超时",
        "prep.vault.rootCause.unclassified": "未分类",
        "prep.vault.status.active": "复习中",
        "prep.vault.status.mastered": "已掌握",
        "prep.vault.domain.verbal_synonym": "同义词",
        "prep.vault.domain.verbal_analogy": "类比",
        "prep.vault.domain.reading": "阅读",
      };
      let text = dict[key] ?? key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
      }
      return text;
  };
  return {
    useTranslation: () => ({ t: translate }),
  };
});

vi.mock("next-intl", async () => ({
  useLocale: () => "zh",
}));

// The setup-file router mock returns a fresh object per call; components list
// `router` in effect deps, so the test needs one stable identity.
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

import PrepVerbalDrill from "@/components/prep/PrepVerbalDrill";
import PrepVaultClient from "@/components/prep/PrepVaultClient";
import PrepHomeClient from "@/components/prep/PrepHomeClient";
import PrepCheckinBanner from "@/components/prep/PrepCheckinBanner";
import {
  PLAN_STORAGE_KEY,
  buildDrillQueue,
  buildQuantitativeQueue,
  decideLaunch,
  fitToBudget,
  readPlan,
} from "@/components/prep/sessionPlan";
import {
  PACING_MAX_SECONDS,
  PACING_MIN_SECONDS,
} from "@/components/prep/usePacingTimer";
import { resolveCheckinStatus } from "@/components/prep/prepClient";
import {
  assembleDailyMix,
  isCandidateEligible,
  type DailyMixCandidate,
} from "@/lib/prep/daily-mix";
import { BRIDGE_TYPES, scoreAttempts } from "@/lib/prep/scoring";

// Route-collision guard (finding 1): the (prep) group adds no URL segment,
// so the pages must live at (prep)/prep/** to serve /prep/*. The child home
// stays the only page resolving to /[locale].

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CHILD_ENABLED = { id: "child-1", prep_enabled: true, prep_tracks: ["ssat"] };
const CHILD_DISABLED = { id: "child-1", prep_enabled: false, prep_tracks: [] };

const SYNONYM_ITEM = {
  id: "0b7fd340-1111-4111-8111-111111111111",
  source_type: "ai_generated",
  item_type: "synonym",
  difficulty_level: "ssat_middle",
  stem: "lucid",
  bridge_type: null,
  bridge_sentence: null,
  options: ["clear", "muddy", "rapid", "hidden", "fragile"],
  vocab_tier: "tier_2",
  status: "published",
  parent_id: null,
};

const ANALOGY_ITEM = {
  id: "0b7fd340-2222-4222-8222-222222222222",
  source_type: "ai_generated",
  item_type: "analogy",
  difficulty_level: "ssat_middle",
  stem: "parched is to drought",
  bridge_type: "cause-effect",
  bridge_sentence: "A drought makes things parched.",
  options: ["soaked : flood", "frozen : chill", "loud : silence", "tiny : giant", "calm : storm"],
  vocab_tier: "tier_2",
  status: "published",
  parent_id: null,
};

/** More published synonyms, so a queue can hold several distinct items. */
function synonymItem(tail: string, stem: string) {
  return { ...SYNONYM_ITEM, id: `0b7fd340-${tail}`, stem };
}

const MIX_ITEMS = [
  { kind: "vocab_review", refId: "card-1", estimatedMinutes: 1 },
  { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
  { kind: "verbal", refId: "v-1", estimatedMinutes: 3 },
];

const MIX_RESPONSE = {
  mode: "daily_mix",
  budgetMinutes: 30,
  totalMinutes: 6,
  items: MIX_ITEMS,
};

const VAULT_ENTRIES = [
  {
    id: "mk-1",
    child_id: "child-1",
    domain: "verbal_synonym",
    item_ref_id: null,
    custom_snapshot: null,
    root_cause: "unknown_vocab",
    status: "active",
    next_review_at: "2026-01-01T00:00:00.000Z", // past → due
    review_streak: 0,
    source: "auto_drill",
    created_at: "2025-12-20T00:00:00.000Z",
  },
  {
    id: "mk-2",
    child_id: "child-1",
    domain: "reading",
    item_ref_id: null,
    custom_snapshot: null,
    root_cause: "careless",
    status: "mastered",
    next_review_at: "2026-01-02T00:00:00.000Z", // past but mastered → never due
    review_streak: 3,
    source: "auto_drill",
    created_at: "2025-12-20T00:00:00.000Z",
  },
];

// Child-supabase client: children row + auth only; every HTTP call goes
// through fetch, which each test stubs.
function makeSupabaseClient(childRow: Record<string, unknown> | null) {
  return {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { user: { id: "child-1" } } },
      }),
    },
    from: vi.fn((table: string) => {
      if (table === "children") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          single: vi.fn().mockResolvedValue({ data: childRow, error: null }),
        };
        return builder;
      }
      return { select: () => ({ eq: vi.fn() }) };
    }),
    rpc: vi.fn().mockResolvedValue({
      data: { id: "session-9", child_id: "child-1", session_mode: "daily_mix", prep_track: "ssat", started_at: "2026-12-04T00:00:00Z", completed_at: null, duration_seconds: null, items_completed: 0, checkin_status: null, check_in_id: null },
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

const COMPLETION_BASE = {
  status: "completed",
  sessionId: "session-9",
  rawScore: 1,
  netScore: 0.75,
  correct: 1,
  incorrect: 1,
  skipped: 0,
  attempts: 2,
  vocabApplied: 0,
  // Per-attempt review array (073, PREP5-1): server-sent after grading only.
  items: [
    {
      itemRefId: "0b7fd340-1111-4111-8111-111111111111",
      domain: "verbal_synonym",
      isCorrect: true,
      actionState: "answered",
      explanation: "lucid comes from lux (light)",
    },
  ],
};

// Predicted/scaled/percentile score patterns that must never appear in
// child-facing rendered text.
const FORBIDDEN_SCORE_PATTERNS = [
  /\b\d{3,4}\s*(SSAT|scaled)\b/i,
  /\bSSAT\s*(scaled|percentile)\b/i,
  /\bscaled\s*score\b/i,
  /\bpercentile\b/i,
  /\bprojected\s*(score|test)\b/i,
  /\bpredicted\b/i,
];

function expectNoForbiddenScoreText(container: HTMLElement) {
  const text = container.textContent ?? "";
  for (const pattern of FORBIDDEN_SCORE_PATTERNS) {
    expect(text).not.toMatch(pattern);
  }
}

beforeEach(() => {
  createClientMock.mockReset();
  createClientMock.mockImplementation(() => makeSupabaseClient(CHILD_ENABLED));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // A plan left by a launcher test must not reach the next drill.
  window.sessionStorage.removeItem(PLAN_STORAGE_KEY);
});

/**
 * Renders /prep under the router context that next/link reads in the app.
 * A launch that navigates asks that router to push its target; a cancelled
 * click never reaches it.
 */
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

// ---------------------------------------------------------------------------
// /prep home — mix rendering, mode, budget
// ---------------------------------------------------------------------------

describe("Prep home (/prep)", () => {
  it("renders the daily mix items, budget, and mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse(MIX_RESPONSE)
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(createElement(PrepHomeClient));

    await waitFor(() =>
      expect(screen.getByText("备考练习")).toBeInTheDocument()
    );
    await waitFor(() => {
      expect(screen.getByText("词汇复习")).toBeInTheDocument();
      expect(screen.getByText("错题重练")).toBeInTheDocument();
      expect(screen.getByText("语文练习")).toBeInTheDocument();
    });
    expect(screen.getByText("时间预算：30 分钟")).toBeInTheDocument();
    // Weekday lines carry their position and kind in returned order too.
    expect(
      screen.getAllByTestId("mix-queue-row").map((row) => [row.getAttribute("data-position"), row.getAttribute("data-kind")])
    ).toEqual([["1", "vocab_review"], ["2", "mistake_redrill"], ["3", "verbal"]]);
    expectNoForbiddenScoreText(container);
  });

  it("shows the empty state when the mix has no items", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse({ ...MIX_RESPONSE, items: [] })
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(createElement(PrepHomeClient));
    await waitFor(() =>
      expect(screen.getByText("今天没有待练习的内容，随时可以开始下一次练习。")).toBeInTheDocument()
    );
    expectNoForbiddenScoreText(container);
  });

  it("shows the load error state when the daily-mix request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ error: "boom" }, 500)))
    );

    const { container } = render(createElement(PrepHomeClient));
    await waitFor(() =>
      expect(screen.getByText("练习内容加载失败，请稍后重试。")).toBeInTheDocument()
    );
    expectNoForbiddenScoreText(container);
  });

  it("track filtering keeps off-track content out of eligibility (SCEN-SESS-02)", () => {
    const context = { tracks: ["ssat"], householdParentId: "parent-1" };
    const toeflCandidate: DailyMixCandidate = {
      kind: "reading",
      refId: "q-toefl",
      estimatedMinutes: 5,
      track: "toefl",
      status: "published",
      parentId: null,
    };
    expect(isCandidateEligible(toeflCandidate, context)).toBe(false);
    expect(
      isCandidateEligible({ ...toeflCandidate, track: "ssat" }, context)
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Verbal drill — pacing timer
// ---------------------------------------------------------------------------

describe("Verbal pacing timer (SCEN-VERB-01)", () => {
  it("band constants sit inside the 20–30 second requirement", () => {
    expect(PACING_MIN_SECONDS).toBeGreaterThanOrEqual(20);
    expect(PACING_MAX_SECONDS).toBeLessThanOrEqual(30);
    expect(PACING_MAX_SECONDS).toBeGreaterThan(PACING_MIN_SECONDS);
  });

  it("counts down inside the band and records the spent time", async () => {
    // Fake timers go in BEFORE mount: flipping them after the hook started its
    // interval freezes Date.now() math against the simulated clock.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "synonym" })
    );

    // Poll with fake-timer advances (waitFor's real-interval polling never
    // fires under fake timers): the async load resolves, phase flips to
    // "drill", and the timer mounts at the band top.
    await act(async () => {
      for (let i = 0; i < 200; i++) {
        await vi.advanceTimersByTimeAsync(50);
        if (screen.queryByTestId("pacing-timer")) break;
      }
    });
    const timer = screen.getByTestId("pacing-timer");
    const initial = Number(timer.getAttribute("data-pacing-seconds"));
    expect(initial).toBeLessThanOrEqual(PACING_MAX_SECONDS);
    expect(initial).toBeGreaterThan(PACING_MIN_SECONDS);

    // 25 simulated seconds later the countdown sits in the low band.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    const mid = Number(
      screen.getByTestId("pacing-timer").getAttribute("data-pacing-seconds")
    );
    expect(mid).toBeGreaterThanOrEqual(0);
    expect(mid).toBeLessThanOrEqual(PACING_MAX_SECONDS - 20);

    // Submit; the recorded timeSpentMs reflects the simulated wall clock.
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("feedback-accuracy")).toBeInTheDocument();
    const completionCall = (fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const answersBody = (completionCall[1] as RequestInit).body;
    const parsed = JSON.parse(String(answersBody));
    expect(parsed.durationSeconds).toBeGreaterThanOrEqual(20);
    expect(parsed.answers[0].timeSpentMs).toBeGreaterThanOrEqual(20_000);
    expectNoForbiddenScoreText(container);
  });

  it("timer text remains live under reduced motion (no animation classes on the timer)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "synonym" })
    );
    await waitFor(() => expect(screen.getByTestId("pacing-timer")).toBeInTheDocument());

    // The timer element itself carries no animation utility: text updates are
    // not motion, and prefers-reduced-motion disables nothing essential here.
    const timer = screen.getByTestId("pacing-timer");
    expect(timer.className).not.toMatch(/animate-/);
    expectNoForbiddenScoreText(container);
  });
});

// ---------------------------------------------------------------------------
// Verbal drill — hint / bridge / skip / flag
// ---------------------------------------------------------------------------

describe("Verbal hint (SCEN-VERB-02)", () => {
  it("reveals root/affix morphology and never the correct answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/api/prep/verbal")) {
          return Promise.resolve(jsonResponse({ items: [SYNONYM_ITEM] }));
        }
        if (url.includes("/api/reading/dictionary")) {
          return Promise.resolve(
            jsonResponse({
              word: "lucid",
              language: "en",
              found: true,
              rootsAffixes: {
                roots: ["luc (light)"],
                prefixes: [],
                suffixes: ["-id"],
              },
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "synonym" })
    );
    await waitFor(() => expect(screen.getByTestId("hint-reveal")).toBeInTheDocument());

    act(() => {
      (screen.getByTestId("hint-reveal") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("hint-shown")).toBeInTheDocument());
    const hintText = screen.getByTestId("hint-shown").textContent ?? "";
    expect(hintText).toContain("luc (light)");
    // The hint shows morphology, not the stored answer key.
    expect(hintText).not.toContain("clear");
    expectNoForbiddenScoreText(container);
  });

  it("renders the explicit missing-hint state when the dictionary has no morphology", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/api/prep/verbal")) {
          return Promise.resolve(jsonResponse({ items: [SYNONYM_ITEM] }));
        }
        if (url.includes("/api/reading/dictionary")) {
          return Promise.resolve(
            jsonResponse({ word: "lucid", language: "en", found: true })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("hint-reveal")).toBeInTheDocument());
    act(() => {
      (screen.getByTestId("hint-reveal") as HTMLButtonElement).click();
    });
    await waitFor(() => expect(screen.getByTestId("hint-missing")).toBeInTheDocument());
  });
});

describe("Analogy bridge gate (SCEN-VERB-03)", () => {
  it("options are disabled until a bridge is recorded, then selectable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [ANALOGY_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    // Bridge POST acknowledgement (finding 3).
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        url.includes("/api/prep/verbal") && init?.method === "POST"
          ? jsonResponse({ recorded: { itemRefId: ANALOGY_ITEM.id, bridgeType: BRIDGE_TYPES[3] } })
          : url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [ANALOGY_ITEM] })
            : jsonResponse({}, 404)
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "analogy" })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );

    // Locked: every option disabled, gate message visible.
    for (const option of screen.getAllByTestId("answer-option")) {
      expect(option).toBeDisabled();
    }
    expect(screen.getByTestId("bridge-gate-message")).toBeInTheDocument();

    // Record the bridge: one supported type; options unlock only after the
    // server acknowledges the POST.
    act(() => {
      (screen.getByTestId(`bridge-${BRIDGE_TYPES[3]}`) as HTMLButtonElement).click();
    });

    await waitFor(() => {
      for (const option of screen.getAllByTestId("answer-option")) {
        expect(option).not.toBeDisabled();
      }
    });
    expect(screen.queryByTestId("bridge-gate-message")).not.toBeInTheDocument();
    expectNoForbiddenScoreText(container);
  });

  it("synonym drill has no bridge gate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );
    for (const option of screen.getAllByTestId("answer-option")) {
      expect(option).not.toBeDisabled();
    }
  });
});

describe("Skip and Guessing Flag (SCEN-VERB-05 / SCEN-VERB-06)", () => {
  function stubDrill(items: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );
  }

  it("Skip submits a zero-point attempt: null answer, skipped action state", async () => {
    stubDrill([SYNONYM_ITEM]);
    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("skip-button")).toBeInTheDocument());

    act(() => {
      (screen.getByTestId("skip-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("feedback-accuracy")).toBeInTheDocument()
    );
    const completionCall = (fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const answersBody = (completionCall[1] as RequestInit).body;
    const parsed = JSON.parse(String(answersBody));
    expect(parsed.answers).toHaveLength(1);
    expect(parsed.answers[0].actionState).toBe("skipped");
    expect(parsed.answers[0].selectedAnswer).toBeNull();

    // Skip contributes zero: 1 skipped attempt grades to 0 net.
    const graded = scoreAttempts([{ isCorrect: false, actionState: "skipped" }]);
    expect(graded.netScore).toBe(0);
  });

  it("Flag Guess is visible and toggles the attempt action state", async () => {
    stubDrill([SYNONYM_ITEM]);
    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("flag-guess")).toBeInTheDocument());

    const flag = screen.getByTestId("flag-guess");
    expect(flag.getAttribute("data-flag-guess")).toBe("false");
    act(() => {
      (flag as HTMLButtonElement).click();
    });
    expect(screen.getByTestId("flag-guess").getAttribute("data-flag-guess")).toBe("true");

    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("feedback-accuracy")).toBeInTheDocument()
    );
    const completionCall = (fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const answersBody = (completionCall[1] as RequestInit).body;
    const parsed = JSON.parse(String(answersBody));
    expect(parsed.answers[0].actionState).toBe("flagged_guess");

    // A wrong flagged guess takes the -0.25 penalty.
    const graded = scoreAttempts([{ isCorrect: false, actionState: "flagged_guess" }]);
    expect(graded.netScore).toBe(-0.25);
  });
});

// ---------------------------------------------------------------------------
// Feedback — process metrics, no predicted score
// ---------------------------------------------------------------------------

describe("Process feedback (SCEN-VERB-12 / SCEN-SESS-12)", () => {
  it("shows accuracy, net score, and timing without any predicted score pattern", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "synonym" })
    );
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("feedback-net-score")).toBeInTheDocument()
    );
    expect(screen.getByTestId("feedback-net-score").textContent).toContain("0.75");
    expectNoForbiddenScoreText(container);
  });
});

// ---------------------------------------------------------------------------
// Check-in honesty — all four states + unknown
// ---------------------------------------------------------------------------

describe("Honest check-in matrix (SCEN-SESS-12 harness)", () => {
  const CASES = [
    { status: "created", text: "打卡成功，作业已记录。" },
    { status: "deduped", text: "今天已经打过卡了。" },
    { status: "skipped", text: "没有匹配的每日作业，未自动打卡。" },
    { status: "failed", text: "打卡失败，练习成绩已保存，但作业记录未更新。" },
  ] as const;

  it.each(CASES)("renders $status distinctly and honestly", ({ status, text }) => {
    const { container } = render(
      createElement(PrepCheckinBanner, { status })
    );
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("data-checkin-status")).toBe(status);
    expect(banner.textContent).toContain(text);

    // failed is never styled as the success tone (forest).
    if (status === "failed") {
      expect(banner.className).not.toContain("bg-forest-50");
      expect(container.textContent).toContain("打卡失败");
    }
  });

  it("renders a missing/unknown status as unknown, never as success", () => {
    render(createElement(PrepCheckinBanner, { status: "unknown" }));
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("data-checkin-status")).toBe("unknown");
    expect(banner.textContent).not.toContain("打卡成功");
  });

  it("resolveCheckinStatus maps a missing check-in object to unknown", () => {
    expect(
      resolveCheckinStatus({ ...COMPLETION_BASE, checkin: null })
    ).toBe("unknown");
    expect(
      resolveCheckinStatus({ ...COMPLETION_BASE, checkin: { status: "failed", homework_id: null } })
    ).toBe("failed");
  });

  it("the drill feedback surface shows the server-reported failed state verbatim", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse({
                  ...COMPLETION_BASE,
                  checkin: { status: "failed", reason: "write error", homework_id: "hw-1" },
                })
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("data-checkin-status")).toBe("failed")
    );
    expect(screen.getByRole("status").textContent).toContain("打卡失败");
  });

  it("an already_completed replay (checkin: null) shows unknown, not success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse({ ...COMPLETION_BASE, status: "already_completed", checkin: null })
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("data-checkin-status")).toBe("unknown")
    );
  });
});

// ---------------------------------------------------------------------------
// Mistake Vault
// ---------------------------------------------------------------------------

describe("Mistake Vault (/prep/vault)", () => {
  it("lists entries with root-cause tags and the due queue excludes mastered rows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/mistakes")
            ? jsonResponse({ entries: VAULT_ENTRIES })
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(createElement(PrepVaultClient));
    // Initial filter is "due": mk-1 (active, past review) shows; mk-2 is
    // mastered and must never re-enter the queue.
    await waitFor(() => expect(screen.getAllByTestId("vault-entry")).toHaveLength(1));

    const dueTab = screen.getByTestId("vault-filter-due");
    expect((dueTab as HTMLButtonElement).getAttribute("aria-selected")).toBe("true");
    let entries = screen.getAllByTestId("vault-entry");
    expect(entries).toHaveLength(1);
    expect(entries[0].getAttribute("data-root-cause")).toBe("unknown_vocab");

    act(() => {
      (screen.getByTestId("vault-filter-all") as HTMLButtonElement).click();
    });
    await waitFor(() => expect(screen.getAllByTestId("vault-entry")).toHaveLength(2));
    entries = screen.getAllByTestId("vault-entry");
    expect(entries[1].getAttribute("data-status")).toBe("mastered");
    expectNoForbiddenScoreText(container);
  });

  it("sends the PATCH reclassification and applies the server response", async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        url.includes("/api/prep/mistakes")
          ? jsonResponse({ entries: VAULT_ENTRIES })
          : jsonResponse({}, 404)
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(PrepVaultClient));
    await waitFor(() => expect(screen.getAllByTestId("vault-entry")).toHaveLength(1));

    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === "PATCH"
          ? jsonResponse({ mistake: { ...VAULT_ENTRIES[0], status: "mastered" } })
          : jsonResponse({ entries: VAULT_ENTRIES })
      )
    );

    act(() => {
      (
        screen.getByTestId(`vault-toggle-${VAULT_ENTRIES[0].id}`) as HTMLButtonElement
      ).click();
    });

    const patchCall = fetchMock.mock.calls.find(
      (call) => typeof call[1] === "object" && call[1]?.method === "PATCH"
    );
    expect(patchCall).toBeDefined();
    const patchBody = JSON.parse(String(patchCall![1].body));
    expect(patchBody.mistakeId).toBe("mk-1");
    expect(patchBody.status).toBe("mastered");
  });

  it("renders the vault empty state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/mistakes")
            ? jsonResponse({ entries: [] })
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(createElement(PrepVaultClient));
    await waitFor(() => expect(screen.getByText("错题本是空的，继续保持！")).toBeInTheDocument());
    expectNoForbiddenScoreText(container);
  });
});

// ---------------------------------------------------------------------------
// Accessibility invariants
// ---------------------------------------------------------------------------

describe("Accessibility invariants", () => {
  it("interactive drill controls keep ≥44pt touch targets", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [ANALOGY_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "analogy" })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );

    const targets = [
      ...screen.getAllByTestId("answer-option"),
      ...BRIDGE_TYPES.map((bridge) => screen.getByTestId(`bridge-${bridge}`)),
      screen.getByTestId("hint-reveal"),
      screen.getByTestId("flag-guess"),
      screen.getByTestId("skip-button"),
      screen.getByTestId("submit-button"),
    ];
    for (const element of targets) {
      expect(element.className).toMatch(/min-h-\[44px\]|min-h-\[48px\]/);
    }
    expectNoForbiddenScoreText(container);
  });

  it("interactive controls are keyboard focusable with visible focus styles", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());

    for (const testId of ["hint-reveal", "flag-guess", "skip-button", "submit-button"]) {
      const element = screen.getByTestId(testId);
      expect(element.tagName).toBe("BUTTON");
      // The visible-focus rule: every control carries an outline token.
      expect(element.className).toMatch(/focus-visible:outline/);
    }
  });
});

// ---------------------------------------------------------------------------
// Finding 1: route collision — (prep) pages resolve to /prep/*
// ---------------------------------------------------------------------------

describe("Route layout (finding 1)", () => {
  const { existsSync, readdirSync } = require("node:fs") as typeof import("node:fs");
  const { resolve } = require("node:path") as typeof import("node:path");

  const prepDir = resolve(process.cwd(), "src/app/[locale]/(prep)");

  it("prep entry pages live under (prep)/prep/ so they serve /prep/* URLs", () => {
    for (const rel of [
      "prep/page.tsx",
      "prep/layout.tsx",
      "prep/verbal/page.tsx",
      "prep/analogy/page.tsx",
      "prep/vault/page.tsx",
    ]) {
      expect(existsSync(resolve(prepDir, rel)), `missing ${rel}`).toBe(true);
    }
    // The group root has no page.tsx — otherwise it would collide with
    // (child)/page.tsx for the / URL.
    expect(existsSync(resolve(prepDir, "page.tsx"))).toBe(false);
    // The child home remains the / route.
    expect(existsSync(resolve(process.cwd(), "src/app/[locale]/(child)/page.tsx"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Finding 2: timer resets between items
// ---------------------------------------------------------------------------

describe("Timer reset between items (finding 2)", () => {
  function stubTwoItemDrill() {
    // Standalone synonym listing, as the route returns it for itemType=synonym.
    const SECOND_SYNONYM = synonymItem("3333-4333-8333-333333333333", "vivid");
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM, SECOND_SYNONYM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );
  }

  it("item 2 starts at the band top after item 1 consumed most of the band", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z"));
    stubTwoItemDrill();

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));

    // Wait for the drill phase with fake-timer polling.
    await act(async () => {
      for (let i = 0; i < 200; i++) {
        await vi.advanceTimersByTimeAsync(50);
        if (screen.queryByTestId("pacing-timer")) break;
      }
    });
    expect(screen.getByTestId("pacing-timer")).toBeInTheDocument();

    // Item 1 consumes 28 of the 30 band seconds.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(28_000);
    });
    const before = Number(
      screen.getByTestId("pacing-timer").getAttribute("data-pacing-seconds")
    );
    expect(before).toBeLessThanOrEqual(2);

    // Skip item 1 → item 2 mounts.
    act(() => {
      (screen.getByTestId("skip-button") as HTMLButtonElement).click();
    });

    // Item 2 starts at the band top, not partially expired.
    const after = Number(
      screen.getByTestId("pacing-timer").getAttribute("data-pacing-seconds")
    );
    expect(after).toBeGreaterThan(PACING_MIN_SECONDS);
    expect(after).toBeLessThanOrEqual(PACING_MAX_SECONDS);

    // Item 2 records its own time: 5 more seconds on the clock, then submit;
    // the completion payload's per-item time reflects the fresh window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const completionCall = (fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const parsed = JSON.parse(String((completionCall[1] as RequestInit).body));
    expect(parsed.answers).toHaveLength(2);
    // Item 1: ~28s (capped by stop), item 2: ~5s — not 28s + carryover.
    expect(parsed.answers[0].timeSpentMs).toBeGreaterThanOrEqual(27_000);
    expect(parsed.answers[1].timeSpentMs).toBeLessThan(10_000);
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------------------
// Finding 3: analogy bridge reaches the server
// ---------------------------------------------------------------------------

describe("Analogy bridge submission (finding 3)", () => {
  it("POSTs the bridge to /api/prep/verbal and unlocks options only after acknowledgement", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/api/prep/verbal") && init?.method === "POST") {
        return Promise.resolve(jsonResponse({ recorded: { itemRefId: ANALOGY_ITEM.id, bridgeType: "cause-effect" } }));
      }
      if (url.includes("/api/prep/verbal")) {
        return Promise.resolve(jsonResponse({ items: [ANALOGY_ITEM] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(PrepVerbalDrill, { mode: "analogy" }));
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );

    // Locked before the bridge is recorded.
    for (const option of screen.getAllByTestId("answer-option")) {
      expect(option).toBeDisabled();
    }

    // Selecting a bridge fires the POST.
    act(() => {
      (screen.getByTestId("bridge-cause-effect") as HTMLButtonElement).click();
    });

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(
        (call) => String(call[0]).includes("/api/prep/verbal") && call[1]?.method === "POST"
      );
      expect(post).toBeDefined();
    });
    const postCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/verbal") && call[1]?.method === "POST"
    )!;
    const body = JSON.parse(String((postCall[1] as RequestInit).body));
    expect(body).toEqual({
      childId: "child-1",
      itemRefId: ANALOGY_ITEM.id,
      bridgeType: "cause-effect",
    });

    // Unlocked only after the acknowledgement.
    await waitFor(() => {
      for (const option of screen.getAllByTestId("answer-option")) {
        expect(option).not.toBeDisabled();
      }
    });
  });

  it("a failed bridge POST keeps the options locked and surfaces the gate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) =>
        Promise.resolve(
          url.includes("/api/prep/verbal") && init?.method === "POST"
            ? jsonResponse({ error: "bad bridge" }, 400)
            : url.includes("/api/prep/verbal")
              ? jsonResponse({ items: [ANALOGY_ITEM] })
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "analogy" }));
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );

    act(() => {
      (screen.getByTestId("bridge-cause-effect") as HTMLButtonElement).click();
    });

    // Options remain locked after the failed acknowledgement.
    await waitFor(() => {
      expect(screen.getByTestId("bridge-gate-message")).toBeInTheDocument();
    });
    for (const option of screen.getAllByTestId("answer-option")) {
      expect(option).toBeDisabled();
    }
  });
});

// ---------------------------------------------------------------------------
// Finding 4: launchers pass the assembled session
// ---------------------------------------------------------------------------

describe("Launcher hands the mix to the drill (finding 4)", () => {
  it("requests the weekday mix with day=weekday and the weekend block with day=weekend", async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        url.includes("day=weekend")
          ? jsonResponse({ ...MIX_RESPONSE, mode: "section_block", budgetMinutes: 45 })
          : url.includes("/api/prep/daily-mix")
            ? jsonResponse(MIX_RESPONSE)
            : jsonResponse({}, 404)
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"], prep_weekend_minutes: 45 })
    );

    render(createElement(PrepHomeClient));
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes("/api/prep/daily-mix") && u.includes("day=weekday"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/prep/daily-mix") && u.includes("day=weekend"))).toBe(true);
  });

  it("a child without a weekend target never requests day=weekend", async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        url.includes("/api/prep/daily-mix")
          ? jsonResponse(MIX_RESPONSE)
          : jsonResponse({}, 404)
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"], prep_weekend_minutes: null })
    );

    render(createElement(PrepHomeClient));
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes("day=weekend"))).toBe(false);
    expect(screen.queryByTestId("weekend-launch")).not.toBeInTheDocument();
  });

  it.each([
    ["reading-only", [{ kind: "reading", refId: "q-1", estimatedMinutes: 5 }], ["阅读练习"]],
    [
      "vocabulary and mistake re-drill only",
      [
        { kind: "vocab_review", refId: "card-1", estimatedMinutes: 1 },
        { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
      ],
      ["词汇复习", "错题重练"],
    ],
    [
      "a kind the drill does not know",
      [{ kind: "quantitative", refId: "q-9", estimatedMinutes: 5 }],
      ["数学练习"],
    ],
    ["nothing at all", [], []],
  ])(
    "a %s mix does not navigate: the click is cancelled and the gap is named",
    async (_label, items, namedKinds) => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          Promise.resolve(
            url.includes("/api/prep/daily-mix")
              ? jsonResponse({ ...MIX_RESPONSE, items })
              : jsonResponse({}, 404)
          )
        )
      );

      const { router } = renderHome();
      await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());
      const launch = screen.getByTestId("daily-mix-launch");
      expect(launch.getAttribute("data-launchable")).toBe("false");
      expect(launch.getAttribute("aria-disabled")).toBe("true");

      // The unsupported state is explicit before any click: it names every
      // kind that cannot start. An empty mix already says so itself.
      for (const kind of namedKinds) {
        expect(screen.getByRole("alert").textContent ?? "").toContain(kind);
      }
      if (namedKinds.length === 0) {
        expect(
          screen.getByText("今天没有待练习的内容，随时可以开始下一次练习。")
        ).toBeInTheDocument();
      }

      act(() => {
        launch.click();
      });

      // The click is default-prevented, so next/link never asks its router.
      expect(router.push).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
    }
  );

  it("the weekend launcher is cancelled the same way", async () => {
    const readingOnly = {
      ...MIX_RESPONSE,
      mode: "section_block",
      budgetMinutes: 45,
      items: [{ kind: "reading", refId: "q-1", estimatedMinutes: 5 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse(readingOnly)
            : jsonResponse({}, 404)
        )
      )
    );
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"], prep_weekend_minutes: 45 })
    );

    const { router } = renderHome();
    await waitFor(() => expect(screen.getByTestId("weekend-launch")).toBeInTheDocument());
    expect(screen.getByTestId("weekend-launch").getAttribute("data-launchable")).toBe("false");

    act(() => {
      screen.getByTestId("weekend-launch").click();
    });

    expect(router.push).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it("a verbal item that sits past the budget cannot start either", async () => {
    // Budget 3: the reading item crosses it, so the verbal item after it is
    // outside the session and the launch has nothing to run.
    const mix = {
      ...MIX_RESPONSE,
      budgetMinutes: 3,
      items: [
        { kind: "reading", refId: "q-1", estimatedMinutes: 5 },
        { kind: "verbal", refId: SYNONYM_ITEM.id, estimatedMinutes: 1 },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse(mix)
            : jsonResponse({}, 404)
        )
      )
    );

    const { router } = renderHome();
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());

    expect(screen.getByRole("alert").textContent ?? "").toContain("阅读练习");
    act(() => {
      screen.getByTestId("daily-mix-launch").click();
    });

    expect(router.push).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it("launching the daily mix writes the plan: queue, mode, and budget for the drill", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse(MIX_RESPONSE)
            : jsonResponse({}, 404)
        )
      )
    );

    const { router } = renderHome();
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());

    // Control for the cancelled-click assertions: a launchable link is left
    // alone, and next/link then pushes its target.
    expect(screen.getByTestId("daily-mix-launch").getAttribute("data-launchable")).toBe("true");
    act(() => {
      screen.getByTestId("daily-mix-launch").click();
    });

    expect(router.push).toHaveBeenCalledWith("/prep/verbal", { scroll: true });
    expect(readPlan()).toEqual({ mode: "daily_mix", budgetMinutes: 30, items: MIX_ITEMS });
  });

  it("the quantitative launch writes the assembled plan when the mix has quantitative content", async () => {
    const items = [
      { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
      { kind: "quantitative", refId: "q-1", estimatedMinutes: 2 },
      { kind: "verbal", refId: "v-1", estimatedMinutes: 3 },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse({ ...MIX_RESPONSE, items })
            : jsonResponse({}, 404)
        )
      )
    );

    const { router } = renderHome();
    await waitFor(() => expect(screen.getByTestId("quantitative-launch")).toBeInTheDocument());
    const launch = screen.getByTestId("quantitative-launch");
    expect(launch.getAttribute("data-plan")).toBe("true");

    act(() => {
      launch.click();
    });

    expect(router.push).toHaveBeenCalledWith("/prep/quantitative", { scroll: true });
    expect(readPlan()).toEqual({ mode: "daily_mix", budgetMinutes: 30, items });
    // The drill's scheduled refs come straight from that assembled mix.
    expect(buildQuantitativeQueue(readPlan())).toEqual({
      itemIds: ["q-1"],
      mistakeIds: ["m-1"],
    });
  });

  it("a mix that starts with only its verbal items names the kinds left out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/daily-mix")
            ? jsonResponse(MIX_RESPONSE)
            : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepHomeClient));
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());

    // The note is not an error and it is complete: both other kinds are named.
    const notice = screen.getByTestId("launch-partial");
    expect(notice.textContent).toContain("词汇复习");
    expect(notice.textContent).toContain("错题重练");
    expect(notice.textContent).not.toContain("阅读练习");
    expect(screen.queryByRole("alert")).toBeNull();

    act(() => {
      (screen.getByTestId("daily-mix-launch") as HTMLAnchorElement).click();
    });
    expect(readPlan()?.items).toEqual(MIX_ITEMS);
  });

  it("the weekend Section Block lists its queue with a position and a kind on every line, deferred items included", async () => {
    const weekendQueue = [
      { kind: "vocab_review", refId: "card-1", estimatedMinutes: 1 },
      { kind: "verbal", refId: SYNONYM_ITEM.id, estimatedMinutes: 1 },
      { kind: "reading", refId: "q-1", estimatedMinutes: 5 },
      { kind: "mistake_redrill", refId: "m-1", estimatedMinutes: 2 },
      { kind: "vocab_review", refId: "card-2", estimatedMinutes: 1 },
      { kind: "verbal", refId: ANALOGY_ITEM.id, estimatedMinutes: 1 },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("day=weekend")
            ? jsonResponse({ ...MIX_RESPONSE, mode: "section_block", budgetMinutes: 45, totalMinutes: 11, items: weekendQueue })
            : url.includes("/api/prep/daily-mix")
              ? jsonResponse(MIX_RESPONSE)
              : jsonResponse({}, 404)
        )
      )
    );
    createClientMock.mockImplementation(() =>
      makeSupabaseClient({ id: "child-1", prep_enabled: true, prep_tracks: ["ssat"], prep_weekend_minutes: 45 })
    );

    renderHome();
    const block = await screen.findByRole("region", { name: "周末专项" });
    const rows = await within(block).findAllByTestId("mix-queue-row");

    // Returned order, one line per item. The vocabulary review that appears
    // twice keeps both of its positions (PREP5-2).
    expect(
      rows.map((row) => [row.getAttribute("data-position"), row.getAttribute("data-kind")])
    ).toEqual([
      ["1", "vocab_review"],
      ["2", "verbal"],
      ["3", "reading"],
      ["4", "mistake_redrill"],
      ["5", "vocab_review"],
      ["6", "verbal"],
    ]);
    expect(rows.map((row) => row.textContent)).toEqual([
      "1.词汇复习1 min",
      "2.语文练习1 min",
      "3.阅读练习5 min",
      "4.错题重练2 min",
      "5.词汇复习1 min",
      "6.语文练习1 min",
    ]);
    // The queue sits alongside the budget and the launch control.
    expect(within(block).getByText("时间预算：45 分钟")).toBeInTheDocument();
    expect(within(block).getByTestId("weekend-launch").getAttribute("data-launchable")).toBe("true");
  });

  it("the drill consumes exactly the plan's verbal items and starts a section_block session", async () => {
    const planItems = [
      { kind: "verbal" as const, refId: SYNONYM_ITEM.id, estimatedMinutes: 3 },
      { kind: "verbal" as const, refId: "unpublished-item", estimatedMinutes: 3 },
    ];
    window.sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({ mode: "section_block", budgetMinutes: 45, items: planItems })
    );
    // The listing includes an extra synonym item that is NOT in the plan: the
    // plan filter must exclude it.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({
                items: [SYNONYM_ITEM, { ...SYNONYM_ITEM, id: "off-plan-item", stem: "off plan" }],
              })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));

    // Plan's verbal refs: SYNONYM_ITEM is in the plan, off-plan-item is not.
    await waitFor(() => {
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0);
    });
    // Only the plan's items render (the off-plan one is filtered out).
    expect(screen.queryByText("off plan")).not.toBeInTheDocument();

    // startPrepSession dynamically imports the client module and creates its
    // own instance; every mock invocation is tracked on createClientMock.
    await waitFor(() => {
      const calls = createClientMock.mock.results.map((r) => r.value?.rpc).filter(Boolean);
      const called = calls.some((rpc: ReturnType<typeof vi.fn>) =>
        rpc.mock.calls.some(
          (call) =>
            call[0] === "prep_start_session" &&
            JSON.stringify(call[1]) ===
              JSON.stringify({
                p_child_id: "child-1",
                p_session_mode: "section_block",
                p_prep_track: "ssat",
              })
        )
      );
      expect(called).toBe(true);
    });
  });

  it("a launched mix with both verbal types runs them in plan order on the default synonym path", async () => {
    const mixedMix = {
      ...MIX_RESPONSE,
      totalMinutes: 2,
      items: [
        { kind: "verbal", refId: SYNONYM_ITEM.id, estimatedMinutes: 1 },
        { kind: "verbal", refId: ANALOGY_ITEM.id, estimatedMinutes: 1 },
      ],
    };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/api/prep/daily-mix")) {
        return Promise.resolve(jsonResponse(mixedMix));
      }
      if (url.includes("/api/prep/verbal") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({ recorded: { itemRefId: ANALOGY_ITEM.id, bridgeType: "cause-effect" } })
        );
      }
      if (url.includes("/api/prep/verbal")) {
        // Both item types, listed in an order that differs from the plan.
        return Promise.resolve(jsonResponse({ items: [ANALOGY_ITEM, SYNONYM_ITEM] }));
      }
      if (url.includes("/api/prep/sessions/complete")) {
        return Promise.resolve(jsonResponse(COMPLETION_BASE));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Launch from /prep, then open the link's target: the default synonym path.
    const home = renderHome();
    await waitFor(() => expect(screen.getByTestId("daily-mix-launch")).toBeInTheDocument());
    act(() => {
      (screen.getByTestId("daily-mix-launch") as HTMLAnchorElement).click();
    });
    home.unmount();
    render(createElement(PrepVerbalDrill, { mode: "synonym" }));

    // Item 1 is the synonym, as planned, not the analogy the listing put first.
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option").length).toBeGreaterThan(0)
    );
    expect(screen.getByText("lucid")).toBeInTheDocument();
    expect(screen.getByTestId("queue-position").getAttribute("data-queue-length")).toBe("2");
    expect(screen.queryByTestId("bridge-gate-message")).not.toBeInTheDocument();
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    // Item 2 is the analogy, kept in the queue and still bridge-gated here.
    await waitFor(() => expect(screen.getByText("parched is to drought")).toBeInTheDocument());
    expect(screen.getByTestId("bridge-gate-message")).toBeInTheDocument();
    for (const option of screen.getAllByTestId("answer-option")) {
      expect(option).toBeDisabled();
    }
    act(() => {
      (screen.getByTestId("bridge-cause-effect") as HTMLButtonElement).click();
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("answer-option")[0]).not.toBeDisabled()
    );
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByTestId("feedback-accuracy")).toBeInTheDocument()
    );
    // Both items reach grading, in plan order, each under its own domain.
    const completionCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const answers = JSON.parse(String((completionCall[1] as RequestInit).body)).answers;
    expect(answers.map((answer: { itemRefId: string; domain: string }) => [answer.itemRefId, answer.domain])).toEqual([
      [SYNONYM_ITEM.id, "verbal_synonym"],
      [ANALOGY_ITEM.id, "verbal_analogy"],
    ]);
    // The bridge of the analogy was recorded on its own item.
    const bridgeCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/verbal") && call[1]?.method === "POST"
    )!;
    expect(JSON.parse(String((bridgeCall[1] as RequestInit).body))).toEqual({
      childId: "child-1",
      itemRefId: ANALOGY_ITEM.id,
      bridgeType: "cause-effect",
    });
    // A plan-driven queue lists both item types: no itemType filter.
    const listingUrl = String(
      fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/prep/verbal?"))![0]
    );
    expect(listingUrl).toContain("childId=child-1");
    expect(listingUrl).not.toContain("itemType=");
    // The plan's mode is consumed by the session row.
    const rpcCalls = createClientMock.mock.results.flatMap((result) => result.value?.rpc?.mock.calls ?? []);
    expect(rpcCalls).toContainEqual([
      "prep_start_session",
      { p_child_id: "child-1", p_session_mode: "daily_mix", p_prep_track: "ssat" },
    ]);
  });

  it("the plan's budget bounds the drill queue", async () => {
    const items = [
      SYNONYM_ITEM,
      synonymItem("3333-4333-8333-333333333333", "vivid"),
      synonymItem("4444-4444-8444-444444444444", "gentle"),
      synonymItem("5555-4555-8555-555555555555", "serene"),
    ];
    // 4 x 10 minutes inside a 25 minute budget: the third item crosses the
    // budget and is kept, as the server assembler does; the fourth is out.
    window.sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({
        mode: "daily_mix",
        budgetMinutes: 25,
        items: items.map((entry) => ({ kind: "verbal", refId: entry.id, estimatedMinutes: 10 })),
      })
    );
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        url.includes("/api/prep/verbal")
          ? jsonResponse({ items })
          : url.includes("/api/prep/sessions/complete")
            ? jsonResponse(COMPLETION_BASE)
            : jsonResponse({}, 404)
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    const position = await screen.findByTestId("queue-position");
    expect(position.getAttribute("data-queue-length")).toBe("3");
    expect(position.getAttribute("data-queue-position")).toBe("1");
    expect(screen.queryByText("serene")).not.toBeInTheDocument();

    // Run the bounded queue to its end: exactly three answers are graded.
    for (const stem of ["lucid", "vivid", "gentle"]) {
      await waitFor(() => expect(screen.getByText(stem)).toBeInTheDocument());
      act(() => {
        (screen.getByTestId("skip-button") as HTMLButtonElement).click();
      });
    }
    await waitFor(() =>
      expect(screen.getByTestId("feedback-accuracy")).toBeInTheDocument()
    );
    const completionCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes("/api/prep/sessions/complete")
    )!;
    const answers = JSON.parse(String((completionCall[1] as RequestInit).body)).answers;
    expect(answers).toHaveLength(3);
    expect(answers.map((answer: { itemRefId: string }) => answer.itemRefId)).toEqual(
      items.slice(0, 3).map((entry) => entry.id)
    );
  });

  it("a plan whose verbal items are no longer listed shows the empty state, not a substitute listing", async () => {
    window.sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({
        mode: "daily_mix",
        budgetMinutes: 30,
        items: [{ kind: "verbal", refId: "withdrawn-item", estimatedMinutes: 1 }],
      })
    );
    // The standalone listing still has an item; it must not stand in.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));

    expect(await screen.findByText("暂时没有可练习的题目。")).toBeInTheDocument();
    expect(screen.queryByTestId("answer-option")).not.toBeInTheDocument();
    const rpcCalls = createClientMock.mock.results.flatMap((result) => result.value?.rpc?.mock.calls ?? []);
    expect(rpcCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Launcher → drill handoff rules (sessionPlan)
// ---------------------------------------------------------------------------

describe("Plan queue (sessionPlan)", () => {
  const entry = (refId: string, minutes: number, kind = "verbal") => ({
    kind,
    refId,
    estimatedMinutes: minutes,
  });

  it("fits the budget exactly like the server assembler", () => {
    const lists = [
      [entry("a", 2), entry("b", 2), entry("c", 2), entry("d", 2)],
      [entry("a", 1), entry("b", 5), entry("c", 1), entry("d", 12), entry("e", 3)],
      [entry("a", 30)],
      [],
    ];
    for (const items of lists) {
      for (let budget = 1; budget <= 40; budget += 1) {
        const server = assembleDailyMix({
          budgetMinutes: budget,
          dueVocab: [],
          dueMistakes: [],
          candidates: items.map((item) => ({ ...item, kind: "verbal" as const })),
          tracks: [],
          householdParentId: null,
        });
        expect(fitToBudget(items, budget), `${JSON.stringify(items)} @ ${budget}`).toEqual(server.items);
      }
    }
  });

  it("buildDrillQueue keeps plan order across both verbal types and drops what is off-plan or unlisted", () => {
    const third = synonymItem("3333-4333-8333-333333333333", "vivid");
    const listed = [ANALOGY_ITEM, third, SYNONYM_ITEM];
    const plan = {
      mode: "daily_mix" as const,
      budgetMinutes: 30,
      items: [
        entry("card-1", 1, "vocab_review"),
        entry(SYNONYM_ITEM.id, 1),
        entry("q-1", 5, "reading"),
        entry(ANALOGY_ITEM.id, 1),
        entry("unlisted", 1),
        // A repeat and an off-plan item never enter twice.
        entry(SYNONYM_ITEM.id, 1),
      ],
    };

    expect(buildDrillQueue(plan, listed).map((item) => item.id)).toEqual([
      SYNONYM_ITEM.id,
      ANALOGY_ITEM.id,
    ]);
    // Standalone: the listing is the queue.
    expect(buildDrillQueue(null, listed)).toEqual(listed);
  });

  it("buildQuantitativeQueue keeps scheduled items and mistake refs in plan order", () => {
    const plan = {
      mode: "daily_mix" as const,
      budgetMinutes: 30,
      items: [
        entry("m-1", 2, "mistake_redrill"),
        entry("q-1", 2, "quantitative"),
        entry("v-1", 1, "verbal"),
        entry("m-2", 2, "mistake_redrill"),
        entry("q-2", 2, "quantitative"),
        entry("q-1", 2, "quantitative"),
        entry("m-1", 2, "mistake_redrill"),
      ],
    };
    expect(buildQuantitativeQueue(plan)).toEqual({
      itemIds: ["q-1", "q-2"],
      mistakeIds: ["m-1", "m-2"],
    });
    expect(buildQuantitativeQueue(null)).toEqual({ itemIds: [], mistakeIds: [] });
  });

  it("decideLaunch hands over the fitted queue and defers every other item at its position", () => {
    const items = [entry("card-1", 1, "vocab_review"), entry("a", 1), entry("q-1", 5, "reading")];
    expect(decideLaunch({ ...MIX_RESPONSE, items }, "daily_mix")).toEqual({
      launchable: true,
      deferred: [
        { kind: "vocab_review", refId: "card-1", estimatedMinutes: 1, position: 1 },
        { kind: "reading", refId: "q-1", estimatedMinutes: 5, position: 3 },
      ],
      plan: { mode: "daily_mix", budgetMinutes: 30, items },
    });
    // A kind that appears twice keeps both of its places (PREP5-2).
    const repeated = [entry("card-1", 1, "vocab_review"), entry("card-2", 1, "vocab_review"), entry("a", 1)];
    expect(decideLaunch({ ...MIX_RESPONSE, items: repeated }, "daily_mix").deferred).toEqual([
      { kind: "vocab_review", refId: "card-1", estimatedMinutes: 1, position: 1 },
      { kind: "vocab_review", refId: "card-2", estimatedMinutes: 1, position: 2 },
    ]);
    expect(decideLaunch({ ...MIX_RESPONSE, items: [entry("q-1", 5, "reading")] }, "section_block")).toEqual({
      launchable: false,
      deferred: [{ kind: "reading", refId: "q-1", estimatedMinutes: 5, position: 1 }],
    });
    expect(decideLaunch({ ...MIX_RESPONSE, items: [] }, "section_block")).toEqual({
      launchable: false,
      deferred: [],
    });
    expect(decideLaunch(null, "daily_mix")).toEqual({ launchable: false, deferred: [] });
  });

  it("readPlan accepts only a well-shaped plan", () => {
    expect(readPlan()).toBeNull();

    const plan = { mode: "daily_mix", budgetMinutes: 30, items: [entry("a", 1)] };
    window.sessionStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify(plan));
    expect(readPlan()).toEqual(plan);

    for (const stored of [
      "{not json",
      JSON.stringify({ mode: "tournament", budgetMinutes: 30, items: [] }),
      JSON.stringify({ mode: "daily_mix", items: [entry("a", 1)] }),
      JSON.stringify({ mode: "daily_mix", budgetMinutes: 0, items: [entry("a", 1)] }),
      JSON.stringify({ mode: "daily_mix", budgetMinutes: 30, items: [null] }),
      JSON.stringify({ mode: "daily_mix", budgetMinutes: 30, items: [{ kind: "verbal", refId: "a" }] }),
      JSON.stringify({ mode: "daily_mix", budgetMinutes: 30, items: [{ ...entry("a", 1), estimatedMinutes: "1" }] }),
    ]) {
      window.sessionStorage.setItem(PLAN_STORAGE_KEY, stored);
      expect(readPlan(), stored).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// Finding 5: per-item explanations in feedback
// ---------------------------------------------------------------------------

describe("Per-item explanations in feedback (finding 5)", () => {
  it("renders the server-sent explanation per graded item after submission", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse(COMPLETION_BASE)
              : jsonResponse({}, 404)
        )
      )
    );

    const { container } = render(
      createElement(PrepVerbalDrill, { mode: "synonym" })
    );
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());

    // Before submission: no explanation is rendered anywhere.
    expect(screen.queryByTestId("item-explanation")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("lucid comes from lux (light)");

    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("item-explanation")).toBeInTheDocument());
    expect(screen.getByTestId("item-explanation").textContent).toContain(
      "lucid comes from lux (light)"
    );
    expect(screen.getByTestId("item-correctness").textContent).toBe("✓");
    expectNoForbiddenScoreText(container);
  });

  it("an item without an explanation renders no explanation block", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse({
                  ...COMPLETION_BASE,
                  items: [
                    {
                      itemRefId: "0b7fd340-1111-4111-8111-111111111111",
                      domain: "verbal_synonym",
                      isCorrect: false,
                      actionState: "answered",
                      explanation: null,
                    },
                  ],
                })
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() => expect(screen.getByTestId("item-correctness")).toBeInTheDocument());
    expect(screen.queryByTestId("item-explanation")).not.toBeInTheDocument();
    expect(screen.getByTestId("item-correctness").textContent).toBe("✗");
  });
});

// ---------------------------------------------------------------------------
// Finding 6: unknown check-in status never crashes, never success
// ---------------------------------------------------------------------------

describe("Unknown check-in status hardening (finding 6)", () => {
  it("renders an unexpected status string as unknown in the neutral tone", () => {
    render(
      createElement(PrepCheckinBanner, {
        status: "server_exploded" as never,
      })
    );
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("data-checkin-status")).toBe("unknown");
    expect(banner.textContent).not.toContain("打卡成功");
  });

  it("resolveCheckinStatus normalizes an unexpected runtime string to unknown", () => {
    expect(
      resolveCheckinStatus({
        ...COMPLETION_BASE,
        checkin: { status: "server_exploded" as never, homework_id: null },
      })
    ).toBe("unknown");
  });

  it("the drill feedback shows unknown (not success) for a garbage status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(
          url.includes("/api/prep/verbal")
            ? jsonResponse({ items: [SYNONYM_ITEM] })
            : url.includes("/api/prep/sessions/complete")
              ? jsonResponse({
                  ...COMPLETION_BASE,
                  checkin: { status: "server_exploded", homework_id: null },
                })
              : jsonResponse({}, 404)
        )
      )
    );

    render(createElement(PrepVerbalDrill, { mode: "synonym" }));
    await waitFor(() => expect(screen.getByTestId("submit-button")).toBeInTheDocument());
    act(() => {
      (screen.getAllByTestId("answer-option")[0] as HTMLButtonElement).click();
    });
    act(() => {
      (screen.getByTestId("submit-button") as HTMLButtonElement).click();
    });

    await waitFor(() =>
      expect(screen.getByRole("status").getAttribute("data-checkin-status")).toBe("unknown")
    );
    expect(screen.getByRole("status").textContent).not.toContain("打卡成功");
  });
});
