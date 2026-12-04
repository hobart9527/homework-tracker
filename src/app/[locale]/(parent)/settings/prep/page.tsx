import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import PrepSettingsClient from "./PrepSettingsClient";

interface ParentPrepSettingsPageProps {
  params: { locale: string };
}

/**
 * Parent Prep settings: one card per child, with the child's current values
 * read server-side (design.md, "Parent settings extend the existing /settings
 * area"). A child account has no parents row and is redirected to login, like
 * the parent dashboard.
 */
export default async function ParentPrepSettingsPage({
  params,
}: ParentPrepSettingsPageProps) {
  const { locale } = params;
  const supabase = await createClient();

  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session) {
    redirect(`/${locale}/login`);
  }

  const { data: parentRow } = await supabase
    .from("parents")
    .select("id")
    .eq("id", session.user.id)
    .maybeSingle();

  if (!parentRow) {
    redirect(`/${locale}/login`);
  }

  const { data: children, error } = await supabase
    .from("children")
    .select("id, name, avatar, prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes")
    .eq("parent_id", session.user.id)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Failed to load children: ${error.message}`);
  }

  return <PrepSettingsClient children={children ?? []} />;
}
