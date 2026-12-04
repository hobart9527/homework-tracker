/**
 * Prep activation configuration: per-child enablement, Prep tracks, and the
 * weekday/weekend pacing quotas. The storage-level constraints live in
 * supabase/migrations/071_prep_studio_core_tables.sql; this module mirrors
 * them so the settings route can reject invalid input before touching the
 * database and leave the stored value unchanged.
 */

export const PREP_TRACKS = ["ssat", "toefl"] as const;
export type PrepTrack = (typeof PREP_TRACKS)[number];

export const PREP_WEEKDAY_MIN_MINUTES = 30;
export const PREP_WEEKDAY_MAX_MINUTES = 35;
export const PREP_WEEKEND_MIN_MINUTES = 40;
export const PREP_WEEKEND_MAX_MINUTES = 60;

export type PrepActivationConfig = {
  prepEnabled: boolean;
  prepTracks: PrepTrack[];
  prepDailyMinutes: number;
  prepWeekendMinutes: number | null;
};

/** Fields a parent may change. Absent fields keep their stored value. */
export type PrepActivationPatch = {
  prepEnabled?: boolean;
  prepTracks?: unknown;
  prepDailyMinutes?: unknown;
  prepWeekendMinutes?: unknown;
};

export type ActivationValidation =
  | { ok: true; value: PrepActivationConfig }
  | { ok: false; error: string };

function isPrepTrack(value: unknown): value is PrepTrack {
  return typeof value === "string" && (PREP_TRACKS as readonly string[]).includes(value);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Merges a parent patch over the stored config. Any invalid field rejects the
 * whole update, so a bad value can never partially overwrite stored settings.
 */
export function validatePrepActivation(
  patch: PrepActivationPatch,
  current: PrepActivationConfig
): ActivationValidation {
  let prepEnabled = current.prepEnabled;
  if (patch.prepEnabled !== undefined) {
    if (typeof patch.prepEnabled !== "boolean") {
      return { ok: false, error: "prepEnabled must be a boolean" };
    }
    prepEnabled = patch.prepEnabled;
  }

  let prepTracks = current.prepTracks;
  if (patch.prepTracks !== undefined) {
    if (!Array.isArray(patch.prepTracks)) {
      return { ok: false, error: "prepTracks must be an array" };
    }
    const invalid = patch.prepTracks.find((track) => !isPrepTrack(track));
    if (invalid !== undefined) {
      return {
        ok: false,
        error: `prepTracks only accepts ${PREP_TRACKS.join(" and ")}`,
      };
    }
    prepTracks = [...new Set(patch.prepTracks as PrepTrack[])];
  }

  let prepDailyMinutes = current.prepDailyMinutes;
  if (patch.prepDailyMinutes !== undefined) {
    if (
      !isIntegerInRange(
        patch.prepDailyMinutes,
        PREP_WEEKDAY_MIN_MINUTES,
        PREP_WEEKDAY_MAX_MINUTES
      )
    ) {
      return {
        ok: false,
        error: `prepDailyMinutes must be an integer between ${PREP_WEEKDAY_MIN_MINUTES} and ${PREP_WEEKDAY_MAX_MINUTES}`,
      };
    }
    prepDailyMinutes = patch.prepDailyMinutes;
  }

  let prepWeekendMinutes = current.prepWeekendMinutes;
  if (patch.prepWeekendMinutes !== undefined) {
    if (patch.prepWeekendMinutes === null) {
      prepWeekendMinutes = null;
    } else if (
      !isIntegerInRange(
        patch.prepWeekendMinutes,
        PREP_WEEKEND_MIN_MINUTES,
        PREP_WEEKEND_MAX_MINUTES
      )
    ) {
      return {
        ok: false,
        error: `prepWeekendMinutes must be empty or an integer between ${PREP_WEEKEND_MIN_MINUTES} and ${PREP_WEEKEND_MAX_MINUTES}`,
      };
    } else {
      prepWeekendMinutes = patch.prepWeekendMinutes;
    }
  }

  return { ok: true, value: { prepEnabled, prepTracks, prepDailyMinutes, prepWeekendMinutes } };
}

/**
 * The weekday Adaptive Daily Mix budget. There is always a weekday budget
 * once Prep is enabled; the weekend Section Block is optional.
 */
export function resolveDailyMixBudget(config: PrepActivationConfig): number {
  return config.prepDailyMinutes;
}

/**
 * The weekend Section Block budget, or null when the parent left the weekend
 * target empty. An empty weekend target means the child receives the weekday
 * Adaptive Daily Mix only and no automatic weekend Section Block.
 */
export function resolveWeekendSectionBlockBudget(
  config: PrepActivationConfig
): number | null {
  return config.prepWeekendMinutes;
}
