import { createClient } from "@/lib/supabase/server";

/**
 * Shared identity/eligibility gate for the TOEFL speaking endpoints.
 *
 * The caller's identity must already come from `supabase.auth.getUser()`;
 * this helper only resolves the requested child row through the session
 * client, so RLS decides whether the row is visible at all. A missing row and
 * another household's row are the same 403 denial. Prep must be enabled and
 * the `toefl` track present.
 */

type ServerClient = Awaited<ReturnType<typeof createClient>>;

type ToeflSpeakingChild = {
  id: string;
  parent_id: string;
  prep_enabled: boolean;
  prep_tracks: string[] | null;
};

export type ToeflSpeakingAccess =
  | { ok: true; role: "child" | "parent"; child: ToeflSpeakingChild }
  | { ok: false; status: 403 | 500; error: string };

export async function resolveToeflSpeakingAccess(
  supabase: ServerClient,
  userId: string,
  childId: string
): Promise<ToeflSpeakingAccess> {
  const { data: child, error } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled, prep_tracks")
    .eq("id", childId)
    .maybeSingle();

  if (error) return { ok: false, status: 500, error: error.message };
  if (!child) return { ok: false, status: 403, error: "Forbidden" };

  if (userId !== child.id && userId !== child.parent_id) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  const tracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
  if (!child.prep_enabled || !tracks.includes("toefl")) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  return {
    ok: true,
    role: userId === child.id ? "child" : "parent",
    child: child as ToeflSpeakingChild,
  };
}
