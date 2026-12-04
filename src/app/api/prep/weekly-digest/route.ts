import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { sendTelegramTextMessage } from "@/lib/telegram";
import {
  boundDigestError,
  buildWeeklyDigest,
  digestAccuracy,
  weekBounds,
  weekRangeIso,
  type DigestChildSummary,
} from "@/lib/prep/weekly-digest";

/**
 * GET /api/prep/weekly-digest
 *
 * Cron-authenticated household Prep summary (SCEN-DIG-01..09). There is no
 * session: an external cron presents `x-cron-secret`, and the route runs as
 * the service role. A missing server secret is a 503; a wrong or absent header
 * is a 401 before any database or Telegram work.
 *
 * Idempotency: the route claims `(parent_id, week_start)` in
 * prep_weekly_digest_deliveries before sending. A duplicate claim leaves the
 * existing row untouched and sends nothing. Each claimed row ends as `sent`,
 * `skipped` (no bot token or no prep-enabled child) or `failed` (with a
 * bounded error). The message carries only counts, accuracy and child names.
 */

const DELIVERY_TABLE = "prep_weekly_digest_deliveries";

function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const givenBuffer = Buffer.from(given);
  const expectedBuffer = Buffer.from(expected);
  if (givenBuffer.length !== expectedBuffer.length) return false;
  try {
    return timingSafeEqual(givenBuffer, expectedBuffer);
  } catch {
    return false;
  }
}

type MetricRead<T> = { rows: T[]; error: string | null };

async function readRows<T>(
  build: () => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<MetricRead<T>> {
  try {
    const { data, error } = await build();
    if (error) return { rows: [], error: error.message };
    return { rows: data ?? [], error: null };
  } catch (error) {
    return { rows: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function GET(request: Request) {
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret) {
    return NextResponse.json(
      { error: "CRON_SECRET is not configured" },
      { status: 503 }
    );
  }
  if (!secretMatches(request.headers.get("x-cron-secret"), expectedSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = await createServiceRoleClient();
  const now = new Date();
  const week = weekBounds(now);
  const { sinceIso, untilIso } = weekRangeIso(week);

  const parentsRead = await readRows<{
    id: string;
    telegram_chat_id: string | null;
    telegram_bot_token: string | null;
  }>(() =>
    supabase
      .from("parents")
      .select("id, telegram_chat_id, telegram_bot_token")
  );
  if (parentsRead.error) {
    return NextResponse.json({ error: parentsRead.error }, { status: 500 });
  }

  // A parent with no non-empty Telegram chat id is never a digest candidate.
  const parents = parentsRead.rows.filter(
    (parent) =>
      typeof parent.telegram_chat_id === "string" &&
      parent.telegram_chat_id.trim() !== ""
  );

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  const failClaimedRow = async (id: string, error: unknown) => {
    failed += 1;
    await supabase
      .from(DELIVERY_TABLE)
      .update({
        status: "failed",
        error: boundDigestError(error),
        updated_at: now.toISOString(),
      })
      .eq("id", id);
  };

  for (const parent of parents) {
    // 1) Claim before any send. A unique (parent_id, week_start) violation
    //    means this week already ran; no second message is sent.
    const { data: claim, error: claimError } = await supabase
      .from(DELIVERY_TABLE)
      .insert({ parent_id: parent.id, week_start: week.weekStart, status: "sending" })
      .select("id")
      .single();

    if (claimError) {
      if (claimError.code === "23505") {
        skipped += 1;
      } else {
        failed += 1;
      }
      continue;
    }

    const claimId = claim?.id as string | undefined;
    if (!claimId) {
      failed += 1;
      continue;
    }

    // 2) No usable bot token: record the skip honestly.
    const botToken = parent.telegram_bot_token || process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      skipped += 1;
      await supabase
        .from(DELIVERY_TABLE)
        .update({ status: "skipped", updated_at: now.toISOString() })
        .eq("id", claimId);
      continue;
    }

    try {
      // 3) Only this household's prep-enabled children.
      const childrenRead = await readRows<{ id: string; name: string }>(() =>
        supabase
          .from("children")
          .select("id, name")
          .eq("parent_id", parent.id)
          .eq("prep_enabled", true)
          .order("created_at", { ascending: true })
      );
      if (childrenRead.error) throw new Error(childrenRead.error);
      if (childrenRead.rows.length === 0) {
        skipped += 1;
        await supabase
          .from(DELIVERY_TABLE)
          .update({ status: "skipped", updated_at: now.toISOString() })
          .eq("id", claimId);
        continue;
      }

      const summaries: DigestChildSummary[] = [];
      for (const child of childrenRead.rows) {
        const sessions = await readRows<{ id: string }>(() =>
          supabase
            .from("prep_sessions")
            .select("id")
            .eq("child_id", child.id)
            .gte("completed_at", sinceIso)
            .lt("completed_at", untilIso)
        );
        if (sessions.error) throw new Error(sessions.error);

        const attempts = await readRows<{
          is_correct: boolean | null;
          action_state: string | null;
        }>(() =>
          supabase
            .from("prep_item_attempts")
            .select("is_correct, action_state")
            .eq("child_id", child.id)
            .gte("created_at", sinceIso)
            .lt("created_at", untilIso)
        );
        if (attempts.error) throw new Error(attempts.error);

        // Graded counts only; the essay/transcript columns are never selected.
        const writing = await readRows<{ id: string }>(() =>
          supabase
            .from("prep_toefl_writing_submissions")
            .select("id")
            .eq("child_id", child.id)
            .eq("status", "graded")
            .gte("created_at", sinceIso)
            .lt("created_at", untilIso)
        );
        if (writing.error) throw new Error(writing.error);

        const speaking = await readRows<{ id: string }>(() =>
          supabase
            .from("prep_toefl_speaking_submissions")
            .select("id")
            .eq("child_id", child.id)
            .eq("status", "graded")
            .gte("created_at", sinceIso)
            .lt("created_at", untilIso)
        );
        if (speaking.error) throw new Error(speaking.error);

        let correct = 0;
        let incorrect = 0;
        for (const attempt of attempts.rows) {
          if (attempt.action_state === "skipped") continue;
          if (attempt.is_correct === true) correct += 1;
          else incorrect += 1;
        }

        summaries.push({
          name: child.name,
          completedSessions: sessions.rows.length,
          itemAttempts: attempts.rows.length,
          correct,
          incorrect,
          accuracy: digestAccuracy(correct, incorrect),
          gradedWriting: writing.rows.length,
          gradedSpeaking: speaking.rows.length,
        });
      }

      const text = buildWeeklyDigest({ week, children: summaries });

      // 4) Send, then record the honest outcome.
      try {
        await sendTelegramTextMessage({
          botToken,
          chatId: parent.telegram_chat_id as string,
          text,
        });
        sent += 1;
        await supabase
          .from(DELIVERY_TABLE)
          .update({
            status: "sent",
            sent_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", claimId);
      } catch (sendError) {
        await failClaimedRow(claimId, sendError);
      }
    } catch (metricError) {
      await failClaimedRow(claimId, metricError);
    }
  }

  return NextResponse.json({
    weekStart: week.weekStart,
    weekEnd: week.weekEnd,
    parents: parents.length,
    sent,
    skipped,
    failed,
  });
}
