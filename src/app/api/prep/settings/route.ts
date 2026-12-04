import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  validatePrepActivation,
  type PrepActivationConfig,
} from "@/lib/prep/activation";

/**
 * Parent-only Prep activation settings. A child can never change these
 * values (the database trigger in 071 is the backstop), and a parent outside
 * the household gets the same rejection with no child data in the response.
 */
export async function PATCH(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const childId = body?.childId;
  if (!childId || typeof childId !== "string") {
    return NextResponse.json({ error: "Missing required field: childId" }, { status: 400 });
  }

  const { data: child } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes")
    .eq("id", childId)
    .single();

  if (!child) {
    return NextResponse.json({ error: "Child not found" }, { status: 404 });
  }

  // Parent-only: the caller must own the child. A child changing their own
  // settings and a parent from another household both stop here, and the
  // response carries none of the child's stored values.
  if (session.user.id !== child.parent_id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const current: PrepActivationConfig = {
    prepEnabled: child.prep_enabled,
    prepTracks: child.prep_tracks as PrepActivationConfig["prepTracks"],
    prepDailyMinutes: child.prep_daily_minutes,
    prepWeekendMinutes: child.prep_weekend_minutes,
  };

  const validation = validatePrepActivation(body, current);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const { data: updated, error } = await supabase
    .from("children")
    .update({
      prep_enabled: validation.value.prepEnabled,
      prep_tracks: validation.value.prepTracks,
      prep_daily_minutes: validation.value.prepDailyMinutes,
      prep_weekend_minutes: validation.value.prepWeekendMinutes,
    })
    .eq("id", childId)
    .select("id, prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes")
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!updated) {
    // Surface an RLS no-op explicitly instead of reporting success.
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  return NextResponse.json({
    settings: {
      childId: updated.id,
      prepEnabled: updated.prep_enabled,
      prepTracks: updated.prep_tracks,
      prepDailyMinutes: updated.prep_daily_minutes,
      prepWeekendMinutes: updated.prep_weekend_minutes,
    },
  });
}
