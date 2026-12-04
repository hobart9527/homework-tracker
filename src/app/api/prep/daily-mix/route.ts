import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  resolveDailyMixBudget,
  resolveWeekendSectionBlockBudget,
  type PrepActivationConfig,
  type PrepTrack,
} from "@/lib/prep/activation";
import { assembleDailyMix, type DailyMixCandidate } from "@/lib/prep/daily-mix";

/**
 * Assembles the child's next practice session. Due vocabulary reviews and
 * due Mistake Vault re-drills come first, then published targeted drills on
 * the child's Prep tracks, all inside the configured time budget. When the
 * weekend target is empty there is no automatic weekend Section Block: the
 * child receives the weekday Adaptive Daily Mix instead.
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const childId = searchParams.get("childId");
  const day = searchParams.get("day") ?? "weekday";
  if (!childId) {
    return NextResponse.json({ error: "Missing required parameter: childId" }, { status: 400 });
  }
  if (day !== "weekday" && day !== "weekend") {
    return NextResponse.json({ error: "day must be weekday or weekend" }, { status: 400 });
  }

  const { data: child } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled, prep_tracks, prep_daily_minutes, prep_weekend_minutes")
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

  const config: PrepActivationConfig = {
    prepEnabled: child.prep_enabled,
    prepTracks: (child.prep_tracks ?? []) as PrepTrack[],
    prepDailyMinutes: child.prep_daily_minutes,
    prepWeekendMinutes: child.prep_weekend_minutes,
  };

  const weekendBudget = day === "weekend" ? resolveWeekendSectionBlockBudget(config) : null;
  const mode = weekendBudget != null ? "section_block" : "daily_mix";
  const budgetMinutes = weekendBudget ?? resolveDailyMixBudget(config);

  const nowIso = new Date().toISOString();

  const { data: dueCards, error: cardsError } = await supabase
    .from("prep_vocab_cards")
    .select("id")
    .eq("child_id", childId)
    .lte("srs_state->>dueAt", nowIso);
  if (cardsError) {
    return NextResponse.json({ error: cardsError.message }, { status: 500 });
  }

  const { data: dueMistakes, error: mistakesError } = await supabase
    .from("prep_mistakes")
    .select("id")
    .eq("child_id", childId)
    .eq("status", "active")
    .lte("next_review_at", nowIso);
  if (mistakesError) {
    return NextResponse.json({ error: mistakesError.message }, { status: 500 });
  }

  const { data: verbalItems, error: verbalError } = await supabase
    .from("prep_verbal_items")
    .select("id, item_type, status, parent_id")
    .eq("status", "published");
  if (verbalError) {
    return NextResponse.json({ error: verbalError.message }, { status: 500 });
  }

  // Exam-profile reading questions on published articles are targeted drills;
  // general_ib content and draft/archived articles never enter the mix.
  const { data: readingQuestions, error: readingError } = await supabase
    .from("reading_questions")
    .select("id, reading_articles!inner(status, passage_profile, estimated_minutes)")
    .eq("reading_articles.status", "published")
    .in("reading_articles.passage_profile", ["ssat_passage", "toefl_passage"]);
  if (readingError) {
    return NextResponse.json({ error: readingError.message }, { status: 500 });
  }

  // Quantitative drills are SSAT content. A TOEFL-only child never reaches the
  // table, so no quantitative item can enter that mix (SCEN-QS-15).
  let quantitativeItems: Array<{ id: string }> = [];
  if (config.prepTracks.includes("ssat")) {
    const { data, error } = await supabase
      .from("prep_quantitative_items")
      .select("id")
      .eq("status", "published");
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    quantitativeItems = data ?? [];
  }

  // Listening drills are TOEFL content. An SSAT-only child never reaches the
  // table, so no listening lecture can enter that mix (SCEN-LIST-15).
  let listeningLectures: Array<{ id: string }> = [];
  if (config.prepTracks.includes("toefl")) {
    const { data, error } = await supabase
      .from("prep_listening_lectures")
      .select("id")
      .eq("status", "published");
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    listeningLectures = data ?? [];
  }

  // Verbal drills are SSAT content; the track filter keeps them out of a
  // TOEFL-only mix.
  const candidates: DailyMixCandidate[] = (verbalItems ?? []).map((item) => ({
    kind: "verbal",
    refId: item.id,
    estimatedMinutes: 1,
    track: "ssat",
    status: item.status as DailyMixCandidate["status"],
    parentId: item.parent_id,
  }));

  // reading_articles has no household owner column: every article is shared
  // global content, so parentId stays null.
  const readingCandidates: DailyMixCandidate[] = (readingQuestions ?? []).flatMap(
    (question) => {
      const article = Array.isArray(question.reading_articles)
        ? question.reading_articles[0]
        : question.reading_articles;
      if (!article) {
        return [];
      }
      // Belt and braces: only exam profiles map to a Prep track; a leaked
      // general_ib row is dropped here too.
      if (article.passage_profile !== "ssat_passage" && article.passage_profile !== "toefl_passage") {
        return [];
      }
      return [
        {
          kind: "reading" as const,
          refId: question.id,
          estimatedMinutes: article.estimated_minutes ?? 5,
          track: (article.passage_profile === "toefl_passage" ? "toefl" : "ssat") as PrepTrack,
          status: article.status as DailyMixCandidate["status"],
          parentId: null,
        },
      ];
    }
  );

  const quantitativeCandidates: DailyMixCandidate[] = quantitativeItems.map(
    (item) => ({
      kind: "quantitative",
      refId: item.id,
      estimatedMinutes: 2,
      track: "ssat",
      status: "published",
      parentId: null,
    })
  );

  const listeningCandidates: DailyMixCandidate[] = listeningLectures.map(
    (lecture) => ({
      kind: "listening",
      refId: lecture.id,
      estimatedMinutes: 3,
      track: "toefl",
      status: "published",
      parentId: null,
    })
  );

  const mix = assembleDailyMix({
    budgetMinutes,
    dueVocab: (dueCards ?? []).map((card) => ({ cardId: card.id })),
    dueMistakes: (dueMistakes ?? []).map((mistake) => ({ mistakeId: mistake.id })),
    candidates: interleaveTargetedCandidates(
      candidates,
      readingCandidates,
      quantitativeCandidates,
      listeningCandidates
    ),
    tracks: config.prepTracks,
    householdParentId: child.parent_id,
  });

  return NextResponse.json({
    mode,
    budgetMinutes: mix.budgetMinutes,
    totalMinutes: mix.totalMinutes,
    items: mix.items,
  });
}

/**
 * Deterministic round-robin over the targeted drill lists. Appending all
 * Verbal items before Reading would let a large Verbal list consume the whole
 * budget, so the lists alternate before the budget loop runs. A new list joins
 * the rotation only when the child's track produced candidates for it.
 */
function interleaveTargetedCandidates(
  ...lists: DailyMixCandidate[][]
): DailyMixCandidate[] {
  const interleaved: DailyMixCandidate[] = [];
  const length = Math.max(...lists.map((list) => list.length));
  for (let i = 0; i < length; i += 1) {
    for (const list of lists) {
      if (i < list.length) {
        interleaved.push(list[i]);
      }
    }
  }
  return interleaved;
}
