/**
 * Prep weekly digest text builder (SCEN-DIG-04/05/07/09).
 *
 * Pure: the cron route supplies stored weekly counts and the module renders one
 * plain-text message per household. The digest carries only child names,
 * counts, accuracy and graded counts. It must never carry an essay, transcript,
 * answer key or another household's data, so this module has no access to such
 * fields by construction.
 */

/** Telegram's message cap is 4096; failures are bounded in the ledger too. */
export const DIGEST_MAX_ERROR_LENGTH = 1000;

export type DigestChildSummary = {
  name: string;
  completedSessions: number;
  itemAttempts: number;
  correct: number;
  incorrect: number;
  /** correct / (correct + incorrect), or null when nothing was answered. */
  accuracy: number | null;
  gradedWriting: number;
  gradedSpeaking: number;
};

export type DigestWeek = {
  /** UTC Monday, YYYY-MM-DD. */
  weekStart: string;
  /** UTC Sunday, YYYY-MM-DD. */
  weekEnd: string;
  /** Exclusive upper bound: next Monday, YYYY-MM-DD. */
  nextWeekStart: string;
};

function utcDateStringOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addUtcDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDateStringOf(d);
}

/** Current UTC week's Monday. Sunday belongs to the week that started 6 days earlier. */
export function utcWeekStart(now: Date): string {
  const day = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );
  const weekday = day.getUTCDay(); // 0 = Sunday
  const offset = weekday === 0 ? -6 : 1 - weekday;
  day.setUTCDate(day.getUTCDate() + offset);
  return utcDateStringOf(day);
}

export function weekBounds(now: Date): DigestWeek {
  const weekStart = utcWeekStart(now);
  return {
    weekStart,
    weekEnd: addUtcDays(weekStart, 6),
    nextWeekStart: addUtcDays(weekStart, 7),
  };
}

/** Boundary ISO timestamps for a week, used by the route's stored reads. */
export function weekRangeIso(week: DigestWeek): { sinceIso: string; untilIso: string } {
  return {
    sinceIso: `${week.weekStart}T00:00:00.000Z`,
    untilIso: `${week.nextWeekStart}T00:00:00.000Z`,
  };
}

export function digestAccuracy(correct: number, incorrect: number): number | null {
  const answered = Math.max(0, correct) + Math.max(0, incorrect);
  if (answered === 0) return null;
  return Math.max(0, correct) / answered;
}

function formatPercent(accuracy: number | null): string {
  if (accuracy == null) return "—";
  return `${Math.round(accuracy * 100)}%`;
}

function childSection(child: DigestChildSummary): string {
  return [
    `孩子：${child.name}`,
    `· 完成练习：${child.completedSessions} 次`,
    `· 答题：${child.itemAttempts} 题（答对 ${child.correct}，答错 ${child.incorrect}）`,
    `· 正确率：${formatPercent(child.accuracy)}`,
    `· 已评分写作：${child.gradedWriting} 篇 · 已评分口语：${child.gradedSpeaking} 次`,
  ].join("\n");
}

/**
 * One plain-text message for a household. An empty child list is not a valid
 * digest: the route records `skipped` instead of sending a blank message.
 */
export function buildWeeklyDigest(input: {
  week: DigestWeek;
  children: DigestChildSummary[];
}): string {
  const header = [
    "📊 Prep 每周摘要",
    `周期：${input.week.weekStart} ~ ${input.week.weekEnd}`,
  ];
  if (input.children.length === 0) return header.join("\n");
  return header.concat(input.children.map(childSection)).join("\n\n");
}

/** Bounds an error string at the ledger's 1000-character cap. */
export function boundDigestError(error: unknown): string {
  let message: string;
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  } else {
    try {
      message = JSON.stringify(error);
    } catch {
      message = String(error);
    }
  }
  if (message.length <= DIGEST_MAX_ERROR_LENGTH) return message;
  return message.slice(0, DIGEST_MAX_ERROR_LENGTH);
}
