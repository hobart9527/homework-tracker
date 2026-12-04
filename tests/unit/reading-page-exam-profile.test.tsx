import { createElement } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
  const actual = await vi.importActual("next-intl");
  return {
    ...actual,
    useLocale: () => "zh",
    useTranslations: () => (key: string) => key,
  };
});

// Stable router instance — the page's fetchData effect depends on `router`;
// the global setup mock returns a fresh object per call, which would loop.
const stableRouter = {
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
};
vi.mock("next/navigation", () => ({
  useRouter: () => stableRouter,
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { user: { id: "child-1" } } } }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { pinyin_enabled: false } }) }),
      }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
  }),
}));

// Capture the props the page hands to ArticleReader / QuizView. The factory
// only defines components; `captured` is dereferenced lazily at render time,
// after the top-level const exists.
const captured: { reader: any[]; quiz: any[] } = { reader: [], quiz: [] };

vi.mock("@/components/reading/ArticleReader", () => ({
  ArticleReader: (props: any) => {
    if (props) captured.reader.push(props);
    return createElement("div", { "data-testid": "article-reader" }, props.article.title);
  },
}));

vi.mock("@/components/reading/QuizView", () => ({
  QuizView: (props: any) => {
    if (props) captured.quiz.push(props);
    return createElement("div", { "data-testid": "quiz-view" });
  },
}));

import ReadingArticlePage from "@/app/[locale]/(reader)/reading/[id]/page";

function mockArticleFetch(passageProfile: string) {
  vi.mocked(global.fetch).mockImplementation(async (input) => {
    if (String(input).startsWith("/api/reading/articles/")) {
      return {
        ok: true,
        json: async () => ({
          article: {
            id: "a-1",
            title: "Passage Title",
            content: "First paragraph text.\n\nSecond paragraph text.",
            grade_level: 5,
            category: "science",
            word_count: 320,
            estimated_minutes: 3,
            language: "en",
            passage_profile: passageProfile,
          },
          questions: [
            {
              id: "q1",
              question_text: "Author's tone?",
              question_type: "tone_attitude",
              options: [{ label: "A", text: "Warm" }],
              difficulty: 3,
              evidence_span: { paragraph_index: 0, quote: "First paragraph" },
            },
          ],
          illustrations: [],
          chapters: [],
        }),
      } as Response;
    }
    return { ok: false } as Response;
  });
}

describe("Reading page Passage Profile wiring", () => {
  beforeEach(() => {
    captured.reader.length = 0;
    captured.quiz.length = 0;
  });

  it("exam article passes passageProfile to the reader and evidence spans + paragraphs to the quiz", async () => {
    mockArticleFetch("ssat_passage");

    render(createElement(ReadingArticlePage, { params: { id: "a-1" } }));

    await waitFor(() => expect(captured.reader.length).toBeGreaterThan(0));
    const readerProps = captured.reader.at(-1);
    expect(readerProps.article.passageProfile).toBe("ssat_passage");

    // Child finishes reading and starts the quiz.
    await act(async () => {
      await readerProps.onStartQuiz();
    });

    await waitFor(() => expect(captured.quiz.length).toBeGreaterThan(0));
    const quizProps = captured.quiz.at(-1);
    expect(quizProps.questions[0].question_type).toBe("tone_attitude");
    expect(quizProps.questions[0].evidence_span).toEqual({
      paragraph_index: 0,
      quote: "First paragraph",
    });
    expect(quizProps.passageParagraphs).toEqual([
      "First paragraph text.",
      "Second paragraph text.",
    ]);
  });

  it("general_ib article keeps the general profile on the reader", async () => {
    mockArticleFetch("general_ib");

    render(createElement(ReadingArticlePage, { params: { id: "a-1" } }));

    await waitFor(() => expect(captured.reader.length).toBeGreaterThan(0));
    expect(captured.reader.at(-1).article.passageProfile).toBe("general_ib");
    expect(screen.getByTestId("article-reader")).toBeInTheDocument();
  });

  it("article without passage_profile defaults to general_ib (legacy read)", async () => {
    mockArticleFetch("");
    vi.mocked(global.fetch).mockImplementation(async (input) => {
      if (String(input).startsWith("/api/reading/articles/")) {
        return {
          ok: true,
          json: async () => ({
            article: {
              id: "a-1",
              title: "Legacy",
              content: "Body.",
              grade_level: 3,
              category: "story",
              word_count: 100,
              estimated_minutes: 1,
              language: "en",
            },
            questions: [],
            illustrations: [],
            chapters: [],
          }),
        } as Response;
      }
      return { ok: false } as Response;
    });

    render(createElement(ReadingArticlePage, { params: { id: "a-1" } }));

    await waitFor(() => expect(captured.reader.length).toBeGreaterThan(0));
    expect(captured.reader.at(-1).article.passageProfile).toBe("general_ib");
  });
});
