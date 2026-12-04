/**
 * Mistake Vault imports (prep-mistake-vault capability): CSV/text batch
 * parsing, structured-item validation, and the photo-OCR preview seam.
 *
 * Persistence always goes through the `prep_import_mistakes` RPC (071), which
 * is parent-only and validates rows again database-side. Nothing in the photo
 * path writes to the vault: OCR produces a preview, and only a parent
 * confirmation through the batch route persists (SCEN-VAULT-13/14).
 */
import { createHmac, timingSafeEqual } from "crypto";
import type { MistakeImportItem, PrepDomain } from "@/lib/prep/contracts";
import {
  DEFAULT_MISTAKE_ROOT_CAUSE,
  isMistakeRootCause,
} from "@/lib/prep/mistakes";

/** Mirrors the 500-row cap enforced by prep_import_mistakes. */
export const MAX_IMPORT_ITEMS = 500;

export const PREP_DOMAINS: readonly PrepDomain[] = [
  "verbal_synonym",
  "verbal_analogy",
  "reading",
  "quantitative",
  "listening",
];

export function isPrepDomain(value: unknown): value is PrepDomain {
  return (
    typeof value === "string" &&
    (PREP_DOMAINS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// CSV / text batch import
// ---------------------------------------------------------------------------
//
// Grammar (one row per line, `#` starts a comment, blank lines ignored):
//   word,<word>,<definition>[,<phonetic>]
//   question,<domain>,<prompt>,<choice A>|<choice B>|... ,<answer>[,<rootCause>]
//
// Word rows are stored as `verbal_synonym` entries whose snapshot carries the
// word and definition; a wordlist is drilled as synonym-style content.
// Question rows name their domain explicitly. Fields may be double-quoted;
// "" escapes a quote inside a quoted field.

export type ImportParseError = { line: number; reason: string };

export type WordSnapshot = {
  kind: "word";
  word: string;
  definition: string;
  phonetic?: string;
};

export type QuestionSnapshot = {
  kind: "question";
  prompt: string;
  choices: string[];
  answer: string;
};

export type ImportSnapshot = WordSnapshot | QuestionSnapshot;

/**
 * Splits one CSV line into fields, honoring double-quoted sections. Returns a
 * quote-syntax error (unterminated quote, or characters after a closing
 * quote) instead of fields when the line is malformed — a silent best-effort
 * split would import corrupted content.
 */
export function splitCsvLine(
  line: string
): { ok: true; fields: string[] } | { ok: false; reason: string } {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let closedQuote = false;
  /** Non-whitespace seen in the current unquoted field before an opening quote. */
  let unquotedPrefix = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      if (closedQuote) {
        return { ok: false, reason: "misplaced quote: characters after a closing quote" };
      }
      if (unquotedPrefix.trim() !== "") {
        // A quote opened inside an unquoted field (`to "lessen"`) is ambiguous
        // — reject rather than silently slicing the field.
        return { ok: false, reason: "misplaced quote: quote opened inside an unquoted field" };
      }
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
      closedQuote = false;
      unquotedPrefix = "";
    } else if (closedQuote && ch !== " " && ch !== "\t") {
      // Only whitespace may follow a closing quote before the next comma.
      return { ok: false, reason: "misplaced quote: characters after a closing quote" };
    } else {
      current += ch;
      unquotedPrefix += ch;
    }
  }
  if (inQuotes) {
    return { ok: false, reason: "unterminated quote" };
  }
  fields.push(current);
  return { ok: true, fields: fields.map((field) => field.trim()) };
}

export function parseMistakeCsv(text: string): {
  items: MistakeImportItem[];
  errors: ImportParseError[];
} {
  const items: MistakeImportItem[] = [];
  const errors: ImportParseError[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) return;

    const split = splitCsvLine(line);
    if (!split.ok) {
      errors.push({ line: lineNumber, reason: split.reason });
      return;
    }
    const fields = split.fields;
    const kind = (fields[0] ?? "").toLowerCase();

    if (kind === "word") {
      const [, word, definition, phonetic] = fields;
      if (!word || !definition) {
        errors.push({
          line: lineNumber,
          reason: "word rows need a word and a definition",
        });
        return;
      }
      const snapshot: WordSnapshot = { kind: "word", word, definition };
      if (phonetic) snapshot.phonetic = phonetic;
      items.push({ domain: "verbal_synonym", customSnapshot: snapshot });
      return;
    }

    if (kind === "question") {
      const [, domain, prompt, choicesField, answer, rootCause] = fields;
      if (!isPrepDomain(domain)) {
        errors.push({
          line: lineNumber,
          reason: "domain must be verbal_synonym, verbal_analogy, or reading",
        });
        return;
      }
      const choices = (choicesField ?? "")
        .split("|")
        .map((choice) => choice.trim())
        .filter((choice) => choice !== "");
      if (!prompt || choices.length < 2 || !answer) {
        errors.push({
          line: lineNumber,
          reason: "question rows need a prompt, at least two choices, and an answer",
        });
        return;
      }
      if (!choices.includes(answer)) {
        errors.push({
          line: lineNumber,
          reason: "answer must be one of the choices",
        });
        return;
      }
      if (rootCause != null && rootCause !== "" && !isMistakeRootCause(rootCause)) {
        errors.push({
          line: lineNumber,
          reason: `rootCause is not a supported root cause: ${rootCause}`,
        });
        return;
      }
      const item: MistakeImportItem = {
        domain,
        customSnapshot: { kind: "question", prompt, choices, answer },
      };
      if (rootCause) item.rootCause = rootCause as MistakeImportItem["rootCause"];
      items.push(item);
      return;
    }

    errors.push({
      line: lineNumber,
      reason: `unknown row kind: ${fields[0] ?? ""} (expected word or question)`,
    });
  });

  return { items, errors };
}

// ---------------------------------------------------------------------------
// Structured item validation (photo-confirm path and direct JSON batches)
// ---------------------------------------------------------------------------

export function normalizeImportItem(
  raw: unknown
): { ok: true; item: MistakeImportItem } | { ok: false; reason: string } {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "item must be a JSON object" };
  }
  const candidate = raw as Record<string, unknown>;
  if (!isPrepDomain(candidate.domain)) {
    return {
      ok: false,
      reason: "domain must be verbal_synonym, verbal_analogy, or reading",
    };
  }
  const snapshot = candidate.customSnapshot;
  if (snapshot == null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { ok: false, reason: "customSnapshot must be a JSON object" };
  }
  const snap = snapshot as Record<string, unknown>;
  if (snap.kind === "word") {
    if (typeof snap.word !== "string" || snap.word.trim() === "") {
      return { ok: false, reason: "word snapshot needs a word" };
    }
    if (typeof snap.definition !== "string" || snap.definition.trim() === "") {
      return { ok: false, reason: "word snapshot needs a definition" };
    }
  } else if (snap.kind === "question") {
    if (typeof snap.prompt !== "string" || snap.prompt.trim() === "") {
      return { ok: false, reason: "question snapshot needs a prompt" };
    }
    if (
      !Array.isArray(snap.choices) ||
      snap.choices.length < 2 ||
      snap.choices.some((c) => typeof c !== "string" || c.trim() === "")
    ) {
      return {
        ok: false,
        reason: "question snapshot needs at least two non-empty choices",
      };
    }
    if (
      typeof snap.answer !== "string" ||
      !(snap.choices as string[]).includes(snap.answer)
    ) {
      return { ok: false, reason: "answer must be one of the choices" };
    }
  } else {
    return { ok: false, reason: "customSnapshot.kind must be word or question" };
  }
  if (
    candidate.rootCause != null &&
    !isMistakeRootCause(candidate.rootCause)
  ) {
    return {
      ok: false,
      reason: `rootCause is not a supported root cause: ${String(candidate.rootCause)}`,
    };
  }
  const item: MistakeImportItem = {
    domain: candidate.domain,
    customSnapshot: snap as MistakeImportItem["customSnapshot"],
    rootCause:
      (candidate.rootCause as MistakeImportItem["rootCause"]) ??
      DEFAULT_MISTAKE_ROOT_CAUSE,
  };
  return { ok: true, item };
}

// ---------------------------------------------------------------------------
// Photo / screenshot OCR preview
// ---------------------------------------------------------------------------

export const PHOTO_OCR_MAX_BYTES = 10 * 1024 * 1024;

export const UNSUPPORTED_PDF_MESSAGE =
  "unsupported-format: PDF files are not supported; upload a photo or screenshot of one question";

/**
 * Returns a human-readable rejection reason, or null when the upload is an
 * acceptable image. PDFs are rejected explicitly (SCEN-VAULT-15): Phase 1 does
 * not attempt full-book PDF parsing.
 */
export function photoUploadProblem(input: {
  mimeType: string;
  fileName?: string | null;
  sizeBytes: number;
}): string | null {
  const mime = (input.mimeType ?? "").toLowerCase();
  const name = (input.fileName ?? "").toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) {
    return UNSUPPORTED_PDF_MESSAGE;
  }
  if (!mime.startsWith("image/")) {
    return `unsupported-format: ${input.mimeType || "unknown"} is not an image; upload a photo or screenshot`;
  }
  if (input.sizeBytes > PHOTO_OCR_MAX_BYTES) {
    return `file too large: ${input.sizeBytes} bytes exceeds the ${PHOTO_OCR_MAX_BYTES}-byte limit`;
  }
  return null;
}

export type OcrExtraction = {
  extractedText: string;
  fields: {
    domain: PrepDomain;
    prompt: string;
    choices: string[];
    answer: string;
  };
};

const OCR_PROMPT = [
  "Extract the multiple-choice question in this image.",
  'Respond with strict JSON only: {"extractedText": string, "domain": "verbal_synonym"|"verbal_analogy"|"reading", "prompt": string, "choices": string[], "answer": string}.',
  "The answer must be one of the choices. Do not wrap the JSON in markdown fences.",
].join(" ");

type FetchLike = (
  url: string,
  init: Record<string, unknown>
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}>;

/**
 * Posts one image to the configured OpenAI-compatible multimodal endpoint and
 * normalizes the reply. Preview only: the caller decides what, if anything,
 * gets persisted after the parent confirms.
 */
export async function extractQuestionFromImage(input: {
  imageBase64: string;
  mimeType: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; extraction: OcrExtraction } | { ok: false; error: string }> {
  const fetchImpl = input.fetchImpl ?? (fetch as unknown as FetchLike);
  const baseUrl =
    input.baseUrl ??
    process.env.OPENAI_BASE_URL ??
    "https://api.minimaxi.com/v1";
  const apiKey =
    input.apiKey ?? process.env.MINIMAX_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { ok: false, error: "OCR provider is not configured" };
  }
  const model =
    input.model ??
    process.env.OPENAI_OCR_MODEL ??
    process.env.OPENAI_READING_MODEL ??
    "MiniMax-M2.7";

  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: OCR_PROMPT },
              {
                type: "image_url",
                image_url: {
                  url: `data:${input.mimeType};base64,${input.imageBase64}`,
                },
              },
            ],
          },
        ],
      }),
      signal: input.signal,
    });
  } catch (err) {
    return {
      ok: false,
      error: `OCR request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!response.ok) {
    return { ok: false, error: `OCR provider returned ${response.status}` };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: "OCR provider returned a non-JSON response" };
  }

  const content = (
    payload as {
      choices?: Array<{ message?: { content?: unknown } }>;
    }
  )?.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : "";

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
  } catch {
    return { ok: false, error: "OCR extraction was not valid JSON" };
  }

  const domain = parsed.domain;
  const prompt = parsed.prompt ?? parsed.question;
  const choices = parsed.choices;
  const answer = parsed.answer;
  const extractedText =
    typeof parsed.extractedText === "string"
      ? parsed.extractedText
      : typeof parsed.text === "string"
        ? parsed.text
        : typeof prompt === "string"
          ? prompt
          : "";

  if (!isPrepDomain(domain)) {
    return { ok: false, error: "OCR extraction has an unsupported domain" };
  }
  if (
    typeof prompt !== "string" ||
    prompt.trim() === "" ||
    !Array.isArray(choices) ||
    choices.length < 2 ||
    choices.some((c) => typeof c !== "string" || c.trim() === "") ||
    typeof answer !== "string" ||
    !(choices as string[]).includes(answer)
  ) {
    return {
      ok: false,
      error: "OCR extraction needs a prompt, at least two choices, and an answer among them",
    };
  }

  return {
    ok: true,
    extraction: {
      extractedText,
      fields: {
        domain,
        prompt: prompt.trim(),
        choices: (choices as string[]).map((c) => c.trim()),
        answer,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Parent-ownership seam shared by the import routes
// ---------------------------------------------------------------------------

/**
 * Resolves to null when the caller is a household parent of the child, or an
 * HTTP-style error to return. Imported content is household-private
 * (SCEN-VAULT-12): only a parent of this child may import for them.
 */
export async function parentOwnershipError(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  childId: string
): Promise<{ status: number; error: string } | null> {
  const { data: parentRow, error: parentError } = await supabase
    .from("parents")
    .select("id")
    .eq("id", userId)
    .maybeSingle();
  if (parentError) return { status: 500, error: parentError.message };
  if (!parentRow) {
    return { status: 403, error: "Only a household parent can import Prep content" };
  }
  const { data: childRow, error: childError } = await supabase
    .from("children")
    .select("id, parent_id")
    .eq("id", childId)
    .maybeSingle();
  if (childError) return { status: 500, error: childError.message };
  if (!childRow || childRow.parent_id !== userId) {
    return { status: 403, error: "Not your child" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Preview tokens
// ---------------------------------------------------------------------------
//
// A preview token binds an OCR preview to one child and a short expiry, so a
// confirmation cannot be replayed against a different child. The parent may
// still edit the extracted fields before confirming; the token deliberately
// does not freeze them.

const PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000;

function base64Url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

export function signOcrPreview(
  input: { childId: string; now?: Date; ttlMs?: number },
  secret: string
): string {
  const now = input.now ?? new Date();
  const payload = base64Url(
    JSON.stringify({
      childId: input.childId,
      exp: now.getTime() + (input.ttlMs ?? PREVIEW_TOKEN_TTL_MS),
    })
  );
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyOcrPreview(
  token: string,
  secret: string,
  now: Date = new Date()
): { ok: true; childId: string } | { ok: false; error: string } {
  const [payload, signature] = (token ?? "").split(".");
  if (!payload || !signature) {
    return { ok: false, error: "malformed preview token" };
  }
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const givenBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (givenBuf.length !== expectedBuf.length || !timingSafeEqual(givenBuf, expectedBuf)) {
    return { ok: false, error: "invalid preview token" };
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof decoded.childId !== "string" || typeof decoded.exp !== "number") {
      return { ok: false, error: "malformed preview token" };
    }
    if (decoded.exp < now.getTime()) {
      return { ok: false, error: "preview token expired" };
    }
    return { ok: true, childId: decoded.childId };
  } catch {
    return { ok: false, error: "malformed preview token" };
  }
}
