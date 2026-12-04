"use client";

import { useTranslation } from "@/hooks/useTranslation";

export type PrepCheckinStatus = "created" | "deduped" | "skipped" | "failed";

/**
 * Honest check-in matrix. The completion response is the only source of the
 * status: a missing/unknown status renders as unknown, never as success, and
 * `failed` is never shown as a positive result.
 */
const STATUS_TONES: Record<
  PrepCheckinStatus,
  { text: string; bg: string; border: string; icon: "✓" | "↻" | "–" | "!" }
> = {
  created: {
    text: "text-forest-700",
    bg: "bg-forest-50",
    border: "border-forest-200",
    icon: "✓",
  },
  deduped: {
    text: "text-ink-600",
    bg: "bg-cream-100",
    border: "border-ink-200",
    icon: "↻",
  },
  skipped: {
    text: "text-ink-600",
    bg: "bg-cream-100",
    border: "border-ink-200",
    icon: "–",
  },
  failed: {
    text: "text-coral-700",
    bg: "bg-coral-50",
    border: "border-coral-200",
    icon: "!",
  },
};

export default function PrepCheckinBanner({
  status,
}: {
  status: PrepCheckinStatus | "unknown";
}) {
  const { t } = useTranslation();

  // A missing/unknown status is not success: it renders in the neutral tone,
  // never in the created tone.
  const tone = status === "unknown" ? STATUS_TONES.skipped : STATUS_TONES[status];
  const messageKey =
    status === "unknown" ? "prep.checkin.unknown" : `prep.checkin.${status}`;

  return (
    <div
      role="status"
      data-checkin-status={status}
      className={`flex items-center gap-2 rounded-xl border px-4 py-3 min-h-[44px] ${tone.bg} ${tone.border} ${tone.text}`}
    >
      <span aria-hidden="true" className="font-bold">
        {tone.icon}
      </span>
      <span className="text-sm font-medium">{t(messageKey)}</span>
      <span className="sr-only">{t("prep.checkin.label")}</span>
    </div>
  );
}
