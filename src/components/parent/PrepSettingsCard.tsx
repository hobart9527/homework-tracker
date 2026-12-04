"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import {
  PREP_WEEKDAY_MAX_MINUTES,
  PREP_WEEKDAY_MIN_MINUTES,
  PREP_WEEKEND_MAX_MINUTES,
  PREP_WEEKEND_MIN_MINUTES,
  validatePrepActivation,
  type PrepTrack,
} from "@/lib/prep/activation";
import {
  describeSettingsSaveFailure,
  mapValidationMessage,
  patchPrepSettings,
  type PrepSettingsValues,
} from "./prepParentClient";

/**
 * One child's Prep settings card: activation toggle, Prep tracks, weekday
 * Adaptive Daily Mix minutes, optional weekend Section Block minutes. Saves
 * through PATCH /api/prep/settings (PREP-2's route, unchanged). The card
 * applies only the server's returned settings — a failed PATCH leaves the
 * stored-state badge untouched and shows an explicit error, never a success
 * (SCEN-SESS-11 honesty).
 *
 * The validation owner is src/lib/prep/activation.ts: the ranges, the track
 * whitelist, and the merge semantics are reused here, not duplicated.
 */

type PrepSettingsCardProps = {
  childId: string;
  childName: string;
  childAvatar?: string | null;
  initial: PrepSettingsValues;
};

type SavePhase = "idle" | "saving" | "saved" | "failed";

const TRACK_LABELS: Record<PrepTrack, string> = {
  ssat: "SSAT",
  toefl: "TOEFL",
};

const FOCUS_CLASSES =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600";

function sameTracks(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((track) => b.includes(track));
}

/** An input that is not a valid integer yields NaN, which the shared
 *  validator rejects as "not an integer in range". */
function parseMinutes(input: string): number {
  const trimmed = input.trim();
  if (trimmed === "") return Number.NaN;
  return Number(trimmed);
}

export function describeSettings(values: PrepSettingsValues): string {
  const tracks =
    values.prepTracks.length === 0
      ? "未选择方向"
      : values.prepTracks.map((track) => TRACK_LABELS[track]).join("、");
  const weekend =
    values.prepWeekendMinutes == null
      ? "周末不安排专项"
      : `周末 ${values.prepWeekendMinutes} 分钟专项`;
  return `${values.prepEnabled ? "已开启" : "未开启"} · ${tracks} · 平日 ${values.prepDailyMinutes} 分钟 · ${weekend}`;
}

export function PrepSettingsCard({
  childId,
  childName,
  childAvatar,
  initial,
}: PrepSettingsCardProps) {
  const [stored, setStored] = useState<PrepSettingsValues>(initial);
  const [enabled, setEnabled] = useState<boolean>(initial.prepEnabled);
  const [tracks, setTracks] = useState<PrepTrack[]>([...initial.prepTracks]);
  const [dailyInput, setDailyInput] = useState<string>(String(initial.prepDailyMinutes));
  const [weekendInput, setWeekendInput] = useState<string>(
    initial.prepWeekendMinutes == null ? "" : String(initial.prepWeekendMinutes)
  );
  const [phase, setPhase] = useState<SavePhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [savedSummary, setSavedSummary] = useState<string | null>(null);

  const dirty =
    enabled !== stored.prepEnabled ||
    !sameTracks(tracks, stored.prepTracks) ||
    dailyInput !== String(stored.prepDailyMinutes) ||
    weekendInput !==
      (stored.prepWeekendMinutes == null ? "" : String(stored.prepWeekendMinutes));

  const resetStatus = () => {
    setPhase("idle");
    setError(null);
    setSavedSummary(null);
  };

  const toggleTrack = (track: PrepTrack) => {
    resetStatus();
    setTracks((current) =>
      current.includes(track)
        ? current.filter((entry) => entry !== track)
        : [...current, track]
    );
  };

  const handleSave = async () => {
    setPhase("saving");
    setError(null);
    setSavedSummary(null);

    const draft: PrepSettingsValues = {
      prepEnabled: enabled,
      prepTracks: tracks,
      prepDailyMinutes: parseMinutes(dailyInput),
      prepWeekendMinutes:
        weekendInput.trim() === "" ? null : parseMinutes(weekendInput),
    };

    // Only changed fields go into the patch; absent fields keep the stored
    // value (the route's merge semantics).
    const patch: Record<string, unknown> = { childId };
    if (draft.prepEnabled !== stored.prepEnabled) {
      patch.prepEnabled = draft.prepEnabled;
    }
    if (!sameTracks(draft.prepTracks, stored.prepTracks)) {
      patch.prepTracks = draft.prepTracks;
    }
    if (draft.prepDailyMinutes !== stored.prepDailyMinutes) {
      patch.prepDailyMinutes = draft.prepDailyMinutes;
    }
    if (draft.prepWeekendMinutes !== stored.prepWeekendMinutes) {
      patch.prepWeekendMinutes = draft.prepWeekendMinutes;
    }

    // Same validation owner as the server: an invalid value is rejected
    // before the PATCH goes out, with the same message the server would give.
    const validation = validatePrepActivation(patch, stored);
    if (!validation.ok) {
      setPhase("failed");
      setError(mapValidationMessage(validation.error));
      return;
    }

    const result = await patchPrepSettings(patch);
    if (!result.ok) {
      setPhase("failed");
      setError(
        result.status === 400 && result.serverMessage
          ? `保存被拒绝：${mapValidationMessage(result.serverMessage)}`
          : describeSettingsSaveFailure(result.status)
      );
      return;
    }

    // Apply exactly what the server persisted, not the local draft.
    setStored(result.settings);
    setEnabled(result.settings.prepEnabled);
    setTracks([...result.settings.prepTracks]);
    setDailyInput(String(result.settings.prepDailyMinutes));
    setWeekendInput(
      result.settings.prepWeekendMinutes == null
        ? ""
        : String(result.settings.prepWeekendMinutes)
    );
    setSavedSummary(describeSettings(result.settings));
    setPhase("saved");
  };

  return (
    <Card data-testid={`prep-settings-card-${childId}`}>
      <div className="space-y-space-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-bold text-forest-700">
              {childAvatar ? `${childAvatar} ` : ""}
              {childName}
            </h2>
            <p className="mt-1 text-ui-sm text-ink-500" data-testid={`prep-stored-${childId}`}>
              已保存：{stored.prepEnabled ? "已开启" : "未开启"}
            </p>
          </div>
          <Link
            href={`/settings/prep/insights?childId=${childId}`}
            data-testid={`prep-insights-link-${childId}`}
            className={`rounded-radius-md px-space-3 py-space-2 text-ui-sm font-medium text-forest-600 hover:bg-forest-50 min-h-[44px] inline-flex items-center ${FOCUS_CLASSES}`}
          >
            查看学习洞察 →
          </Link>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-medium text-forest-700">开启 Prep Studio</p>
            <p className="mt-0.5 text-ui-xs text-ink-500">
              开启后孩子的首页会出现「备考」入口；关闭时孩子端不显示任何 Prep 内容。
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={`${childName} 的 Prep Studio 开关`}
            data-testid={`prep-toggle-${childId}`}
            onClick={() => {
              resetStatus();
              setEnabled((current) => !current);
            }}
            className={`relative inline-flex h-11 w-20 shrink-0 items-center rounded-full border-2 min-h-[44px] ${FOCUS_CLASSES} ${
              enabled ? "border-forest-500 bg-forest-500" : "border-ink-300 bg-ink-100"
            }`}
          >
            <span
              aria-hidden="true"
              className={`inline-block h-8 w-8 rounded-full bg-white shadow-elevation-raised motion-safe:transition-transform ${
                enabled ? "translate-x-9" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        <fieldset className="space-y-2">
          <legend className="font-medium text-forest-700">备考方向</legend>
          <div className="flex flex-wrap gap-3">
            {(["ssat", "toefl"] as const).map((track) => (
              <label
                key={track}
                className={`inline-flex cursor-pointer items-center gap-2 rounded-radius-md border-2 px-space-3 py-space-2 min-h-[44px] ${
                  tracks.includes(track)
                    ? "border-forest-500 bg-forest-50 text-forest-700"
                    : "border-ink-300 text-ink-600"
                } ${FOCUS_CLASSES}`}
              >
                <input
                  type="checkbox"
                  checked={tracks.includes(track)}
                  onChange={() => toggleTrack(track)}
                  data-testid={`prep-track-${track}-${childId}`}
                  className="h-5 w-5 accent-forest-600"
                />
                {TRACK_LABELS[track]}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor={`prep-daily-${childId}`}
              className="mb-1 block text-ui-sm font-medium text-forest-700"
            >
              平日每日混练（分钟）
            </label>
            <input
              id={`prep-daily-${childId}`}
              type="number"
              inputMode="numeric"
              min={PREP_WEEKDAY_MIN_MINUTES}
              max={PREP_WEEKDAY_MAX_MINUTES}
              step={1}
              value={dailyInput}
              onChange={(event) => {
                resetStatus();
                setDailyInput(event.target.value);
              }}
              data-testid={`prep-daily-minutes-${childId}`}
              className={`w-full rounded-radius-md border-2 border-ink-300 px-space-4 py-space-2 focus:border-forest-500 focus:outline-none ${FOCUS_CLASSES}`}
            />
            <p className="mt-1 text-ui-xs text-ink-500">
              {PREP_WEEKDAY_MIN_MINUTES}–{PREP_WEEKDAY_MAX_MINUTES} 之间的整数。
            </p>
          </div>
          <div>
            <label
              htmlFor={`prep-weekend-${childId}`}
              className="mb-1 block text-ui-sm font-medium text-forest-700"
            >
              周末专项（分钟，可选）
            </label>
            <input
              id={`prep-weekend-${childId}`}
              type="number"
              inputMode="numeric"
              min={PREP_WEEKEND_MIN_MINUTES}
              max={PREP_WEEKEND_MAX_MINUTES}
              step={1}
              value={weekendInput}
              onChange={(event) => {
                resetStatus();
                setWeekendInput(event.target.value);
              }}
              data-testid={`prep-weekend-minutes-${childId}`}
              placeholder="留空不安排"
              className={`w-full rounded-radius-md border-2 border-ink-300 px-space-4 py-space-2 focus:border-forest-500 focus:outline-none ${FOCUS_CLASSES}`}
            />
            <p className="mt-1 text-ui-xs text-ink-500">
              留空表示不安排周末专项；填写需为 {PREP_WEEKEND_MIN_MINUTES}–
              {PREP_WEEKEND_MAX_MINUTES} 之间的整数。
            </p>
          </div>
        </div>

        {dirty && phase !== "saving" ? (
          <p className="text-ui-sm text-honey-700" data-testid={`prep-dirty-${childId}`}>
            有未保存的修改。
          </p>
        ) : null}
        {phase === "failed" && error ? (
          <p className="text-ui-sm text-coral-600" role="alert" data-testid={`prep-settings-error-${childId}`}>
            {error}
          </p>
        ) : null}
        {phase === "saved" && savedSummary ? (
          <p className="text-ui-sm text-forest-600" role="status" data-testid={`prep-settings-success-${childId}`}>
            已保存：{savedSummary}
          </p>
        ) : null}

        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleSave}
            disabled={phase === "saving" || !dirty}
            data-testid={`prep-settings-save-${childId}`}
            className={`rounded-radius-md bg-forest-500 px-space-5 py-space-2 font-medium text-white min-h-[44px] transition-colors duration-fast hover:bg-forest-600 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_CLASSES}`}
          >
            {phase === "saving" ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </Card>
  );
}
