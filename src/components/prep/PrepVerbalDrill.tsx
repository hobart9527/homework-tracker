"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import { BRIDGE_TYPES } from "@/lib/prep/scoring";
import {
  completePrepSession,
  resolveCheckinStatus,
  startPrepSession,
  verbalOptionText,
  type AttemptRecord,
  type CompletionResponse,
  type SessionAnswer,
  type VerbalItem,
} from "./prepClient";
import type { PrepCheckinStatus } from "./PrepCheckinBanner";
import PrepCheckinBanner from "./PrepCheckinBanner";
import { usePacingTimer } from "./usePacingTimer";

type DrillMode = "synonym" | "analogy";

type Phase = "loading" | "drill" | "feedback" | "error";

export type PrepMixItemKind = "vocab_review" | "mistake_redrill" | "verbal" | "reading";

/**
 * One item of the assembled mix (PREP-2 `GET /api/prep/daily-mix`). The drill
 * consumes verbal items from this queue; other kinds are surfaced explicitly
 * instead of silently substituted with synonym practice.
 */
export type PrepMixQueueItem = {
  kind: PrepMixItemKind;
  refId: string;
  estimatedMinutes: number;
};

export type PrepSessionPlan = {
  mode: "daily_mix" | "section_block";
  budgetMinutes: number;
  items: PrepMixQueueItem[];
};

/**
 * /prep/verbal — Synonym Speed Drill and Analogy Bridge Trainer.
 *
 * Contracts used exactly as implemented by PREP-2/3:
 *   - GET  /api/prep/verbal?childId=…&itemType=synonym|analogy (published, household-scoped;
 *     the answer key and explanation never cross the client boundary)
 *   - POST /api/prep/verbal { childId, itemRefId, bridgeType } (analogy bridge record)
 *   - GET  /api/reading/dictionary?word=…&lang=en (root/affix hint: morphology only, never the answer)
 *   - POST /api/prep/sessions/complete (server grading; the client submits answers,
 *     action states, and timing only — never claimed correctness)
 *
 * Session rows are created by the prep_start_session RPC (071, child-only).
 * When `plan` is given (launcher handoff), only that plan's verbal items are
 * drilled and the session starts in the plan's mode; without a plan the drill
 * behaves standalone.
 */
const PLAN_STORAGE_KEY = "prep.session-plan.v1";

function readPlan(): PrepSessionPlan | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PLAN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PrepSessionPlan;
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed.mode === "daily_mix" || parsed.mode === "section_block") &&
      typeof parsed.budgetMinutes === "number" &&
      Array.isArray(parsed.items)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export default function PrepVerbalDrill({
  mode,
  plan,
}: {
  mode: DrillMode;
  plan?: PrepSessionPlan;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [items, setItems] = useState<VerbalItem[]>([]);
  const [current, setCurrent] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [flagGuess, setFlagGuess] = useState(false);
  const [bridgeChoice, setBridgeChoice] = useState<string | null>(null);
  // Server-acknowledged bridge state per item (SCEN-VERB-03/04): options
  // unlock only after POST /api/prep/verbal confirmed the recorded bridge.
  const [bridgeRecordedIds, setBridgeRecordedIds] = useState<Set<string>>(new Set());
  const [bridgeSubmitting, setBridgeSubmitting] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [hintState, setHintState] = useState<"idle" | "loading" | "shown" | "missing">("idle");
  const [attempts, setAttempts] = useState<AttemptRecord[]>([]);
  const [completion, setCompletion] = useState<CompletionResponse | null>(null);
  const [checkinStatus, setCheckinStatus] = useState<PrepCheckinStatus | "unknown">("unknown");
  const [submitting, setSubmitting] = useState(false);

  const item = items[current] ?? null;
  const drillActive = phase === "drill" && item != null;

  // Per-item pacing timer (SCEN-VERB-01): runs only while an item is live and
  // resets whenever the item's ref id changes, so each item starts fresh.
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
        if (!child.prep_enabled) {
          router.replace(`/${locale}`);
          return;
        }
        setChildId(child.id);

        // Launcher handoff: the plan can arrive as a prop or through
        // sessionStorage (written by the /prep launcher). The plan's verbal
        // items are the drill queue and the session starts in the plan's
        // mode; standalone drills fall back to the itemType listing.
        const effectivePlan = plan ?? readPlan();
        const planVerbalRefs = effectivePlan
          ? effectivePlan.items.filter((entry) => entry.kind === "verbal").map((entry) => entry.refId)
          : null;

        const itemTypeQuery = encodeURIComponent(mode);
        const response = await fetch(
          `/api/prep/verbal?childId=${encodeURIComponent(child.id)}&itemType=${itemTypeQuery}`
        );
        if (!response.ok) {
          if (!cancelled) {
            setErrorMessage(t("prep.verbal.loadError"));
            setPhase("error");
          }
          return;
        }
        const data = (await response.json()) as { items: VerbalItem[] };
        let loaded = (data.items ?? []).filter(
          (entry) => Array.isArray(entry.options) && entry.options.length > 0
        );
        if (planVerbalRefs) {
          const refSet = new Set(planVerbalRefs);
          loaded = loaded.filter((entry) => refSet.has(entry.id));
        }
        if (!cancelled) {
          setItems(loaded);
          setPhase("drill");
        }

        if (loaded.length > 0 && !cancelled) {
          const tracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
          const track =
            tracks.length === 1 && (tracks[0] === "ssat" || tracks[0] === "toefl")
              ? tracks[0]
              : "mixed";
          try {
            const newSessionId = await startPrepSession(
              child.id,
              effectivePlan?.mode ?? "daily_mix",
              track
            );
            if (!cancelled) setSessionId(newSessionId);
          } catch {
            // Session start failure is surfaced, not hidden: completion needs a
            // real session row and the server would reject a fabricated id.
            if (!cancelled) {
              setErrorMessage(t("prep.verbal.sessionError"));
              setPhase("error");
            }
          }
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.verbal.loadError"));
          setPhase("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, mode, plan, router, t]);

  // Root/affix hint on request. The dictionary route returns morphology and
  // definitions — everything except the item's stored answer key — so the
  // hint can never reveal the correct answer (SCEN-VERB-02).
  const revealHint = useCallback(async () => {
    if (!item || hintState === "loading" || hintState === "shown") return;
    const headword = firstWordOf(item.stem);
    if (!headword) {
      setHintState("missing");
      return;
    }
    setHintState("loading");
    try {
      const response = await fetch(
        `/api/reading/dictionary?word=${encodeURIComponent(headword)}&lang=en`
      );
      if (!response.ok) {
        setHintState("missing");
        return;
      }
      const entry = (await response.json()) as {
        rootsAffixes?: {
          roots?: string[];
          prefixes?: string[];
          suffixes?: string[];
        } | null;
      };
      const parts = entry.rootsAffixes;
      const text = parts
        ? [
            ...(parts.prefixes ?? []),
            ...(parts.roots ?? []),
            ...(parts.suffixes ?? []),
          ]
            .filter(Boolean)
            .join(" · ")
        : "";
      if (text) {
        setHint(text);
        setHintState("shown");
      } else {
        setHintState("missing");
      }
    } catch {
      setHintState("missing");
    }
  }, [hintState, item]);

  // Analogy bridge submission: records the relationship through the existing
  // POST /api/prep/verbal contract. Options stay locked until the server
  // acknowledges; a failure surfaces and keeps them locked (SCEN-VERB-03/04).
  const submitBridge = useCallback(
    async (bridgeType: string) => {
      if (!item || !childId || bridgeSubmitting) return;
      setBridgeChoice(bridgeType);
      setBridgeSubmitting(true);
      try {
        const response = await fetch("/api/prep/verbal", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            childId,
            itemRefId: item.id,
            bridgeType,
          }),
        });
        if (!response.ok) {
          setBridgeChoice(null);
          return;
        }
        setBridgeRecordedIds((prev) => new Set(prev).add(item.id));
      } catch {
        setBridgeChoice(null);
      } finally {
        setBridgeSubmitting(false);
      }
    },
    [bridgeSubmitting, childId, item]
  );

  const submitAll = useCallback(
    async (allAttempts: AttemptRecord[]) => {
      if (!sessionId || !childId) {
        // No session means nothing was graded server-side; show the error
        // honestly instead of a fabricated summary.
        setErrorMessage(t("prep.verbal.sessionError"));
        setPhase("error");
        return;
      }
      setSubmitting(true);
      try {
        const durationSeconds = Math.max(
          1,
          Math.round(
            allAttempts.reduce((sum, a) => sum + a.timeSpentMs, 0) / 1000
          )
        );
        const answers: SessionAnswer[] = allAttempts.map((a) => ({
          itemRefId: a.itemRefId,
          domain: a.domain,
          selectedAnswer: a.selectedAnswer,
          actionState: a.actionState,
          timeSpentMs: a.timeSpentMs,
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
        setErrorMessage(t("prep.verbal.sessionError"));
        setPhase("error");
      } finally {
        setSubmitting(false);
      }
    },
    [childId, sessionId, t]
  );

  // Shared advance path for submit and skip: snapshot timing, reset per-item
  // state, then either advance or complete the session.
  const finishItem = useCallback(
    (record: AttemptRecord) => {
      timerStopRef.current();
      const next = [...attempts, record];
      setAttempts(next);
      setSelected(null);
      setFlagGuess(false);
      setBridgeChoice(null);
      setHint(null);
      setHintState("idle");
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
      domain: mode === "synonym" ? "verbal_synonym" : "verbal_analogy",
      selectedAnswer: selected,
      actionState: flagGuess ? "flagged_guess" : "answered",
      timeSpentMs: timer.elapsedMs,
    });
  }, [flagGuess, finishItem, item, mode, selected, timer.elapsedMs]);

  const handleSkip = useCallback(() => {
    if (!item) return;
    // Skip = 0: null answer, `skipped` action state (SCEN-VERB-05).
    finishItem({
      itemRefId: item.id,
      domain: mode === "synonym" ? "verbal_synonym" : "verbal_analogy",
      selectedAnswer: null,
      actionState: "skipped",
      timeSpentMs: timer.elapsedMs,
    });
  }, [finishItem, item, mode, timer.elapsedMs]);

  // Analogy bridge gate: options stay disabled until the server has recorded
  // a bridge relationship for this item (SCEN-VERB-03). A selected-but-
  // unacknowledged choice does not unlock.
  const bridgeGateOpen =
    mode !== "analogy" ||
    (item != null && bridgeRecordedIds.has(item.id));

  const feedbackSummary = useMemo(() => {
    if (!completion) return null;
    const answered = completion.correct + completion.incorrect;
    const accuracy =
      answered === 0 ? 0 : Math.round((completion.correct / answered) * 100);
    return { accuracy };
  }, [completion]);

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
          className="flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
        >
          {t("prep.verbal.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "feedback" && completion) {
    // Process feedback only: accuracy, net-score impact, timing. No predicted,
    // scaled, or percentile score is rendered anywhere (SCEN-VERB-12,
    // SCEN-SESS-12) — the completion response carries none either.
    const totalSeconds = Math.round(
      attempts.reduce((sum, a) => sum + a.timeSpentMs, 0) / 1000
    );
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
        <h1 className="text-2xl font-bold text-forest-800">
          {mode === "synonym"
            ? t("prep.verbal.synonymDrill")
            : t("prep.verbal.analogyDrill")}
        </h1>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-2">
          <p className="text-lg font-semibold text-forest-700" data-testid="feedback-accuracy">
            {t("prep.verbal.accuracy", {
              percent: feedbackSummary?.accuracy ?? 0,
            })}
          </p>
          <p className="text-ink-700" data-testid="feedback-net-score">
            {t("prep.verbal.netScore", {
              net: completion.netScore.toFixed(2),
              correct: completion.correct,
              incorrect: completion.incorrect,
              skipped: completion.skipped,
            })}
          </p>
          <p className="text-sm text-ink-500">
            {t("prep.verbal.timing", { seconds: totalSeconds })}
          </p>
        </section>

        <section aria-label={t("prep.checkin.label")}>
          <PrepCheckinBanner status={checkinStatus} />
        </section>

        <section className="space-y-2">
          {attempts.map((attempt, index) => {
            const drillItem = items.find((entry) => entry.id === attempt.itemRefId);
            // Per-item concrete explanations come from the completion
            // response's `items` array (073), built server-side after grading.
            // Never rendered before submission; null explanation renders
            // nothing extra.
            const graded = completion.items?.find(
              (entry) => entry.itemRefId === attempt.itemRefId
            );
            return (
              <div
                key={attempt.itemRefId}
                className="bg-white rounded-xl border border-ink-200 p-4"
              >
                <p className="font-medium text-ink-800">
                  {index + 1}. {drillItem?.stem ?? ""}
                </p>
                <p className="text-sm text-ink-600 mt-1">
                  {graded ? (
                    <span
                      className={
                        graded.isCorrect ? "text-forest-700" : "text-coral-700"
                      }
                      data-testid="item-correctness"
                    >
                      {graded.isCorrect ? "✓" : "✗"}
                    </span>
                  ) : null}{" "}
                  {attempt.actionState === "skipped"
                    ? t("prep.verbal.skip")
                    : (attempt.selectedAnswer ?? "")}
                  {" · "}
                  {t("prep.verbal.timing", {
                    seconds: Math.round(attempt.timeSpentMs / 1000),
                  })}
                  {attempt.actionState === "flagged_guess"
                    ? ` · ${t("prep.verbal.flagged")}`
                    : ""}
                </p>
                {graded?.explanation && (
                  <p
                    className="text-sm text-ink-500 mt-2"
                    data-testid="item-explanation"
                  >
                    <span className="font-medium">
                      {t("prep.verbal.explanation")}:{" "}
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
          className="flex items-center justify-center rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
        >
          {t("prep.verbal.backHome")}
        </Link>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="px-4 py-10 text-center text-ink-500">
        {t("prep.verbal.empty")}
      </div>
    );
  }

  const options = (item.options ?? []).map(verbalOptionText).filter(Boolean);

  return (
    <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-forest-800">
          {mode === "synonym"
            ? t("prep.verbal.synonymDrill")
            : t("prep.verbal.analogyDrill")}
        </h1>
        <span
          className="text-sm font-semibold text-ink-600 tabular-nums"
          role="timer"
          aria-live="off"
          data-testid="pacing-timer"
          data-pacing-seconds={timer.secondsLeft}
        >
          {t("prep.verbal.timeLeft", { seconds: timer.secondsLeft })}
        </span>
      </header>
      <p className="text-xs text-ink-400">
        {t("prep.verbal.timeSpent", { seconds: Math.round(timer.elapsedMs / 1000) })}
      </p>

      <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-4">
        <p className="text-lg font-medium text-ink-900">{item.stem}</p>

        {mode === "analogy" && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold text-ink-700">
              {t("prep.verbal.bridgePrompt")}
            </legend>
            <div className="flex flex-wrap gap-2">
              {BRIDGE_TYPES.map((bridge) => (
                <button
                  key={bridge}
                  type="button"
                  onClick={() => void submitBridge(bridge)}
                  aria-pressed={bridgeChoice === bridge}
                  data-testid={`bridge-${bridge}`}
                  className={`rounded-full border min-h-[44px] px-4 text-sm font-medium transition-colors duration-fast focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 ${
                    bridgeChoice === bridge
                      ? "bg-forest-500 text-white border-forest-500"
                      : "bg-cream-50 text-ink-700 border-ink-200"
                  }`}
                >
                  {bridge}
                </button>
              ))}
            </div>
            {!bridgeGateOpen && (
              <p className="text-xs text-coral-700" data-testid="bridge-gate-message">
                {bridgeChoice != null || bridgeSubmitting
                  ? t("prep.verbal.bridgeRecording")
                  : t("prep.verbal.bridgeRequired")}
              </p>
            )}
          </fieldset>
        )}

        <div className="space-y-2" aria-disabled={!bridgeGateOpen}>
          {options.map((option) => {
            const isSelected = selected === option;
            return (
              <button
                key={option}
                type="button"
                disabled={!bridgeGateOpen}
                onClick={() => setSelected(option)}
                aria-pressed={isSelected}
                data-testid="answer-option"
                data-option={option}
                className={`w-full text-left rounded-xl border min-h-[44px] px-4 py-2 text-ink-800 transition-colors duration-fast focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 disabled:opacity-40 disabled:cursor-not-allowed ${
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
          {hintState === "shown" ? (
            <p
              className="text-sm text-honey-500 bg-honey-50 border border-honey-200 rounded-xl px-3 py-2 min-h-[44px] flex items-center"
              data-testid="hint-shown"
            >
              {t("prep.verbal.hintShown", { hint: hint ?? "" })}
            </p>
          ) : hintState === "missing" ? (
            <p
              className="text-sm text-ink-500 px-3 py-2 min-h-[44px] flex items-center"
              data-testid="hint-missing"
            >
              {t("prep.verbal.hintUnavailable")}
            </p>
          ) : (
            <button
              type="button"
              onClick={() => void revealHint()}
              disabled={hintState === "loading"}
              data-testid="hint-reveal"
              className="rounded-xl border border-honey-300 text-honey-500 bg-honey-50 min-h-[44px] px-4 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-honey-500 disabled:opacity-50"
            >
              {t("prep.verbal.hintReveal")}
            </button>
          )}

          <button
            type="button"
            onClick={() => setFlagGuess((prev) => !prev)}
            aria-pressed={flagGuess}
            data-testid="flag-guess"
            data-flag-guess={flagGuess ? "true" : "false"}
            className={`rounded-xl border min-h-[44px] px-4 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coral-500 ${
              flagGuess
                ? "bg-coral-100 border-coral-400 text-coral-700"
                : "bg-white border-ink-200 text-ink-600"
            }`}
          >
            {flagGuess ? t("prep.verbal.flagged") : t("prep.verbal.flagGuess")}
          </button>
        </div>
      </section>

      <div className="flex gap-3">
        <button
          type="button"
          onClick={handleSkip}
          data-testid="skip-button"
          className="flex-1 rounded-xl border border-ink-300 text-ink-700 font-semibold min-h-[48px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
        >
          {t("prep.verbal.skip")}
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={selected == null || submitting || timer.expired}
          data-testid="submit-button"
          className="flex-1 rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 disabled:opacity-50"
        >
          {t("prep.verbal.submit")}
        </button>
      </div>
      <p className="text-xs text-ink-400 text-center">
        {t("prep.home.itemsInMix", { count: items.length })} · {current + 1}/
        {items.length}
      </p>
    </div>
  );
}

function firstWordOf(stem: string): string | null {
  const match = stem.match(/[A-Za-z]+/);
  return match ? match[0].toLowerCase() : null;
}
