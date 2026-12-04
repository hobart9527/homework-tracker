"use client";

import { useEffect, useState } from "react";
import { Card } from "@/components/ui/Card";
import type { ReadingQuestionType } from "@/lib/reading/types";
import {
  describeInsightsLoadFailure,
  describeScoreBandLoadFailure,
  fetchParentPrepInsights,
  fetchParentPrepScoreBand,
  type ParentPrepInsights,
  type ParentScoreBand,
  type ScoreBandSection,
  type VocabSeriesPoint,
} from "./prepParentClient";

/**
 * Parent Prep insights view (SCEN-SESS-13): consumes
 * GET /api/prep/parent-insights for the selected child and renders the four
 * metric groups exactly as returned. A failed request renders an explicit
 * error state with a retry, an empty group renders an explicit empty state,
 * and no predicted or scaled score is ever shown.
 */

// Chinese labels for the canonical reading question types. Mirrors the
// private `typeLabels` map in src/components/reading/QuizView.tsx — see the
// Follow-up note about lifting that map to a shared owner.
const READING_TYPE_LABELS: Record<ReadingQuestionType, string> = {
  main_idea: "主旨题",
  detail: "细节题",
  inference: "推理题",
  vocabulary: "词汇题",
  sequence: "排序题",
  tone_attitude: "态度题",
  literary_device: "修辞题",
  insert_text: "插入题",
  negative_factual: "否定事实题",
  prose_summary: "摘要题",
};

const VERBAL_TYPE_LABELS: Record<string, string> = {
  synonym: "同义词",
  analogy: "类比",
};

export function questionTypeLabel(domain: string, questionType: string): string {
  if (domain === "reading") {
    return READING_TYPE_LABELS[questionType as ReadingQuestionType] ?? questionType;
  }
  return VERBAL_TYPE_LABELS[questionType] ?? questionType;
}

export function formatPercent(value: number | null): string {
  if (value == null) return "—";
  return `${Math.round(value * 100)}%`;
}

/** Signed net points: "+0.75", "0", "-0.25". */
export function formatPoints(value: number): string {
  if (value > 0) return `+${value}`;
  return `${value}`;
}

// ---------------------------------------------------------------------------
// Vocabulary mastery sparkline
// ---------------------------------------------------------------------------

export type MasterySegment = {
  /** SVG path data for one unbroken run of days with data. */
  d: string;
  points: Array<{ x: number; y: number; date: string; masteryRate: number }>;
};

/**
 * Builds the sparkline geometry for the mastery-rate series. Days with no
 * cards (masteryRate null) break the line: nothing is interpolated across a
 * gap, so the curve never draws data the server did not send.
 */
export function buildMasterySegments(
  series: VocabSeriesPoint[],
  width: number,
  height: number,
  padding: number
): MasterySegment[] {
  const usable = width - padding * 2;
  const usableHeight = height - padding * 2;
  const last = series.length - 1;
  const segments: MasterySegment[] = [];
  let current: MasterySegment | null = null;

  series.forEach((point, index) => {
    if (point.masteryRate == null || last === 0) {
      if (current) segments.push(current);
      current = null;
      return;
    }
    const x = padding + (usable * index) / last;
    const y = height - padding - point.masteryRate * usableHeight;
    const entry = { x, y, date: point.date, masteryRate: point.masteryRate };
    if (!current) {
      current = { d: `M ${x} ${y}`, points: [entry] };
    } else {
      current.d += ` L ${x} ${y}`;
      current.points.push(entry);
    }
  });
  if (current) segments.push(current);
  return segments;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type LoadState =
  | { phase: "loading" }
  | { phase: "error"; status: number }
  | { phase: "ready"; insights: ParentPrepInsights };

export function PrepInsightsPanel({
  childId,
  childName,
}: {
  childId: string;
  childName: string;
}) {
  const [state, setState] = useState<LoadState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ phase: "loading" });
    fetchParentPrepInsights(childId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setState({ phase: "ready", insights: result.insights });
      } else {
        setState({ phase: "error", status: result.status });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [childId, attempt]);

  if (state.phase === "loading") {
    return (
      <Card data-testid="insights-loading" className="text-center text-ui-sm text-ink-500">
        正在加载 {childName} 的 Prep 洞察…
      </Card>
    );
  }

  if (state.phase === "error") {
    return (
      <Card data-testid="insights-error">
        <div className="space-y-3 text-center">
          <p className="text-ui-sm text-coral-600" role="alert">
            {describeInsightsLoadFailure(state.status)}
          </p>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
            data-testid="insights-retry"
            className="rounded-radius-md border-2 border-forest-200 px-space-4 py-space-2 text-ui-sm font-medium text-forest-600 min-h-[44px] hover:bg-forest-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            重试
          </button>
        </div>
      </Card>
    );
  }

  const { insights } = state;
  return (
    <div className="space-y-space-4" data-testid="insights-content">
      <Card>
        <p className="text-ui-sm text-ink-500" data-testid="insights-window">
          {childName} · 近 {insights.windowDays} 天（{insights.windowStart} 起）
        </p>
        {insights.truncated ? (
          <p className="mt-1 text-ui-xs text-honey-700" data-testid="insights-truncated">
            记录量较大，统计仅覆盖部分记录，实际数据可能更多。
          </p>
        ) : null}
        {!insights.prepEnabled ? (
          <p className="mt-1 text-ui-xs text-ink-500" data-testid="insights-disabled-note">
            该孩子当前未开启 Prep Studio，以下为已保存的历史数据。
          </p>
        ) : null}
      </Card>

      <QuestionTypesCard insights={insights} />
      <ScoreBandCard childId={childId} />
      <ToeflWritingCard insights={insights} />
      <ToeflSpeakingCard insights={insights} />
      <VocabularyCard insights={insights} />
      <WpmCard insights={insights} />
      <SkipGuessCard insights={insights} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Score-band estimate (parent-only; loaded from GET /api/prep/score-band)
// ---------------------------------------------------------------------------

type ScoreBandLoadState =
  | { phase: "loading" }
  | { phase: "error"; status: number }
  | { phase: "ready"; band: ParentScoreBand };

const CONFIDENCE_LABELS: Record<"low" | "medium" | "high", string> = {
  low: "低",
  medium: "中",
  high: "高",
};

function insufficientText(section: Extract<ScoreBandSection, { status: "insufficient_data" }>): string {
  switch (section.reason) {
    case "no_graded_rubric":
      return `数据不足（已评分 ${section.sampleSize} 份）`;
    case "no_answers":
    case "fewer_than_five_answers":
      return `数据不足（已答 ${section.sampleSize} 题）`;
    default:
      return "暂无足够数据";
  }
}

function ScoreBandRow({
  label,
  section,
  testId,
}: {
  label: string;
  section: ScoreBandSection;
  testId: string;
}) {
  if (section.status === "insufficient_data") {
    return (
      <div
        className="flex items-center justify-between gap-2 text-ui-sm text-ink-500"
        data-testid={testId}
        data-status="insufficient_data"
      >
        <dt>{label}</dt>
        <dd>{insufficientText(section)}</dd>
      </div>
    );
  }
  return (
    <div
      className="flex items-center justify-between gap-2 text-ui-sm"
      data-testid={testId}
      data-status="estimated"
    >
      <dt className="text-ink-600">{label}</dt>
      <dd className="text-right font-medium text-forest-800">
        {section.band.low}–{section.band.high}
        <span className="ml-2 font-normal text-ink-500">
          置信度 {CONFIDENCE_LABELS[section.confidence]} · 样本 {section.sampleSize}
        </span>
      </dd>
    </div>
  );
}

function ScoreBandCard({ childId }: { childId: string }) {
  const [state, setState] = useState<ScoreBandLoadState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ phase: "loading" });
    fetchParentPrepScoreBand(childId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setState({ phase: "ready", band: result.band });
      } else {
        setState({ phase: "error", status: result.status });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [childId, attempt]);

  return (
    <Card data-testid="insights-score-band">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">分数区间估算</h2>
          <p className="mt-1 text-ui-xs text-ink-500" data-testid="score-band-estimate-label">
            估算区间（非官方分数），仅供家长参考，不是考试机构给出的成绩。
          </p>
        </div>

        {state.phase === "loading" ? (
          <p className="text-ui-sm text-ink-500" data-testid="score-band-loading">
            正在加载分数区间…
          </p>
        ) : state.phase === "error" ? (
          <div className="space-y-2 text-center">
            <p className="text-ui-sm text-coral-600" role="alert" data-testid="score-band-error">
              {describeScoreBandLoadFailure(state.status)}
            </p>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              data-testid="score-band-retry"
              className="rounded-radius-md border-2 border-forest-200 px-space-4 py-space-2 text-ui-sm font-medium text-forest-600 min-h-[44px] hover:bg-forest-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
            >
              重试
            </button>
          </div>
        ) : (
          <>
            {state.band.truncated ? (
              <p className="text-ui-xs text-honey-700" data-testid="score-band-truncated">
                记录量较大，估算仅覆盖部分记录，实际数据可能更多。
              </p>
            ) : null}

            <section aria-labelledby="score-band-ssat-heading" className="space-y-2">
              <h3 id="score-band-ssat-heading" className="text-ui-sm font-bold text-forest-700">
                SSAT
              </h3>
              <dl className="space-y-2">
                <ScoreBandRow
                  label="词汇"
                  section={state.band.ssat.sections.verbal}
                  testId="score-band-ssat-verbal"
                />
                <ScoreBandRow
                  label="数学"
                  section={state.band.ssat.sections.quantitative}
                  testId="score-band-ssat-quantitative"
                />
                <ScoreBandRow
                  label="阅读"
                  section={state.band.ssat.sections.reading}
                  testId="score-band-ssat-reading"
                />
                <ScoreBandRow
                  label="总分"
                  section={state.band.ssat.total}
                  testId="score-band-ssat-total"
                />
              </dl>
            </section>

            <section aria-labelledby="score-band-toefl-heading" className="space-y-2">
              <h3 id="score-band-toefl-heading" className="text-ui-sm font-bold text-forest-700">
                TOEFL
              </h3>
              <dl className="space-y-2">
                <ScoreBandRow
                  label="阅读"
                  section={state.band.toefl.sections.reading}
                  testId="score-band-toefl-reading"
                />
                <ScoreBandRow
                  label="听力"
                  section={state.band.toefl.sections.listening}
                  testId="score-band-toefl-listening"
                />
                <ScoreBandRow
                  label="写作"
                  section={state.band.toefl.sections.writing}
                  testId="score-band-toefl-writing"
                />
                <ScoreBandRow
                  label="口语"
                  section={state.band.toefl.sections.speaking}
                  testId="score-band-toefl-speaking"
                />
                <ScoreBandRow
                  label="总分"
                  section={state.band.toefl.total}
                  testId="score-band-toefl-total"
                />
              </dl>
            </section>

            <p className="text-ui-xs text-ink-500" data-testid="score-band-method">
              方法：{state.band.method} · {state.band.note}
            </p>
          </>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Group cards
// ---------------------------------------------------------------------------

function QuestionTypesCard({ insights }: { insights: ParentPrepInsights }) {
  const { questionTypes } = insights;
  return (
    <Card data-testid="insights-question-types">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">题型正确率</h2>
          <p className="mt-1 text-ui-xs text-ink-500">
            阅读部分只统计 SSAT / TOEFL 考试篇章（与每日混练同一范围）。
          </p>
        </div>

        {questionTypes.rows.length === 0 ? (
          <p className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500" data-testid="insights-qt-empty">
            近 {insights.windowDays} 天没有可统计的答题记录。
          </p>
        ) : (
          <table className="w-full text-ui-sm">
            <thead>
              <tr className="text-left text-ui-xs text-ink-500">
                <th className="pb-2 pr-2 font-medium">题型</th>
                <th className="pb-2 pr-2 font-medium text-right">答对</th>
                <th className="pb-2 pr-2 font-medium text-right">答错</th>
                <th className="pb-2 pr-2 font-medium text-right">跳过</th>
                <th className="pb-2 font-medium text-right">正确率</th>
              </tr>
            </thead>
            <tbody>
              {questionTypes.rows.map((row) => (
                <tr key={row.key} data-testid="qt-row" data-key={row.key} className="border-t border-ink-100">
                  <td className="py-2 pr-2 text-forest-700">
                    {row.domain === "reading" ? "阅读 · " : "语文 · "}
                    {questionTypeLabel(row.domain, row.questionType)}
                  </td>
                  <td className="py-2 pr-2 text-right">{row.correct}</td>
                  <td className="py-2 pr-2 text-right">{row.incorrect}</td>
                  <td className="py-2 pr-2 text-right">{row.skipped}</td>
                  <td className="py-2 text-right font-medium">{formatPercent(row.accuracy)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {questionTypes.unclassified > 0 ? (
          <p className="text-ui-xs text-ink-500" data-testid="insights-qt-unclassified">
            另有 {questionTypes.unclassified} 条阅读记录无法确定题型，未计入上表。
          </p>
        ) : null}
      </div>
    </Card>
  );
}

const TOEFL_WRITING_DIMENSIONS = [
  ["task_fulfillment", "任务完成度"],
  ["organization", "结构"],
  ["language_use", "语言运用"],
  ["development_and_accuracy", "展开与准确性"],
  ["overall", "总体"],
] as const;

function ToeflWritingCard({ insights }: { insights: ParentPrepInsights }) {
  const { toeflWriting } = insights;
  return (
    <Card data-testid="insights-toefl-writing">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">TOEFL 写作</h2>
          <p className="mt-1 text-ui-xs text-ink-500">
            综合写作与学术讨论写作的练习记录，显示最近一次已评分的评分维度。这里不是考试分数。
          </p>
        </div>

        {toeflWriting.submissions === 0 ? (
          <p
            className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500"
            data-testid="insights-toefl-writing-empty"
          >
            还没有 TOEFL 写作记录。孩子完成写作练习后会显示在这里。
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Metric
                label="提交次数"
                value={String(toeflWriting.submissions)}
                testId="toefl-writing-submissions"
              />
              <Metric
                label="已评分"
                value={String(toeflWriting.graded)}
                testId="toefl-writing-graded"
              />
              <Metric
                label="最近评分"
                value={toeflWriting.latestGradedAt?.slice(0, 10) ?? "—"}
                testId="toefl-writing-graded-at"
              />
            </div>

            {toeflWriting.latestRubric ? (
              <dl className="space-y-2 text-ui-sm" data-testid="toefl-writing-rubric">
                {TOEFL_WRITING_DIMENSIONS.map(([dimension, label]) => (
                  <div
                    key={dimension}
                    className="flex items-center justify-between"
                    data-testid={`toefl-writing-dimension-${dimension}`}
                  >
                    <dt className="text-ink-600">{label}</dt>
                    <dd className="font-medium text-forest-800">
                      {toeflWriting.latestRubric![dimension]} / 5
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p
                className="text-ui-sm text-ink-500"
                data-testid="toefl-writing-no-rubric"
              >
                还没有已评分的 TOEFL 写作，暂不显示评分维度。
              </p>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

const TOEFL_SPEAKING_DIMENSIONS = [
  ["delivery", "表达"],
  ["language_use", "语言运用"],
  ["topic_development", "话题展开"],
  ["overall", "总体"],
] as const;

function ToeflSpeakingCard({ insights }: { insights: ParentPrepInsights }) {
  const { toeflSpeaking } = insights;
  return (
    <Card data-testid="insights-toefl-speaking">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">TOEFL 口语</h2>
          <p className="mt-1 text-ui-xs text-ink-500">
            独立口语与综合口语的练习记录，显示最近一次已评分的评分维度。这里不是考试分数。
          </p>
        </div>

        {toeflSpeaking.submissions === 0 ? (
          <p
            className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500"
            data-testid="insights-toefl-speaking-empty"
          >
            还没有 TOEFL 口语记录。孩子完成口语练习后会显示在这里。
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Metric
                label="提交次数"
                value={String(toeflSpeaking.submissions)}
                testId="toefl-speaking-submissions"
              />
              <Metric
                label="已评分"
                value={String(toeflSpeaking.graded)}
                testId="toefl-speaking-graded"
              />
              <Metric
                label="最近评分"
                value={toeflSpeaking.latestGradedAt?.slice(0, 10) ?? "—"}
                testId="toefl-speaking-graded-at"
              />
            </div>

            {toeflSpeaking.latestRubric ? (
              <dl className="space-y-2 text-ui-sm" data-testid="toefl-speaking-rubric">
                {TOEFL_SPEAKING_DIMENSIONS.map(([dimension, label]) => (
                  <div
                    key={dimension}
                    className="flex items-center justify-between"
                    data-testid={`toefl-speaking-dimension-${dimension}`}
                  >
                    <dt className="text-ink-600">{label}</dt>
                    <dd className="font-medium text-forest-800">
                      {toeflSpeaking.latestRubric![dimension]} / 4
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p
                className="text-ui-sm text-ink-500"
                data-testid="toefl-speaking-no-rubric"
              >
                还没有已评分的 TOEFL 口语，暂不显示评分维度。
              </p>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function VocabularyCard({ insights }: { insights: ParentPrepInsights }) {
  const { vocabulary } = insights;
  const segments = buildMasterySegments(vocabulary.series, 600, 120, 24);
  const firstWithData = vocabulary.series.find((point) => point.masteryRate != null);
  const lastWithData = [...vocabulary.series].reverse().find((point) => point.masteryRate != null);

  return (
    <Card data-testid="insights-vocabulary">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">Tier-2 词汇掌握</h2>
          <p className="mt-1 text-ui-xs text-ink-500">
            已掌握 = 复习间隔 ≥ {vocabulary.masteredIntervalDays} 天（约 6 次连续答对）。
          </p>
        </div>

        {vocabulary.total === 0 ? (
          <p className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500" data-testid="insights-vocab-empty">
            还没有 Tier-2 词卡。孩子在阅读中查词收藏后会显示在这里。
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Metric label="词卡总数" value={String(vocabulary.total)} testId="vocab-total" />
              <Metric label="已掌握" value={String(vocabulary.mastered)} testId="vocab-mastered" />
              <Metric label="学习中" value={String(vocabulary.learning)} testId="vocab-learning" />
              <Metric label="未开始" value={String(vocabulary.new)} testId="vocab-new" />
            </div>
            <p className="text-ui-sm text-forest-700" data-testid="vocab-mastery-rate">
              当前掌握率：<span className="font-bold">{formatPercent(vocabulary.masteryRate)}</span>
            </p>

            <svg
              viewBox="0 0 600 120"
              className="h-28 w-full"
              role="img"
              aria-label={`Tier-2 掌握率曲线，从 ${formatPercent(firstWithData?.masteryRate ?? null)} 到 ${formatPercent(lastWithData?.masteryRate ?? null)}`}
              data-testid="insights-vocab-sparkline"
            >
              {[0, 0.5, 1].map((tick) => (
                <g key={tick}>
                  <line
                    x1={24}
                    x2={576}
                    y1={120 - 24 - tick * 72}
                    y2={120 - 24 - tick * 72}
                    stroke="#e7e5e4"
                    strokeWidth={1}
                  />
                  <text x={0} y={120 - 20 - tick * 72} fontSize={10} fill="#78716c">
                    {tick * 100}%
                  </text>
                </g>
              ))}
              {segments.map((segment) => (
                <path
                  key={segment.d}
                  d={segment.d}
                  fill="none"
                  stroke="#2f6d3a"
                  strokeWidth={2}
                  data-testid="sparkline-segment"
                />
              ))}
              {segments.flatMap((segment) =>
                segment.points.map((point) => (
                  <circle key={point.date} cx={point.x} cy={point.y} r={1.8} fill="#2f6d3a">
                    <title>{`${point.date}：${formatPercent(point.masteryRate)}`}</title>
                  </circle>
                ))
              )}
              {vocabulary.series.length > 0 ? (
                <>
                  <text x={24} y={116} fontSize={10} fill="#78716c">
                    {vocabulary.series[0].date.slice(5)}
                  </text>
                  <text x={560} y={116} fontSize={10} fill="#78716c">
                    {vocabulary.series[vocabulary.series.length - 1].date.slice(5)}
                  </text>
                </>
              ) : null}
            </svg>
            <p className="text-ui-xs text-ink-500" data-testid="vocab-method-note">
              曲线按最近一次复习日期回溯：今日值精确，历史日期为下界（更早的复习时间没有存储）。
            </p>
          </>
        )}
      </div>
    </Card>
  );
}

function WpmCard({ insights }: { insights: ParentPrepInsights }) {
  const { wpm } = insights;
  return (
    <Card data-testid="insights-wpm">
      <div className="space-y-2">
        <h2 className="font-bold text-forest-700">阅读速度（WPM）趋势</h2>
        {wpm.series.length === 0 ? (
          <div
            className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500"
            data-testid="insights-wpm-empty"
          >
            <p className="font-medium">暂无阅读速度数据。</p>
            {wpm.reason === "reading_duration_not_recorded" ? (
              <p className="mt-1">
                系统尚未记录阅读时长，所以不会用答题时间估算阅读速度，避免给出误导性的数字。
              </p>
            ) : null}
          </div>
        ) : (
          <ul className="text-ui-sm">
            {wpm.series.map((point) => (
              <li key={point.date}>
                {point.date}：{point.wpm} WPM（{point.wordCount} 词）
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function SkipGuessCard({ insights }: { insights: ParentPrepInsights }) {
  const { skipGuess } = insights;
  return (
    <Card data-testid="insights-skip-guess">
      <div className="space-y-3">
        <div>
          <h2 className="font-bold text-forest-700">跳过与猜测（SSAT 净分影响）</h2>
          <p className="mt-1 text-ui-xs text-ink-500">
            跳过记 0 分；答错扣 0.25 分。
          </p>
        </div>

        {skipGuess.attempts === 0 ? (
          <p className="rounded-radius-lg border border-dashed border-forest-200 bg-forest-50 px-space-4 py-5 text-ui-sm text-forest-500" data-testid="insights-sg-empty">
            近 {insights.windowDays} 天没有练习记录。
          </p>
        ) : (
          <dl className="space-y-2 text-ui-sm">
            <div className="flex items-center justify-between" data-testid="sg-skipped">
              <dt>跳过 {skipGuess.skipped} 题</dt>
              <dd className="font-medium">得分贡献 {formatPoints(skipGuess.skipNetPoints)}</dd>
            </div>
            <div className="flex items-center justify-between" data-testid="sg-flagged">
              <dt>
                标记猜测 {skipGuess.flaggedGuesses} 题（对 {skipGuess.flaggedCorrect}、错{" "}
                {skipGuess.flaggedIncorrect}）
              </dt>
              <dd className="font-medium">得分贡献 {formatPoints(skipGuess.guessNetPoints)}</dd>
            </div>
            <div className="flex items-center justify-between border-t border-ink-100 pt-2" data-testid="sg-delta">
              <dt>标记猜测相比跳过</dt>
              <dd className="font-medium">
                {skipGuess.guessMinusSkip >= 0 ? "多" : "少"} {formatPoints(Math.abs(skipGuess.guessMinusSkip)).replace("+", "")} 分
              </dd>
            </div>
            <div className="flex items-center justify-between" data-testid="sg-accuracy">
              <dt>标记猜测正确率</dt>
              <dd className="font-medium">
                {formatPercent(skipGuess.guessAccuracy)}
                {skipGuess.answeredAccuracy != null ? (
                  <span className="ml-2 font-normal text-ink-500">
                    （普通答题 {formatPercent(skipGuess.answeredAccuracy)}）
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>
        )}
      </div>
    </Card>
  );
}

function Metric({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <div className="rounded-radius-lg bg-forest-50 px-space-3 py-space-2" data-testid={testId}>
      <p className="text-ui-xs text-ink-500">{label}</p>
      <p className="text-ui-xl font-bold text-forest-800">{value}</p>
    </div>
  );
}
