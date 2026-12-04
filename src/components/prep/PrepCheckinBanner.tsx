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

const KNOWN_STATUSES: readonly PrepCheckinStatus[] = [
  "created",
  "deduped",
  "skipped",
  "failed",
];

export default function PrepCheckinBanner({
  status,
}: {
  status: PrepCheckinStatus | "unknown";
}) {
  const { t } = useTranslation();

  // Runtime hardening (finding 6): any status outside the whitelist — a
  // missing status or an unexpected string — renders as `unknown` in the
  // neutral tone. Never success, never an undefined tone lookup.
  const effectiveStatus: PrepCheckinStatus | "unknown" =
    status === "unknown" || !KNOWN_STATUSES.includes(status)
      ? "unknown"
      : status;
  const tone =
    effectiveStatus === "unknown"
      ? STATUS_TONES.skipped
      : STATUS_TONES[effectiveStatus];
  const messageKey =
    effectiveStatus === "unknown"
      ? "prep.checkin.unknown"
      : `prep.checkin.${effectiveStatus}`;

  return (
    <div
      role="status"
      data-checkin-status={effectiveStatus}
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
