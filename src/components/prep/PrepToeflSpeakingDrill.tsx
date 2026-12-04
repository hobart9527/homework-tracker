"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import type { ToeflSpeakingTaskType } from "@/lib/prep/toefl-speaking/contracts";

type ToeflSpeakingPrompt = {
  id: string;
  slug: string;
  task_type: ToeflSpeakingTaskType;
  title: string;
  prompt: string;
  reading_passage: string | null;
  preparation_seconds: number;
  response_seconds: number;
  audio_status: string;
  audio_url: string | null;
  created_at: string;
};

type ToeflSpeakingRubric = {
  delivery: number;
  language_use: number;
  topic_development: number;
  overall: number;
};

type ToeflSpeakingFeedback = {
  strengths: string[];
  improvements: string[];
  model_response: string;
};

type ToeflSpeakingSubmission = {
  id: string;
  prompt_id: string;
  task_type: string;
  transcript: string | null;
  duration_seconds: number;
  status: string;
  rubric: ToeflSpeakingRubric | null;
  feedback: ToeflSpeakingFeedback | null;
  graded_at: string | null;
  created_at: string;
};

type Phase =
  | "loading"
  | "ready"
  | "submitting"
  | "graded"
  | "transcription_unavailable"
  | "transcription_failed"
  | "grading_unavailable"
  | "grading_failed"
  | "error";

type PrepareResponse = {
  status: "ready" | "preparing" | "audio_unavailable" | "not_required";
  prompt?: ToeflSpeakingPrompt;
};

const DIMENSIONS = [
  "delivery",
  "language_use",
  "topic_development",
  "overall",
] as const;

const MAX_PLAYS = 2;

function formatClock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * Recording MIME must stay inside the submit route's allow-list, so Safari's
 * mp4 preference is deliberately not used here.
 */
function resolveRecordingMime(): { recorderMime: string; blobMime: string; extension: string } {
  if (
    typeof MediaRecorder === "undefined" ||
    typeof MediaRecorder.isTypeSupported !== "function"
  ) {
    return { recorderMime: "", blobMime: "audio/webm", extension: "webm" };
  }
  if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
    return { recorderMime: "audio/webm;codecs=opus", blobMime: "audio/webm", extension: "webm" };
  }
  if (MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")) {
    return { recorderMime: "audio/ogg;codecs=opus", blobMime: "audio/ogg", extension: "ogg" };
  }
  if (MediaRecorder.isTypeSupported("audio/wav")) {
    return { recorderMime: "audio/wav", blobMime: "audio/wav", extension: "wav" };
  }
  return { recorderMime: "", blobMime: "audio/webm", extension: "webm" };
}

/**
 * /prep/toefl-speaking — TOEFL speaking drill.
 *
 * Independent and integrated tasks share one page. The child reads the prompt
 * (and, for integrated, the passage and lecture audio capped at two plays with
 * no transcript), waits out the preparation countdown, records a response
 * capped at the prompt's response time, and submits the recording as
 * multipart form data. The server transcribes and grades it; audio is never
 * retained.
 *
 * Grading is advisory practice feedback. The four rubric dimensions,
 * transcript and model response appear only after a graded response;
 * unavailable/failed states are explicit and never fabricated, and no
 * predicted or scaled TOEFL score is shown.
 */
export default function PrepToeflSpeakingDrill() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<ToeflSpeakingPrompt[]>([]);
  const [promptId, setPromptId] = useState<string>("");
  const [started, setStarted] = useState(false);
  const [prepRemaining, setPrepRemaining] = useState(0);
  const [recording, setRecording] = useState(false);
  const [responseRemaining, setResponseRemaining] = useState(0);
  const [recorded, setRecorded] = useState<{ blob: Blob; extension: string } | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [plays, setPlays] = useState(0);
  const [preparingAudio, setPreparingAudio] = useState(false);
  const [submission, setSubmission] = useState<ToeflSpeakingSubmission | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const stopRecordingRef = useRef<() => void>(() => undefined);

  const selectedPrompt = prompts.find((prompt) => prompt.id === promptId) ?? null;
  const integrated = selectedPrompt?.task_type === "integrated";
  const audioReady =
    integrated && selectedPrompt?.audio_status === "ready" && selectedPrompt.audio_url;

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
          `/api/prep/toefl-speaking?childId=${encodeURIComponent(child.id)}`
        );
        if (!response.ok) {
          if (!cancelled) {
            setErrorMessage(t("prep.toeflSpeaking.loadError"));
            setPhase("error");
          }
          return;
        }
        const data = (await response.json()) as { prompts?: ToeflSpeakingPrompt[] };
        const loaded = data.prompts ?? [];
        if (!cancelled) {
          setPrompts(loaded);
          setPromptId(loaded[0]?.id ?? "");
          setPhase(loaded.length === 0 ? "error" : "ready");
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.toeflSpeaking.loadError"));
          setPhase("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  // A prompt switch resets preparation, recording and playback.
  useEffect(() => {
    if (selectedPrompt) {
      setPrepRemaining(selectedPrompt.preparation_seconds);
    }
    setStarted(false);
    setRecording(false);
    setRecorded(null);
    setResponseRemaining(0);
    setPlays(0);
  }, [selectedPrompt?.id, selectedPrompt?.preparation_seconds]);

  // The preparation countdown starts only when the child starts the task.
  useEffect(() => {
    if (!started || prepRemaining <= 0) return;
    const timeout = setTimeout(() => {
      setPrepRemaining((previous) => Math.max(0, previous - 1));
    }, 1000);
    return () => clearTimeout(timeout);
  }, [started, prepRemaining]);

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    }
  }, []);
  stopRecordingRef.current = stopRecording;

  // The response countdown caps recording at the prompt's response time. It
  // stops the recorder but never auto-submits.
  useEffect(() => {
    if (!recording) return;
    const timeout = setTimeout(() => {
      setResponseRemaining((previous) => {
        if (previous <= 1) {
          stopRecordingRef.current();
          return 0;
        }
        return previous - 1;
      });
    }, 1000);
    return () => clearTimeout(timeout);
  }, [recording, responseRemaining]);

  // Integrated audio is prepared lazily once, behind the trusted route.
  const prepareAudio = useCallback(async () => {
    if (!childId || !selectedPrompt) return;
    setPreparingAudio(true);
    try {
      const response = await fetch("/api/prep/toefl-speaking/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ childId, promptId: selectedPrompt.id }),
      });
      if (!response.ok) return;
      const data = (await response.json()) as PrepareResponse;
      if (data.prompt) {
        const nextPrompt = data.prompt;
        setPrompts((previous) =>
          previous.map((prompt) =>
            prompt.id === nextPrompt.id ? nextPrompt : prompt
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
    if (phase !== "ready" || !childId || !selectedPrompt) return;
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

  async function startRecording() {
    setRecordError(null);
    if (
      typeof window === "undefined" ||
      typeof MediaRecorder === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setUnsupported(true);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const format = resolveRecordingMime();
      const recorder = format.recorderMime
        ? new MediaRecorder(stream, { mimeType: format.recorderMime })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: format.blobMime });
        setRecorded({ blob, extension: format.extension });
        setRecording(false);
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        recorderRef.current = null;
        chunksRef.current = [];
      };

      recorder.start();
      setRecorded(null);
      setResponseRemaining(selectedPrompt?.response_seconds ?? 0);
      setRecording(true);
    } catch (error) {
      setRecordError(
        error instanceof Error && error.name === "NotAllowedError"
          ? t("prep.toeflSpeaking.permissionDenied")
          : t("prep.toeflSpeaking.recordError")
      );
      setRecording(false);
    }
  }

  async function submit() {
    if (!childId || !selectedPrompt || !recorded) return;
    setErrorMessage(null);
    setPhase("submitting");

    const form = new FormData();
    form.set("childId", childId);
    form.set("promptId", selectedPrompt.id);
    form.set(
      "durationSeconds",
      String(Math.max(0, selectedPrompt.response_seconds - responseRemaining))
    );
    form.set(
      "audio",
      new File([recorded.blob], `response.${recorded.extension}`, {
        type: recorded.blob.type,
      })
    );

    try {
      const response = await fetch("/api/prep/toefl-speaking/submit", {
        method: "POST",
        body: form,
      });
      const data = (await response.json()) as {
        submission?: ToeflSpeakingSubmission;
        error?: string;
      };
      if (!response.ok || !data.submission) {
        setErrorMessage(t("prep.toeflSpeaking.submitError"));
        setPhase("ready");
        return;
      }
      const next = data.submission;
      setSubmission(next);
      if (next.status === "graded") {
        setPhase("graded");
      } else if (
        next.status === "transcription_unavailable" ||
        next.status === "transcription_failed" ||
        next.status === "grading_unavailable" ||
        next.status === "grading_failed"
      ) {
        setPhase(next.status);
      } else {
        setPhase("error");
      }
    } catch {
      setErrorMessage(t("prep.toeflSpeaking.submitError"));
      setPhase("ready");
    }
  }

  function startOver() {
    setSubmission(null);
    setRecorded(null);
    setRecording(false);
    setResponseRemaining(0);
    setStarted(false);
    setPrepRemaining(selectedPrompt?.preparation_seconds ?? 0);
    setPlays(0);
    setRecordError(null);
    setPhase("ready");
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
          {errorMessage ?? t("prep.toeflSpeaking.empty")}
        </p>
        <Link
          href="/prep"
          className="mt-4 inline-flex text-forest-600 text-sm min-h-[44px] items-center"
        >
          {t("prep.toeflSpeaking.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "graded" && submission?.rubric) {
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-forest-800">
            {t("prep.toeflSpeaking.title")}
          </h1>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.toeflSpeaking.rubricSubtitle")}
          </p>
        </header>

        <section
          aria-label={t("prep.toeflSpeaking.rubric")}
          data-testid="toefl-speaking-rubric"
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm space-y-3"
        >
          {DIMENSIONS.map((dimension) => (
            <div
              key={dimension}
              data-testid={`toefl-speaking-dimension-${dimension}`}
              className="flex items-center justify-between text-sm"
            >
              <span className="text-ink-600">
                {t(`prep.toeflSpeaking.dimension.${dimension}`)}
              </span>
              <span className="font-semibold text-forest-800">
                {submission.rubric![dimension]} / 4
              </span>
            </div>
          ))}
        </section>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm">
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflSpeaking.transcriptLabel")}
          </h2>
          <p
            data-testid="toefl-speaking-transcript"
            className="mt-2 text-sm text-ink-600"
          >
            {submission.transcript}
          </p>
        </section>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm">
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflSpeaking.nextSteps")}
          </h2>
          <ul
            data-testid="toefl-speaking-improvements"
            className="mt-3 space-y-2 text-sm text-ink-600"
          >
            {(submission.feedback?.improvements ?? []).map((item) => (
              <li key={item}>• {item}</li>
            ))}
          </ul>
          {(submission.feedback?.strengths?.length ?? 0) > 0 && (
            <ul
              data-testid="toefl-speaking-strengths"
              className="mt-4 space-y-2 text-sm text-ink-500"
            >
              {submission.feedback!.strengths.map((item) => (
                <li key={item}>• {item}</li>
              ))}
            </ul>
          )}
        </section>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm">
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflSpeaking.modelResponse")}
          </h2>
          <p
            data-testid="toefl-speaking-model-response"
            className="mt-2 text-sm text-ink-600"
          >
            {submission.feedback?.model_response}
          </p>
        </section>

        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="toefl-speaking-new-response"
            onClick={startOver}
            className="rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
          >
            {t("prep.toeflSpeaking.newResponse")}
          </button>
          <Link
            href="/prep"
            className="text-forest-600 text-sm min-h-[44px] flex items-center px-2"
          >
            {t("prep.toeflSpeaking.backHome")}
          </Link>
        </div>
      </div>
    );
  }

  if (
    phase === "transcription_unavailable" ||
    phase === "transcription_failed" ||
    phase === "grading_unavailable" ||
    phase === "grading_failed"
  ) {
    const copy = {
      transcription_unavailable: t("prep.toeflSpeaking.transcriptionUnavailable"),
      transcription_failed: t("prep.toeflSpeaking.transcriptionFailed"),
      grading_unavailable: t("prep.toeflSpeaking.gradingUnavailable"),
      grading_failed: t("prep.toeflSpeaking.gradingFailed"),
    }[phase];
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-forest-800">
            {t("prep.toeflSpeaking.title")}
          </h1>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.toeflSpeaking.subtitle")}
          </p>
        </header>
        <div
          data-testid={`toefl-speaking-${phase.replaceAll("_", "-")}`}
          role="alert"
          className="bg-amber-50 border border-amber-200 text-ink-700 rounded-xl px-4 py-3 text-sm"
        >
          {copy}
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="toefl-speaking-retry"
            onClick={startOver}
            className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4"
          >
            {t("prep.toeflSpeaking.retry")}
          </button>
          <Link
            href="/prep"
            className="text-forest-600 text-sm min-h-[44px] flex items-center px-2"
          >
            {t("prep.toeflSpeaking.backHome")}
          </Link>
        </div>
      </div>
    );
  }

  const submitting = phase === "submitting";
  const prepDone = started && prepRemaining === 0;

  return (
    <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
      <header>
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.toeflSpeaking.title")}
        </h1>
        <p className="text-sm text-ink-500 mt-1">
          {t("prep.toeflSpeaking.subtitle")}
        </p>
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
                    ? t("prep.toeflSpeaking.integratedTitle")
                    : t("prep.toeflSpeaking.independentTitle")}
                </p>
                <span className="text-xs text-ink-400">
                  {t("prep.toeflSpeaking.responseBudget", {
                    seconds: selectedPrompt.response_seconds,
                  })}
                </span>
              </div>
              <h2
                className="font-semibold text-forest-800 mt-1"
                data-testid="toefl-speaking-prompt-title"
              >
                {selectedPrompt.title}
              </h2>
              <p
                className="text-sm text-ink-600 mt-2"
                data-testid="toefl-speaking-prompt"
              >
                {selectedPrompt.prompt}
              </p>
            </div>

            {prompts.length > 1 && (
              <label className="block text-sm text-ink-600">
                {t("prep.toeflSpeaking.choosePrompt")}
                <select
                  data-testid="toefl-speaking-prompt-select"
                  value={promptId}
                  disabled={submitting || recording}
                  onChange={(event) => {
                    setPromptId(event.target.value);
                    setPhase("ready");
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

            {integrated && (
              <div className="space-y-3">
                <div>
                  <p className="text-xs uppercase tracking-wide text-ink-400">
                    {t("prep.toeflSpeaking.readingLabel")}
                  </p>
                  <p
                    data-testid="toefl-speaking-reading"
                    className="text-sm text-ink-600 mt-1"
                  >
                    {selectedPrompt.reading_passage}
                  </p>
                </div>

                <div className="rounded-xl border border-ink-100 bg-cream-50 px-4 py-3 space-y-2">
                  <p className="text-xs uppercase tracking-wide text-ink-400">
                    {t("prep.toeflSpeaking.lectureLabel")}
                  </p>
                  <p className="text-sm text-ink-600">
                    {t("prep.toeflSpeaking.audioInstruction")}
                  </p>
                  {audioReady ? (
                    <>
                      <audio
                        ref={audioRef}
                        data-testid="toefl-speaking-audio"
                        src={selectedPrompt.audio_url ?? undefined}
                        controls={false}
                        preload="none"
                      />
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          data-testid="toefl-speaking-play"
                          disabled={plays >= MAX_PLAYS}
                          onClick={playAudio}
                          className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
                        >
                          {plays >= MAX_PLAYS
                            ? t("prep.toeflSpeaking.playLimit")
                            : t("prep.toeflSpeaking.play", { left: MAX_PLAYS - plays })}
                        </button>
                        <span
                          data-testid="toefl-speaking-plays-left"
                          className="text-sm text-ink-500"
                        >
                          {t("prep.toeflSpeaking.playsLeft", {
                            count: MAX_PLAYS - plays,
                          })}
                        </span>
                      </div>
                    </>
                  ) : selectedPrompt.audio_status === "audio_unavailable" ? (
                    <div
                      data-testid="toefl-speaking-audio-unavailable"
                      role="alert"
                      className="text-sm text-ink-700"
                    >
                      <p>{t("prep.toeflSpeaking.audioUnavailable")}</p>
                      <button
                        type="button"
                        data-testid="toefl-speaking-audio-retry"
                        disabled={preparingAudio}
                        onClick={() => void prepareAudio()}
                        className="mt-2 rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
                      >
                        {t("prep.toeflSpeaking.retryAudio")}
                      </button>
                    </div>
                  ) : (
                    <div data-testid="toefl-speaking-preparing" role="status">
                      <p className="text-sm text-ink-500">
                        {t("prep.toeflSpeaking.preparing")}
                      </p>
                      <button
                        type="button"
                        data-testid="toefl-speaking-audio-retry"
                        disabled={preparingAudio}
                        onClick={() => void prepareAudio()}
                        className="mt-2 rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4"
                      >
                        {t("prep.toeflSpeaking.retryAudio")}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="rounded-xl border border-ink-100 px-4 py-3 space-y-2">
              {!started ? (
                <button
                  type="button"
                  data-testid="toefl-speaking-start"
                  disabled={submitting}
                  onClick={() => setStarted(true)}
                  className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
                >
                  {t("prep.toeflSpeaking.startTask")}
                </button>
              ) : (
                <>
                  <div className="flex items-center justify-between text-sm">
                    <span data-testid="toefl-speaking-prep-timer" aria-live="polite">
                      {prepDone
                        ? t("prep.toeflSpeaking.prepDone")
                        : t("prep.toeflSpeaking.prepTimer", {
                            time: formatClock(prepRemaining),
                          })}
                    </span>
                    {recording && (
                      <span
                        data-testid="toefl-speaking-response-timer"
                        aria-live="polite"
                        className="font-semibold text-coral-700"
                      >
                        {t("prep.toeflSpeaking.responseTimer", {
                          time: formatClock(responseRemaining),
                        })}
                      </span>
                    )}
                  </div>

                  {unsupported ? (
                    <p
                      data-testid="toefl-speaking-unsupported"
                      role="alert"
                      className="text-sm text-coral-700"
                    >
                      {t("prep.toeflSpeaking.unsupported")}
                    </p>
                  ) : (
                    <div className="flex flex-wrap items-center gap-3">
                      {recording ? (
                        <button
                          type="button"
                          data-testid="toefl-speaking-stop"
                          onClick={stopRecording}
                          className="rounded-xl bg-coral-600 text-white font-semibold min-h-[44px] px-4"
                        >
                          {t("prep.toeflSpeaking.stop")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid="toefl-speaking-record"
                          disabled={!prepDone || submitting}
                          onClick={() => void startRecording()}
                          className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
                        >
                          {recorded
                            ? t("prep.toeflSpeaking.rerecord")
                            : t("prep.toeflSpeaking.record")}
                        </button>
                      )}
                    </div>
                  )}

                  {recordError && (
                    <p role="alert" className="text-sm text-coral-700">
                      {recordError}
                    </p>
                  )}
                  {recorded && !recording && (
                    <p data-testid="toefl-speaking-recorded" className="text-sm text-forest-700">
                      {t("prep.toeflSpeaking.recorded")}
                    </p>
                  )}
                </>
              )}
            </div>

            <button
              type="button"
              data-testid="toefl-speaking-submit"
              disabled={submitting || !recorded || recording}
              onClick={() => void submit()}
              className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
            >
              {submitting
                ? t("prep.toeflSpeaking.submitting")
                : t("prep.toeflSpeaking.submit")}
            </button>
          </>
        ) : (
          <p className="text-ink-500">{t("prep.toeflSpeaking.empty")}</p>
        )}
      </section>

      <div className="flex justify-center pb-4">
        <Link
          href="/prep"
          className="text-forest-600 text-sm min-h-[44px] flex items-center px-4"
        >
          {t("prep.toeflSpeaking.backHome")}
        </Link>
      </div>
    </div>
  );
}
