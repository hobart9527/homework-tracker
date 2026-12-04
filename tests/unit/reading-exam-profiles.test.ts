import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock OpenAI before importing content-generator (module instantiates the
// client lazily, but the mock must be registered before import regardless).
const mockState: { create: ReturnType<typeof vi.fn> } = { create: vi.fn() };
vi.mock("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: (...args: unknown[]) => mockState.create(...args) } };
  },
}));

import {
  PASSAGE_PROFILES,
  coerceQuestionType,
  getPassageProfileSpec,
  getQuestionTypeMap,
  isExamPassageProfile,
  isPassageProfile,
  requirePassageProfile,
  resolvePassageProfile,
  validatePassageWordCount,
} from "@/lib/reading/standards";
import { decideRoute } from "@/lib/reading/route-analyzer";
import {
  buildEnglishPrompt,
  generateReadingContent,
  normalizeEvidenceSpan,
  normalizeQuestions,
  resolveVocabTierFocus,
} from "@/lib/reading/content-generator";

function makeCompletion(content: string) {
  return { choices: [{ message: { content } }] };
}

function makeWords(n: number): string {
  return Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
}

describe("Passage Profile classification", () => {
  it("SCEN-READ-01: missing profile resolves to general_ib", () => {
    expect(resolvePassageProfile(undefined)).toBe("general_ib");
    expect(resolvePassageProfile(null)).toBe("general_ib");
    expect(resolvePassageProfile("")).toBe("general_ib");
  });

  it("SCEN-READ-02: unsupported profile is rejected on write", () => {
    expect(() => requirePassageProfile("gre_passage")).toThrow(/Unsupported passage profile/);
    expect(() => requirePassageProfile("SSAT_PASSAGE")).toThrow();
    expect(requirePassageProfile("ssat_passage")).toBe("ssat_passage");
    expect(requirePassageProfile("toefl_passage")).toBe("toefl_passage");
    expect(requirePassageProfile("general_ib")).toBe("general_ib");
    expect(isPassageProfile("ket")).toBe(false);
  });
});

describe("Exam word-count bands", () => {
  it("SCEN-READ-03: SSAT passage with 320 words passes validation", () => {
    expect(validatePassageWordCount("ssat_passage", 320)).toEqual({ ok: true });
    expect(getPassageProfileSpec("ssat_passage").wordCountRange).toEqual({ min: 250, max: 400 });
  });

  it("SCEN-READ-04: TOEFL passage with 540 words is flagged outside the band", () => {
    const result = validatePassageWordCount("toefl_passage", 540);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("650-750");
  });

  it("general_ib has no profile-level band", () => {
    expect(validatePassageWordCount("general_ib", 10_000)).toEqual({ ok: true });
    expect(getPassageProfileSpec("general_ib").wordCountRange).toBeNull();
  });

  it("profile band overrides the grade band in the generation prompt", () => {
    // Grade 5 band is 600-1100; the SSAT profile band is 250-400. With the
    // profile the prompt must demand the profile band, not the grade band.
    const withProfile = buildEnglishPrompt({
      topicKey: "ssat-sample",
      language: "en",
      category: "literature",
      gradeLevel: 5,
      sourceText: "source",
      passageProfile: "ssat_passage",
    });
    expect(withProfile).toContain("between 250 and 400 words");
    expect(withProfile).not.toContain("between 600 and 1100 words");

    // Without a profile the same grade keeps the grade band unchanged.
    const withoutProfile = buildEnglishPrompt({
      topicKey: "ssat-sample",
      language: "en",
      category: "literature",
      gradeLevel: 5,
      sourceText: "source",
    });
    expect(withoutProfile).toContain("between 600 and 1100 words");
  });

  it("exam profiles bypass grade-driven chapter generation", async () => {
    mockState.create.mockReset();
    // A G8 request would normally take the chapterized path (5 chapters →
    // outline call + 5 chapter calls). With an exam profile, generation is a
    // single LLM call and the profile band applies.
    mockState.create.mockResolvedValue(
      makeCompletion(
        JSON.stringify({
          title: "Exam Passage",
          content: makeWords(320),
          summary: "s",
          scene_description: "x",
          word_count: 320,
          questions: [],
        })
      )
    );

    const result = await generateReadingContent({
      topicKey: "exam-single",
      language: "en",
      category: "science",
      schoolGrade: 8,
      route: "C",
      passageProfile: "ssat_passage",
    });

    // Exactly one LLM call — no outline + per-chapter fan-out.
    expect(mockState.create).toHaveBeenCalledTimes(1);
    expect(result.article.chapters).toBeUndefined();
    expect(result.article.passage_profile).toBe("ssat_passage");
  });

  it("out-of-band generated output is rejected, never silently returned", async () => {
    mockState.create.mockReset();
    // LLM returns a 320-word passage for a toefl_passage request (band
    // 650-750) and LIES about word_count — the validator must count the
    // actual content and reject.
    mockState.create.mockResolvedValue(
      makeCompletion(
        JSON.stringify({
          title: "Too Short",
          content: makeWords(320),
          summary: "s",
          scene_description: "x",
          word_count: 700,
          questions: [],
        })
      )
    );

    await expect(
      generateReadingContent({
        topicKey: "toefl-short",
        language: "en",
        category: "science",
        schoolGrade: 3,
        route: "C",
        passageProfile: "toefl_passage",
      })
    ).rejects.toThrow(/\[passage-band\].*outside toefl_passage band 650-750/);

    // general_ib with identical input is NOT rejected (no profile band).
    const general = await generateReadingContent({
      topicKey: "toefl-short",
      language: "en",
      category: "science",
      schoolGrade: 3,
      route: "C",
      passageProfile: "general_ib",
    });
    expect(general.article.passage_profile).toBe("general_ib");
  });

  it("Route A validates the actual source length against the profile band", async () => {
    mockState.create.mockReset();
    mockState.create.mockResolvedValue(makeCompletion(JSON.stringify({ questions: [] })));

    // 320 words is inside the SSAT band → passes.
    const ssat = await generateReadingContent({
      topicKey: "ssat-sample",
      language: "en",
      category: "literature",
      schoolGrade: 5,
      route: "A",
      sourceText: makeWords(320),
      passageProfile: "ssat_passage",
    });
    expect(ssat.article.passage_profile).toBe("ssat_passage");

    // The same 320-word source is far below the TOEFL band → rejected.
    await expect(
      generateReadingContent({
        topicKey: "toefl-sample",
        language: "en",
        category: "literature",
        schoolGrade: 5,
        route: "A",
        sourceText: makeWords(320),
        passageProfile: "toefl_passage",
      })
    ).rejects.toThrow(/\[passage-band\]/);
  });
});

describe("Exam question types", () => {
  it("SCEN-READ-05: tone_attitude validates and is part of the ssat profile", () => {
    expect(coerceQuestionType("tone_attitude")).toBe("tone_attitude");
    expect(coerceQuestionType("Literary Device")).toBe("literary_device");
    expect(coerceQuestionType("insert_text")).toBe("insert_text");
    expect(coerceQuestionType("negative_factual")).toBe("negative_factual");
    expect(coerceQuestionType("prose_summary")).toBe("prose_summary");
    expect(getPassageProfileSpec("ssat_passage").questionTypes).toContain("tone_attitude");
    expect(getPassageProfileSpec("toefl_passage").questionTypes).toContain("prose_summary");
  });

  it("SCEN-READ-06: existing general_ib question types validate unchanged", () => {
    expect(coerceQuestionType("main_idea")).toBe("main_idea");
    expect(coerceQuestionType("detail")).toBe("detail");
    expect(coerceQuestionType("inference")).toBe("inference");
    expect(coerceQuestionType("vocabulary")).toBe("vocabulary");
    expect(coerceQuestionType("sequence")).toBe("sequence");
    // Legacy Bloom aliases keep their established mapping
    expect(coerceQuestionType("evaluate")).toBe("main_idea");
    expect(coerceQuestionType("synthesize")).toBe("sequence");
    expect(coerceQuestionType("vocab")).toBe("vocabulary");
    expect(getPassageProfileSpec("general_ib").questionTypes).toEqual([
      "main_idea", "detail", "inference", "vocabulary", "sequence",
    ]);
  });

  it("SCEN-READ-16: questionTypes SSOT keeps the original 5 entries", () => {
    expect(Object.keys(getQuestionTypeMap()).filter((k) => !k.startsWith("_")).sort()).toEqual(
      ["detail", "inference", "main_idea", "sequence", "vocabulary"].sort()
    );
  });

  it("probe: an unknown generated type keeps its identity instead of becoming detail", () => {
    // Not silently relabeled: the read-time renderer falls back to plain MCQ
    // for unknown types, and the DB CHECK constraint rejects unsupported
    // types explicitly at write time (design.md).
    expect(coerceQuestionType("future_question_type")).toBe("future_question_type");
    expect(coerceQuestionType("Future Question Type")).toBe("future_question_type");
    // normalizeQuestions carries the unknown type through generation too.
    const qs = normalizeQuestions({
      questions: [
        {
          question_text: "What?",
          question_type: "future_question_type",
          options: [{ label: "A", text: "a" }],
          correct_answer: "A",
        },
      ],
    });
    expect(qs[0].question_type).toBe("future_question_type");
  });
});

describe("Single-page exam layout flags", () => {
  it("SCEN-READ-07: exam profiles select single-page layout", () => {
    expect(getPassageProfileSpec("ssat_passage").singlePage).toBe(true);
    expect(getPassageProfileSpec("toefl_passage").singlePage).toBe(true);
    expect(isExamPassageProfile("ssat_passage")).toBe(true);
    expect(isExamPassageProfile("toefl_passage")).toBe(true);
  });

  it("SCEN-READ-08: general_ib keeps chaptered/paged layout", () => {
    expect(getPassageProfileSpec("general_ib").singlePage).toBe(false);
    expect(isExamPassageProfile("general_ib")).toBe(false);
  });
});

describe("Generation route priority (Route A → B → C)", () => {
  it("SCEN-READ-14: a suitable whitelisted source for ssat_passage takes Route A", () => {
    const decision = decideRoute(
      {
        topic_key: "en-ssat-sample",
        language: "en",
        source: "commonlit",
        source_text: makeWords(320),
        target_grades: [5],
      },
      { passageProfile: "ssat_passage" }
    );
    expect(decision.route).toBe("A");
    expect(decision.reason).toContain("profile-match:ssat_passage");
  });

  it("SCEN-READ-14: profile band applies — 320 words fails the grade band without a profile", () => {
    const withProfile = decideRoute(
      {
        topic_key: "en-ssat-sample",
        language: "en",
        source: "commonlit",
        source_text: makeWords(320),
        target_grades: [5],
      },
      { passageProfile: "ssat_passage" }
    );
    const withoutProfile = decideRoute({
      topic_key: "en-ssat-sample",
      language: "en",
      source: "commonlit",
      source_text: makeWords(320),
      target_grades: [5],
    });
    expect(withProfile.route).toBe("A");
    // Grade-5 band is 600-1100, so the same text is a word mismatch there.
    expect(withoutProfile.route).toBe("B");
    expect(withoutProfile.reason).toBe("word-mismatch");
  });

  it("no source text still falls to Route C even with a profile", () => {
    const decision = decideRoute(
      {
        topic_key: "en-toefl-x",
        language: "en",
        source: "commonlit",
        source_text: null,
        target_grades: [8],
      },
      { passageProfile: "toefl_passage" }
    );
    expect(decision.route).toBe("C");
    expect(decision.reason).toBe("no-source-text");
  });
});

describe("Route C fallback tagging (SCEN-READ-15)", () => {
  beforeEach(() => {
    mockState.create.mockReset();
  });

  it("records generation_route and vocab tier focus for a Route C exam passage", async () => {
    mockState.create.mockResolvedValue(
      makeCompletion(
        JSON.stringify({
          title: "Deep Sea Vents",
          content: makeWords(700),
          summary: "Hydrothermal vent ecosystems.",
          scene_description: "A vent chimney under the ocean.",
          word_count: 700,
          estimated_minutes: 5,
          difficulty: 4,
          questions: [
            {
              question_text: "What is the main idea?",
              question_type: "main_idea",
              options: [
                { label: "A", text: "a" },
                { label: "B", text: "b" },
                { label: "C", text: "c" },
                { label: "D", text: "d" },
              ],
              correct_answer: "A",
              difficulty: 3,
            },
          ],
        })
      )
    );

    const result = await generateReadingContent({
      topicKey: "deep-sea-vents",
      language: "en",
      category: "science",
      schoolGrade: 3,
      route: "C",
      passageProfile: "toefl_passage",
    });

    expect(result.article.generation_route).toBe("C");
    expect(result.article.passage_profile).toBe("toefl_passage");
    expect(result.article.vocab_tier_focus).toBe("tier_3");
  });

  it("Route A records the route and SSAT tier_2 focus", async () => {
    mockState.create.mockResolvedValue(makeCompletion(JSON.stringify({ questions: [] })));

    const result = await generateReadingContent({
      topicKey: "ssat-sample",
      language: "en",
      category: "literature",
      schoolGrade: 5,
      route: "A",
      sourceText: makeWords(320),
      passageProfile: "ssat_passage",
    });

    expect(result.article.generation_route).toBe("A");
    expect(result.article.vocab_tier_focus).toBe("tier_2");
    expect(result.article.passage_profile).toBe("ssat_passage");
  });

  it("explicit vocabTierFocus wins over the profile default", () => {
    expect(resolveVocabTierFocus({ passageProfile: "ssat_passage", vocabTierFocus: "tier_3" })).toBe("tier_3");
    expect(resolveVocabTierFocus({ passageProfile: "ssat_passage" })).toBe("tier_2");
    expect(resolveVocabTierFocus({})).toBeUndefined();
  });
});

describe("Evidence span normalization", () => {
  it("parses a valid evidence anchor", () => {
    expect(normalizeEvidenceSpan({ paragraph_index: 2, quote: "the vent" })).toEqual({
      paragraph_index: 2,
      quote: "the vent",
    });
  });

  it("rejects malformed anchors (SCEN-READ-10 path)", () => {
    expect(normalizeEvidenceSpan(null)).toBeNull();
    expect(normalizeEvidenceSpan("nope")).toBeNull();
    expect(normalizeEvidenceSpan({ paragraph_index: -1, quote: "x" })).toBeNull();
    expect(normalizeEvidenceSpan({ paragraph_index: 0, quote: "  " })).toBeNull();
    expect(normalizeEvidenceSpan([1, 2])).toBeNull();
  });

  it("normalizeQuestions carries evidence spans through", () => {
    const qs = normalizeQuestions({
      questions: [
        {
          question_text: "Which sentence best fits?",
          question_type: "insert_text",
          options: [{ label: "A", text: "a" }],
          correct_answer: "A",
          evidence_span: { paragraph_index: 1, quote: "quoted span" },
        },
      ],
    });
    expect(qs[0].question_type).toBe("insert_text");
    expect(qs[0].evidence_span).toEqual({ paragraph_index: 1, quote: "quoted span" });
  });
});

describe("Profile registry shape", () => {
  it("exposes exactly the three supported profiles", () => {
    expect(Object.keys(PASSAGE_PROFILES).sort()).toEqual(
      ["general_ib", "ssat_passage", "toefl_passage"].sort()
    );
  });
});
