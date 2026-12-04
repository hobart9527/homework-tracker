import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

/**
 * Saves one vocabulary card for the signed-in child through the checked RPC.
 * `prep_save_vocab_card` upserts on (child_id, word), preserves SRS state on
 * re-save, and is itself child-only; the route mirrors that ownership check
 * so a forged childId is rejected before the RPC runs.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const childId = body?.childId;
  const word = body?.word;
  if (!childId || typeof childId !== "string" || !word || typeof word !== "string") {
    return NextResponse.json(
      { error: "Missing required fields: childId, word" },
      { status: 400 }
    );
  }

  if (session.user.id !== childId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const payload = body?.payload && typeof body.payload === "object" ? body.payload : {};

  const { data: card, error } = await supabase.rpc("prep_save_vocab_card", {
    p_child_id: childId,
    p_word: word,
    p_payload: payload,
  });

  if (error) {
    const message: string = error.message ?? "";
    if (message.startsWith("PREP_INPUT_INVALID")) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    if (message.startsWith("PREP_FORBIDDEN")) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: message || "Failed to save vocabulary card" }, { status: 500 });
  }

  return NextResponse.json({ card });
}
