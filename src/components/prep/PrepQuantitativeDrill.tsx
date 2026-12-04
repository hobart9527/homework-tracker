"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import {
  completePrepSession,
  resolveCheckinStatus,
  startPrepSession,
  type AttemptRecord,
  type CompletionResponse,
  type SessionAnswer,
} from "./prepClient";
import type { PrepCheckinStatus } from "./PrepCheckinBanner";
import PrepCheckinBanner from "./PrepCheckinBanner";
import { buildQuantitativeQueue, readPlan } from "./sessionPlan";
import { usePacingTimer } from "./usePacingTimer";

type QuantitativeItem = {
  id: string;
  domain: string;
  difficulty: string;
  stem: string;
  options: string[];
};

type Phase = "loading" | "drill" | "feedback" | "error";

const REQUESTED_ITEMS = 5;

/**
 * /prep/quantitative — SSAT Quantitative drill.
 *
 * One item at a time with a per-item pacing timer that resets on advance.
 * Options are plain strings; Skip records `skipped` (0 points) and the flag
 * records `flagged_guess` (a wrong guess costs -0.25). Grading happens only in
 * POST /api/prep/sessions/complete from stored item keys; explanations arrive
 * in the completion response after submission. No calculator, scratchpad
 * answer helper, or predicted exam score is offered anywhere.
 */
export default function PrepQuantitativeDrill() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [items, setItems] = useState<QuantitativeItem[]>([]);
  const [current, setCurrent] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [flagGuess, setFlagGuess] = useState(false);
  const [attempts, setAttempts] = useState<AttemptRecord[]>([]);
  const [completion, setCompletion] = useState<CompletionResponse | null>(null);
  const [checkinStatus, setCheckinStatus] = useState<PrepCheckinStatus | "unknown">("unknown");
  const [submitting, setSubmitting] = useState(false);

  const item = items[current] ?? null;
  const drillActive = phase === "drill" && item != null;

  // The reset key is the item id: advancing restarts the countdown and the
  // recorded elapsed time, so the previous item's clock never leaks forward.
  const timer = usePacingTimer(drillActive, item?.id);
  const timerStopRef = useRef(timer.stop);
  timerStopRef.current = timer.stop;

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const supabase = createClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!session || cancelled) return;

        const { data: child } = await supabase
          .from("children")
          .select("id, prep_enabled, prep_tracks")
          .eq("id", session.user.id)
          .single();
        if (!child || cancelled) return;
        const tracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
        if (!child.prep_enabled || !tracks.includes("ssat")) {
          router.replace(`/${locale}`);
          return;
        }
        setChildId(child.id);

        const loadItems = async (payload: Record<string, unknown>) => {
          const response = await fetch("/api/prep/quantitative", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          if (!response.ok) throw new Error("quantitative request failed");
          const data = (await response.json()) as { items?: QuantitativeItem[] };
          return (data.items ?? []).filter(
            (entry) => Array.isArray(entry.options) && entry.options.length > 0
          );
        };

        // The launcher's plan wins: scheduled quantitative items and due
        // mistakes run in plan order. Only a plan with no resolvable refs
        // falls back to a fresh generated listing.
        const scheduled = buildQuantitativeQueue(readPlan());
        const hasScheduled =
          scheduled.itemIds.length > 0 || scheduled.mistakeIds.length > 0;
        let queue = hasScheduled
          ? await loadItems({
              childId: child.id,
              itemIds: scheduled.itemIds,
              mistakeIds: scheduled.mistakeIds,
            })
          : [];
        if (queue.length === 0) {
          queue = await loadItems({ childId: child.id, count: REQUESTED_ITEMS });
        }
        if (cancelled) return;
        setItems(queue);
        setPhase("drill");

        if (queue.length > 0) {
          try {
            const newSessionId = await startPrepSession(child.id, "daily_mix", "ssat");
            if (!cancelled) setSessionId(newSessionId);
          } catch {
            if (!cancelled) {
              setErrorMessage(t("prep.quantitative.sessionError"));
              setPhase("error");
            }
          }
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.quantitative.loadError"));
          setPhase("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  const submitAll = useCallback(
    async (allAttempts: AttemptRecord[]) => {
      if (!sessionId || !childId) {
        setErrorMessage(t("prep.quantitative.sessionError"));
        setPhase("error");
        return;
      }
      setSubmitting(true);
      try {
        const durationSeconds = Math.max(
          1,
          Math.round(allAttempts.reduce((sum, attempt) => sum + attempt.timeSpentMs, 0) / 1000)
        );
        const answers: SessionAnswer[] = allAttempts.map((attempt) => ({
          itemRefId: attempt.itemRefId,
          domain: attempt.domain,
          selectedAnswer: attempt.selectedAnswer,
          actionState: attempt.actionState,
          timeSpentMs: attempt.timeSpentMs,
        }));
        const payload = await completePrepSession(
          sessionId,
          childId,
          durationSeconds,
          answers
        );
        setCompletion(payload);
        setCheckinStatus(resolveCheckinStatus(payload));
        setPhase("feedback");
      } catch {
        setErrorMessage(t("prep.quantitative.sessionError"));
        setPhase("error");
      } finally {
        setSubmitting(false);
      }
    },
    [childId, sessionId, t]
  );

  const finishItem = useCallback(
    (record: AttemptRecord) => {
      timerStopRef.current();
      const next = [...attempts, record];
      setAttempts(next);
      setSelected(null);
      setFlagGuess(false);
      if (current + 1 >= items.length) {
        void submitAll(next);
      } else {
        setCurrent(current + 1);
      }
    },
    [attempts, current, items.length, submitAll]
  );

  const handleSubmit = useCallback(() => {
    if (!item || selected == null) return;
    finishItem({
      itemRefId: item.id,
      domain: "quantitative",
      selectedAnswer: selected,
      actionState: flagGuess ? "flagged_guess" : "answered",
      timeSpentMs: timer.elapsedMs,
    });
  }, [flagGuess, finishItem, item, selected, timer.elapsedMs]);

  const handleSkip = useCallback(() => {
    if (!item) return;
    finishItem({
      itemRefId: item.id,
      domain: "quantitative",
      selectedAnswer: null,
      actionState: "skipped",
      timeSpentMs: timer.elapsedMs,
    });
  }, [finishItem, item, timer.elapsedMs]);

  if (phase === "loading") {
    return (
      <div className="px-4 py-10 text-center text-ink-500" role="status">
        {t("common.loading")}
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-4">
        <div
          role="alert"
          className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3"
        >
          {errorMessage}
        </div>
        <Link
          href="/prep"
          className="flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
        >
          {t("prep.quantitative.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "feedback" && completion) {
    // Process feedback only: accuracy, net-score impact, timing, explanations.
    // No predicted, scaled, or percentile score is rendered (SCEN-QS-18).
    const answered = completion.correct + completion.incorrect;
    const accuracy = answered === 0 ? 0 : Math.round((completion.correct / answered) * 100);
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.quantitative.title")}
        </h1>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-2">
          <p className="text-lg font-semibold text-forest-700" data-testid="quantitative-accuracy">
            {t("prep.quantitative.accuracy", { percent: accuracy })}
          </p>
          <p className="text-ink-700" data-testid="quantitative-net-score">
            {t("prep.quantitative.netScore", {
              net: completion.netScore.toFixed(2),
              correct: completion.correct,
              incorrect: completion.incorrect,
              skipped: completion.skipped,
            })}
          </p>
        </section>

        <section aria-label={t("prep.checkin.label")}>
          <PrepCheckinBanner status={checkinStatus} />
        </section>

        <section className="space-y-2">
          {attempts.map((attempt, index) => {
            const drillItem = items.find((entry) => entry.id === attempt.itemRefId);
            const graded = completion.items?.find(
              (entry) => entry.itemRefId === attempt.itemRefId
            );
            return (
              <div key={attempt.itemRefId} className="bg-white rounded-xl border border-ink-200 p-4">
                <p className="font-medium text-ink-800">
                  {index + 1}. {drillItem?.stem ?? ""}
                </p>
                <p className="text-sm text-ink-600 mt-1">
                  {graded ? (
                    <span
                      className={graded.isCorrect ? "text-forest-700" : "text-coral-700"}
                      data-testid="quantitative-item-correctness"
                    >
                      {graded.isCorrect ? "✓" : "✗"}
                    </span>
                  ) : null}{" "}
                  {attempt.actionState === "skipped"
                    ? t("prep.quantitative.skip")
                    : (attempt.selectedAnswer ?? "")}
                  {attempt.actionState === "flagged_guess"
                    ? ` · ${t("prep.quantitative.flagged")}`
                    : ""}
                </p>
                {graded?.explanation && (
                  <p
                    className="text-sm text-ink-500 mt-2"
                    data-testid="quantitative-explanation"
                  >
                    <span className="font-medium">
                      {t("prep.quantitative.explanation")}:{" "}
                    </span>
                    {graded.explanation}
                  </p>
                )}
              </div>
            );
          })}
        </section>

        <Link
          href="/prep"
          className="flex items-center justify-center rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4"
        >
          {t("prep.quantitative.backHome")}
        </Link>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="px-4 py-10 text-center text-ink-500">
        {t("prep.quantitative.empty")}
      </div>
    );
  }

  return (
    <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-forest-800">
          {t("prep.quantitative.title")}
        </h1>
        <span
          className="text-sm font-semibold text-ink-600 tabular-nums"
          role="timer"
          aria-live="off"
          data-testid="quantitative-timer"
          data-pacing-seconds={timer.secondsLeft}
        >
          {t("prep.quantitative.timeLeft", { seconds: timer.secondsLeft })}
        </span>
      </header>
      <p className="text-xs text-ink-400">
        {t("prep.quantitative.timeSpent", {
          seconds: Math.round(timer.elapsedMs / 1000),
        })}
      </p>

      <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-ink-400" data-testid="quantitative-domain">
          {t(`prep.quantitative.domain.${item.domain}`)}
        </p>
        <p className="text-lg font-medium text-ink-900" data-testid="quantitative-stem">
          {item.stem}
        </p>

        <div className="space-y-2">
          {item.options.map((option) => {
            const isSelected = selected === option;
            return (
              <button
                key={option}
                type="button"
                onClick={() => setSelected(option)}
                aria-pressed={isSelected}
                data-testid="quantitative-option"
                data-option={option}
                className={`w-full text-left rounded-xl border min-h-[44px] px-4 py-2 text-ink-800 ${
                  isSelected
                    ? "bg-forest-50 border-forest-400 font-semibold"
                    : "bg-white border-ink-200"
                }`}
              >
                {option}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => setFlagGuess((prev) => !prev)}
            aria-pressed={flagGuess}
            data-testid="quantitative-flag"
            data-flag-guess={flagGuess ? "true" : "false"}
            className={`rounded-xl border min-h-[44px] px-4 text-sm font-medium ${
              flagGuess
                ? "bg-coral-100 border-coral-400 text-coral-700"
                : "bg-white border-ink-200 text-ink-600"
            }`}
          >
            {flagGuess ? t("prep.quantitative.flagged") : t("prep.quantitative.flagGuess")}
          </button>
        </div>
      </section>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={handleSkip}
          data-testid="quantitative-skip"
          className="flex-1 rounded-xl border border-ink-300 text-ink-700 font-semibold min-h-[48px] px-4"
        >
          {t("prep.quantitative.skip")}
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={selected == null || submitting}
          data-testid="quantitative-submit"
          className="flex-1 rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4 disabled:opacity-50"
        >
          {t("prep.quantitative.submit")}
        </button>
      </div>

      <p
        className="text-xs text-ink-400 text-center"
        data-testid="quantitative-progress"
        data-queue-length={items.length}
        data-queue-position={current + 1}
      >
        {current + 1}/{items.length}
      </p>
    </div>
  );
}
