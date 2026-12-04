import { createElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
  const actual = await vi.importActual("next-intl");
  return {
    ...actual,
    useLocale: () => "zh",
    useTranslations: () => (key: string) => key,
  };
});

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "child-1" } } } }),
    },
  }),
}));

vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { ArticleReader, extractContextSentence } from "@/components/reading/ArticleReader";
import type { ArticleReaderArticle } from "@/components/reading/ArticleReader";
import { QuizView } from "@/components/reading/QuizView";
import type { QuizViewQuestion } from "@/components/reading/QuizView";
import { ReaderThemeProvider } from "@/components/reading/ReaderThemeContext";

function makeParagraphs(n: number): string {
  return Array.from({ length: n }, (_, i) =>
    `Paragraph ${i} begins here. ` + `The quick brown fox number ${i} jumps over the lazy dog near the river bank. `.repeat(3)
  ).join("\n\n");
}

function makeArticle(overrides: Partial<ArticleReaderArticle> = {}): ArticleReaderArticle {
  return {
    id: "a-exam-1",
    title: "Exam Passage",
    content: makeParagraphs(6),
    gradeLevel: 5,
    category: "science",
    wordCount: 320,
    estimatedMinutes: 3,
    language: "en",
    ...overrides,
  };
}

function renderReader(article: ArticleReaderArticle) {
  const onStartQuiz = vi.fn();
  const utils = render(
    createElement(
      ReaderThemeProvider,
      null,
      createElement(ArticleReader, { article, onStartQuiz })
    )
  );
  return { onStartQuiz, ...utils };
}

beforeEach(() => {
  // jsdom gaps used by the reader.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  if (!window.matchMedia) {
    (window as unknown as { matchMedia: unknown }).matchMedia = () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  }
  // jsdom returns zero-size boxes; give the measurement pass a fixed height
  // so the paged (general_ib) layout produces multiple pages.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    height: 600,
    width: 800,
    top: 0,
    left: 0,
    right: 800,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Single-page exam layout", () => {
  it("SCEN-READ-07: ssat_passage renders all paragraphs on one page without paging controls", async () => {
    const { onStartQuiz } = renderReader(makeArticle({ passageProfile: "ssat_passage" }));

    await waitFor(() => {
      expect(screen.getByText(/Paragraph 5 begins here/)).toBeInTheDocument();
    });

    // All six paragraphs rendered at once — single-page scroll layout.
    for (let i = 0; i < 6; i++) {
      expect(screen.getByText(new RegExp(`Paragraph ${i} begins here`))).toBeInTheDocument();
    }

    // Layout marker + no page indicator ("1 / N") anywhere.
    expect(document.querySelector('[data-layout="exam-single-page"]')).not.toBeNull();
    expect(screen.queryByText(/^1 \/ \d+$/)).toBeNull();

    // No pagination gate: quiz is immediately available.
    const quizButton = screen.getByText("reading.articleReader.quiz").closest("button")!;
    expect(quizButton).not.toBeDisabled();
    fireEvent.click(quizButton);
    expect(onStartQuiz).toHaveBeenCalledTimes(1);
  });

  it("SCEN-READ-08: general_ib keeps measured page-by-page pagination", async () => {
    renderReader(makeArticle({ passageProfile: "general_ib" }));

    // First page renders…
    await waitFor(() => {
      expect(screen.getByText(/Paragraph 0 begins here/)).toBeInTheDocument();
    });

    expect(document.querySelector('[data-layout="paged"]')).not.toBeNull();
    // Many tall paragraphs cannot fit one page: the page indicator shows
    // "1 / N" with N > 1 (paging works as before).
    await waitFor(() => {
      const indicator = screen.getByText((_, el) =>
        el?.tagName === "SPAN" && /^1 \/ \d+$/.test(el.textContent ?? "")
      );
      const total = Number(indicator.textContent?.split("/")[1]);
      expect(total).toBeGreaterThan(1);
    });
    // Later pages are not in the DOM yet — paging works as before.
    expect(screen.queryByText(/Paragraph 5 begins here/)).toBeNull();

    // Quiz stays gated until the last page, as before.
    const quizButton = screen.getByText("reading.articleReader.quiz").closest("button")!;
    expect(quizButton).toBeDisabled();
  });

  it("SCEN-READ-11: exam pacing indicator is advisory and never gates the quiz", async () => {
    renderReader(makeArticle({ passageProfile: "toefl_passage", wordCount: 700 }));

    await waitFor(() => {
      expect(screen.getByTestId("wpm-indicator")).toBeInTheDocument();
    });
    expect(screen.getByTestId("wpm-indicator").textContent).toContain("160");

    const quizButton = screen.getByText("reading.articleReader.quiz").closest("button")!;
    expect(quizButton).not.toBeDisabled();
  });

  it("general_ib shows no pacing indicator", async () => {
    renderReader(makeArticle({ passageProfile: "general_ib" }));
    await waitFor(() => {
      expect(screen.getByText(/Paragraph 0 begins here/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId("wpm-indicator")).toBeNull();
  });
});

describe("English tap-to-lookup in exam passages", () => {
  function clickWordInFirstParagraph(word: string) {
    const para = document.querySelector('[data-layout] p.reader-paragraph')!;
    const span = para.querySelector("span") ?? para;
    const textNode = span.firstChild as Text;
    expect(textNode.nodeType).toBe(Node.TEXT_NODE);
    const offset = (textNode.textContent ?? "").indexOf(word);
    expect(offset).toBeGreaterThanOrEqual(0);
    (document as unknown as { caretPositionFromPoint: unknown }).caretPositionFromPoint = () => ({
      offsetNode: textNode,
      offset: offset + 1,
    });
    fireEvent.click(span, { clientX: 50, clientY: 50 });
  }

  it("SCEN-READ-12: saving an English word stores the source article and context sentence", async () => {
    const fetchMock = vi.mocked(global.fetch);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/reading/dictionary")) {
        return {
          ok: true,
          json: async () => ({ word: "quick", definition: "fast; rapid", phonetic: "/kwɪk/" }),
        } as Response;
      }
      if (url === "/api/prep/vocab" && init?.method === "POST") {
        return { ok: true, json: async () => ({ card: { id: "card-1" } }) } as Response;
      }
      return { ok: false } as Response;
    });

    renderReader(makeArticle({ passageProfile: "ssat_passage" }));
    await waitFor(() => {
      expect(screen.getByText(/Paragraph 0 begins here/)).toBeInTheDocument();
    });

    clickWordInFirstParagraph("quick");

    // Dictionary fetched with the English selector.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/reading/dictionary?word=quick&lang=en"),
        expect.anything()
      );
    });

    const saveButton = await screen.findByTestId("dict-save");
    fireEvent.click(saveButton);

    await waitFor(() => {
      const saveCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === "/api/prep/vocab" && (init as RequestInit)?.method === "POST"
      );
      expect(saveCall).toBeDefined();
      const body = JSON.parse(String((saveCall![1] as RequestInit).body));
      // PREP-2 route contract: authenticated childId + RPC payload keys.
      expect(body.childId).toBe("child-1");
      expect(body.word).toBe("quick");
      expect(body.payload.sourceArticleId).toBe("a-exam-1");
      expect(body.payload.contextSentence).toContain("quick");
    });

    await waitFor(() => {
      expect(screen.getByTestId("dict-save").textContent).toContain("已收藏");
    });
  });

  it("SCEN-READ-13: an unresolvable English word shows an explicit failure state", async () => {
    const fetchMock = vi.mocked(global.fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/reading/dictionary")) {
        return { ok: true, json: async () => ({ word: "zxqw", definition: null }) } as Response;
      }
      return { ok: false } as Response;
    });

    renderReader(makeArticle({ passageProfile: "ssat_passage" }));
    await waitFor(() => {
      expect(screen.getByText(/Paragraph 0 begins here/)).toBeInTheDocument();
    });

    clickWordInFirstParagraph("quick");

    await waitFor(() => {
      expect(screen.getByTestId("dict-lookup-failure")).toBeInTheDocument();
    });
    // Explicit failure copy — not a silent empty panel.
    expect(screen.getByTestId("dict-lookup-failure").textContent).toContain("无法查询");
    expect(screen.queryByText("未找到释义")).toBeNull();
  });
});

describe("extractContextSentence", () => {
  it("returns the sentence containing the word", () => {
    const text = "The cat sat. The clever fox jumped. The dog slept.";
    expect(extractContextSentence(text, "fox")).toBe("The clever fox jumped.");
  });
});

describe("Evidence span review after quiz", () => {
  const questions: QuizViewQuestion[] = [
    {
      id: "q1",
      question_text: "What is the author's attitude?",
      question_type: "tone_attitude",
      options: [
        { label: "A", text: "Admiring" },
        { label: "B", text: "Critical" },
        { label: "C", text: "Neutral" },
        { label: "D", text: "Confused" },
      ],
      difficulty: 3,
      evidence_span: { paragraph_index: 0, quote: "clever fox" },
    },
    {
      id: "q2",
      question_text: "Where does the scene happen?",
      question_type: "detail",
      options: [
        { label: "A", text: "River bank" },
        { label: "B", text: "City" },
        { label: "C", text: "Forest" },
        { label: "D", text: "Desert" },
      ],
      difficulty: 2,
    },
  ];
  const passageParagraphs = [
    "The clever fox jumped over the dog near the river bank.",
    "A second paragraph without the anchor.",
  ];

  it("SCEN-READ-09/10: evidence quote highlighted after submit; question without evidence renders plainly", async () => {
    const fetchMock = vi.mocked(global.fetch);
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === "/api/reading/quiz/submit") {
        return {
          ok: true,
          json: async () => ({
            score: 1,
            total: 2,
            pointsEarned: 5,
            answers: [
              { question_id: "q1", selected: "A", correct: true },
              { question_id: "q2", selected: "A", correct: false },
            ],
            questions: [
              { id: "q1", correct_answer: "A" },
              { id: "q2", correct_answer: "B" },
            ],
          }),
        } as Response;
      }
      return { ok: false } as Response;
    });

    render(
      createElement(QuizView, {
        questions,
        articleId: "a-exam-1",
        childId: "child-1",
        passageParagraphs,
        onComplete: vi.fn(),
      })
    );

    // SCEN-READ-05 render path: exam question type label is shown.
    expect(screen.getByText("态度题")).toBeInTheDocument();

    // Answer q1 then q2 (600ms auto-advance each).
    fireEvent.click(screen.getByText("Admiring"));
    await waitFor(() => expect(screen.getByText(/Where does the scene happen/)).toBeInTheDocument(), { timeout: 3000 });
    fireEvent.click(screen.getByText("River bank"));

    // Results phase: evidence highlighted at paragraph 0.
    await waitFor(() => expect(screen.getByTestId("evidence-highlight")).toBeInTheDocument(), { timeout: 3000 });
    const highlight = screen.getByTestId("evidence-highlight");
    expect(highlight.tagName).toBe("MARK");
    expect(highlight.textContent).toBe("clever fox");

    // SCEN-READ-10: exactly one evidence block — q2 has no anchor and renders
    // its breakdown normally.
    expect(screen.getAllByTestId("evidence-review")).toHaveLength(1);
    expect(screen.getByText(/Where does the scene happen/)).toBeInTheDocument();
  });
});
