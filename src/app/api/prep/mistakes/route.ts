import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  isMistakeRootCause,
  listDueMistakes,
  reclassifyMistake,
  MISTAKE_STATUSES,
} from "@/lib/prep/mistakes";

/**
 * /api/prep/mistakes
 *
 * GET: lists a child's Mistake Vault entries (`?childId=…&dueOnly=true` for
 * the review queue that feeds the Adaptive Daily Mix). The caller must be the
 * child or a household parent; anything else is an explicit 403.
 *
 * PATCH: reclassifies one entry through `prep_reclassify_mistake`. A child
 * may set root cause and status; a household parent may set the root cause
 * only — mastery status and queue eligibility are review state.
 */

type CallerRole = "child" | "parent";

async function resolveCaller(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  childId: string
): Promise<
  | { ok: true; role: CallerRole }
  | { ok: false; response: NextResponse }
> {
  if (userId === childId) {
    return { ok: true, role: "child" };
  }
  const { data: parentRow, error: parentError } = await supabase
    .from("parents")
    .select("id")
    .eq("id", userId)
    .maybeSingle();
  if (parentError) {
    return {
      ok: false,
      response: NextResponse.json({ error: parentError.message }, { status: 500 }),
    };
  }
  if (!parentRow) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }
  const { data: childRow, error: childError } = await supabase
    .from("children")
    .select("id, parent_id")
    .eq("id", childId)
    .maybeSingle();
  if (childError) {
    return {
      ok: false,
      response: NextResponse.json({ error: childError.message }, { status: 500 }),
    };
  }
  if (!childRow || childRow.parent_id !== userId) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Not your child" }, { status: 403 }),
    };
  }
  return { ok: true, role: "parent" };
}

export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const childId = url.searchParams.get("childId");
  const dueOnly = url.searchParams.get("dueOnly") === "true";
  if (!childId) {
    return NextResponse.json({ error: "childId is required" }, { status: 400 });
  }

  const caller = await resolveCaller(supabase, session.user.id, childId);
  if (!caller.ok) return caller.response;

  if (dueOnly) {
    const result = await listDueMistakes(supabase, childId);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ entries: result.entries });
  }

  const { data, error } = await supabase
    .from("prep_mistakes")
    .select("*")
    .eq("child_id", childId)
    .order("created_at", { ascending: false });
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ entries: data ?? [] });
}

export async function PATCH(request: Request) {
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { mistakeId, rootCause, status } = body as {
    mistakeId?: string;
    rootCause?: string | null;
    status?: string | null;
  };

  if (!mistakeId) {
    return NextResponse.json({ error: "mistakeId is required" }, { status: 400 });
  }
  // Validate before the RPC so an invalid root cause is rejected without
  // touching the stored row (SCEN-VAULT-06).
  if (rootCause != null && !isMistakeRootCause(rootCause)) {
    return NextResponse.json(
      { error: `rootCause is not a supported root cause: ${rootCause}` },
      { status: 400 }
    );
  }
  if (status != null && !(MISTAKE_STATUSES as readonly string[]).includes(status)) {
    return NextResponse.json(
      { error: `status must be active or mastered: ${status}` },
      { status: 400 }
    );
  }
  if (rootCause == null && status == null) {
    return NextResponse.json(
      { error: "rootCause or status is required" },
      { status: 400 }
    );
  }

  // A household parent may reclassify the root cause only; review state
  // (status) belongs to the child (SCEN-VAULT-19, app layer; the RPC is the
  // database backstop).
  if (status != null && session.user.id !== undefined) {
    const { data: parentRow } = await supabase
      .from("parents")
      .select("id")
      .eq("id", session.user.id)
      .maybeSingle();
    if (parentRow) {
      return NextResponse.json(
        { error: "Only the owning child can change review status" },
        { status: 403 }
      );
    }
  }

  const result = await reclassifyMistake(supabase, { mistakeId, rootCause, status });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ mistake: result.mistake });
}
