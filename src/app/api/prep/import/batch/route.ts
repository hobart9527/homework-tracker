import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  MAX_IMPORT_ITEMS,
  normalizeImportItem,
  parentOwnershipError,
  parseMistakeCsv,
  verifyOcrPreview,
} from "@/lib/prep/import";
import { mapPrepRpcError } from "@/lib/prep/mistakes";
import type { MistakeImportItem } from "@/lib/prep/contracts";

/**
 * POST /api/prep/import/batch
 *
 * Parent-only batch import into the Mistake Vault. Accepts either pasted
 * CSV/text (`text`) or structured items (`items`, e.g. a confirmed OCR
 * preview). Rows are validated one by one: valid rows go to
 * `prep_import_mistakes` and every rejected row is reported, never silently
 * dropped (SCEN-VAULT-10/11). The RPC enforces household privacy database-side
 * (SCEN-VAULT-12).
 */
export async function POST(request: Request) {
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
  const { childId, source, text, items, previewToken } = body as {
    childId?: string;
    source?: string;
    text?: string;
    items?: unknown;
    previewToken?: string;
  };

  if (!childId) {
    return NextResponse.json({ error: "childId is required" }, { status: 400 });
  }
  const importSource = source ?? "csv_import";
  if (importSource !== "csv_import" && importSource !== "photo_ocr") {
    return NextResponse.json(
      { error: "source must be csv_import or photo_ocr" },
      { status: 400 }
    );
  }

  const ownershipError = await parentOwnershipError(
    supabase,
    session.user.id,
    childId
  );
  if (ownershipError) {
    return NextResponse.json(
      { error: ownershipError.error },
      { status: ownershipError.status }
    );
  }

  // A confirmed OCR preview always carries its token, and the token must be
  // valid and bound to this child before photo_ocr items are persisted. A
  // missing or empty token is rejected, not silently skipped.
  if (importSource === "photo_ocr") {
    if (typeof previewToken !== "string" || previewToken.trim() === "") {
      return NextResponse.json(
        { error: "photo_ocr imports require a preview token" },
        { status: 400 }
      );
    }
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret) {
      return NextResponse.json(
        { error: "Preview tokens are not configured" },
        { status: 500 }
      );
    }
    const verified = verifyOcrPreview(previewToken, secret);
    if (!verified.ok || verified.childId !== childId) {
      return NextResponse.json(
        { error: verified.ok ? "Preview token belongs to a different child" : verified.error },
        { status: 401 }
      );
    }
  }

  let parsedItems: MistakeImportItem[] = [];
  const localErrors: Array<{ index?: number; line?: number; reason: string }> = [];

  if (typeof text === "string" && text.trim() !== "") {
    const parsed = parseMistakeCsv(text);
    parsedItems = parsed.items;
    for (const error of parsed.errors) {
      localErrors.push({ line: error.line, reason: error.reason });
    }
  } else if (Array.isArray(items)) {
    items.forEach((raw, index) => {
      const normalized = normalizeImportItem(raw);
      if (normalized.ok) {
        parsedItems.push(normalized.item);
      } else {
        localErrors.push({ index, reason: normalized.reason });
      }
    });
  } else {
    return NextResponse.json(
      { error: "text or items is required" },
      { status: 400 }
    );
  }

  if (parsedItems.length > MAX_IMPORT_ITEMS) {
    return NextResponse.json(
      { error: `at most ${MAX_IMPORT_ITEMS} items can be imported at once` },
      { status: 400 }
    );
  }

  let inserted = 0;
  const rpcErrors: Array<{ index: number; reason: string }> = [];
  if (parsedItems.length > 0) {
    const { data, error } = await supabase.rpc("prep_import_mistakes", {
      p_child_id: childId,
      p_items: parsedItems,
      p_source: importSource,
    });
    if (error) {
      const mapped = mapPrepRpcError(error.message);
      return NextResponse.json({ error: mapped.error }, { status: mapped.status });
    }
    // A missing or malformed result can never mean "zero inserted": that would
    // report failure as success, so it surfaces as an explicit 500. The result
    // must match the MistakeImportResult contract exactly.
    if (
      !data ||
      typeof data !== "object" ||
      typeof (data as { inserted?: unknown }).inserted !== "number" ||
      !Array.isArray((data as { errors?: unknown }).errors) ||
      !(data as { errors: unknown[] }).errors.every(
        (entry): entry is { index: number; reason: string } =>
          entry != null &&
          typeof entry === "object" &&
          typeof (entry as { index?: unknown }).index === "number" &&
          typeof (entry as { reason?: unknown }).reason === "string"
      )
    ) {
      return NextResponse.json(
        { error: "prep_import_mistakes returned no result" },
        { status: 500 }
      );
    }
    inserted = data.inserted;
    for (const entry of data.errors) {
      rpcErrors.push({ index: entry.index, reason: entry.reason });
    }
  }

  return NextResponse.json({
    inserted,
    errors: [...localErrors, ...rpcErrors],
  });
}
