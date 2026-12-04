"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { useTranslation } from "@/hooks/useTranslation";
import { createClient } from "@/lib/supabase/client";
import { isMistakeDue, type MistakeEntry } from "@/lib/prep/mistakes";

type VaultFilter = "due" | "all";

/**
 * /prep/vault — Mistake Vault review queue with root-cause tags.
 * Uses `GET /api/prep/mistakes?childId=…` and
 * `PATCH /api/prep/mistakes` (root cause + status reclassification through
 * the checked RPC) exactly as implemented by PREP-3.
 */
export default function PrepVaultClient() {
  const { t } = useTranslation();
  const router = useRouter();
  const locale = useLocale();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [entries, setEntries] = useState<MistakeEntry[]>([]);
  const [childId, setChildId] = useState<string | null>(null);
  const [filter, setFilter] = useState<VaultFilter>("due");
  const [updateErrorId, setUpdateErrorId] = useState<string | null>(null);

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
          .select("id, prep_enabled")
          .eq("id", session.user.id)
          .single();
        if (!child || cancelled) return;
        if (!child.prep_enabled) {
          router.replace(`/${locale}`);
          return;
        }
        setChildId(child.id);

        const response = await fetch(
          `/api/prep/mistakes?childId=${encodeURIComponent(child.id)}`
        );
        if (!response.ok) {
          if (!cancelled) setError(t("prep.vault.loadError"));
          return;
        }
        const data = (await response.json()) as { entries: MistakeEntry[] };
        if (!cancelled) setEntries(data.entries ?? []);
      } catch {
        if (!cancelled) setError(t("prep.vault.loadError"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [locale, router, t]);

  const reclassify = useCallback(
    async (mistakeId: string, patch: { status?: string }) => {
      if (!childId) return;
      setUpdateErrorId(null);
      try {
        const response = await fetch("/api/prep/mistakes", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mistakeId,
            status: patch.status ?? null,
          }),
        });
        if (!response.ok) {
          setUpdateErrorId(mistakeId);
          return;
        }
        const data = (await response.json()) as { mistake: MistakeEntry };
        setEntries((prev) =>
          prev.map((entry) => (entry.id === mistakeId ? data.mistake : entry))
        );
      } catch {
        setUpdateErrorId(mistakeId);
      }
    },
    [childId]
  );

  const visible =
    filter === "due"
      ? entries.filter((entry) => isMistakeDue(entry))
      : entries;

  return (
    <div className="px-4 py-6 max-w-2xl mx-auto space-y-5">
      <header>
        <h1 className="text-2xl font-bold text-forest-800">
          {t("prep.vault.title")}
        </h1>
        <p className="text-sm text-ink-500 mt-1">{t("prep.vault.subtitle")}</p>
      </header>

      <div className="flex gap-2" role="tablist" aria-label={t("prep.vault.subtitle")}>
        {(["due", "all"] as VaultFilter[]).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            onClick={() => setFilter(value)}
            data-testid={`vault-filter-${value}`}
            className={`rounded-full border min-h-[44px] px-4 text-sm font-medium transition-colors duration-fast focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 ${
              filter === value
                ? "bg-forest-500 text-white border-forest-500"
                : "bg-white text-ink-600 border-ink-200"
            }`}
          >
            {value === "due" ? t("prep.vault.dueNow") : t("prep.vault.all")}
          </button>
        ))}
      </div>

      {loading && (
        <div className="text-ink-500 py-8 text-center" role="status">
          {t("common.loading")}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="text-coral-700 bg-coral-50 border border-coral-200 rounded-xl px-4 py-3"
        >
          {error}
        </div>
      )}

      {!loading && !error && visible.length === 0 && (
        <p className="text-ink-500 py-8 text-center">{t("prep.vault.empty")}</p>
      )}

      <ul className="space-y-3">
        {visible.map((entry) => (
          <li
            key={entry.id}
            data-testid="vault-entry"
            data-root-cause={entry.root_cause}
            data-status={entry.status}
            className="bg-white rounded-2xl border border-ink-200 p-4 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="rounded-full bg-cream-100 border border-ink-200 px-3 py-1 text-xs font-medium text-ink-700">
                {t(`prep.vault.domain.${entry.domain}`, {
                  defaultValue: entry.domain,
                })}
              </span>
              <span
                className={`rounded-full px-3 py-1 text-xs font-medium border ${
                  entry.status === "mastered"
                    ? "bg-forest-50 border-forest-200 text-forest-700"
                    : "bg-honey-50 border-honey-200 text-honey-500"
                }`}
              >
                {t(`prep.vault.status.${entry.status}`, {
                  defaultValue: entry.status,
                })}
              </span>
            </div>

            <p className="text-sm text-ink-700">
              <span className="font-medium">{t("prep.vault.rootCauseLabel")}: </span>
              {t(`prep.vault.rootCause.${entry.root_cause}`, {
                defaultValue: entry.root_cause,
              })}
            </p>

            <p className="text-xs text-ink-400">
              {t("prep.vault.reviewAt", {
                date: new Date(entry.next_review_at).toLocaleDateString(),
              })}
            </p>

            {updateErrorId === entry.id && (
              <p role="alert" className="text-xs text-coral-700">
                {t("prep.vault.updateError")}
              </p>
            )}

            <button
              type="button"
              onClick={() =>
                void reclassify(entry.id, {
                  status: entry.status === "mastered" ? "active" : "mastered",
                })
              }
              data-testid={`vault-toggle-${entry.id}`}
              className="rounded-xl border border-forest-300 text-forest-700 min-h-[44px] px-4 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
            >
              {entry.status === "mastered"
                ? t("prep.vault.markActive")
                : t("prep.vault.markMastered")}
            </button>
          </li>
        ))}
      </ul>

      <div className="flex justify-center pb-4">
        <Link
          href="/prep"
          className="text-forest-600 text-sm min-h-[44px] flex items-center px-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600"
        >
          {t("prep.vault.backHome")}
        </Link>
      </div>
    </div>
  );
}
