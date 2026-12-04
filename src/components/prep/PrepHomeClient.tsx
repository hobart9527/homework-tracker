"use client";

import { useEffect, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import type { DailyMixItem } from "@/lib/prep/daily-mix";
import type { DailyMixResponse } from "./prepClient";
import { decideLaunch, fitToBudget, writePlan, type LaunchDecision } from "./sessionPlan";

/**
 * /prep — today's Adaptive Daily Mix launcher. Reads
 * `GET /api/prep/daily-mix?childId=...&day=weekday|weekend` (PREP-2). Shows
 * each queue in returned order, the time budget, and the mode. No
 * predicted/scaled exam score anywhere (SCEN-SESS-12).
 *
 * Every item of a queue is listed with its position and its kind, including
 * the vocabulary, mistake re-drill, and reading items the drill cannot run in
 * Phase 1 (PREP5-2): they are shown where they sit, never substituted.
 *
 * Launching hands the assembled session to the drill: the queue, mode, and
 * budget travel in sessionStorage and the drill consumes exactly the plan.
 * Weekend Section Block requests the weekend mix with `day=weekend` and starts
 * the session as `section_block`. A mix with no verbal item cannot start a
 * drill: the launcher says so and the click does not navigate.
 */
export default function PrepHomeClient() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mix, setMix] = useState<DailyMixResponse | null>(null);
  const [weekendMix, setWeekendMix] = useState<DailyMixResponse | null>(null);
  const [weekendMinutes, setWeekendMinutes] = useState<number | null>(null);
  const [ssatEnabled, setSsatEnabled] = useState(false);
  const [toeflEnabled, setToeflEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const supabase = createClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!session || cancelled) {
          return;
        }

        // The child's own row drives everything: when prep_enabled is false
        // there is no Prep data request at all (SCEN-ACT-05).
        const { data: child } = await supabase
          .from("children")
          .select("id, prep_enabled, prep_tracks, prep_weekend_minutes")
          .eq("id", session.user.id)
          .single();
        if (!child || cancelled) {
          return;
        }
        if (!child.prep_enabled) {
          router.replace(`/${locale}`);
          return;
        }

        setWeekendMinutes(child.prep_weekend_minutes ?? null);
        const childTracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
        setSsatEnabled(childTracks.includes("ssat"));
        setToeflEnabled(childTracks.includes("toefl"));
        const childId = encodeURIComponent(child.id);

        const weekdayResponse = await fetch(
          `/api/prep/daily-mix?childId=${childId}&day=weekday`
        );
        if (!weekdayResponse.ok) {
          if (!cancelled) setError(t("prep.home.loadError"));
          return;
        }
        const weekdayData = (await weekdayResponse.json()) as DailyMixResponse;
        if (!cancelled) setMix(weekdayData);

        // The weekend Section Block only exists when the parent configured a
        // weekend target; otherwise no weekend request is made (SCEN-ACT-04).
        if (child.prep_weekend_minutes != null && !cancelled) {
          const weekendResponse = await fetch(
            `/api/prep/daily-mix?childId=${childId}&day=weekend`
          );
          if (weekendResponse.ok) {
            const weekendData = (await weekendResponse.json()) as DailyMixResponse;
            if (!cancelled) setWeekendMix(weekendData);
          }
        }
      } catch {
        if (!cancelled) setError(t("prep.home.loadError"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  const hasWeekendBlock = weekendMinutes != null;
  const mixLaunch = decideLaunch(mix, "daily_mix");
  const weekendLaunch = decideLaunch(weekendMix, "section_block");
  const planItems = mix
    ? fitToBudget(mix.items, mix.budgetMinutes)
    : [];
  // A plan reaches the quantitative drill when the mix has quantitative
  // content: a targeted quantitative drill or a due mistake (the server names
  // the mistake's domain only when it resolves it).
  const hasQuantitativePlan = planItems.some(
    (item) => item.kind === "quantitative" || item.kind === "mistake_redrill"
  );
  const onQuantitativeLaunch = () => {
    if (!mix || !hasQuantitativePlan) return;
    writePlan({
      mode: mix.mode,
      budgetMinutes: mix.budgetMinutes,
      items: planItems,
    });
  };

  const hasListeningPlan = planItems.some(
    (item) => item.kind === "listening" || item.kind === "mistake_redrill"
  );
  const onListeningLaunch = () => {
    if (!mix || !hasListeningPlan) return;
    writePlan({
      mode: mix.mode,
      budgetMinutes: mix.budgetMinutes,
      items: planItems,
    });
  };

  // Launching stores the plan for the drill. When nothing in the mix can
  // start, the click is cancelled so the link cannot navigate; the notice
  // under the mix already names the kinds that are not supported.
  const onLaunch = (decision: LaunchDecision) =>
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (decision.launchable) {
        writePlan(decision.plan);
        return;
      }
      event.preventDefault();
    };

  return (
    <div className="px-4 py-6 max-w-3xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.home.title")}
        </h1>
        <p className="text-sm text-ink-500 mt-1">{t("prep.home.subtitle")}</p>
      </header>

      {loading && (
        <div className="text-ink-500 py-8 text-center" role="status">
          {t("common.loading")}
        </div>
      )}

      {error && (
        <div role="alert" className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3">
          {error}
        </div>
      )}

      {!loading && !error && mix && (
        <section
          aria-label={t("prep.home.dailyMix")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <div className="flex items-baseline justify-between">
            <h2 className="font-semibold text-forest-800">
              {mix.mode === "section_block"
                ? t("prep.home.sectionBlock")
                : t("prep.home.dailyMix")}
            </h2>
            <span className="text-sm text-ink-500">
              {t("prep.home.budget", { minutes: mix.budgetMinutes })}
            </span>
          </div>

          <MixQueue items={mix.items} />

          <LaunchNotice decision={mixLaunch} />

          <Link
            href="/prep/verbal"
            data-testid="daily-mix-launch"
            data-launchable={mixLaunch.launchable ? "true" : "false"}
            aria-disabled={mixLaunch.launchable ? undefined : true}
            onClick={onLaunch(mixLaunch)}
            className="mt-5 flex items-center justify-center rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.home.start")}
          </Link>
        </section>
      )}

      {!loading && !error && (
        <section
          aria-label={t("prep.home.sectionBlock")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.home.sectionBlock")}
          </h2>
          {hasWeekendBlock ? (
            <p className="text-sm text-ink-500 mt-1">
              {t("prep.home.budget", { minutes: weekendMinutes! })}
            </p>
          ) : (
            <p className="text-sm text-ink-500 mt-1">
              {t("prep.home.weekendUnavailable")}
            </p>
          )}
          {hasWeekendBlock && weekendMix && weekendMix.items.length > 0 && (
            <MixQueue items={weekendMix.items} />
          )}
          {hasWeekendBlock && weekendMix && (
            <>
              <LaunchNotice decision={weekendLaunch} />
              <Link
                href="/prep/verbal"
                data-testid="weekend-launch"
                data-launchable={weekendLaunch.launchable ? "true" : "false"}
                aria-disabled={weekendLaunch.launchable ? undefined : true}
                onClick={onLaunch(weekendLaunch)}
                className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
              >
                {t("prep.home.weekendStart")}
              </Link>
            </>
          )}
        </section>
      )}

      {!loading && !error && ssatEnabled && (
        <section
          aria-label={t("prep.quantitative.title")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.quantitative.title")}
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.quantitative.subtitle")}
          </p>
          <Link
            href="/prep/quantitative"
            data-testid="quantitative-launch"
            data-plan={hasQuantitativePlan ? "true" : "false"}
            onClick={onQuantitativeLaunch}
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.quantitative.start")}
          </Link>
        </section>
      )}

      {!loading && !error && ssatEnabled && (
        <section
          aria-label={t("prep.writing.title")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.writing.title")}
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.writing.subtitle")}
          </p>
          <Link
            href="/prep/writing"
            data-testid="writing-launch"
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.writing.start")}
          </Link>
        </section>
      )}

      {!loading && !error && toeflEnabled && (
        <section
          aria-label={t("prep.listening.title")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.listening.title")}
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.listening.subtitle")}
          </p>
          <Link
            href="/prep/listening"
            data-testid="listening-launch"
            data-plan={hasListeningPlan ? "true" : "false"}
            onClick={onListeningLaunch}
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.listening.start")}
          </Link>
        </section>
      )}

      {!loading && !error && toeflEnabled && (
        <section
          aria-label={t("prep.toeflWriting.title")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflWriting.title")}
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.toeflWriting.subtitle")}
          </p>
          <Link
            href="/prep/toefl-writing"
            data-testid="toefl-writing-launch"
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.toeflWriting.start")}
          </Link>
        </section>
      )}

      {!loading && !error && toeflEnabled && (
        <section
          aria-label={t("prep.toeflSpeaking.title")}
          className="bg-white rounded-2xl border border-ink-200 p-5 shadow-sm"
        >
          <h2 className="font-semibold text-forest-800">
            {t("prep.toeflSpeaking.title")}
          </h2>
          <p className="text-sm text-ink-500 mt-1">
            {t("prep.toeflSpeaking.subtitle")}
          </p>
          <Link
            href="/prep/toefl-speaking"
            data-testid="toefl-speaking-launch"
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.toeflSpeaking.start")}
          </Link>
        </section>
      )}

      <div className="flex justify-center pb-4">
        <Link
          href="/"
          className="text-forest-600 text-sm min-h-[44px] flex items-center px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
        >
          {t("prep.home.backHome")}
        </Link>
      </div>
    </div>
  );
}

/**
 * An assembled queue in returned order. Each line carries its 1-based position
 * and its kind, so the items the drill cannot run yet are seen exactly where
 * they sit (PREP5-2); an empty queue says so instead of rendering nothing.
 */
function MixQueue({ items }: { items: DailyMixItem[] }) {
  const { t } = useTranslation();
  if (items.length === 0) {
    return <p className="text-ink-500 py-6 text-center">{t("prep.home.empty")}</p>;
  }
  return (
    <>
      <ul className="mt-4 space-y-2" data-testid="mix-queue">
        {items.map((item, index) => (
          <li
            key={`${item.kind}-${item.refId}`}
            data-testid="mix-queue-row"
            data-kind={item.kind}
            data-position={index + 1}
            className="flex items-center justify-between gap-3 bg-cream-50 border border-ink-100 rounded-xl px-4 min-h-[44px]"
          >
            <span className="flex items-baseline gap-2 text-sm font-medium text-ink-700">
              <span className="tabular-nums text-ink-400">{index + 1}.</span>
              {t(`prep.home.kindLabel.${item.kind}`)}
            </span>
            <span className="text-xs text-ink-400">
              {item.estimatedMinutes} min
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-ink-400">
        {t("prep.home.itemsInMix", { count: items.length })}
      </p>
    </>
  );
}

/**
 * What a launch leaves out. A mix that cannot start at all is an alert; a mix
 * that starts with only its verbal items is a note. Either way the kinds are
 * named, so no part of the mix disappears silently. The note names each kind
 * once, in session order; the queue list above it keeps every item at its own
 * position.
 */
function LaunchNotice({ decision }: { decision: LaunchDecision }) {
  const { t } = useTranslation();
  const kinds = [...new Set(decision.deferred.map((item) => item.kind))]
    .map((kind) => t(`prep.home.kindLabel.${kind}`))
    .join(" · ");
  if (decision.deferred.length === 0) return null;
  if (decision.launchable) {
    return (
      <p
        role="status"
        data-testid="launch-partial"
        className="mt-3 text-sm text-ink-700 bg-honey-50 border border-honey-200 rounded-xl px-4 py-3"
      >
        {t("prep.home.partialLaunch", { kinds })}
      </p>
    );
  }
  return (
    <div
      role="alert"
      data-testid="launch-unsupported"
      className="mt-3 text-ink-700 bg-honey-50 border border-honey-200 rounded-xl px-4 py-3"
    >
      {t("prep.home.unsupportedKind", { kinds })}
    </div>
  );
}
