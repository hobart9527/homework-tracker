import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { BRIDGE_TYPES, isSupportedBridgeType } from "@/lib/prep/scoring";

/**
 * Verbal drill items. Children (and their household parent) read only
 * published items: shared global items plus items imported by their own
 * household. Answer keys and explanations stay server-side; grading happens
 * in complete_prep_session from the stored keys.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const childId = searchParams.get("childId");
  const itemType = searchParams.get("itemType");
  if (!childId) {
    return NextResponse.json({ error: "Missing required parameter: childId" }, { status: 400 });
  }
  if (itemType && itemType !== "synonym" && itemType !== "analogy") {
    return NextResponse.json(
      { error: "itemType must be synonym or analogy" },
      { status: 400 }
    );
  }

  const { data: child } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled")
    .eq("id", childId)
    .single();

  if (!child) {
    return NextResponse.json({ error: "Child not found" }, { status: 404 });
  }
  if (session.user.id !== child.id && session.user.id !== child.parent_id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!child.prep_enabled) {
    return NextResponse.json({ error: "Prep not enabled" }, { status: 404 });
  }

  let query = supabase
    .from("prep_verbal_items")
    .select("id, source_type, item_type, difficulty_level, stem, bridge_type, bridge_sentence, options, vocab_tier, status, parent_id")
    .eq("status", "published")
    .or(`parent_id.is.null,parent_id.eq.${child.parent_id}`);
  if (itemType) {
    query = query.eq("item_type", itemType);
  }

  const { data: items, error } = await query;
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ items: items ?? [] });
}

/**
 * Records the relationship bridge for an analogy item. The bridge type must
 * be one of the supported types; the attempt itself is persisted and graded
 * by session completion, never by this route.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const childId = body?.childId;
  const itemRefId = body?.itemRefId;
  if (!childId || typeof childId !== "string" || !itemRefId || typeof itemRefId !== "string") {
    return NextResponse.json(
      { error: "Missing required fields: childId, itemRefId" },
      { status: 400 }
    );
  }
  if (session.user.id !== childId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  if (!isSupportedBridgeType(body?.bridgeType)) {
    return NextResponse.json(
      { error: `bridgeType must be one of: ${BRIDGE_TYPES.join(", ")}` },
      { status: 400 }
    );
  }

  return NextResponse.json({
    recorded: { itemRefId, bridgeType: body.bridgeType },
  });
}
