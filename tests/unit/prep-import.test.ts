/**
 * Mistake Vault imports: CSV/text parsing, structured-item validation, the
 * photo-OCR preview seam, and the two import routes.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_IMPORT_ITEMS,
  extractQuestionFromImage,
  normalizeImportItem,
  parseMistakeCsv,
  photoUploadProblem,
  signOcrPreview,
  splitCsvLine,
  verifyOcrPreview,
  UNSUPPORTED_PDF_MESSAGE,
} from "@/lib/prep/import";

// ---------------------------------------------------------------------------
// CSV parsing
// ---------------------------------------------------------------------------

describe("parseMistakeCsv", () => {
  it("parses word and question rows into import items", () => {
    const text = [
      "# SSAT week 3",
      "word,abate,to become less intense",
      "question,verbal_analogy,Book is to Chapter as Album is to,Song|Photo|Cover|Band,Song",
      "",
    ].join("\n");

    const { items, errors } = parseMistakeCsv(text);

    expect(errors).toEqual([]);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      domain: "verbal_synonym",
      customSnapshot: { kind: "word", word: "abate", definition: "to become less intense" },
    });
    expect(items[1]).toEqual({
      domain: "verbal_analogy",
      customSnapshot: {
        kind: "question",
        prompt: "Book is to Chapter as Album is to",
        choices: ["Song", "Photo", "Cover", "Band"],
        answer: "Song",
      },
    });
  });

  it("handles CRLF, quoted fields with commas, and an optional root cause", () => {
    const text =
      'question,reading,"She paused, then answered. Why did she pause?",She hesitated|She left,She hesitated,inference_gap\r\nword,"tenacious","holding fast, stubborn"\r\n';

    const { items, errors } = parseMistakeCsv(text);

    expect(errors).toEqual([]);
    expect(items[0].customSnapshot).toMatchObject({
      prompt: "She paused, then answered. Why did she pause?",
      choices: ["She hesitated", "She left"],
      answer: "She hesitated",
    });
    expect(items[0].rootCause).toBe("inference_gap");
    expect(items[1].customSnapshot).toMatchObject({ word: "tenacious", definition: "holding fast, stubborn" });
  });

  it("reports each invalid row by line and keeps the valid rows", () => {
    const text = [
      "word,abate,to lessen",
      "word,,missing word",
      "question,not_a_domain,prompt,A|B,A",
      "question,verbal_synonym,prompt with one choice,Only,Only",
      "question,reading,prompt,A|B,C",
      "question,reading,good prompt,A|B,A",
      "mystery,row",
    ].join("\n");

    const { items, errors } = parseMistakeCsv(text);

    expect(items).toHaveLength(2);
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 7]);
    expect(errors[4].reason).toContain("unknown row kind");
    expect(errors[3].reason).toContain("answer must be one of the choices");
  });

  it("rejects an unsupported root cause on a question row", () => {
    const { items, errors } = parseMistakeCsv("question,reading,prompt,A|B,A,laziness");
    expect(items).toEqual([]);
    expect(errors[0].reason).toContain("rootCause");
  });

  it("splitCsvLine escapes doubled quotes inside quoted fields", () => {
    expect(splitCsvLine('word,"say ""hi""",greeting')).toEqual({
      ok: true,
      fields: ["word", 'say "hi"', "greeting"],
    });
  });

  it("an unmatched quote is a line-numbered error and produces no item", () => {
    const { items, errors } = parseMistakeCsv(
      'word,abate,"to lessen\nword,tenacious,holding fast'
    );

    expect(items).toHaveLength(1);
    expect(items[0].customSnapshot).toMatchObject({ word: "tenacious" });
    expect(errors).toEqual([{ line: 1, reason: "unterminated quote" }]);
  });

  it("a quote after a closing quote is a line-numbered error and produces no item", () => {
    const { items, errors } = parseMistakeCsv(
      'word,abate,"to lessen"x\nword,tenacious,holding fast'
    );

    expect(items).toHaveLength(1);
    expect(items[0].customSnapshot).toMatchObject({ word: "tenacious" });
    expect(errors).toEqual([
      { line: 1, reason: "misplaced quote: characters after a closing quote" },
    ]);
  });

  it("trailing whitespace after a closing quote is still valid", () => {
    const { items, errors } = parseMistakeCsv('word,"abate" ,"to lessen"');
    expect(errors).toEqual([]);
    expect(items).toHaveLength(1);
    expect(items[0].customSnapshot).toMatchObject({ word: "abate" });
  });

  it("a quote opened inside an unquoted field is a line-numbered error and produces no item", () => {
    const { items, errors } = parseMistakeCsv(
      'word,abate,to "lessen"\nword,tenacious,holding fast'
    );

    expect(items).toHaveLength(1);
    expect(items[0].customSnapshot).toMatchObject({ word: "tenacious" });
    expect(errors).toEqual([
      { line: 1, reason: "misplaced quote: quote opened inside an unquoted field" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Structured item validation
// ---------------------------------------------------------------------------

describe("normalizeImportItem", () => {
  it("accepts a confirmed OCR-shaped question item and defaults the root cause", () => {
    const result = normalizeImportItem({
      domain: "verbal_synonym",
      customSnapshot: { kind: "question", prompt: "CANDID most nearly means", choices: ["Frank", "Shy"], answer: "Frank" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.item.rootCause).toBe("unclassified");
  });

  it.each([
    ["nope", "object"],
    [{ domain: "math", customSnapshot: { kind: "word", word: "a", definition: "b" } }, "domain"],
    [{ domain: "reading", customSnapshot: { kind: "question", prompt: "", choices: ["A", "B"], answer: "A" } }, "prompt"],
    [{ domain: "reading", customSnapshot: { kind: "question", prompt: "p", choices: ["A"], answer: "A" } }, "choices"],
    [{ domain: "reading", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "C" } }, "answer"],
    [{ domain: "reading", customSnapshot: { kind: "word", word: "  ", definition: "d" } }, "word"],
    [{ domain: "reading", customSnapshot: { kind: "other" } }, "kind"],
    [{ domain: "reading", customSnapshot: { kind: "word", word: "w", definition: "d" }, rootCause: "bogus" }, "rootCause"],
  ])("rejects %o mentioning %s", (raw, marker) => {
    const result = normalizeImportItem(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason.toLowerCase()).toContain(marker.toLowerCase());
  });
});

// ---------------------------------------------------------------------------
// Photo upload policy (SCEN-VAULT-15)
// ---------------------------------------------------------------------------

describe("photoUploadProblem", () => {
  it("rejects a PDF with an explicit unsupported-format message", () => {
    expect(photoUploadProblem({ mimeType: "application/pdf", sizeBytes: 1000 })).toBe(UNSUPPORTED_PDF_MESSAGE);
    expect(photoUploadProblem({ mimeType: "application/octet-stream", fileName: "BOOK.PDF", sizeBytes: 1000 })).toBe(UNSUPPORTED_PDF_MESSAGE);
  });

  it("rejects non-image uploads and oversized images", () => {
    expect(photoUploadProblem({ mimeType: "text/plain", sizeBytes: 10 })).toContain("unsupported-format");
    expect(photoUploadProblem({ mimeType: "image/png", sizeBytes: 11 * 1024 * 1024 })).toContain("too large");
    expect(photoUploadProblem({ mimeType: "image/jpeg", sizeBytes: 500_000 })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// OCR extraction and preview tokens
// ---------------------------------------------------------------------------

describe("extractQuestionFromImage", () => {
  const goodPayload = {
    extractedText: "CANDID most nearly means...",
    domain: "verbal_synonym",
    prompt: "CANDID most nearly means",
    choices: ["Frank", "Shy", "Loud"],
    answer: "Frank",
  };

  function fakeFetchWith(payload: unknown) {
    return vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
    }));
  }

  it("returns extracted text and structured fields without persisting anything", async () => {
    const fetchImpl = fakeFetchWith(goodPayload);
    const result = await extractQuestionFromImage({
      imageBase64: "aGVsbG8=",
      mimeType: "image/png",
      fetchImpl,
      apiKey: "test-key",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.extraction.extractedText).toContain("CANDID");
      expect(result.extraction.fields).toEqual({
        domain: "verbal_synonym",
        prompt: "CANDID most nearly means",
        choices: ["Frank", "Shy", "Loud"],
        answer: "Frank",
      });
    }
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("fails explicitly when the provider errors or returns malformed JSON", async () => {
    const httpError = await extractQuestionFromImage({
      imageBase64: "aA==",
      mimeType: "image/png",
      fetchImpl: vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
      apiKey: "test-key",
    });
    expect(httpError).toEqual({ ok: false, error: "OCR provider returned 503" });

    const badJson = await extractQuestionFromImage({
      imageBase64: "aA==",
      mimeType: "image/png",
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "not json" } }] }),
      })),
      apiKey: "test-key",
    });
    expect(badJson.ok).toBe(false);

    const missingKey = await extractQuestionFromImage({
      imageBase64: "aA==",
      mimeType: "image/png",
      fetchImpl: vi.fn(),
      apiKey: "",
    });
    expect(missingKey).toEqual({ ok: false, error: "OCR provider is not configured" });
  });

  it("rejects an extraction whose answer is not among the choices", async () => {
    const result = await extractQuestionFromImage({
      imageBase64: "aA==",
      mimeType: "image/png",
      fetchImpl: fakeFetchWith({ ...goodPayload, answer: "Not an option" }),
      apiKey: "test-key",
    });
    expect(result.ok).toBe(false);
  });
});

describe("OCR preview tokens", () => {
  const secret = "unit-test-secret";

  it("round-trips a token and binds it to the child", () => {
    const token = signOcrPreview({ childId: "child-1", now: new Date("2026-03-01T00:00:00Z") }, secret);
    const verified = verifyOcrPreview(token, secret, new Date("2026-03-01T00:05:00Z"));
    expect(verified).toEqual({ ok: true, childId: "child-1" });
  });

  it("rejects tampered, malformed, and expired tokens", () => {
    const token = signOcrPreview({ childId: "child-1", now: new Date("2026-03-01T00:00:00Z") }, secret);
    expect(verifyOcrPreview(token, "wrong-secret").ok).toBe(false);
    expect(verifyOcrPreview("garbage", secret).ok).toBe(false);
    expect(verifyOcrPreview(token, secret, new Date("2026-03-01T01:00:00Z")).ok).toBe(false);
    const [payload] = token.split(".");
    const foreign = verifyOcrPreview(token, secret, new Date("2026-03-01T00:05:00Z"));
    expect(foreign.ok && foreign.childId).toBe("child-1");
    expect(payload.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const createClientMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
  createServiceRoleClient: vi.fn(),
}));

import { POST as batchPOST } from "@/app/api/prep/import/batch/route";
import { POST as photoPOST } from "@/app/api/prep/import/photo-ocr/route";

type Row = Record<string, any>;

function makeParentSupabase(options?: {
  parentId?: string | null;
  childParentId?: string | null;
  mistakes?: Row[];
  rpcOverride?: (name: string, args: any) => Promise<{ data: any; error: any }>;
}) {
  const mistakes = options?.mistakes ?? [];
  const rpc = vi.fn(
    options?.rpcOverride ??
      (async (name: string, args: any) => {
        if (name !== "prep_import_mistakes") {
          return { data: null, error: { message: `unknown rpc ${name}` } };
        }
        // Contract-faithful per-row validation (071).
        const errors: Array<{ index: number; reason: string }> = [];
        let inserted = 0;
        (args.p_items as any[]).forEach((item, index) => {
          const valid =
            item &&
            ["verbal_synonym", "verbal_analogy", "reading"].includes(item.domain) &&
            item.customSnapshot &&
            typeof item.customSnapshot === "object" &&
            !Array.isArray(item.customSnapshot);
          if (!valid) {
            errors.push({ index, reason: "customSnapshot must be a JSON object" });
            return;
          }
          mistakes.push({
            id: `m-${mistakes.length + 1}`,
            child_id: args.p_child_id,
            domain: item.domain,
            item_ref_id: null,
            custom_snapshot: item.customSnapshot,
            root_cause: item.rootCause ?? "unclassified",
            status: "active",
            source: args.p_source,
          });
          inserted += 1;
        });
        return { data: { inserted, errors }, error: null };
      })
  );

  const supabase = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { user: { id: options?.parentId === undefined ? "parent-1" : options.parentId } } },
      }),
    },
    from: vi.fn((table: string) => {
      const rows =
        table === "parents"
          ? options?.parentId === null
            ? []
            : [{ id: options?.parentId === undefined ? "parent-1" : options.parentId }]
          : table === "children"
            ? [{ id: "child-1", parent_id: options?.childParentId === undefined ? "parent-1" : options.childParentId }]
            : mistakes;
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
          }),
        }),
      };
    }),
    rpc,
  };
  return { supabase, rpc, mistakes };
}

function jsonRequest(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/prep/import/batch", () => {
  beforeEach(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-secret";
  });

  it("SCEN-VAULT-10: a valid CSV creates household-private entries and reports the count", async () => {
    const { supabase, rpc, mistakes } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen\nquestion,reading,Why?,A|B,A",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ inserted: 2, errors: [] });
    expect(rpc).toHaveBeenCalledWith(
      "prep_import_mistakes",
      expect.objectContaining({ p_child_id: "child-1", p_source: "csv_import" })
    );
    // Household-private: every created row belongs to that child only.
    expect(mistakes.every((m) => m.child_id === "child-1" && m.item_ref_id === null)).toBe(true);
  });

  it("SCEN-VAULT-11: invalid rows are listed with reasons while valid rows import", async () => {
    const { supabase } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen\nword,,no word\nquestion,reading,prompt,A|B,Z",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.inserted).toBe(1);
    expect(body.errors).toHaveLength(2);
    expect(body.errors[0]).toEqual({ line: 2, reason: "word rows need a word and a definition" });
    expect(body.errors[1].reason).toContain("answer must be one of the choices");
  });

  it("SCEN-VAULT-11: database-side row rejections are surfaced alongside parse errors", async () => {
    const { supabase } = makeParentSupabase({
      rpcOverride: async () => ({
        data: { inserted: 0, errors: [{ index: 0, reason: "customSnapshot must be a JSON object" }] },
        error: null,
      }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    const body = await response.json();
    expect(body.inserted).toBe(0);
    expect(body.errors).toEqual([{ index: 0, reason: "customSnapshot must be a JSON object" }]);
  });

  it("SCEN-VAULT-12: a caller who is not a parent gets 403 and nothing is imported", async () => {
    const { supabase, rpc } = makeParentSupabase({ parentId: null });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", { childId: "child-1", text: "word,abate,to lessen" })
    );

    expect(response.status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("SCEN-VAULT-12: a parent of a different household gets 403 and nothing is imported", async () => {
    const { supabase, rpc } = makeParentSupabase({ childParentId: "other-parent" });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", { childId: "child-1", text: "word,abate,to lessen" })
    );

    expect(response.status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects batches over the 500-item cap before calling the RPC", async () => {
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const items = Array.from({ length: MAX_IMPORT_ITEMS + 1 }, (_, i) => ({
      domain: "reading",
      customSnapshot: { kind: "question", prompt: `q${i}`, choices: ["A", "B"], answer: "A" },
    }));
    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", { childId: "child-1", items })
    );

    expect(response.status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("persists a confirmed photo_ocr preview bound to the same child", async () => {
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);
    const previewToken = signOcrPreview({ childId: "child-1" }, "unit-test-secret");

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        source: "photo_ocr",
        previewToken,
        items: [
          { domain: "verbal_synonym", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "A" } },
        ],
      })
    );

    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("prep_import_mistakes", expect.objectContaining({ p_source: "photo_ocr" }));
  });

  it("rejects a photo_ocr confirmation with a token minted for another child", async () => {
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);
    const previewToken = signOcrPreview({ childId: "child-2" }, "unit-test-secret");

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        source: "photo_ocr",
        previewToken,
        items: [
          { domain: "verbal_synonym", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "A" } },
        ],
      })
    );

    expect(response.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("photo_ocr without a preview token is rejected before any RPC call", async () => {
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    for (const previewToken of [undefined, "", "   "]) {
      const response = await batchPOST(
        jsonRequest("http://localhost/api/prep/import/batch", {
          childId: "child-1",
          source: "photo_ocr",
          previewToken,
          items: [
            { domain: "verbal_synonym", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "A" } },
          ],
        })
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain("preview token");
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("a photo_ocr token that is invalid or expired is rejected before the RPC", async () => {
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const expired = signOcrPreview(
      { childId: "child-1", now: new Date(Date.now() - 16 * 60 * 1000), ttlMs: 60 * 1000 },
      "unit-test-secret"
    );
    const expiredResponse = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        source: "photo_ocr",
        previewToken: expired,
        items: [
          { domain: "verbal_synonym", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "A" } },
        ],
      })
    );
    expect(expiredResponse.status).toBe(401);

    const invalidResponse = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        source: "photo_ocr",
        previewToken: "not-a-token",
        items: [
          { domain: "verbal_synonym", customSnapshot: { kind: "question", prompt: "p", choices: ["A", "B"], answer: "A" } },
        ],
      })
    );
    expect(invalidResponse.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("a null RPC result is an explicit 500, never zero inserted", async () => {
    const { supabase, rpc } = makeParentSupabase({
      rpcOverride: async () => ({ data: null, error: null }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain("returned no result");
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("an RPC result without a numeric inserted count is an explicit 500", async () => {
    const { supabase } = makeParentSupabase({
      rpcOverride: async () => ({ data: { errors: [] }, error: null }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain("returned no result");
  });

  it("an RPC result of {inserted:0} without an errors array is an explicit 500", async () => {
    const { supabase, rpc } = makeParentSupabase({
      rpcOverride: async () => ({ data: { inserted: 0 }, error: null }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain("returned no result");
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("an RPC result whose errors is not an array is an explicit 500", async () => {
    const { supabase } = makeParentSupabase({
      rpcOverride: async () => ({ data: { inserted: 0, errors: "invalid" }, error: null }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain("returned no result");
  });

  it("an RPC result whose error entries lack index/reason is an explicit 500", async () => {
    const { supabase } = makeParentSupabase({
      rpcOverride: async () => ({ data: { inserted: 0, errors: [{}] }, error: null }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain("returned no result");
  });

  it("a well-formed contract result still returns inserted count and per-row errors", async () => {
    const { supabase } = makeParentSupabase({
      rpcOverride: async () => ({
        data: { inserted: 1, errors: [{ index: 0, reason: "customSnapshot must be a JSON object" }] },
        error: null,
      }),
    });
    createClientMock.mockResolvedValue(supabase);

    const response = await batchPOST(
      jsonRequest("http://localhost/api/prep/import/batch", {
        childId: "child-1",
        text: "word,abate,to lessen",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.inserted).toBe(1);
    expect(body.errors).toEqual([{ index: 0, reason: "customSnapshot must be a JSON object" }]);
  });
});

describe("POST /api/prep/import/photo-ocr", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-secret";
    process.env.OPENAI_API_KEY = "unit-test-llm-key";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  });

  function stubOcrFetch() {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                extractedText: "CANDID most nearly means",
                domain: "verbal_synonym",
                prompt: "CANDID most nearly means",
                choices: ["Frank", "Shy"],
                answer: "Frank",
              }),
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;
  }

  it("SCEN-VAULT-13: an image upload returns extracted text and structured fields for review", async () => {
    stubOcrFetch();
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const response = await photoPOST(
      jsonRequest("http://localhost/api/prep/import/photo-ocr", {
        childId: "child-1",
        fileName: "question.png",
        mimeType: "image/png",
        imageBase64: "aGVsbG8=",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.preview.extractedText).toContain("CANDID");
    expect(body.preview.fields.domain).toBe("verbal_synonym");
    expect(body.preview.fields.customSnapshot).toEqual({
      kind: "question",
      prompt: "CANDID most nearly means",
      choices: ["Frank", "Shy"],
      answer: "Frank",
    });
    expect(typeof body.preview.previewToken).toBe("string");
  });

  it("SCEN-VAULT-14: the preview persists nothing — no RPC, no vault write", async () => {
    stubOcrFetch();
    const { supabase, rpc, mistakes } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    await photoPOST(
      jsonRequest("http://localhost/api/prep/import/photo-ocr", {
        childId: "child-1",
        fileName: "question.png",
        mimeType: "image/png",
        imageBase64: "aGVsbG8=",
      })
    );

    expect(rpc).not.toHaveBeenCalled();
    expect(mistakes).toEqual([]);
    // Only auth/ownership tables were touched.
    expect(supabase.from.mock.calls.map((c) => c[0]).sort()).toEqual(["children", "parents"]);
  });

  it("SCEN-VAULT-15: a PDF upload is rejected with an explicit unsupported-format message", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const { supabase, rpc } = makeParentSupabase();
    createClientMock.mockResolvedValue(supabase);

    const response = await photoPOST(
      jsonRequest("http://localhost/api/prep/import/photo-ocr", {
        childId: "child-1",
        fileName: "worksheet.pdf",
        mimeType: "application/pdf",
        imageBase64: "aGVsbG8=",
      })
    );

    expect(response.status).toBe(415);
    const body = await response.json();
    expect(body.error).toContain("unsupported-format");
    expect(body.error).toContain("PDF");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("rejects a non-parent caller before any OCR work happens", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const { supabase } = makeParentSupabase({ parentId: null });
    createClientMock.mockResolvedValue(supabase);

    const response = await photoPOST(
      jsonRequest("http://localhost/api/prep/import/photo-ocr", {
        childId: "child-1",
        fileName: "question.png",
        mimeType: "image/png",
        imageBase64: "aGVsbG8=",
      })
    );

    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
