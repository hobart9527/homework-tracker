import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isToeflWritingUuid } from "@/lib/prep/toefl-writing/contracts";
import { resolveToeflWritingAccess } from "@/lib/prep/toefl-writing/access";
import { isTtsConfigured, synthesizeEnglish } from "@/lib/reading/tts-azure-client";
import { uploadToeflWritingAudio } from "@/lib/reading/audio-uploader";

/**
 * POST /api/prep/toefl-writing/prepare
 *
 * Body: `{ childId, promptId }`.
 *
 * Prepares an integrated lecture's audio lazily and atomically through the
 * trusted service-role client. The prompt is claimed with a conditional
 * update (`audio_status` in `draft | audio_unavailable`, `audio_url` null) to
 * `preparing`; only the winner synthesizes the stored `lecture_script` and
 * uploads `audio/toefl-writing/<promptId>.mp3`. A losing request observes the
 * winner and never synthesizes twice. Synthesis or upload failure leaves the
 * prompt `audio_unavailable` and retryable; a missing Azure key produces the
 * same explicit state, never a fake URL.
 *
 * Academic-discussion prompts answer `not_required` and never synthesize.
 * Only the verified child may prepare; an owning parent gets 403.
 */

const FULL_PROMPT_COLUMNS =
  "id, slug, task_type, title, prompt, reading_passage, lecture_script, discussion_posts, word_min, word_max, time_limit_seconds, status, audio_status, audio_url, audio_path, created_at";

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

type FullPrompt = {
  id: string;
  slug: string;
  task_type: string;
  title: string;
  prompt: string;
  reading_passage: string | null;
  lecture_script: string | null;
  discussion_posts: unknown;
  word_min: number;
  word_max: number;
  time_limit_seconds: number;
  status: string;
  audio_status: string;
  audio_url: string | null;
  audio_path: string | null;
  created_at: string;
};

type SafePrompt = Omit<FullPrompt, "lecture_script" | "audio_path" | "status">;

export type ToeflWritingPrepareStatus =
  | "ready"
  | "preparing"
  | "audio_unavailable"
  | "not_required";

type PrepareOutcome = {
  status: ToeflWritingPrepareStatus;
  prompt: SafePrompt;
};

function safePrompt(row: FullPrompt): SafePrompt {
  return {
    id: row.id,
    slug: row.slug,
    task_type: row.task_type,
    title: row.title,
    prompt: row.prompt,
    reading_passage: row.reading_passage,
    discussion_posts: row.discussion_posts,
    word_min: row.word_min,
    word_max: row.word_max,
    time_limit_seconds: row.time_limit_seconds,
    audio_status: row.audio_status,
    audio_url: row.audio_url,
    created_at: row.created_at,
  };
}

const CLAIM_RETRY_LIMIT = 2;
const PREPARING_POLL_ATTEMPTS = 10;
const PREPARING_POLL_MS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPrompt(
  service: ServiceClient,
  promptId: string
): Promise<{ prompt: FullPrompt | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_prompts")
    .select(FULL_PROMPT_COLUMNS)
    .eq("id", promptId)
    .eq("status", "published")
    .maybeSingle();
  if (error) return { prompt: null, error: error.message };
  return { prompt: (data as FullPrompt | null) ?? null, error: null };
}

function readyState(prompt: FullPrompt): PrepareOutcome {
  return { status: "ready", prompt: safePrompt(prompt) };
}

function preparingState(prompt: FullPrompt): PrepareOutcome {
  return { status: "preparing", prompt: safePrompt(prompt) };
}

function unavailableState(prompt: FullPrompt): PrepareOutcome {
  return {
    status: "audio_unavailable",
    prompt: safePrompt({ ...prompt, audio_status: "audio_unavailable" }),
  };
}

function notRequiredState(prompt: FullPrompt): PrepareOutcome {
  return { status: "not_required", prompt: safePrompt(prompt) };
}

/** Atomic claim: only a draft or unavailable, audio-free prompt can move on. */
async function claimPreparation(
  service: ServiceClient,
  promptId: string
): Promise<{ prompt: FullPrompt | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_prompts")
    .update({ audio_status: "preparing" })
    .eq("id", promptId)
    .is("audio_url", null)
    .in("audio_status", ["draft", "audio_unavailable"])
    .select(FULL_PROMPT_COLUMNS)
    .maybeSingle();
  if (error) return { prompt: null, error: error.message };
  return { prompt: (data as FullPrompt | null) ?? null, error: null };
}

/** Guarded publish: a lost claim cannot overwrite newer state. */
async function publishClaim(
  service: ServiceClient,
  promptId: string,
  audioUrl: string,
  storagePath: string
): Promise<{ prompt: FullPrompt | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_prompts")
    .update({ audio_url: audioUrl, audio_path: storagePath, audio_status: "ready" })
    .eq("id", promptId)
    .eq("audio_status", "preparing")
    .select(FULL_PROMPT_COLUMNS)
    .maybeSingle();
  if (error) return { prompt: null, error: error.message };
  return { prompt: (data as FullPrompt | null) ?? null, error: null };
}

/** Guarded failure: only the claim holder may mark the prompt unavailable. */
async function failClaim(
  service: ServiceClient,
  promptId: string
): Promise<{ prompt: FullPrompt | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_prompts")
    .update({ audio_status: "audio_unavailable" })
    .eq("id", promptId)
    .eq("audio_status", "preparing")
    .select(FULL_PROMPT_COLUMNS)
    .maybeSingle();
  if (error) return { prompt: null, error: error.message };
  return { prompt: (data as FullPrompt | null) ?? null, error: null };
}

async function publishExistingAudio(
  service: ServiceClient,
  prompt: FullPrompt
): Promise<{ prompt: FullPrompt | null; error: string | null }> {
  const { data, error } = await service
    .from("prep_toefl_writing_prompts")
    .update({ audio_status: "ready" })
    .eq("id", prompt.id)
    .eq("audio_status", prompt.audio_status)
    .select(FULL_PROMPT_COLUMNS)
    .maybeSingle();
  if (error) return { prompt: null, error: error.message };
  return { prompt: (data as FullPrompt | null) ?? null, error: null };
}

/**
 * A losing request observes the winner: ready returns the stored audio,
 * preparing stays an explicit non-error state, and a row that fell back to a
 * retryable state yields null so the caller can claim again.
 */
async function observePreparation(
  service: ServiceClient,
  promptId: string
): Promise<{ outcome: PrepareOutcome | null; error: string | null }> {
  const read = await readPrompt(service, promptId);
  if (read.error) return { outcome: null, error: read.error };
  if (!read.prompt) return { outcome: null, error: null };
  if (read.prompt.audio_status === "ready" && read.prompt.audio_url) {
    return { outcome: readyState(read.prompt), error: null };
  }
  if (read.prompt.audio_status === "preparing") {
    return { outcome: preparingState(read.prompt), error: null };
  }
  return { outcome: null, error: null };
}

async function waitForOutcome(
  service: ServiceClient,
  promptId: string
): Promise<{ outcome: PrepareOutcome | null; error: string | null }> {
  let last: FullPrompt | null = null;
  for (let attempt = 0; attempt < PREPARING_POLL_ATTEMPTS; attempt += 1) {
    const read = await readPrompt(service, promptId);
    if (read.error) return { outcome: null, error: read.error };
    if (!read.prompt) return { outcome: null, error: null };
    last = read.prompt;
    if (read.prompt.audio_status === "ready" && read.prompt.audio_url) {
      return { outcome: readyState(read.prompt), error: null };
    }
    if (read.prompt.audio_status !== "preparing") {
      return { outcome: null, error: null };
    }
    if (attempt < PREPARING_POLL_ATTEMPTS - 1) await sleep(PREPARING_POLL_MS);
  }
  return { outcome: last ? preparingState(last) : null, error: null };
}

/**
 * Runs after a won claim. Both terminal writes are guarded by the claim state,
 * so a request that lost the claim can never overwrite a newer published row.
 */
async function runPreparation(
  service: ServiceClient,
  prompt: FullPrompt
): Promise<{ outcome: PrepareOutcome | null; error: string | null }> {
  if (!isTtsConfigured()) {
    const failed = await failClaim(service, prompt.id);
    if (failed.error) return { outcome: null, error: failed.error };
    if (!failed.prompt) return observePreparation(service, prompt.id);
    return { outcome: unavailableState(failed.prompt), error: null };
  }

  try {
    const audio = await synthesizeEnglish({ text: prompt.lecture_script ?? "" });
    const upload = await uploadToeflWritingAudio(service, {
      promptId: prompt.id,
      audioBytes: audio.audioBytes,
      voice: audio.voice,
      durationSecondsEstimate: audio.durationSecondsEstimate,
    });
    const published = await publishClaim(
      service,
      prompt.id,
      upload.publicUrl,
      upload.storagePath
    );
    if (published.error) return { outcome: null, error: published.error };
    if (!published.prompt) {
      // The claim was lost after synthesis: report the newer state, never
      // overwrite it.
      return observePreparation(service, prompt.id);
    }
    return { outcome: readyState(published.prompt), error: null };
  } catch {
    const failed = await failClaim(service, prompt.id);
    if (failed.error) return { outcome: null, error: failed.error };
    if (failed.prompt) {
      // The status stays retryable: a later claim recovers.
      return { outcome: unavailableState(failed.prompt), error: null };
    }
    // Another request already published or moved the row on; its state wins.
    return observePreparation(service, prompt.id);
  }
}

async function preparePrompt(
  service: ServiceClient,
  promptId: string
): Promise<{ outcome: PrepareOutcome | null; error: string | null }> {
  let last: FullPrompt | null = null;

  for (let attempt = 0; attempt < CLAIM_RETRY_LIMIT; attempt += 1) {
    const read = await readPrompt(service, promptId);
    if (read.error) return { outcome: null, error: read.error };
    if (!read.prompt) return { outcome: null, error: null };
    last = read.prompt;

    if (read.prompt.task_type !== "integrated") {
      return { outcome: notRequiredState(read.prompt), error: null };
    }

    if (read.prompt.audio_status === "ready" && read.prompt.audio_url) {
      return { outcome: readyState(read.prompt), error: null };
    }

    if (read.prompt.audio_status === "preparing") {
      const observed = await waitForOutcome(service, promptId);
      if (observed.error) return observed;
      if (observed.outcome) return observed;
      continue;
    }

    if (read.prompt.audio_url) {
      // Audio already exists but the row was never marked ready: publish it
      // without synthesizing again.
      const published = await publishExistingAudio(service, read.prompt);
      if (published.error) return { outcome: null, error: published.error };
      if (published.prompt) return { outcome: readyState(published.prompt), error: null };
      continue;
    }

    if (
      read.prompt.audio_status !== "draft" &&
      read.prompt.audio_status !== "audio_unavailable"
    ) {
      return { outcome: unavailableState(read.prompt), error: null };
    }

    const claim = await claimPreparation(service, promptId);
    if (claim.error) return { outcome: null, error: claim.error };
    if (claim.prompt) return runPreparation(service, claim.prompt);

    // The claim was won by another request: observe it, then retry once if it
    // fell back to a retryable state.
    const observed = await waitForOutcome(service, promptId);
    if (observed.error) return observed;
    if (observed.outcome) return observed;
  }

  return {
    outcome: last ? preparingState(last) : null,
    error: null,
  };
}

export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { childId, promptId } = body as { childId?: unknown; promptId?: unknown };
  if (!isToeflWritingUuid(childId)) {
    return NextResponse.json({ error: "childId must be a UUID" }, { status: 400 });
  }
  if (!isToeflWritingUuid(promptId)) {
    return NextResponse.json({ error: "promptId must be a UUID" }, { status: 400 });
  }

  // SCEN-PTW-19: identity and ownership are settled before any service write
  // or synthesis.
  const access = await resolveToeflWritingAccess(supabase, user.id, childId);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  // SCEN-PTW-18: an owning parent may read but never prepares audio.
  if (access.role !== "child") {
    return NextResponse.json(
      { error: "Only the child can prepare TOEFL writing audio" },
      { status: 403 }
    );
  }

  const service = await createServiceRoleClient();
  const result = await preparePrompt(service, promptId);
  if (result.error) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  if (!result.outcome) {
    return NextResponse.json({ error: "Prompt not found" }, { status: 404 });
  }
  return NextResponse.json(result.outcome);
}
