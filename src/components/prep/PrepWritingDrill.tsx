"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import {
  WRITING_ESSAY_MAX_CHARS,
  WRITING_LIMIT_SECONDS,
  countWritingWords,
} from "@/lib/prep/writing/contracts";

type WritingPrompt = {
  id: string;
  slug: string;
  genre: string;
  title: string;
  prompt: string;
  created_at: string;
};

type WritingRubric = {
  ideas: number;
  organization: number;
  language: number;
  conventions: number;
  overall: number;
};

type WritingFeedback = {
  strengths: string[];
  improvements: string[];
};

type WritingSubmission = {
  id: string;
  prompt_id: string;
  status: string;
  word_count: number;
  duration_seconds: number;
  rubric: WritingRubric | null;
  feedback: WritingFeedback | null;
  graded_at: string | null;
  created_at: string;
  updated_at: string;
};

type Phase =
  | "loading"
  | "writing"
  | "submitting"
  | "graded"
  | "grading_unavailable"
  | "grading_failed"
  | "error";

const DIMENSIONS = ["ideas", "organization", "language", "conventions"] as const;

function clampRemaining(value: number): number {
  return Math.max(0, Math.min(value, WRITING_LIMIT_SECONDS));
}

function formatClock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * /prep/writing — SSAT 25-minute writing drill.
 *
 * The prompt and the 25-minute countdown are always visible while writing. The
 * page never auto-submits when time runs out and never fabricates feedback:
 * `grading_unavailable` and `grading_failed` are shown as explicit retryable
 * states, and no predicted SSAT score appears anywhere.
 */
export default function PrepWritingDrill() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [childId, setChildId] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<WritingPrompt[]>([]);
  const [promptId, setPromptId] = useState<string>("");
  const [essay, setEssay] = useState("");
  const [remaining, setRemaining] = useState(WRITING_LIMIT_SECONDS);
  const [submission, setSubmission] = useState<WritingSubmission | null>(null);

  const wordCount = countWritingWords(essay);
  const selectedPrompt = prompts.find((prompt) => prompt.id === promptId) ?? null;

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

        const response = await fetch(
          `/api/prep/writing?childId=${encodeURIComponent(child.id)}`
        );
        if (!response.ok) {
          if (!cancelled) {
            setErrorMessage(t("prep.writing.loadError"));
            setPhase("error");
          }
          return;
        }
        const data = (await response.json()) as { prompts?: WritingPrompt[] };
        const loaded = data.prompts ?? [];
        if (!cancelled) {
          setPrompts(loaded);
          setPromptId(loaded[0]?.id ?? "");
          setPhase("writing");
        }
      } catch {
        if (!cancelled) {
          setErrorMessage(t("prep.writing.loadError"));
          setPhase("error");
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  // The countdown stops at 00:00 but the drill never auto-submits: the child
  // decides when to turn the essay in.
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
  }, [phase]);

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
          durationSeconds: clampRemaining(WRITING_LIMIT_SECONDS - remaining),
        };

    try {
      const response = await fetch("/api/prep/writing/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as {
        submission?: WritingSubmission;
        error?: string;
      };
      if (!response.ok || !data.submission) {
        setErrorMessage(t("prep.writing.submitError"));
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
      setErrorMessage(t("prep.writing.submitError"));
      setPhase("writing");
    }
  }

  function startOver() {
    setEssay("");
    setRemaining(WRITING_LIMIT_SECONDS);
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
          {errorMessage ?? t("prep.writing.loadError")}
        </p>
        <Link
          href="/prep"
          className="mt-4 inline-flex text-forest-600 text-sm min-h-[44px] items-center"
        >
          {t("prep.writing.backHome")}
        </Link>
      </div>
    );
  }

  if (phase === "graded" && submission?.rubric) {
    return (
      <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
        <header>
          <h1 className="text-2xl font-bold text-forest-800">{t("prep.writing.title")}</h1>
          <p className="text-sm text-ink-500 mt-1">{t("prep.writing.rubricSubtitle")}</p>
        </header>

        <section
          aria-label={t("prep.writing.rubric")}
          data-testid="writing-rubric"
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm space-y-3"
        >
          {DIMENSIONS.map((dimension) => (
            <div
              key={dimension}
              data-testid={`writing-dimension-${dimension}`}
              className="flex items-center justify-between text-sm"
            >
              <span className="text-ink-600">{t(`prep.writing.dimension.${dimension}`)}</span>
              <span className="font-semibold text-forest-800">
                {submission.rubric![dimension]} / 4
              </span>
            </div>
          ))}
          <div
            data-testid="writing-overall"
            className="flex items-center justify-between border-t border-ink-200 pt-3 text-sm"
          >
            <span className="font-semibold text-ink-700">{t("prep.writing.overall")}</span>
            <span className="font-semibold text-forest-800">
              {submission.rubric.overall} / 4
            </span>
          </div>
        </section>

        <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm">
          <h2 className="font-semibold text-forest-800">{t("prep.writing.nextSteps")}</h2>
          <ul data-testid="writing-improvements" className="mt-3 space-y-2 text-sm text-ink-600">
            {(submission.feedback?.improvements ?? []).map((item) => (
              <li key={item}>• {item}</li>
            ))}
          </ul>
          {(submission.feedback?.strengths?.length ?? 0) > 0 && (
            <ul data-testid="writing-strengths" className="mt-4 space-y-2 text-sm text-ink-500">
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
            {t("prep.writing.newEssay")}
          </button>
          <Link
            href="/prep"
            className="text-forest-600 text-sm min-h-[44px] flex items-center px-2"
          >
            {t("prep.writing.backHome")}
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
          <h1 className="text-2xl font-bold text-forest-800">{t("prep.writing.title")}</h1>
          <p className="text-sm text-ink-500 mt-1">{t("prep.writing.subtitle")}</p>
        </header>
        <div
          data-testid={unavailable ? "writing-unavailable" : "writing-failed"}
          role="alert"
          className="bg-amber-50 border border-amber-200 text-ink-700 rounded-xl px-4 py-3 text-sm"
        >
          {unavailable ? t("prep.writing.unavailable") : t("prep.writing.failed")}
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="writing-retry"
            onClick={() => void submit(submission?.id)}
            className="rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4"
          >
            {t("prep.writing.retry")}
          </button>
          <Link href="/prep" className="text-forest-600 text-sm min-h-[44px] flex items-center px-2">
            {t("prep.writing.backHome")}
          </Link>
        </div>
      </div>
    );
  }

  const timeUp = remaining === 0;
  const submitting = phase === "submitting";

  return (
    <div className="px-4 py-6 max-w-3xl mx-auto space-y-5">
      <header>
        <h1 className="text-2xl font-bold text-forest-800">{t("prep.writing.title")}</h1>
        <p className="text-sm text-ink-500 mt-1">{t("prep.writing.subtitle")}</p>
      </header>

      {errorMessage && (
        <div role="alert" className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3 text-sm">
          {errorMessage}
        </div>
      )}

      <section className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm space-y-4">
        {selectedPrompt ? (
          <>
            <div>
              <p className="text-xs uppercase tracking-wide text-ink-400">
                {t("prep.writing.promptLabel")}
              </p>
              <h2 className="font-semibold text-forest-800 mt-1" data-testid="writing-prompt-title">
                {selectedPrompt.title}
              </h2>
              <p className="text-sm text-ink-600 mt-2" data-testid="writing-prompt">
                {selectedPrompt.prompt}
              </p>
            </div>

            {prompts.length > 1 && (
              <label className="block text-sm text-ink-600">
                {t("prep.writing.choosePrompt")}
                <select
                  data-testid="writing-prompt-select"
                  value={promptId}
                  disabled={submitting}
                  onChange={(event) => setPromptId(event.target.value)}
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
          </>
        ) : (
          <p className="text-ink-500">{t("prep.writing.empty")}</p>
        )}

        <div className="flex items-center justify-between text-sm">
          <span
            data-testid="writing-timer"
            aria-live="polite"
            className={timeUp ? "font-semibold text-coral-700" : "font-semibold text-forest-800"}
          >
            {formatClock(remaining)}
          </span>
          <span data-testid="writing-word-count" className="text-ink-500">
            {t("prep.writing.wordCount", { count: wordCount })}
          </span>
        </div>

        {timeUp && (
          <p data-testid="writing-time-up" className="text-sm text-coral-700">
            {t("prep.writing.timeUp")}
          </p>
        )}

        <label className="block text-sm text-ink-600">
          {t("prep.writing.essayLabel")}
          <textarea
            data-testid="writing-essay"
            value={essay}
            maxLength={WRITING_ESSAY_MAX_CHARS}
            disabled={submitting || !selectedPrompt}
            onChange={(event) => setEssay(event.target.value)}
            placeholder={t("prep.writing.essayPlaceholder")}
            rows={14}
            className="mt-1 block w-full rounded-xl border border-ink-200 px-3 py-2 font-normal text-ink-800"
          />
        </label>

        <button
          type="button"
          data-testid="writing-submit"
          disabled={submitting || wordCount === 0 || !selectedPrompt}
          onClick={() => void submit()}
          className="w-full rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 disabled:opacity-50"
        >
          {submitting ? t("prep.writing.submitting") : t("prep.writing.submit")}
        </button>
      </section>

      <div className="flex justify-center pb-4">
        <Link href="/prep" className="text-forest-600 text-sm min-h-[44px] flex items-center px-4">
          {t("prep.writing.backHome")}
        </Link>
      </div>
    </div>
  );
}
