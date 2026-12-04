import { describe, expect, it } from "vitest";
import {
  SCORE_BAND_METHOD,
  accuracyOf,
  answeredCount,
  attemptConfidence,
  readToeflSpeakingRubric,
  readToeflWritingRubric,
  rubricConfidence,
  ssatAccuracyBand,
  toeflAccuracyBand,
  toeflRubricBand,
  totalBand,
  TOEFL_SPEAKING_MAX_OVERALL,
  TOEFL_TOTAL_MAX,
  TOEFL_TOTAL_MIN,
  TOEFL_WRITING_MAX_OVERALL,
  SSAT_TOTAL_MAX,
  SSAT_TOTAL_MIN,
} from "@/lib/prep/score-band";

/**
 * Pure score-band heuristic (SCEN-BAND-04..11). No database and no route:
 * every assertion pins the frozen formula so a silent change cannot ship.
 */

describe("answered samples never count skips", () => {
  it("counts only correct + incorrect and treats an empty sample as no accuracy", () => {
    expect(answeredCount({ correct: 3, incorrect: 2 })).toBe(5);
    expect(answeredCount({ correct: 0, incorrect: 0 })).toBe(0);
    expect(accuracyOf({ correct: 0, incorrect: 0 })).toBeNull();
    expect(accuracyOf({ correct: 3, incorrect: 1 })).toBe(0.75);
    // Negative or fractional values cannot inflate a sample.
    expect(answeredCount({ correct: -4, incorrect: 2.7 })).toBe(2);
  });
});

describe("SCEN-BAND-11: confidence follows sample size", () => {
  it("uses 5 / 10 / 30 answered items for low / medium / high", () => {
    expect(attemptConfidence(0)).toBeNull();
    expect(attemptConfidence(4)).toBeNull();
    expect(attemptConfidence(5)).toBe("low");
    expect(attemptConfidence(9)).toBe("low");
    expect(attemptConfidence(10)).toBe("medium");
    expect(attemptConfidence(29)).toBe("medium");
    expect(attemptConfidence(30)).toBe("high");
    expect(attemptConfidence(500)).toBe("high");
  });

  it("needs 1–2 graded responses for low and 3+ for medium (no high)", () => {
    expect(rubricConfidence(0)).toBeNull();
    expect(rubricConfidence(1)).toBe("low");
    expect(rubricConfidence(2)).toBe("low");
    expect(rubricConfidence(3)).toBe("medium");
    expect(rubricConfidence(50)).toBe("medium");
  });
});

describe("SCEN-BAND-10: insufficient data is explicit", () => {
  it("returns no band for an empty or too-small accuracy sample", () => {
    expect(ssatAccuracyBand({ correct: 0, incorrect: 0 })).toEqual({
      status: "insufficient_data",
      sampleSize: 0,
      reason: "no_answers",
    });
    const small = ssatAccuracyBand({ correct: 3, incorrect: 1 });
    expect(small).toEqual({
      status: "insufficient_data",
      sampleSize: 4,
      reason: "fewer_than_five_answers",
    });
    expect(small).not.toHaveProperty("band");
  });

  it("returns no band when no rubric is graded", () => {
    expect(
      toeflRubricBand({ overall: null, maxOverall: TOEFL_WRITING_MAX_OVERALL, graded: 0 })
    ).toEqual({ status: "insufficient_data", sampleSize: 0, reason: "no_graded_rubric" });
    expect(
      toeflRubricBand({ overall: 4, maxOverall: TOEFL_WRITING_MAX_OVERALL, graded: 0 })
    ).toEqual({ status: "insufficient_data", sampleSize: 0, reason: "no_graded_rubric" });
  });
});

describe("SCEN-BAND-07: SSAT section bands use 440 + accuracy × 270", () => {
  it("rounds to the nearest 10 and widens by ±30", () => {
    // 440 + 0.75 * 270 = 642.5 -> 640; band 610–670.
    expect(ssatAccuracyBand({ correct: 15, incorrect: 5 })).toEqual({
      status: "estimated",
      band: { low: 610, high: 670 },
      confidence: "medium",
      sampleSize: 20,
      method: SCORE_BAND_METHOD,
    });
  });

  it("clamps the band to 440–710 at both extremes", () => {
    expect(ssatAccuracyBand({ correct: 5, incorrect: 0 })).toMatchObject({
      band: { low: 680, high: 710 },
      confidence: "low",
    });
    expect(ssatAccuracyBand({ correct: 0, incorrect: 5 })).toMatchObject({
      band: { low: 440, high: 470 },
    });
  });

  it("covers the stated 440–710 range and never returns an official score", () => {
    const band = ssatAccuracyBand({ correct: 30, incorrect: 0 });
    expect(band).toMatchObject({
      status: "estimated",
      band: { low: 680, high: 710 },
      confidence: "high",
      method: "accuracy_heuristic_v1",
    });
    expect(band).not.toHaveProperty("official");
  });
});

describe("SCEN-BAND-04: TOEFL accuracy sections use accuracy × 30", () => {
  it("derives a 0–30 band with ±3 width and sample-sized confidence", () => {
    // 0.8 * 30 = 24 -> band 21–27.
    expect(toeflAccuracyBand({ correct: 8, incorrect: 2 })).toEqual({
      status: "estimated",
      band: { low: 21, high: 27 },
      confidence: "medium",
      sampleSize: 10,
      method: SCORE_BAND_METHOD,
    });
    expect(toeflAccuracyBand({ correct: 30, incorrect: 0 })).toMatchObject({
      band: { low: 27, high: 30 },
      confidence: "high",
    });
    expect(toeflAccuracyBand({ correct: 0, incorrect: 5 })).toMatchObject({
      band: { low: 0, high: 3 },
    });
  });
});

describe("SCEN-BAND-05: rubric-based TOEFL sections map the stored overall", () => {
  it("maps a five-dimension writing overall onto 0–30", () => {
    // 4 / 5 * 30 = 24 -> band 21–27; one graded response is low confidence.
    expect(
      toeflRubricBand({ overall: 4, maxOverall: TOEFL_WRITING_MAX_OVERALL, graded: 1 })
    ).toEqual({
      status: "estimated",
      band: { low: 21, high: 27 },
      confidence: "low",
      sampleSize: 1,
      method: SCORE_BAND_METHOD,
    });
    expect(
      toeflRubricBand({ overall: 5, maxOverall: TOEFL_WRITING_MAX_OVERALL, graded: 3 })
    ).toMatchObject({ band: { low: 27, high: 30 }, confidence: "medium" });
  });

  it("maps a four-dimension speaking overall onto 0–30 without inventing an attempt count", () => {
    // 3 / 4 * 30 = 22.5 -> 23 -> band 20–26.
    expect(
      toeflRubricBand({ overall: 3, maxOverall: TOEFL_SPEAKING_MAX_OVERALL, graded: 2 })
    ).toEqual({
      status: "estimated",
      band: { low: 20, high: 26 },
      confidence: "low",
      sampleSize: 2,
      method: SCORE_BAND_METHOD,
    });
    expect(
      toeflRubricBand({ overall: 4, maxOverall: TOEFL_SPEAKING_MAX_OVERALL, graded: 3 })
    ).toMatchObject({ band: { low: 27, high: 30 }, confidence: "medium" });
  });

  it("reads only well-formed stored rubric snapshots", () => {
    const writing = {
      task_fulfillment: 4,
      organization: 3,
      language_use: 4,
      development_and_accuracy: 3,
      overall: 4,
    };
    expect(readToeflWritingRubric(writing)).toEqual(writing);
    expect(readToeflWritingRubric({ ...writing, overall: 6 })).toBeNull();
    expect(readToeflWritingRubric({ ...writing, organization: "3" })).toBeNull();
    expect(readToeflWritingRubric(null)).toBeNull();

    const speaking = {
      delivery: 3,
      language_use: 3,
      topic_development: 2,
      overall: 3,
    };
    expect(readToeflSpeakingRubric(speaking)).toEqual(speaking);
    expect(readToeflSpeakingRubric({ ...speaking, delivery: 5 })).toBeNull();
    expect(readToeflSpeakingRubric([speaking])).toBeNull();
  });
});

describe("SCEN-BAND-08: prep attempts and quiz answers share the reading sample", () => {
  it("sums both sources before applying confidence and accuracy", () => {
    // 2 prep reading answers + 3 exam-quiz answers = 5 answered (low).
    const combined = { correct: 1 + 2, incorrect: 1 + 1 };
    expect(answeredCount(combined)).toBe(5);
    expect(ssatAccuracyBand(combined)).toEqual({
      status: "estimated",
      band: { low: 570, high: 630 },
      confidence: "low",
      sampleSize: 5,
      method: SCORE_BAND_METHOD,
    });
  });
});

describe("SCEN-BAND-06 / SCEN-BAND-09: totals sum only estimated sections", () => {
  it("sums TOEFL section lows and highs and does not add a zero for a missing section", () => {
    const reading = toeflAccuracyBand({ correct: 8, incorrect: 2 }); // 21–27
    const total = totalBand([reading], TOEFL_TOTAL_MIN, TOEFL_TOTAL_MAX);
    expect(total).toEqual({
      status: "estimated",
      band: { low: 21, high: 27 },
      confidence: "medium",
      sampleSize: 10,
      method: SCORE_BAND_METHOD,
    });
  });

  it("sums SSAT sections and clamps the total to 1320–2130", () => {
    const verbal = ssatAccuracyBand({ correct: 15, incorrect: 5 }); // 610–670
    const quantitative = ssatAccuracyBand({ correct: 20, incorrect: 10 }); // 590–650
    const reading = ssatAccuracyBand({ correct: 5, incorrect: 0 }); // 680–710
    const total = totalBand([verbal, quantitative, reading], SSAT_TOTAL_MIN, SSAT_TOTAL_MAX);
    // Raw sum 1880–2030, inside the clamp; the 5-answer reading section sets the weakest confidence.
    expect(total).toMatchObject({
      band: { low: 1880, high: 2030 },
      confidence: "low",
      sampleSize: 55,
    });

    const huge = totalBand(
      [
        { status: "estimated", band: { low: 710, high: 710 }, confidence: "high", sampleSize: 30, method: SCORE_BAND_METHOD },
        { status: "estimated", band: { low: 710, high: 710 }, confidence: "high", sampleSize: 30, method: SCORE_BAND_METHOD },
        { status: "estimated", band: { low: 710, high: 710 }, confidence: "high", sampleSize: 30, method: SCORE_BAND_METHOD },
      ],
      SSAT_TOTAL_MIN,
      SSAT_TOTAL_MAX
    );
    expect(huge).toMatchObject({ band: { low: 2130, high: 2130 }, confidence: "high" });
  });

  it("uses the weakest contributing confidence and reports no_section_data when empty", () => {
    const low = toeflAccuracyBand({ correct: 4, incorrect: 1 }); // 5 answered, low
    const high = toeflAccuracyBand({ correct: 30, incorrect: 0 }); // high
    expect(totalBand([low, high], TOEFL_TOTAL_MIN, TOEFL_TOTAL_MAX)).toMatchObject({
      confidence: "low",
      sampleSize: 35,
    });
    expect(totalBand([], TOEFL_TOTAL_MIN, TOEFL_TOTAL_MAX)).toEqual({
      status: "insufficient_data",
      sampleSize: 0,
      reason: "no_section_data",
    });
  });
});
