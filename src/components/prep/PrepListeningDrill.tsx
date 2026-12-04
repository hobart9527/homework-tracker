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
  verbalOptionText,
  type AttemptRecord,
  type CompletionResponse,
  type SessionAnswer,
  type VerbalOption,
} from "./prepClient";
import PrepCheckinBanner from "./PrepCheckinBanner";
import type { PrepCheckinStatus } from "./PrepCheckinBanner";
import { buildListeningQueue, readPlan } from "./sessionPlan";

type ListeningLecture = {
  id: string;
  slug: string;
  title: string;
  topic: string;
  difficulty: string;
  durationSeconds: number;
  audioUrl: string | null;
  status: string;
};

type ListeningQuestion = {
  id: string;
  lecture_id: string;
  sequence: number;
  question_type: string;
  stem: string;
  options: unknown;
};

type PreparedLecture = {
  status: "ready" | "preparing" | "audio_unavailable";
  lecture: ListeningLecture;
  questions: ListeningQuestion[];
};

type Phase = "loading" | "listen" | "questions" | "feedback" | "empty" | "error";

const MAX_PLAYS = 2;
const QUESTION_DOMAIN = "listening" as const;

function questionOptions(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options
    .map((option) => verbalOptionText(option as VerbalOption))
    .filter((option) => option.trim() !== "");
}

/**
 * /prep/listening — TOEFL Listening drill.
 *
 * The lecture audio plays at most twice; the transcript is never sent to the
 * client and never rendered. Questions appear after listening, and the
 * per-question explanations arrive only in the completion response after
 * submission. Grading happens in POST /api/prep/sessions/complete from stored
 * keys. No predicted TOEFL score is shown anywhere.
 */
export default function PrepListeningDrill() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [drills, setDrills] = useState<PreparedLecture[]>([]);
  const [index, setIndex] = useState(0);
  const [plays, setPlays] = useState(0);
  const [selections, setSelections] = useState<Record<string, string | null>>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [attempts, setAttempts] = useState<AttemptRecord[]>([]);
  const [completion, setCompletion] = useState<CompletionResponse | null>(null);
  const [checkinStatus, setCheckinStatus] = useState<PrepCheckinStatus | "unknown">("unknown");
  const [submitting, setSubmitting] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const current = drills[index] ?? null;

  // A play limit is per lecture: moving on restores both plays and answers.
  useEffect(() => {
    setPlays(0);
    setSelections({});
    setSkipped({});
  }, [current?.lecture.id]);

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
        if (!child.prep_enabled || !tracks.includes("toefl")) {
          router.replace(`/${locale}`);
          return;
        }
        setChildId(child.id);

        const prepared: PreparedLecture[] = [];
        const plan = readPlan();
        const scheduled = buildListeningQueue(plan);

        if (scheduled.lectureIds.length > 0 || scheduled.mistakeIds.length > 0) {
          const response = await fetch("/api/prep/listening/prepare", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              childId: child.id,
              lectureIds: scheduled.lectureIds,
              mistakeIds: scheduled.mistakeIds,
            }),
          });
          if (!response.ok) throw new Error("listening plan failed");
          const data = (await response.json()) as { lectures?: PreparedLecture[] };
          prepared.push(...(data.lectures ?? []));
        } else {
          const listing = await fetch(
            `/api/prep/listening?childId=${encodeURIComponent(child.id)}`
          );
          if (!listing.ok) throw new Error("listening listing failed");
          const data = (await listing.json()) as { lectures?: ListeningLecture[] };
          const available = (data.lectures ?? []).filter(
            (lecture) => lecture.status !== "audio_unavailable"
          );
          const lecture = available[0] ?? data.lectures?.[0];
          if (lecture) {
            const response = await fetch("/api/prep/listening/prepare", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ childId: child.id, lectureId: lecture.id }),
            });
            if (!response.ok) throw new Error("listening preparation failed");
            prepared.push((await response.json()) as PreparedLecture);
          }
        }

        if (cancelled) return;
        setDrills(prepared);
        setPhase(prepared.length === 0 ? "empty" : "listen");

        if (prepared.some((drill) => drill.status === "ready")) {
          try {
            const newSessionId = await startPrepSession(
              child.id,
              plan?.mode ?? "daily_mix",
              "toefl"
            );
            if (!cancelled) setSessionId(newSessionId);
          } catch {
            if (!cancelled) {
              setErrorMessage(t("prep.listening.sessionError"));
              setPhase("error");
            }
          }
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.listening.loadError"));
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
        setErrorMessage(t("prep.listening.sessionError"));
        setPhase("error");
        return;
      }
      setSubmitting(true);
      try {
        const durationSeconds = Math.max(
          1,
          Math.round(
            allAttempts.reduce((sum, attempt) => sum + attempt.timeSpentMs, 0) / 1000
          )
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
        setErrorMessage(t("prep.listening.sessionError"));
        setPhase("error");
      } finally {
        setSubmitting(false);
      }
    },
    [childId, sessionId, t]
  );

  const handlePlay = useCallback(() => {
    if (plays >= MAX_PLAYS) return;
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.currentTime = 0;
      } catch {
        // A browser without a media clock can still count the play.
      }
      const played = audio.play?.();
      if (played) void played.catch(() => undefined);
    }
    setPlays((previous) => Math.min(MAX_PLAYS, previous + 1));
  }, [plays]);

  const toggleSkip = useCallback((questionId: string) => {
    setSkipped((previous) => ({ ...previous, [questionId]: !previous[questionId] }));
    setSelections((previous) => ({ ...previous, [questionId]: null }));
  }, []);

  const selectOption = useCallback((questionId: string, option: string) => {
    setSelections((previous) => ({ ...previous, [questionId]: option }));
    setSkipped((previous) => ({ ...previous, [questionId]: false }));
  }, []);

  const questionsAnswered =
    current != null &&
    current.questions.every(
      (question) => skipped[question.id] || (selections[question.id] ?? null) != null
    );

  const handleSubmit = useCallback(() => {
    if (!current || !questionsAnswered) return;
    const records: AttemptRecord[] = current.questions.map((question) =>
      skipped[question.id]
        ? {
            itemRefId: question.id,
            domain: QUESTION_DOMAIN,
            selectedAnswer: null,
            actionState: "skipped",
            timeSpentMs: 0,
          }
        : {
            itemRefId: question.id,
            domain: QUESTION_DOMAIN,
            selectedAnswer: selections[question.id] ?? null,
            actionState: "answered",
            timeSpentMs: 0,
          }
    );
    const next = [...attempts, ...records];
    setAttempts(next);
    if (index + 1 < drills.length) {
      setIndex(index + 1);
      setPhase("listen");
    } else {
      void submitAll(next);
    }
  }, [attempts, current, drills.length, index, questionsAnswered, selections, skipped, submitAll]);

  const advanceFromUnavailable = useCallback(() => {
    if (index + 1 < drills.length) {
      setIndex(index + 1);
      setPhase("listen");
    } else if (attempts.length > 0) {
      void submitAll(attempts);
    } else {
      setPhase("empty");
    }
  }, [attempts, drills.length, index, submitAll]);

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
          {t("prep.listening.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "empty") {
    return (
      <div className="px-4 py-10 text-center space-y-4">
        <p className="text-ink-500">{t("prep.listening.empty")}</p>
        <Link
          href="/prep"
          className="inline-flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
        >
          {t("prep.listening.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "feedback" && completion) {
    // Process feedback only: accuracy, net-score impact, and per-question
    // explanations. No predicted, scaled, or percentile score is rendered.
    const answered = completion.correct + completion.incorrect;
    const accuracy = answered === 0 ? 0 : Math.round((completion.correct / answered) * 100);
    const stemById = new Map<string, string>();
    for (const drill of drills) {
      for (const question of drill.questions) stemById.set(question.id, question.stem);
    }
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.listening.title")}
        </h1>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-2">
          <p className="text-lg font-semibold text-forest-700" data-testid="listening-accuracy">
            {t("prep.listening.accuracy", { percent: accuracy })}
          </p>
          <p className="text-ink-700" data-testid="listening-net-score">
            {t("prep.listening.netScore", {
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
          {attempts.map((attempt, position) => {
            const graded = completion.items?.find(
              (entry) => entry.itemRefId === attempt.itemRefId
            );
            return (
              <div
                key={attempt.itemRefId}
                className="bg-white rounded-xl border border-ink-200 p-4"
              >
                <p className="font-medium text-ink-800">
                  {position + 1}. {stemById.get(attempt.itemRefId) ?? ""}
                </p>
                <p className="text-sm text-ink-600 mt-1">
                  {graded ? (
                    <span
                      className={graded.isCorrect ? "text-forest-700" : "text-coral-700"}
                      data-testid="listening-item-correctness"
                    >
                      {graded.isCorrect ? "✓" : "✗"}
                    </span>
                  ) : null}{" "}
                  {attempt.actionState === "skipped"
                    ? t("prep.listening.skipped")
                    : (attempt.selectedAnswer ?? "")}
                </p>
                {graded?.explanation && (
                  <p className="text-sm text-ink-500 mt-2" data-testid="listening-explanation">
                    <span className="font-medium">{t("prep.listening.explanation")}: </span>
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
          {t("prep.listening.backHome")}
        </Link>
      </div>
    );
  }

  if (!current) {
    return (
      <div className="px-4 py-10 text-center text-ink-500">
        {t("prep.listening.empty")}
      </div>
    );
  }

  if (current.status === "preparing") {
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-4">
        <h1 className="text-xl font-bold text-forest-800">
          {t("prep.listening.title")}
        </h1>
        <div
          role="status"
          data-testid="listening-preparing"
          className="text-ink-700 bg-cream-50 border border-ink-200 rounded-xl px-4 py-3"
        >
          <p className="font-semibold">{current.lecture.title}</p>
          <p className="text-sm mt-1">{t("prep.listening.preparing")}</p>
        </div>
        <button
          type="button"
          onClick={() => router.refresh()}
          className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4"
        >
          {t("prep.listening.retry")}
        </button>
      </div>
    );
  }

  if (current.status === "audio_unavailable") {
    return (
      <div className="px-4 py-6 max-w-2xl mx-auto space-y-4">
        <h1 className="text-xl font-bold text-forest-800">
          {t("prep.listening.title")}
        </h1>
        <div
          role="alert"
          data-testid="listening-unavailable"
          className="text-ink-700 bg-honey-50 border border-honey-200 rounded-xl px-4 py-3"
        >
          <p className="font-semibold">{current.lecture.title}</p>
          <p className="text-sm mt-1">{t("prep.listening.unavailable")}</p>
        </div>
        <button
          type="button"
          onClick={advanceFromUnavailable}
          className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4"
        >
          {t("prep.listening.continue")}
        </button>
      </div>
    );
  }

  const optionsFor = (question: ListeningQuestion) => questionOptions(question.options);

  return (
    <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
      <header className="space-y-1">
        <h1 className="text-xl font-bold text-forest-800">
          {t("prep.listening.title")}
        </h1>
        <p className="text-sm text-ink-500" data-testid="listening-lecture-title">
          {current.lecture.title}
        </p>
        <p className="text-xs text-ink-400">
          {t("prep.listening.meta", {
            topic: current.lecture.topic,
            minutes: Math.max(1, Math.round(current.lecture.durationSeconds / 60)),
            position: index + 1,
            total: drills.length,
          })}
        </p>
      </header>

      {phase === "listen" && (
        <>
          <section className="bg-white rounded-2xl border border-ink-200 p-5 space-y-4">
            <audio
              ref={audioRef}
              src={current.lecture.audioUrl ?? undefined}
              data-testid="listening-audio"
              preload="auto"
              className="hidden"
            />
            <p className="text-sm text-ink-600">{t("prep.listening.instructions")}</p>
            <button
              type="button"
              onClick={handlePlay}
              disabled={plays >= MAX_PLAYS}
              data-testid="listening-play"
              data-plays={plays}
              className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4 disabled:opacity-50"
            >
              {plays >= MAX_PLAYS
                ? t("prep.listening.playLimit")
                : t("prep.listening.play", { left: MAX_PLAYS - plays })}
            </button>
            <p className="text-xs text-ink-400 text-center" data-testid="listening-plays-left">
              {t("prep.listening.playsLeft", { count: MAX_PLAYS - plays })}
            </p>
          </section>

          <button
            type="button"
            onClick={() => setPhase("questions")}
            disabled={plays === 0}
            data-testid="listening-start-questions"
            className="w-full rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[48px] px-4 disabled:opacity-50"
          >
            {t("prep.listening.startQuestions")}
          </button>
        </>
      )}

      {phase === "questions" && (
        <>
          <section className="space-y-3" data-testid="listening-questions">
            {current.questions.map((question, questionIndex) => {
              const selected = selections[question.id] ?? null;
              const isSkipped = skipped[question.id] === true;
              return (
                <div
                  key={question.id}
                  data-testid="listening-question"
                  className="bg-white rounded-2xl border border-ink-200 p-4 space-y-2"
                >
                  <p className="font-medium text-ink-900">
                    {questionIndex + 1}. {question.stem}
                  </p>
                  <div className="space-y-2">
                    {optionsFor(question).map((option) => {
                      const isSelected = !isSkipped && selected === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          onClick={() => selectOption(question.id, option)}
                          aria-pressed={isSelected}
                          data-testid="listening-option"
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
                  <button
                    type="button"
                    onClick={() => toggleSkip(question.id)}
                    aria-pressed={isSkipped}
                    data-testid="listening-skip-question"
                    className={`rounded-xl border min-h-[44px] px-4 text-sm font-medium ${
                      isSkipped
                        ? "bg-coral-100 border-coral-400 text-coral-700"
                        : "bg-white border-ink-200 text-ink-600"
                    }`}
                  >
                    {t("prep.listening.skip")}
                  </button>
                </div>
              );
            })}
          </section>

          <button
            type="button"
            onClick={handleSubmit}
            disabled={!questionsAnswered || submitting}
            data-testid="listening-submit"
            className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[48px] px-4 disabled:opacity-50"
          >
            {index + 1 < drills.length
              ? t("prep.listening.nextLecture")
              : t("prep.listening.submit")}
          </button>
        </>
      )}

      <Link
        href="/prep"
        className="flex items-center justify-center text-forest-600 text-sm min-h-[44px] px-4"
      >
        {t("prep.listening.backHome")}
      </Link>
    </div>
  );
}
