"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import {
  TOEFL_WRITING_ESSAY_MAX_CHARS,
  countToeflWritingWords,
  type ToeflWritingTaskType,
} from "@/lib/prep/toefl-writing/contracts";

type DiscussionPost = {
  author: string;
  role: "professor" | "classmate";
  text: string;
};

type ToeflWritingPrompt = {
  id: string;
  slug: string;
  task_type: ToeflWritingTaskType;
  title: string;
  prompt: string;
  reading_passage: string | null;
  discussion_posts: unknown;
  word_min: number;
  word_max: number;
  time_limit_seconds: number;
  audio_status: string;
  audio_url: string | null;
  created_at: string;
};

type ToeflWritingRubric = {
  task_fulfillment: number;
  organization: number;
  language_use: number;
  development_and_accuracy: number;
  overall: number;
};

type ToeflWritingFeedback = {
  strengths: string[];
  improvements: string[];
};

type ToeflWritingSubmission = {
  id: string;
  prompt_id: string;
  task_type: string;
  status: string;
  word_count: number;
  duration_seconds: number;
  rubric: ToeflWritingRubric | null;
  feedback: ToeflWritingFeedback | null;
  graded_at: string | null;
  created_at: string;
};

type Phase =
  | "loading"
  | "writing"
  | "submitting"
  | "graded"
  | "grading_unavailable"
  | "grading_failed"
  | "error";

type PrepareResponse = {
  status: "ready" | "preparing" | "audio_unavailable" | "not_required";
  prompt?: ToeflWritingPrompt;
};

const DIMENSIONS = [
  "task_fulfillment",
  "organization",
  "language_use",
  "development_and_accuracy",
  "overall",
] as const;

const MAX_PLAYS = 2;

function formatClock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function discussionPosts(raw: unknown): DiscussionPost[] {
  if (!Array.isArray(raw)) return [];
  const posts: DiscussionPost[] = [];
  for (const entry of raw) {
    if (entry == null || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.author === "string" &&
      typeof candidate.text === "string" &&
      (candidate.role === "professor" || candidate.role === "classmate")
    ) {
      posts.push({
        author: candidate.author,
        role: candidate.role,
        text: candidate.text,
      });
    }
  }
  return posts;
}

/**
 * /prep/toefl-writing — TOEFL writing drill.
 *
 * Two flows share one page: an integrated task (reading passage -> lecture
 * audio, at most two plays, no transcript -> 20-minute response) and an
 * academic discussion (professor prompt and classmate posts -> 10-minute
 * reply). The countdown comes from the prompt's server-owned limit and the
 * word count from the client draft; the server recomputes both on submit.
 *
 * Grading is advisory practice feedback: the five rubric dimensions appear
 * only after a valid graded response, unavailable/failed states are explicit
 * and retryable, and no predicted or scaled TOEFL score is ever shown.
 */
export default function PrepToeflWritingDrill() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<ToeflWritingPrompt[]>([]);
  const [promptId, setPromptId] = useState<string>("");
  const [essay, setEssay] = useState("");
  const [remaining, setRemaining] = useState(0);
  const [plays, setPlays] = useState(0);
  const [preparingAudio, setPreparingAudio] = useState(false);
  const [submission, setSubmission] = useState<ToeflWritingSubmission | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);

  const selectedPrompt = prompts.find((prompt) => prompt.id === promptId) ?? null;
  const wordCount = countToeflWritingWords(essay);
  const integrated = selectedPrompt?.task_type === "integrated";
  const posts = selectedPrompt ? discussionPosts(selectedPrompt.discussion_posts) : [];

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

        const response = await fetch(
          `/api/prep/toefl-writing?childId=${encodeURIComponent(child.id)}`
        );
        if (!response.ok) {
          if (!cancelled) {
            setErrorMessage(t("prep.toeflWriting.loadError"));
            setPhase("error");
          }
          return;
        }
        const data = (await response.json()) as { prompts?: ToeflWritingPrompt[] };
        const loaded = data.prompts ?? [];
        if (!cancelled) {
          setPrompts(loaded);
          setPromptId(loaded[0]?.id ?? "");
          setPhase(loaded.length === 0 ? "error" : "writing");
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.toeflWriting.loadError"));
          setPhase("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  // A prompt switch resets the clock to that prompt's own limit.
  useEffect(() => {
    if (selectedPrompt) {
      setRemaining(selectedPrompt.time_limit_seconds);
      setPlays(0);
    }
  }, [selectedPrompt?.id, selectedPrompt?.time_limit_seconds]);

  // The countdown stops at 00:00 but the drill never auto-submits: the child
  // decides when to turn the response in.
  useEffect(() => {
    if (phase !== "writing") return;
    const interval = setInterval(() => {
      setRemaining((previous) => {
        if (previous <= 1) {
          clearInterval(interval);
          return 0;
        }
        return previous - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [phase, selectedPrompt?.id]);

  // Integrated audio is prepared lazily once, behind the trusted route. An
  // absent key or a provider failure becomes an explicit unavailable state.
  const prepareAudio = useCallback(async () => {
    if (!childId || !selectedPrompt) return;
    setPreparingAudio(true);
    try {
      const response = await fetch("/api/prep/toefl-writing/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ childId, promptId: selectedPrompt.id }),
      });
      if (!response.ok) return;
      const data = (await response.json()) as PrepareResponse;
      if (data.prompt) {
        setPrompts((previous) =>
          previous.map((prompt) =>
            prompt.id === data.prompt!.id ? data.prompt! : prompt
          )
        );
      }
    } catch {
      // The stored prompt state stays honest; the child may retry preparation.
    } finally {
      setPreparingAudio(false);
    }
  }, [childId, selectedPrompt]);

  useEffect(() => {
    if (phase !== "writing" || !childId || !selectedPrompt) return;
    if (selectedPrompt.task_type !== "integrated") return;
    if (selectedPrompt.audio_status === "ready" && selectedPrompt.audio_url) return;
    if (selectedPrompt.audio_status === "audio_unavailable") return;
    if (selectedPrompt.audio_status === "preparing") return;
    void prepareAudio();
  }, [
    phase,
    childId,
    selectedPrompt?.id,
    selectedPrompt?.task_type,
    selectedPrompt?.audio_status,
    prepareAudio,
  ]);

  const playAudio = useCallback(() => {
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

  async function submit(submissionId?: string) {
    if (!childId) return;
    setErrorMessage(null);
    setPhase("submitting");

    const body = submissionId
      ? { childId, submissionId }
      : {
          childId,
          promptId,
          essay,
          durationSeconds: Math.max(
            0,
            (selectedPrompt?.time_limit_seconds ?? 0) - remaining
          ),
        };

    try {
      const response = await fetch("/api/prep/toefl-writing/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as {
        submission?: ToeflWritingSubmission;
        error?: string;
      };
      if (!response.ok || !data.submission) {
        setErrorMessage(t("prep.toeflWriting.submitError"));
        setPhase("writing");
        return;
      }
      const next = data.submission;
      setSubmission(next);
      if (next.status === "graded") {
        setPhase("graded");
      } else if (next.status === "grading_unavailable") {
        setPhase("grading_unavailable");
      } else {
        setPhase("grading_failed");
      }
    } catch {
      setErrorMessage(t("prep.toeflWriting.submitError"));
      setPhase("writing");
    }
  }

  function startOver() {
    setEssay("");
    setRemaining(selectedPrompt?.time_limit_seconds ?? 0);
    setPlays(0);
    setSubmission(null);
    setPhase("writing");
  }

  if (phase === "loading") {
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto text-ink-500 text-center" role="status">
        {t("common.loading")}
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto" role="alert">
        <p className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3">
          {errorMessage ?? t("prep.toeflWriting.empty")}
        </p>
        <Link
          href="/prep"
          className="mt-4 inline-flex text-forest-600 text-sm min-h-[44px] items-center"
        >
          {t("prep.toeflWriting.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "graded" && submission?.rubric) {
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-forest-800">
            {t("prep.toeflWriting.title")}
          </h1>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.toeflWriting.rubricSubtitle")}
          </p>
        </header>

        <section
          aria-label={t("prep.toeflWriting.rubric")}
          data-testid="toefl-writing-rubric"
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm space-y-3"
        >
          {DIMENSIONS.map((dimension) => (
            <div
              key={dimension}
              data-testid={`toefl-writing-dimension-${dimension}`}
              className="flex items-center justify-between text-sm"
            >
              <span className="text-ink-600">
                {t(`prep.toeflWriting.dimension.${dimension}`)}
              </span>
              <span className="font-semibold text-forest-800">
                {submission.rubric![dimension]} / 5
              </span>
            </div>
          ))}
        </section>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm">
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflWriting.nextSteps")}
          </h2>
          <ul
            data-testid="toefl-writing-improvements"
            className="mt-3 space-y-2 text-sm text-ink-600"
          >
            {(submission.feedback?.improvements ?? []).map((item) => (
              <li key={item}>• {item}</li>
            ))}
          </ul>
          {(submission.feedback?.strengths?.length ?? 0) > 0 && (
            <ul
              data-testid="toefl-writing-strengths"
              className="mt-4 space-y-2 text-sm text-ink-500"
            >
              {submission.feedback!.strengths.map((item) => (
                <li key={item}>• {item}</li>
              ))}
            </ul>
          )}
        </section>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={startOver}
            className="rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
          >
            {t("prep.toeflWriting.newResponse")}
          </button>
          <Link
            href="/prep"
            className="text-forest-600 text-sm min-h-[44px] flex items-center px-2"
          >
            {t("prep.toeflWriting.backHome")}
          </Link>
        </div>
      </div>
    );
  }

  if (phase === "grading_unavailable" || phase === "grading_failed") {
    const unavailable = phase === "grading_unavailable";
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-forest-800">
            {t("prep.toeflWriting.title")}
          </h1>
          <p className="text-sm text-ink-500 mt-1">{t("prep.toeflWriting.subtitle")}</p>
        </header>
        <div
          data-testid={unavailable ? "toefl-writing-unavailable" : "toefl-writing-failed"}
          role="alert"
          className="bg-amber-50 border border-amber-200 text-ink-700 rounded-xl px-4 py-3 text-sm"
        >
          {unavailable
            ? t("prep.toeflWriting.unavailable")
            : t("prep.toeflWriting.failed")}
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="toefl-writing-retry"
            onClick={() => void submit(submission?.id)}
            className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4"
          >
            {t("prep.toeflWriting.retry")}
          </button>
          <Link
            href="/prep"
            className="text-forest-600 text-sm min-h-[44px] flex items-center px-2"
          >
            {t("prep.toeflWriting.backHome")}
          </Link>
        </div>
      </div>
    );
  }

  const timeUp = remaining === 0;
  const submitting = phase === "submitting";
  const audioReady =
    integrated && selectedPrompt?.audio_status === "ready" && selectedPrompt.audio_url;

  return (
    <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
      <header>
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.toeflWriting.title")}
        </h1>
        <p className="text-sm text-ink-500 mt-1">{t("prep.toeflWriting.subtitle")}</p>
      </header>

      {errorMessage && (
        <div
          role="alert"
          className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3 text-sm"
        >
          {errorMessage}
        </div>
      )}

      <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm space-y-4">
        {selectedPrompt ? (
          <>
            <div>
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs uppercase tracking-wide text-ink-400">
                  {integrated
                    ? t("prep.toeflWriting.integratedTitle")
                    : t("prep.toeflWriting.academicTitle")}
                </p>
                <span
                  data-testid="toefl-writing-word-target"
                  className="text-xs text-ink-400"
                >
                  {t("prep.toeflWriting.wordTarget", {
                    min: selectedPrompt.word_min,
                    max: selectedPrompt.word_max,
                  })}
                </span>
              </div>
              <h2
                className="font-semibold text-forest-800 mt-1"
                data-testid="toefl-writing-prompt-title"
              >
                {selectedPrompt.title}
              </h2>
              <p
                className="text-sm text-ink-600 mt-2"
                data-testid="toefl-writing-prompt"
              >
                {selectedPrompt.prompt}
              </p>
            </div>

            {prompts.length > 1 && (
              <label className="block text-sm text-ink-600">
                {t("prep.toeflWriting.choosePrompt")}
                <select
                  data-testid="toefl-writing-prompt-select"
                  value={promptId}
                  disabled={submitting}
                  onChange={(event) => {
                    setPromptId(event.target.value);
                    setEssay("");
                    setSubmission(null);
                    setPhase("writing");
                  }}
                  className="mt-1 block w-full rounded-xl border border-ink-200 px-3 py-2"
                >
                  {prompts.map((prompt) => (
                    <option key={prompt.id} value={prompt.id}>
                      {prompt.title}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {integrated ? (
              <div className="space-y-3">
                <div>
                  <p className="text-xs uppercase tracking-wide text-ink-400">
                    {t("prep.toeflWriting.readingLabel")}
                  </p>
                  <p
                    data-testid="toefl-writing-reading"
                    className="text-sm text-ink-600 mt-1"
                  >
                    {selectedPrompt.reading_passage}
                  </p>
                </div>

                <div className="rounded-xl border border-ink-100 bg-cream-50 px-4 py-3 space-y-2">
                  <p className="text-xs uppercase tracking-wide text-ink-400">
                    {t("prep.toeflWriting.lectureLabel")}
                  </p>
                  <p className="text-sm text-ink-600">
                    {t("prep.toeflWriting.audioInstruction")}
                  </p>
                  {audioReady ? (
                    <>
                      <audio
                        ref={audioRef}
                        data-testid="toefl-writing-audio"
                        src={selectedPrompt.audio_url ?? undefined}
                        controls={false}
                        preload="none"
                      />
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          data-testid="toefl-writing-play"
                          disabled={plays >= MAX_PLAYS}
                          onClick={playAudio}
                          className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
                        >
                          {plays >= MAX_PLAYS
                            ? t("prep.toeflWriting.playLimit")
                            : t("prep.toeflWriting.play", { left: MAX_PLAYS - plays })}
                        </button>
                        <span
                          data-testid="toefl-writing-plays-left"
                          className="text-sm text-ink-500"
                        >
                          {t("prep.toeflWriting.playsLeft", {
                            count: MAX_PLAYS - plays,
                          })}
                        </span>
                      </div>
                    </>
                  ) : selectedPrompt.audio_status === "audio_unavailable" ? (
                    <div
                      data-testid="toefl-writing-audio-unavailable"
                      role="alert"
                      className="text-sm text-ink-700"
                    >
                      <p>{t("prep.toeflWriting.audioUnavailable")}</p>
                      <button
                        type="button"
                        data-testid="toefl-writing-audio-retry"
                        disabled={preparingAudio}
                        onClick={() => void prepareAudio()}
                        className="mt-2 rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
                      >
                        {t("prep.toeflWriting.retryAudio")}
                      </button>
                    </div>
                  ) : (
                    <div data-testid="toefl-writing-preparing" role="status">
                      <p className="text-sm text-ink-500">
                        {t("prep.toeflWriting.preparing")}
                      </p>
                      <button
                        type="button"
                        data-testid="toefl-writing-audio-retry"
                        disabled={preparingAudio}
                        onClick={() => void prepareAudio()}
                        className="mt-2 rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
                      >
                        {t("prep.toeflWriting.retryAudio")}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2" data-testid="toefl-writing-discussion">
                <p className="text-xs uppercase tracking-wide text-ink-400">
                  {t("prep.toeflWriting.discussionLabel")}
                </p>
                {posts.map((post) => (
                  <div
                    key={`${post.author}-${post.text}`}
                    data-testid="toefl-writing-post"
                    data-role={post.role}
                    className="rounded-xl border border-ink-100 bg-cream-50 px-4 py-3"
                  >
                    <p className="text-xs font-semibold text-forest-700">
                      {post.author} ·{" "}
                      {post.role === "professor"
                        ? t("prep.toeflWriting.professor")
                        : t("prep.toeflWriting.classmate")}
                    </p>
                    <p className="text-sm text-ink-600 mt-1">{post.text}</p>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between text-sm">
              <span
                data-testid="toefl-writing-timer"
                aria-live="polite"
                className={
                  timeUp
                    ? "font-semibold text-coral-700"
                    : "font-semibold text-forest-800"
                }
              >
                {formatClock(remaining)}
              </span>
              <span data-testid="toefl-writing-word-count" className="text-ink-500">
                {t("prep.toeflWriting.wordCount", { count: wordCount })}
              </span>
            </div>

            {timeUp && (
              <p data-testid="toefl-writing-time-up" className="text-sm text-coral-700">
                {t("prep.toeflWriting.timeUp")}
              </p>
            )}

            <label className="block text-sm text-ink-600">
              {t("prep.toeflWriting.essayLabel")}
              <textarea
                data-testid="toefl-writing-essay"
                value={essay}
                maxLength={TOEFL_WRITING_ESSAY_MAX_CHARS}
                disabled={submitting || !selectedPrompt}
                onChange={(event) => setEssay(event.target.value)}
                placeholder={t("prep.toeflWriting.essayPlaceholder")}
                rows={14}
                className="mt-1 block w-full rounded-xl border border-ink-200 px-3 py-2 font-normal text-ink-800"
              />
            </label>

            <button
              type="button"
              data-testid="toefl-writing-submit"
              disabled={submitting || wordCount === 0 || !selectedPrompt}
              onClick={() => void submit()}
              className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
            >
              {submitting
                ? t("prep.toeflWriting.submitting")
                : t("prep.toeflWriting.submit")}
            </button>
          </>
        ) : (
          <p className="text-ink-500">{t("prep.toeflWriting.empty")}</p>
        )}
      </section>

      <div className="flex justify-center pb-4">
        <Link
          href="/prep"
          className="text-forest-600 text-sm min-h-[44px] flex items-center px-4"
        >
          {t("prep.toeflWriting.backHome")}
        </Link>
      </div>
    </div>
  );
}
