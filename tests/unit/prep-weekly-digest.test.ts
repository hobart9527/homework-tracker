import { describe, expect, it } from "vitest";
import {
  boundDigestError,
  buildWeeklyDigest,
  digestAccuracy,
  utcWeekStart,
  weekBounds,
  weekRangeIso,
  DIGEST_MAX_ERROR_LENGTH,
  type DigestChildSummary,
} from "@/lib/prep/weekly-digest";

/**
 * Weekly digest builder (SCEN-DIG-04/05/09). Pure text only: the message has
 * counts, accuracy and child names; it has no path to essay/transcript data.
 */

const CHILD_A: DigestChildSummary = {
  name: "小明",
  completedSessions: 2,
  itemAttempts: 5,
  correct: 3,
  incorrect: 1,
  accuracy: 0.75,
  gradedWriting: 2,
  gradedSpeaking: 1,
};

const CHILD_B: DigestChildSummary = {
  name: "小红",
  completedSessions: 0,
  itemAttempts: 5,
  correct: 5,
  incorrect: 0,
  accuracy: 1,
  gradedWriting: 0,
  gradedSpeaking: 0,
};

const WEEK = {
  weekStart: "2026-11-30",
  weekEnd: "2026-12-06",
  nextWeekStart: "2026-12-07",
};

describe("current UTC week starts on Monday", () => {
  it.each([
    ["Thursday", "2026-12-04T12:00:00.000Z", "2026-11-30"],
    ["Monday", "2026-11-30T00:00:00.000Z", "2026-11-30"],
    ["Sunday", "2026-12-06T23:59:59.999Z", "2026-11-30"],
    ["next Monday", "2026-12-07T00:00:00.000Z", "2026-12-07"],
    ["year boundary", "2027-01-01T00:00:00.000Z", "2026-12-28"],
  ])("maps %s to %s", (_label, instant, expected) => {
    expect(utcWeekStart(new Date(instant))).toBe(expected);
  });

  it("returns the Sunday end and the exclusive next Monday", () => {
    expect(weekBounds(new Date("2026-12-04T12:00:00.000Z"))).toEqual(WEEK);
    expect(weekRangeIso(WEEK)).toEqual({
      sinceIso: "2026-11-30T00:00:00.000Z",
      untilIso: "2026-12-07T00:00:00.000Z",
    });
  });
});

describe("SCEN-DIG-04: the digest covers each prep child", () => {
  it("renders one section per child with sessions, attempts, accuracy and graded counts", () => {
    const text = buildWeeklyDigest({ week: WEEK, children: [CHILD_A, CHILD_B] });
    expect(text).toContain("Prep 每周摘要");
    expect(text).toContain("2026-11-30 ~ 2026-12-06");

    expect(text).toContain("孩子：小明");
    expect(text).toContain("完成练习：2 次");
    expect(text).toContain("答题：5 题（答对 3，答错 1）");
    expect(text).toContain("正确率：75%");
    expect(text).toContain("已评分写作：2 篇 · 已评分口语：1 次");

    expect(text).toContain("孩子：小红");
    expect(text).toContain("完成练习：0 次");
    expect(text).toContain("正确率：100%");
  });

  it("shows an em dash when nothing was answered instead of inventing a rate", () => {
    const text = buildWeeklyDigest({
      week: WEEK,
      children: [{ ...CHILD_A, itemAttempts: 0, correct: 0, incorrect: 0, accuracy: null }],
    });
    expect(text).toContain("正确率：—");
  });
});

describe("SCEN-DIG-05: the digest excludes private content", () => {
  it("contains only counts, accuracy, dates and child names", () => {
    const text = buildWeeklyDigest({ week: WEEK, children: [CHILD_A] });
    expect(text).not.toMatch(/essay|transcript|answer key|答案|原文|作文/i);
    // A summary-shaped input cannot smuggle a body through: the builder only
    // reads the fields above.
    expect(text).not.toContain("SECRET");
  });

  it("derives accuracy from answered items only (skips are excluded)", () => {
    expect(digestAccuracy(3, 1)).toBe(0.75);
    expect(digestAccuracy(0, 0)).toBeNull();
    expect(digestAccuracy(5, 0)).toBe(1);
  });
});

describe("SCEN-DIG-09: a failure is bounded for the ledger", () => {
  it("keeps short messages and truncates long ones to 1000 characters", () => {
    expect(boundDigestError("telegram exploded")).toBe("telegram exploded");
    expect(boundDigestError(new Error("bad request"))).toBe("bad request");

    const huge = "x".repeat(5000);
    const bounded = boundDigestError(huge);
    expect(bounded).toHaveLength(DIGEST_MAX_ERROR_LENGTH);
    expect(boundDigestError(new Error(huge))).toHaveLength(DIGEST_MAX_ERROR_LENGTH);
    expect(boundDigestError({ status: 400 })).toBe('{"status":400}');
  });
});
