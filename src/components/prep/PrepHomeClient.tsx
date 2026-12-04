"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import type { DailyMixResponse } from "./prepClient";

/**
 * /prep — today's Adaptive Daily Mix launcher. Reads
 * `GET /api/prep/daily-mix?childId=...&day=weekday|weekend` (PREP-2). Shows
 * mix items, the time budget, and the mode. No predicted/scaled exam score
 * anywhere (SCEN-SESS-12).
 */
export default function PrepHomeClient() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mix, setMix] = useState<DailyMixResponse | null>(null);
  const [weekendMinutes, setWeekendMinutes] = useState<number | null>(null);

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

        const response = await fetch(
          `/api/prep/daily-mix?childId=${encodeURIComponent(child.id)}&day=weekday`
        );
        if (!response.ok) {
          if (!cancelled) setError(t("prep.home.loadError"));
          return;
        }
        const data = (await response.json()) as DailyMixResponse;
        if (!cancelled) setMix(data);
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

          {mix.items.length === 0 ? (
            <p className="text-ink-500 py-6 text-center">
              {t("prep.home.empty")}
            </p>
          ) : (
            <>
              <ul className="mt-4 space-y-2">
                {mix.items.map((item) => (
                  <li
                    key={`${item.kind}-${item.refId}`}
                    className="flex items-center justify-between bg-cream-50 border border-ink-100 rounded-xl px-4 min-h-[44px]"
                  >
                    <span className="text-sm font-medium text-ink-700">
                      {t(`prep.home.kindLabel.${item.kind}`)}
                    </span>
                    <span className="text-xs text-ink-400">
                      {item.estimatedMinutes} min
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-ink-400">
                {t("prep.home.itemsInMix", { count: mix.items.length })}
              </p>
            </>
          )}

          <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Link
              href="/prep/verbal"
              className="flex items-center justify-center rounded-xl bg-forest-500 text-white font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
            >
              {t("prep.verbal.synonymDrill")}
            </Link>
            <Link
              href="/prep/analogy"
              className="flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
            >
              {t("prep.verbal.analogyDrill")}
            </Link>
          </div>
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
          <Link
            href="/prep/verbal"
            className="mt-4 flex items-center justify-center rounded-xl border border-forest-300 text-forest-700 font-semibold min-h-[44px] px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
          >
            {t("prep.home.weekendStart")}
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
