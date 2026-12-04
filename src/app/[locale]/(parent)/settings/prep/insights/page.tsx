import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { MAX_IMPORT_ITEMS } from "@/lib/prep/import";
import PrepInsightsClient from "./PrepInsightsClient";

interface ParentPrepInsightsPageProps {
  params: { locale: string };
  searchParams: { childId?: string };
}

/**
 * Parent Prep insights page (design.md, "Parent settings extend the existing
 * /settings area"). Auth and the child list are read server-side; the metrics
 * themselves are loaded by the panel through GET /api/prep/parent-insights,
 * whose authorization is exercised at the route boundary (SCEN-SESS-13/14).
 * The import drawer opens from here; the import row cap comes from the owning
 * module (src/lib/prep/import.ts) on the server, so the drawer never
 * duplicates it.
 */
export default async function ParentPrepInsightsPage({
  params,
  searchParams,
}: ParentPrepInsightsPageProps) {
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
    .select("id, name, avatar, prep_enabled")
    .eq("parent_id", session.user.id)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Failed to load children: ${error.message}`);
  }

  return (
    <PrepInsightsClient
      children={children ?? []}
      initialChildId={
        typeof searchParams.childId === "string" ? searchParams.childId : null
      }
      maxImportItems={MAX_IMPORT_ITEMS}
    />
  );
}
