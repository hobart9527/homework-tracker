import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  extractQuestionFromImage,
  parentOwnershipError,
  photoUploadProblem,
  signOcrPreview,
} from "@/lib/prep/import";

/**
 * POST /api/prep/import/photo-ocr
 *
 * Parent-only photo/screenshot import, preview stage. Extracts the question
 * from one image and returns the extracted text and structured fields plus a
 * preview token for the confirmation call. Nothing is persisted here: only a
 * confirmed batch import (source photo_ocr) creates Mistake Vault entries
 * (SCEN-VAULT-13/14). PDFs are rejected explicitly (SCEN-VAULT-15).
 *
 * Accepts multipart/form-data (`childId`, `file`) or JSON
 * (`{ childId, fileName, mimeType, imageBase64 }`).
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let childId: string | null = null;
  let fileName: string | null = null;
  let mimeType = "";
  let sizeBytes = 0;
  let imageBase64: string | null = null;

  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    if (!form) {
      return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
    }
    const file = form.get("file");
    childId = typeof form.get("childId") === "string" ? (form.get("childId") as string) : null;
    if (!file || typeof file === "string") {
      return NextResponse.json({ error: "file is required" }, { status: 400 });
    }
    fileName = file.name ?? null;
    mimeType = file.type ?? "";
    sizeBytes = file.size ?? 0;
    const buffer = Buffer.from(await file.arrayBuffer());
    imageBase64 = buffer.toString("base64");
  } else {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = body as {
      childId?: string;
      fileName?: string;
      mimeType?: string;
      imageBase64?: string;
    };
    childId = parsed.childId ?? null;
    fileName = parsed.fileName ?? null;
    mimeType = parsed.mimeType ?? "";
    imageBase64 = parsed.imageBase64 ?? null;
    sizeBytes = imageBase64 ? Math.floor((imageBase64.length * 3) / 4) : 0;
  }

  if (!childId) {
    return NextResponse.json({ error: "childId is required" }, { status: 400 });
  }
  if (!imageBase64) {
    return NextResponse.json({ error: "image is required" }, { status: 400 });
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

  const uploadProblem = photoUploadProblem({ mimeType, fileName, sizeBytes });
  if (uploadProblem) {
    const status = uploadProblem.startsWith("file too large") ? 413 : 415;
    return NextResponse.json({ error: uploadProblem }, { status });
  }

  const extraction = await extractQuestionFromImage({
    imageBase64,
    mimeType,
    signal: request.signal,
  });
  if (!extraction.ok) {
    return NextResponse.json({ error: extraction.error }, { status: 502 });
  }

  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) {
    return NextResponse.json(
      { error: "Preview tokens are not configured" },
      { status: 500 }
    );
  }

  return NextResponse.json({
    preview: {
      extractedText: extraction.extraction.extractedText,
      fields: {
        domain: extraction.extraction.fields.domain,
        customSnapshot: {
          kind: "question",
          prompt: extraction.extraction.fields.prompt,
          choices: extraction.extraction.fields.choices,
          answer: extraction.extraction.fields.answer,
        },
      },
      previewToken: signOcrPreview({ childId }, secret),
    },
  });
}
